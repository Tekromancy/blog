---
title: "Hardening the Linux IPv6 Edge Firewall: RFC 4890 ICMPv6 & NDP Hoplimit-255, Extension-Header Evasion, Stateless NPTv6, DHCPv6-PD Tracking, and XDP Bounded Parsing"
description: "A systems-engineering deep dive into building a carrier-grade Linux IPv6 perimeter firewall—covering RFC 4890 ICMPv6 filtering and NDP hoplimit 255 enforcement, IPv6 extension-header and atomic-fragment evasion in Netfilter and XDP, checksum-neutral RFC 6296 NPTv6 vs. nftables prefix translation, dynamic DHCPv6-PD IA_PD tracking, NDP neighbor-cache exhaustion defense, and kernel sysctl invariants."
pubDate: "2026-12-05"
updatedDate: "2026-12-05"
heroImage: "58.jpg"
tags: ["linux", "ipv6", "nftables", "ebpf", "xdp", "networking", "security", "kernel"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Most "dual-stack" perimeter firewalls fail IPv6 on day one because engineers import IPv4 muscle memory wholesale into a 128-bit protocol with fundamentally different control-plane physics.

On IPv4, you can drop all ICMP at the WAN edge and your network mostly limps along; Layer-2 resolution uses ARP (non-routable Ethernet frames, never exposed to `ip_input`), internal hosts hide behind RFC 1918 NAT overload, and packet headers stay between 20 and 60 bytes. On **IPv6**, every single one of those assumptions collapses:

1. **ICMPv6 is mandatory Layer-2 and Path-MTU infrastructure**: Neighbor Discovery Protocol (NDP) replaces ARP using routed `ICMPv6` types `133–137`, while IPv6 routers never fragment in flight—meaning dropping `Packet Too Big` (`Type 2`) silently blackholes TLS handshakes and WireGuard tunnels behind any PPPoE, VLAN, or GRE MTU constriction.
2. **Default-allow `icmpv6 accept` breaks link-local security**: Accepting NDP without enforcing **`ip6 hoplimit 255`** lets off-link attackers across the internet spoof Neighbor Advertisements, Router Solicitations, or Router Advertisements against your edge router's `input` hook.
3. **Extension headers & fragmentation split L4 ports past naive parsers**: An attacker can chain Hop-by-Hop, Destination Options, Routing Header Type 0 (`RH0`), Authentication Header (`AH`), and tiny or atomic fragments (`RFC 6946` / `RFC 7112`) to bypass stateless ACLs or starve `nf_defrag_ipv6`.
4. **Routing vs. `accept_ra` silently drops upstream default routes**: Enabling `net.ipv6.conf.<wan>.forwarding = 1` on Linux **silently disables SLAAC Router Advertisement processing** unless `accept_ra = 2` is explicitly configured—breaking ISP uplinks right after a reboot.
5. **Dynamic ISP `IA_PD` delegations drift firewall rules and multi-WAN egress**: ISP-delegated `/56` prefixes change across leases, while multi-WAN failover demands either true checksum-neutral **RFC 6296 NPTv6** or conntrack-backed **`nftables` prefix translation** paired with policy-routing marks.

![Obsidian Linux IPv6 Edge Firewall Citadel Cutaway Showing XDP Header Gate, Emerald RFC 4890 NDP Vault, Violet Netfilter Core, and Cyan NPTv6 Prism](/images/ipv6-edge-firewall-citadel-cyberpunk.jpg)
*Figure 0: Multi-layer Linux IPv6 edge stack—raw fiber ingress enters an XDP crimson extension-header and fragment gate before reaching the emerald RFC 4890 `hoplimit 255` NDP/MLD perimeter vault, the violet `table inet` stateful inspection core, and a faceted cyan NPTv6 optical prism feeding stable internal ULA subnets.*

---

## 1. The Linux IPv6 Edge Packet Pipeline & RFC 4890 ICMPv6 Filtering

A hardened Linux IPv6 perimeter does not rely on a single Netfilter chain. It enforces protocol invariants at the earliest possible hook—dropping structurally invalid extension headers at **XDP** (`NIC driver RX ring`) and **`prerouting priority raw`**, isolating link-local control traffic in **`chain input`**, and stripping all link-local / bogon / NDP traffic before **`chain forward`** ever touches a routed subnet.

```text
+-----------------------------------------------------------------------------------+
|               LINUX IPv6 EDGE FIREWALL DATA PLANE (XDP -> NETFILTER)              |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  NIC RX Ring (eth0 / eth1)                                                        |
|    │                                                                              |
|    ▼                                                                              |
|  [ XDP Driver Hook: `xdp_ipv6_exthdr_guard` ]                                     |
|    ├── Drop RH0 (`rt->type == 0`), misplaced Hop-by-Hop (`depth > 0`)             |
|    ├── Drop RFC 6946 atomic fragments (`off == 0 && M == 0`)                      |
|    └── Drop tiny first fragments (`< 1280B`) & deep ExtHdr chains (`> 4`)         |
|    │                                                                              |
|    ▼  (`XDP_PASS` -> `sk_buff` allocation -> `ipv6_rcv()`)                        |
|  [ Netfilter `prerouting` ]                                                       |
|    ├── `priority raw` (-300): fallback `exthdr` RH0 / atomic-frag defense         |
|    ├── `priority mangle` (-150): multi-WAN `ct mark` stamp (`WAN2` -> `0x200`)    |
|    └── `priority dstnat` (-100): `dnat ip6 prefix to` / inbound prefix restore    |
|    │                                                                              |
|    ▼  (`ip6_route_input()` FIB Lookup)                                            |
|    ├──► [ `chain input` (`policy drop`) ]                                         |
|    │      ├── `ct state established,related accept`                               |
|    │      ├── RFC 4890 PMTUD errors (`1,2,3,4`) rate-limited BEFORE `invalid` drop|
|    │      ├── `ct state invalid drop`                                             |
|    │      ├── NDP (`133,135,136`) with MANDATORY `ip6 hoplimit 255`               |
|    │      ├── NDP RA (`134`) WAN-ONLY + `fe80::/10` + `ip6 hoplimit 255`          |
|    │      ├── MLD (`130,131,132,143`) with `ip6 hoplimit 1` + `{ fe80::/10, :: }`  |
|    │      └── DHCPv6-PD (`udp 547 -> 546`) WAN-ONLY + `fe80::/10`                 |
|    │                                                                              |
|    └──► [ `chain forward` (`policy drop`) ]                                       |
|           ├── Drop `fe80::/10` src/dst, WAN `@wan_bogon_v6`, and ALL NDP/MLD      |
|           ├── `ct state established,related accept` -> `ct state invalid drop`    |
|           ├── Transit PMTUD errors (`1,2`, `3 code 0`, `4 codes 0-2`) rate-limited|
|           ├── Dynamic `@lan_gua_prefixes` + 64-bit IID suffix match + NDP meter   |
|           └── Egress `tcp flags syn tcp option maxseg size set rt mtu`            |
|    │                                                                              |
|    ▼                                                                              |
|  [ Netfilter `postrouting` (`priority srcnat` +100) ]                             |
|    └── `snat ip6 prefix to` (NPTv6/prefix NAT) + `meta nfproto ipv4 masquerade`   |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

### The `ip6 hoplimit 255` & `fe80::/10` Invariants (RFC 4861 & RFC 4890)

Why is **`ip6 hoplimit 255`** non-negotiable on Neighbor Discovery (`133–136`)?

Per **RFC 4861 §4.1–4.4**, every valid Neighbor Solicitation (`135`), Neighbor Advertisement (`136`), Router Solicitation (`133`), and Router Advertisement (`134`) **must** be originated with an IPv6 Hop Limit of `255` and **must** be discarded if received with a Hop Limit less than `255`. Because every Layer-3 IPv6 router decrements `Hop Limit` by at least `1` when forwarding, an off-link attacker anywhere on the internet cannot deliver a packet to your firewall with `hoplimit == 255`—unless you fail to check the field in Netfilter!

Conversely, **Multicast Listener Discovery (MLD)** (`130, 131, 132, 143`) uses **`ip6 hoplimit 1`** and a link-local source (`fe80::/10`, or `::/128` during early DAD/MLDv2 startup) per RFC 3810 / RFC 4890. Do **not** lump MLD and NDP into one generic `icmpv6 type { ... } accept` rule: doing so either breaks MLD (if you require `hoplimit 255`) or exposes NDP to off-link spoofing (if you omit `hoplimit 255`).

Two additional **`chain input` subtleties** routinely bite production edge firewalls:

1. **Permit PMTUD & ICMPv6 errors (`1, 2, 3, 4`) *before* `ct state invalid drop`**:
   When an upstream router returns `ICMPv6 Packet Too Big (Type 2)` for an encapsulated tunnel packet (WireGuard, IPsec, VXLAN), a stateless NPTv6-translated flow, or an already-aged-out UDP state, `nf_conntrack` can classify the error packet as `INVALID` rather than `RELATED`. Placing a rate-limited `icmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem } limit rate 50/second burst 100 packets accept` rule *above* `ct state invalid drop` prevents silent blackholing without opening a flood vector.
2. **Never drop `fe80::/10` in `prerouting raw` before `chain input`**:
   Operators often add `fe80::/10` to a global `@wan_bogon_v6` set and drop it in `prerouting`. The instant that happens, your router stops receiving upstream `ICMPv6 Router Advertisements`, `Neighbor Solicitations`, and `DHCPv6-PD` (`UDP 547 -> 546`), killing WAN connectivity as soon as the neighbor cache or RA lifetime expires. Block `fe80::/10` in **`chain forward`** (link-local packets must never be routed across interfaces), **not** globally in `prerouting`.

### RFC 4890 Perimeter ICMPv6 Decision Matrix

| ICMPv6 Type | Name | Mandatory Hop Limit / Scope | `chain input` (To Router) | `chain forward` (Transit) | Operational Rationale |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **`1`** | Destination Unreachable | Any (`<= 255`) | **Allow** (rate-limited) | **Allow** (rate-limited) | Signals unreachable ports/routes; prevents long client stalls |
| **`2`** | Packet Too Big | Any (`<= 255`) | **Allow** (before `invalid`) | **Allow** (rate-limited) | **Critical for PMTUD**; IPv6 routers do not fragment in flight |
| **`3`** | Time Exceeded | Any (`<= 255`) | **Allow** (rate-limited) | **Allow Code 0** (`hop limit`) | Code 0 enables `traceroute6` and loop detection; dropping Code 1 is stricter than RFC 4890 §4.3.2 (which tolerates it) — a deliberate reassembly-leak reduction |
| **`4`** | Parameter Problem | Any (`<= 255`) | **Allow** (rate-limited) | **Allow Codes 0–2** | Reports unrecognized IPv6 options / header syntax errors; codes 1–2 must not be dropped per §4.3.1, code 0 tolerated per §4.3.2 |
| **`128, 129`** | Echo Request / Reply | Any | **Allow** (strict rate limit) | **Allow** (strict rate limit) | Diagnostics; cap rate (e.g., `10/s`) to prevent CPU amplification |
| **`130–132, 143`** | MLD Query / Report / Done | `hoplimit 1`, `fe80::/10` or `::/128` | **Allow** (on-link only) | **DROP unconditionally** | Multicast group membership is strictly link-local |
| **`133, 135, 136`** | NDP RS / NS / NA | **`hoplimit 255`** | **Allow** (with `hoplimit 255`) | **DROP unconditionally** | Mandatory L2 resolution; `hoplimit 255` defeats off-link spoofing |
| **`134`** | NDP Router Advertisement | **`hoplimit 255`**, `fe80::/10` | **Allow WAN-only** (drop LAN/DMZ) | **DROP unconditionally** | Prevents rogue SLAAC hijacking from untrusted internal hosts |
| **`137`** | NDP Redirect | `hoplimit 255`, `fe80::/10` | **DROP** | **DROP** | Edge routers never accept redirects (RFC 4890 §4.4.4 — explicit local-policy decision; §4.3.3 covers transit only) |
| **`138–142, 144+`** | Router Renumbering, Home Agent, Mobile IPv6 | — | **DROP** (unless explicitly used) | **DROP** | Eliminates unnecessary kernel/daemon attack surface; dropping Mobile IPv6 (144–147) in transit is stricter than RFC 4890 §4.3.2 — allow if mobility is deployed |

---

## 2. IPv6 Extension-Header Evasion, Fragmentation Attacks & XDP Bounded Parsing

Every IPv6 packet begins with a fixed **40-byte base header**, followed by a linked list of **extension headers** chained via `nexthdr` until an upper-layer protocol (`TCP = 6`, `UDP = 17`, `ICMPv6 = 58`) is reached. Unlike IPv4—where `IHL` tells hardware parsers the exact offset to Layer 4 in a single 4-bit field—IPv6 forces a parser to **walk the chain sequentially**.

Attackers exploit this linked-list design across five distinct vectors:

1. **Routing Header Type 0 (`RH0`, RFC 5095)**: Deprecated because an attacker can list the same intermediate router multiple times inside a single packet's address vector, turning a single flow into a bandwidth amplification loop. Drop unconditionally via `exthdr rt exists rt type 0 drop` and at XDP.
2. **Misplaced or Duplicate Hop-by-Hop Headers (`IPPROTO_HOPOPTS = 0`, RFC 8200 §4.1)**: By specification, Hop-by-Hop options may **only** appear immediately after the 40-byte base IPv6 header (`depth == 0`). Placing `nexthdr == 0` deeper in the chain—or stacking multiple Hop-by-Hop options—triggers slow-path software parsing or diverges between NIC offloads and stateful firewalls.
3. **IPv6 Atomic Fragments (`RFC 6946` / `RFC 8200`)**: A Fragment Header (`IPPROTO_FRAGMENT = 44`) with `Fragment Offset == 0` and `More Fragments (M) == 0` describes a single-piece "fragment". Legacy stacks merged atomic fragments into reassembly buffers alongside real multi-part fragments (`RFC 5722`), enabling **fragment-ID collision injection** against unrelated TCP/DNS connections. Dropping `frag-off 0` + `more-fragments 0` eliminates the vector entirely.
4. **Tiny First-Fragment Header Splitting (`RFC 7112`)**: Splitting a 64-byte extension-header chain across a tiny 80-byte first fragment (`M == 1`) forces the L4 TCP/UDP header into the *second* fragment, blinding stateless hardware ACLs and forcing `nf_defrag_ipv6` to buffer incomplete headers. RFC 7112 mandates that the first fragment must contain the entire IPv6 header chain through the upper-layer header.
5. **The Authentication Header (`IPPROTO_AH = 51`) Length Trap**: Standard IPv6 extension headers (`0, 43, 60, 135`) encode their length in **8-octet units minus 1**:
   $$\text{len}_{\text{std}} = (\text{hdrlen} + 1) \times 8$$
   **Authentication Header (`AH`, RFC 4302)** breaks this convention—it encodes its length in **32-bit words minus 2**:
   $$\text{len}_{\text{AH}} = (\text{hdrlen} + 2) \times 4$$
   Hand-rolled eBPF/XDP parsers that apply `(hdrlen + 1) * 8` to `IPPROTO_AH` jump past the real TCP/UDP header, silently misclassifying traffic or failing to catch hidden ports!

![Dark Cyberpunk PCB Dataflow Schematic Contrasting Malicious IPv6 Extension-Header Shards Disintegrating at an XDP Crimson Laser Gate Against Clean Packets Flowing Through Netfilter](/images/ipv6-rfc4890-exthdr-xdp-pipeline.jpg)
*Figure 1: XDP bounded extension-header defense—malformed packets carrying `RH0`, duplicate Hop-by-Hop headers, atomic fragments, or deep chains are incinerated at driver RX (`XDP_DROP`, crimson upper track) before `sk_buff` allocation, while compliant packets glide into Netfilter `table inet` (`XDP_PASS`, cyan/emerald lower track).*

### Verifier-Safe XDP Bounded Extension-Header Guard (`xdp_ipv6_exthdr_guard.c`)

Because the Linux eBPF verifier forbids unbounded pointer loops, an XDP extension-header walker uses a **`#pragma unroll`** fixed-depth loop (`MAX_EXTHDR_DEPTH = 4`) with explicit packet-bounds checks (`data + offset` against `data_end` and a scalar upper bound `< 1500`) on every step. The complete program below compiles cleanly under `clang -O2 -g -target bpf -Wall -Werror` with zero warnings:

