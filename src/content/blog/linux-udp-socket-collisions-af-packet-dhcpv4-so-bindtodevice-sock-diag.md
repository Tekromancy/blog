---
title: "Linux UDP Socket Collisions, AF_PACKET Raw DHCPv4, and NETLINK_SOCK_DIAG: Why 0.0.0.0%lxcbr0:67 Breaks Unicast Daemons, Kernel udp_lib_get_port Internals, cBPF Filters, and Self-Healing Socket Probes"
description: "A Linux kernel networking deep dive into multi-daemon UDP port collisions—dissecting why a virtual bridge dnsmasq bound to 0.0.0.0%lxcbr0:67 blocks kea-dhcp4 startup with EADDRINUSE inside net/ipv4/udp.c, comparing AF_PACKET SOCK_RAW + SO_ATTACH_FILTER cBPF against INADDR_ANY + SO_BINDTODEVICE, inspecting live socket bindings via binary NETLINK_SOCK_DIAG, and isolating daemons with VRFs, network namespaces, and systemd SocketBindAllow."
pubDate: "2026-12-06"
updatedDate: "2026-12-06"
heroImage: "60.jpg"
tags: ["linux", "networking", "kernel", "ebpf", "dhcp", "sockets", "netlink", "systemd"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

You enable an isolated container bridge (`lxcbr0` or `virbr0`) on a Linux router, verify that its helper `dnsmasq` was launched with `--bind-interfaces --listen-address 192.0.2.1 --interface=lxcbr0`, and assume it is strictly quarantined inside its virtual subnet.

Five seconds later, your authoritative **`kea-dhcp4`** (or secondary DHCP/TFTP/DNS) daemon running on a completely unrelated physical LAN interface (`198.51.100.1:67`) aborts startup with:

```text
bind(198.51.100.1:67): Address already in use (EADDRINUSE)
```

Running `ss -ulnp | grep :67` reveals the culprit—not `192.0.2.1:67`, but a wildcard bind scoped by interface:

```text
UNCONN 0  0  0.0.0.0%lxcbr0:67   0.0.0.0:*   users:(("dnsmasq",pid=1347,fd=4))
```

Why does a socket bound to **`0.0.0.0%lxcbr0:67`** (`SO_BINDTODEVICE`) prevent another process from binding a **totally different unicast IP (`198.51.100.1:67`)** on a **totally different physical interface (`br1` / `eth1`)**? And why did `dnsmasq` bind `0.0.0.0` at all when you explicitly passed `--listen-address 192.0.2.1`?

Understanding this failure—and building deterministic multi-daemon network nodes that never fall over after bridge flaps or plugin installs—requires tracing four subsystems in the Linux kernel: **`udp_lib_get_port()`** inside `net/ipv4/udp.c`, **`AF_PACKET` `SOCK_RAW` + `SO_ATTACH_FILTER` cBPF**, binary **`NETLINK_SOCK_DIAG` (`SOCK_DIAG_BY_FAMILY`)** introspection, and **VRF / network namespace / `systemd` cgroup-BPF isolation**.

![Isometric Dark Cyberpunk Cutaway of Linux Network Stack Citadel Showing Wildcard Bind Collision Arcs and Raw Packet Bypass Conduit](/images/linux-udp-bind-citadel-cyberpunk.jpg)
*Figure 0: Inside the Linux socket demux citadel—a wildcard `0.0.0.0%lxcbr0:67` listener (amber/crimson) enters the `udp_table` port-hash reactor and triggers an `EADDRINUSE` arc against an unbound unicast fallback socket, while an `AF_PACKET` `SOCK_RAW` + cBPF conduit (emerald/cyan) bypasses the UDP bind reactor directly from the NIC ring.*

---

## 1. Inside `net/ipv4/udp.c`: The `udp_lib_get_port()` Conflict State Machine

When any userspace daemon invokes `bind(fd, addr, len)` on an `AF_INET` `SOCK_DGRAM` socket, the Linux kernel runs **`udp_v4_get_port()` → `udp_lib_get_port()`** (`net/ipv4/udp.c`). Unlike TCP's `inet_csk_get_port()` bind-bucket logic, UDP hashes sockets into `udp_table.hash` (indexed by port `hnum`) and checks every existing socket `sk2` sharing `hnum` in the same network namespace (`net_eq(sock_net(sk2), net)`).

```text
+-----------------------------------------------------------------------------------+
|               LINUX `udp_lib_get_port()` COLLISION DECISION ENGINE                |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  Existing socket `sk2` (`0.0.0.0:67`, `SO_REUSEADDR=1`, `sk2->sk_bound_dev_if=2`) |
|       vs.                                                                         |
|  New socket `sk` (`198.51.100.1:67`, `SO_REUSEADDR=0`, `sk->sk_bound_dev_if=0`)   |
|                                                                                   |
|  1. Same network namespace? (`net_eq`) ──────────────────► YES                    |
|  2. Same port (`hnum == 67`)? ───────────────────────────► YES                    |
|  3. `inet_rcv_saddr_equal(sk, sk2, true)`?                                         |
|     └── `sk2->sk_rcv_saddr == 0 (INADDR_ANY)` ───────────► TRUE (wildcard match!) |
|  4. Device scope disjoint?                                                        |
|     `(!sk2->sk_bound_dev_if || !sk->sk_bound_dev_if || dev1 == dev2)`             |
|     └── `sk->sk_bound_dev_if == 0` (`!0` is TRUE!) ──────► COLLISION RISK TRUE!   |
|  5. Both sockets opt into `SO_REUSEADDR` (or matching `SO_REUSEPORT` UID)?        |
|     └── `sk2` has `SO_REUSEADDR=1`, `sk` has `0` ────────► FALSE!                 |
|                                                                                   |
|  RESULT: `udp_lib_get_port()` returns `-EADDRINUSE` (`98 Address already in use`) |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

### The Asymmetric `sk_bound_dev_if == 0` Trap

Look closely at steps 3, 4, and 5 above—this is where Linux catches even veteran systems engineers off guard:

1. **Wildcard `0.0.0.0` matches every IPv4 address (`inet_rcv_saddr_equal`)**: When `sk2` binds `INADDR_ANY` (`0.0.0.0`), its `sk_rcv_saddr` is `0`, so the kernel considers its receive-address predicate overlapping with **every** unicast address (`198.51.100.1`, `203.0.113.10`, etc.).
2. **Device isolation requires BOTH sockets to bind a device**: Linux evaluates interface disjointness as:
   ```c
   (!sk2->sk_bound_dev_if || !sk->sk_bound_dev_if ||
    sk2->sk_bound_dev_if == sk->sk_bound_dev_if)
   ```
   Notice the symmetry requirement: if `dnsmasq` uses `SO_BINDTODEVICE="lxcbr0"` (`sk2->sk_bound_dev_if = 2`), **that alone does NOT protect a second daemon whose socket has `sk->sk_bound_dev_if == 0`!** Because `!sk->sk_bound_dev_if` is `true`, the kernel assumes the second socket could receive packets arriving on `lxcbr0` unless both sockets bind to *distinct, non-zero* `ifindex` values—or both set `SO_REUSEADDR`.
3. **`SO_REUSEADDR` is bidirectional**: Setting `SO_REUSEADDR = 1` on `dnsmasq` alone does nothing if `kea-dhcp4` (or another unicast listener) leaves `SO_REUSEADDR = 0`. Linux requires **`sk->sk_reuse && sk2->sk_reuse`** (and for `SO_REUSEPORT`, matching `sk_uid` on both sockets).

### Empirical Kernel `udp_lib_get_port()` Bind Matrix (Verified on Linux `7.2`)

Every row below was executed directly inside an isolated network namespace (`unshare -r -n`) with dummy interfaces `br0` (`192.0.2.1/24`) and `br1` (`198.51.100.1/24`):

| Socket A (Existing) | Socket B (New Bind) | Kernel Result | Root Mechanism |
| :--- | :--- | :---: | :--- |
| `0.0.0.0%br0:67` (`SO_REUSEADDR=1`) | `198.51.100.1:67` (`no-dev`, `SO_REUSEADDR=0`) | **`EADDRINUSE`** | `sk2` wildcard matches IP; `sk` has `sk_bound_dev_if == 0` and `reuse == 0` |
| `0.0.0.0%br0:67` (`SO_REUSEADDR=1`) | `198.51.100.1:67` (`no-dev`, `SO_REUSEADDR=1`) | **Coexists** | Both sockets hold `SO_REUSEADDR=1`; `sk` wins unicast demux for `198.51.100.1` |
| `0.0.0.0%br0:67` (`SO_REUSEADDR=0`) | `198.51.100.1%br1:67` (`SO_REUSEADDR=0`) | **Coexists** | Both hold distinct non-zero `sk_bound_dev_if` (`br0` vs `br1`) |
| `0.0.0.0%br0:67` (`SO_REUSEADDR=0`) | `0.0.0.0%br1:67` (`SO_REUSEADDR=0`) | **Coexists** | Distinct `SO_BINDTODEVICE` (`br0` vs `br1`) isolates wildcard binds cleanly |
| `0.0.0.0%br0:67` (`SO_REUSEADDR=1`) | `0.0.0.0:67` (`no-dev`, `SO_REUSEADDR=1`) | **Coexists** | Both hold `SO_REUSEADDR=1`; `br0` frames score higher in `__udp4_lib_lookup()` |
| `192.0.2.1:67` (`no-dev`, `SO_REUSEADDR=0`) | `198.51.100.1:67` (`no-dev`, `SO_REUSEADDR=0`) | **Coexists** | Non-overlapping `sk_rcv_saddr` (`192.0.2.1 != 198.51.100.1`) |

> **Why `SO_REUSEADDR` is still dangerous for DHCP/DNS fallback sockets**: Even when `SO_REUSEADDR=1` permits binding alongside `0.0.0.0%br0:67`, if a second process binds the *same* unicast IP or another wildcard socket on `SO_REUSEADDR` without `SO_BINDTODEVICE`, packets can be silently stolen or routed to whichever socket scores higher in `__udp4_lib_lookup()` (`compute_score()`). Disjoint `SO_BINDTODEVICE` or dedicated namespaces eliminate ambiguity completely.

---

## 2. Why DHCPv4 Breaks Normal Sockets: `AF_PACKET` + cBPF vs. `0.0.0.0%dev`

Wait: if binding `192.0.2.1:67` directly avoids `0.0.0.0` collisions, **why does `dnsmasq` refuse to bind `192.0.2.1:67` for DHCPv4 even when `--bind-interfaces --listen-address 192.0.2.1` is passed?**

Because **DHCPv4 `DHCPDISCOVER` and `DHCPREQUEST` frames are addressed to `255.255.255.255:67` (limited broadcast)** from source `0.0.0.0:68` before the client has an IP address!

Inside Linux's `net/ipv4/udp.c` (`__udp4_lib_lookup()` / `compute_score()`):
- If a UDP socket is bound to a specific unicast address (`sk->sk_rcv_saddr = 192.0.2.1`), **the kernel refuses to deliver packets whose IPv4 destination is `255.255.255.255`** to that socket!
- Therefore, any pure `AF_INET` `SOCK_DGRAM` DHCPv4 server **must** bind `INADDR_ANY` (`0.0.0.0:67`)—usually scoped with `SO_BINDTODEVICE`—so it can receive `255.255.255.255` broadcasts, relying on `IP_PKTINFO` / `SO_BINDTODEVICE` to determine the ingress interface.

![Dark Cyberpunk PCB Dataflow Schematic Comparing AF_PACKET cBPF Raw Tap Against UDP Socket Broadcast Demux](/images/linux-af-packet-vs-udp-demux-pipeline.jpg)
*Figure 1: Contrast between `AF_PACKET` `SOCK_RAW` + `SO_ATTACH_FILTER` cBPF tapping Layer-2 frames immediately off the NIC RX ring before Netfilter `inet` `input` hooks (upper cyan/emerald path) versus standard `AF_INET` UDP routing through `udp_table` and `SO_BINDTODEVICE` conflict checks (lower amber/crimson path).*

### How Production DHCPv4 Engines (ISC Kea `LPF` vs. `UDPSocket`) Solve This

Enterprise DHCPv4 servers like **ISC Kea** avoid the `0.0.0.0:67` wildcard trap by using **two coordinated sockets per managed interface** (its Linux Packet Filter `PktFilterLPF` backend):

1. **Primary Raw Socket (`AF_PACKET`, `SOCK_RAW`, `ETH_P_ALL` + `SO_ATTACH_FILTER` cBPF, bound with `sll_protocol = htons(ETH_P_IP)`)**:
   Captures Layer-2 Ethernet frames directly from `__netif_receive_skb_core()` -> `packet_rcv()`—allowing Kea to read `DHCPDISCOVER` broadcasts (`255.255.255.255:67`), craft raw ARP-free unicast `DHCPOFFER` replies directly to a client's `chaddr` MAC before it owns an IP, and **never bind `0.0.0.0:67` in `udp_table`**!
2. **Fallback Unicast Socket (`AF_INET`, `SOCK_DGRAM`, `<iface_ip>:67`)**:
   Bound specifically to the interface's unicast IP (`198.51.100.1:67`). Why is this fallback socket essential even when `AF_PACKET` already sees every packet?
   - **Preventing Kernel `ICMP Type 3 Code 3` (`Port Unreachable`) Storms**: Because `AF_PACKET` taps frames *before* `ip_local_deliver()` -> `udp_rcv()`, the IPv4 UDP layer still inspects unicast `DHCPREQUEST` renewals sent to `198.51.100.1:67`. If no `AF_INET` socket owns `198.51.100.1:67`, the kernel dutifully replies `ICMP Port Unreachable` to every renewing client—and `kea-dhcp4` fails to start if another `0.0.0.0%br0:67` daemon blocks that fallback `bind()`!
   - **Receiving Relayed `giaddr` Traffic**: Unicast relayed DHCP packets routed across L3 hops arrive on the fallback UDP socket cleanly.

### Crucial Security Warning: `AF_PACKET` Bypasses `nftables` `chain input`!

Engineers frequently add `nftables` `chain input` rules blocking `udp dport 67` on an untrusted interface and assume the DHCP server is isolated. **It isn't.**

Inside the Linux kernel RX path (`net/core/dev.c`):

```text
  NIC RX Ring
     │
     ├──► XDP (`xdp_do_redirect` / `XDP_DROP`)            <-- Runs BEFORE skb & AF_PACKET!
     │
     ▼  (`__netif_receive_skb_core()`)
     ├──► `tc` ingress (`sch_ingress` / `clsact`)         <-- Runs BEFORE AF_PACKET!
     ├──► Netfilter `ingress` hook (`chain ingress`)       <-- Runs BEFORE AF_PACKET!
     ├──► `ptype_all` / `ptype_base` (`AF_PACKET` taps!)   <-- `packet_rcv()` + `SO_ATTACH_FILTER`!
     │
     ▼  (`ip_rcv()` -> `ip_local_deliver()`)
     └──► Netfilter `input` hook (`table inet input`)      <-- TOO LATE for AF_PACKET!
```

Any `AF_PACKET` daemon (`dhcpd`, `kea-dhcp4` LPF, `dhclient`, `tcpdump`) receives frames **before** `table inet input` runs! To firewall an `AF_PACKET` DHCP server in the kernel, you must either filter at **XDP / `tc` / `chain ingress`** OR rely on a tight **`SO_ATTACH_FILTER` classic BPF program** inside the daemon itself.

### Verified C Raw `AF_PACKET` + Classic BPF (`SO_ATTACH_FILTER`) Program (`dhcp4_raw_cbpf.c`)

Notice instruction `[6]` (`BPF_LDX | BPF_B | BPF_MSH`): hardcoding UDP offset `34` (`14 + 20`) fails on packets carrying IPv4 options (`IHL > 5`). Using `BPF_MSH` (`4 * ([14] & 0x0f)`) dynamically steps past variable IPv4 header lengths while rejecting IPv4 fragments (`[5]`) that could split UDP ports across fragments. Compiled with `gcc -O2 -Wall -Werror` and tested inside `unshare -r -n`:

```c
/* SPDX-License-Identifier: GPL-2.0-only */
/*
 * Raw DHCPv4 AF_PACKET + Classic BPF (SO_ATTACH_FILTER) listener demo.
 * Attaches an in-kernel classic BPF program matching untagged IPv4 UDP dst port 67
 * without fragment evasion, bound to a single network interface via sockaddr_ll.
 *
 * Build & test in isolated user netns:
 *   gcc -O2 -Wall -Werror -o dhcp4_raw_cbpf dhcp4_raw_cbpf.c
 *   unshare -r -n sh -c 'ip link add br0 type dummy && ip link set br0 up && ./dhcp4_raw_cbpf br0'
 */

#include <arpa/inet.h>
#include <errno.h>
#include <linux/filter.h>
#include <linux/if_ether.h>
#include <linux/if_packet.h>
#include <net/if.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	const char *ifname = (argc > 1) ? argv[1] : "br0";
	unsigned int ifindex = if_nametoindex(ifname);
	if (ifindex == 0) {
		fprintf(stderr, "if_nametoindex(%s) failed: %s\n", ifname, strerror(errno));
		return 1;
	}

	/*
	 * Classic BPF (cBPF) bytecode: accept only non-fragmented IPv4 UDP dst port 67.
	 * Offsets assume untagged Ethernet II frames (ETH_HLEN = 14).
	 */
	struct sock_filter dhcp4_cbpf[] = {
		/* [0] Load EtherType at Ethernet offset 12 */
		BPF_STMT(BPF_LD | BPF_H | BPF_ABS, 12),
		/* [1] Require ETH_P_IP (0x0800), else jump to DROP [10] */
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ETH_P_IP, 0, 8),
		/* [2] Load IPv4 protocol byte at offset 14 + 9 = 23 */
		BPF_STMT(BPF_LD | BPF_B | BPF_ABS, 23),
		/* [3] Require IPPROTO_UDP (17), else jump to DROP [10] */
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, IPPROTO_UDP, 0, 6),
		/* [4] Load IPv4 flags+frag_off at offset 14 + 6 = 20 */
		BPF_STMT(BPF_LD | BPF_H | BPF_ABS, 20),
		/* [5] Drop non-first IPv4 fragments (frag_off & 0x1FFF != 0); a first
		 * fragment (MF set, offset 0) still passes — its UDP header is intact,
		 * so the port check below still applies. */
		BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x1fff, 4, 0),
		/* [6] Load IPv4 IHL * 4 into X register: 4 * ([14] & 0x0f) */
		BPF_STMT(BPF_LDX | BPF_B | BPF_MSH, 14),
		/* [7] Load UDP destination port at ETH_HLEN + X + 2 = X + 16 */
		BPF_STMT(BPF_LD | BPF_H | BPF_IND, 16),
		/* [8] Require UDP dst port == 67 (DHCPv4 server), else DROP [10] */
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 67, 0, 1),
		/* [9] ACCEPT full packet (up to 65535 bytes) */
		BPF_STMT(BPF_RET | BPF_K, 0xffff),
		/* [10] DROP */
		BPF_STMT(BPF_RET | BPF_K, 0),
	};

	struct sock_fprog prog = {
		.len = (unsigned short)(sizeof(dhcp4_cbpf) / sizeof(dhcp4_cbpf[0])),
		.filter = dhcp4_cbpf,
	};

	int fd = socket(AF_PACKET, SOCK_RAW, htons(ETH_P_IP));
	if (fd < 0) {
		perror("socket(AF_PACKET, SOCK_RAW)");
		return 1;
	}

	if (setsockopt(fd, SOL_SOCKET, SO_ATTACH_FILTER, &prog, sizeof(prog)) < 0) {
		perror("setsockopt(SO_ATTACH_FILTER)");
		close(fd);
		return 1;
	}

	struct sockaddr_ll sll;
	memset(&sll, 0, sizeof(sll));
	sll.sll_family = AF_PACKET;
	sll.sll_protocol = htons(ETH_P_IP);
	sll.sll_ifindex = (int)ifindex;

	if (bind(fd, (struct sockaddr *)&sll, sizeof(sll)) < 0) {
		perror("bind(AF_PACKET)");
		close(fd);
		return 1;
	}

	printf("AF_PACKET SOCK_RAW + cBPF attached cleanly to %s (ifindex=%u)\n",
	       ifname, ifindex);
	close(fd);
	return 0;
}
```

---

## 3. Binary Socket Introspection & Self-Healing Probes via `NETLINK_SOCK_DIAG`

Suppose a bridge interface (`br-lan`) is torn down and recreated by an operator, a VLAN sub-interface bounces during failover, or an interface briefly loses its primary IPv4 address while `kea-dhcp4` or `unbound` is starting. Your daemon keeps running cleanly—`systemctl is-active` prints **`active (running)`**—yet its `AF_PACKET` socket holds a dead `ifindex` or its unicast fallback `AF_INET` socket never bound `198.51.100.1:67`!

Why not detect that by parsing `/proc/net/udp` or shelling out to `ss`?

1. **`/proc/net/udp` omits `sk_bound_dev_if` (`SO_BINDTODEVICE`)**: You literally cannot tell from `/proc/net/udp` whether a `0.0.0.0:67` socket is global or bound to `lxcbr0`, and scraping `/proc/net/udp` under thousands of sockets is slow, with the snapshot able to go stale mid-scan.
2. **Spawning `ss -ulnp` inside a tight reconciler leaks fork/exec latency and breaks on locale/column shifts**.

Instead, query **`NETLINK_SOCK_DIAG`** (`SOCK_DIAG_BY_FAMILY = 20`) directly over a raw Netlink socket—the exact binary kernel interface `ss` itself uses.

![Dark Cyberpunk Architectural Visualization of Hovering Netlink Telemetry Scanner Probing Isolated Network Namespaces](/images/linux-sock-diag-netns-isolation.jpg)
*Figure 2: Deterministic self-healing control plane—a `NETLINK_SOCK_DIAG` telemetry scanner inspects live socket hash buckets and `idiag_if` bindings across isolated VRF and network-namespace vaults, reconciling missing binds or wildcard shadows without polling `ss` subprocesses.*

### Binary `NETLINK_SOCK_DIAG` (`inet_diag_msg`) Wire Layout

```text
+-----------------------------------------------------------------------------------+
|            BINARY `NETLINK_SOCK_DIAG` RESPONSE FRAME (`SOCK_DIAG_BY_FAMILY`)      |
+-----------------------------------------------------------------------------------+
|  [0..15]   struct nlmsghdr (16B): nlmsg_len | nlmsg_type (20) | flags | seq | pid |
|  [16..87]  struct inet_diag_msg (72B Payload -> `m.Data[0..71]`):                  |
|            ├── +0  `idiag_family` (1B: AF_INET=2)  | +1 `idiag_state` (7=CLOSE)   |
|            ├── +4  `id.idiag_sport` (2B big-endian port, e.g., 67)                |
|            ├── +8  `id.idiag_src[0]` (4B IPv4 address, e.g., 0.0.0.0)             |
|            ├── +40 `id.idiag_if` (4B native uint32: exact `sk_bound_dev_if`!)      |
|            ├── +64 `idiag_uid` (4B)               | +68 `idiag_inode` (4B)        |
+-----------------------------------------------------------------------------------+
```

Because **`idiag_if`** sits directly inside `struct inet_diag_sockid` at payload offset `+40` (frame offset `+56`), a Go supervisor daemon can audit every UDP socket on the host in microseconds with zero subprocesses — on one condition: the kernel needs `CONFIG_INET_DIAG` enabled. Without it, `NETLINK_SOCK_DIAG` answers `-ENOENT` and even `ss` silently falls back to parsing `/proc/net/udp`, the exact blind spot above. (Verified the hard way: a kernel built without it returns `-ENOENT` for the same byte-identical request `ss` sends.)
- **Zero-dependency Netlink event trigger + `NETLINK_SOCK_DIAG` verify**: Subscribe to `RTMGRP_LINK | RTMGRP_IPV4_IFADDR` on `NETLINK_ROUTE`. Whenever an interface gets an address or changes `ifindex`, wait a short coalesce window (`250 ms`), dump live UDP `:67` / `:53` sockets via `NETLINK_SOCK_DIAG`, and compare against expected interface bindings (`expected[ifName] = addr`).
- **Distinguish shadow conflicts from silent socket loss**: If a `0.0.0.0%<other_bridge>:67` entry exists, emit an immediate `WILDCARD_SHADOW_CONFLICT` diagnostic before restarting in an infinite crash loop; if an expected `<ip>:67` bind is absent while no shadow conflict exists, trigger an idempotent `dhcp4-socket-reconcile` reload!

---

## 4. Eliminating Multi-Daemon Port Collisions Permanently: Architecture, VRFs, NetNS & `systemd` BPF

You have four production-grade ways to ensure shadow helper daemons (`lxc-net` `dnsmasq`, `libvirt` `default` NAT DHCP) never again brick authoritative perimeter services:

### Pattern 1: Single Authoritative Engine + Optionalized Bridge Daemons
- **Disable shadow `dnsmasq` services by default**: Turn off `lxc-net.service` (which unconditionally launches `dnsmasq -u lxc-dnsmasq --listen-address ...`) unless a container plugin explicitly requires it.
- **Better yet, let `kea-dhcp4` serve `lxcbr0` / `virbr0` natively**: Configure a dedicated Kea subnet for the container bridge so **one** `AF_PACKET` + unicast daemon manages both physical VLANs and local virtual bridges under unified lease telemetry and zero port-67 contention.

### Pattern 2: Linux VRF Isolation — Bind *Both* Sockets to Their VRF
When you genuinely need two independent UDP `:67` or `:53` servers on the same host (for example, an out-of-band management VRF alongside a tenant data-plane VRF), bind each interface to a **Linux VRF** — and bind each daemon's socket to its VRF device:

```bash
ip link add vrf-oob type vrf table 100
ip link set vrf-oob up
ip link set eth9 master vrf-oob
```

Two things the kernel actually enforces here, and they are different mechanisms — conflating them is the classic VRF mistake:

- **Bind conflicts are decided only by the `sk_bound_dev_if` clause in `udp_lib_lport_inuse()`** (verified against the v7.2 source in §1): two wildcard sockets coexist **iff both are device-bound to different `ifindex` values**. A device-less `0.0.0.0:67` socket (`sk_bound_dev_if = 0`) in the default table **collides** with a VRF-bound socket — `udp_l3mdev_accept` never enters into `bind()` at all. So the isolation recipe is: every daemon binds its VRF device (`SO_BINDTODEVICE="vrf-oob"` / `"vrf-tenant"`), never a bare wildcard. Non-VRF-aware daemons go inside `ip vrf exec vrf-oob ...`, which attaches a cgroup-v2 BPF program that sets `SO_BINDTODEVICE` on every socket the command creates (no `LD_PRELOAD` involved — it needs a cgroup-v2 hierarchy and `CAP_BPF`).
- **`net.ipv4.udp_l3mdev_accept` governs delivery, not binding** (default `0`, verified on Linux `7.2`): with `0`, a global socket never receives packets that arrived on a VRF slave interface; with `1`, a global socket *can* receive cross-VRF packets — traffic leaking across tenants at lookup time. Keep it `0`.

### Pattern 3: `systemd` Network Namespaces & `SocketBindAllow=` cgroup-v2 BPF (Plus the BPF-LSM Gotcha)
For complete kernel-enforced isolation of auxiliary daemons, use `systemd` unit drop-ins combining **`PrivateNetwork=` / `NetworkNamespacePath=`** with cgroup-v2 socket-bind BPF filtering:

```ini
# /etc/systemd/system/helper-dhcp.service.d/10-socket-isolation.conf
[Service]
# Isolate helper daemon in its own network namespace (cannot touch host udp_table!)
NetworkNamespacePath=/run/netns/isolated-lab

