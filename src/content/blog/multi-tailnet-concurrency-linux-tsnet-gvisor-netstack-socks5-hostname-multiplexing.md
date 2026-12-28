---
title: "One Host, Zero Root, Four Tailnets: Defeating CGNAT Collisions and Table 52 on Linux with Go tsnet and SOCKS5 Hostname Multiplexing"
description: "Why running two kernel Tailscale daemons collides in RFC 6598 routing tables and MagicDNS, and how an unprivileged Go daemon hosting parallel gVisor netstack engines behind a byte-peeking SOCKS5/HTTP CONNECT multiplexer isolates arbitrary tailnets beside an untouched primary tailscale0."
pubDate: "2026-12-10"
updatedDate: "2026-12-10"
heroImage: "64.jpg"
tags: ["linux", "networking", "wireguard", "tailscale", "golang", "gvisor", "systems-engineering", "security"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

If your daily workflow spans a primary production organization, a staging enclave, an isolated hardware lab, and an external partner fleet, sooner or later you hit an annoying mathematical brick wall in Tailscale and WireGuard overlay networking: **Linux's default network namespace assumes one host owns one mesh identity at a time.**

The moment you try to stay logged into two independent tailnets simultaneously—without tearing down active SSH sessions or rebooting browser tabs via profile switches—three distinct subsystems collide inside the kernel:

1. **Overlapping RFC 6598 address space (`100.64.0.0/10`)**: Both tailnets hand out `100.64.0.12` to completely unrelated hosts.
2. **Policy routing lock-in (`ip rule` table `52` and `fwmark 0x80000`)**: `tailscaled` wires a host-wide routing table for the active tunnel interface (`tailscale0`).
3. **MagicDNS single-authority clobbering (`100.100.100.100:53`)**: Local stub resolution can answer authoritatively for one active tailnet while returning `NXDOMAIN` or stale entries for every other tenant.

The reflex responses are either slow (`tailscale switch`, which drops in-flight TCP connections across the switched identity), privileged and heavy (wrapping full Linux `ip netns` silos or KVM guests around each client), or brittle (hand-rolling `wg-quick` configs that forfeit DERP NAT traversal, ephemeral key rotation, and ACL-governed MagicDNS).

There is a much sharper weapon built directly into Tailscale's Go module tree: **`tailscale.com/tsnet`**. When paired with a single-port, unprivileged userspace proxy that peeks wire byte zero to speak both **SOCKS5 (`ATYP 0x03`)** and **HTTP/1.1 `CONNECT`**, one ordinary `UID 1000` Go binary can maintain *N* completely concurrent tailnet memberships in isolated `gVisor netstack` TCP/IP heaps—while your kernel `tailscale0` daemon stays untouched for primary work.

![Single-Host Dual-Plane Isolation Architecture](/images/tsnet-multitailnet-citadel-cyberpunk.jpg)
*Figure 1: Dual-plane Linux architecture isolating a locked primary kernel `tailscale0` interface (top) from an unprivileged multi-tailnet Go `tsnet` daemon (bottom) multiplexing traffic strictly by MagicDNS FQDN suffix.*

---

## 1. The Kernel Bottleneck: Why `init_net` Is a Highlander

To appreciate why userspace TCP/IP isolation is so clean, inspect what the standard `tailscaled` daemon writes into the Linux root network namespace (`init_net`) once authenticated:

```bash
$ ip rule show | grep -E '52|0x80000'
5210:   from all fwmark 0x80000/0xff0000 lookup main
5230:   from all fwmark 0x80000/0xff0000 lookup default
5250:   from all fwmark 0x80000/0xff0000 unreachable
5270:   from all lookup 52

$ ip route show table 52 | head -n 6
100.64.0.12 dev tailscale0 scope link
100.74.19.44 dev tailscale0 scope link
100.64.0.0/10 dev tailscale0 scope link
```

(`throw` routes appear in table `52` only when the host advertises local subnet routes — they let LAN traffic fall through to the main table instead of entering the tunnel.)

Three structural invariants make sharing `init_net` across multiple tailnets break down cleanly into failure:

### Collision Plane 1: Identical CGNAT Prefixes (`100.64.0.0/10`)

RFC 6598 reserves `100.64.0.0/10` (`4,194,304` addresses) for carrier-grade NAT. Every independent Tailscale or Headscale control plane draws node IPs out of that exact same CIDR pool (alongside Tailscale's `fd7a:115c:a1e0::/48` ULA space for IPv6). Even if an OS allows spawning a second TUN device (`tailscale1`), the kernel IPv4 Forwarding Information Base (FIB) keys longest-prefix route lookups by `(netns, destination IP)`. If both `corp.example.net` and `staging.corp.example.net` happen to assign `100.64.0.12` to different PostgreSQL primaries, a plain kernel `connect(AF_INET, 100.64.0.12:5432)` packet has **no cryptographic tenant bit** in the IPv4 header. Whichever rule or interface metric matches first steals the packet.

### Collision Plane 2: Single Split-DNS Authority (`100.100.100.100:53`)

Standard POSIX resolvers (`glibc` `getaddrinfo()`, `systemd-resolved`) bind the magic address `100.100.100.100` to `tailscale0` (or route `.ts.net` / custom split-DNS suffixes there). Even if you manually graft a second `tailscaled` inside a container, host processes still query the host's `/etc/resolv.conf` or `systemd-resolved` DBus stub first. Asking `getaddrinfo("gpu01.lab.example.net")` before picking a tunnel fails immediately with `NXDOMAIN` unless you maintain fragile per-suffix `systemd-resolved` link injections—and even *when* DNS succeeds, the returned `A` record (`100.64.0.12`) immediately hits Collision Plane 1 the moment libc passes the resolved IP into `connect()`.

### Collision Plane 3: Socket `fwmark` and `CAP_NET_ADMIN` Contention

WireGuard's outer UDP socket avoids routing loops by setting `SO_MARK` (`0x80000` inside mask `0xff0000`), jumping rules `5210`–`5250` back to `main`. Managing TUN interfaces, policy tables, and `resolv.conf` requires root (`CAP_NET_ADMIN`) and mutates global host networking state. Switching identities with `tailscale switch` re-keys or pauses active coordination streams, nuking every long-lived SSH control socket, `kubectl port-forward`, and database tunnel open in other terminals.

| Approach | Concurrent Sessions | Survives `100.64.0.12` Overlap | Needs `root` / `CAP_NET_ADMIN` | Keeps Host `tailscale0` Clean | Client Ergonomics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`tailscale switch`** | One at a time | N/A (swaps identity) | Initial setup + daemon | Mutates primary link | Tears down open sockets |
| **Raw `ip netns` + Second Daemon** | Yes | Yes (separate FIBs) | **Yes** (or rootful Podman) | Partial (`veth` bridges) | Must wrap commands in `nsenter` / `ip netns exec` |
| **Manual `wg-quick` per Org** | Yes (if non-overlapping) | **No** (shared FIB) | **Yes** | Mutates host routing table | Loses DERP, MagicDNS, ACL key rotation |
| **Userspace `tsnet` + Hostname Mux** | **Arbitrary *N*** | **Yes (100% isolated)** | **No (`UID 1000` only)** | **Yes (zero TUN / `ip rule`)** | **Zero-switch `socks5h://` / `HTTP_PROXY`** |

---

## 2. Inside `gVisor netstack`: Moving Layer 3 and 4 onto the Go Heap

Most engineers know `tailscale.com/tsnet` as the library you import when you want a single microservice (like Grafana, Prometheus, or an internal admin UI) to join a tailnet as its own standalone peer without installing the OS package.

Under the hood, `tsnet.Server` embeds **gVisor's `pkg/tcpip/stack.Stack` (`netstack`)** directly inside your Go process heap. Crucially, *nothing inside `tsnet.Server` touches `/dev/net/tun`, Netlink route tables, or `/etc/resolv.conf`*.

![Kernel FIB Contention vs Userspace gVisor netstack Segmentation](/images/tsnet-cgnat-collision-vs-userspace-netstack.jpg)
*Figure 2: Contrasting kernel `table 52` routing contention (top) with per-`*tsnet.Server` heap isolation (bottom), where encrypted outer UDP/DERP frames are the only packets traversing the host kernel.*

Each instantiated `*tsnet.Server` owns completely private instances of:

1. **Identity & Encrypted State Directory (`Dir`)**: Stores its own WireGuard machine private key and node state cleanly at `~/.local/state/tailnet-mux/<profile>/` (`0700` permissions), independent from `/var/lib/tailscale/tailscaled.state`.
2. **Control Plane Session**: Speaks Noise protocol (`ts2021`) to either SaaS Tailscale or a self-hosted `ControlURL` (e.g., Headscale), receiving its own peer table, DERP map, and split-DNS rules.
3. **Private `tcpip.Stack` (`netstack`) Engine**: Implements IPv4, IPv6, ICMP, TCP congestion control, and UDP checksums in pure Go memory for that single virtual NIC (`100.64.x.y`).
4. **In-Process MagicDNS Stub**: Calling `srv.Dial(ctx, "tcp", "api.staging.corp.example.net:8443")` evaluates MagicDNS strictly inside `srv`'s peer map and DNS configuration—resolving `api.staging.corp.example.net` to `100.64.0.12` inside **`srv`'s private heap**, wrapping the TCP SYN into a WireGuard AEAD frame in memory, and handing only the encrypted outer UDP datagram (or TLS-over-TCP DERP frame) to the Linux host's ordinary unprivileged sockets.

```text
+-----------------------------------------------------------------------------+
| Host User Process (UID 1000, No CAP_NET_ADMIN, No /dev/net/tun)             |
|                                                                             |
|  127.0.0.1:10555                                                            |
|       |                                                                     |
|       v                                                                     |
|  [ DualProtocolMux ] --- Peek byte 0 --- 0x05 (SOCKS5) / 'C' (CONNECT)      |
|       |                                                                     |
|       v   Target FQDN string preserved BEFORE any IP resolution!            |
|  [ SuffixRouter ]                                                           |
|       |-- *.staging.corp.example.net ---> [ tsnet #1: tcpip.Stack A ]       |
|       |                                     MagicDNS -> 100.64.0.12         |
|       |-- *.corp.example.net         ---> [ tsnet #2: tcpip.Stack B ]       |
|       |                                     MagicDNS -> 100.64.0.12         |
|       '-- *.lab.example.net          ---> [ tsnet #3: tcpip.Stack C ]       |
|                                             MagicDNS -> 100.64.0.12         |
+-----------------------------------------------------------------------------+
                                                    |
                                                    v  Encrypted outer UDP/41641
                                                       or HTTPS DERP/443 ONLY
                                            [ Host Linux Socket / NIC ]
```

Because each `*tsnet.Server`'s virtual `100.64.0.12` exists strictly as a heap field inside its own `tcpip.Stack`, **all three tailnets can hand out identical IPs for every host without causing a single byte of interference**.

### Resource & Latency Budget

Running userspace TCP/IP carries real, measurable tradeoffs compared to kernel WireGuard (`wireguard-go` in TUN mode or in-kernel `wireguard.ko`), though for workstation developer access (SSH, HTTPS APIs, `kubectl`, database admin consoles, Git over SSH) they stay negligible:

- **Memory Footprint**: Expect roughly `25–45 MiB` RSS per instantiated `*tsnet.Server` depending on peer count (`NetMap` size) and active TCP buffers. Hosting 4 concurrent tailnets typically sits under `150–200 MiB` total RAM in one binary.
- **CPU & Loopback Overhead**: Every proxied stream adds one local loopback socket hop (`~40–120 µs` on modern Linux `127.0.0.1`) plus userspace WireGuard ChaCha20-Poly1305 crypto (`golang.org/x/crypto/chacha20poly1305`) and gVisor TCP state transitions. At typical WAN RTTs (`5–80 ms`), that `0.1 ms` mux cost vanishes into measurement noise; if you need saturating `10 Gbps` bulk dataset replication across one tailnet, keep that high-throughput fabric as your kernel `tailscale0` primary.
- **Upstream Transit & DERP Fallback**: When an upstream transit router (for example, a regional carrier hop in Dallas) degrades, drops UDP, or blackholes a data-center path, each `*tsnet.Server` independently falls back from direct WireGuard `UDP/41641` to `HTTPS` `DERP/443`. That keeps sessions alive without kernel `tailscale0` flapping, but it also means sudden latency spikes or `srv.Up()` timeouts can be caused by upstream transit rather than local `SuffixRouter` or `100.64.0.0/10` logic—verify with `mtr` / `traceroute` to the outer peer/DERP endpoint before touching mux code.

---

## 3. Why SOCKS5 `ATYP 0x03` and HTTP `CONNECT` Beat IP-Layer Routing

The single nastiest footgun when building a multi-tailnet proxy is **premature client-side DNS resolution**.

Consider what happens if a developer configures:

```bash
# WRONG: resolves hostname on the host via /etc/resolv.conf BEFORE contacting proxy!
curl --socks5 127.0.0.1:10555 https://db.staging.corp.example.net/health
```

Notice `--socks5` (as opposed to `--socks5-hostname` / `socks5h://`). With plain `socks5://`:

1. `curl` calls glibc `getaddrinfo("db.staging.corp.example.net")` locally on the Linux workstation.
2. Linux queries primary `100.100.100.100` on `tailscale0`.
3. Primary either rejects the query (`NXDOMAIN`)—aborting before the proxy ever receives a TCP SYN—or, worse, another split-DNS override answers `100.64.0.12`.
4. `curl` sends a SOCKS5 `CONNECT` header with `ATYP = 0x01` (4 raw IPv4 bytes: `64 40 00 0c`, i.e., `100.64.0.12`).
5. Now your multiplexer receives **zero hostname metadata**—just `100.64.0.12:443`. Since three tailnets may own `100.64.0.12`, routing unambiguously is mathematically impossible.

Now compare **SOCKS5 `ATYP 0x03` (`DOMAINNAME`)** (`socks5h://` / `curl --socks5-hostname`) and **HTTP/1.1 `CONNECT`**:

![Single-Port Wire State Machine & Longest-Suffix Routing Pipeline](/images/tsnet-socks5-atyp03-suffix-router.jpg)
*Figure 3: Wire-level inspection across the single `127.0.0.1:10555` listener: peeking byte zero selects RFC 1928 SOCKS5 vs HTTP `CONNECT`, blocks raw CGNAT IPs immediately, and enforces dot-boundary longest-suffix dispatch.*

### Wire Inspection Without Wasting a Port: `bufio.Reader.Peek(1)`

Different ecosystem tools have asymmetric proxy support:
- `ssh`, `nc -X 5`, `git`, `curl --socks5-hostname`, Chromium/Firefox prefer **SOCKS5 (`0x05`)**.
- `kubectl`, Terraform, Python `requests`, Go `net/http` default `HTTPS_PROXY`, AWS/GCP SDKs, and Node `undici` prefer **HTTP/1.1 `CONNECT` (`C...`)**.

You do *not* need two listening ports (`:10555` for SOCKS5 and `:10556` for HTTP) or complicated `haproxy` glue. At connection start on `127.0.0.1:10555`:
- An RFC 1928 SOCKS5 client sends `[VER=0x05, NMETHODS, METHODS...]`. Byte `0` is **`0x05`**.
- An HTTP/1.1 tunnel client sends `CONNECT host:port HTTP/1.1\r\n...`. Byte `0` is **`0x43` (`'C'`)**.

Calling `br := bufio.NewReaderSize(client, 4096)` followed by `lead, err := br.Peek(1)` inspects that discriminant byte without consuming it from the buffered stream!

One critical bug awaits anyone who forgets the buffer rule afterward: after SOCKS5 sends `\x05\x00\x00\x01...` or HTTP sends `200 Connection Established\r\n\r\n`, **do not pass raw `client` (`net.Conn`) directly to `io.Copy(upstream, client)`**. Clients frequently pipeline the TLS `ClientHello` or `SSH-2.0-...` banner right behind the handshake inside the same TCP segment captured by `br.Peek`. Passing `clientReader` (`*bufio.Reader`) into `io.Copy(upstream, clientReader)` transparently drains every buffered byte first before falling through to zero-copy socket reads.

### Three Essential Security & Correctness Guardrails in `SuffixRouter`

Before touching `*tsnet.Server.Dial()`, the hostname extracted from `ATYP 0x03` or `req.Host` must pass three non-negotiable invariants:

1. **Reject Raw Tailscale CGNAT / ULA Addresses (`ErrAmbiguousCGNATIP`)**: If a misconfigured script passes `socks5://` instead of `socks5h://` and sends `100.64.0.12` (`100.64.0.0/10`) or `fd7a:115c:a1e0::12` (`fd7a:115c:a1e0::/48`), **fail fast** with SOCKS5 `REP=0x04` (`Host unreachable`) or HTTP `422 Unprocessable Content`. Silently falling back to "tailnet #0" is a classic cross-tenant security/data-corruption bug that will happily push staging migrations onto prod or wrong customer nodes.
2. **Enforce Strict Dot Boundaries**: Naive `strings.HasSuffix(host, route.Suffix)` lets a hostile or unrelated domain **`evilcorp.example.net`** hijack the rule **`corp.example.net`**. Matching must require exact equality (`host == suffix`) or an explicit label dot prefix (`strings.HasSuffix(host, "."+suffix)`).
3. **Canonicalize Case & FQDN Trailing Dots, Sort Longest-Suffix First**: DNS FQDNs often arrive uppercase (`GIT.CORP.EXAMPLE.NET.:443`) or rooted with a trailing `.`. Lowercasing and trimming leading/trailing dots once at normalization prevents spurious mismatches, and sorting routes descending by `len(Suffix)` guarantees `api.staging.corp.example.net` deterministically matches the `staging.corp.example.net` server before `corp.example.net`.

---

## 4. Production Suffix Router & Wire Multiplexer Implementation in Go

Notice the cleanest architectural trick in Go's structural typing: `*tsnet.Server` already exposes:

```go
func (s *Server) Dial(ctx context.Context, network, address string) (net.Conn, error)
```

Defining a single one-method `TailnetDialer` interface lets live `*tsnet.Server` nodes plug directly into our router with zero wrapper structs—while letting our unit and race tests substitute deterministic in-memory `net.Pipe()` dialers without contacting external coordination servers!

Here is the complete multiplexer implementation:

```go
package tailnetmux

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// TailnetDialer matches (*tsnet.Server).Dial structurally so live tsnet nodes
// plug in without adapter wrappers while tests inject deterministic stubs.
type TailnetDialer interface {
	Dial(ctx context.Context, network, address string) (net.Conn, error)
}

var (
	ErrNoMatchingTailnet = errors.New("no tailnet suffix matched destination host")
	ErrAmbiguousCGNATIP  = errors.New("raw Tailscale CGNAT/ULA IP is ambiguous across tailnets; supply a MagicDNS FQDN")
	ErrNoPort            = errors.New("destination address must include a port")

	cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")
	ulaPrefix   = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

type SuffixRoute struct {
	Name   string
	Suffix string
	Dialer TailnetDialer
}

type SuffixRouter struct {
	routes []SuffixRoute // Sorted strictly longest-suffix-first.
}

func NewSuffixRouter(routes []SuffixRoute) (*SuffixRouter, error) {
	seen := make(map[string]struct{}, len(routes))
	norm := make([]SuffixRoute, 0, len(routes))
	for _, r := range routes {
		s := normalizeHost(r.Suffix)
		if s == "" {
			return nil, fmt.Errorf("route %q has empty suffix", r.Name)
		}
		if r.Dialer == nil {
			return nil, fmt.Errorf("route %q (%s) has nil dialer", r.Name, s)
		}
		if _, dup := seen[s]; dup {
			return nil, fmt.Errorf("duplicate normalized suffix %q", s)
		}
		seen[s] = struct{}{}
		norm = append(norm, SuffixRoute{
			Name:   r.Name,
			Suffix: s,
			Dialer: r.Dialer,
		})
	}
	slices.SortStableFunc(norm, func(a, b SuffixRoute) int {
		return len(b.Suffix) - len(a.Suffix)
	})
	return &SuffixRouter{routes: norm}, nil
}

func normalizeHost(h string) string {
	h = strings.TrimSpace(h)
	h = strings.TrimPrefix(h, ".")
	h = strings.TrimSuffix(h, ".")
	return strings.ToLower(h)
}

func parseTarget(addr string) (host string, port string, err error) {
	h, p, err := net.SplitHostPort(addr)
	if err != nil {
		return "", "", fmt.Errorf("%w: %v", ErrNoPort, err)
	}
	portNum, err := strconv.Atoi(p)
	if err != nil || portNum < 1 || portNum > 65535 {
		return "", "", fmt.Errorf("invalid TCP port %q", p)
	}
	return normalizeHost(h), p, nil
}

func isTailscaleOverlayIP(host string) bool {
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	return cgnatPrefix.Contains(ip) || ulaPrefix.Contains(ip)
}

// Resolve selects the single most-specific tailnet for a target host or host:port.
// Dot boundaries are enforced so "evilcorp.example.net" never steals "corp.example.net".
func (r *SuffixRouter) Resolve(target string) (SuffixRoute, error) {
	host := normalizeHost(target)
	if h, _, err := net.SplitHostPort(target); err == nil {
		host = normalizeHost(h)
	}
	if isTailscaleOverlayIP(host) {
		return SuffixRoute{}, fmt.Errorf("%w: %s", ErrAmbiguousCGNATIP, host)
	}
	for _, route := range r.routes {
		if host == route.Suffix || strings.HasSuffix(host, "."+route.Suffix) {
			return route, nil
		}
	}
	return SuffixRoute{}, fmt.Errorf("%w: %s", ErrNoMatchingTailnet, host)
}

func (r *SuffixRouter) Dial(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := parseTarget(addr)
	if err != nil {
		return nil, err
	}
	route, err := r.Resolve(host)
	if err != nil {
		return nil, err
	}
	return route.Dialer.Dial(ctx, network, net.JoinHostPort(host, port))
}

type DualProtocolMux struct {
	Router           *SuffixRouter
	HandshakeTimeout time.Duration
	DialTimeout      time.Duration
}

func (m *DualProtocolMux) handshakeTimeout() time.Duration {
	if m.HandshakeTimeout > 0 {
		return m.HandshakeTimeout
	}
	return 5 * time.Second
}

func (m *DualProtocolMux) dialTimeout() time.Duration {
	if m.DialTimeout > 0 {
		return m.DialTimeout
	}
	return 15 * time.Second
}

func (m *DualProtocolMux) ServeConn(ctx context.Context, client net.Conn) error {
	defer client.Close()
	if err := client.SetDeadline(time.Now().Add(m.handshakeTimeout())); err != nil {
		return err
	}

	br := bufio.NewReaderSize(client, 4096)
	lead, err := br.Peek(1)
	if err != nil {
		return err
	}

	switch lead[0] {
	case 0x05:
		return m.handleSOCKS5(ctx, client, br)
	case 'C':
		return m.handleHTTPConnect(ctx, client, br)
	default:
		return fmt.Errorf("unsupported proxy protocol leading byte: 0x%02x", lead[0])
	}
}

func (m *DualProtocolMux) handleSOCKS5(ctx context.Context, client net.Conn, br *bufio.Reader) error {
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		return err
	}
	if hdr[0] != 0x05 {
		return fmt.Errorf("unexpected SOCKS version %d", hdr[0])
	}
	methods := make([]byte, hdr[1])
	if _, err := io.ReadFull(br, methods); err != nil {
		return err
	}
	if !slices.Contains(methods, 0x00) {
		_, _ = client.Write([]byte{0x05, 0xff})
		return errors.New("SOCKS5 client did not offer NO AUTH (0x00)")
	}
	if _, err := client.Write([]byte{0x05, 0x00}); err != nil {
		return err
	}

	var req [4]byte
	if _, err := io.ReadFull(br, req[:]); err != nil {
		return err
	}
	if req[0] != 0x05 || req[2] != 0x00 {
		return errors.New("malformed SOCKS5 CONNECT header")
	}
	if req[1] != 0x01 {
		_, _ = writeSOCKS5Reply(client, 0x07) // Command not supported
		return fmt.Errorf("unsupported SOCKS5 command 0x%02x", req[1])
	}

	var host string
	switch req[3] {
	case 0x01: // IPv4
		var b [4]byte
		if _, err := io.ReadFull(br, b[:]); err != nil {
			return err
		}
		host = netip.AddrFrom4(b).String()
	case 0x03: // DOMAINNAME (socks5h remote DNS resolution)
		ln, err := br.ReadByte()
		if err != nil {
			return err
		}
		if ln == 0 {
			_, _ = writeSOCKS5Reply(client, 0x08)
			return errors.New("empty SOCKS5 ATYP 0x03 domain name")
		}
		domain := make([]byte, ln)
		if _, err := io.ReadFull(br, domain); err != nil {
			return err
		}
		host = string(domain)
	case 0x04: // IPv6
		var b [16]byte
		if _, err := io.ReadFull(br, b[:]); err != nil {
			return err
		}
		host = netip.AddrFrom16(b).String()
	default:
		_, _ = writeSOCKS5Reply(client, 0x08) // Address type not supported
		return fmt.Errorf("unsupported SOCKS5 ATYP 0x%02x", req[3])
	}

	var portBuf [2]byte
	if _, err := io.ReadFull(br, portBuf[:]); err != nil {
		return err
	}
	port := binary.BigEndian.Uint16(portBuf[:])
	target := net.JoinHostPort(host, strconv.Itoa(int(port)))

	dialCtx, cancel := context.WithTimeout(ctx, m.dialTimeout())
	upstream, err := m.Router.Dial(dialCtx, "tcp", target)
	cancel()
	if err != nil {
		rep := byte(0x05) // Connection refused
		if errors.Is(err, ErrNoMatchingTailnet) || errors.Is(err, ErrAmbiguousCGNATIP) {
			rep = 0x04 // Host unreachable
		}
		_, _ = writeSOCKS5Reply(client, rep)
		return err
	}
	defer upstream.Close()

	if _, err := writeSOCKS5Reply(client, 0x00); err != nil {
		return err
	}
	if err := client.SetDeadline(time.Time{}); err != nil {
		return err
	}
	return relayBidirectional(client, br, upstream)
}

func writeSOCKS5Reply(w io.Writer, rep byte) (int, error) {
	return w.Write([]byte{0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
}

func (m *DualProtocolMux) handleHTTPConnect(ctx context.Context, client net.Conn, br *bufio.Reader) error {
	req, err := http.ReadRequest(br)
	if err != nil {
		_, _ = io.WriteString(client, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
		return err
	}
	if req.Method != http.MethodConnect {
		_, _ = io.WriteString(client, "HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n")
		return fmt.Errorf("unsupported HTTP method %s", req.Method)
	}

	dialCtx, cancel := context.WithTimeout(ctx, m.dialTimeout())
	upstream, err := m.Router.Dial(dialCtx, "tcp", req.Host)
	cancel()
	if err != nil {
		status := "502 Bad Gateway"
		if errors.Is(err, ErrNoMatchingTailnet) {
			status = "404 Not Found"
		} else if errors.Is(err, ErrAmbiguousCGNATIP) {
			status = "422 Unprocessable Content"
		}
		_, _ = fmt.Fprintf(client, "HTTP/1.1 %s\r\nConnection: close\r\n\r\n", status)
		return err
	}
	defer upstream.Close()

	if _, err := io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return err
	}
	if err := client.SetDeadline(time.Time{}); err != nil {
		return err
	}
	return relayBidirectional(client, br, upstream)
}

type closeWriter interface {
	CloseWrite() error
}

func relayBidirectional(client net.Conn, clientReader *bufio.Reader, upstream net.Conn) error {
	var wg sync.WaitGroup
	errs := make(chan error, 2)

	wg.Add(2)
	go func() {
		defer wg.Done()
		_, err := io.Copy(upstream, clientReader)
		if cw, ok := upstream.(closeWriter); ok {
			_ = cw.CloseWrite()
		}
		errs <- err
	}()
	go func() {
		defer wg.Done()
		_, err := io.Copy(client, upstream)
		if cw, ok := client.(closeWriter); ok {
			_ = cw.CloseWrite()
		}
		errs <- err
	}()

	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil && !errors.Is(err, net.ErrClosed) {
			return err
		}
	}
	return nil
}
```

### Booting Concurrent `*tsnet.Server` Nodes Without Root

In `main.go`, each configured tailnet boots concurrently inside `errgroup` or bounded startup timeouts, persisting its WireGuard identity key strictly inside an unprivileged `0700` XDG directory (never committing auth keys to dotfiles—if `AuthKey` is omitted after first enrollment, `tsnet` reuses the persisted node key cleanly across restarts!):

```go
type TailnetSpec struct {
	Name       string `toml:"name"`
	Suffix     string `toml:"suffix"`
	Hostname   string `toml:"hostname"`
	ControlURL string `toml:"control_url"` // Optional: leave empty for default Tailscale, set for Headscale
	AuthKeyEnv string `toml:"auth_key_env"`
	StateDir   string `toml:"state_dir"`
}

func startServer(ctx context.Context, spec TailnetSpec) (*tsnet.Server, error) {
	if err := os.MkdirAll(spec.StateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir %s: %w", spec.StateDir, err)
	}
	srv := &tsnet.Server{
		Dir:        spec.StateDir,
		Hostname:   spec.Hostname,
		ControlURL: spec.ControlURL,
		AuthKey:    os.Getenv(spec.AuthKeyEnv), // Consumed on initial registration only
		Ephemeral:  false,
	}
	bootCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	if _, err := srv.Up(bootCtx); err != nil {
		_ = srv.Close()
		return nil, fmt.Errorf("bring up tailnet %s: %w", spec.Name, err)
	}
	return srv, nil
}
```

And a rootless `systemd --user` service locks the runtime posture down further with zero Linux capabilities:

```ini
# ~/.config/systemd/user/tailnet-mux.service
[Unit]
Description=Unprivileged Multi-Tailnet tsnet SOCKS5/HTTP CONNECT Multiplexer
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=%h/.local/bin/tailnet-mux --config %h/.config/tailnet-mux/config.toml --listen 127.0.0.1:10555
Restart=on-failure
RestartSec=3s
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ReadWritePaths=%h/.local/state/tailnet-mux
CapabilityBoundingSet=

[Install]
WantedBy=default.target
```

Notice `CapabilityBoundingSet=` (empty!) paired with `NoNewPrivileges=yes`. Not a single elevated privilege bit touches the process.

---

## 5. Wiring Workstation Tools Without Breaking Primary DNS

The beauty of preserving your host's primary `tailscale0` daemon while running `127.0.0.1:10555` in parallel is that **existing tooling doesn't even notice secondary tailnets exist unless targeting their MagicDNS suffixes**.

### 1. OpenSSH (`~/.ssh/config`)

Match only secondary suffixes via `ProxyCommand`, leaving primary tailnet targets and public Git forges on native TCP sockets while preserving local YubiKey / `ssh-agent` forwarding cleanly:

```text
Host *.corp.example.net *.staging.corp.example.net *.lab.example.net
    ProxyCommand nc -X 5 -x 127.0.0.1:10555 %h %p
    ServerAliveInterval 30
    ServerAliveCountMax 3
```

*(Note: OpenBSD-flavor `nc` supports `-X 5`; on Nmap `ncat` use `ncat --proxy-type socks5 --proxy 127.0.0.1:10555 %h %p`, or GNU/minimal systems can point directly at `tailnet-mux connect %h %p`.)*

### 2. CLI Tools (`curl`, `git`, `kubectl`, Containers)

```bash
# curl using ATYP 0x03 remote MagicDNS resolution:
curl --socks5-hostname 127.0.0.1:10555 https://api.staging.corp.example.net:8443/v1/status

# Or via HTTP CONNECT on the exact same port (for kubectl / SDKs without SOCKS5):
HTTPS_PROXY=http://127.0.0.1:10555 kubectl --context=staging get pods -A

# Scope Git strictly to an internal forge without hijacking GitHub/GitLab:
git config --global http.https://git.corp.example.net.proxy socks5h://127.0.0.1:10555
```

### 3. Browsers via Selective PAC (`proxy.pac`)

Never push your entire Chromium/Firefox session into the secondary mux (`DIRECT` keeps everyday internet traffic and primary `tailscale0` bypassing userspace entirely):

```javascript
// ~/.config/tailnet-mux/proxy.pac
function FindProxyForURL(url, host) {
    if (
        dnsDomainIs(host, ".staging.corp.example.net") ||
        dnsDomainIs(host, ".corp.example.net") ||
        dnsDomainIs(host, ".lab.example.net")
    ) {
        return "SOCKS5 127.0.0.1:10555";
    }
    return "DIRECT";
}
```

Launch with `--proxy-pac-url=file:///home/dev/.config/tailnet-mux/proxy.pac`: Chromium parses SOCKS5 hostname resolution (`ATYP 0x03`) natively for matching internal web consoles (`grafana.lab.example.net`, internal Vault UIs) while leaving everything else untouched.

---

## 6. Security Boundaries, Auth Keys, and Multi-Tenant Blast Radius

Running multiple customer or infrastructure tailnets inside one binary demands crisp threat-model hygiene:

1. **Bind Exclusively to Loopback (`127.0.0.1:10555`)**: `DualProtocolMux` intentionally implements unauthenticated SOCKS5 (`0x00` NO AUTH) and `HTTP CONNECT` for local tooling ergonomics. Binding `0.0.0.0:10555` or a primary tailnet IP turns your laptop into an open pivoting router bridging arbitrary networks across tailnet trust boundaries. Validate at startup that `ListenAddr` parses as loopback before calling `net.Listen`.
2. **Scoped ACL Tags for Mux Nodes**: Enroll workstation `tsnet` profiles as ephemeral or low-privilege client-only tags (`tag:workstation-mux`) governed by strict `src -> dst` Tailscale ACLs (`autogroup:member` or explicit service ports like `443`, `5432`, `22`). Never expose `tsnet.Server.Listen()` ingress listeners on an unprivileged proxy daemon unless explicitly audited.
3. **Interactive Auth vs Reusable Keys**: Pass `AuthKey` via short-lived environment variables only during initial node enrollment (or omit `AuthKey` entirely and follow the interactive Tailscale SSO URL printed to `UserLogf` on first boot; `srv.CertDomains()` separately lists the MagicDNS domains eligible for TLS certificates). Once initialized in `StateDir`, revoke or let the pre-auth key expire—`tsnet` continues authenticating with its node keypair stored in `0700` state files.
4. **No Cross-Tenant L3 Forwarding**: Unlike Linux kernel routing where accidentally enabling `net.ipv4.ip_forward = 1` turns a dual-homed workstation into an unintended packet bridge between `tailscale0` and another subnet, separate `gVisor netstack` instances have **zero shared L2/L3 bridge**. A packet arriving on Tailnet A has no socket or IP path into Tailnet B inside `tsnet`. The remaining blast radius is strictly local process compromise under `UID 1000`—at which point an attacker can already read your `~/.ssh` keys anyway.

---

## 7. Production Failure-Mode & Remediation Matrix

Before deploying this pattern in day-to-day operations, audit these seven real-world failure cases:

| Symptom | Root Cause | Remediation |
| :--- | :--- | :--- |
| **`422 Unprocessable Content` / SOCKS5 `0x04 Host Unreachable` when targeting `100.64.x.y`** | Client resolved DNS locally (e.g., `curl --socks5` instead of `--socks5-hostname`, or `socks5://` instead of `socks5h://`), collapsing the FQDN into an ambiguous CGNAT IP before reaching the proxy. | Switch client scheme to `socks5h://` (`ATYP 0x03`), `http://` `CONNECT`, or `nc -X 5`. Never disable the `ErrAmbiguousCGNATIP` guard—guessing tailnets causes silent cross-tenant misrouting. |
| **SSH hangs immediately after authentication banner, or TLS `ClientHello` stalls** | Naive proxy passed raw `net.Conn` rather than the `*bufio.Reader` used for `Peek(1)` into `io.Copy`, or forgot `CloseWrite()` half-close propagation. | Always pass `clientReader` (`*bufio.Reader`) into `io.Copy(upstream, clientReader)` so pipelined bytes flush cleanly, and implement `CloseWrite()` on bidirectional EOF. |
| **`http2: client connection lost` or stalled gRPC trailers over `CONNECT`** | Proxy called `SetDeadline` only before handshake but forgot `client.SetDeadline(time.Time{})` afterward, killing idle long-lived streams at 5 seconds. | Explicitly reset `SetDeadline(time.Time{})` right after returning `200 Connection Established` or SOCKS5 `0x00` reply. |
| **Wrong tailnet handles `staging.corp.example.net` when `corp.example.net` also exists** | Router evaluated routes in config slice order or matched `strings.HasSuffix` without length sorting. | Sort routes descending by `len(Suffix)` at initialization and enforce `host == s || strings.HasSuffix(host, "."+s)` dot boundaries. |
| **Headscale node hangs in `srv.Up()` with `404` during control noise upgrade** | `ControlURL` mismatch (HTTP vs HTTPS, missing scheme, or reverse-proxy missing HTTP/2 / `Upgrade` forwarding for `/ts2021`). | Set full canonical `https://headscale.example.org` URL without trailing path artifacts and ensure reverse proxy passes `/ts2021` cleanly. |
| **Second instance crash-loops with state directory lock error** | Two instances of the mux daemon or overlapping `StateDir` paths were configured across tailnet entries. | Assign a dedicated subdirectory (`~/.local/state/tailnet-mux/<name>`) per `TailnetSpec` and enforce uniqueness at config parse time. |
| **ICMP `ping` or raw UDP game/DNS probes fail through `127.0.0.1:10555`** | TCP-only SOCKS5 (`CMD 0x01`) + HTTP `CONNECT` proxies do not tunnel raw ICMP sockets or connectionless UDP flows. | Use TCP health probes (`curl`, `nc -zv`) via the mux; if raw UDP telemetry across multiple tailnets is required, add SOCKS5 `UDP ASSOCIATE` (`CMD 0x03`) routing to `(tsnet.Server).Dial(ctx, "udp", addr)` or run an embedded DNS/TCP forwarder per suffix. |
| **Sudden DC latency spikes or `srv.Up()` timeouts across one or more tailnets** | An upstream transit router (e.g., a degraded carrier hop in Dallas) is dropping outer `UDP/41641` or stalling control/DERP paths, forcing `tsnet` into `DERP/443` fallback. | Run `mtr` / `traceroute` against the outer peer/DERP endpoint to isolate the upstream hop before debugging local `SuffixRouter` or `gVisor netstack` state. |

Overlay isolation shouldn't require sacrificing interactive terminal stability or spawning heavyweight virtual machines just to reach two Kubernetes clusters simultaneously. Putting `gVisor netstack` in a single unprivileged Go process behind a single-byte protocol peek turns multi-tailnet Linux concurrency from a root-only Netlink headache into boring, deterministic workstation plumbing.