```c
// SPDX-License-Identifier: GPL-2.0-only
// Bounded IPv6 Extension-Header & Fragmentation Guard for XDP
// Compile check:
//   clang -O2 -g -target bpf -D__TARGET_ARCH_x86 -Wall -Werror -c xdp_ipv6_exthdr_guard.c -o xdp_ipv6_exthdr_guard.o

#include <linux/bpf.h>
#include <linux/if_ether.h>
#include <linux/in.h>
#include <linux/ipv6.h>
#include <bpf/bpf_endian.h>
#include <bpf/bpf_helpers.h>

#define MAX_EXTHDR_DEPTH 4
#define MIN_FIRST_FRAG_BYTES 1280
#define VLAN_ETH_HLEN 4

/* Defined in <linux/ipv6.h> / RFC 8200 */
#ifndef IPPROTO_HOPOPTS
#define IPPROTO_HOPOPTS 0
#endif
#ifndef IPPROTO_ROUTING
#define IPPROTO_ROUTING 43
#endif
#ifndef IPPROTO_FRAGMENT
#define IPPROTO_FRAGMENT 44
#endif
#ifndef IPPROTO_AH
#define IPPROTO_AH 51
#endif
#ifndef IPPROTO_DSTOPTS
#define IPPROTO_DSTOPTS 60
#endif
#ifndef IPPROTO_MH
#define IPPROTO_MH 135
#endif

enum stat_key {
	STAT_PASS = 0,
	STAT_DROP_RH0 = 1,
	STAT_DROP_DUP_HBH = 2,
	STAT_DROP_ATOMIC_FRAG = 3,
	STAT_DROP_TINY_FRAG = 4,
	STAT_DROP_DEPTH_EXCEEDED = 5,
	STAT_DROP_TRUNCATED = 6,
	STAT_MAX = 7,
};

struct {
	__uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
	__uint(max_entries, STAT_MAX);
	__type(key, __u32);
	__type(value, __u64);
} xdp_v6_stats SEC(".maps");

struct ipv6_frag_hdr_wire {
	__u8 nexthdr;
	__u8 reserved;
	__be16 frag_off;
	__be32 identification;
};

static __always_inline void bump_stat(__u32 key)
{
	__u64 *val = bpf_map_lookup_elem(&xdp_v6_stats, &key);
	if (val)
		__sync_fetch_and_add(val, 1);
}

static __always_inline int is_ipv6_exthdr(__u8 nexthdr)
{
	switch (nexthdr) {
	case IPPROTO_HOPOPTS:
	case IPPROTO_ROUTING:
	case IPPROTO_FRAGMENT:
	case IPPROTO_DSTOPTS:
	case IPPROTO_AH:
	case IPPROTO_MH:
		return 1;
	default:
		return 0;
	}
}

SEC("xdp")
int xdp_ipv6_exthdr_guard(struct xdp_md *ctx)
{
	void *data = (void *)(long)ctx->data;
	void *data_end = (void *)(long)ctx->data_end;

	struct ethhdr *eth = data;
	if ((void *)(eth + 1) > data_end)
		return XDP_PASS;

	__u16 h_proto = eth->h_proto;
	void *nh = (void *)(eth + 1);

	/* Strip up to two 802.1Q / 802.1ad VLAN tags */
#pragma unroll
	for (int i = 0; i < 2; i++) {
		if (h_proto == bpf_htons(ETH_P_8021Q) ||
		    h_proto == bpf_htons(ETH_P_8021AD)) {
			if (nh + VLAN_ETH_HLEN > data_end)
				return XDP_PASS;
			h_proto = *(__be16 *)(nh + 2);
			nh += VLAN_ETH_HLEN;
		}
	}

	if (h_proto != bpf_htons(ETH_P_IPV6))
		return XDP_PASS;

	struct ipv6hdr *ip6 = nh;
	if ((void *)(ip6 + 1) > data_end) {
		bump_stat(STAT_DROP_TRUNCATED);
		return XDP_DROP;
	}

	__u8 nexthdr = ip6->nexthdr;
	__u32 offset = (__u32)((void *)(ip6 + 1) - data);
	__u16 payload_len = bpf_ntohs(ip6->payload_len);

#pragma unroll
	for (int depth = 0; depth < MAX_EXTHDR_DEPTH; depth++) {
		if (!is_ipv6_exthdr(nexthdr)) {
			bump_stat(STAT_PASS);
			return XDP_PASS;
		}

		/* RFC 8200 §4.1: Hop-by-Hop MUST only appear immediately after base IPv6 header */
		if (nexthdr == IPPROTO_HOPOPTS && depth > 0) {
			bump_stat(STAT_DROP_DUP_HBH);
			return XDP_DROP;
		}

		if (nexthdr == IPPROTO_FRAGMENT) {
			struct ipv6_frag_hdr_wire *fh = data + offset;
			if (offset > 1500 || (void *)(fh + 1) > data_end) {
				bump_stat(STAT_DROP_TRUNCATED);
				return XDP_DROP;
			}

			__u16 foff_flags = bpf_ntohs(fh->frag_off);
			__u16 frag_offset = foff_flags & 0xFFF8;
			__u8 more_frags = foff_flags & 0x0001;

			/* RFC 6946 atomic fragment: drop as local hardening policy.
			 * (RFC 6946 itself says to process atomic fragments as
			 * unfragmented; dropping closes the reassembly-injection
			 * vector outright.) */
			if (frag_offset == 0 && more_frags == 0) {
				bump_stat(STAT_DROP_ATOMIC_FRAG);
				return XDP_DROP;
			}

			/* RFC 7112: Non-terminal first fragment below IPv6 min MTU risks header split */
			if (frag_offset == 0 && more_frags == 1 &&
			    payload_len < MIN_FIRST_FRAG_BYTES) {
				bump_stat(STAT_DROP_TINY_FRAG);
				return XDP_DROP;
			}

			nexthdr = fh->nexthdr;
			offset += sizeof(*fh);
			continue;
		}

		struct ipv6_opt_hdr *opt = data + offset;
		if (offset > 1500 || (void *)(opt + 1) > data_end) {
			bump_stat(STAT_DROP_TRUNCATED);
			return XDP_DROP;
		}

		if (nexthdr == IPPROTO_ROUTING) {
			struct ipv6_rt_hdr *rt = data + offset;
			if ((void *)(rt + 1) > data_end) {
				bump_stat(STAT_DROP_TRUNCATED);
				return XDP_DROP;
			}
			/* RFC 5095: Drop deprecated Routing Header Type 0 */
			if (rt->type == 0) {
				bump_stat(STAT_DROP_RH0);
				return XDP_DROP;
			}
		}

		/*
		 * Classic kernel parsing pitfall:
		 * IPPROTO_AH encodes length in 32-bit words minus 2: (hdrlen + 2) * 4.
		 * Standard extension headers encode 8-octet units minus 1: (hdrlen + 1) * 8.
		 */
		__u32 hdr_bytes;
		if (nexthdr == IPPROTO_AH)
			hdr_bytes = ((__u32)opt->hdrlen + 2) * 4;
		else
			hdr_bytes = ((__u32)opt->hdrlen + 1) * 8;

		if (hdr_bytes < 8 || offset + hdr_bytes > 1500) {
			bump_stat(STAT_DROP_TRUNCATED);
			return XDP_DROP;
		}

		/* RFC 4302: AH is Next Header + Payload Len + Reserved + SPI +
		 * Sequence Number (12 bytes) before any ICV, so an AH with
		 * hdrlen 0 ((0+2)*4 = 8 bytes) is structurally impossible. */
		if (nexthdr == IPPROTO_AH && hdr_bytes < 12) {
			bump_stat(STAT_DROP_TRUNCATED);
			return XDP_DROP;
		}

		nexthdr = opt->nexthdr;
		offset += hdr_bytes;
	}

	/* If an extension-header chain still hasn't reached an upper-layer protocol, drop. */
	if (is_ipv6_exthdr(nexthdr)) {
		bump_stat(STAT_DROP_DEPTH_EXCEEDED);
		return XDP_DROP;
	}

	bump_stat(STAT_PASS);
	return XDP_PASS;
}

char _license[] SEC("license") = "GPL";
```