# Or, if running in host netns, strictly permit only intended address family & ports
# via systemd cgroup-v2 BPF_PROG_TYPE_CGROUP_SOCK_ADDR (`SocketBindAllow=`):
RestrictAddressFamilies=AF_INET AF_NETLINK AF_PACKET
SocketBindDeny=any
SocketBindAllow=ipv4:udp:67
SocketBindAllow=ipv4:udp:53
```

> **The BPF-LSM (`LSM_HOOK(bpf)`) Collision Pitfall**: Hardening teams increasingly deploy eBPF **BPF-LSM** (`lsm=...,bpf` kernel parameter) programs that restrict the `bpf()` syscall (`BPF_PROG_LOAD` / `BPF_LINK_CREATE`) to prevent rogue eBPF implants. If your BPF-LSM policy denies `bpf()` calls from **`systemd` (PID 1)** or container shims (**`runc` / `crun`**) without an explicit runtime allowlist, `systemd`'s **`SocketBindAllow=` / `IPAddressAllow=`** cannot attach its `BPF_PROG_TYPE_CGROUP_SOCK_ADDR` hooks — the unit fails to start (the error lands in the journal, where it is easy to miss on a busy host)—and Kubernetes/LXC pods fail on `BPF_PROG_TYPE_CGROUP_DEVICE` attachment! Always exempt PID 1 (`systemd`) and signed container-runtime binaries inside your BPF-LSM `security_bpf` gate, and give `systemd`/containers explicit `LimitMEMLOCK=infinity` where cgroup maps require locked pages.

---

## 5. Verified Go Kernel Conflict Matrix & `NETLINK_SOCK_DIAG` Test Harness

The complete Go test suite below (`socket_conflict_diag_test.go`) compiles cleanly under `go vet ./...` and passes `go test -race -v ./...` inside an isolated `unshare -r -n` network namespace with real Linux kernel sockets — on a kernel with `CONFIG_INET_DIAG` enabled (see the `ENOENT` skip in the first subtest: without it, `NETLINK_SOCK_DIAG` answers `-ENOENT` and `ss` falls back to `/proc/net/udp`). Set the namespace up first:

```bash
# Inside unshare -r -n, before running the suite:
ip link add br0 type dummy && ip addr add 192.0.2.1/24 dev br0 && ip link set br0 up
ip link add br1 type dummy && ip addr add 198.51.100.1/24 dev br1 && ip link set br1 up
```

```go
package sockdiag

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"syscall"
	"testing"
)

