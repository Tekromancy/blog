---
title: "Migrating an Edge Firewall from FreeBSD pf (OPNsense) to Linux nftables & Virtualized KVM UKI Routers: Semantic Translation, IP-Less WAN Bridges, QEMU fw_cfg, and Zero-Risk Cutover"
description: "A hardcore systems-engineering guide to migrating top-of-rack FreeBSD pf / OPNsense routers onto Linux nftables and diskless KVM Unified Kernel Image (UKI) edge guests—covering pf-to-Netfilter semantic traps, dual-stack NAT/reply-to parity, br_netfilter isolation, QEMU fw_cfg provisioning, asymmetric return routes, and UEFI BootNext rollback."
pubDate: "2026-12-03"
updatedDate: "2026-12-03"
heroImage: "56.jpg"
tags: ["linux", "nftables", "freebsd", "pf", "kvm", "networking", "security", "virtualization"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Top-of-rack edge firewalls accumulate years of state: dozens of NAT port-forwards, multi-subnet DHCP reservations, split-horizon DNS overrides, reverse-proxy TLS termination rules, WireGuard meshes, and ISP-specific VLAN quirks. When teams migrate from a **FreeBSD `pf` appliance** (such as **OPNsense** or **pfSense**) onto a modern **Linux `nftables` + KVM-virtualized diskless Unified Kernel Image (UKI) edge router**, the hard part is rarely translating syntax.

The hard part is **semantic mismatch inside the kernel data plane**.

FreeBSD's `pf` evaluates rules last-match-wins unless marked `quick`, applies `rdr` before filter inspection while keeping `<associated-rule-id>` metadata, keeps state by default (with explicit `reply-to` available to pin return paths to an ingress gateway), and runs inside a monolithic appliance kernel alongside reverse proxies and web UIs. Linux Netfilter splits packet processing across prioritized `prerouting`, `input`, `forward`, and `postrouting` hooks inside `table inet`, lets you drop out-of-window packets with an explicit `ct state invalid` rule, leaks host traffic onto L2 WAN bridges if `br_netfilter` or host IPv6 SLAAC is left enabled, and drops asymmetric LAN-to-OPT flows silently the moment a hypervisor and virtual edge router share a flat bridge without deterministic return routes.

Getting this migration right turns your top-of-rack edge into an **ephemeral, immutable, sub-second rebootable Linux micro-perimeter** sitting cleanly ahead of your bare-metal hypervisor and Kubernetes control planes—with zero-downtime `efibootmgr --bootnext` rollback if a single packet goes missing during cutover.

![Obsidian Edge Firewall Citadel Isolating WAN Fiber Inside a Diskless KVM UKI Diamond Chamber](/images/pf-nft-edge-citadel-cyberpunk.jpg)
*Figure 0: Architectural isolation of a modern edge router migration—raw ISP fiber conduits enter a suspended, diskless KVM Unified Kernel Image (UKI) diamond micro-VM enforced by an emerald `nftables` inspection shield, passing sanitized traffic over an isolated point-to-point transit link into the bare-metal hypervisor fabric.*

---

## 1. Kernel Packet-Filter Semantics: FreeBSD `pf` vs. Linux `nftables` & Netfilter

Line-by-line regex converters between `pf.conf` (or OPNsense `config.xml`) and `nftables.conf` routinely produce rulesets that look plausible in review and immediately lock out WAN ingress, break IPv6, or silently open wildcard `accept`/`drop` holes in production. You have to translate **kernel hook order and evaluation invariants**, not surface grammar.

```text
+-----------------------------------------------------------------------------------+
|          KERNEL PACKET PIPELINE: FREEBSD pf  vs.  LINUX NETFILTER / nftables      |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [ FREEBSD pf (`netpfil/pf/pf.c`) ]                                               |
|    NIC RX -> `scrub` (reassemble / max-mss normalize)                             |
|           -> `nat-anchor` / `rdr` (DNAT rewrite occurs BEFORE filter pass!)       |
|           -> Filter rules evaluated TOP-TO-BOTTOM:                                |
|              ├── Non-`quick` rule matches -> records candidate action, KEEPS GOING|
|              ├── Last matching non-`quick` rule wins unless a `quick` rule hits!  |
|              └── `reply-to (if gw)` pins reverse state to ingress WAN gateway     |
|           -> `nat` (SrcNAT on egress) -> NIC TX                                 |
|                                                                                   |
|  -------------------------------------------------------------------------------  |
|                                                                                   |
|  [ LINUX NETFILTER (`table inet`, Hook Priority Ordered Low-to-High) ]            |
|    NIC RX -> `ingress` (`flowtable` fastpath bypasses conntrack/forward for       |
|           |   already-established TCP/UDP flows!)                                 |
|           -> `prerouting` (`priority mangle` -150: `ct mark` multi-WAN pin)       |
|           -> `prerouting` (`priority dstnat` -100: `dnat ip to <int>:<port>`)     |
|           -> FIB Routing Decision (`input` if local, `forward` if routed)         |
|           -> `input` / `forward` (`priority filter` 0, **FIRST-MATCH WINS**):     |
|              ├── `ct state invalid drop` (kills asymmetric triangle flows!)       |
|              ├── Post-DNAT destination IP/port already visible in `forward`!     |
|              └── Explicit `meta nfproto ipv4` guard required on `masquerade`!     |
|           -> `postrouting` (`priority srcnat` +100: `meta nfproto ipv4 masquerade`)|
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

![Dark Cyberpunk Technical Schematic Comparing FreeBSD pf Evaluation Loop Against Linux nftables Hook Pipeline and Flowtable Offload](/images/pf-vs-nftables-packet-pipeline.jpg)
*Figure 1: Contrast between FreeBSD `pf`'s stateful last-match traversal loop (amber upper pipeline) and Linux Netfilter's hook-ordered `nftables` pipeline (cyan/emerald lower pipeline) featuring an established-flow `flowtable` fastpath bypass arc and dual-stack `inet` splitter.*

### Six Silent Translation Traps That Break Migrations

1. **Last-Match vs. `quick` Priority Inversion**:
   In FreeBSD `pf`, omitting `quick` means evaluation **continues through the entire ruleset**; the *last* matching rule wins. In Linux `nftables`, **every `accept` or `drop` is terminal (first-match wins)**—identical to `pf quick`.
   - **Rule**: When compiling mixed `pf` rules into a single `nftables` chain, place all `quick` rules in their original top-down order, then append all non-`quick` rules in **reverse order** immediately above the chain's terminal `policy drop`. Never preserve source ordering blindly across non-`quick` rules.
2. **Post-DNAT Target Rewriting (`rdr` + `<associated-rule-id>`) & Hairpin Reflection**:
   In OPNsense/pfSense, creating a port forward (`rdr`) generates an associated WAN filter rule referencing the external alias/target (`<associated-rule-id>`). On Linux, `dstnat` (`priority -100`) executes **before** `forward` (`priority 0`). By the time the packet reaches `chain forward`, `ip daddr` and `tcp dport` already hold the **internal RFC 1918 server IP and internal port**, *not* the public VIP and external port!
   - Worse still: naive translators sometimes emit a blanket `ct status dnat accept` in `forward` to avoid tracking the translated tuple—silently bypassing per-interface, per-source-ACL, and per-service firewall policies on every port forward. Always bind the `forward` rule to `(iifname, ip saddr, ip daddr <internal_ip>, th dport <internal_port>, ct status dnat)`.
   - For **NAT reflection (hairpinning)** where LAN clients hit the public VIP, you need *three* pieces: a `prerouting` `dnat` rule matching internal ingress (`iifname != $WAN_IF`), a `forward` rule permitting the post-DNAT tuple on **transit ingress as well as WAN ingress** (`iifname { $WAN_IF, $TRANSIT_IF }`), and a matching `postrouting` `masquerade` rule (`iifname == oifname`) so the internal backend replies through the router instead of answering the LAN client directly from `10.20.0.50` (which breaks the client's TCP 3-way handshake). A `forward` rule that only names `$WAN_IF` silently drops every hairpin SYN at `policy drop` while external clients work fine.
3. **The `table inet` Dual-Stack `masquerade` Footgun**:
   `table inet` unifies IPv4 and IPv6 rule evaluation cleanly, eliminating duplicate `ip` and `ip6` tables. However, writing bare `oifname $WAN_IF masquerade` inside `table inet postrouting` causes Linux Netfilter to attempt **NAT66 masquerading on outbound IPv6 packets** (or fail ruleset loading depending on kernel/nft versions, or silently mangle SLAAC/IA_PD source addresses into the router's single WAN link address).
   - **Hardened invariant**: Always prefix IPv4 NAT inside `table inet` with **`meta nfproto ipv4`**:
     ```nft
     meta nfproto ipv4 oifname $WAN_IF masquerade
     ```
4. **Empty External Alias Degradation (`pf <table_name>` -> `nft @set`)**:
   Dynamic threat feeds, GeoIP lists, and BGP/IDS blocklists (`<alias><type>external</type></alias>` or URL tables) frequently start empty before a background cron/daemon populates them. If a naive translator skips empty lists by dropping the `ip saddr @set` predicate from a `block` rule, `block from <empty_blocklist> to any` degrades into **`drop` everything on WAN!**
   - **Hardened invariant**: Declare an empty named `set threat_blocklist_v4 { type ipv4_addr; flags interval; auto-merge; }` and emit `ip saddr @threat_blocklist_v4 drop` (which cleanly matches zero packets until populated). For *non-external* static aliases that unexpectedly resolve to zero entries, fail closed during compilation.
5. **Multi-WAN `pf reply-to` -> Linux `ct mark` + `ip rule`**:
   FreeBSD `pf` natively tags incoming state on secondary WANs with `reply-to (igb2 203.0.113.1)`, guaranteeing inbound SSH/WireGuard/HTTPS sessions return via the exact ISP circuit they entered on, regardless of the default route metric. Linux has no per-rule `reply-to` keyword.
   - **Equivalent mechanism**: Stamp new ingress flows on secondary WANs in `prerouting` (`priority mangle`) with `ct state new ct mark set 0x200`, restore `meta mark set ct mark` on reply packets arriving from internal interfaces, and steer marked flows via policy routing:
     ```bash
     ip rule add fwmark 0x200 lookup 200 pref 200
     ip route add default via 203.0.113.1 dev eth2 table 200
     ```
6. **`pf scrub` & BSD Pseudo-Groups vs. Linux MSS Clamping + `flowtable`**:
   Skip BSD-only interface groups (`lo0`, `pflog0`, `pfsync0`, `enc0`) during translation—Linux handles loopback via explicit `iifname "lo" accept` and logs via `nfnetlink_log` (`log group`). Replace `scrub in on $WAN all max-mss 1452` with `tcp flags syn tcp option maxseg size set rt mtu`. When adding a Linux **`flowtable`** for near-wire-speed established forwarding (skipping per-packet Netfilter traversal after the initial handshake), bind the `flowtable` to **base Ethernet/virtio devices (`eth0`, `eth1`)** rather than stacked VLAN sub-interfaces on older LTS kernels, and verify offload interaction with any `tc`/`IFB` traffic-shaping queues you run on WAN.

### `pf`-to-`nftables` Semantic Mapping Reference

| FreeBSD `pf` / OPNsense Construct | Linux `nftables` / Netfilter Equivalent | Critical Semantic Difference |
| :--- | :--- | :--- |
| `pass in quick on igb0 ...` | `chain input/forward` (`accept`) | `nft` is always `quick`; non-`quick` rules must reverse order |
| `block in on igb0 ...` (no `quick`) | Reverse-ordered tail rule before `policy drop` | Last match in `pf` vs first match in `nft` |
| `rdr on igb0 ... -> 10.20.0.50 port 8443` | `chain prerouting` (`dstnat` -100) `dnat ip to ...` | `forward` sees post-DNAT `10.20.0.50:8443`, not VIP:443 |
| `<associated-rule-id>` linked NAT rule | `ip daddr <int_ip> th dport <int_port> ct status dnat accept` | Never relax into unauthenticated `ct status dnat accept` |
| `nat on igb0 from $LAN -> (igb0)` | `meta nfproto ipv4 oifname $WAN_IF masquerade` | `meta nfproto ipv4` mandatory in `table inet` to avoid NAT66 |
| `table <blocklist> persist` (empty) | `set blocklist { type ipv4_addr; flags interval; }` | Keep `@set` lookup intact; never strip predicate on empty set |
| `reply-to (igb1 203.0.113.1)` | `mangle` `ct mark set` + `meta mark set ct mark` + `ip rule` | Linux requires symmetric conntrack mark + secondary routing table |
| `scrub on igb0 max-mss ...` | `tcp flags syn tcp option maxseg size set rt mtu` | Clamps MSS dynamically to route/PMTUD MTU |
| `pass out quick` + `keep state` | `ct state established,related accept` + `flow add @fastpath` | Offloads established flows after handshake; check `ct state invalid` |
| Comma-separated `igb1,opt1` + `lo0` | `iifname { "eth1", "eth3" }` (filter out `lo0`/`pflog0`) | Drop BSD pseudo-interfaces before `nft -c -f` syntax check |

### Verified Dual-Stack `nftables.conf` Reference

Every line below is syntax-checked and hook-validated against the Linux Netfilter parser via `nft -c -f` inside an isolated network namespace (`unshare -rn`) with dummy/VLAN devices:

```nft
#!/usr/sbin/nft -f
# Dual-Stack Linux nftables Edge Router Ruleset (table inet)
# Equivalent to FreeBSD pf rdr + pass/block quick + reply-to + scrub + state

flush ruleset

define WAN_IF     = "eth0.2"
define WAN2_IF    = "eth2"
define TRANSIT_IF = "eth1"
define LAN_NET    = 10.20.0.0/24
define OPT1_NET   = 10.20.1.0/24
define OPT2_NET   = 10.20.2.0/24
define PUB_VIP    = 198.51.100.10
define INTERNAL_WEB = 10.20.0.50

table inet edge_fw {
    # Named sets: empty threat_blocklist_v4 stays empty instead of degrading to wildcard drop!
    set threat_blocklist_v4 {
        type ipv4_addr
        flags interval
        auto-merge
    }

    set trusted_mgmt_v4 {
        type ipv4_addr
        flags interval
        elements = { 10.20.0.0/24, 10.20.254.0/30 }
    }

    # Software/hardware fastpath offload for established TCP/UDP flows
    # Note: Attach base physical/virtio devices (not stacked VLAN sub-interfaces on older kernels)
    flowtable fastpath {
        hook ingress priority filter
        devices = { eth0, eth1, eth2 }
    }

    # 1. Pre-routing Mangle: multi-WAN symmetric return-path marking (replaces pf reply-to)
    chain mangle_prerouting {
        type filter hook prerouting priority mangle; policy accept;

        # Stamp new inbound flows arriving on secondary WAN2
        iifname $WAN2_IF ct state new ct mark set 0x00000200

        # Restore ct mark -> fwmark when reply packets return from downstream transit
        iifname $TRANSIT_IF ct mark != 0 meta mark set ct mark
    }

    # 2. Pre-routing DNAT (replaces pf rdr on WAN + NAT reflection on internal segments)
    chain prerouting {
        type nat hook prerouting priority dstnat; policy accept;

        # External HTTPS port forward: 198.51.100.10:443 -> 10.20.0.50:8443
        iifname $WAN_IF ip daddr $PUB_VIP tcp dport 443 dnat ip to $INTERNAL_WEB:8443

        # Hairpin / NAT reflection for internal clients hitting the public VIP
        iifname $TRANSIT_IF ip daddr $PUB_VIP tcp dport 443 dnat ip to $INTERNAL_WEB:8443
    }

    # 3. Host / Edge Control-Plane Input Chain
    chain input {
        type filter hook input priority filter; policy drop;

        iifname "lo" accept
        ct state invalid drop
        ct state established,related accept

        # Mandatory IPv6 Neighbor Discovery & Path MTU Discovery (RFC 4890)
        icmpv6 type {
            nd-neighbor-solicit,
            nd-neighbor-advert,
            nd-router-solicit,
            nd-router-advert,
            packet-too-big,
            time-exceeded,
            parameter-problem,
            echo-request
        } accept

        # DHCPv6 client (UDP/546) for ISP IA_PD prefix delegation on WAN
        iifname $WAN_IF udp dport 546 accept

        # WireGuard tunnel termination
        iifname { $WAN_IF, $WAN2_IF } udp dport 51820 accept

        # Rate-limited ICMPv4 diagnostics
        ip protocol icmp icmp type echo-request limit rate 10/second burst 20 packets accept

        # Management SSH/health API strictly from trusted internal management subnets
        iifname $TRANSIT_IF ip saddr @trusted_mgmt_v4 tcp dport { 22, 9100 } accept
    }

    # 4. Forward Plane (Edge <-> Downstream Hypervisor & Internal VLANs)
    chain forward {
        type filter hook forward priority filter; policy drop;

        # Drop asymmetric/out-of-window packets immediately (catches triangle routing fast)
        ct state invalid drop

        # Fail-closed blocklist check (empty set matches 0 packets, never all packets)
        iifname { $WAN_IF, $WAN2_IF } ip saddr @threat_blocklist_v4 counter drop

        # TCP MSS clamping (replaces pf `scrub ... max-mss`)
        tcp flags syn tcp option maxseg size set rt mtu

        # Offload established TCP/UDP flows into Netfilter flowtable fastpath
        ip protocol { tcp, udp } ct state established flow add @fastpath
        ip6 nexthdr { tcp, udp } ct state established flow add @fastpath

        ct state established,related accept

        # Essential routed IPv6 PMTUD & diagnostics
        icmpv6 type { packet-too-big, time-exceeded, parameter-problem, echo-request } accept

        # Explicit post-DNAT forward permission (mirrors pf `<associated-rule-id>`)
        # Note: daddr and dport reflect the *translated* target after dstnat!
        # Transit ingress MUST be included: hairpin SYNs arrive on $TRANSIT_IF,
        # not $WAN_IF — a WAN-only rule silently drops all NAT reflection.
        iifname { $WAN_IF, $TRANSIT_IF } ip daddr $INTERNAL_WEB tcp dport 8443 ct status dnat accept

        # Downstream segment egress to WAN & controlled inter-VLAN policy
        iifname $TRANSIT_IF oifname { $WAN_IF, $WAN2_IF } ip saddr { $LAN_NET, $OPT1_NET, $OPT2_NET } accept
        iifname $TRANSIT_IF oifname { $WAN_IF, $WAN2_IF } ip6 saddr 2001:db8:4200::/56 accept
    }

    # 5. Post-routing SrcNAT (IPv4-only guard prevents accidental NAT66 on IPv6!)
    chain postrouting {
        type nat hook postrouting priority srcnat; policy accept;

        # CRITICAL: Always scope masquerade with `meta nfproto ipv4` inside `table inet`
        meta nfproto ipv4 oifname { $WAN_IF, $WAN2_IF } masquerade

        # Hairpin SNAT so internal servers see the edge transit IP instead of local client IP
        meta nfproto ipv4 iifname $TRANSIT_IF oifname $TRANSIT_IF ip daddr $INTERNAL_WEB tcp dport 8443 ct status dnat masquerade
    }
}
```

---

## 2. Hypervisor Edge Architecture: Isolating the WAN Plane in a Diskless KVM UKI Guest

Many top-of-rack deployments already run OPNsense virtualized inside a KVM/libvirt host (typically on a 4-port Intel `i226` / `X710` appliance or rack server) alongside application VMs, reverse proxies, and Kubernetes worker nodes. When replacing that stack with Linux, keeping the **WAN edge perimeter isolated inside a minimal, diskless Unified Kernel Image (UKI) KVM guest** preserves the physical security boundary while eliminating FreeBSD's heavy stateful image footprint.

Why a **diskless UKI** instead of a host-resident firewall or a traditional QCOW2 Linux router VM?

- **Zero persistent guest attack surface**: A signed PE32+ UKI (`kernel` + hardened `initramfs` + command line rolled into one EFI executable) boots directly via OVMF into a read-only `tmpfs` with **one static Go/Rust control-plane binary as PID 1**—no `sshd`, no package manager, no Python runtime, no writable `/var` disk for an attacker who cracks a parser vulnerability to persist across reboot.
- **Millisecond kernel restarts via signed `kexec_file_load(2)`**: When paired with `CONFIG_KEXEC_FILE=y` and `CONFIG_KEXEC_SIG_FORCE=y` (with the legacy unsigned `kexec_load(2)` path disabled via `CONFIG_KEXEC=n`), patching the edge UKI skips QEMU/OVMF PCI enumeration entirely and transitions kernel-to-kernel in under a second.
- **Hypervisor host handles heavy stateful services cleanly**: Heavyweight L7 services—HAProxy TLS termination, Unbound recursive DNS, Kea DHCPv4/v6, WireGuard mesh hubs, and observability collectors—stay on the hardened bare-metal Linux host (or isolated containers) *behind* the micro-VM's `nftables` shield, instead of exposing the hypervisor's host NIC stack directly to raw Internet packets.

### Threat-Model & Operational Comparison

| Edge Architecture | WAN NIC Exposure on Host Kernel | Persistent Guest Rootfs Attack Surface | Kernel Upgrade / Rollback Speed | Failure Isolation on Bad Rule / Parser CVE |
| :--- | :--- | :--- | :--- | :--- |
| **Monolithic BSD VM (OPNsense/pfSense)** | Medium (`vtnet` bridge) or Zero (VFIO) | **Large** (FreeBSD UFS/ZFS + PHP/Python + WebGUI + plugins) | Slow (full VM reboot + BSD package sets) | Compromised proxy/WebGUI lives in same kernel as WAN `pf` |
| **Host-Resident Linux `nftables`** | **High** (host kernel parses every raw WAN frame, IPv6 RA, VLAN tag) | **Host-wide** | Requires host kernel reboot (or `kexec`) | Single host kernel bug drops WAN + all VMs + storage simultaneously |
| **KVM Host + Diskless Linux UKI Edge Guest** | **Zero L3** (IP-less `br-wan` with `disable_ipv6=1` & `br_netfilter=0`) or **Zero L2** (VFIO) | **Minimal** (read-only UKI + single-binary PID 1 in `tmpfs`; reboot wipes persistence) | **Sub-second** (`kexec_file_load` or immutable EFI swap) | L3/L4 WAN exploits stay trapped inside unprivileged QEMU/KVM cgroup |

```text
+-----------------------------------------------------------------------------------+
|       HARDENED KVM HYPERVISOR + DISKLESS LINUX UKI EDGE ROUTER TOPOLOGY           |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [ ISP ONT / Carrier Fiber ]                                                      |
|         │  (802.1Q VLAN tag + 802.1p PCP CoS / MAC-locked port)                   |
|         ▼                                                                         |
|  enp2s0 (Physical WAN NIC on Hypervisor)                                          |
|    └──► `br-wan` (Linux L2 Bridge — ZERO IPv4, `disable_ipv6=1`, `stp=0`)         |
|           │  * Host `br_netfilter` MUST be disabled (`bridge-nf-call-* = 0`)!     |
|           ▼                                                                       |
|  +-----------------------------------------------------------------------------+  |
|  |  KVM GUEST: Diskless Signed UKI Edge Firewall (PID 1 Go/Rust Supervisor)    |  |
|  |  ├── `eth0` (virtio-net, cloned WAN MAC, VLAN + PCP QoS egress map)         |  |
|  |  ├── `qemu_fw_cfg` RO injection (`/sys/firmware/qemu_fw_cfg/by_name/...`)   |  |
|  |  ├── `table inet edge_fw` (`prerouting` DNAT, `forward` CT/flowtable, SNAT) |  |
|  |  └── `eth1` (virtio-net -> `br-transit`: `10.20.254.1/30`)                  |  |
|  +-----------------------------------------------------------------------------+  |
|           │                                                                       |
|           ▼  (Dedicated Point-to-Point Transit — NO Asymmetric Bypass!)           |
|  `br-transit` (`10.20.254.2/30` on Hypervisor Host)                               |
|    │                                                                              |
|    ├──► Host Routing / Downstream Bridges (Each NIC strictly isolated!):          |
|    │      ├── `br-lan`  (`enp3s0` ONLY -> `10.20.0.0/24` + K8s / VM bridges)      |
|    │      ├── `br-opt1` (`enp4s0` ONLY -> `10.20.1.0/24` Isolated Lab / DMZ)      |
|    │      └── `br-opt2` (`enp5s0` ONLY -> `10.20.2.0/24` IoT / Management)        |
|    └──► Host L7 Services: Kea DHCP (`:67`), Unbound (`:53`), HAProxy (`:80/:443`),|
|                           WireGuard (`:51820`), Host Admin UI (non-80/443 `:8443`)|
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

![Neon Isometric Cutaway of Bare-Metal KVM Server Hosting Diskless UKI Edge VM Across IP-Less L2 Bridge and Golden fw_cfg Conduit](/images/kvm-uki-ipless-bridge-fwcfg.jpg)
*Figure 2: Isometric cutaway of a hypervisor edge topology—a physical WAN port routes through an IP-less smoked-glass L2 bridge into a suspended diskless UKI micro-VM provisioned via read-only `fw_cfg` from host RAM, emitting sanitized traffic through a dedicated transit beam into isolated downstream segments.*

### IP-Less L2 WAN Bridge (`br-wan`) Hardening vs. VFIO-PCI

If your hypervisor has multiple physical NICs, dedicating one NIC exclusively via **VFIO-PCI passthrough** gives the UKI guest bare-metal DMA access with zero host kernel involvement in the NIC driver. However, VFIO requires functional IOMMU groups (`intel_iommu=on` / `amd_iommu=on`), prevents quick host-side `tcpdump` visibility during cutover, and breaks live bridge-based fallback testing.

An **IP-less Linux L2 bridge (`br-wan`)** gives nearly identical L3 isolation with clean `virtio-net` multi-queue performance, provided you enforce four mandatory host invariants:

1. **Zero Host Addresses & Zero Link-Local IPv6 (`disable_ipv6=1`)**:
   By default, Linux assigns an `fe80::` link-local IPv6 address to every `UP` bridge—exposing the hypervisor host's NDP stack to the Internet and confusing single-DUID ISP DHCPv6-PD leases!
   Configure `systemd-networkd` and `sysctl` so `br-wan` and its slave `enp2s0` remain pure L2 wires:
   ```ini
   # /etc/systemd/network/10-br-wan.netdev
   [NetDev]
   Name=br-wan
   Kind=bridge
   [Bridge]
   STP=false
   ForwardDelaySec=0
   # Forward 802.1X EAPOL (0x0180c2000003) if ISP fiber requires supplicant passthrough
   GroupForwardMask=0x0008
   ```
   ```ini
   # /etc/systemd/network/11-br-wan.network
   [Match]
   Name=br-wan
   [Network]
   DHCP=no
   IPv6AcceptRA=no
   LinkLocalAddressing=no
   KeepConfiguration=static
   [Link]
   RequiredForOnline=no
   ```
   Pair with `/etc/sysctl.d/90-wan-bridge-isolation.conf`:
   ```ini
   net.ipv6.conf.br-wan.disable_ipv6 = 1
   net.ipv6.conf.enp2s0.disable_ipv6 = 1
   net.ipv6.conf.br-wan.accept_ra = 0
   ```
2. **Disable `br_netfilter` (`bridge-nf-call-* = 0`) — The Kubernetes/Docker Silent Killer**:
   The moment Docker, containerd, Cilium, or `kube-proxy` runs on a Linux host, it frequently executes `modprobe br_netfilter` and defaults `net.bridge.bridge-nf-call-iptables = 1` and `bridge-nf-call-ip6tables = 1`.
   - **What breaks silently**: Every L2 frame crossing `br-wan` between `enp2s0` and `vnet0` (your UKI firewall's WAN tap!) suddenly gets dragged up through the **host's own `nftables`/`iptables` `FORWARD` chain**! If the host's default `FORWARD` policy is `DROP` (or Docker's `DOCKER-USER` / host firewall blocks unassociated external traffic), **100% of ISP packets die on the bridge before ever reaching the edge firewall VM**!
   - **Fix**: Pin these sysctls permanently on every edge hypervisor:
     ```ini
     net.bridge.bridge-nf-call-iptables = 0
     net.bridge.bridge-nf-call-ip6tables = 0
     net.bridge.bridge-nf-call-arptables = 0
     ```
   *(If the host uses Linux bridge-based container CNI alongside `br-wan`, verify whether your CNI actually requires `br_netfilter`; modern `veth` routed CNIs like Cilium eBPF or Calico BGP do not).*
3. **ISP Fiber Carrier Quirks: 802.1Q VLAN + 802.1p PCP CoS + MAC Preservation**:
   Many residential and enterprise FTTH/GPON providers enforce two brutal L2 constraints on the Optical Network Terminal (ONT):
   - **MAC lock / lease pinning**: Switching from OPNsense to a new MAC address on `br-wan` triggers a multi-hour DHCP lease lockout or requires power-cycling the ONT. Preserve the exact WAN interface `<mac address='...'/>` inside the UKI guest's libvirt `virtio-net` NIC stanza.
   - **802.1p PCP Priority Tagging (`egress-qos-map`)**: Certain fiber ISPs drop DHCP/ARP or cap throughput to 10 Mbps unless packets on WAN VLAN (e.g., VLAN `2`) carry 802.1p Class-of-Service PCP bits (`2` or `3`) inside the 802.1Q header. Linux `8021q` maps `skb->priority` (`FROM`) to the 3-bit PCP field (`TO`):
     ```bash
     # Map skb->priority 0 -> PCP 2 (default), 2 -> PCP 2, 6 -> PCP 3
     ip link add link eth0 name eth0.2 type vlan id 2 egress-qos-map 0:2 2:2 6:3 7:3
     ```
     (Or keep `egress-qos-map 0:0 2:2 6:3` and selectively stamp `oifname "eth0.2" meta priority set 0:2` inside an `nftables` `postrouting` `mangle` chain.)
4. **Strict Bridge `hostDevices` Isolation (Preventing `opt1`/`opt2` Bridge Bleed)**:
   During automated migration from OPNsense (`wan`, `lan`, `opt1`, `opt2`), a frequent compiler bug appends *all* non-WAN physical NICs (`enp3s0`, `enp4s0`, `enp5s0`) into `br-lan` (`lan.hostDevices`) as a lazy default. That instantly collapses L2 segmentation between your trusted LAN, isolated lab/DMZ (`opt1`), and untrusted IoT (`opt2`) into one flat broadcast domain! Always enforce a 1-to-1 physical-member check proving each non-LAN physical NIC resides exclusively in its own dedicated bridge (`br-opt1`, `br-opt2`) or dedicated SR-IOV/virtio pass-through interface.

---

## 3. Diskless UKI Provisioning (`qemu_fw_cfg`), Return-Route Symmetry, and `DHCPv6 IA_PD` (`track6`)

How do you inject environment-specific interface topology, static WAN/transit routes, TLS CA roots, and bootstrap credentials into a **read-only, diskless UKI guest** without attaching a mutable cloud-init QCOW2 disk or exposing a `virtiofs` host filesystem?

### Read-Only Bootstrap via `qemu_fw_cfg` (`CONFIG_FW_CFG_SYSFS=y`)

QEMU's firmware configuration device (`fw_cfg`) lets libvirt pass named binary or YAML/JSON blobs directly from hypervisor memory into the guest kernel's sysfs tree (`/sys/firmware/qemu_fw_cfg/by_name/<key>/raw`) **before a single disk driver loads**:

```xml
<!-- Extract from libvirt domain XML: read-only QEMU fw_cfg bootstrap -->
<domain type='kvm' xmlns:qemu='http://libvirt.org/schemas/domain/qemu/1.0'>
  <sysinfo type='fwcfg'>
    <entry name='opt/edge/meta-data' file='/run/edge-uki/meta-data.json'/>
    <entry name='opt/edge/user-data' file='/run/edge-uki/user-data.yaml'/>
    <entry name='opt/edge/ca.crt'    file='/etc/edge-pki/ca.crt'/>
  </sysinfo>
  <os firmware='efi'>
    <type arch='x86_64' machine='q35'>hvm</type>
    <kernel>/var/lib/libvirt/images/edge-uki-signed.efi</kernel>
    <cmdline>console=ttyS0 lockdown=confidentiality module.sig_enforce=1</cmdline>
  </os>
  <!-- Pure virtio-net interfaces; ZERO writable block devices attached -->
</domain>
```

Inside the diskless guest (compiled with `CONFIG_FW_CFG_SYSFS=y`), PID 1 validates the payload checksum/signature, parses `/sys/firmware/qemu_fw_cfg/by_name/opt/edge/user-data/raw` in memory, configures `netlink` + `nftables`, and **never** leaves a readable cloud-init ISO mounted inside `/dev/sr*` or `/mnt`. Always bind host staging files under `0600` root-owned `/run/...` tmpfs paths and scrub sensitive bootstrap tokens in guest RAM immediately after enrollment.

### The Asymmetric Triangle-Routing & `nf_conntrack INVALID` Trap

One of the nastiest silent failures in virtualized edge migrations happens when operators connect the **Edge UKI**, the **Hypervisor Host**, and **LAN clients** onto the **same `br-lan` (`10.20.0.0/24`)** while downstream subnets (`opt1 = 10.20.1.0/24`, `opt2 = 10.20.2.0/24`) live on the Hypervisor Host!

Watch what happens to a single TCP connection between a LAN workstation (`10.20.0.50`) and a server on `opt1` (`10.20.1.10`)—or worse, even between `opt1` and the Internet—when return routes or transit links are miswired:

```text
+-----------------------------------------------------------------------------------+
|       TRAP A: ASYMMETRIC TRIANGLE ROUTING & `ct state invalid` DROP               |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  Scenario 1 (Shared `br-lan` Bypass):                                             |
|    Workstation (`10.20.0.50`) -> Default GW = Edge UKI (`10.20.0.1`)              |
|    Edge UKI forwards SYN to Hypervisor (`10.20.0.2`) -> Server (`10.20.1.10`)     |
|    Server replies to Hypervisor (`10.20.1.1`) -> Hypervisor sees `10.20.0.50`     |
|    is directly connected on `br-lan` -> SENDS SYN-ACK DIRECTLY TO WORKSTATION!    |
|    Result: Edge UKI NEVER sees SYN-ACK -> Conntrack drops next ACK as `INVALID`!  |
|                                                                                   |
|  Scenario 2 (Missing Return Routes in Edge UKI `fw_cfg` Static Routes):           |
|    `opt1` (`10.20.1.10`) -> Hypervisor -> Edge UKI -> WAN (`198.51.100.10` NAT)   |
|    WAN reply returns to Edge UKI (`10.20.1.10` post-SNAT) -> Edge UKI lacks       |
|    `10.20.1.0/24 via <hypervisor>` in `fw_cfg` routes -> SENDS REPLY TO WAN GW!   |
|                                                                                   |
|  THE CLEAN CURE: Dedicated Point-to-Point `br-transit` (`10.20.254.0/30`)         |
|    Edge UKI (`eth1: 10.20.254.1/30`) <===[br-transit]===> Hypervisor (`10.20.254.2/30`)|
|    Edge UKI `fw_cfg` static routes:                                               |
|      10.20.0.0/24 via 10.20.254.2 dev eth1                                        |
|      10.20.1.0/24 via 10.20.254.2 dev eth1                                        |
|      10.20.2.0/24 via 10.20.254.2 dev eth1                                        |
|    (Every LAN/OPT/WAN inter-zone flow traverses BOTH directions symmetrically!)     |
+-----------------------------------------------------------------------------------+
```

Two complementary guarantees eliminate triangle routing forever:
1. **Dedicated `/30` or `/31` Transit Interconnect (`br-transit`)**: Either give the Edge UKI direct virtual NICs into every L2 segment (`br-lan`, `br-opt1`, `br-opt2`) as the sole L3 gateway, *or* keep all internal L3 SVIs on the Hypervisor Host behind a pure `/30` point-to-point `br-transit` bridge (`10.20.254.1/30` <-> `10.20.254.2/30`). When the Hypervisor holds the downstream SVIs, it never injects an overlapping `10.20.0.0/24` connected route on the Edge link—and **every** host/Edge packet passes cleanly through both sides of `nf_conntrack`.
2. **Automatic Downstream Return-Route Derivation in `fw_cfg`**: Never rely on humans hand-typing static return routes for every VLAN, WireGuard pool, and Kubernetes pod CIDR (`10.244.0.0/16`) into the Edge UKI manifest. Derive `EdgeReturnRoutes` programmatically from every active downstream SVI/VPN/pod CIDR targeting the Hypervisor's `br-transit` IP before generating `user-data.yaml`—and reject applying any Hypervisor route that leaks `netdev.routes` back into raw host interfaces out of band.

### Translating OPNsense `track6` (`DHCPv6 IA_PD`) to Linux `systemd-networkd`

In OPNsense/pfSense, setting LAN interfaces to **`Track Interface (WAN)`** with Prefix ID `0`, `1`, `2` automatically triggers `dhcp6c` to request a `/56` `IA_PD` (Identity Association for Prefix Delegation) from the ISP, slices `/64` sub-prefixes per downstream VLAN, and spawns `radvd` to broadcast SLAAC Router Advertisements (`RA`).

In a minimal diskless Linux edge appliance, **this is the #1 parity gap** during hasty migrations: IPv4 masquerading comes up immediately, everyone celebrates, and **all internal IPv6 silently stays dark** because the stripped-down PID 1 loop never sent a `DHCPv6 Solicit` with `IA_PD`, or forgot to relay `IPv6Prefix` sub-allocations downstream!

On full `systemd-networkd` Linux edges, translate `track6` natively:

```ini
# /etc/systemd/network/20-wan-pd.network (Upstream WAN receiving /56 IA_PD)
[Match]
Name=eth0.2
[Network]
DHCP=yes
IPv6AcceptRA=yes
[DHCPv6]
WithoutRA=solicit
PrefixDelegationHint=::/56
UseDNS=no

# /etc/systemd/network/30-lan-track6.network (Downstream Subnet 0x01; VLAN sub-interface on the guest's LAN-facing NIC in the direct-NIC variant of §3)
[Match]
Name=eth1.10
[Network]
DHCPPrefixDelegation=yes
IPv6SendRA=yes
[DHCPPrefixDelegation]
UplinkInterface=eth0.2
SubnetId=0x1
Announce=yes
```

And if your Edge UKI runs a **custom zero-dependency Go/Rust PID 1** without `systemd-networkd`, make sure your migration checklist explicitly audits whether the DHCPv6 `IA_PD` client + downstream `DHCPv6-PD` / `RA` relay loop is actually wired into PID 1's event loop before cutting over dual-stack workloads!

---

## 4. Service Parity, Offline Pre-Flight Validation, and Verified Go Translator/Auditor

Beyond kernel rules and bridges, real-world OPNsense migrations bundle four core infrastructure services whose edge-case semantics must be checked **offline before you touch the rack**:

1. **Kea DHCPv4 (`kea-dhcp4 -t`)**: Validate all static MAC-to-IP reservations (`staticmap` -> `reservations`), router options, and multi-subnet relay pools. OPNsense often accumulates duplicate MAC reservations across legacy `isc-dhcpd` and `kea` XML nodes—deduplicate by MAC and validate with `kea-dhcp4 -t kea-dhcp4.conf`.
2. **Unbound Recursive DNS (`unbound-checkconf`)**: Consolidate *both* `Unbound` host overrides and legacy `Dnsmasq` overrides from `config.xml`, check split-horizon `local-zone` precedence, and verify DNSSEC root trust-anchor paths exist in the read-only filesystem.
3. **HAProxy TLS / Auth / Port Collision (`haproxy -c -f`)**:
   - **WebGUI Port Collision**: Default hypervisor/firewall web consoles bind `:443` (and sometimes `:80` redirect). If your migrated HAProxy frontend terminates public HTTPS on `:443` and ACME HTTP-01 on `:80`, binding the host management UI to `:443` causes a silent bind race where whichever daemon wins breaks the other! Pin the management UI strictly to an internal non-standard port (e.g., `:8443` or `:9443`) bound only to the management/LAN interface.
   - **TLS PEM Assembly & Legacy Parity**: HAProxy requires single concatenated PEM bundles (`leaf + intermediate chain + private key` in `chmod 0600`), explicit **`http-response set-header Strict-Transport-Security`** emission if enabled on OPNsense, **`userlist` / `http_auth()`** Basic Auth ACL migration, and explicit `ssl verify none` backend flags for internal self-signed origin endpoints.
4. **WireGuard Multi-Tunnel & `AllowedIPs` Disjointness**: Audit whether the OPNsense host runs *multiple* WireGuard instances (e.g., `wg0` on `:51820` and a secondary `wg1` on `:51828`). Confirm your target schema supports multi-instance `wg*` interfaces *or* cleanly consolidates peers with non-overlapping `AllowedIPs` before disabling unused secondary tunnels, and verify private key presence post-deploy (`wg show`).

```bash
# Offline Pre-Flight Validation Gate (run in CI or staging BEFORE rack cutover)
unshare -rn sh -c '
  ip link add eth0 type dummy &&
  ip link add eth1 type dummy &&
  ip link add eth2 type dummy &&
  ip link add link eth0 name eth0.2 type vlan id 2 &&
  nft -c -f ./staged/edge_fw.nft
'
kea-dhcp4 -t ./staged/kea-dhcp4.conf
unbound-checkconf ./staged/unbound.conf
haproxy -c -f ./staged/haproxy.cfg
```

### Compile-Tested Go Semantic Translator & Topology Auditor (`pf2nft.go`)

The following standalone standard-library Go package encodes every semantic invariant above—`pf` `quick` vs. last-match reversal, `<associated-rule-id>` post-DNAT rewriting + hairpin SNAT, empty external set preservation, `meta nfproto ipv4` NAT guarding, `reply-to` `ct mark` stamping, `br_netfilter` / `disable_ipv6` checking, bridge-isolation auditing, return-route completeness, and WebGUI port-collision detection:

```go
// pf2nft.go — Semantic pf-to-nftables compiler & KVM UKI topology auditor
package pf2nft

import (
	"fmt"
	"sort"
	"strings"
)

// PFRule models a parsed FreeBSD pf / OPNsense filter rule.
type PFRule struct {
	ID              string
	Action          string   // "pass" or "block"
	Quick           bool     // true = first-match; false = last-match wins in pf
	Interfaces      []string // may include pseudo-groups like "lo0" or "pflog0"
	SrcAlias        string
	DstIP           string
	DstPort         int
	Proto           string // "tcp", "udp", "any"
	AssociatedNATID string // matches RDRRule.ID when auto-linked by OPNsense
	ReplyToGW       string // multi-WAN gateway IP for pf reply-to
}

// RDRRule models a FreeBSD pf `rdr` / OPNsense port-forward entry.
type RDRRule struct {
	ID         string
	InIface    string
	ExtIP      string
	ExtPort    int
	IntIP      string
	IntPort    int
	Proto      string
	Reflection bool
}

// AliasSet models a pf table / OPNsense alias.
type AliasSet struct {
	Name     string
	External bool // true = populated dynamically at runtime (e.g. URL table / BGP / crowdsec)
	Entries  []string
}

// CompiledRuleset holds deterministic nftables rules split by hook.
type CompiledRuleset struct {
	Sets        []string
	MangleRules []string
	Prerouting  []string
	Forward     []string
	Postrouting []string
}

var bsdPseudoIfaces = map[string]bool{
	"lo0": true, "pflog0": true, "pfsync0": true, "enc0": true,
}

// CompilePFToNFT translates FreeBSD pf rules into first-match Linux nftables chains.
func CompilePFToNFT(
	aliases map[string]AliasSet,
	rdrs []RDRRule,
	rules []PFRule,
	wanIfaces []string,
) (CompiledRuleset, error) {
	var out CompiledRuleset

	rdrByID := make(map[string]RDRRule, len(rdrs))
	for _, r := range rdrs {
		if r.InIface == "" || r.IntIP == "" || r.IntPort <= 0 {
			return out, fmt.Errorf("rdr %q missing required target fields", r.ID)
		}
		rdrByID[r.ID] = r
		proto := normalizeProto(r.Proto)
		out.Prerouting = append(out.Prerouting, fmt.Sprintf(
			"iifname %q ip daddr %s %s dport %d dnat ip to %s:%d comment \"rdr:%s\"",
			r.InIface, r.ExtIP, proto, r.ExtPort, r.IntIP, r.IntPort, r.ID,
		))
		if r.Reflection {
			out.Prerouting = append(out.Prerouting, fmt.Sprintf(
				"iifname != %q ip daddr %s %s dport %d dnat ip to %s:%d comment \"rdr-reflect:%s\"",
				r.InIface, r.ExtIP, proto, r.ExtPort, r.IntIP, r.IntPort, r.ID,
			))
			// Postrouting sees the post-DNAT internal destination (r.IntIP:r.IntPort).
			out.Postrouting = append(out.Postrouting, fmt.Sprintf(
				"meta nfproto ipv4 iifname != %q oifname != %q ip daddr %s %s dport %d ct status dnat masquerade comment \"hairpin:%s\"",
				r.InIface, r.InIface, r.IntIP, proto, r.IntPort, r.ID,
			))
		}
	}

	// Deterministic set emission so diffs stay stable.
	aliasNames := make([]string, 0, len(aliases))
	for name := range aliases {
		aliasNames = append(aliasNames, name)
	}
	sort.Strings(aliasNames)
	for _, name := range aliasNames {
		a := aliases[name]
		if len(a.Entries) == 0 && !a.External {
			return out, fmt.Errorf("non-external alias %q is empty; refusing unsafe wildcard degradation", name)
		}
		if len(a.Entries) == 0 {
			out.Sets = append(out.Sets, fmt.Sprintf("set %s { type ipv4_addr; flags interval; auto-merge; }", name))
		} else {
			out.Sets = append(out.Sets, fmt.Sprintf("set %s { type ipv4_addr; flags interval; elements = { %s }; }", name, strings.Join(a.Entries, ", ")))
		}
	}

	// Separate pf `quick` (first-match) from non-`quick` (last-match wins -> reverse in nft!).
	var quickRules, lastMatchRules []PFRule
	for _, rule := range rules {
		if rule.Quick {
			quickRules = append(quickRules, rule)
		} else {
			lastMatchRules = append(lastMatchRules, rule)
		}
	}

	ordered := make([]PFRule, 0, len(rules))
	ordered = append(ordered, quickRules...)
	for i := len(lastMatchRules) - 1; i >= 0; i-- {
		ordered = append(ordered, lastMatchRules[i])
	}

	for _, rule := range ordered {
		ifaces := filterPhysicalIfaces(rule.Interfaces)
		if len(rule.Interfaces) > 0 && len(ifaces) == 0 {
			continue // rule targeted only BSD pseudo-interfaces (e.g. lo0)
		}

		// Multi-WAN reply-to translation via conntrack mark + policy mark restoration.
		if rule.ReplyToGW != "" && len(ifaces) > 0 {
			markHex := ctMarkForGateway(rule.ReplyToGW)
			out.MangleRules = append(out.MangleRules, fmt.Sprintf(
				"iifname %s ct state new ct mark set %s comment \"reply-to:%s\"",
				formatIfaceMatch(ifaces), markHex, rule.ID,
			))
		}

		stmt, err := compileForwardRule(rule, ifaces, aliases, rdrByID)
		if err != nil {
			return out, err
		}
		out.Forward = append(out.Forward, stmt)
	}

	// Dual-stack guard: NEVER emit bare `oifname ... masquerade` inside table inet!
	for _, wan := range wanIfaces {
		out.Postrouting = append(out.Postrouting, fmt.Sprintf(
			"meta nfproto ipv4 oifname %q masquerade", wan,
		))
	}

	return out, nil
}

func compileForwardRule(rule PFRule, ifaces []string, aliases map[string]AliasSet, rdrByID map[string]RDRRule) (string, error) {
	verdict := "drop"
	switch rule.Action {
	case "pass":
		verdict = "accept"
	case "block":
		verdict = "drop"
	default:
		return "", fmt.Errorf("rule %q unsupported action %q", rule.ID, rule.Action)
	}

	var parts []string
	if len(ifaces) > 0 {
		parts = append(parts, "iifname "+formatIfaceMatch(ifaces))
	}

	if rule.SrcAlias != "" {
		if _, ok := aliases[rule.SrcAlias]; !ok {
			return "", fmt.Errorf("rule %q references unknown alias %q", rule.ID, rule.SrcAlias)
		}
		parts = append(parts, "ip saddr @"+rule.SrcAlias)
	}

	// Linked NAT filter rules must evaluate post-DNAT internal IP/port + ct status dnat.
	if rule.AssociatedNATID != "" {
		rdr, ok := rdrByID[rule.AssociatedNATID]
		if !ok {
			return "", fmt.Errorf("rule %q references missing rdr %q", rule.ID, rule.AssociatedNATID)
		}
		parts = append(parts, fmt.Sprintf(
			"ip daddr %s %s dport %d ct status dnat",
			rdr.IntIP, normalizeProto(rdr.Proto), rdr.IntPort,
		))
	} else {
		if rule.DstIP != "" {
			parts = append(parts, "ip daddr "+rule.DstIP)
		}
		if rule.DstPort > 0 {
			parts = append(parts, fmt.Sprintf("%s dport %d", normalizeProto(rule.Proto), rule.DstPort))
		}
	}

	parts = append(parts, verdict, fmt.Sprintf("comment %q", rule.ID))
	return strings.Join(parts, " "), nil
}

func filterPhysicalIfaces(in []string) []string {
	var out []string
	for _, iface := range in {
		if !bsdPseudoIfaces[iface] && iface != "" {
			out = append(out, iface)
		}
	}
	return out
}

func formatIfaceMatch(ifaces []string) string {
	if len(ifaces) == 1 {
		return fmt.Sprintf("%q", ifaces[0])
	}
	quoted := make([]string, len(ifaces))
	for i, name := range ifaces {
		quoted[i] = fmt.Sprintf("%q", name)
	}
	return "{ " + strings.Join(quoted, ", ") + " }"
}

func normalizeProto(p string) string {
	if p == "" || p == "any" {
		return "tcp"
	}
	return strings.ToLower(p)
}

func ctMarkForGateway(gw string) string {
	var sum uint32 = 0x100
	for i := 0; i < len(gw); i++ {
		sum = (sum*31 + uint32(gw[i])) & 0xffff
	}
	if sum == 0 {
		sum = 0x101
	}
	return fmt.Sprintf("0x%04x", sum)
}

// EdgeTopology models hypervisor bridging and routing invariants for a virtualized UKI edge router.
type EdgeTopology struct {
	WANBridge                   string
	LANBridge                   string
	TransitBridge               string
	HostBridgeMembers           map[string][]string
	NonLANPhysicalNICs          []string
	DownstreamSubnets           []string
	EdgeReturnRoutes            []string
	EdgeUsesSharedLANForRouting bool
	WebGUIPort                  int
	ReverseProxyPorts           []int
	BrNetfilterCallIPTables     bool
	WANBridgeIPv6Disabled       bool
}

// Finding reports a topology or packet-plane hazard.
type Finding struct {
	Severity string
	Code     string
	Detail   string
}

// AuditKVMTopology validates bridge isolation, return routes, and port non-overlap.
func AuditKVMTopology(t EdgeTopology) []Finding {
	var findings []Finding

	if t.BrNetfilterCallIPTables {
		findings = append(findings, Finding{
			Severity: "CRITICAL",
			Code:     "BR_NETFILTER_WAN_LEAK",
			Detail:   "net.bridge.bridge-nf-call-iptables=1 injects host Netfilter into L2 WAN bridge frames",
		})
	}
	if !t.WANBridgeIPv6Disabled {
		findings = append(findings, Finding{
			Severity: "HIGH",
			Code:     "WAN_BRIDGE_HOST_IPV6",
			Detail:   fmt.Sprintf("host bridge %q lacks disable_ipv6=1; host kernel exposes link-local fe80:: on raw ISP wire", t.WANBridge),
		})
	}

	nonLAN := make(map[string]bool, len(t.NonLANPhysicalNICs))
	for _, nic := range t.NonLANPhysicalNICs {
		nonLAN[nic] = true
	}
	for _, member := range t.HostBridgeMembers[t.LANBridge] {
		if nonLAN[member] {
			findings = append(findings, Finding{
				Severity: "CRITICAL",
				Code:     "BRIDGE_ISOLATION_BLEED",
				Detail:   fmt.Sprintf("isolated physical NIC %q attached to shared LAN bridge %q", member, t.LANBridge),
			})
		}
	}

	routeSet := make(map[string]bool, len(t.EdgeReturnRoutes))
	for _, r := range t.EdgeReturnRoutes {
		routeSet[r] = true
	}
	for _, sub := range t.DownstreamSubnets {
		if !routeSet[sub] {
			findings = append(findings, Finding{
				Severity: "HIGH",
				Code:     "MISSING_RETURN_ROUTE",
				Detail:   fmt.Sprintf("downstream subnet %q missing from Edge UKI fw_cfg static routes", sub),
			})
		}
	}

	if t.EdgeUsesSharedLANForRouting && t.TransitBridge == "" && len(t.DownstreamSubnets) > 0 {
		findings = append(findings, Finding{
			Severity: "HIGH",
			Code:     "ASYMMETRIC_TRIANGLE_CONTRACK",
			Detail:   "Edge UKI shares br-lan with clients for downstream subnets; return traffic bypasses Edge causing ct state invalid drops",
		})
	}

	for _, rp := range t.ReverseProxyPorts {
		if t.WebGUIPort == rp {
			findings = append(findings, Finding{
				Severity: "HIGH",
				Code:     "WEBGUI_PROXY_PORT_COLLISION",
				Detail:   fmt.Sprintf("hypervisor WebGUI port %d collides with migrated reverse-proxy listener", rp),
			})
		}
	}

	return findings
}
```

And its matching `go test -race` test suite (`pf2nft_test.go`):

```go
package pf2nft

import (
	"strings"
	"sync"
	"testing"
)

func TestCompilePFToNFTSemanticInvariants(t *testing.T) {
	aliases := map[string]AliasSet{
		"dynamic_blocklist": {Name: "dynamic_blocklist", External: true, Entries: nil},
		"trusted_lan":       {Name: "trusted_lan", External: false, Entries: []string{"10.20.0.0/24"}},
	}
	rdrs := []RDRRule{
		{
			ID: "rdr-https", InIface: "eth0.2", ExtIP: "198.51.100.10",
			ExtPort: 443, IntIP: "10.20.0.50", IntPort: 8443, Proto: "tcp", Reflection: true,
		},
	}
	rules := []PFRule{
		{ID: "nonquick-default-allow", Action: "pass", Quick: false, Interfaces: []string{"eth1"}, SrcAlias: "trusted_lan"},
		{ID: "nonquick-narrow-block", Action: "block", Quick: false, Interfaces: []string{"eth1"}, DstIP: "203.0.113.99"},
		{ID: "quick-drop-blocklist", Action: "block", Quick: true, Interfaces: []string{"eth0.2"}, SrcAlias: "dynamic_blocklist"},
		{ID: "pseudo-lo0-skip", Action: "pass", Quick: true, Interfaces: []string{"lo0"}},
		{ID: "linked-https-nat", Action: "pass", Quick: true, Interfaces: []string{"eth0.2"}, AssociatedNATID: "rdr-https"},
		{ID: "wan2-inbound", Action: "pass", Quick: true, Interfaces: []string{"eth2"}, DstPort: 51820, Proto: "udp", ReplyToGW: "203.0.113.1"},
	}

	compiled, err := CompilePFToNFT(aliases, rdrs, rules, []string{"eth0.2", "eth2"})
	if err != nil {
		t.Fatalf("unexpected compile error: %v", err)
	}

	fwdJoined := strings.Join(compiled.Forward, "\n")
	if strings.Contains(fwdJoined, "pseudo-lo0-skip") {
		t.Fatalf("expected BSD pseudo-interface lo0 rule to be skipped, got:\n%s", fwdJoined)
	}

	// Verify pf last-match non-quick ordering: narrow block must precede default allow in first-match nft.
	idxBlock := strings.Index(fwdJoined, "nonquick-narrow-block")
	idxAllow := strings.Index(fwdJoined, "nonquick-default-allow")
	if idxBlock < 0 || idxAllow < 0 || idxBlock > idxAllow {
		t.Fatalf("expected non-quick last-match rule to compile earlier in nft first-match order:\n%s", fwdJoined)
	}

	// Verify linked NAT filter binds to post-DNAT destination (10.20.0.50:8443) + ct status dnat.
	if !strings.Contains(fwdJoined, "ip daddr 10.20.0.50 tcp dport 8443 ct status dnat accept") {
		t.Fatalf("linked NAT rule did not rewrite to post-DNAT target:\n%s", fwdJoined)
	}

	// Verify empty external alias stays named set @dynamic_blocklist rather than wildcard drop.
	if !strings.Contains(fwdJoined, "ip saddr @dynamic_blocklist drop") {
		t.Fatalf("empty external set degraded instead of referencing @dynamic_blocklist:\n%s", fwdJoined)
	}

	// Verify IPv4-only NAT guard and post-DNAT hairpin SNAT target inside table inet.
	postJoined := strings.Join(compiled.Postrouting, "\n")
	if !strings.Contains(postJoined, `meta nfproto ipv4 oifname "eth0.2" masquerade`) {
		t.Fatalf("missing IPv4 nfproto guard on masquerade:\n%s", postJoined)
	}
	if !strings.Contains(postJoined, `ip daddr 10.20.0.50 tcp dport 8443 ct status dnat masquerade`) {
		t.Fatalf("hairpin SNAT did not target post-DNAT internal IP/port:\n%s", postJoined)
	}

	// Verify reply-to emits ct mark stamp in mangle.
	mangleJoined := strings.Join(compiled.MangleRules, "\n")
	if !strings.Contains(mangleJoined, "ct state new ct mark set 0x") {
		t.Fatalf("expected multi-WAN reply-to ct mark rule, got:\n%s", mangleJoined)
	}
}

func TestEmptyNonExternalAliasFailsClosed(t *testing.T) {
	aliases := map[string]AliasSet{
		"broken_static_list": {Name: "broken_static_list", External: false, Entries: nil},
	}
	if _, err := CompilePFToNFT(aliases, nil, nil, []string{"eth0"}); err == nil {
		t.Fatal("expected error for empty non-external alias, got nil")
	}
}

func TestAuditKVMTopologyFlagsHazardsAndCleanPass(t *testing.T) {
	broken := EdgeTopology{
		WANBridge:                   "br-wan",
		LANBridge:                   "br-lan",
		HostBridgeMembers:           map[string][]string{"br-lan": {"enp3s0", "enp4s0"}},
		NonLANPhysicalNICs:          []string{"enp4s0", "enp5s0"},
		DownstreamSubnets:           []string{"10.20.1.0/24", "10.20.2.0/24"},
		EdgeReturnRoutes:            []string{"10.20.1.0/24"},
		EdgeUsesSharedLANForRouting: true,
		WebGUIPort:                  443,
		ReverseProxyPorts:           []int{80, 443},
		BrNetfilterCallIPTables:     true,
		WANBridgeIPv6Disabled:       false,
	}
	findings := AuditKVMTopology(broken)
	if len(findings) != 6 {
		t.Fatalf("expected 6 topology findings, got %d: %+v", len(findings), findings)
	}

	clean := EdgeTopology{
		WANBridge:                   "br-wan",
		LANBridge:                   "br-lan",
		TransitBridge:               "br-transit",
		HostBridgeMembers:           map[string][]string{"br-lan": {"enp3s0"}},
		NonLANPhysicalNICs:          []string{"enp4s0", "enp5s0"},
		DownstreamSubnets:           []string{"10.20.1.0/24", "10.20.2.0/24"},
		EdgeReturnRoutes:            []string{"10.20.1.0/24", "10.20.2.0/24"},
		EdgeUsesSharedLANForRouting: false,
		WebGUIPort:                  8443,
		ReverseProxyPorts:           []int{80, 443},
		BrNetfilterCallIPTables:     false,
		WANBridgeIPv6Disabled:       true,
	}
	if got := AuditKVMTopology(clean); len(got) != 0 {
		t.Fatalf("expected clean topology to produce 0 findings, got %+v", got)
	}
}

func TestConcurrentCompileRaceFree(t *testing.T) {
	aliases := map[string]AliasSet{
		"trusted": {Name: "trusted", Entries: []string{"10.20.0.0/24"}},
	}
	rules := []PFRule{
		{ID: "r1", Action: "pass", Quick: true, Interfaces: []string{"eth1"}, SrcAlias: "trusted"},
	}
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := CompilePFToNFT(aliases, nil, rules, []string{"eth0"})
			if err != nil || len(res.Forward) != 1 || len(res.Postrouting) != 1 {
				t.Errorf("unexpected concurrent result: err=%v res=%+v", err, res)
			}
		}()
	}
	wg.Wait()
}
```

---

## 5. Zero-Risk Bare-Metal Cutover, Dual-Disk `efibootmgr --bootnext` Rollback, and Failure Matrix

When your top-of-rack router provides WAN connectivity to the entire cluster, **never wipe the running hypervisor disk in place**. A far safer bare-metal cutover pattern treats the migration as an **immutable disk-level A/B trial**:

1. **Audit Storage Topology Before Touching Installer Media**:
   Run `lsblk -f`, `cat /proc/mdstat`, and `efibootmgr -v` before powering down the legacy stack. On many bare-metal KVM hosts running degraded RAID-1 mirrors (`[2/1] [U_]` where one NVMe/SATA member already dropped out or holds only stale scratch partitions), **one physical drive remains completely expendable** while the active RAID-1 member still holds the entire untouched hypervisor + OPNsense `qcow2` boot disk.
2. **Offline Bundle & Secret Staging**:
   Keep an encrypted backup of the legacy router XML, VM definitions (`virsh dumpxml`), TLS PEM chains, WireGuard keys, and DHCP leases on external local media alongside your staged `/etc` target config bundle—so even a broken kernel interface name or missing CA file can be fixed from an isolated serial console without WAN access.
3. **Install Strictly to the Isolated Target Disk + Trial Boot with `efibootmgr --bootnext`**:
   Install the new Linux hypervisor + Edge UKI onto the isolated secondary disk (`/dev/sda`), **without writing an EFI boot entry ahead of the legacy disk (`BootOrder`)**—or keep the legacy hypervisor first in `BootOrder` and trigger **one-shot UEFI testing** via `BootNext`:

```bash
# 1. Inspect existing EFI boot entries (e.g., Boot0001 = Legacy Hypervisor, Boot0004 = New Linux Edge)
efibootmgr -v

# 2. Keep Boot0001 FIRST in persistent BootOrder so a power cycle or hard reset reverts!
efibootmgr -o 0001,0004

# 3. Stage a single-shot trial boot into the new Linux Edge Hypervisor (Boot0004)
efibootmgr --bootnext 0004
systemctl reboot
```

If the new stack drops WAN DHCP/VLAN tagging, fails HAProxy cert assembly, or refuses internal transit routing, **pressing the physical reset button (or triggering a remote PDU/watchdog reset) immediately reverts UEFI firmware back to `Boot0001`**, booting the untouched legacy hypervisor and `pf` VM cleanly inside two minutes. Only once every subnet, VPN tunnel, and DNS resolver passes live verification do you flip `BootOrder` permanently (`efibootmgr -o 0004,0001`)—and ideally leave the old disk intact as a cold mirror until the next maintenance cycle.

### Production Migration Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Observable Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **Non-`quick` `pf` Rule Inversion** | `pf` evaluates last-match without `quick`; `nft` is strictly first-match | Narrow block or exception rule stops firing after migration | Place `quick` rules first; reverse non-`quick` rules above `policy drop` |
| **Port Forward (`rdr`) Blocked in `forward`** | `dstnat` rewrites `ip daddr` & `dport` before `forward` runs | DNAT increments in `prerouting`, packets drop in `forward` | Match post-DNAT `(ip daddr <int_ip>, th dport <int_port>, ct status dnat)` |
| **NAT Reflection (Hairpin) SYN Dropped** | `forward` rule permits post-DNAT tuple on WAN ingress only | External clients reach the service; LAN clients hitting the public VIP time out | Permit the post-DNAT tuple on transit ingress too: `iifname { $WAN_IF, $TRANSIT_IF }` |
| **NAT66 Breaking IPv6 Prefix Routing** | Bare `oifname $WAN_IF masquerade` inside `table inet` | All internal IPv6 traffic collapses to router's single WAN address | Guard every IPv4 masquerade/SNAT rule with `meta nfproto ipv4` |
| **Empty Blocklist Becomes Wildcard Drop** | Translator omits address matcher when external alias is empty | 100% WAN traffic drops immediately on boot | Emit empty `set <name> { type ipv4_addr; }` and preserve `@<name>` predicate |
| **`br_netfilter` Blackholes `br-wan`** | Docker/K8s loads `br_netfilter` with `bridge-nf-call-iptables=1` | Host `FORWARD DROP` kills WAN frames before guest `vnet0` sees them | Pin `bridge-nf-call-{ip,ip6,arp}tables = 0` in `sysctl` |
| **Host `fe80::` Leaks onto ISP WAN Wire** | `br-wan` brings up default IPv6 link-local and sends host `RS` | ISP DHCPv6-PD conflicts or host stack exposed on raw WAN L2 | Set `disable_ipv6=1`, `IPv6AcceptRA=no`, `LinkLocalAddressing=no` on `br-wan` |
| **Fiber ONT Drops Packets / Locks Lease** | Missing 802.1p PCP CoS tag or changed MAC on `virtio-net` | DHCP stalls or throughput throttles to ~10 Mbps | Clone exact WAN MAC onto guest NIC; configure VLAN `egress-qos-map` |
| **`br-lan` Physical NIC Isolation Bleed** | Importer appends `opt1`/`opt2` NICs into `br-lan` by default | Lab/DMZ/IoT VLANs merge into trusted LAN L2 broadcast domain | Enforce strict 1-to-1 bridge-member verification per physical NIC |
| **Triangle Routing `ct state invalid` Drops** | Edge UKI + Hypervisor + clients share `br-lan` or lack return routes | Half-open TCP stalls; `nf_conntrack` increments `invalid` drops | Isolate Edge behind `/30` `br-transit` & auto-inject `fw_cfg` return routes |
| **IPv6 Dark After `track6` Cutover** | Minimal Edge UKI PID 1 lacks `DHCPv6 IA_PD` + downstream `RA` loop | IPv4 works cleanly; internal IPv6 clients receive no `/64` prefix | Configure `PrefixDelegationHint=::/56` + `SubnetId` or verify PD loop |
| **HAProxy Fails to Bind `:443` / `:80`** | Host management WebGUI already bound `:443` on `0.0.0.0` | Reverse proxy fails startup with `Address already in use` | Move management UI to `:8443`/`:9443` (LAN-only) and verify pre-cutover |
| **Botched Cutover Strands Remote Rack** | Overwrote sole legacy hypervisor boot disk before verifying WAN | No WAN, no VPN, truck roll required to restore router | Install to spare disk; test via `efibootmgr --bootnext` keeping legacy `Boot0001` |

---

## Closing Thought

Migrating a top-of-rack firewall off **FreeBSD `pf` / OPNsense** onto **Linux `nftables` inside a diskless KVM UKI** fails when engineers treat it as a config-syntax conversion. It succeeds when you treat it as a **kernel state-machine and packet-plane boundary redesign**: reversing non-`quick` rule ordering, rewriting `<associated-rule-id>` targets post-DNAT, guarding `table inet` with `meta nfproto ipv4`, turning off `br_netfilter` and host IPv6 on `br-wan`, isolating internal routing behind a deterministic `/30` `br-transit` link with `fw_cfg` return routes, validating every daemon config offline with `nft -c -f` and `go test -race`, and cutting over via a reversible `efibootmgr --bootnext` dual-disk trial.