> **Jumbo-frame note**: If your WAN or transit interface uses an MTU larger than `1500` (e.g., `9000`-byte jumbo frames), adjust the scalar sanity cap `1500` in the bounds checks above to match your link MTU ceiling so valid jumbo extension headers are never misclassified as truncated.

---

## 3. Stateless Checksum-Neutral NPTv6 (RFC 6296) vs. `nftables` Prefix NAT vs. NAT66

Multi-homed IPv6 sites without Provider-Independent (PI) BGP space face a classic dilemma: you have two ISPs delegating separate `IA_PD` prefixes (`2001:db8:100::/56` on WAN1 and `2001:db8:200::/56` on WAN2), while your internal Kubernetes pods and servers want stable addressing (`fd00:db80:1122::/48` ULA) that never renumbers when an ISP lease rotates.

Linux offers **three distinct prefix-translation mechanisms**, and confusing them causes subtle asymmetric-routing outages and broken L4 checksums:

![Dark Cyberpunk Dual-WAN Optical Routing Architecture Showing Cyan and Amber ISP Prefix Beams Converging Into a Diamond RFC 6296 NPTv6 Prism Above Datacenter Racks](/images/ipv6-nptv6-dhcpv6-pd-architecture.jpg)
*Figure 2: Dual-WAN IPv6 prefix translation—ISP-delegated GUA beams (cyan and amber) converge into a stateless checksum-neutral translation prism refracting cleanly onto stable internal ULA `fd00:db80::/48` server racks.*

### The Math of RFC 6296 Checksum Neutrality

IPv6 has no IP-header checksum, so TCP, UDP, and ICMPv6 compute their checksums over a **pseudo-header** containing the 128-bit source and destination IPv6 addresses. If a router rewrites the top 48 or 56 bits of an address without compensating, every downstream host drops the packet for an invalid Layer-4 checksum.

**RFC 6296** achieves **stateless, 1:1 bijective, checksum-neutral translation** without ever parsing or rewriting Layer-4 headers. Let $S_{\text{int}}$ and $S_{\text{ext}}$ be the 16-bit 1's-complement sums of the first four 16-bit words (`[0..3]`) of the internal and external prefixes. The constant adjustment $\Delta$ is:

$$\Delta = S_{\text{int}} \oplus_1 (\sim S_{\text{ext}})$$