const (
	netlinkSockDiag   = 4
	sockDiagByFamily  = 20
	nlmFRequest       = 0x01
	nlmFDump          = 0x300
	nlmsgNoop         = 0x01
	nlmsgError        = 0x02
	nlmsgDone         = 0x03
	nlmsgHdrLen       = 16
	inetDiagReqV2Size = 56
	inetDiagMsgSize   = 72
)

// UDPSocketEntry represents a live IPv4 UDP socket parsed from NETLINK_SOCK_DIAG.
type UDPSocketEntry struct {
	LocalAddr netip.Addr
	LocalPort uint16
	BoundIf   uint32
	IfName    string
	UID       uint32
	Inode     uint32
	State     uint8
}

// DumpIPv4UDPSockets queries the Linux kernel synchronously via NETLINK_SOCK_DIAG
// (SOCK_DIAG_BY_FAMILY) and parses binary struct inet_diag_msg responses.
func DumpIPv4UDPSockets() ([]UDPSocketEntry, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, netlinkSockDiag)
	if err != nil {
		return nil, fmt.Errorf("socket(AF_NETLINK, NETLINK_SOCK_DIAG): %w", err)
	}
	defer syscall.Close(fd)

	if err := syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return nil, fmt.Errorf("bind(AF_NETLINK): %w", err)
	}

	// Build nlmsghdr (16B) + inet_diag_req_v2 (56B)
	msg := make([]byte, nlmsgHdrLen+inetDiagReqV2Size)
	binary.NativeEndian.PutUint32(msg[0:4], uint32(len(msg)))
	binary.NativeEndian.PutUint16(msg[4:6], sockDiagByFamily)
	binary.NativeEndian.PutUint16(msg[6:8], nlmFRequest|nlmFDump)
	binary.NativeEndian.PutUint32(msg[8:12], 1)  // seq
	binary.NativeEndian.PutUint32(msg[12:16], 0) // pid (kernel)

	// inet_diag_req_v2 header
	msg[16] = syscall.AF_INET
	msg[17] = syscall.IPPROTO_UDP
	msg[18] = 0                                           // idiag_ext
	msg[19] = 0                                           // pad
	binary.NativeEndian.PutUint32(msg[20:24], 0xFFFFFFFF) // all socket states

	if err := syscall.Sendto(fd, msg, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return nil, fmt.Errorf("sendto(NETLINK_SOCK_DIAG): %w", err)
	}

	var entries []UDPSocketEntry
	buf := make([]byte, 65536)

	for {
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if err != nil {
			return nil, fmt.Errorf("recvfrom(NETLINK_SOCK_DIAG): %w", err)
		}
		msgs, err := syscall.ParseNetlinkMessage(buf[:n])
		if err != nil {
			return nil, fmt.Errorf("ParseNetlinkMessage: %w", err)
		}
		for _, m := range msgs {
			switch m.Header.Type {
			case nlmsgNoop:
				continue
			case nlmsgDone:
				return entries, nil
			case nlmsgError:
				if len(m.Data) >= 4 {
					errno := int32(binary.NativeEndian.Uint32(m.Data[:4]))
					if errno != 0 {
						return nil, fmt.Errorf("netlink error: %w", syscall.Errno(-errno))
					}
				}
				return entries, nil
			case sockDiagByFamily:
				if len(m.Data) < inetDiagMsgSize {
					continue
				}
				// Offsets inside struct inet_diag_msg:
				//   [0]: family, [1]: state
				//   [4:6]: sport (big-endian), [8:12]: src IPv4 (4 bytes)
				//   [40:44]: idiag_if (uint32)
				//   [64:68]: idiag_uid (uint32), [68:72]: idiag_inode (uint32)
				sport := binary.BigEndian.Uint16(m.Data[4:6])
				var ip4 [4]byte
				copy(ip4[:], m.Data[8:12])
				ifIdx := binary.NativeEndian.Uint32(m.Data[40:44])
				uid := binary.NativeEndian.Uint32(m.Data[64:68])
				inode := binary.NativeEndian.Uint32(m.Data[68:72])

				ifName := ""
				if ifIdx != 0 {
					if iface, err := net.InterfaceByIndex(int(ifIdx)); err == nil {
						ifName = iface.Name
					}
				}

				entries = append(entries, UDPSocketEntry{
					LocalAddr: netip.AddrFrom4(ip4),
					LocalPort: sport,
					BoundIf:   ifIdx,
					IfName:    ifName,
					UID:       uid,
					Inode:     inode,
					State:     m.Data[1],
				})
			}
		}
	}
}

