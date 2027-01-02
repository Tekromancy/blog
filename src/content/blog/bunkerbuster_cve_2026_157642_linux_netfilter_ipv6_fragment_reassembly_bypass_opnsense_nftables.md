---
title: "BunkerBuster (CVE-2026-157642) Under the Microscope: Inside Linux Netfilter's 13-Year IPv6 Fragment Reassembly Desync, the Priority -400 Hook Trap, and Pre-Patch OPNsense & nftables Defenses"
description: "Dissecting CVE-2026-157642 (BunkerBuster) in net/ipv6/netfilter/nf_conntrack_reasm.c—how Destination Options preceding an IPv6 Fragment Header desynchronize IP6CB(skb)->nhoff from skb->transport_header across Linux 3.13–7.4-rc6, why standard priority raw (-300) rules execute too late behind nf_defrag_ipv6 (-400), how mainline commit e048a66805d8 restores parser parity, and production pre-patch defenses across OPNsense pf scrub, nftables priority -450, and multi-node Linux/Kubernetes fleets."
pubDate: "2027-01-01"
updatedDate: "2027-01-01"
heroImage: "58.jpg"
tags: ["linux", "kernel", "nftables", "security", "networking", "ebpf", "infrastructure", "sysadmin"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

For thirteen years, almost every stateful Linux host firewall on the internet rested on an implicit invariant: **the transport header that `ip6tables` or `nftables` inspects after connection-tracking fragment reassembly is the exact same transport header that the local Linux TCP/UDP stack delivers to user-space sockets.**

On **December 28, 2026**, **Ikotas Labs** publicly shattered that assumption with **BunkerBuster (`CVE-2026-157642`)**—a `CWE-843` type-confusion and parser-differential flaw in `net/ipv6/netfilter/nf_conntrack_reasm.c` that has lived in the mainline Linux kernel since **Linux 3.13 (January 2014, commit `6aafeef03b9d`)** and EOL stable backports `3.10.23+` and `3.12.4+`.

In Ikotas Labs' proof-of-concept demonstration against an **Ubuntu 24.04 LTS** host (and reproduced on **Arch Linux**) over the public IPv6 internet, `ip6tables` permitted ICMPv6 and established flows (`-m conntrack` / `-m state`) while explicitly dropping inbound packets to OpenSSH on **TCP port `2222`**. A normal TCP handshake to port `2222` timed out as expected. Yet by chaining an IPv6 extension header ahead of an IPv6 Fragment Header, the attacker caused Netfilter to evaluate one outer TCP header while the kernel's local delivery path (`ip6_protocol_deliver_rcu()`) skipped past it and delivered a second, hidden TCP header straight to port `2222`—returning the OpenSSH banner and completing an authenticated user login (`UID 1001`) while the `DROP` rule remained active and untouched.

Even worse for infrastructure operators closing out 2026:

1. **Patching November's `CVE-2026-139281` does not protect you**: On November 30, 2026, the kernel CNA published `CVE-2026-139281` (CVSS 9.1), an earlier `u8` offset-truncation firewall bypass in the *exact same file* (`nf_conntrack_reasm.c`). Kernels patched for `CVE-2026-139281`—such as Debian `6.1.195-1` (`bookworm`) and `6.12.122-1` (`trixie`) prior to December 30—remained completely vulnerable to `CVE-2026-157642`.
2. **Upstream LTS `6.1.y`, `5.15.y`, and `5.10.y` lack an upstream backport**: While mainline **Linux 7.4** (commit `e048a66805d8`) and stable branches **`7.3.10`**, **`6.18.69`**, **`6.12.123`**, and **`6.6.166`** shipped fixes on December 19–20, 2026, upstream **`6.1.197`** (released December 30, 2026), **`5.15.y`**, and **`5.10.y`** still carried no upstream patch at year-end—forcing operators on LTS kernels to rely strictly on distribution-specific backports (such as Debian `DLA-5019-1` / `6.1.196-1`).
3. **Standard `raw`-table fragment filters (`priority -300`) fail silently**: Because `nf_defrag_ipv6` hooks `NF_INET_PRE_ROUTING` at **`priority -400`** (`NF_IP6_PRI_CONNTRACK_DEFRAG`), any `ip6tables -t raw ... -m frag` rule or `nftables` `priority raw` (`-300`) chain—including the `chain prerouting_raw` block in our own [December 5, 2026 RFC 4890 Linux IPv6 Edge Firewall dispatch](https://tekromancy.com/blog/linux-ipv6-edge-firewall-rfc4890-nftables-nptv6-dhcpv6-pd-xdp/)—executes *after* reassembly has already stripped the Fragment Header and corrupted the `sk_buff` transport pointer.

This dispatch dissects the exact pointer arithmetic inside `nf_ct_frag6_gather()` and `nf_ct_frag6_reasm()`, proves the desynchronization with a compiler-verified user-space C `sk_buff` model, contrasts BunkerBuster against `CVE-2026-139281` and `ConfusedTCP` (`CVE-2026-157840`), and lays out concrete pre-patch defenses across **OPNsense (`FreeBSD pf`)** perimeters, **`nftables` `priority -450` (`NF_IP6_PRI_RAW_BEFORE_DEFRAG`)**, **XDP**, and multi-node Linux/Proxmox/Kubernetes clusters.

## 1. Exposure Conditions: When Is a Linux Host Actually Vulnerable?

BunkerBuster does not bypass application-layer authentication (such as `sshd` public-key verification or mTLS), nor does it bypass upstream non-Linux perimeter appliances or cloud security groups that drop blocked ports before traffic reaches the host. For `CVE-2026-157642` to be exploitable against a node, **four conditions must hold simultaneously**:

1. **IPv6 network reachability to an unpatched Linux kernel**: The attacker must be able to deliver fragmented IPv6 packets to the target host—either across the public IPv6 internet to a Global Unicast Address (GUA) or laterally across a shared L2 VLAN, flat hypervisor bridge, or overlay mesh to a GUA, Unique Local Address (`fc00::/7`), or link-local (`fe80::/10`) interface.
2. **Connection tracking (`nf_defrag_ipv6`) active on the IPv6 path**: The buggy reassembly routine lives in `nf_defrag_ipv6`, which the kernel activates whenever IPv6 rules invoke Netfilter connection tracking: `-m conntrack` or `-m state` in `ip6tables`, `ct state` / `ct mark` / `ct status` expressions in `nftables` (including `table inet` rulesets deployed directly or via `ufw` and `firewalld`), or IPv6 NAT / masquerading. Even a textbook *"allow established/related, allow ICMPv6, drop everything else"* host policy loads `nf_defrag_ipv6`. Purely stateless IPv6 packet filters that never load `nf_defrag_ipv6` do not invoke `nf_ct_frag6_gather()`.
3. **No upstream middlebox reassembles or drops the fragments first**: If an upstream router, cloud security group, or stateful BSD `pf` firewall (such as OPNsense with default interface scrub active) either blocks the target port outright or reassembles IPv6 fragments into a clean unfragmented packet before forwarding, the downstream Linux host never runs `nf_ct_frag6_reasm()` on WAN traffic.
4. **A reachable listener hidden behind the host firewall**: Services bound to `[::]` (wildcard dual-stack or IPv6) or a public IPv6 interface—such as `sshd` on an alternate port, a Kubernetes kubelet/API port, a Proxmox management daemon, Redis, Postgres, or an internal observability dashboard—become reachable as if the host firewall drop rule did not exist. Containers and Kubernetes pods share the host node's kernel, meaning vulnerability and remediation live on the **host / node image**, not inside container base images.

## 2. Two Parsers, One `sk_buff`: Inside `nf_conntrack_reasm.c`

To understand why `ip6tables` and `nftables` can inspect a completely valid TCP header for port `443` while the Linux TCP stack delivers the very same `sk_buff` to port `2222`, look at how RFC 8200 structures fragmented IPv6 packets and how Linux splits header parsing across two independent state machines.

### Unfragmentable vs. Fragmentable Extension Headers in RFC 8200

An IPv6 packet is a daisy-chain of headers linked by 8-bit `Next Header` fields:

$$\text{IPv6 Base Header (40 B)} \xrightarrow{\text{nexthdr}=60} \text{Destination Options (8+ B)} \xrightarrow{\text{nexthdr}=44} \text{Fragment Header (8 B)} \xrightarrow{\text{nexthdr}=6} \text{Fragmented Payload}$$

Under RFC 8200 §4.5, an IPv6 datagram being fragmented is split into two regions:

- **The Unfragmentable Part**: The 40-byte base IPv6 header plus any extension headers that must be present in every fragment—typically Hop-by-Hop Options (`0`), a pre-fragment **Destination Options** header (`60`), or a Routing header (`43`).
- **The Fragment Header (`Next Header = 44`, 8 bytes) + Fragmentable Part**: Carries the upper-layer `nexthdr` (`6` for TCP), fragment offset, `M` (More Fragments) flag, 32-bit identification, and the payload slice (including any post-fragment headers and the Layer-4 transport header).

### The Dual-Parser Invariant in Linux IPv6 Ingress

When an IPv6 frame enters `ipv6_rcv()` (`net/ipv6/ip6_input.c`), the kernel initializes two pieces of cursor metadata on `struct sk_buff`:

1. `skb->transport_header` is set immediately past the 40-byte base `struct ipv6hdr` (network offset `+40`).
2. `IP6CB(skb)->nhoff` is set to `offsetof(struct ipv6hdr, nexthdr)` (`6`), recording the byte offset (relative to `skb_network_header(skb)`) of the `Next Header` field that names whatever header currently sits at `skb->transport_header`.

If a Hop-by-Hop Options header (`Next Header = 0`) is present immediately after the base IPv6 header, `ipv6_rcv()` processes it *before* firing `NF_INET_PRE_ROUTING`, advancing `skb->transport_header` past the Hop-by-Hop header and updating `IP6CB(skb)->nhoff` to point at the Hop-by-Hop header's `nexthdr` byte. **Destination Options (`Next Header = 60`), by contrast, are only processed at the final destination**, so `ipv6_rcv()` leaves `IP6CB(skb)->nhoff = 6` (pointing to byte `6` of the IPv6 header, whose value is `60`) and `skb->transport_header` at network offset `+40` (pointing to the start of the Destination Options header) as the packet enters `NF_INET_PRE_ROUTING`.

From that moment forward, two distinct parsers examine the packet:

- **Parser A — Netfilter (`conntrack`, `ip6tables`, `nftables`)**: Walks the header chain *from scratch* starting at `ipv6_hdr(skb)` (`skb_network_header(skb)`), stepping over each extension header (`ipv6_skip_exthdr()`) until it locates the upper-layer TCP/UDP header. Netfilter does **not** trust `IP6CB(skb)->nhoff` to locate Layer 4 after reassembly.
- **Parser B — Local Delivery (`ip6_input_finish()` -> `ip6_protocol_deliver_rcu()`)**: Does **not** re-walk from `ipv6_hdr(skb)`. Instead, it reads the protocol number stored at `skb_network_header(skb)[IP6CB(skb)->nhoff]` and dispatches directly to `inet6_protos[nexthdr]->handler(skb)`, which parses the bytes sitting at **`skb_transport_header(skb)`**. When `nexthdr == 60` (`IPPROTO_DSTOPTS`), `ipv6_destopt_rcv()` reads its header length from `skb_transport_header(skb)[1]` (`(hdrlen + 1) * 8`), advances `skb->transport_header` by that length, updates `nhoff` to byte `[0]` of what it just parsed, and loops back into `ip6_protocol_deliver_rcu()`.

**Parser A and Parser B agree on the Layer-4 destination port if and only if `skb_transport_header(skb)` still points at the exact header named by `IP6CB(skb)->nhoff`.**

### Where Commit `6aafeef03b9d` (Linux 3.13) Broke the Invariant

In January 2014, commit `6aafeef03b9d` (*"netfilter: push reasm skb through instead of original frag skbs"*) reworked `net/ipv6/netfilter/nf_conntrack_reasm.c` so `nf_defrag_ipv6` (`priority -400`) pushes a single reassembled `sk_buff` down the Netfilter hook pipeline.

During fragment collection, pre-fix `nf_ct_frag6_gather()` repurposed `skb->transport_header` as a temporary scratch pointer to address the 8-byte `struct frag_hdr`:

```c
// Pre-fix net/ipv6/netfilter/nf_conntrack_reasm.c (vulnerable: Linux 3.13 .. 7.4-rc6)
skb_set_transport_header(skb, fhoff);
hdr = ipv6_hdr(skb);
fhdr = (struct frag_hdr *)skb_transport_header(skb);
```

When the final fragment arrived, `nf_ct_frag6_queue()` had already pulled `skb->data` to the byte immediately after the 8-byte Fragment Header (the start of the fragmentable payload). Then `nf_ct_frag6_reasm()` stitched the packet back together:

1. It overwrote the preceding header's `nexthdr` byte (`fq->nhoffset`, which is byte `0` of the Destination Options header!) with `skb_transport_header(skb)[0]` (`6`, `IPPROTO_TCP`), splicing out the Fragment Header from the linked list.
2. It called `memmove(skb->head + sizeof(struct frag_hdr), skb->head, (skb->data - skb->head) - sizeof(struct frag_hdr))` to slide the entire unfragmentable part (`IPv6 base header + Destination Options`) forward by 8 bytes, overwriting the dead 8-byte Fragment Header.
3. It incremented `skb->mac_header` and `skb->network_header` by `sizeof(struct frag_hdr)` (`+8`).
4. **The fatal line**: It called **`skb_reset_transport_header(skb)`**, setting `skb->transport_header = skb->data - skb->head`—which points at the **start of the reassembled payload** (network offset `+48`), **8 bytes past the Destination Options header** (network offset `+40`)!

Look at the post-reassembly cursor state when an 8-byte Destination Options header preceded the Fragment Header:

| Kernel Cursor / Field | Expected Post-Reassembly Target | Actual Pre-Fix Value (`6aafeef03b9d`) | Consequence |
| :--- | :--- | :--- | :--- |
| `skb->network_header` | Shifted `ipv6hdr` (`+0`) | Shifted `ipv6hdr` (`+0`) | Base IPv6 header intact; `ip6->nexthdr` is still `60` (`DestOpts`) |
| `DestOpts` at net `+40..+47` | `DestOpts.nexthdr = 6` (`TCP`) | `DestOpts.nexthdr = 6` (`TCP`) | Netfilter walks `+0 -> +40 -> +48` and sees the **first (decoy) TCP header** at `+48` |
| `IP6CB(skb)->nhoff` | Offset `6` (`ip6->nexthdr == 60`) | Offset `6` (`ip6->nexthdr == 60`) | Local delivery dispatches `ipv6_destopt_rcv()` first |
| `skb->transport_header` | Net offset **`+40`** (`DestOpts`) | Net offset **`+48`** (Decoy TCP!) | `ipv6_destopt_rcv()` parses the **decoy TCP header at `+48` as a Destination Options header**, skips `(byte[1] + 1) * 8` bytes, reads `byte[0]` as `nexthdr = 6`, and delivers a **second hidden TCP header** to the blocked socket! |

When no Destination Options header (or only an already-consumed Hop-by-Hop header) preceded the Fragment Header, `IP6CB(skb)->nhoff` pointed at the byte `fq->nhoffset` just overwrote with `6` (`TCP`), so `nhoff` (`TCP`) and `skb_reset_transport_header(skb)` (payload start = `TCP`) accidentally lined up. The bug only ignites when an unprocessed extension header sits between `ipv6hdr` and `frag_hdr`.

## 3. Dissecting Mainline Commit `e048a66805d8` & Deterministic C Offset Proof

Netfilter maintainer **Pablo Neira Ayuso**'s fix—commit **`e048a66805d8`** (*"netfilter: nf_conntrack_reasm: do not set transport header to fragment header"*, heavily based on discoverer **Ryosuke Iwahashi**'s patch)—modifies only `net/ipv6/netfilter/nf_conntrack_reasm.c` and eliminates the scratch-pointer abuse completely.

### Line-by-Line Analysis of `e048a66805d8`

First, `nf_ct_frag6_gather()` stops touching `skb->transport_header` altogether, computing `fhdr` directly from `skb->data + fhoff` and dropping `savethdr`:

```diff
 int nf_ct_frag6_gather(struct net *net, struct sk_buff *skb, u32 user)
 {
-	u16 savethdr = skb->transport_header;
 	u8 nexthdr = NEXTHDR_FRAGMENT;
 	int fhoff, nhoff, ret;
 	struct frag_hdr *fhdr;
@@ -481,9 +486,8 @@ int nf_ct_frag6_gather(struct net *net, struct sk_buff *skb, u32 user)
 	if (!pskb_may_pull(skb, fhoff + sizeof(*fhdr)))
 		return -ENOMEM;

-	skb_set_transport_header(skb, fhoff);
 	hdr = ipv6_hdr(skb);
-	fhdr = (struct frag_hdr *)skb_transport_header(skb);
+	fhdr = (struct frag_hdr *)(skb->data + fhoff);

 	rcu_read_lock();
 	fq = fq_find(net, fhdr->identification, user, hdr,
@@ -497,10 +501,8 @@ int nf_ct_frag6_gather(struct net *net, struct sk_buff *skb, u32 user)

 	spin_lock_bh(&fq->q.lock);
 	ret = nf_ct_frag6_queue(fq, skb, fhdr, nhoff, &refs);
-	if (ret == -EPROTO) {
-		skb->transport_header = savethdr;
+	if (ret == -EPROTO)
 		ret = 0;
-	}
```

Second, `nf_ct_frag6_reasm()` locates the soon-to-be-erased Fragment Header via `(struct frag_hdr *)skb->data - 1` (since `nf_ct_frag6_queue()` pulled `skb->data` right past `struct frag_hdr`), shifts `skb->transport_header` forward by `sizeof(struct frag_hdr)` (`+8`) if and only if it pointed inside the `memmove()`d unfragmentable region (`skb_transport_header(skb) < skb->data`), and preserves the true unfragmentable length (`unfrag_len = -skb_network_offset(skb)`) so `CHECKSUM_COMPLETE` hardware checksum folding stays exact even though `skb_network_header_len()` (`transport_header - network_header`) now spans only up to the first extension header:

```diff
 static int nf_ct_frag6_reasm(struct frag_queue *fq, struct sk_buff *skb,
                              struct sk_buff *prev_tail, struct net_device *dev)
 {
+	int payload_len, unfrag_len;
+	struct frag_hdr *fhdr;
 	void *reasm_data;
-	int payload_len;
 	u8 ecn;
@@ -348,14 +349,20 @@ static int nf_ct_frag6_reasm(struct frag_queue *fq, struct sk_buff *skb,
 	/* We have to remove fragment header from datagram and to relocate
 	 * header in order to calculate ICV correctly.
 	 */
-	skb_network_header(skb)[fq->nhoffset] = skb_transport_header(skb)[0];
+	fhdr = (struct frag_hdr *)skb->data - 1;
+	skb_network_header(skb)[fq->nhoffset] = fhdr->nexthdr;
 	memmove(skb->head + sizeof(struct frag_hdr), skb->head,
 		(skb->data - skb->head) - sizeof(struct frag_hdr));
 	if (skb_mac_header_was_set(skb))
 		skb->mac_header += sizeof(struct frag_hdr);
 	skb->network_header += sizeof(struct frag_hdr);
-	skb_reset_transport_header(skb);
+	/* Adjust transport_header if it points to the memmove'd area. */
+	if (skb_transport_header_was_set(skb) &&
+	    skb_transport_header(skb) < skb->data)
+		skb->transport_header += sizeof(struct frag_hdr);
+
+	unfrag_len = -skb_network_offset(skb);
 	inet_frag_reasm_finish(&fq->q, skb, reasm_data, false);
...
 	if (skb->ip_summed == CHECKSUM_COMPLETE)
 		skb->csum = csum_partial(skb_network_header(skb),
-					 skb_network_header_len(skb),
+					 unfrag_len,
 					 skb->csum);
```

### Compiler-Verified User-Space C `sk_buff` Offset Simulation (`bunkerbuster_reasm_model.c`)

While Ikotas Labs responsibly withheld weaponized packet-crafting code and PCAPs, we can prove the exact pointer-desynchronization mechanics in user space on an in-memory byte buffer without transmitting a single packet on the wire. Notice how the first two bytes of a TCP header (`struct tcphdr.source`, the 16-bit client source port in network byte order) map onto `[0] = nexthdr` and `[1] = hdrlen` if misinterpreted by `ipv6_destopt_rcv()`: a source port of `0x0602` (`1538`) encodes `nexthdr = 6` (`IPPROTO_TCP`) in byte `0` and `hdrlen = 2` (`(2 + 1) * 8 = 24` bytes) in byte `1` (on a real kernel, bytes `2..23` of that outer header must also satisfy `ip6_parse_tlv()` padding/skippable-option rules so the packet isn't rejected with ICMPv6 Parameter Problem).

The standalone C11 model below compiles cleanly with `gcc -std=c11 -O2 -Wall -Wextra -Werror` and executes both code paths side by side:

```c
// SPDX-License-Identifier: GPL-2.0-only
// bunkerbuster_reasm_model.c
// Deterministic user-space sk_buff offset model for CVE-2026-157642 (BunkerBuster).
// Compile & run:
//   gcc -std=c11 -O2 -Wall -Wextra -Werror bunkerbuster_reasm_model.c -o bunkerbuster_reasm_model
//   ./bunkerbuster_reasm_model

#include <arpa/inet.h>
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define NEXTHDR_TCP      6
#define NEXTHDR_FRAGMENT 44
#define NEXTHDR_DEST     60

struct ipv6_base_hdr {
    uint32_t vtc_flow;
    uint16_t payload_len;
    uint8_t  nexthdr;
    uint8_t  hop_limit;
    uint8_t  saddr[16];
    uint8_t  daddr[16];
} __attribute__((packed));

struct ipv6_opt_hdr {
    uint8_t nexthdr;
    uint8_t hdrlen;
    uint8_t options[6];
} __attribute__((packed));

struct frag_hdr {
    uint8_t  nexthdr;
    uint8_t  reserved;
    uint16_t frag_off;
    uint32_t identification;
} __attribute__((packed));

struct tcp_min_hdr {
    uint16_t source;
    uint16_t dest;
    uint32_t seq;
    uint32_t ack_seq;
    uint16_t flags;
    uint16_t window;
    uint16_t check;
    uint16_t urg_ptr;
    uint8_t  pad_opts[4]; // 24-byte TCP header
} __attribute__((packed));

struct mock_skb {
    uint8_t  buf[256];
    uint16_t head;
    uint16_t data;
    uint16_t network_header;
    uint16_t transport_header;
    bool     transport_header_set;
    uint16_t ip6cb_nhoff;
};

static void build_reassembled_input(struct mock_skb *skb) {
    memset(skb, 0, sizeof(*skb));
    struct ipv6_base_hdr *ip6 = (struct ipv6_base_hdr *)(skb->buf + 0);
    ip6->vtc_flow = htonl(0x60000000);
    ip6->nexthdr = NEXTHDR_DEST;
    ip6->hop_limit = 64;

    // ipv6_rcv() initializes transport_header=40 and IP6CB(skb)->nhoff=6
    skb->transport_header = sizeof(struct ipv6_base_hdr);
    skb->transport_header_set = true;
    skb->ip6cb_nhoff = 6;

    struct ipv6_opt_hdr *dst = (struct ipv6_opt_hdr *)(skb->buf + 40);
    dst->nexthdr = NEXTHDR_FRAGMENT;
    dst->hdrlen = 0; // 8 bytes

    struct frag_hdr *fh = (struct frag_hdr *)(skb->buf + 48);
    fh->nexthdr = NEXTHDR_TCP;

    // nf_ct_frag6_queue() pulls skb->data past the Fragment header (offset 56)
    skb->data = 56;

    // Decoy outer TCP header at [56..79]: allowed dport 443, sport 0x0602 (1538)
    struct tcp_min_hdr *outer_tcp = (struct tcp_min_hdr *)(skb->buf + 56);
    outer_tcp->source = htons((NEXTHDR_TCP << 8) | 2);
    outer_tcp->dest = htons(443);

    // Protected inner TCP header at [80..103]: blocked dport 2222
    struct tcp_min_hdr *inner_tcp = (struct tcp_min_hdr *)(skb->buf + 80);
    inner_tcp->source = htons(51422);
    inner_tcp->dest = htons(2222);
}

static uint16_t netfilter_inspect_tcp_dport(const struct mock_skb *skb) {
    uint16_t cur = skb->network_header;
    const struct ipv6_base_hdr *ip6 = (const struct ipv6_base_hdr *)(skb->buf + cur);
    uint8_t nexthdr = ip6->nexthdr;
    cur += sizeof(struct ipv6_base_hdr);
    while (nexthdr == NEXTHDR_DEST) {
        const struct ipv6_opt_hdr *opt = (const struct ipv6_opt_hdr *)(skb->buf + cur);
        nexthdr = opt->nexthdr;
        cur += (uint16_t)((opt->hdrlen + 1U) * 8U);
    }
    assert(nexthdr == NEXTHDR_TCP);
    return ntohs(((const struct tcp_min_hdr *)(skb->buf + cur))->dest);
}

static uint16_t local_deliver_tcp_dport(struct mock_skb *skb) {
    uint8_t nexthdr = skb->buf[skb->network_header + skb->ip6cb_nhoff];
    while (nexthdr == NEXTHDR_DEST) {
        const uint8_t *th = skb->buf + skb->transport_header;
        uint16_t optlen = (uint16_t)((th[1] + 1U) * 8U);
        nexthdr = th[0];
        skb->transport_header += optlen;
    }
    assert(nexthdr == NEXTHDR_TCP);
    return ntohs(((const struct tcp_min_hdr *)(skb->buf + skb->transport_header))->dest);
}

static void run_simulation(bool apply_e048a66805d8_fix) {
    struct mock_skb skb;
    build_reassembled_input(&skb);
    const uint16_t fhoff = 48, nhoffset = 40;

    if (!apply_e048a66805d8_fix) {
        skb.transport_header = fhoff;
        skb.buf[skb.network_header + nhoffset] = skb.buf[skb.transport_header];
        memmove(skb.buf + sizeof(struct frag_hdr), skb.buf,
                skb.data - sizeof(struct frag_hdr));
        skb.network_header += sizeof(struct frag_hdr);
        skb.transport_header = skb.data; // skb_reset_transport_header() bug
    } else {
        const struct frag_hdr *fhdr = (const struct frag_hdr *)(skb.buf + skb.data) - 1;
        skb.buf[skb.network_header + nhoffset] = fhdr->nexthdr;
        memmove(skb.buf + sizeof(struct frag_hdr), skb.buf,
                skb.data - sizeof(struct frag_hdr));
        skb.network_header += sizeof(struct frag_hdr);
        if (skb.transport_header_set && skb.transport_header < skb.data) {
            skb.transport_header += sizeof(struct frag_hdr);
        }
    }

    int unfrag_len = (int)skb.data - (int)skb.network_header;
    uint16_t nf_port = netfilter_inspect_tcp_dport(&skb);
    uint16_t th_net_off = skb.transport_header - skb.network_header;
    uint16_t tcp_stack_port = local_deliver_tcp_dport(&skb);

    printf("[%s]\n", apply_e048a66805d8_fix ? "PATCHED (e048a66805d8)" : "VULNERABLE (pre-e048a66805d8)");
    printf("  network_header=%u  data=%u  unfrag_len=%d\n", skb.network_header, skb.data, unfrag_len);
    printf("  IP6CB(skb)->nhoff byte=%u (Next Header=%u)  transport_header net_offset=+%u\n",
           skb.ip6cb_nhoff, skb.buf[skb.network_header + skb.ip6cb_nhoff], th_net_off);
    printf("  Netfilter judged TCP dport : %u\n", nf_port);
    printf("  TCP stack delivered dport  : %u  --> %s\n\n",
           tcp_stack_port, (nf_port == tcp_stack_port) ? "PARITY (SAFE)" : "DESYNC BYPASS (CWE-843)");
}

int main(void) {
    run_simulation(false);
    run_simulation(true);
    return 0;
}
```

Running the compiled binary produces deterministic verification of both paths:

```text
[VULNERABLE (pre-e048a66805d8)]
  network_header=8  data=56  unfrag_len=48
  IP6CB(skb)->nhoff byte=6 (Next Header=60)  transport_header net_offset=+48
  Netfilter judged TCP dport : 443
  TCP stack delivered dport  : 2222  --> DESYNC BYPASS (CWE-843)

[PATCHED (e048a66805d8)]
  network_header=8  data=56  unfrag_len=48
  IP6CB(skb)->nhoff byte=6 (Next Header=60)  transport_header net_offset=+40
  Netfilter judged TCP dport : 443
  TCP stack delivered dport  : 443  --> PARITY (SAFE)
```

## 4. Disambiguating the Late-2026 Linux IPv6 Kernel Triad

Between November 30 and December 29, 2026, three severe Linux IPv6 networking CVEs landed within thirty days of one another. Because two of them live in `nf_conntrack_reasm.c` and two carry `CWE-843` type-confusion classifications, advisories and fleet trackers routinely conflate them:

| CVE & Codename | Subsystem & Root Cause | Trigger & Impact | Upstream Fixed Kernels | Pre-Patch Host Guard |
| :--- | :--- | :--- | :--- | :--- |
| **`CVE-2026-139281`** (Nov 30, 2026 · CVSS 9.1) | `nf_conntrack_reasm.c`: `find_prev_fhdr()` stored `nhoff` in an 8-bit `u8`, wrapping past 255-byte extension chains | Remote IPv6 conntrack firewall bypass via >255-byte header chain | `7.4`, `7.3.6`, `6.18.65`, `6.12.119`, `6.6.163`, `6.1.193`, `5.15.226`, `5.10.275` | `nftables` `priority -450` fragment/exthdr drop or XDP bounded depth (`MAX_EXTHDR_DEPTH`) |
| **`CVE-2026-157642` (`BunkerBuster`)** (Dec 22 / Dec 28, 2026 · CVSS 6.9–7.6) | `nf_conntrack_reasm.c`: `skb_reset_transport_header()` skips pre-fragment `DestOpts`, desyncing `nhoff` (`CWE-843`) | Remote IPv6 conntrack firewall bypass with a single 8-byte `DestOpts` + `FragHdr` | `7.4` (`e048a66805d8`), `7.3.10`, `6.18.69`, `6.12.123`, `6.6.166` (**no upstream `6.1`/`5.15`/`5.10` fix as of Dec 30**) | `nftables` `priority -450` (`exthdr frag` + `dst`/`hbh`/`rt` drop), XDP guard, or OPNsense WAN `pf` scrub |
| **`CVE-2026-157840` (`ConfusedTCP`)** (Dec 29, 2026 · CVSS 8.1–9.8) | `net/ipv4/tcp_ipv4.c` / ICMPv4 error handler matches `127.0.0.6` placeholder in `[::]` IPv6 sockets and caches an IPv4 route (`CWE-843`) | Remote kernel memory corruption / `ip6_xmit` panic (since Linux `3.6`) on dual-stack hosts with an open TCP port | `7.4` (`10d1066aa67c`), `7.3.11`, `6.18.71` (`6.12`, `6.6`, `6.1` pending at disclosure) | Drop inbound ICMPv4 `destination-unreachable` quoting inner source `127.0.0.6` across every network namespace |

Notice the trap for Debian, Proxmox, and enterprise LTS fleets: **upstream `6.1.193`, `5.15.226`, and `5.10.275` received the `CVE-2026-139281` backport in November, whereas `CVE-2026-157642` was not backported to upstream `6.1.y` even in `6.1.197` (December 30, 2026).** Furthermore, an XDP bounded extension-header walker that permits up to `MAX_EXTHDR_DEPTH = 4` headers automatically blocks `CVE-2026-139281` (which requires >255 bytes of chained headers) while **allowing `CVE-2026-157642` right through** unless it explicitly rejects `IPPROTO_DSTOPTS` / `IPPROTO_ROUTING` preceding `IPPROTO_FRAGMENT`!

### Upstream & Distribution Patch Matrix (Status Entering January 1, 2027)

| Ecosystem / Branch | Vulnerable Range | Fixed Version / Commit | Verification Note |
| :--- | :--- | :--- | :--- |
| **Linux Mainline** | `3.13` (`6aafeef03b9d`) through `7.4-rc6` | **`7.4`** (`e048a66805d8`, Dec 20, 2026) | Merged in `7.4-rc7` |
| **Linux Stable (`7.3`, `6.18`, `6.12`, `6.6`)** | `< 7.3.10`, `< 6.18.69`, `< 6.12.123`, `< 6.6.166` | **`7.3.10`** (`860c980366b5`), **`6.18.69`** (`5b1d2f824379`), **`6.12.123`** (`d2335c72c2e8`), **`6.6.166`** (`3a1ec21f0975`) | Shipped Dec 19, 2026 |
| **Linux LTS (`6.1.y`, `5.15.y`, `5.10.y`)** | All upstream releases through **`6.1.197`** (Dec 30, 2026) | **No upstream fix yet** | Must verify vendor backport in package changelog |
| **Debian 12 (`bookworm`) & 13 (`trixie`)** | `6.1.195-1` and earlier (`bookworm`); `6.12.122-1` and earlier (`trixie`) | **`6.1.196-1`** (`DLA-5019-1`), **`6.12.123-1`** (`DSA-6739-1`), `sid`/`forky` **`7.3.11-1`** | `bookworm` `6.1.196-1` is a custom Debian backport |
| **Ubuntu (`24.04` noble & `16.04–22.04`)** | Stock `24.04` (`6.8.0-147-generic` demoed) and older LTS | Pending publication (`6.8.0-166.166` queued for `noble` as of Dec 30) | Check `apt changelog` for `CVE-2026-157642` |
| **RHEL `6–10` / OpenShift `4–5` / Amazon Linux** | `kernel`, `kernel-rt`, `RHCOS`, AL2 & AL2023 (`kernel6.12`/`6.18`) | Pending release as of Dec 30, 2026 | Check `rpm -q --changelog` against Red Hat / ALAS advisories |

## 5. The `priority -400` Hook Trap & Auditing Our Dec 5 RFC 4890 Ruleset

Whenever an IPv6 fragmentation CVE drops, well-meaning runbooks circulate `ip6tables -t raw -A PREROUTING -m frag ... -j DROP` or `nftables` `priority raw` snippets. **Against `CVE-2026-157642`, `priority raw` does nothing.**

Inspecting `<linux/netfilter_ipv6.h>` reveals the exact hook execution order on `NF_INET_PRE_ROUTING`:

```c
enum nf_ip6_hook_priorities {
	NF_IP6_PRI_FIRST = INT_MIN,
	NF_IP6_PRI_RAW_BEFORE_DEFRAG = -450,
	NF_IP6_PRI_CONNTRACK_DEFRAG = -400,  /* <-- nf_defrag_ipv6 runs HERE! */
	NF_IP6_PRI_RAW = -300,               /* <-- ip6tables -t raw & nft `priority raw` */
	NF_IP6_PRI_SELINUX_FIRST = -225,
	NF_IP6_PRI_CONNTRACK = -200,         /* <-- nf_conntrack tuple lookup */
	NF_IP6_PRI_MANGLE = -150,
	NF_IP6_PRI_NAT_DST = -100,
	NF_IP6_PRI_FILTER = 0,               /* <-- nft `priority filter` */
};
```

In our [December 5, 2026 Linux IPv6 Edge Firewall architecture](https://tekromancy.com/blog/linux-ipv6-edge-firewall-rfc4890-nftables-nptv6-dhcpv6-pd-xdp/), we placed two defense rings in front of `chain input`:

1. **Driver-level XDP (`xdp_ipv6_exthdr_guard.c`)**: Executes in the NIC driver RX path *before* `sk_buff` allocation and before `ipv6_rcv()`. It already dropped `RH0`, duplicate Hop-by-Hop headers, atomic fragments, and tiny `< 1280`-byte non-terminal first fragments, **but permitted an 8-byte `IPPROTO_DSTOPTS` followed by a `>= 1280`-byte `IPPROTO_FRAGMENT`**.
2. **`chain prerouting_raw` at `priority raw` (`-300`)**: Dropped `RH0` and atomic fragments (`exthdr frag exists frag frag-off 0 frag more-fragments 0`). Because `chain input` used `ct state established,related`, `nf_defrag_ipv6` intercepted every multi-part fragment at **`-400`**, reassembled the payload, stripped the 8-byte Fragment Header, and corrupted `skb->transport_header` **100 priority points before `chain prerouting_raw` (`-300`) ever saw the packet**.

### Host Mitigation 1: Pre-Defrag `nftables` Guard at `priority -450`

To stop BunkerBuster inside Netfilter without disabling IPv6, you must hook `prerouting` at **`priority -450`** (`NF_IP6_PRI_RAW_BEFORE_DEFRAG`, ahead of `nf_defrag_ipv6` at `-400`) and drop inbound IPv6 fragments that also carry Destination Options (`dst`), Hop-by-Hop (`hbh`), or Routing (`rt`) extension headers:

```nft
#!/usr/sbin/nft -f
# /etc/nftables.d/bunkerbuster-pre-defrag-guard.nft
# Hooks NF_INET_PRE_ROUTING at priority -450 (NF_IP6_PRI_RAW_BEFORE_DEFRAG),
# executing 50 priority points BEFORE nf_defrag_ipv6 (-400) can reassemble fragments.

table inet frag_guard {
	chain pre_defrag {
		type filter hook prerouting priority -450; policy accept;

		# Core CVE-2026-157642 vector: Fragment Header paired with Destination Options
		meta nfproto ipv6 exthdr frag exists exthdr dst exists counter drop

		# Belt-and-suspenders hardening: Fragment Header paired with Routing or Hop-by-Hop headers
		meta nfproto ipv6 exthdr frag exists exthdr rt exists counter drop
		meta nfproto ipv6 exthdr frag exists exthdr hbh exists counter drop
	}
}
```

Apply and verify live packet counters immediately:

```bash
sudo nft -f /etc/nftables.d/bunkerbuster-pre-defrag-guard.nft
sudo nft list table inet frag_guard
```

**Operational trade-offs to test before fleet rollout:**

- **Order-agnostic matching**: `exthdr frag exists exthdr dst exists` checks whether both headers exist in the unfragmented chain of each fragment, not strictly whether `dst` precedes `frag` (though in RFC 8200 fragmented packets, a post-fragment `dst` only appears in the first fragment, whereas an unfragmentable pre-fragment `dst` appears in all fragments). Because ordinary public internet traffic almost never combines IPv6 fragmentation with Destination Options or Routing headers, false positives on web, Kubernetes, and SSH workloads are near zero—but test first if the host terminates **IPv6 IPsec, Mobile IPv6, or custom encapsulated overlay tunnels** that emit fragmented packets with Destination Options.
- **Persistence alongside `kube-proxy`, `firewalld`, or `iptables-nft`**: Because `table inet frag_guard` lives in its own dedicated `nftables` table namespace, `kube-proxy` and `iptables-nft` will not overwrite it during service reconciliation, **provided you do not run a monolithic `flush ruleset`** elsewhere. Persist it via an `include "/etc/nftables.d/*.nft"` directive in `/etc/nftables.conf` (with `systemctl enable --now nftables`) or a `firewalld` direct/nftables drop-in, and verify after reboot with `sudo nft list table inet frag_guard`.

### Host Mitigation 2: Surgical XDP Patch for `xdp_ipv6_exthdr_guard.c`

If you already run our [XDP bounded extension-header guard](https://tekromancy.com/blog/linux-ipv6-edge-firewall-rfc4890-nftables-nptv6-dhcpv6-pd-xdp/) at driver RX, adding one boolean latch (`seen_unfrag_opt`) inside the `#pragma unroll` loop drops any packet where `IPPROTO_DSTOPTS`, `IPPROTO_ROUTING`, or `IPPROTO_AH` precedes `IPPROTO_FRAGMENT`—incinerating the BunkerBuster packet shape in DMA ring memory before the kernel ever allocates an `sk_buff`:

```c
// Inside the bounded #pragma unroll extension-header walk of xdp_ipv6_exthdr_guard.c:
__u8 seen_pre_frag_exthdr = 0;

#pragma unroll
for (int depth = 0; depth < MAX_EXTHDR_DEPTH; depth++) {
    if (nexthdr == IPPROTO_DSTOPTS || nexthdr == IPPROTO_ROUTING || nexthdr == IPPROTO_AH) {
        seen_pre_frag_exthdr = 1;
        /* ... existing bounds check and offset advance ... */
    } else if (nexthdr == IPPROTO_FRAGMENT) {
        // CVE-2026-157642 guard: never allow Fragment Header after DestOpts/Routing/AH
        if (seen_pre_frag_exthdr)
            return XDP_DROP;
        /* ... existing atomic-fragment and MIN_FIRST_FRAG_BYTES checks ... */
    }
}
```

### Why `disable_ipv6=1` Should Be Your Last Resort

Red Hat's initial bulletin lists `sysctl -w net.ipv6.conf.all.disable_ipv6=1` and `net.ipv6.conf.default.disable_ipv6=1` only for hosts that do not require IPv6—and explicitly cautions that disabling the IPv6 stack tears down **`::1` IPv6 loopback** and breaks container CNIs, dual-stack Kubernetes services, Postfix/Dovecot listeners, and local health checks expecting `[::1]` sockets. Prefer **OPNsense WAN scrubbing + `nftables` `priority -450` + private socket bindings** over yanking the kernel IPv6 stack out from under running workloads.

## 6. Perimeter Shielding on OPNsense (`FreeBSD pf`) & the East-West Blind Spot

Many self-hosted data centers, Proxmox clusters, and homelab racks sit behind an **OPNsense** edge appliance (as detailed in our [OPNsense `pf` to Linux `nftables` KVM edge migration guide](https://tekromancy.com/blog/freebsd-pf-opnsense-to-linux-nftables-kvm-uki-edge-router-migration/)). Understanding exactly what OPNsense blocks—and what it leaves exposed—lets you triage urgency accurately:

1. **OPNsense itself is immune to `CVE-2026-157642`**: OPNsense runs **FreeBSD's `pf`** packet filter, not Linux Netfilter (`nf_conntrack_reasm.c`). (FreeBSD `pf` had its own historical multiple-fragment-header reassembly bypass, `CVE-2023-4809` / `FreeBSD-SA-23:10.pf`, which was patched in September 2023.)
2. **Default WAN `pf` Normalization (`scrub fragment reassemble`) neutralizes WAN-to-DMZ fragments**: In OPNsense (`Firewall -> Settings -> Normalization`), as long as **Disable interface scrub** remains **unchecked** (the factory default), OPNsense scrubs every interface with **`fragment reassemble`**. When fragmented IPv6 packets arrive from the WAN toward a downstream Linux DMZ host whose public IPv6 port is partially exposed (for instance, allowing TCP `443` to a Linux node's GUA while relying on the Linux node's own `nftables` to block TCP `22` or `9090` on that same GUA), OPNsense reassembles the fragments into a single unfragmented IPv6 packet at the perimeter *before* evaluating `pf` WAN port rules and forwarding. Consequently:
   - OPNsense's `pf` WAN rule blocks any attempt to target an unpermitted port directly; and
   - Even for permitted WAN ports, the forwarded packet reaches the downstream Linux host **already reassembled without a Fragment Header**, so `nf_defrag_ipv6` on the Linux node is never triggered!
3. **Keep `Allow options` (`allow-opts`) unchecked on WAN pass rules**: Under `Firewall -> Rules` (Advanced features), OPNsense's official rule engine blocks IPv4 packets carrying IP options and IPv6 packets carrying routing extension headers by default unless **Allow options** is explicitly checked. Audit `/tmp/rules.debug` on OPNsense (`grep -n 'allow-opts' /tmp/rules.debug`) to confirm no WAN IPv6 rule inadvertently enabled `allow-opts`.
4. **The East-West & Tunnel Blind Spot**: OPNsense WAN scrubbing **cannot** protect a Linux node from fragmented IPv6 packets originating **inside the same L2 VLAN/bridge** (e.g., a compromised workload VM, an untrusted IoT/lab VLAN without inter-host `pf` routing, or an encrypted WireGuard/Tailscale overlay peer whose decrypted inner IPv6 packets enter `wg0` directly on the Linux host!). Every Linux node terminating an overlay tunnel or sharing an L2 domain still requires `table inet frag_guard` (`priority -450`) and tight daemon `ListenAddress` bindings until patched.

| Defense Layer | Where It Executes | Neutralizes WAN BunkerBuster? | Neutralizes Same-VLAN / `wg0` Lateral Fragments? | Preserves Public & Container IPv6? |
| :--- | :--- | :--- | :--- | :--- |
| **OPNsense WAN `pf` Rules + Default Scrub** | FreeBSD perimeter (`fragment reassemble`) | **Yes** (reassembles & filters before host) | **No** (bypasses gateway on local L2 / overlay) | **Yes** (zero host changes) |
| **Linux `nftables` `priority -450` Guard** | Host `NF_INET_PRE_ROUTING` ahead of `-400` | **Yes** (drops `frag` + `dst`/`rt`/`hbh`) | **Yes** (covers every host NIC & `wg0`) | **Yes** (verify IPv6 IPsec/MIPv6 tunnels) |
| **XDP Extension-Header Guard** | Host NIC driver RX ring (`XDP_DROP`) | **Yes** (drops `dst`/`rt`/`ah` before `frag`) | **Yes** (on attached physical/veth NICs) | **Yes** (line-rate, zero `sk_buff` cost) |
| **Scoped Daemon Bindings (`ListenAddress`)** | User-space socket (`bind()` to v4 / mgmt IP) | **Yes** (no public GUA / `[::]` listener) | **Partial** (reachable only on bound mgmt subnet) | **Yes** (public apps keep IPv6) |
| **`net.ipv6.conf.*.disable_ipv6=1`** | Host kernel IPv6 stack teardown | **Yes** | **Yes** | **No** (breaks `::1` & dual-stack CNIs) |

## 7. Packet Telemetry & Multi-Node Fleet Triage (`audit_cve_2026_157642.sh`)

### Hunting the BunkerBuster Packet Shape on the Wire

Because no public exploit framework or static IP IOC list existed as of January 1, 2027, detection focuses on **structural packet telemetry** paired with socket anomalies:

1. **Edge or host BPF capture for Destination Options (`ip6[6] == 60`) wrapping Fragment Headers (`44`)**:
   ```bash
   # Capture inbound IPv6 packets whose first header after the 40-byte base header
   # is Destination Options (Next Header = 60); inspect verbose output for `frag` (44):
   sudo tcpdump -ni any -vvv 'ip6 and ip6[6] == 60'
   ```
   Legitimate unfragmented internet traffic almost never leads with Destination Options (`60`) outside specialized IPv6 tunneling or MIPv6 environments; seeing `dstopt` followed by `frag` aimed at an admin host from an external GUA is an immediate high-signal alert.
2. **Correlating accepted connections against host drop policies**: Check `ss -tn6` and daemon logs (`journalctl -u ssh -g 'Accepted|Failed'`) for external IPv6 client addresses connecting to ports your `nftables` or `ip6tables` ruleset explicitly drops.

### Read-Only Linux, Proxmox & Kubernetes Node Audit Script

Run the syntax-verified (`bash -n`) triage script below across Debian, Ubuntu, RHEL/Rocky/Alma, Fedora, Arch, Proxmox VE, and k3s/Kubernetes worker nodes via SSH or Ansible. It checks upstream kernel baselines, flags the `6.1.y` / `5.15.y` / `5.10.y` LTS backport trap, queries `apt` and `rpm` package changelogs specifically for `CVE-2026-157642` (avoiding false greens from November's `CVE-2026-139281`), inventories global IPv6 addresses and non-loopback `[::]` TCP listeners, and checks whether a `priority <= -400` `nftables` pre-defrag chain is active:

```bash
#!/usr/bin/env bash
# audit_cve_2026_157642.sh — Read-Only Host & Node Triage for CVE-2026-157642 (BunkerBuster)
# Usage: sudo bash audit_cve_2026_157642.sh
set -euo pipefail

KERNEL_REL="$(uname -r)"
BASE_VER="$(printf '%s' "$KERNEL_REL" | sed -E 's/^([0-9]+\.[0-9]+(\.[0-9]+)?).*/\1/')"

ver_ge() {
    [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]
}

check_upstream_version() {
    local v="$1"
    case "$v" in
        7.[4-9]*|[8-9].*)
            echo "FIXED_UPSTREAM (>= 7.4 mainline)"
            ;;
        7.3.*)
            ver_ge "$v" "7.3.10" && echo "FIXED_UPSTREAM (>= 7.3.10)" || echo "VULNERABLE_OR_CHECK_BACKPORT (< 7.3.10)"
            ;;
        6.18.*)
            ver_ge "$v" "6.18.69" && echo "FIXED_UPSTREAM (>= 6.18.69)" || echo "VULNERABLE_OR_CHECK_BACKPORT (< 6.18.69)"
            ;;
        6.12.*)
            ver_ge "$v" "6.12.123" && echo "FIXED_UPSTREAM (>= 6.12.123)" || echo "VULNERABLE_OR_CHECK_BACKPORT (< 6.12.123)"
            ;;
        6.6.*)
            ver_ge "$v" "6.6.166" && echo "FIXED_UPSTREAM (>= 6.6.166)" || echo "VULNERABLE_OR_CHECK_BACKPORT (< 6.6.166)"
            ;;
        6.1.*|5.15.*|5.10.*)
            echo "NO_UPSTREAM_LTS_FIX_AS_OF_2026_12_30 (verify distro backport changelog!)"
            ;;
        *)
            echo "CHECK_DISTRO_BACKPORT ($v)"
            ;;
    esac
}

echo "=== CVE-2026-157642 (BunkerBuster) Host Audit ==="
echo "Host          : $(hostname 2>/dev/null || uname -n)"
echo "Running Kernel: ${KERNEL_REL} (parsed base: ${BASE_VER})"
echo "Upstream Check: $(check_upstream_version "$BASE_VER")"

DISTRO_HIT="not_verified"
if command -v apt >/dev/null 2>&1; then
    if apt changelog "linux-image-${KERNEL_REL}" 2>/dev/null | grep -q "CVE-2026-157642"; then
        DISTRO_HIT="PATCHED_IN_APT_CHANGELOG"
    elif [ -f "/usr/share/doc/linux-image-${KERNEL_REL}/changelog.Debian.gz" ] && \
         zgrep -q "CVE-2026-157642" "/usr/share/doc/linux-image-${KERNEL_REL}/changelog.Debian.gz" 2>/dev/null; then
        DISTRO_HIT="PATCHED_IN_LOCAL_DEBIAN_CHANGELOG"
    fi
elif command -v rpm >/dev/null 2>&1; then
    if rpm -q --changelog "kernel-${KERNEL_REL}" 2>/dev/null | grep -q "CVE-2026-157642" || \
       rpm -q --changelog kernel 2>/dev/null | grep -q "CVE-2026-157642"; then
        DISTRO_HIT="PATCHED_IN_RPM_CHANGELOG"
    fi
fi
echo "Distro Backport: ${DISTRO_HIT}"

GLOBAL_V6="none"
if command -v ip >/dev/null 2>&1; then
    GLOBAL_V6_OUT="$(ip -6 -o addr show scope global 2>/dev/null | awk '{print $2, $4}' | paste -sd ', ' - || true)"
    [ -n "$GLOBAL_V6_OUT" ] && GLOBAL_V6="$GLOBAL_V6_OUT"
fi
echo "Global IPv6   : ${GLOBAL_V6}"

DEFRAG_LOADED="no"
if [ -r /proc/modules ] && grep -qE '^nf_defrag_ipv6 ' /proc/modules; then
    DEFRAG_LOADED="yes (module)"
elif [ -r "/boot/config-${KERNEL_REL}" ] && grep -q '^CONFIG_NF_DEFRAG_IPV6=y' "/boot/config-${KERNEL_REL}"; then
    DEFRAG_LOADED="yes (built-in)"
fi
echo "nf_defrag_ipv6: ${DEFRAG_LOADED}"

CT_RULES="unknown (requires root for nft/ip6tables)"
PRE_DEFRAG_GUARD="none_detected"
if [ "$(id -u)" -eq 0 ]; then
    CT_HITS=0
    if command -v nft >/dev/null 2>&1; then
        NFT_OUT="$(nft list ruleset 2>/dev/null || true)"
        printf '%s' "$NFT_OUT" | grep -qE '\bct (state|status|mark|direction)\b' && CT_HITS=1
        if printf '%s' "$NFT_OUT" | grep -E 'hook prerouting priority -[4-9][0-9]{2}' >/dev/null 2>&1; then
            PRE_DEFRAG_GUARD="present (nftables prerouting priority <= -400)"
        fi
    fi
    if command -v ip6tables >/dev/null 2>&1; then
        ip6tables -S 2>/dev/null | grep -qE -- '-m (conntrack|state)' && CT_HITS=1
    fi
    [ "$CT_HITS" -eq 1 ] && CT_RULES="active" || CT_RULES="none_found"
fi
echo "Conntrack v6  : ${CT_RULES}"
echo "Pre-Defrag Fix: ${PRE_DEFRAG_GUARD}"

if command -v ss >/dev/null 2>&1; then
    echo "--- Listening IPv6 TCP Sockets (excluding [::1]) ---"
    ss -ltnp6 2>/dev/null | awk 'NR==1 || ($4 !~ /^\[::1\]:/)' || true
fi
```

## 8. Primary References

- [Ikotas Labs — *Ikotas Labs Discovers BunkerBuster, an IPv6 Firewall Bypass in the Linux Kernel* (Dec 28, 2026)](https://ikotaslabs.com/en/news/2026-12-28)
- [CVE Program / Linux Kernel CNA — `CVE-2026-157642` (*netfilter: nf_conntrack_reasm: do not set transport header to fragment header*, Dec 22, 2026)](https://www.cve.org/CVERecord?id=CVE-2026-157642)
- [NIST NVD — `CVE-2026-157642` Detail Record](https://nvd.nist.gov/vuln/detail/cve-2026-157642)
- [Corgea Research — *BunkerBuster: Linux IPv6 firewall bypass (`CVE-2026-157642`)* (Dec 30, 2026)](https://corgea.com/research/bunkerbuster-linux-ipv6-conntrack-firewall-bypass-cve-2026-157642-december-2026)
- [OPNsense Official Documentation — *Firewall Rules (`allow options`)*](https://docs.opnsense.org/manual/firewall.html)
- [OPNsense Official Documentation — *Firewall Normalization (`fragment reassemble`)*](https://docs.opnsense.org/manual/firewall_scrub.html)
- [Tekromancy Dispatch — *Hardening the Linux IPv6 Edge Firewall: RFC 4890 ICMPv6 & NDP Hoplimit-255, Extension-Header Evasion, Stateless NPTv6, DHCPv6-PD Tracking, and XDP Bounded Parsing* (Dec 5, 2026)](https://tekromancy.com/blog/linux-ipv6-edge-firewall-rfc4890-nftables-nptv6-dhcpv6-pd-xdp/)
- [Tekromancy Dispatch — *Migrating an Edge Firewall from FreeBSD pf (OPNsense) to Linux nftables & Virtualized KVM UKI Routers* (Dec 3, 2026)](https://tekromancy.com/blog/freebsd-pf-opnsense-to-linux-nftables-kvm-uki-edge-router-migration/)

## Closing Thought

BunkerBuster survived thirteen years in mainline Linux not because `nf_conntrack_reasm.c` was exotic code, but because two neighboring subsystems—Netfilter's network-header walker and `ip6_protocol_deliver_rcu()`'s `nhoff`/`transport_header` cursor—held subtly different mental models of what `skb->transport_header` means after fragment reassembly. Any time a reassembly, decapsulation, or normalization stage mutates packet headers in place, **parser parity across every downstream consumer is a security boundary**. Until every node in your fleet reboots onto `7.4`, `7.3.10+`, `6.18.69+`, `6.12.123+`, `6.6.166+`, or a verified distro backport of `e048a66805d8`, enforce `fragment reassemble` at your OPNsense edge, push your host fragment guards ahead of `nf_defrag_ipv6` to `priority -450` (or XDP driver RX), and never leave internal management daemons bound to `[::]` with only a stateful host firewall standing between them and the public IPv6 internet.