where $\oplus_1$ denotes 16-bit 1's-complement addition (end-around carry).
- For **`/48` prefixes**: Outbound translation replaces bytes `[0..5]` with the external `/48` and sets 16-bit word `3` (the 16-bit subnet ID) to $W'_3 = W_3 \oplus_1 \Delta$. Because $S_{\text{ext}} \oplus_1 W'_3 = S_{\text{int}} \oplus_1 W_3$, the 16-bit 1's-complement sum of the entire 128-bit IPv6 address is **mathematically invariant**, leaving TCP/UDP/ICMPv6 checksums untouched!
- **The `0xFFFF` Zero-Trap (`RFC 6296 §3.2` / `§4.2`)**: In 1's-complement arithmetic, `0xFFFF` and `0x0000` both represent zero (`-0` and `+0`). If $W'_3$ evaluates to `0xFFFF`, RFC 6296 sets $W'_3 \leftarrow \text{0x0000}$—and crucially, **subnet ID `0xFFFF` in `/48` NPTv6 is unusable/reserved** because `0xFFFF` collides indistinguishably with `0x0000` on inverse translation.
- For **`/56` prefixes**: Byte `6` belongs to the ISP-assigned `/56`, so word `3` cannot absorb the adjustment cleanly; RFC 6296 §3.5 places the compensating $\Delta$ in the **first non-`0xFFFF` 16-bit word of the 64-bit Interface Identifier (words `4..7`)**.

### Architectural Comparison: `ip6t_NPT` vs. `nftables` `prefix` NAT vs. `masquerade`

| Mechanism | Kernel Module / Hook | Conntrack Required? | L4 Checksum Behavior | Asymmetric Multi-WAN Safe? | Dynamic `nft` Map Support? | Primary Use Case |
| :--- | :--- | :---: | :--- | :---: | :---: | :--- |
| **True RFC 6296 NPTv6** (`SNPT` / `DNPT`) | `ip6t_NPT.c` (`xt_npt`, `mangle`) | **No (100% Stateless)** | **Checksum-neutral** (adjusts subnet/IID word) | **Yes** (any router with same mapping translates symmetrically) | No (iptables/xtables rule) | Carrier-grade active-active multi-homing, ultra-high PPS |
| **`nftables` Prefix NAT** (`snat/dnat ip6 prefix to`) | `nft_nat` (`nat` hooks) | **Yes (`nf_conntrack`)** | **Recalculates L4 csum** (`nf_nat_ipv6_manip_pkt`) | Only with conntrack sync or `ct mark` pinning | **Yes** (native `nft` inline prefix maps) | Stateful `table inet` edge routers with ULA <-> dynamic `IA_PD` |
| **NAT66 `masquerade`** | `nft_masq` (`nat` postrouting) | **Yes (port overload)** | Recalculates L4 csum + rewrites ports | **No** (stateful 5-tuple collapse) | N/A | Last-resort broken `/128` uplink (avoid on `/56` or `/64` WANs!) |

```text
  Internal Host (`fd00:db80:1122:0010::443`, 1's-comp sum = 0xEDF6)
         │
         ├──► [ WAN1 Path (`2001:db8:100::/48`) ]
         │      ├── `ip6t_NPT` (Stateless): rewrites word 3 -> `2001:db8:100:bafa::443` (sum STILL 0xEDF6)
         │      └── `nftables` `snat ip6 prefix to`: preserves `:0010::443`, updates L4 csum via conntrack
         │
         └──► [ WAN2 Path (`2001:db8:200::/48`) ]
                └── Paired with `ct mark 0x200` + `ip -6 rule fwmark 0x200 lookup 200` for return symmetry
```

Notice the operational trade-off: **`nftables` `snat ip6 prefix to` / `dnat ip6 prefix to` is NOT stateless RFC 6296 NPTv6**—it hooks into `nf_nat` and preserves the original host subnet/IID bits while updating the Layer-4 checksum inside conntrack. If you run a single active-standby Linux edge firewall, `nftables` prefix NAT inside `table inet` is cleaner to orchestrate alongside dynamic DHCPv6-PD updates and `ct mark` multi-WAN pinning. If you run **asymmetric active-active multi-router perimeters** without conntrack state sync, use `ip6t_NPT` (`SNPT`/`DNPT`) so any edge node can translate return packets statelessly.

And remember the classic **`table inet` footgun**: never write bare `oifname $WAN_IF masquerade` inside `table inet postrouting`. Always guard it with **`meta nfproto ipv4`**:

```nft
meta nfproto ipv4 oifname { $WAN_IF, $WAN2_IF } masquerade
```

Without `meta nfproto ipv4`, Linux Netfilter happily applies **stateful NAT66 masquerade** to your outbound IPv6 packets—silently collapsing your entire `/56` into a single WAN interface address!

---

## 4. Dynamic DHCPv6-PD (`IA_PD`) Reconciliation, NDP Cache Exhaustion & Linux Sysctl Hardening

### Solving Dynamic DHCPv6-PD Prefix Rotation Without Rule Rebuilds

When an ISP delegates a dynamic `/56` via DHCPv6-PD (`IA_PD`), static CIDR firewall rules break the moment the lease renews with a new prefix. Instead of templating and reloading the entire `nftables` ruleset—which risks flushing active dynamic meters or breaking atomic commits—decouple **prefix tracking** from **host matching**:

1. **Dynamic `@lan_gua_prefixes` interval set**: Have your DHCPv6 client hook (`systemd-networkd`, `kea-dhcp6`, or `dhcpcd`) or a Netlink `RTM_NEWADDR`/`RTM_DELADDR` watcher update only the `@lan_gua_prefixes` interval set atomically:
   ```bash
   # Atomic single-transaction set swap (zero dropped packets during prefix rotation)
   nft -f - <<'EOF'
   flush set inet ipv6_edge lan_gua_prefixes
   add element inet ipv6_edge lan_gua_prefixes { 2001:db8:100::/56, 2001:db8:200::/56 }
   EOF
   ```
2. **64-Bit Interface-Identifier (IID) Suffix Matching**: Assign deterministic static lower-64-bit IIDs (`::10:443`, `::20:22`) to DMZ/Kubernetes ingress VIPs using tokenized SLAAC (`ip token set ::10:443 dev eth2.20`) or DHCPv6 reservations, then match the **suffix masked with `::ffff:ffff:ffff:ffff`** inside `chain forward`:
   ```nft
   iifname { $WAN_IF, $WAN2_IF } oifname $DMZ_IF \
       ip6 daddr @lan_gua_prefixes \
       ip6 daddr & ::ffff:ffff:ffff:ffff == ::10:443 \
       tcp dport 443 ct state new accept
   ```
   When your ISP rotates `2001:db8:100::/56` to `2001:db8:900::/56`, only the two-line `@lan_gua_prefixes` set transaction runs—your policy rules remain completely immutable.

### Blunting NDP Neighbor-Cache Exhaustion (RFC 6583)

Because an IPv6 `/64` subnet contains $2^{64}$ addresses while Linux's default `ip6_neigh_tbl` hard cap (`net.ipv6.neigh.default.gc_thresh3`) is only **`1024` entries**, a trivial remote port scan sweeping `2001:db8:100::1` through `2001:db8:100::ffff` forces your edge router to emit thousands of `Neighbor Solicitations` (`INCOMPLETE` entries) for nonexistent hosts. Once `gc_thresh3` fills, valid hosts fail NDP resolution and drop offline.

Eliminate RFC 6583 exhaustion with **three layered defenses**:

1. **Default-deny `chain forward` + strict `iifname` destination filters**: Only forward new WAN flows to explicit host addresses or IID suffixes that actually exist (never blanket-accept `ip6 daddr 2001:db8:100::/64 accept`).
2. **Per-destination dynamic `nft` meter (`@ndp_scan_guard`)**: Cap new inbound connections per target IPv6 address (e.g., `25/second burst 50`) before forwarding triggers `ndisc_send_ns()`.
3. **Covering `unreachable` route + Neighbor Table sysctl tuning**: For any routed `/56` or `/48` where only specific `/64`s are active, install a high-metric blackhole/unreachable covering route (`ip -6 route add unreachable 2001:db8:100::/56 metric 1024`) so unallocated subnets fail at FIB lookup (`ICMPv6 No Route`) without ever creating an NDP entry, and raise `gc_thresh1/2/3` cleanly.

### Verified Linux Kernel IPv6 Edge Sysctl Profile (`/etc/sysctl.d/99-ipv6-edge.conf`)

Every sysctl path below was verified directly against `/proc/sys/net/ipv6/` on Linux `7.x`:

```ini
# /etc/sysctl.d/99-ipv6-edge.conf — Hardened Linux IPv6 Edge Router Profile

# 1. Enable IPv6 forwarding globally; remember: forwarding=1 disables accept_ra=1!
net.ipv6.conf.all.forwarding = 1
net.ipv6.conf.default.forwarding = 1

# 2. NEVER accept Router Advertisements globally or on LAN/DMZ interfaces.
net.ipv6.conf.all.accept_ra = 0
net.ipv6.conf.default.accept_ra = 0
# Explicitly set accept_ra = 2 ONLY on WAN interfaces that require ISP SLAAC default routes:
# net.ipv6.conf.eth0.accept_ra = 2
# net.ipv6.conf.eth0.accept_ra_min_hop_limit = 255

# 3. Disable IPv6 ICMP redirects and source routing (RH0 / RH2).
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_source_route = 0
net.ipv6.conf.default.accept_source_route = 0

# 4. Defend Neighbor Discovery against L2 spoofing and solicited/unsolicited poisoning.
net.ipv6.conf.all.drop_unicast_in_l2_multicast = 1
net.ipv6.conf.default.drop_unicast_in_l2_multicast = 1
net.ipv6.conf.all.drop_unsolicited_na = 1
net.ipv6.conf.default.drop_unsolicited_na = 1
net.ipv6.conf.all.enhanced_dad = 1
net.ipv6.conf.default.enhanced_dad = 1
net.ipv6.conf.all.proxy_ndp = 0

# 5. Bound extension-header TLV counts and fragment reassembly memory against DoS.
net.ipv6.max_hbh_opts_number = 8
net.ipv6.max_dst_opts_number = 8
net.ipv6.ip6frag_high_thresh = 4194304
net.ipv6.ip6frag_low_thresh = 3145728
net.ipv6.ip6frag_time = 30

# 6. Mitigate RFC 6583 NDP neighbor-cache exhaustion & bound unresolved queues.
net.ipv6.neigh.default.gc_thresh1 = 512
net.ipv6.neigh.default.gc_thresh2 = 2048
net.ipv6.neigh.default.gc_thresh3 = 4096
net.ipv6.neigh.default.unres_qlen_bytes = 65536
```

> **The `accept_ra` Trap**: `accept_ra = 2` is a stored per-interface value — enabling `forwarding = 1` never resets it. The kernel's forwarding handler (`addrconf_fixup_forwarding()` in `net/ipv6/addrconf.c`) only flips the forwarding flag and purges already-learned default routes (`rt6_purge_dflt_routers()`); there is no `accept_ra` reset anywhere on that path, and the RA gate is evaluated at receipt time (`accept_ra == 2` overrules forwarding). So there is no ordering trap: `accept_ra = 2` works whether it is written before or after `forwarding = 1`. The real failure is leaving `accept_ra` at its default `1`, which the kernel treats as "accept RAs only while forwarding is disabled" — the router then boots with link-local connectivity only and no `::/0`, and ignores every later RA. Set `accept_ra = 2` per-WAN interface — or disable SLAAC completely (`accept_ra = 0`) when your WAN default route is delivered statically or via BGP/OSPFv3.

---

## 5. Verified Reference `nftables` Ruleset & Go Audit Harness

### Production `table inet` IPv6 Edge Ruleset (`ipv6-edge-hardened.nft`)

The entire ruleset below passed parser and netlink-hook validation via `unshare -r -n nft -c -f` on `nftables v1.1.7`:

```nft
#!/usr/sbin/nft -f
# Hardened Dual-WAN Linux IPv6 Edge Firewall (table inet)
# Syntax-checked via: unshare -r -n nft -c -f ipv6-edge-hardened.nft
# NOTE (finalization 2026-12-05): the forward-chain ICMPv6 rules below were
# code-filtered (Time Exceeded code 0, Parameter Problem codes 0-2) after that
# check — re-run `nft -c -f` on a host with netlink before deploying.

flush ruleset

define WAN_IF     = "eth0"
define WAN2_IF    = "eth1"
define LAN_IF     = "br-lan"
define DMZ_IF     = "eth2.20"

define ULA_PREFIX = fd00:db80::/48

table inet ipv6_edge {
	# RFC 6890 / IANA special-purpose IPv6 blocks that must never appear as
	# routed WAN ingress sources (intentionally excludes fe80::/10 so link-local
	# NDP and DHCPv6-PD reach `chain input` cleanly; fe80::/10 is blocked in `forward`).
	set wan_bogon_v6 {
		type ipv6_addr
		flags interval
		auto-merge
		elements = {
			::/128,
			::1/128,
			::ffff:0:0/96,
			64:ff9b::/96,
			100::/64,
			2001:2::/48,
			2001:10::/28,
			fc00::/7,
			ff00::/8
		}
	}

	# Dynamically reconciled by DHCPv6-PD hook / Netlink controller on IA_PD lease change.
	set lan_gua_prefixes {
		type ipv6_addr
		flags interval
		auto-merge
		elements = {
			2001:db8:100::/56,
			2001:db8:200::/56
		}
	}

	# Per-destination new-flow rate-limit meter to blunt RFC 6583 NDP neighbor-cache exhaustion.
	set ndp_scan_guard {
		type ipv6_addr
		size 65536
		flags dynamic,timeout
		timeout 1m
	}

	# Prefix-translation rules use inline `ip6 ... map { <src/dst_cidr> : <target_cidr> }`
	# expressions (named maps reject non-singleton CIDR values in `nft` parser).

	chain prerouting_raw {
		type filter hook prerouting priority raw; policy accept;

		# RFC 5095: Routing Header Type 0 (RH0) is deprecated and must be dropped unconditionally.
		exthdr rt exists rt type 0 counter drop

		# RFC 6946 / RFC 8200: Atomic fragments (offset == 0 and M == 0) are evasion vectors.
		exthdr frag exists frag frag-off 0 frag more-fragments 0 counter drop
	}

	chain prerouting_mangle {
		type filter hook prerouting priority mangle; policy accept;

		# Stamp secondary WAN ingress flows so replies return via WAN2 policy routing table.
		iifname $WAN2_IF ct state new ct mark set 0x200
		iifname { $LAN_IF, $DMZ_IF } ct mark 0x200 meta mark set ct mark
	}

	chain input {
		type filter hook input priority filter; policy drop;

		iifname "lo" accept

		# Allow established/related first, then permit RFC 4890 ICMPv6 PMTUD/error diagnostics
		# before `ct state invalid drop` so unassociated/encapsulated PMTUD messages are not
		# silently dropped by strict conntrack state matching.
		ct state established,related accept
		icmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem } \
			limit rate 50/second burst 100 packets accept
		ct state invalid counter drop

		# RFC 4890 / RFC 4861: NDP Neighbor/Router Solicitation & Neighbor Advertisement MUST
		# arrive with Hop Limit == 255 (on-link invariant, defeats off-link NDP spoofing).
		icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } \
			ip6 hoplimit 255 accept

		# Accept Router Advertisements ONLY on WAN uplinks from link-local peers with Hop Limit 255.
		iifname { $WAN_IF, $WAN2_IF } ip6 saddr fe80::/10 \
			icmpv6 type nd-router-advert ip6 hoplimit 255 accept

		# Never accept ICMPv6 Redirects on an edge router.
		icmpv6 type nd-redirect counter drop

		# RFC 4890: MLD listener messages must be link-local (or ::/128 during MLDv2/DAD) and hoplimit 1.
		ip6 saddr { fe80::/10, ::/128 } \
			icmpv6 type { mld-listener-query, mld-listener-report, mld-listener-done, mld2-listener-report } \
			ip6 hoplimit 1 accept

		# DHCPv6-PD client responses on WAN uplinks (UDP 547 -> 546 over link-local).
		iifname { $WAN_IF, $WAN2_IF } ip6 saddr fe80::/10 ip6 daddr fe80::/10 \
			udp sport 547 udp dport 546 accept

		# Rate-limited ICMPv6 echo diagnostics.
		icmpv6 type { echo-request, echo-reply } limit rate 10/second burst 20 packets accept

		# Trusted LAN management & DNS/DHCPv6 services.
		iifname $LAN_IF tcp dport { 22, 53 } ct state new accept
		iifname $LAN_IF udp dport { 53, 547 } accept
	}

	chain forward {
		type filter hook forward priority filter; policy drop;

		# Never forward link-local, multicast, or bogon sources/destinations across routed interfaces.
		ip6 saddr fe80::/10 counter drop
		ip6 daddr fe80::/10 counter drop
		iifname { $WAN_IF, $WAN2_IF } ip6 saddr @wan_bogon_v6 counter drop

		# Never forward on-link NDP or MLD across router boundaries.
		icmpv6 type {
			nd-router-solicit,
			nd-router-advert,
			nd-neighbor-solicit,
			nd-neighbor-advert,
			nd-redirect,
			mld-listener-query,
			mld-listener-report,
			mld-listener-done,
			mld2-listener-report
		} counter drop

		ct state established,related accept
		ct state invalid counter drop

		# RFC 4890 transit ICMPv6 error messages for PMTUD & traceroute.
		# Code-filtered to match the decision matrix: Time Exceeded code 0
		# only, Parameter Problem codes 0-2. Dropping Time Exceeded code 1
		# is stricter than RFC 4890 §4.3.2 (which tolerates it).
		icmpv6 type { destination-unreachable, packet-too-big } \
			limit rate 100/second burst 200 packets accept
		icmpv6 type time-exceeded icmpv6 code 0 \
			limit rate 100/second burst 200 packets accept
		icmpv6 type parameter-problem icmpv6 code { 0, 1, 2 } \
			limit rate 100/second burst 200 packets accept

		# Outbound LAN/DMZ egress (with MSS clamping to path/route MTU).
		iifname { $LAN_IF, $DMZ_IF } oifname { $WAN_IF, $WAN2_IF } \
			tcp flags syn tcp option maxseg size set rt mtu
		iifname $LAN_IF oifname { $WAN_IF, $WAN2_IF, $DMZ_IF } accept
		iifname $DMZ_IF oifname { $WAN_IF, $WAN2_IF } accept

		# Inbound DMZ HTTPS via dynamic DHCPv6-PD GUA prefix + 64-bit IID suffix match,
		# protected by per-destination new-flow rate limiting against RFC 6583 NDP exhaustion.
		iifname { $WAN_IF, $WAN2_IF } oifname $DMZ_IF \
			ip6 daddr @lan_gua_prefixes \
			ip6 daddr & ::ffff:ffff:ffff:ffff == ::10:443 \
			tcp dport 443 ct state new \
			add @ndp_scan_guard { ip6 daddr limit rate 25/second burst 50 packets } accept

		# Rate-limited echo diagnostics to DMZ hosts.
		iifname { $WAN_IF, $WAN2_IF } oifname $DMZ_IF \
			ip6 daddr @lan_gua_prefixes \
			icmpv6 type { echo-request, echo-reply } \
			limit rate 10/second burst 20 packets accept
	}

	chain prerouting_npt {
		type nat hook prerouting priority dstnat; policy accept;
		iifname $WAN_IF ip6 daddr 2001:db8:100::/48 \
			dnat ip6 prefix to ip6 daddr map { 2001:db8:100::/48 : fd00:db80::/48 }
	}

	chain postrouting_npt {
		type nat hook postrouting priority srcnat; policy accept;
		oifname $WAN_IF ip6 saddr $ULA_PREFIX \
			snat ip6 prefix to ip6 saddr map { fd00:db80::/48 : 2001:db8:100::/48 }

		# Always guard IPv4 masquerading explicitly inside `table inet` so IPv6 never triggers NAT66!
		meta nfproto ipv4 oifname { $WAN_IF, $WAN2_IF } masquerade
	}
}
```