// BindingFinding represents a deterministic socket conflict or drift detection.
type BindingFinding struct {
	Code    string
	Detail  string
	IfName  string
	Address string
}

// AuditPort67Bindings inspects live UDP port 67 sockets against expected managed
// interface IPs and detects wildcard shadow conflicts + missing interface binds.
func AuditPort67Bindings(entries []UDPSocketEntry, expected map[string]netip.Addr) []BindingFinding {
	var findings []BindingFinding
	boundByIP := make(map[netip.Addr]UDPSocketEntry)

	for _, e := range entries {
		if e.LocalPort != 67 {
			continue
		}
		if e.LocalAddr.IsUnspecified() {
			findings = append(findings, BindingFinding{
				Code:    "WILDCARD_SHADOW_CONFLICT",
				IfName:  e.IfName,
				Address: fmt.Sprintf("%s%%%s:%d", e.LocalAddr, e.IfName, e.LocalPort),
				Detail:  "INADDR_ANY UDP:67 listener (even with SO_BINDTODEVICE) triggers EADDRINUSE against unicast binds lacking SO_BINDTODEVICE+SO_REUSEADDR",
			})
		} else {
			boundByIP[e.LocalAddr] = e
		}
	}

	for ifName, ip := range expected {
		if _, ok := boundByIP[ip]; !ok {
			findings = append(findings, BindingFinding{
				Code:    "MISSING_EXPECTED_BIND",
				IfName:  ifName,
				Address: fmt.Sprintf("%s:67", ip),
				Detail:  "expected unicast UDP:67 fallback socket absent (unicast renewals risk ICMP Port Unreachable)",
			})
		}
	}

	return findings
}

