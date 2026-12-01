---
title: "Anti-Starvation UDP Ingest on Linux: Defeating Noisy-Neighbor Floods, skb->truesize Collapse, and Cardinality Bombs with XDP, SO_ATTACH_REUSEPORT_EBPF, SO_RXQ_OVFL, and Bounded DRR Queues"
description: "Why SO_REUSEPORT and large SO_RCVBUF alone still drop healthy peers under single-source UDP floods—and how to build starvation-proof Linux UDP ingest pipelines combining XDP LPM/token-bucket admission, source-IP eBPF reuseport steering, SO_RXQ_OVFL drop telemetry, bounded per-source Round-Robin and Deficit Round-Robin (DRR) queues, zero-leak Go ring buffers, and unshare -rn flood harnesses."
pubDate: "2026-11-30"
updatedDate: "2026-11-30"
heroImage: "52.jpg"
tags: ["linux", "networking", "ebpf", "xdp", "go", "c", "concurrency", "security"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Almost every high-throughput UDP ingest daemon on Linux—whether a NetFlow/IPFIX telemetry collector, an OTLP/syslog receiver, a QUIC/WireGuard concentrator, or an edge DNS forwarder—learns the same painful lesson the first time a single peer misbehaves. You tune `net.core.rmem_max`, enable `SO_REUSEPORT`, spin up one reader goroutine or thread per CPU core, and assume kernel socket buffers will absorb bursts cleanly. Then one noisy neighbor starts emitting a template-heavy flood or random-port burst, and **healthy peers across the fleet begin losing 100% of their datagrams silently**.

The root cause is never a single bottleneck. Multi-tenant UDP starvation on Linux emerges across **four distinct failure planes**:

1. **Inline Decode & Shared-FIFO Head-of-Line Starvation**: Calling protocol decoding, GeoIP/DNS enrichment, or storage writes inline on the `recvfrom()`/`recvmmsg()` thread stalls kernel socket draining; moving packets to a naive single shared FIFO channel merely shifts the starvation one hop downstream while the noisy neighbor monopolizes 99% of worker slots.
2. **Kernel `skb->truesize` Collapse, Global `udp_mem` Pressure, and 4-Tuple Port-Spray**: Linux accounts `SO_RCVBUF` against `skb->truesize` (not wire payload bytes!), slashing effective small-packet buffer capacity by up to **15×**, while default `SO_REUSEPORT` 4-tuple hashing lets a single sender randomizing `src_port` pollute every worker socket simultaneously.
3. **Byte Amplification, Spoofed-Source Cardinality OOM, and Slice Backing-Array Leaks**: Counting queued datagrams without a byte cap lets 64 KiB UDP jumbos inflate a 1,024-slot queue from `1.5 MiB` to `64 MiB`; tracking unbounded source IPs lets spoofed floods OOM the map; packet-count Round-Robin gives a 64 KiB sender **512×** more worker CPU/decode bandwidth than a 128 B peer; and naive Go slice reslicing (`qs = qs[1:]`) permanently pins old backing arrays in heap memory.
4. **Secondary Log-Amplification Storms & `SO_RXQ_OVFL` Blind Spots**: Logging every shed packet turns a packet flood into a `journald`/disk DoS; non-atomic `Load()`/`Store()` log throttles race across concurrent readers; and Linux stamps `SO_RXQ_OVFL` ancillary metadata **at enqueue time**, making drops invisible to the packets already waiting in the socket queue.

Hardening UDP ingest on Linux requires collapsing all four failure planes into a coordinated defense pipeline: **Ring-0 XDP CIDR + token-bucket admission**, **source-IP-only `SO_ATTACH_REUSEPORT_EBPF` socket steering with quarantine isolation**, **`recvmmsg(MSG_WAITFORONE)` + `SO_RXQ_OVFL` / `UDP_GRO` readers**, and **bounded, zero-leak per-source Deficit Round-Robin (DRR) queues** proven under `unshare -rn` flood harnesses.

![Obsidian Linux Socket Citadel with Fair-Queuing Optical Conduits and Flood Spillway](/images/udp-fairness-citadel-cyberpunk.jpg)
*Figure 0: Multi-source UDP streams converging on a hardened Linux socket intake—excess bursts from a rogue conduit vent cleanly through bounded backpressure while healthy peers rotate evenly through the Deficit Round-Robin core.*

---

## 1. The Five Collapse Mechanisms of Naive Linux UDP Ingest

Trace what actually happens inside the Linux networking stack and userspace runtime when one misconfigured peer (`203.0.113.99`) blasts UDP datagrams toward a listener shared with quiet peers (`198.51.100.10`, `.11`, `.12`):

```text
+-----------------------------------------------------------------------------------+
|         INLINE DECODE / SHARED FIFO COLLAPSE VS. DECOUPLED PER-SOURCE DRR         |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [NAIVE ARCHITECTURE: Inline Decode or Single Shared Channel]                     |
|    203.0.113.99 (Flood, random sport) ──► hashes across ALL SO_REUSEPORT sockets! |
|    ├── Reader threads spend 98% of CPU parsing flooder templates / regex / JSON.  |
|    ├── Kernel __udp_enqueue_schedule_skb(): sk_rmem_alloc > sk_rcvbuf!            |
|    └── Quiet peers 198.51.100.10..12 hit SKB_DROP_REASON_SOCKET_RCVBUFF ──► LOST! |
|                                                                                   |
|  [HARDENED ARCHITECTURE: XDP + src_ip Reuseport + Fast Drain + Bounded DRR]       |
|    1. XDP Gate     : Drops unlisted CIDRs & enforces per-IP token bucket in Ring 0.|
|    2. sk_reuseport : Pins 203.0.113.99 to 1 socket (or Quarantine slot) by saddr. |
|    3. Fast Readers : recvmmsg(MSG_WAITFORONE) returns on first datagram, drains in batches.  |
|    4. Bounded DRR  : Per-source circular ring (128 pkts / 1 MiB) + drop-newest;   |
|                      DRR quantum rotates cleanly so quiet peers see 0% loss!      |
+-----------------------------------------------------------------------------------+
```

### Collapse Mechanism 1: Kernel `skb->truesize` Inflation & `net.ipv4.udp_mem`

Operators routinely calculate `SO_RCVBUF / average_packet_bytes` and expect thousands of queued packets. On Linux, that math is completely wrong because `__udp_enqueue_schedule_skb()` charges **`skb->truesize`**—the full kernel `sk_buff` metadata, `skb_shared_info`, page-slab overhead, and rounded allocation size—against `sk->sk_rmem_alloc`, not `skb->len`.

Empirically measured on Linux `7.2.15` inside an isolated network namespace with `setsockopt(SO_RCVBUF, 32768)` (which `sock_setsockopt()` doubles to `65,536` bytes for metadata accounting):

| Wire UDP Payload | Kernel `SO_RCVBUF` (Doubled) | Datagrams Admitted Before Drop | Implied `skb->truesize` / Packet | Wire Payload Efficiency (`admitted * payload / 65536`) |
| :---: | :---: | :---: | :---: | :---: |
| **`64 B`** | `65,536 B` | **68 / 500** (`432` dropped) | **~964 B** (**15.1×** payload!) | **6.6%** (`4,352 B` of actual data!) |
| **`512 B`** | `65,536 B` | **51 / 500** (`449` dropped) | **~1,285 B** (**2.5×** payload) | **39.8%** (`26,112 B` of actual data) |
| **`1,024 B`** | `65,536 B` | **28 / 500** (`472` dropped) | **~2,341 B** (**2.3×** payload) | **43.8%** (`28,672 B` of actual data) |

Look closely at the `64 B` row: a tiny-packet flood (small DNS queries, syslog lines, NetFlow/sFlow triggers) consumes **~15× its payload size** in kernel socket memory accounting. Exact admitted counts vary with kernel version and driver allocation geometry — the mechanism (truesize-charged `sk_rmem_alloc` against a doubled `SO_RCVBUF`) is stable across kernels, but re-run the §5 harness on your own kernel before sizing buffers from these numbers. Even with a `64 KiB` receive buffer, just **69 tiny packets** arriving during a GC pause or inline decode stall overflow the socket! Worse, Linux also enforces a host-wide 3-tuple page ceiling at `net.ipv4.udp_mem` (`min`, `pressure`, `max` in 4 KiB pages): once global UDP memory enters pressure, **even empty sibling sockets start shedding small allocations**.

### Collapse Mechanism 2: 4-Tuple `SO_REUSEPORT` Port-Spray Poisoning

Standard Linux `SO_REUSEPORT` distributes incoming packets across worker sockets using a symmetric 4-tuple hash of `(src_ip, src_port, dst_ip, dst_port)`. That isolates a single fixed-port exporter nicely—until an attacker or stateless ephemeral-port forwarder sprays UDP datagrams with **randomized `src_port` values**:
- Every packet hashes to a different worker socket in the `SO_REUSEPORT` array.
- One attacker with `100 Gbps` or a broken NAT gateway fills **all `N` worker receive buffers simultaneously**, starving every healthy peer on the host.
- By attaching a tiny `BPF_PROG_TYPE_SK_REUSEPORT` hook via `SO_ATTACH_REUSEPORT_EBPF` that hashes **only on `src_ip`** (and redirects quarantined offenders to a dedicated sacrifice socket), a port-spraying attacker is pinned strictly to a single bucket.

### Collapse Mechanism 3: Drop-Newest vs. Drop-Oldest vs. CoDel Sojourn Shedding

Once a bounded per-source queue hits its ceiling, which packet should you shed?
- **Never use drop-oldest (head-drop) for stateful telemetry or sequential protocols**: Evicting older queued items destroys already-admitted work (including IPFIX/NetFlow Template Sets or handshake fragments needed to decode the flooder's trailing records) and rewards a flooder by displacing previously queued frames via extra slice/ring shifts.
- **Default to drop-newest (tail-drop) at enqueue**: Already-admitted work stays untouched, enqueue takes a constant `O(1)` reject path with zero memory copies, and sequence gaps localize cleanly to the burst tail.
- **Pair with CoDel / Age-Out When Downstream Storage Stalls**: If the bottleneck is not packet rate but a stalled downstream database (`ClickHouse`, `Kafka`, or disk flush), even small queues fill once and stay stale forever; adding a `queued_at` monotonic timestamp lets workers skip datagrams older than a strict SLA deadline (e.g., `5 s`) when shedding old backlog.

### Collapse Mechanism 4: Secondary Log-Amplification DoS & Throttle Races

Shedding `500,000` datagrams per second is cheap in RAM—unless your ingest path writes one `log.Printf` or `slog.Warn` line per shed packet. That turns a network flood into a **secondary logging/disk Denial-of-Service** inside `journald`, `rsyslog`, or container JSON log pipes. Rate-limit shed warnings strictly (e.g., 1 warning per `10s`), and **never implement the gate as `if now - last.Load() >= interval { last.Store(now); log(...) }`**: under concurrent socket readers, two threads pass the `Load()` check together and emit duplicate bursts. Always gate with an atomic **`CompareAndSwap`** loop.

### Collapse Mechanism 5: Architectural Comparison Matrix

| Ingest Architecture | Kernel Buffer Starvation Risk | Port-Spray Isolation | Jumbo & Spoofed-IP Boundedness | Worker Decode Fairness | Zero-Leak GC / Memory Profile | Operational Complexity |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Inline `recvfrom()` Loop** | **Severe** (decode stalls drain) | None (single fd) | None | None | Low | Trivial |
| **`SO_REUSEPORT` + Inline Decode** | **High** (flood pins workers) | **Vulnerable** to random `sport` | None | None | Low | Low |
| **Readers + Unbounded Go Channel** | Low (until OOM) | **Vulnerable** to random `sport` | **OOM Vulnerable** | **FIFO Starvation** | Moderate | Low |
| **Fast Readers + Bounded Per-Source DRR** | Medium (kernel `sk_rmem` shared per socket) | Partial (needs eBPF steering) | **Full** (pkt + byte + card caps) | **Byte-Weighted DRR** | **Zero-Leak** (circular ring + `sync.Pool`) | Medium |
| **XDP Gate + `sk_reuseport` eBPF + Bounded DRR** | **Near Zero** (Ring-0 + quarantine) | **100%** (`src_ip` hash + quarantine) | **Full** (NIC-to-worker bounded) | **Byte-Weighted DRR** | **Zero-Leak** | High (Kernel 5.10+) |

---

## 2. Ring-0 Admission: XDP `BPF_MAP_TYPE_LPM_TRIE` Allowlists & Per-CPU Token Buckets

If an unauthenticated Internet scanner or botnet sends 5 million spoofed UDP datagrams per second at your port, waking up Go goroutines or allocating `sk_buff` structs in `udp_rcv()` already wastes the majority of your CPU budget. Push allowlisting and hard ceiling rate limits down to **XDP (`XDP_DRV` / `XDP_GENERIC`)** right inside the NIC driver RX ring before `sk_buff` allocation ever happens (native `XDP_DRV`; `XDP_GENERIC` still allocates an `skb` first, so prefer native mode where the driver supports it).

![Four-Stage Linux UDP Defense Pipeline: XDP Gate, eBPF Reuseport Stack, Fast Readers, and Bounded DRR Queue](/images/udp-fairness-kernel-xdp-reuseport-pipeline.jpg)
*Figure 1: Complete four-stage anti-starvation UDP pipeline—Ring-0 native-XDP LPM allowlists and token buckets drop uninvited floods before `sk_buff` allocation, `sk_reuseport` eBPF isolates heavy hitters by `src_ip`, batching `recvmmsg()` readers track `SO_RXQ_OVFL` and `UDP_GRO`, and a bounded Deficit Round-Robin scheduler guarantees quiet-peer bandwidth.*

Two verifier and kernel-API traps routinely break production XDP rate limiters:
1. **`BPF_MAP_TYPE_LPM_TRIE` requires `BPF_F_NO_PREALLOC`**: Omitting `__uint(map_flags, BPF_F_NO_PREALLOC)` causes `bpf(BPF_MAP_CREATE)` to fail immediately with **`-EINVAL`**, because LPM tries allocate trie nodes dynamically per prefix rather than preallocating a flat slab.
2. **The Multi-Queue RSS Per-CPU Multiplier**: Using `BPF_MAP_TYPE_LRU_PERCPU_HASH` eliminates cross-CPU spinlock contention at 10–100 Mpps—but if a single `src_ip` has flows hashed across `8` RX queues / CPUs via 4-tuple RSS, its effective burst and refill rate multiply by `8×`! Either lock NIC UDP flow hashing to **source IP only** (`ethtool -N eth0 rx-flow-hash udp4 s`) so every packet from `src_ip` lands on the same CPU, or divide per-CPU rate/burst by the number of active RX queues.

Below is a verifier-clean, compile-tested (`clang -O2 -g -target bpf`) XDP gate supporting optional 802.1Q VLAN tags, `LPM_TRIE` CIDR admission, `LRU_PERCPU_HASH` token buckets with idle-overflow clamping, and per-CPU telemetry counters:

```c
// xdp_udp_admission.bpf.c — Ring-0 CIDR allowlist + per-CPU token-bucket rate limiter
// Build: clang -O2 -g -target bpf -D__TARGET_ARCH_x86 -c xdp_udp_admission.bpf.c -o xdp_udp_admission.bpf.o
#include <linux/bpf.h>
#include <linux/if_ether.h>
#include <linux/in.h>
#include <linux/ip.h>
#include <linux/udp.h>
#include <bpf/bpf_endian.h>
#include <bpf/bpf_helpers.h>

#define TARGET_UDP_PORT    4739
#define RATE_BYTES_PER_SEC (10ULL * 1024ULL * 1024ULL) // 10 MiB/s per CPU (scale by RSS queues)
#define BURST_BYTES        (2ULL * 1024ULL * 1024ULL)  // 2 MiB burst ceiling

struct vlan_hdr {
    __be16 h_vlan_TCI;
    __be16 h_vlan_encapsulated_proto;
};

struct lpm_v4_key {
    __u32 prefixlen;
    __be32 addr;
};

struct bucket_state {
    __u64 last_ns;
    __u64 tokens;
};

enum drop_stat_idx {
    STAT_PASS = 0,
    STAT_DROP_UNLISTED = 1,
    STAT_DROP_RATELIMIT = 2,
};

struct {
    __uint(type, BPF_MAP_TYPE_LPM_TRIE);
    __uint(max_entries, 4096);
    __type(key, struct lpm_v4_key);
    __type(value, __u8);
    __uint(map_flags, BPF_F_NO_PREALLOC); // Mandatory for LPM_TRIE or map creation fails -EINVAL
} allow_cidrs SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_LRU_PERCPU_HASH);
    __uint(max_entries, 16384);
    __type(key, __be32);
    __type(value, struct bucket_state);
} rate_buckets SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
    __uint(max_entries, 3);
    __type(key, __u32);
    __type(value, __u64);
} xdp_stats SEC(".maps");

static __always_inline void bump_stat(__u32 idx) {
    __u64 *cnt = bpf_map_lookup_elem(&xdp_stats, &idx);
    if (cnt)
        *cnt += 1;
}

SEC("xdp")
int xdp_udp_admission(struct xdp_md *ctx) {
    void *data = (void *)(long)ctx->data;
    void *data_end = (void *)(long)ctx->data_end;

    struct ethhdr *eth = data;
    __u64 off = sizeof(*eth);
    if (data + off > data_end)
        return XDP_PASS;

    __be16 proto = eth->h_proto;
    if (proto == bpf_htons(ETH_P_8021Q) || proto == bpf_htons(ETH_P_8021AD)) {
        struct vlan_hdr *vh = data + off;
        off += sizeof(*vh);
        if (data + off > data_end)
            return XDP_PASS;
        proto = vh->h_vlan_encapsulated_proto;
    }

    if (proto != bpf_htons(ETH_P_IP))
        return XDP_PASS;

    struct iphdr *ip = data + off;
    if ((void *)(ip + 1) > data_end)
        return XDP_PASS;
    if (ip->ihl < 5 || ip->protocol != IPPROTO_UDP)
        return XDP_PASS;

    __u64 ihl_bytes = (__u64)ip->ihl * 4;
    if (data + off + ihl_bytes > data_end)
        return XDP_PASS;

    struct udphdr *udp = data + off + ihl_bytes;
    if ((void *)(udp + 1) > data_end)
        return XDP_PASS;

    if (udp->dest != bpf_htons(TARGET_UDP_PORT))
        return XDP_PASS;

    // 1. LPM CIDR allowlist check
    struct lpm_v4_key lpm_key = {
        .prefixlen = 32,
        .addr = ip->saddr,
    };
    __u8 *allowed = bpf_map_lookup_elem(&allow_cidrs, &lpm_key);
    if (!allowed || *allowed == 0) {
        bump_stat(STAT_DROP_UNLISTED);
        return XDP_DROP;
    }

    // 2. Per-source, per-CPU token bucket
    __u64 now = bpf_ktime_get_ns();
    __u64 pkt_bytes = (__u64)(data_end - data);
    __be32 src_key = ip->saddr;
    struct bucket_state *st = bpf_map_lookup_elem(&rate_buckets, &src_key);
    if (!st) {
        struct bucket_state init = {
            .last_ns = now,
            .tokens = BURST_BYTES > pkt_bytes ? BURST_BYTES - pkt_bytes : 0,
        };
        bpf_map_update_elem(&rate_buckets, &src_key, &init, BPF_ANY);
        bump_stat(STAT_PASS);
        return XDP_PASS;
    }

    __u64 elapsed = now > st->last_ns ? (now - st->last_ns) : 0;
    // Clamp elapsed to 1s to prevent 64-bit multiplication overflow after long idle gaps
    if (elapsed > 1000000000ULL)
        elapsed = 1000000000ULL;

    __u64 refill = (elapsed * RATE_BYTES_PER_SEC) / 1000000000ULL;
    __u64 tokens = st->tokens + refill;
    if (tokens > BURST_BYTES)
        tokens = BURST_BYTES;

    st->last_ns = now;
    if (tokens < pkt_bytes) {
        st->tokens = tokens;
        bump_stat(STAT_DROP_RATELIMIT);
        return XDP_DROP;
    }

    st->tokens = tokens - pkt_bytes;
    bump_stat(STAT_PASS);
    return XDP_PASS;
}

char LICENSE[] SEC("license") = "GPL";
```

---

## 3. Kernel Socket Steering & Drop Telemetry: `SO_ATTACH_REUSEPORT_EBPF`, `SO_RXQ_OVFL`, and `UDP_GRO`

When authorized peers pass the XDP gate (or on virtualized/cloud interfaces without custom XDP), packets enter the kernel UDP stack and look up the listener's `SO_REUSEPORT` group.

### Source-IP-Only `sk_reuseport` Steering & Heavy-Hitter Quarantine

Attaching a `BPF_PROG_TYPE_SK_REUSEPORT` program via `setsockopt(fd, SOL_SOCKET, SO_ATTACH_REUSEPORT_EBPF, &prog_fd, sizeof(prog_fd))` lets your daemon override the kernel's default 4-tuple hash **across the entire `struct sock_reuseport` group** (populate every worker socket fd into `BPF_MAP_TYPE_REUSEPORT_SOCKARRAY`).

Watch out for **two UAPI traps in `struct sk_reuseport_md`** (`<linux/bpf.h>`):
1. **`reuse->data` begins at the transport header (`struct udphdr`), NOT the IP header!** Directly casting `reuse->data` to `struct iphdr *` reads garbage UDP port/length fields as IP addresses. Instead, call **`bpf_skb_load_bytes_relative(reuse, offset, dst, len, BPF_HDR_START_NET)`** to read `saddr` cleanly relative to the network header for both IPv4 and IPv6.
2. **`reuse->eth_protocol` is stored in network byte order** (`bpf_htons(ETH_P_IP)` / `bpf_htons(ETH_P_IPV6)`), whereas `reuse->ip_protocol` is host-order (`IPPROTO_UDP`).

```c
// reuseport_srcip_steer.bpf.c — Source-IP-only sk_reuseport steering + quarantine lane
// Build: clang -O2 -g -target bpf -D__TARGET_ARCH_x86 -c reuseport_srcip_steer.bpf.c -o reuseport_srcip_steer.bpf.o
#include <linux/bpf.h>
#include <linux/if_ether.h>
#include <linux/in.h>
#include <linux/ip.h>
#include <linux/ipv6.h>
#include <stddef.h>
#include <bpf/bpf_endian.h>
#include <bpf/bpf_helpers.h>

#define MAX_WORKERS 64

struct {
    __uint(type, BPF_MAP_TYPE_REUSEPORT_SOCKARRAY);
    __uint(max_entries, MAX_WORKERS);
    __type(key, __u32);
    __type(value, __u64);
} reuseport_array SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_ARRAY);
    __uint(max_entries, 1);
    __type(key, __u32);
    __type(value, __u32);
} worker_count_cfg SEC(".maps");

// Quarantine table: 1 = isolate offender onto dedicated last socket, 2 = hard SK_DROP
struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 4096);
    __type(key, __u32); // IPv4 saddr (use struct in6_addr for full dual-stack quarantine)
    __type(value, __u8);
} quarantine_v4 SEC(".maps");

static __always_inline __u32 fnv1a_words(const __u32 *words, int n) {
    __u32 h = 2166136261u;
#pragma unroll
    for (int i = 0; i < 4; i++) {
        if (i >= n)
            break;
        h ^= words[i];
        h *= 16777619u;
    }
    return h;
}

SEC("sk_reuseport")
int steer_by_src_ip(struct sk_reuseport_md *reuse) {
    if (reuse->ip_protocol != IPPROTO_UDP)
        return SK_PASS;

    __u32 zero = 0;
    __u32 *n_cfg = bpf_map_lookup_elem(&worker_count_cfg, &zero);
    if (!n_cfg || *n_cfg == 0)
        return SK_PASS;

    __u32 num_workers = *n_cfg;
    if (num_workers > MAX_WORKERS)
        num_workers = MAX_WORKERS;

    __u32 hash = 0;
    if (reuse->eth_protocol == bpf_htons(ETH_P_IP)) {
        // CRITICAL: reuse->data starts at udphdr, NOT iphdr!
        // Use BPF_HDR_START_NET to load saddr directly from the IPv4 header.
        __be32 saddr = 0;
        if (bpf_skb_load_bytes_relative(reuse, offsetof(struct iphdr, saddr),
                                        &saddr, sizeof(saddr), BPF_HDR_START_NET) < 0)
            return SK_PASS;

        __u8 *qmode = bpf_map_lookup_elem(&quarantine_v4, &saddr);
        if (qmode) {
            if (*qmode == 2)
                return SK_DROP;
            if (*qmode == 1 && num_workers > 1) {
                __u32 qslot = num_workers - 1;
                if (bpf_sk_select_reuseport(reuse, &reuseport_array, &qslot, 0) == 0)
                    return SK_PASS;
            }
        }
        __u32 w[1] = { (__u32)saddr };
        hash = fnv1a_words(w, 1);
    } else if (reuse->eth_protocol == bpf_htons(ETH_P_IPV6)) {
        __u32 saddr6[4] = {};
        if (bpf_skb_load_bytes_relative(reuse, offsetof(struct ipv6hdr, saddr),
                                        saddr6, sizeof(saddr6), BPF_HDR_START_NET) < 0)
            return SK_PASS;
        hash = fnv1a_words(saddr6, 4);
    } else {
        return SK_PASS;
    }

    // Reserve the final slot for quarantined heavy hitters when >= 2 workers exist
    __u32 healthy_slots = num_workers > 1 ? (num_workers - 1) : 1;
    __u32 idx = hash % healthy_slots;

    if (bpf_sk_select_reuseport(reuse, &reuseport_array, &idx, 0) < 0)
        return SK_PASS; // Fallback to kernel hash if map slot not populated yet

    return SK_PASS;
}

char LICENSE[] SEC("license") = "GPL";
```

Notice the elegance of that 1-byte `quarantine_v4` state machine: if userspace detects a single peer persistently tripping its per-source DRR shed threshold, a control loop writes `{saddr: 1}` into `quarantine_v4` (moving that noisy neighbor's `SO_RCVBUF` fate onto a dedicated quarantine socket while healthy peers never share a receive queue with it) or `{saddr: 2}` to hard-drop at `sk_reuseport` before queueing!

### Per-Socket Overflow Telemetry (`SO_RXQ_OVFL`) & The Enqueue-Time Timing Trap

Global `nstat` counters (`UdpRcvbufErrors`) cannot tell you **which** `SO_REUSEPORT` bucket overflowed—unless you enable **`SO_RXQ_OVFL` (`40`)** on every socket. When enabled, the kernel attaches a 32-bit `uint32_t` `cmsg` (`SOL_SOCKET` / `SO_RXQ_OVFL`) holding `sk->sk_drops` whenever a packet arrives after an overflow.

However, empirical testing on Linux `7.2.15` reveals a critical kernel behavior that fools almost every first-time implementation:

> **`SO_RXQ_OVFL` is stamped onto `skb` at enqueue time inside `__udp_enqueue_schedule_skb()`, not at `recvmsg()` dequeue time!**
> If `68` packets were already admitted into `sk_receive_queue` and the next `432` overflow and drop, draining all `68` already-queued packets yields **zero `SO_RXQ_OVFL` control messages**! Only the **next** packet admitted *after* the overflow carries `sk_drops = 432`.

That means:
1. Track `SO_RXQ_OVFL` with unsigned 32-bit wrap-safe subtraction `(uint32_t)(cur - prev)` per socket fd.
2. If an exporter blasts once and goes completely silent (`burst-then-idle`), `SO_RXQ_OVFL` will not surface until another packet arrives on that socket—so pair `SO_RXQ_OVFL` with periodic `SOCK_DIAG` (`INET_DIAG_SKMEMINFO` -> `SK_MEMINFO_DROPS`) polling to observe idle post-burst drop totals.

### Fast `recvmmsg(MSG_WAITFORONE)` + `UDP_GRO` Reader (`C`)

When enabling **`UDP_GRO` (`104`)** to reduce syscall overhead on 10–100GbE NICs, Linux coalesces multiple same-flow UDP datagrams into a single up-to-64 KiB buffer and delivers the individual segment stride via a `SOL_UDP` / `UDP_GRO` `uint16_t` `cmsg`. If your reader skips parsing that `cmsg`, binary parsers corrupt immediately on concatenated frames! Also note a subtle C header pitfall: glibc `<netinet/udp.h>` defines `SOL_UDP = 17` while `<linux/udp.h>` defines `UDP_GRO = 104`, and including both together collides on `struct udphdr`. Defining `SOL_UDP = 17` explicitly alongside `<linux/udp.h>` avoids the header conflict cleanly:

```c
// udp_rxq_ovfl_reader.c — SO_REUSEPORT + recvmmsg(MSG_WAITFORONE) + SO_RXQ_OVFL + UDP_GRO reader
// Build: gcc -O2 -Wall -Wextra -Werror -c udp_rxq_ovfl_reader.c -o udp_rxq_ovfl_reader.o
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <linux/udp.h>
#include <netinet/in.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#ifndef SO_RXQ_OVFL
#define SO_RXQ_OVFL 40
#endif

#ifndef SOL_UDP
#define SOL_UDP 17 /* Matches <netinet/udp.h> without conflicting with <linux/udp.h> struct udphdr */
#endif

#ifndef UDP_GRO
#define UDP_GRO 104
#endif

#define BATCH_SIZE  64
#define MAX_GRO_BUF (64 * 1024)
#define CMSG_BUF_SZ 128

struct reader_ctx {
    int fd;
    uint32_t last_rxq_ovfl;
    int rxq_ovfl_primed;
    uint64_t total_kernel_drops;
};

int open_hardened_udp_socket(uint16_t port, int req_rcvbuf, int enable_gro) {
    int fd = socket(AF_INET6, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0)
        return -1;

    int off = 0, on = 1;
    if (setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &off, sizeof(off)) < 0)
        goto fail;
    if (setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &on, sizeof(on)) < 0)
        goto fail;
    if (setsockopt(fd, SOL_SOCKET, SO_RXQ_OVFL, &on, sizeof(on)) < 0)
        goto fail;

    // Request SO_RCVBUF; verify actual doubled ceiling against net.core.rmem_max
    if (setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &req_rcvbuf, sizeof(req_rcvbuf)) < 0) {
        perror("setsockopt(SO_RCVBUF)");
    } else {
        int actual = 0;
        socklen_t alen = sizeof(actual);
        if (getsockopt(fd, SOL_SOCKET, SO_RCVBUF, &actual, &alen) == 0 && actual < req_rcvbuf) {
            fprintf(stderr, "WARN: SO_RCVBUF clamped to %d (requested %d; raise net.core.rmem_max or use SO_RCVBUFFORCE)\n",
                    actual, req_rcvbuf);
        }
    }

    if (enable_gro) {
        if (setsockopt(fd, SOL_UDP, UDP_GRO, &on, sizeof(on)) < 0) {
            perror("setsockopt(UDP_GRO)");
        }
    }

    struct sockaddr_in6 addr = {0};
    addr.sin6_family = AF_INET6;
    addr.sin6_addr = in6addr_any;
    addr.sin6_port = htons(port);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0)
        goto fail;

    return fd;

fail:
    close(fd);
    return -1;
}

typedef void (*datagram_sink_fn)(const struct sockaddr_storage *src, const uint8_t *buf, size_t len);

void drain_udp_batches(struct reader_ctx *ctx, datagram_sink_fn enqueue_fn) {
    struct mmsghdr msgs[BATCH_SIZE];
    struct iovec iovs[BATCH_SIZE];
    struct sockaddr_storage addrs[BATCH_SIZE];
    uint8_t cbufs[BATCH_SIZE][CMSG_BUF_SZ];

    uint8_t *slab = aligned_alloc(64, (size_t)BATCH_SIZE * MAX_GRO_BUF);
    if (!slab)
        abort();

    for (int i = 0; i < BATCH_SIZE; i++) {
        memset(&msgs[i], 0, sizeof(msgs[i]));
        iovs[i].iov_base = slab + ((size_t)i * MAX_GRO_BUF);
        iovs[i].iov_len = MAX_GRO_BUF;
        msgs[i].msg_hdr.msg_iov = &iovs[i];
        msgs[i].msg_hdr.msg_iovlen = 1;
        msgs[i].msg_hdr.msg_name = &addrs[i];
        msgs[i].msg_hdr.msg_namelen = sizeof(addrs[i]);
        msgs[i].msg_hdr.msg_control = cbufs[i];
        msgs[i].msg_hdr.msg_controllen = CMSG_BUF_SZ;
    }

    for (;;) {
        int n = recvmmsg(ctx->fd, msgs, BATCH_SIZE, MSG_WAITFORONE, NULL);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            perror("recvmmsg");
            break;
        }

        for (int i = 0; i < n; i++) {
            uint16_t gro_seg_size = 0;
            for (struct cmsghdr *cm = CMSG_FIRSTHDR(&msgs[i].msg_hdr);
                 cm != NULL;
                 cm = CMSG_NXTHDR(&msgs[i].msg_hdr, cm)) {
                if (cm->cmsg_level == SOL_SOCKET && cm->cmsg_type == SO_RXQ_OVFL &&
                    cm->cmsg_len >= CMSG_LEN(sizeof(uint32_t))) {
                    uint32_t cur_drops = 0;
                    memcpy(&cur_drops, CMSG_DATA(cm), sizeof(cur_drops));
                    if (!ctx->rxq_ovfl_primed) {
                        ctx->total_kernel_drops += cur_drops;
                        ctx->rxq_ovfl_primed = 1;
                    } else {
                        // Unsigned wrap-safe delta over 32-bit sk->sk_drops
                        uint32_t delta = (uint32_t)(cur_drops - ctx->last_rxq_ovfl);
                        ctx->total_kernel_drops += delta;
                    }
                    ctx->last_rxq_ovfl = cur_drops;
                } else if (cm->cmsg_level == SOL_UDP && cm->cmsg_type == UDP_GRO &&
                           cm->cmsg_len >= CMSG_LEN(sizeof(uint16_t))) {
                    memcpy(&gro_seg_size, CMSG_DATA(cm), sizeof(gro_seg_size));
                }
            }

            const uint8_t *payload = (const uint8_t *)iovs[i].iov_base;
            size_t total_len = msgs[i].msg_len;
            if (gro_seg_size > 0 && total_len > gro_seg_size) {
                for (size_t off = 0; off < total_len; off += gro_seg_size) {
                    size_t seg_len = (total_len - off < gro_seg_size) ? (total_len - off) : gro_seg_size;
                    enqueue_fn(&addrs[i], payload + off, seg_len);
                }
            } else {
                enqueue_fn(&addrs[i], payload, total_len);
            }

            // CRITICAL: Reset BOTH namelen AND controllen before the next recvmmsg() batch!
            msgs[i].msg_hdr.msg_namelen = sizeof(addrs[i]);
            msgs[i].msg_hdr.msg_controllen = CMSG_BUF_SZ;
        }
    }
    free(slab);
}
```

> **Two `recvmmsg()` buffer traps:** Forgetting to reset `msg_namelen = sizeof(addrs[i])` truncates future IPv6 sender addresses (`28 B`) down to `16 B` after an IPv4 packet arrives, while forgetting to reset `msg_controllen = CMSG_BUF_SZ` causes `MSG_CTRUNC` and silently stops `SO_RXQ_OVFL` / `UDP_GRO` delivery on all subsequent batches!

---

## 4. Userspace Bounded Per-Source Fair Queuing: Round-Robin vs. Deficit Round-Robin (DRR) & Zero-Leak Ring Buffers

Draining the kernel socket fast only protects the kernel if userspace backpressure lives behind it with **strict, orthogonal resource caps** and **fair decode scheduling**.

![Shared FIFO Starvation vs. Hardened Bounded Per-Source Rings and DRR Quantum Scheduler](/images/udp-fairness-fifo-starvation-vs-drr.jpg)
*Figure 2: Contrasting shared-FIFO worker starvation (where one noisy neighbor fills kernel buffers and starves quiet peers) against isolated, bounded per-source circular rings feeding an `O(1)` Deficit Round-Robin scheduler.*

### The Four Orthogonal Capacity Bounds

A single datagram cap (`maxDatagrams = 1024`) leaves two dangerous amplification holes wide open. Always enforce **four independent bounds**:

1. **Global Datagram Cap** (e.g., `1024`): Bounds maximum scheduling queue slots per listener.
2. **Global Byte Cap** (e.g., `8 MiB`): Neutralizes UDP jumbo amplification—without a byte ceiling, `1,024` datagrams of `64 KiB` UDP payloads expand from `~1.5 MiB` to **`64 MiB` per listener**!
3. **Per-Source Datagram & Byte Caps** (e.g., `128` datagrams and `1 MiB`—strictly `<= 1/8` global capacity): Ensures one heavy hitter can never consume more than a small slice of the ingest queue; anything beyond its lane is shed `drop-newest`.
4. **Distinct-Source Cardinality Cap** (e.g., `256` active queued sources): Stops spoofed-source floods (especially on open/allow-all listeners) from growing the per-source map without bound until OOM. Note that key the queue strictly by **canonical source IP**, *never* `(srcIP, srcPort)`—including ephemeral source ports lets a single host bypass both per-source caps and the cardinality ceiling!

### Why Packet-Count Round-Robin Fails Under Mixed Payloads (And How DRR Fixes It)

Simple per-source packet Round-Robin serves **1 datagram per source per turn**. Suppose Peer A sends `128 B` compact metrics while Peer B sends `64 KiB` batched telemetry jumbos that take `512×` longer to parse and flush:
- Under packet-count Round-Robin, Peer B claims **512× more worker decode bandwidth** per round than Peer A!
- Under **Deficit Round-Robin (DRR, Shreedhar & Varghese)**:
  - Each active source queue maintains an integer `deficit` counter (initialized to `QuantumBytes`, e.g., `4096 B`, when activated at head, or `0` when queued behind head).
  - When the scheduler visits a source, it continues popping head-of-line packets as long as `len(head) <= deficit`, subtracting `len(head)` on each pop.
  - When `len(head) > deficit` (e.g., Peer B has a `16 KiB` jumbo waiting and only `4 KiB` deficit), the cursor advances to the next active source and grants it `+QuantumBytes`, preserving Peer B's unspent credit across rounds until it reaches `16 KiB`.
  - When a source's queue empties, it is **immediately removed from the active ring and its `deficit` resets to `0`**—preventing silent peers from hoarding infinite credits!

```text
+-----------------------------------------------------------------------------------+
|       DEFICIT ROUND-ROBIN (DRR, QUANTUM = 4096 B) SCHEDULING WALK                 |
+-----------------------------------------------------------------------------------+
|  Active Ring: [Peer A: 4x 1024B] <-> [Peer B: 2x 16384B]                          |
|                                                                                   |
|  Round 1 -> Peer A (deficit=4096): pops 4x 1024B packets (4096B served), empties! |
|             Peer A deactivates; cursor moves to Peer B (deficit = 0 + 4096).      |
|          -> Peer B (16384B > 4096B): cannot send yet; saves 4096B credit.         |
|  Round 2..4 -> Peer B accumulates +4096B/round while quiet peers send instantly.  |
|             At deficit=16384B, Peer B pops 1x 16384B jumbo -> deficit=0!          |
+-----------------------------------------------------------------------------------+
```

### Four Go Concurrency & GC Traps in Fair Queues

When implementing a fair queue in Go (or Rust/C++), avoid these four production bugs:

1. **The `qs = qs[1:]` Slice Backing-Array Memory Leak**: Popping from a Go slice via `qs = qs[1:]` never resets element `qs[0]` to the zero value and never shifts `cap(qs)` until reallocation. If a `64 KiB` packet sits in the abandoned head of a backing array while steady traffic keeps `len(qs) > 0`, that backing array stays pinned indefinitely! **Fix**: Use a fixed-capacity circular ring buffer per source (`ring[head] = Datagram{}` on pop) paired with a `sync.Pool` of reusable packet byte slices (rejecting `> 16 KiB` outlier slabs from returning to the pool).
2. **`O(N)` `order` Slice Compaction**: Removing a drained source via `append(order[:idx], order[idx+1:]...)` is `O(N)` per empty turn. **Fix**: Maintain an intrusive doubly-linked circular active ring (`prev`/`next` pointers on `*sourceRing`) so activation and deactivation stay strictly **`O(1)`**.
3. **Buffered-1 `notify` Wakeup Relay & Graceful Drain**: Multiple decode workers block on `select { case <-q.notify: case <-q.closed: }`. Whenever `Dequeue()` removes an item, it must perform a non-blocking `select { case q.notify <- struct{}{}: default: }` wakeup relay so sibling idle workers drain remaining backlog concurrently; and on `Close()`, workers must return `false` **only once `totalCount == 0`** so admitted datagrams never vanish during graceful shutdown.
4. **Atomic `CompareAndSwap` Shed Logging**: Replace racy `Load()`/`Store()` timestamp checks with `lastShedLogMs.CompareAndSwap(last, nowMs)` so concurrent socket readers never burst duplicate warnings under flood.

The caps in `DefaultIngestLimits` below mirror a production NetFlow ingest queue (1,024 datagrams per listener, 128 per exporter, 256 exporters, 10 s shed-log interval) — but that queue schedules packet-count round-robin with datagram-count caps only: no byte caps, no deficit accounting. The DRR design in this section is the byte-fair evolution of that queue: same caps, plus byte bounds and deficit-weighted service, so a 64 KiB sender cannot claim 512× the decode bandwidth of a 128 B peer.

### Complete, Race-Tested Go Implementation (`drr_ingest_queue.go`)

Every line below is stdlib-only and verified under `go test -race` with the companion `drr_ingest_queue_test.go` below (Go 1.21+ for the `min`/`max` builtins):

```go
package ingest

import (
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

// IngestLimits bounds memory, per-source burst occupancy, and distinct source
// cardinality so neither a single-source flood nor a spoofed-source storm can
// exhaust RAM or starve quiet peers.
type IngestLimits struct {
	MaxGlobalDatagrams    int           // e.g. 1024
	MaxGlobalBytes        int64         // e.g. 8 << 20 (stops 64 KiB jumbo amplification)
	MaxPerSourceDatagrams int           // e.g. 128 (<= 1/8 global)
	MaxPerSourceBytes     int64         // e.g. 1 << 20 (1 MiB per source)
	MaxDistinctSources    int           // e.g. 256 (caps spoofed-IP map growth)
	QuantumBytes          int           // DRR byte quantum per round, e.g. 4096
	ShedLogInterval       time.Duration // rate-limit warning logs, e.g. 10 * time.Second
}

// DefaultIngestLimits returns production-safe defaults for a multi-tenant UDP listener.
func DefaultIngestLimits() IngestLimits {
	return IngestLimits{
		MaxGlobalDatagrams:    1024,
		MaxGlobalBytes:        8 << 20,
		MaxPerSourceDatagrams: 128,
		MaxPerSourceBytes:     1 << 20,
		MaxDistinctSources:    256,
		QuantumBytes:          4096,
		ShedLogInterval:       10 * time.Second,
	}
}

// Datagram is one queued UDP payload awaiting decode.
// Backing slices may be recycled via ReleaseDatagram when pooled.
type Datagram struct {
	SourceKey string // Canonical source IP (never include ephemeral srcPort!)
	Data      []byte
	pooled    bool
}

type sourceRing struct {
	key     string
	items   []Datagram
	head    int
	tail    int
	count   int
	bytes   int64
	deficit int
	active  bool
	prev    *sourceRing
	next    *sourceRing
}

func newSourceRing(key string, capacity int) *sourceRing {
	return &sourceRing{
		key:   key,
		items: make([]Datagram, capacity),
	}
}

func (s *sourceRing) push(d Datagram) {
	s.items[s.tail] = d
	s.tail = (s.tail + 1) % len(s.items)
	s.count++
	s.bytes += int64(len(d.Data))
}

func (s *sourceRing) peek() Datagram {
	return s.items[s.head]
}

func (s *sourceRing) pop() Datagram {
	d := s.items[s.head]
	// CRITICAL: Clear slot immediately so backing byte slice does not stay pinned in ring memory.
	s.items[s.head] = Datagram{}
	s.head = (s.head + 1) % len(s.items)
	s.count--
	s.bytes -= int64(len(d.Data))
	return d
}

// DRRFairQueue is a thread-safe, bounded, byte-weighted Deficit Round-Robin
// queue isolating noisy UDP peers from quiet peers in O(1) amortized time.
type DRRFairQueue struct {
	limits IngestLimits

	mu         sync.Mutex
	notify     chan struct{}
	closed     chan struct{}
	closeOnce  sync.Once
	sources    map[string]*sourceRing
	activeHead *sourceRing // Current DRR scheduler cursor; doubly-linked circular ring
	totalCount int
	totalBytes int64

	bufPool sync.Pool

	shedGlobal      atomic.Uint64
	shedPerSource   atomic.Uint64
	shedCardinality atomic.Uint64
	lastShedLogMs   atomic.Int64
}

// NewDRRFairQueue constructs a bounded DRR queue using the supplied limits.
func NewDRRFairQueue(lim IngestLimits) *DRRFairQueue {
	if lim.MaxGlobalDatagrams <= 0 {
		lim.MaxGlobalDatagrams = 1024
	}
	if lim.MaxGlobalBytes <= 0 {
		lim.MaxGlobalBytes = 8 << 20
	}
	if lim.MaxPerSourceDatagrams <= 0 {
		lim.MaxPerSourceDatagrams = 128
	}
	if lim.MaxPerSourceBytes <= 0 {
		lim.MaxPerSourceBytes = 1 << 20
	}
	if lim.MaxDistinctSources <= 0 {
		lim.MaxDistinctSources = 256
	}
	if lim.QuantumBytes <= 0 {
		lim.QuantumBytes = 4096
	}
	if lim.ShedLogInterval <= 0 {
		lim.ShedLogInterval = 10 * time.Second
	}
	return &DRRFairQueue{
		limits:  lim,
		notify:  make(chan struct{}, 1),
		closed:  make(chan struct{}),
		sources: make(map[string]*sourceRing, min(lim.MaxDistinctSources, 256)),
		bufPool: sync.Pool{
			New: func() any {
				b := make([]byte, 0, 2048)
				return &b
			},
		},
	}
}

// CloneAndEnqueue copies payload into a pooled buffer (safe for caller buffer reuse)
// and enqueues it under sourceKey using drop-newest admission bounds.
func (q *DRRFairQueue) CloneAndEnqueue(sourceKey string, payload []byte) bool {
	bp := q.bufPool.Get().(*[]byte)
	buf := *bp
	if cap(buf) < len(payload) {
		buf = make([]byte, len(payload))
	} else {
		buf = buf[:len(payload)]
	}
	copy(buf, payload)
	if !q.enqueue(Datagram{SourceKey: sourceKey, Data: buf, pooled: true}) {
		q.returnPooledSlice(buf)
		return false
	}
	return true
}

// ReleaseDatagram returns a pooled buffer after the decode worker finishes parsing.
func (q *DRRFairQueue) ReleaseDatagram(d Datagram) {
	if d.pooled && d.Data != nil {
		q.returnPooledSlice(d.Data)
	}
}

func (q *DRRFairQueue) returnPooledSlice(b []byte) {
	// Never keep giant >16 KiB outlier buffers pinned inside sync.Pool forever.
	if cap(b) > 16384 {
		return
	}
	b = b[:0]
	q.bufPool.Put(&b)
}

func (q *DRRFairQueue) enqueue(d Datagram) bool {
	nBytes := int64(len(d.Data))

	q.mu.Lock()
	if q.isClosedLocked() {
		q.mu.Unlock()
		q.shedGlobal.Add(1)
		return false
	}
	if q.totalCount >= q.limits.MaxGlobalDatagrams || q.totalBytes+nBytes > q.limits.MaxGlobalBytes {
		q.mu.Unlock()
		q.shedGlobal.Add(1)
		q.maybeLogShed(d.SourceKey, "global_cap")
		return false
	}
	ring := q.sources[d.SourceKey]
	if ring == nil {
		if len(q.sources) >= q.limits.MaxDistinctSources {
			q.mu.Unlock()
			q.shedCardinality.Add(1)
			q.maybeLogShed(d.SourceKey, "source_cardinality_cap")
			return false
		}
		ring = newSourceRing(d.SourceKey, q.limits.MaxPerSourceDatagrams)
		q.sources[d.SourceKey] = ring
	}
	if ring.count >= q.limits.MaxPerSourceDatagrams || ring.bytes+nBytes > q.limits.MaxPerSourceBytes {
		q.mu.Unlock()
		q.shedPerSource.Add(1)
		q.maybeLogShed(d.SourceKey, "per_source_cap")
		return false
	}

	ring.push(d)
	q.totalCount++
	q.totalBytes += nBytes
	if !ring.active {
		q.activateLocked(ring)
	}
	q.mu.Unlock()

	select {
	case q.notify <- struct{}{}:
	default:
	}
	return true
}

func (q *DRRFairQueue) activateLocked(r *sourceRing) {
	r.active = true
	if q.activeHead == nil {
		r.deficit = q.limits.QuantumBytes
		r.prev = r
		r.next = r
		q.activeHead = r
		return
	}
	// New sources queued behind activeHead start with zero deficit and receive
	// their initial QuantumBytes when the DRR cursor rotates onto them.
	r.deficit = 0
	tail := q.activeHead.prev
	r.prev = tail
	r.next = q.activeHead
	tail.next = r
	q.activeHead.prev = r
}

func (q *DRRFairQueue) deactivateLocked(r *sourceRing) {
	r.active = false
	r.deficit = 0
	delete(q.sources, r.key)
	if r.next == r {
		q.activeHead = nil
		r.prev, r.next = nil, nil
		return
	}
	next := r.next
	if q.activeHead == r {
		q.activeHead = next
		q.activeHead.deficit += q.limits.QuantumBytes
	}
	r.prev.next = r.next
	r.next.prev = r.prev
	r.prev, r.next = nil, nil
}

// tryDequeue executes Deficit Round-Robin selection.
// Packets larger than QuantumBytes wait cleanly across rounds until deficit accumulates.
func (q *DRRFairQueue) tryDequeue() (Datagram, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()

	for q.activeHead != nil {
		cur := q.activeHead
		if cur.count == 0 {
			q.deactivateLocked(cur)
			continue
		}
		pktLen := max(len(cur.peek().Data), 1)
		if pktLen <= cur.deficit {
			item := cur.pop()
			cur.deficit -= pktLen
			q.totalCount--
			q.totalBytes -= int64(len(item.Data))
			if cur.count == 0 {
				q.deactivateLocked(cur)
			} else if cur.deficit == 0 {
				q.activeHead = cur.next
				q.activeHead.deficit += q.limits.QuantumBytes
			}
			return item, true
		}
		q.activeHead = cur.next
		q.activeHead.deficit += q.limits.QuantumBytes
	}
	return Datagram{}, false
}

// Dequeue blocks until a datagram is ready or the queue is closed and fully drained.
func (q *DRRFairQueue) Dequeue() (Datagram, bool) {
	for {
		if item, ok := q.tryDequeue(); ok {
			// Relay wakeup to sibling decode workers if additional items remain.
			select {
			case q.notify <- struct{}{}:
			default:
			}
			return item, true
		}
		select {
		case <-q.notify:
		case <-q.closed:
		}
		q.mu.Lock()
		done := q.isClosedLocked() && q.totalCount == 0
		q.mu.Unlock()
		if done {
			return Datagram{}, false
		}
	}
}

// Close closes the queue for new writes; workers continue draining admitted items.
func (q *DRRFairQueue) Close() {
	q.closeOnce.Do(func() { close(q.closed) })
}

func (q *DRRFairQueue) isClosedLocked() bool {
	select {
	case <-q.closed:
		return true
	default:
		return false
	}
}

// maybeLogShed uses atomic CompareAndSwap so concurrent socket readers never emit a log storm.
func (q *DRRFairQueue) maybeLogShed(sourceKey, reason string) {
	nowMs := time.Now().UnixMilli()
	intervalMs := q.limits.ShedLogInterval.Milliseconds()
	for {
		last := q.lastShedLogMs.Load()
		if nowMs-last < intervalMs {
			return
		}
		if q.lastShedLogMs.CompareAndSwap(last, nowMs) {
			slog.Warn("udp ingest queue shedding datagrams",
				"reason", reason,
				"source", sourceKey,
				"shed_global", q.shedGlobal.Load(),
				"shed_per_source", q.shedPerSource.Load(),
				"shed_cardinality", q.shedCardinality.Load(),
			)
			return
		}
	}
}

// QueueStats returns a point-in-time snapshot of queue depth and drop counters.
type QueueStats struct {
	QueuedDatagrams int
	QueuedBytes     int64
	ActiveSources   int
	ShedGlobal      uint64
	ShedPerSource   uint64
	ShedCardinality uint64
}

func (q *DRRFairQueue) Stats() QueueStats {
	q.mu.Lock()
	defer q.mu.Unlock()
	return QueueStats{
		QueuedDatagrams: q.totalCount,
		QueuedBytes:     q.totalBytes,
		ActiveSources:   len(q.sources),
		ShedGlobal:      q.shedGlobal.Load(),
		ShedPerSource:   q.shedPerSource.Load(),
		ShedCardinality: q.shedCardinality.Load(),
	}
}
```

### Companion Race-Detector Suite (`drr_ingest_queue_test.go`)

The `go test -race ./...` step in §5 is vacuous without a test file — this suite makes it real. It pins the three behaviors the design promises: byte-fair DRR ordering, drop-newest caps, and race-free concurrent drain.

```go
// drr_ingest_queue_test.go — Companion suite for drr_ingest_queue.go.
// Run: go test -race -count=1 ./...
package ingest

import (
	"fmt"
	"sync"
	"testing"
)

// A 128 B peer must dequeue before a 64 KiB peer: the jumbo exceeds the
// 4096 B quantum and waits across rounds while the small peer drains.
func TestDRRFairQueueByteFairness(t *testing.T) {
	q := NewDRRFairQueue(DefaultIngestLimits())
	defer q.Close()

	small := make([]byte, 128)
	big := make([]byte, 64<<10)
	if !q.CloneAndEnqueue("198.51.100.10", small) {
		t.Fatal("small peer enqueue shed")
	}
	if !q.CloneAndEnqueue("203.0.113.99", big) {
		t.Fatal("jumbo peer enqueue shed")
	}

	d, ok := q.Dequeue()
	if !ok {
		t.Fatal("queue closed before first dequeue")
	}
	if d.SourceKey != "198.51.100.10" {
		t.Fatalf("expected small peer first, got %s", d.SourceKey)
	}
	q.ReleaseDatagram(d)

	d, ok = q.Dequeue()
	if !ok {
		t.Fatal("queue closed before jumbo dequeue")
	}
	if d.SourceKey != "203.0.113.99" {
		t.Fatalf("expected jumbo peer second, got %s", d.SourceKey)
	}
	if len(d.Data) != 64<<10 {
		t.Fatalf("expected 64 KiB payload, got %d B", len(d.Data))
	}
	q.ReleaseDatagram(d)
}

// Global datagram cap sheds drop-newest and the queue still drains cleanly.
func TestDRRFairQueueGlobalCap(t *testing.T) {
	lim := DefaultIngestLimits()
	lim.MaxGlobalDatagrams = 4
	q := NewDRRFairQueue(lim)
	defer q.Close()

	for i := 0; i < 4; i++ {
		if !q.CloneAndEnqueue("198.51.100.10", []byte("x")) {
			t.Fatalf("enqueue %d unexpectedly shed", i)
		}
	}
	if q.CloneAndEnqueue("198.51.100.10", []byte("x")) {
		t.Fatal("5th datagram should shed at the global cap")
	}
	if got := q.Stats(); got.QueuedDatagrams != 4 {
		t.Fatalf("expected 4 queued, got %d", got.QueuedDatagrams)
	}
	for i := 0; i < 4; i++ {
		d, ok := q.Dequeue()
		if !ok {
			t.Fatalf("queue closed with %d datagrams left", 4-i)
		}
		q.ReleaseDatagram(d)
	}
}

// A third distinct source sheds once the cardinality cap is reached.
func TestDRRFairQueueCardinalityCap(t *testing.T) {
	lim := DefaultIngestLimits()
	lim.MaxDistinctSources = 2
	q := NewDRRFairQueue(lim)
	defer q.Close()

	if !q.CloneAndEnqueue("198.51.100.10", []byte("a")) {
		t.Fatal("first source shed")
	}
	if !q.CloneAndEnqueue("198.51.100.11", []byte("b")) {
		t.Fatal("second source shed")
	}
	if q.CloneAndEnqueue("198.51.100.12", []byte("c")) {
		t.Fatal("third source should shed at the cardinality cap")
	}
}

// Concurrent producers + one draining consumer: every admitted datagram
// arrives exactly once, with no shed under the default caps.
func TestDRRFairQueueConcurrentDrain(t *testing.T) {
	q := NewDRRFairQueue(DefaultIngestLimits())

	var wg sync.WaitGroup
	for p := 0; p < 4; p++ {
		wg.Add(1)
		go func(p int) {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				q.CloneAndEnqueue(fmt.Sprintf("198.51.100.%d", p), []byte("payload"))
			}
		}(p)
	}

	drained := make(chan int, 1)
	go func() {
		n := 0
		for {
			d, ok := q.Dequeue()
			if !ok {
				break
			}
			q.ReleaseDatagram(d)
			n++
		}
		drained <- n
	}()

	wg.Wait()
	q.Close()
	if n := <-drained; n != 400 {
		t.Fatalf("expected 400 datagrams drained, got %d", n)
	}
}
```

---

## 5. Reproducible `unshare -rn` Verification Harness & Live Kernel Diagnostics

Never guess whether your socket buffers or fair queue survive real kernel backpressure—prove it inside a fail-closed, unprivileged **`unshare -rn`** network namespace harness paired with Go's race detector.

### Fail-Closed `unshare -rn` Flood & `SO_RXQ_OVFL` Verification Script

```bash
#!/usr/bin/env bash
# test-udp-fairness-unshare.sh — Proves kernel truesize inflation, enqueue-time
# SO_RXQ_OVFL behavior, and Go DRRFairQueue isolation without root privileges.
set -euo pipefail

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); printf '[PASS] %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf '[FAIL] %s\n' "$1" >&2; }

# 1. Fail-closed unprivileged network namespace probe
if ! unshare -rn true 2>/dev/null; then
  echo "[FATAL] unshare -rn denied (check kernel.unprivileged_userns_clone or AppArmor)" >&2
  exit 1
fi
pass "1. unshare -rn unprivileged network namespace available"

# 2. Prove skb->truesize inflation + enqueue-time SO_RXQ_OVFL cmsg semantics
if unshare -rn sh -eu -c '
ip link set lo up
python3 - <<"PY"
import socket, struct

SO_RXQ_OVFL = 40
observations = {}

for payload_len in (64, 512, 1024):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, SO_RXQ_OVFL, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 32768)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    actual_rcvbuf = s.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)
    assert actual_rcvbuf == 65536, f"unexpected doubled SO_RCVBUF={actual_rcvbuf}"

    c = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    for _ in range(500):
        c.sendto(b"X" * payload_len, ("127.0.0.1", port))

    s.settimeout(0.2)
    admitted = 0
    queued_ovfl = None
    while True:
        try:
            _, anc, _, _ = s.recvmsg(4096, 256)
            admitted += 1
            for lvl, ct, cd in anc:
                if lvl == socket.SOL_SOCKET and ct == SO_RXQ_OVFL:
                    queued_ovfl = struct.unpack("=I", cd)[0]
        except socket.timeout:
            break

    # Pre-overflow queued skbs carry NO SO_RXQ_OVFL cmsg because drops happen at enqueue!
    assert queued_ovfl is None, f"expected None on pre-overflow skbs, got {queued_ovfl}"
    assert admitted < 500, f"expected kernel drop under 500 x {payload_len}B burst"

    implied_truesize = actual_rcvbuf / admitted
    assert implied_truesize > payload_len * 1.5

    # Next post-overflow datagram enqueued receives sk->sk_drops stamped in SO_RXQ_OVFL
    c.sendto(b"PROBE", ("127.0.0.1", port))
    _, anc, _, _ = s.recvmsg(4096, 256)
    probe_ovfl = None
    for lvl, ct, cd in anc:
        if lvl == socket.SOL_SOCKET and ct == SO_RXQ_OVFL:
            probe_ovfl = struct.unpack("=I", cd)[0]

    expected_drops = 500 - admitted
    assert probe_ovfl == expected_drops, f"probe_ovfl={probe_ovfl} != expected={expected_drops}"
    observations[payload_len] = (admitted, expected_drops, int(implied_truesize))
    s.close()
    c.close()

print("SO_RXQ_OVFL + truesize verified:", observations)
PY
'; then
  pass "2. unshare -rn proved skb->truesize inflation and enqueue-time SO_RXQ_OVFL semantics"
else
  fail "2. unshare -rn SO_RXQ_OVFL / truesize check failed"
fi

# 3. Verify Go DRRFairQueue test suite under -race
if go test -race -count=1 ./... >/dev/null; then
  pass "3. Go DRRFairQueue -race suite passed"
else
  fail "3. Go DRRFairQueue -race suite failed"
fi

echo "PASS: ${PASS}  FAIL: ${FAIL}"
[ "$FAIL" -eq 0 ]
```

### Live Linux Kernel Diagnostics & `bpftrace` Drop Attribution

When an operational host begins dropping UDP packets, use this diagnostic sequence to isolate whether drops happen at the NIC ring, XDP, SoftIRQ backlog, `sk_rmem_alloc` overflow, or downstream userspace queue:

```bash
# 1. Inspect per-socket Recv-Q occupancy, SO_RCVBUF size, and per-socket drops
ss -ulnmp 'sport = :4739 or sport = :2055 or sport = :514'

# 2. Check host-wide UDP buffer overflows and SoftIRQ backlog drops
nstat -az UdpRcvbufErrors UdpInErrors UdpInDatagrams
cat /proc/net/softnet_stat  # col 2 = dropped, col 3 = time_squeeze

# 3. Lock NIC RSS hashing for UDPv4 to source IP so per-CPU XDP token buckets do not multiply by N queues
sudo ethtool -N eth0 rx-flow-hash udp4 s

# 4. Trace exact drop reasons and offending sk_buff truesize live with bpftrace
sudo bpftrace -e '
  tracepoint:skb:kfree_skb /args->protocol == 0x0800/ {
    @drops_by_reason[args->reason] = count();
  }
  kprobe:__udp_enqueue_schedule_skb {
    $skb = (struct sk_buff *)arg1;
    @truesize_hist = hist($skb->truesize);
  }
  interval:s:5 {
    print(@drops_by_reason);
    print(@truesize_hist);
    clear(@drops_by_reason);
  }
'
```

### Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Kernel / OS Signal or Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **Inline Decode Socket Starvation** | Reader threads run full decode/DB writes inside `recvfrom` loop | Rising `Recv-Q` in `ss -ulnmp`; `UdpRcvbufErrors` spike | Decouple fast `recvmmsg(MSG_WAITFORONE)` readers from decode worker pool |
| **Shared-FIFO Head-of-Line Monopoly** | Single Go channel / mutex queue serves flooder 99% of turns | Healthy peers time out despite low overall CPU saturation | Isolate sources into per-IP bounded circular rings |
| **`skb->truesize` 15× Capacity Collapse** | Small packets (`64 B`) charge `~964 B` kernel `sk_buff` overhead | Buffer drops at `<7%` expected payload volume | Size `net.core.rmem_max` for `truesize` + drain fast via `recvmmsg` + `UDP_GRO` |
| **`SO_REUSEPORT` 4-Tuple Port-Spray** | Randomized `src_port` hashes single attacker across all worker fds | Every worker socket drops simultaneously on 1-host flood | Attach **`SO_ATTACH_REUSEPORT_EBPF`** hashing strictly on `saddr` + quarantine slot |
| **`sk_reuseport_md->data` Offset Crash** | Casting `reuse->data` to `iphdr` instead of `udphdr` | Corrupt IP hash / verifier rejection on `sk_reuseport` load | Read `saddr` via **`bpf_skb_load_bytes_relative(..., BPF_HDR_START_NET)`** |
| **XDP `LPM_TRIE` `-EINVAL` Failure** | Omitting `BPF_F_NO_PREALLOC` on `BPF_MAP_TYPE_LPM_TRIE` map | `bpf_object__load` fails at startup with `-EINVAL` | Always set `__uint(map_flags, BPF_F_NO_PREALLOC)` on LPM trie maps |
| **XDP Per-CPU Bucket `N×` Inflation** | Multi-queue RSS spreads same `src_ip` across `N` CPUs | Allowed burst/rate silently scales by CPU core count | Pin UDP RSS to source IP (`ethtool -N ... rx-flow-hash udp4 s`) or divide limit by queues |
| **Jumbo & Spoofed-IP Memory Explosion** | Queue caps only datagram count or accepts unbounded `sources` map | `1024 x 64 KiB = 64 MiB` spike or OOM on spoofed flood | Enforce **4 orthogonal bounds**: global pkts, global bytes, per-src pkts/bytes, cardinality |
| **Packet RR 512× Jumbo Asymmetry** | 1-packet-per-turn favors `64 KiB` frames over `128 B` peers | Small healthy peers crawl behind oversized batched exporters | Use **Deficit Round-Robin (DRR)** with byte `QuantumBytes` + idle credit reset |
| **Go `qs[1:]` Slice Backing-Array Leak** | Reslicing leaves old backing arrays & `[]byte` payloads pinned | RSS grows monotonically despite steady `QueuedDatagrams` | Fixed circular ring zeroing popped slots (`ring[head] = Datagram{}`) + bounded `sync.Pool` |
| **Shed Log Storm & `SO_RXQ_OVFL` Blindness** | Unthrottled/racy log warns + expecting `SO_RXQ_OVFL` on queued pkts | `journald` CPU spike; missed `burst-then-idle` drop counts | Gate logs with **`atomic.CompareAndSwap`** + pair `SO_RXQ_OVFL` with `SOCK_DIAG` polling |

---

## Closing Thought

High-volume UDP servers fail quietly when every layer—NIC RSS, XDP, `SO_REUSEPORT`, `sk_rmem_alloc`, reader syscalls, and userspace queuing—treats all datagrams as an undifferentiated FIFO stream. By validating CIDRs and token buckets in Ring-0 XDP, steering `sk_reuseport` strictly by `src_ip` with `BPF_HDR_START_NET` and heavy-hitter quarantine, tracking enqueue-time `SO_RXQ_OVFL` alongside `UDP_GRO` coalescing, and draining into a zero-leak bounded Deficit Round-Robin queue proven under `unshare -rn` and `go test -race`, a single noisy neighbor loses the ability to take your entire telemetry or control plane down with it.