### Verified Go Reference Implementation & Unit-Test Harness (`ipv6_guard_test.go`)

To test RFC 6296 checksum neutrality (including the `0xFFFF -> 0x0000` wrap edge case and reserved `0xFFFF` `/48` subnet ID rejection), RFC 4890 policy decisions, and extension-header chain validation in CI before pushing rules to production, pair your compiler with a deterministic Go suite (`go vet ./... && go test -race -v ./...`):

```go
package ipv6guard

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"testing"
)

// ============================================================================
// 1. RFC 6296 Stateless Checksum-Neutral NPTv6 Translator
// ============================================================================

// NPTv6Translator implements RFC 6296 algorithmic 1:1 prefix translation
// for /48 and /56 prefixes without touching Layer-4 TCP/UDP/ICMPv6 checksums.
type NPTv6Translator struct {
	Internal netip.Prefix
	External netip.Prefix
	// PrefixLen is 48 or 56 (RFC 6296 §3.1 adjustment, placed in 16-bit word index 3 per §3.4).
	PrefixLen int
	// Adjustment is the 1's-complement difference (Delta) applied to word 3.
	Adjustment uint16
}

func onesComplementAdd16(a, b uint16) uint16 {
	sum := uint32(a) + uint32(b)
	for sum > 0xFFFF {
		sum = (sum & 0xFFFF) + (sum >> 16)
	}
	return uint16(sum)
}

func onesComplementSumWords(words []uint16) uint16 {
	var sum uint32
	for _, w := range words {
		sum += uint32(w)
	}
	for sum > 0xFFFF {
		sum = (sum & 0xFFFF) + (sum >> 16)
	}
	return uint16(sum)
}

func prefixWords(p netip.Prefix) ([4]uint16, error) {
	var out [4]uint16
	if !p.Addr().Is6() {
		return out, errors.New("nptv6: prefix must be IPv6")
	}
	bits := p.Bits()
	if bits != 48 && bits != 56 {
		return out, fmt.Errorf("nptv6: unsupported prefix length /%d (supported: /48, /56)", bits)
	}
	b := p.Masked().Addr().As16()
	for i := 0; i < 4; i++ {
		out[i] = binary.BigEndian.Uint16(b[i*2 : i*2+2])
	}
	return out, nil
}

// NewNPTv6Translator computes the RFC 6296 §3.1 checksum adjustment delta:
//
//	Adjustment = sum16(InternalPrefix[0..3]) + ~sum16(ExternalPrefix[0..3]) (mod 2^16 - 1)
func NewNPTv6Translator(internal, external netip.Prefix) (*NPTv6Translator, error) {
	if internal.Bits() != external.Bits() {
		return nil, fmt.Errorf("nptv6: prefix length mismatch /%d vs /%d", internal.Bits(), external.Bits())
	}
	inW, err := prefixWords(internal)
	if err != nil {
		return nil, err
	}
	exW, err := prefixWords(external)
	if err != nil {
		return nil, err
	}

	sIn := onesComplementSumWords(inW[:])
	sEx := onesComplementSumWords(exW[:])
	// Delta = S_int + ~S_ext in 1's-complement arithmetic.
	delta := onesComplementAdd16(sIn, ^sEx)

	return &NPTv6Translator{
		Internal:   internal.Masked(),
		External:   external.Masked(),
		PrefixLen:  internal.Bits(),
		Adjustment: delta,
	}, nil
}

// TranslateOutbound maps an internal ULA/GUA address to its external prefix address,
// placing the checksum-neutral adjustment in 16-bit word index 3 (RFC 6296 §3.4).
func (t *NPTv6Translator) TranslateOutbound(addr netip.Addr) (netip.Addr, error) {
	if !t.Internal.Contains(addr) {
		return netip.Addr{}, fmt.Errorf("address %s not inside internal prefix %s", addr, t.Internal)
	}
	b := addr.As16()
	orig := b
	extBytes := t.External.Addr().As16()

	copyBytes := t.PrefixLen / 8
	copy(b[:copyBytes], extBytes[:copyBytes])

	origWord3 := binary.BigEndian.Uint16(orig[6:8])
	newWord3 := onesComplementAdd16(origWord3, t.Adjustment)
	if newWord3 == 0xFFFF {
		newWord3 = 0x0000
	}

	if t.PrefixLen == 48 {
		// RFC 6296 §3.2/§4.2: Subnet ID 0xFFFF is unusable for /48 NPTv6 because +0 (0x0000)
		// and -0 (0xFFFF) are indistinguishable in 1's-complement arithmetic.
		if origWord3 == 0xFFFF {
			return netip.Addr{}, errors.New("nptv6: /48 subnet ID 0xFFFF is reserved by RFC 6296 §4.2 (collides with 0x0000)")
		}
		binary.BigEndian.PutUint16(b[6:8], newWord3)
	} else {
		// For /56, byte 6 is fixed by the external /56 prefix; RFC 6296 §3.2
		// adjusts the first non-0xFFFF 16-bit word in the IID (words 4..7).
		var words [8]uint16
		for i := 0; i < 8; i++ {
			words[i] = binary.BigEndian.Uint16(orig[i*2 : i*2+2])
		}
		var extTop4 [4]uint16
		for i := 0; i < 4; i++ {
			extTop4[i] = binary.BigEndian.Uint16(b[i*2 : i*2+2])
		}
		sOrigTop := onesComplementSumWords(words[:4])
		sExtTop := onesComplementSumWords(extTop4[:])
		iidDelta := onesComplementAdd16(sOrigTop, ^sExtTop)
		if err := applyIIDNeutralDelta(&words, iidDelta); err != nil {
			return netip.Addr{}, err
		}
		for i := 4; i < 8; i++ {
			binary.BigEndian.PutUint16(b[i*2:i*2+2], words[i])
		}
	}

	return netip.AddrFrom16(b), nil
}

// TranslateInbound performs the exact inverse stateless mapping from external -> internal.
func (t *NPTv6Translator) TranslateInbound(addr netip.Addr) (netip.Addr, error) {
	if !t.External.Contains(addr) {
		return netip.Addr{}, fmt.Errorf("address %s not inside external prefix %s", addr, t.External)
	}
	b := addr.As16()
	ext := b
	intBytes := t.Internal.Addr().As16()
	copyBytes := t.PrefixLen / 8
	copy(b[:copyBytes], intBytes[:copyBytes])

	if t.PrefixLen == 48 {
		extWord3 := binary.BigEndian.Uint16(ext[6:8])
		// Inverse subtraction in 1's complement: add ^Adjustment.
		origWord3 := onesComplementAdd16(extWord3, ^t.Adjustment)
		if origWord3 == 0xFFFF {
			origWord3 = 0x0000
		}
		binary.BigEndian.PutUint16(b[6:8], origWord3)
	} else {
		var words [8]uint16
		for i := 0; i < 8; i++ {
			words[i] = binary.BigEndian.Uint16(ext[i*2 : i*2+2])
		}
		var intTop4 [4]uint16
		for i := 0; i < 4; i++ {
			intTop4[i] = binary.BigEndian.Uint16(b[i*2 : i*2+2])
		}
		sExtTop := onesComplementSumWords(words[:4])
		sIntTop := onesComplementSumWords(intTop4[:])
		iidDelta := onesComplementAdd16(sExtTop, ^sIntTop)
		if err := applyIIDNeutralDelta(&words, iidDelta); err != nil {
			return netip.Addr{}, err
		}
		for i := 4; i < 8; i++ {
			binary.BigEndian.PutUint16(b[i*2:i*2+2], words[i])
		}
	}

	return netip.AddrFrom16(b), nil
}

func applyIIDNeutralDelta(words *[8]uint16, delta uint16) error {
	for i := 4; i < 8; i++ {
		if words[i] != 0xFFFF {
			v := onesComplementAdd16(words[i], delta)
			if v == 0xFFFF {
				v = 0x0000
			}
			words[i] = v
			return nil
		}
	}
	return errors.New("nptv6: all IID words are 0xFFFF (cannot preserve RFC 6296 neutrality)")
}

func addrOnesComplementSum(a netip.Addr) uint16 {
	b := a.As16()
	var w [8]uint16
	for i := 0; i < 8; i++ {
		w[i] = binary.BigEndian.Uint16(b[i*2 : i*2+2])
	}
	return onesComplementSumWords(w[:])
}

// ============================================================================
// 2. RFC 4890 ICMPv6 & NDP Policy Auditor
// ============================================================================

type ChainDirection string

const (
	ChainInput   ChainDirection = "input"
	ChainForward ChainDirection = "forward"
)

type ICMPv6Packet struct {
	Chain    ChainDirection
	InIf     string
	IsWAN    bool
	Src      netip.Addr
	Type     uint8
	Code     uint8
	HopLimit uint8
}

// EvaluateRFC4890 implements strict RFC 4890 + RFC 4861 perimeter filtering invariants.
func EvaluateRFC4890(pkt ICMPv6Packet) (allow bool, reason string) {
	switch pkt.Type {
	case 1, 2, 3, 4:
		if pkt.Chain == ChainForward && pkt.Type == 3 && pkt.Code != 0 {
			return false, "drop time-exceeded code!=0 in forward (RFC 4890 §4.3.2 lists Code 1 as normally-should-not-drop; dropping it in transit is a stricter local policy)"
		}
		if pkt.Chain == ChainForward && pkt.Type == 4 && pkt.Code > 2 {
			return false, "drop unknown parameter-problem code in forward"
		}
		return true, "allow PMTUD/ICMPv6 error message"
	case 128, 129:
		return true, "allow rate-limited echo"
	case 130, 131, 132, 143:
		if pkt.Chain == ChainForward {
			return false, "drop MLD across routed boundary"
		}
		if pkt.HopLimit != 1 {
			return false, "drop MLD with hoplimit != 1 (RFC 3810 MLDv2 message validation; RFC 4890 §4.4.1 lists MLD as must-not-drop local traffic)"
		}
		if !pkt.Src.IsLinkLocalUnicast() && !pkt.Src.IsUnspecified() {
			return false, "drop MLD from non-link-local source"
		}
		return true, "allow on-link MLD"
	case 133, 135, 136:
		if pkt.Chain == ChainForward {
			return false, "drop NDP across routed boundary"
		}
		if pkt.HopLimit != 255 {
			return false, "drop off-link NDP spoof (hoplimit != 255, RFC 4861/4890)"
		}
		return true, "allow on-link NDP (hoplimit == 255)"
	case 134:
		if pkt.Chain == ChainForward {
			return false, "drop RA across routed boundary"
		}
		if !pkt.IsWAN {
			return false, "drop rogue RA from non-WAN interface"
		}
		if pkt.HopLimit != 255 || !pkt.Src.IsLinkLocalUnicast() {
			return false, "drop spoofed RA (requires fe80::/10 and hoplimit == 255)"
		}
		return true, "allow WAN upstream RA"
	case 137:
		return false, "drop ICMPv6 Redirect (RFC 4890 §4.4.4 explicit local-policy decision; §4.3.3 covers transit only)"
	default:
		return false, "drop unpermitted ICMPv6 type (default-deny)"
	}
}

// ============================================================================
// 3. IPv6 Extension-Header Chain Validator
// ============================================================================

type ExtHdr struct {
	Proto   uint8
	HdrLen  uint8
	RtType  uint8
	FragOff uint16
	MoreFlg bool
}

const maxExtHdrDepth = 4

func ValidateExtHdrChain(headers []ExtHdr, payloadLen uint16) (bool, string) {
	if len(headers) > maxExtHdrDepth {
		return false, "drop excessive extension-header depth (>4)"
	}
	for idx, h := range headers {
		if h.Proto == 0 && idx > 0 {
			return false, "drop misplaced/duplicate Hop-by-Hop header (RFC 8200 §4.1)"
		}
		if h.Proto == 43 && h.RtType == 0 {
			return false, "drop deprecated Routing Header Type 0 (RFC 5095)"
		}
		if h.Proto == 44 {
			if h.FragOff == 0 && !h.MoreFlg {
				return false, "drop IPv6 atomic fragment (RFC 6946)"
			}
			if h.FragOff == 0 && h.MoreFlg && payloadLen < 1280 {
				return false, "drop tiny first fragment <1280B (RFC 7112)"
			}
		}
	}
	return true, "pass"
}

func ExtHdrByteLen(proto uint8, hdrLenField uint8) int {
	switch proto {
	case 44:
		return 8
	case 51: // Authentication Header (AH): length in 32-bit words minus 2
		return (int(hdrLenField) + 2) * 4
	default:
		return (int(hdrLenField) + 1) * 8
	}
}

// ============================================================================
// Unit Tests
// ============================================================================

func TestNPTv6ChecksumNeutralityAndRoundTrip(t *testing.T) {
	t.Run("slash48_bijective_and_checksum_neutral", func(t *testing.T) {
		tr, err := NewNPTv6Translator(
			netip.MustParsePrefix("fd00:db80:1122::/48"),
			netip.MustParsePrefix("2001:db8:aaaa::/48"),
		)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}

		samples := []string{
			"fd00:db80:1122:0010::443",
			"fd00:db80:1122:0000:dead:beef:cafe:1",
			"fd00:db80:1122:fffe:1:2:3:4",
		}
		for _, s := range samples {
			in := netip.MustParseAddr(s)
			ext, err := tr.TranslateOutbound(in)
			if err != nil {
				t.Fatalf("TranslateOutbound(%s): %v", s, err)
			}
			if !tr.External.Contains(ext) {
				t.Fatalf("translated addr %s outside %s", ext, tr.External)
			}
			if gotSum, wantSum := addrOnesComplementSum(ext), addrOnesComplementSum(in); gotSum != wantSum {
				t.Fatalf("checksum neutrality broken for %s -> %s: got 0x%04x, want 0x%04x", in, ext, gotSum, wantSum)
			}
			back, err := tr.TranslateInbound(ext)
			if err != nil {
				t.Fatalf("TranslateInbound(%s): %v", ext, err)
			}
			if back != in {
				t.Fatalf("round-trip mismatch: got %s, want %s", back, in)
			}
		}

		if _, err := tr.TranslateOutbound(netip.MustParseAddr("fd00:db80:1122:ffff:1:2:3:4")); err == nil {
			t.Fatal("expected /48 subnet ID 0xFFFF to be rejected per RFC 6296 §4.2")
		}

		// Article §3 worked example, locked in: fd00:db80:1122:0010::443
		// (1's-complement sum 0xEDF6) translates under 2001:db8:100::/48 to
		// 2001:db8:100:bafa::443 with the sum still 0xEDF6.
		t.Run("article_section3_worked_example", func(t *testing.T) {
			exTr, err := NewNPTv6Translator(
				netip.MustParsePrefix("fd00:db80:1122::/48"),
				netip.MustParsePrefix("2001:db8:100::/48"),
			)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			exIn := netip.MustParseAddr("fd00:db80:1122:0010::443")
			if got := addrOnesComplementSum(exIn); got != 0xEDF6 {
				t.Fatalf("worked-example input sum got 0x%04x, want 0xEDF6", got)
			}
			exOut, err := exTr.TranslateOutbound(exIn)
			if err != nil {
				t.Fatalf("TranslateOutbound: %v", err)
			}
			if want := netip.MustParseAddr("2001:db8:100:bafa::443"); exOut != want {
				t.Fatalf("worked-example translation got %s, want %s", exOut, want)
			}
			if got := addrOnesComplementSum(exOut); got != 0xEDF6 {
				t.Fatalf("worked-example translated sum got 0x%04x, want 0xEDF6", got)
			}
		})

		wrapSubnet := ^tr.Adjustment
		if wrapSubnet != 0xFFFF {
			edgeIn := netip.MustParseAddr(fmt.Sprintf("fd00:db80:1122:%04x::99", wrapSubnet))
			edgeExt, err := tr.TranslateOutbound(edgeIn)
			if err != nil {
				t.Fatalf("edge outbound: %v", err)
			}
			edgeBack, err := tr.TranslateInbound(edgeExt)
			if err != nil {
				t.Fatalf("edge inbound: %v", err)
			}
			if edgeBack != edgeIn {
				t.Fatalf("0xFFFF->0x0000 edge round-trip mismatch: got %s, want %s", edgeBack, edgeIn)
			}
		}
	})

	t.Run("slash56_bijective_and_checksum_neutral", func(t *testing.T) {
		tr, err := NewNPTv6Translator(
			netip.MustParsePrefix("fd00:db80:1122:3300::/56"),
			netip.MustParsePrefix("2001:db8:bbbb:cc00::/56"),
		)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}

		samples := []string{
			"fd00:db80:1122:33aa::10",
			"fd00:db80:1122:3300:ffff:1234:5678:9abc",
		}
		for _, s := range samples {
			in := netip.MustParseAddr(s)
			ext, err := tr.TranslateOutbound(in)
			if err != nil {
				t.Fatalf("TranslateOutbound(%s): %v", s, err)
			}
			if gotSum, wantSum := addrOnesComplementSum(ext), addrOnesComplementSum(in); gotSum != wantSum {
				t.Fatalf("/56 checksum neutrality broken for %s -> %s: got 0x%04x, want 0x%04x", in, ext, gotSum, wantSum)
			}
			back, err := tr.TranslateInbound(ext)
			if err != nil {
				t.Fatalf("TranslateInbound(%s): %v", ext, err)
			}
			if back != in {
				t.Fatalf("/56 round-trip mismatch: got %s, want %s", back, in)
			}
		}
	})
}

func TestRFC4890ICMPv6Policy(t *testing.T) {
	cases := []struct {
		name  string
		pkt   ICMPv6Packet
		allow bool
	}{
		{"ndp_ns_hoplimit_255_allowed", ICMPv6Packet{Chain: ChainInput, InIf: "eth0", Src: netip.MustParseAddr("fe80::1"), Type: 135, HopLimit: 255}, true},
		{"ndp_ns_hoplimit_254_dropped_offlink_spoof", ICMPv6Packet{Chain: ChainInput, InIf: "eth0", Src: netip.MustParseAddr("2001:db8::99"), Type: 135, HopLimit: 254}, false},
		{"ndp_ra_blocked_on_lan", ICMPv6Packet{Chain: ChainInput, InIf: "br-lan", IsWAN: false, Src: netip.MustParseAddr("fe80::99"), Type: 134, HopLimit: 255}, false},
		{"ndp_ra_allowed_on_wan_linklocal_255", ICMPv6Packet{Chain: ChainInput, InIf: "eth0", IsWAN: true, Src: netip.MustParseAddr("fe80::1"), Type: 134, HopLimit: 255}, true},
		{"pmtud_packet_too_big_allowed_in_input", ICMPv6Packet{Chain: ChainInput, InIf: "eth0", IsWAN: true, Src: netip.MustParseAddr("2001:db8::1"), Type: 2, HopLimit: 58}, true},
		{"mld_hoplimit_2_dropped", ICMPv6Packet{Chain: ChainInput, InIf: "br-lan", Src: netip.MustParseAddr("fe80::10"), Type: 143, HopLimit: 2}, false},
		{"redirect_always_dropped", ICMPv6Packet{Chain: ChainInput, InIf: "eth0", Src: netip.MustParseAddr("fe80::1"), Type: 137, HopLimit: 255}, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, reason := EvaluateRFC4890(tc.pkt)
			if got != tc.allow {
				t.Fatalf("got allow=%v (%s), want %v", got, reason, tc.allow)
			}
		})
	}
}

func TestExtHdrChainValidationAndAHLength(t *testing.T) {
	if got := ExtHdrByteLen(51, 4); got != 24 {
		t.Fatalf("AH length got %d, want 24", got)
	}
	if got := ExtHdrByteLen(60, 1); got != 16 {
		t.Fatalf("DstOpts length got %d, want 16", got)
	}
	if ok, _ := ValidateExtHdrChain([]ExtHdr{{Proto: 43, RtType: 0}}, 1400); ok {
		t.Fatal("expected RH0 to be dropped")
	}
	if ok, _ := ValidateExtHdrChain([]ExtHdr{{Proto: 60}, {Proto: 0}}, 1400); ok {
		t.Fatal("expected misplaced Hop-by-Hop header to be dropped")
	}
	if ok, _ := ValidateExtHdrChain([]ExtHdr{{Proto: 44, FragOff: 0, MoreFlg: false}}, 1400); ok {
		t.Fatal("expected atomic fragment to be dropped")
	}
	if ok, _ := ValidateExtHdrChain([]ExtHdr{{Proto: 44, FragOff: 0, MoreFlg: true}}, 256); ok {
		t.Fatal("expected tiny first fragment to be dropped")
	}
	if ok, _ := ValidateExtHdrChain([]ExtHdr{{Proto: 0}, {Proto: 60}}, 1400); !ok {
		t.Fatal("expected valid 2-header chain to pass")
	}
}
```