func bindUDPTestSocket(ip netip.Addr, port int, dev string, reuseAddr bool) (int, error) {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = syscall.Close(fd)
		}
	}()

	if reuseAddr {
		if err := syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1); err != nil {
			return -1, err
		}
	}
	if dev != "" {
		if err := syscall.SetsockoptString(fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, dev); err != nil {
			return -1, err
		}
	}

	sa := &syscall.SockaddrInet4{Port: port, Addr: ip.As4()}
	if err := syscall.Bind(fd, sa); err != nil {
		return -1, err
	}
	cleanup = false
	return fd, nil
}

func TestKernelUDPLibGetPortMatrixAndSockDiag(t *testing.T) {
	if _, err := net.InterfaceByName("br0"); err != nil {
		t.Fatalf("br0 missing (run inside unshare -r -n netns with br0/br1): %v", err)
	}
	if _, err := net.InterfaceByName("br1"); err != nil {
		t.Fatalf("br1 missing (run inside unshare -r -n netns with br0/br1): %v", err)
	}

	anyIP := netip.MustParseAddr("0.0.0.0")
	br1IP := netip.MustParseAddr("198.51.100.1")

	t.Run("wildcard_so_bindtodevice_collides_with_unbound_unicast_no_reuse", func(t *testing.T) {
		fd1, err := bindUDPTestSocket(anyIP, 67, "br0", true)
		if err != nil {
			t.Fatalf("bind 0.0.0.0%%br0:67 failed: %v", err)
		}
		defer syscall.Close(fd1)

		fd2, err := bindUDPTestSocket(br1IP, 67, "", false)
		if err == nil {
			syscall.Close(fd2)
			t.Fatalf("expected EADDRINUSE collision between %s%%br0:67 and %s:67 (no-dev, no-reuse)", anyIP, br1IP)
		}
		if !errors.Is(err, syscall.EADDRINUSE) {
			t.Fatalf("expected EADDRINUSE, got: %v", err)
		}

		// Confirm NETLINK_SOCK_DIAG reports exact idiag_if and AuditPort67Bindings flags both issues.
		// Skip (don't fail) when the kernel has no inet_diag handler
		// (CONFIG_INET_DIAG unset): sock_diag answers -ENOENT there,
		// and ss itself falls back to /proc/net/udp.
		entries, err := DumpIPv4UDPSockets()
		if err != nil {
			if errors.Is(err, syscall.ENOENT) {
				t.Skipf("NETLINK_SOCK_DIAG unavailable (CONFIG_INET_DIAG unset): %v", err)
			}
			t.Fatalf("DumpIPv4UDPSockets failed: %v", err)
		}
		br0Iface, _ := net.InterfaceByName("br0")
		sawBr0Wildcard := false
		for _, e := range entries {
			if e.LocalPort == 67 && e.LocalAddr == anyIP && e.BoundIf == uint32(br0Iface.Index) {
				sawBr0Wildcard = true
			}
		}
		if !sawBr0Wildcard {
			t.Fatalf("NETLINK_SOCK_DIAG missed 0.0.0.0:67 bound to br0 (ifindex=%d): %+v", br0Iface.Index, entries)
		}

		findings := AuditPort67Bindings(entries, map[string]netip.Addr{"br1": br1IP})
		codes := make(map[string]bool)
		for _, f := range findings {
			codes[f.Code] = true
		}
		if !codes["WILDCARD_SHADOW_CONFLICT"] || !codes["MISSING_EXPECTED_BIND"] {
			t.Fatalf("expected both WILDCARD_SHADOW_CONFLICT and MISSING_EXPECTED_BIND, got %+v", findings)
		}
	})

	t.Run("disjoint_so_bindtodevice_coexists_without_reuseaddr", func(t *testing.T) {
		fd1, err := bindUDPTestSocket(anyIP, 67, "br0", false)
		if err != nil {
			t.Fatalf("bind 0.0.0.0%%br0:67 failed: %v", err)
		}
		defer syscall.Close(fd1)

		fd2, err := bindUDPTestSocket(br1IP, 67, "br1", false)
		if err != nil {
			t.Fatalf("expected disjoint SO_BINDTODEVICE (br0 vs br1) to coexist, got: %v", err)
		}
		defer syscall.Close(fd2)
	})

	t.Run("so_reuseaddr_on_unicast_coexists_with_device_wildcard", func(t *testing.T) {
		fd1, err := bindUDPTestSocket(anyIP, 67, "br0", true)
		if err != nil {
			t.Fatalf("bind 0.0.0.0%%br0:67 failed: %v", err)
		}
		defer syscall.Close(fd1)

		fd2, err := bindUDPTestSocket(br1IP, 67, "", true)
		if err != nil {
			t.Fatalf("expected SO_REUSEADDR unicast socket to coexist, got: %v", err)
		}
		defer syscall.Close(fd2)
	})
}
```

---

## 6. Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Observable Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **`0.0.0.0%lxcbr0:67` Blocks `kea-dhcp4` Startup** | Helper `dnsmasq` binds `INADDR_ANY:67` (`SO_BINDTODEVICE`); target unicast socket has `sk_bound_dev_if == 0` & `SO_REUSEADDR=0` | `kea-dhcp4` fails with `EADDRINUSE` on completely unrelated physical NICs | Disable shadow `lxc-net`/`libvirt` `dnsmasq`; serve virtual bridges from primary `kea-dhcp4` or isolate via netns |
| **Unicast Renewals Trigger `ICMP Port Unreachable`** | `AF_PACKET` `SOCK_RAW` handles `DHCPDISCOVER`, but fallback `AF_INET` `<ip>:67` socket failed or dropped | Initial `DORA` works, yet `DHCPREQUEST` renewals at `T1` receive `ICMP Type 3 Code 3` | Monitor fallback UDP `:67` binds via `NETLINK_SOCK_DIAG` and reconcile on `RTM_NEWADDR` |
| **`nftables` `input` Rules Ignored by DHCP Server** | `AF_PACKET` taps frames in `packet_rcv()` inside `__netif_receive_skb_core()` ahead of `ip_local_deliver()` | Rogue interface receives DHCP offers despite `table inet input` `udp dport 67 drop` | Restrict `AF_PACKET` daemons to explicit interface lists + cBPF `SO_ATTACH_FILTER` or drop in `XDP`/`tc`/`ingress` |
| **Bridge Recreate Leaves Stale `ifindex`** | Virtual bridge destroyed and re-created (`ifindex` increments); `AF_PACKET` holds dead `sll_ifindex` | Daemon stays `active (running)` in `systemd`, yet stops answering DHCP on the bridge | Watch Netlink `RTM_NEWLINK` / `RTM_DELLINK` events and reload `AF_PACKET` listeners atomically |
| **`/proc/net/udp` Blindness During Audits** | `/proc/net/udp` does not expose `sk_bound_dev_if`, hiding `SO_BINDTODEVICE` scoping | Scripts misdiagnose `0.0.0.0:67` conflicts or miss interface-bound sockets | Query **`NETLINK_SOCK_DIAG`** (`SOCK_DIAG_BY_FAMILY`) and inspect `id.idiag_if` directly |
| **`udp_l3mdev_accept = 1` Cross-VRF Traffic Leak** | Setting `udp_l3mdev_accept = 1` lets a global (device-less) socket *receive* packets that arrived on a VRF slave interface — delivery-side, not a bind conflict (`udp_lib_get_port()` never consults it) | Multi-tenant VRF DHCP/DNS traffic leaks across tenants to the wrong daemon | Keep `net.ipv4.udp_l3mdev_accept = 0` and bind every tenant socket to its VRF device (both sockets device-bound, distinct `ifindex`) |
| **cBPF Hardcoded UDP Offset Drops IP-Option Packets** | Filter loads UDP dst port at `[34]` instead of dynamic `BPF_MSH` (`4 * ([14] & 0x0f)`) | Clients or relays emitting IPv4 options (e.g., Router Alert) silently vanish in `AF_PACKET` | Use `BPF_LDX\|BPF_B\|BPF_MSH` (`14`) + `BPF_IND` (`16`) and reject non-zero `frag_off & 0x1FFF` |
| **BPF-LSM Breaks `systemd` `SocketBindAllow=` & `runc`** | Strict `LSM_HOOK(bpf)` denies `BPF_PROG_LOAD` / `BPF_LINK_CREATE` to PID 1 or container shims | Units with `SocketBindAllow=` or `IPAddressAllow=` fail to start (error lands in the journal); pods fail cgroup setup | Allowlist PID 1 (`systemd`) and signed container runtimes inside BPF-LSM `security_bpf` policies |
| **`SO_REUSEADDR` Silent Packet Stealing** | Two listeners both enable `SO_REUSEADDR` without disjoint `SO_BINDTODEVICE` on overlapping ranges | Unicast DHCP/DNS requests intermittently hit the wrong daemon | Prefer disjoint `SO_BINDTODEVICE` or dedicated network namespaces over `SO_REUSEADDR` hacks |
| **Race on Hotplugged Bridge `dnsmasq --bind-interfaces`** | Bridge IP appears milliseconds after `dnsmasq` reads interfaces; `dnsmasq` still grabs `0.0.0.0:67` | Unpredictable boot-order `EADDRINUSE` race between services | Order `systemd` units cleanly (`After=sys-subsystem-net-devices-...`) or move off `dnsmasq` |

---

## Closing Thought

Wildcard `0.0.0.0%<bridge>:67` collisions feel magical until you trace `udp_lib_get_port()` down to the single boolean clause where `sk->sk_bound_dev_if == 0` breaks device isolation. Once you understand why DHCPv4 requires either `AF_PACKET` `SOCK_RAW` + `SO_ATTACH_FILTER` cBPF or a device-bound `INADDR_ANY` socket—and why `AF_PACKET` taps packets *ahead* of Netfilter's `input` hook—you stop stacking band-aid `SO_REUSEADDR` flags. Instead, you consolidate bridges under one authoritative DHCP/DNS engine, quarantine legacy helpers inside network namespaces or VRFs (`udp_l3mdev_accept = 0`), and verify every socket bind continuously through binary `NETLINK_SOCK_DIAG`.