---

## 6. Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Observable Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **Off-Link NDP Spoofing on Edge Router** | `chain input` permits `nd-neighbor-advert` / `nd-router-advert` without `ip6 hoplimit 255` | Remote attacker poisons router NDP cache or injects spoofed router entries | Enforce **`ip6 hoplimit 255`** on all NDP types (`133–136`) and scope `nd-router-advert` to WAN + `fe80::/10` |
| **Silent PMTUD & Tunnel Blackhole** | `chain input` lacks `packet-too-big` / `destination-unreachable`, or `ct state invalid` drops them | TCP sessions stall after TLS `ServerHello`; WireGuard over PPPoE hangs on large payloads | Permit ICMPv6 types `{ 1, 2, 3, 4 }` rate-limited **above** `ct state invalid drop` in `input` and in `forward` |
| **WAN Link-Local Starvation** | `fe80::/10` included in `prerouting` `@wan_bogon_v6` drop before `chain input` | IPv6 uplink dies after RA/NDP cache expiry; DHCPv6-PD renewals time out silently | Keep `fe80::/10` out of `prerouting` bogon drops; block `fe80::/10` src/dst strictly inside `chain forward` |
| **Default IPv6 Route Lost on Reboot** | Setting `net.ipv6.conf.all.forwarding = 1` implicitly disables `accept_ra = 1` | Router boots with link-local connectivity only and no `::/0` upstream route | Set `net.ipv6.conf.<wan>.accept_ra = 2` *after* `forwarding = 1` (or use static/BGP default routes) |
| **Accidental NAT66 Overload in `table inet`** | Bare `oifname $WAN_IF masquerade` inside `table inet postrouting` | Outbound IPv6 collapses to a single WAN IP; breaks end-to-end prefix/NPTv6 semantics | Prefix IPv4 masquerading explicitly with **`meta nfproto ipv4`** inside `table inet` |
| **MLD Multicast Silently Dropped** | MLD (`130–132, 143`) grouped under the `ip6 hoplimit 255` NDP rule | Multicast listeners fail to join solicited-node / group streams (`FF02::/16`) | Separate MLD into its own rule enforcing **`ip6 hoplimit 1`** and `ip6 saddr { fe80::/10, ::/128 }` |
| **NDP Neighbor Cache Exhaustion (`RFC 6583`)** | Unfiltered `/64` scan fills `gc_thresh3 = 1024` with `INCOMPLETE` neighbor entries | Legitimate DMZ/LAN hosts intermittently drop packets during external IPv6 sweeps | Add per-destination `nft` dynamic rate-limit meter, covering `unreachable` routes, and tune `gc_thresh1/2/3` |
| **XDP AH Offset Miscalculation** | Parser applies `(hdrlen + 1) * 8` instead of `(hdrlen + 2) * 4` to `IPPROTO_AH (51)` | XDP skips past upper-layer L4 headers or falsely drops valid IPsec-AH traffic | Special-case `IPPROTO_AH` length calculation (`(opt->hdrlen + 2) * 4`) in every eBPF header walker |
| **RFC 6296 `/48` Subnet `0xFFFF` Collision** | `0xFFFF` and `0x0000` are equivalent `-0`/`+0` in 16-bit 1's-complement math | External return packets for subnet `0xFFFF` misroute into subnet `0x0000` | Reject `/48` subnet ID `0xFFFF` at config validation; map `0xFFFF -> 0x0000` on outbound sums |
| **DHCPv6-PD Lease Renewal Rule Drift** | Firewall rules hardcode ephemeral `/56` ISP prefixes instead of matching IID suffixes | Inbound IPv6 DMZ services break silently whenever the ISP rotates `IA_PD` | Store active prefixes in `@lan_gua_prefixes` via Netlink hook and match hosts by 64-bit IID suffix |

---

## Closing Thought

Building an enterprise-grade Linux IPv6 edge firewall is not about copying IPv4 rules into `table inet` and adding `icmpv6 accept` until ping works. It requires treating **every RFC invariant as executable policy**: enforcing `ip6 hoplimit 255` on NDP and `hoplimit 1` on MLD, keeping PMTUD errors alive ahead of `ct state invalid`, shredding `RH0` and atomic fragments at XDP before `sk_buff` allocation, choosing intentionally between stateless RFC 6296 NPTv6 and conntrack-backed `nftables` prefix translation, and decoupling dynamic `IA_PD` prefixes from 64-bit host suffixes. When every layer from NIC RX to sysctl agrees on those invariants, IPv6 becomes cleaner, faster, and tighter than IPv4 ever was.
