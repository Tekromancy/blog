---
title: "Socket-Layer SSRF Defense on Linux: Defeating DNS Rebinding, IPv6 Transition-Range Smuggling, and Cloud IMDS Exfiltration from Go/Node.js to PID 1 and eBPF"
description: "Why URL-string and pre-flight DNS validators fail in production—and how to build zero-TOCTOU socket-pinned HTTP clients in Go and Node.js, unpack IPv4-mapped/NAT64/6to4/Teredo IPv6 smuggling vectors, gate PID-1 cloud IMDS probing, and enforce kernel-level egress walls with nftables and eBPF cgroup/connect hooks."
pubDate: "2026-11-28"
updatedDate: "2026-11-28"
heroImage: "50.jpg"
tags: ["linux", "security", "networking", "ebpf", "nftables", "go"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Almost every SSRF defense begins life as a string check on a URL—and fails quietly the first time a real attacker or misconfigured webhook reaches `connect(2)`. Checking that `url.Hostname()` is not `"localhost"` or `"169.254.169.254"`, or calling `net.LookupIP()` / `dns.lookup()` *before* handing the original URL to `http.Client.Do()` or `fetch()`, creates an architectural illusion of safety while leaving four distinct bypass planes wide open:

1. **DNS Rebinding TOCTOU & Redirect Pivots**: Separating DNS validation from socket establishment turns every TTL=0 authoritative nameserver into a reliable race exploit; HTTP `302` redirects and `HTTP_PROXY` environment variables bypass pre-flight URL checks altogether.
2. **IPv6 Transition-Range & Special-Purpose Blind Spots**: Standard library helpers such as Go's `netip.Addr.IsPrivate()` return **`false`** for CGNAT (`100.64.0.0/10`, including Alibaba's `100.100.100.200` IMDS), Azure's WireServer (`168.63.129.16`), non-zero addresses inside `0.0.0.0/8`, NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 (`2002::/16`), and Teredo (`2001:0000::/32`), while IPv4-mapped `::ffff:169.254.169.254` silently routes straight to IPv4 on dual-stack Linux kernels.
3. **Parser Differentials & Streaming Exhaustion**: Non-canonical IPv4 literals (`0177.0.0.1`, `2130706433`, `127.1`), FQDN trailing dots (`metadata.google.internal.`), `%zone` interface scopes (`fe80::1%eth0`), and unbounded `io.ReadAll(resp.Body)` turn outbound webhook fetchers into memory-exhaustion targets.
4. **Subprocess & Pre-Firewall Boot Bypasses**: Application-level HTTP wrappers govern zero bytes sent by spawned scanners (`curl`, `git`, `helm`, headless browsers) or by an early-boot `PID 1` daemon that blindly probes `169.254.169.254` on a bare-metal L2 VLAN before a netfilter policy is loaded.

Defending outbound connections on Linux requires collapsing validation and dialing into a **single atomic socket invariant**, backing it with **PID-1 boot gating**, and sealing the host perimeter in Ring 0 with **`nftables` + eBPF `cgroup/connect` hooks**.

![Obsidian Linux Socket Vault Deflecting Metadata Probes](/images/ssrf-socket-vault-cyberpunk.jpg)
*Figure 0: Defense-in-depth socket isolation—collapsing DNS validation directly into `connect(2)` while fencing cloud metadata targets across PID-1 boot, Netfilter, and eBPF cgroup hooks.*

---

## 1. The Anatomy of DNS Rebinding TOCTOU & Why Pre-Flight Validation Fails

A pre-flight SSRF check performs resolution at `T0`, validates the returned IP address, and then passes the **unmodified hostname string** to an HTTP library at `T1`. Because neither Go's `http.DefaultTransport` nor Node's `fetch()` (`undici`) knows anything about the `T0` validation, the library calls `getaddrinfo(3)` a second time:

```text
+-----------------------------------------------------------------------------------+
|                TWO-LOOKUP DNS REBINDING & PROXY/REDIRECT BYPASS                   |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [T0] Pre-Flight Validator:                                                       |
|       net.LookupIP("rebind.example") ──► Attacker NS (TTL=0): 203.0.113.55        |
|       └──► IsPrivate(203.0.113.55) == false ──► CHECK PASSES!                     |
|                                                                                   |
|  [T1] Standard HTTP Client (http.Get / fetch):                                    |
|       Second getaddrinfo("rebind.example") ──► Attacker NS: 169.254.169.254       |
|       └──► connect(2) hits Cloud IMDS directly, leaking IAM / cloud tokens!       |
|                                                                                   |
|  [ALT] Split-Horizon Round-Robin Poisoning:                                       |
|        Single LookupIP() returns [ 203.0.113.55, 10.0.0.5 ].                      |
|        Checking only ips[0] passes; Dialer falls back to ips[1] on TCP timeout!   |
|                                                                                   |
|  [ALT] Env Proxy + 302 Pivot:                                                     |
|        DefaultTransport uses ProxyFromEnvironment (HTTP_PROXY=127.0.0.1:8080)       |
|        OR public webhook returns 302 Location: http://169.254.169.254/            |
|        (Go strips Auth/Cookie cross-domain, but KEEPS them on subdomain pivots;   |
|        curl and hand-rolled fetch wrappers forward them unconditionally.)         |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

Even when `T0` uses a single lookup, three secondary traps routinely defeat naive defenses:

- **`Proxy: http.ProxyFromEnvironment` bypasses `DialContext` target checks**: If an attacker or misconfigured unit sets `HTTP_PROXY` or `HTTPS_PROXY`, Go's default transport dials the proxy host instead of the target URL host, or forwards raw proxy requests straight to loopback. Explicitly setting **`Proxy: nil`** neutralizes environment-based proxy redirection.
- **Unrestricted `CheckRedirect` pivots and credential leaks**: An allowlisted `https://public.example/callback` endpoint can reply with `302 Found` and `Location: http://169.254.169.254/latest/meta-data/`. Go's `net/http` already strips `Authorization` and `Cookie` when the redirect crosses to a *different domain* (`shouldCopyHeaderOnRedirect` permits them only for the same domain or a subdomain)—but it *keeps* them on same-domain and subdomain pivots (`public.example` → `evil.public.example`), and other clients (`curl -L`, hand-rolled `fetch` wrappers) forward them unconditionally. Strip `Authorization`, `Cookie`, and `Proxy-Authorization` whenever the redirect crosses `scheme + host`, and validate every hop.
- **Unbounded response bodies**: Calling `io.ReadAll(resp.Body)` or `await res.arrayBuffer()` against a malicious target streaming infinite chunked zeroes OOM-kills the daemon before any content parser runs.

![Zero-TOCTOU Socket Pinning Architecture in Go and Node.js](/images/ssrf-dns-rebinding-socket-pinning.jpg)
*Figure 1: Contrasting the broken two-lookup pre-flight pattern against atomic socket pinning in Go (`DialContext` + `Dialer.Control` + `Proxy: nil`) and Node.js (custom `lookup` callback + explicit `servername` SNI + manual redirect loop + chunked stream abort).*

### Comparing Linux Outbound SSRF Defense Architectures

| Defense Tier | Enforcement Point | TOCTOU / Rebinding Immunity | IPv6 Transition Coverage | TLS SNI & `Host` Preservation | Subprocess (`curl`/`git`) Coverage | Failure Mode |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **URL String / Regex Filter** | Application parser | **None** | **None** | N/A | **None** | Bypassed by DNS, hex/octal IP, `302` |
| **Pre-Flight `LookupIP` + `http.Get`** | Pre-dial userspace | **Vulnerable** (2nd `getaddrinfo`) | Partial (misses 6to4/NAT64/Teredo) | Native | **None** | Bypassed by TTL=0 NS or `HTTP_PROXY` |
| **Pinned `DialContext` + `Dialer.Control`** | Socket `connect(2)` boundary | **Immune** (1 lookup + pre-`connect` check) | **Full** (unwraps + fails closed) | **Native** (via `ServerName` & `req.Host`) | **None** | Fail-closed inside Go/Node client |
| **Pre-Network `nftables` + eBPF `cgroup/connect`** | Ring-0 kernel `connect`/`sendmsg` | **Immune** (operates on kernel `sockaddr`) | **Full** (inspects 128-bit `user_ip6`) | Transparent (TCP/UDP layer) | **100%** (entire host/cgroup tree) | Fail-closed `-EPERM` before `SYN` |

---

## 2. Dissecting the Full IPv6 Transition-Range & Special-Purpose Smuggling Matrix

The single most dangerous assumption in Go and TypeScript network validators is trusting standard-library predicates like `netip.Addr.IsPrivate()` or checking only RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), `127/8`, and `169.254/16`.

Testing Go's `net/netip` directly exposes how many routable internal, host-local, and cloud-control-plane endpoints slip past naive checks:

```text
Address                              IsPrivate()  IsLinkLocalUnicast()  IsUnspecified()  Is4In6()  Actual Linux / Cloud Reachability
-------------------------------------------------------------------------------------------------------------------------------------
100.64.0.1                           false        false                 false            false     RFC 6598 CGNAT / Tailscale / internal mesh
100.100.100.200                      false        false                 false            false     Alibaba Cloud IMDS!
168.63.129.16                        false        false                 false            false     Azure WireServer & recursive host DNS!
0.1.2.3                              false        false                 false            false     0.0.0.0/8 (Linux routes connect(2) -> loopback!)
198.18.0.1                           false        false                 false            false     RFC 2544 internal benchmark labs
::ffff:169.254.169.254               false        true                  false            true      IPv4-mapped IMDS (v4-in-v6 dual-stack socket)
64:ff9b::169.254.169.254             false        false                 false            false     RFC 6052 NAT64 gateway -> IMDS!
64:ff9b:1::10.0.0.1                  false        false                 false            false     RFC 8215 Local-Use NAT64 -> RFC 1918!
2002:a9fe:a9fe::1                    false        false                 false            false     RFC 3056 6to4 -> 169.254.169.254!
2001:0:4136:e378:8000:63bf:5601:5601 false        false                 false            false     RFC 4380 Teredo (~0x56015601 = 169.254.169.254!)
fd00:ec2::254                        true         false                 false            false     AWS EC2 IPv6 IMDS (must stay blocked even if allowPrivate=true!)
fe80::1%eth0                         false        true                  false            false     Non-empty Zone() scope bypasses naive net.ParseIP()
```

Look closely at three critical subtleties in that table:
1. **`0.0.0.0/8` vs. `0.0.0.0`**: `Addr.IsUnspecified()` is only `true` for `0.0.0.0` exact—yet Linux treats the entire `0.0.0.0/8` ("this network", RFC 1122) specially when passed to `connect(2)`, often looping straight back to local listeners (`0.1.2.3` bypasses `IsUnspecified()`).
2. **Teredo's Bitwise Inversion (RFC 4380 §4)**: Unlike `::ffff:0:0/96` or `64:ff9b::/96`, Teredo (`2001:0000::/32`) obfuscates the client IPv4 address in the **low 32 bits (`bits 96..127`) by XORing every bit with `0xFFFFFFFF`**. Thus `169.254.169.254` (`0xA9FEA9FE`) encodes on the wire as `0x56015601` (`:5601:5601`)!
3. **Local-Use NAT64 (`64:ff9b:1::/48`, RFC 8215)**: Unlike the well-known `64:ff9b::/96` prefix where IPv4 always occupies bits `96..127`, RFC 8215 reserves `64:ff9b:1::/48` specifically for translating private RFC 1918 networks using *variable* RFC 6052 prefix lengths (`/32`, `/40`, `/48`, `/56`, `/64`, `/96`, with bits `64..71` acting as the mandatory `u` octet). Because the IPv4 byte offset depends on router configuration unknown to the client, **fail closed by rejecting the entire `64:ff9b:1::/48` prefix**.
4. **Network-Specific NAT64 Prefixes (RFC 6052 §2.2)**: Only the well-known `/96` prefix is unwrapped above. A deployment using a network-specific prefix (NSP) with a shorter length (`/48`, `/56`, `/64`) embeds the IPv4 at a different offset and evades `/96`-only checks—add your NSP to the blocked set or unwrap it by its configured length.

![IPv6 Transition-Range Bit Layouts and Kernel IMDS Containment](/images/ssrf-ipv6-smuggling-imds-kernel-gate.jpg)
*Figure 2: Exact 128-bit wire layouts for IPv4-mapped, NAT64, 6to4, and bitwise-inverted Teredo addresses paired with PID-1 early-boot DMI attestation and Ring-0 `nftables` + eBPF `cgroup/connect` enforcement.*

### Complete IPv6 Transition & Metadata Smuggling Reference

| Smuggling Vector | Prefix / Literal | Embedded IPv4 Offset | Kernel / Gateway Behavior | Required Validation Rule |
| :--- | :--- | :--- | :--- | :--- |
| **IPv4-Mapped IPv6** | `::ffff:0:0/96` | Bits `96..127` | Linux `IPV6_V6ONLY=0` routes straight to IPv4 stack | Reject outright or `Unmap()` and validate inner IPv4 |
| **IPv4-Translated (SIIT)** | `::ffff:0:0:0/96` | Bits `96..127` | Stateless IP/ICMP translation gateways (RFC 2765) | Extract low 32 bits and validate recursively |
| **IPv4-Compatible (Deprecated)** | `::/96` | Bits `96..127` | Legacy automatic tunneling (RFC 4291 §2.5.5.1) | Exclude `::` / `::1`, extract low 32 bits & validate |
| **NAT64 Well-Known** | `64:ff9b::/96` | Bits `96..127` | RFC 6052 stateless NAT64 translator | Extract low 32 bits and validate recursively |
| **NAT64 Local-Use** | `64:ff9b:1::/48` | Variable (`RFC 6052`) | RFC 8215 explicitly designated for private IPv4 mapping | **Always block `/48`** (fail closed) |
| **6to4 Tunneling** | `2002::/16` | Bits `16..47` (`hextet[1..2]`) | Encapsulates IPv6 inside IPv4 protocol 41 to target IPv4 | Extract bytes `[2..5]` and validate recursively |
| **Teredo Tunneling** | `2001:0000::/32` | Bits `96..127` **`^ 0xFFFFFFFF`** | RFC 4380 UDP-encapsulated IPv6 with inverted client IPv4 | Extract bytes `[12..15]`, XOR `0xFFFFFFFF`, validate |
| **AWS EC2 IPv6 IMDS** | `fd00:ec2::254/128` | N/A (ULA range) | EC2 Nitro IPv6 instance metadata endpoint | Block **unconditionally**, even when `AllowPrivate=true` |
| **Cloud Link-Local / Host** | `169.254/16`, `100.100.100.200`, `168.63.129.16`, `fe80::/10` | N/A | AWS/GCP/Azure/DO/OCI/Alibaba IMDS & WireServer; `%zone` scopes | Reject `%zone` literals & block all endpoints **unconditionally** |

---

## 3. Production Zero-TOCTOU HTTP Client in Go (`DialContext` Pinning + `net.Dialer.Control`)

A production Go SSRF transport enforces invariants at **four concentric rings**:
1. **URL & Hostname Normalization**: Allow only `https` (plus `http` only if explicitly opted in), reject `URL.User` credentials, trim trailing dots (`metadata.google.internal.`), and reject cloud metadata aliases (`metadata`, `metadata.google.internal`, `metadata.goog`, `instance-data`, `metadata.azure.internal`).
2. **All-Record DNS Resolution + `netip` Transition Extraction**: Inside `Transport.DialContext`, resolve once via `resolver.LookupNetIP(ctx, "ip", host)` and validate **every** returned `A`/`AAAA` record before dialing—defeating split-horizon mixed-RR poisoning.
3. **Literal Dialing + `net.Dialer.Control` Assertion**: Dial `net.JoinHostPort(ip.String(), port)` directly (never passing the hostname back into `innerDialer.DialContext`) while letting `http.Transport` preserve TLS `ServerName` (SNI) and `req.Host`. `innerDialer.Control` performs a synchronous `ValidateAddr()` check immediately before the kernel executes `connect(2)`.
4. **`Proxy: nil`, Redirect Scrubbing, and `io.LimitReader`**: Prevent `HTTP_PROXY` hijacking, validate the *initial* request's scheme and userinfo in a `RoundTripper` wrapper (`CheckRedirect` only guards hops 2..N—without it, `AllowHTTP=false` is never enforced on the first request), validate every `30x` hop inside `CheckRedirect`, strip `Authorization` / `Cookie` / `Proxy-Authorization` across origins, and bound response reads strictly.

```go
// ssrf_transport.go — Zero-TOCTOU, IPv6-transition-aware HTTP client
package ssrfguard

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

type GuardOptions struct {
	AllowHTTP        bool
	AllowPrivate     bool
	AllowLoopback    bool
	MaxRedirects     int
	MaxResponseBytes int64
	Timeout          time.Duration
	DialTimeout      time.Duration
	TLSConfig        *tls.Config
	Resolver         *net.Resolver
}

var (
	prefixIPv4Mapped  = netip.MustParsePrefix("::ffff:0:0/96")
	prefixIPv4Trans   = netip.MustParsePrefix("::ffff:0:0:0/96")
	prefixIPv4Compat  = netip.MustParsePrefix("::/96")
	prefixNAT64Well   = netip.MustParsePrefix("64:ff9b::/96")
	prefixNAT64Local  = netip.MustParsePrefix("64:ff9b:1::/48")
	prefix6to4        = netip.MustParsePrefix("2002::/16")
	prefixTeredo      = netip.MustParsePrefix("2001::/32")
	prefixAWSIMDSv6   = netip.MustParsePrefix("fd00:ec2::254/128")
	prefixAlibabaIMDS = netip.MustParsePrefix("100.100.100.200/32")
	prefixAzureWire   = netip.MustParsePrefix("168.63.129.16/32")

	// Unconditionally blocked even if AllowPrivate=true (IMDS, CGNAT, RFC 6890, special-use)
	alwaysBlockedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),       // RFC 1122 "this network" (Linux -> loopback)
		netip.MustParsePrefix("100.64.0.0/10"),   // RFC 6598 CGNAT (includes Alibaba IMDS)
		netip.MustParsePrefix("169.254.0.0/16"),  // Link-local & AWS/GCP/Azure/DO/OCI IMDS
		netip.MustParsePrefix("192.0.0.0/24"),    // RFC 6890 IETF protocol assignments
		netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1
		netip.MustParsePrefix("198.18.0.0/15"),   // RFC 2544 benchmarking
		netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
		netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
		netip.MustParsePrefix("224.0.0.0/4"),     // IPv4 multicast
		netip.MustParsePrefix("240.0.0.0/4"),     // Reserved / limited broadcast
		netip.MustParsePrefix("100::/64"),        // RFC 6666 discard-only
		netip.MustParsePrefix("2001:2::/48"),     // RFC 5180 benchmarking
		netip.MustParsePrefix("2001:db8::/32"),   // RFC 3849 documentation
		netip.MustParsePrefix("fe80::/10"),       // IPv6 link-local
		netip.MustParsePrefix("fec0::/10"),       // Deprecated site-local (RFC 3879)
		prefixAWSIMDSv6,
		prefixAlibabaIMDS,
		prefixAzureWire,
	}
)

func ValidateHostname(host string, allowLoopback bool) error {
	norm := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if norm == "" {
		return errors.New("empty hostname")
	}
	if !allowLoopback && (norm == "localhost" || strings.HasSuffix(norm, ".localhost")) {
		return fmt.Errorf("blocked loopback hostname %q", host)
	}
	switch norm {
	case "metadata", "metadata.google.internal", "metadata.goog", "instance-data", "metadata.azure.internal":
		return fmt.Errorf("blocked cloud metadata hostname %q", host)
	}
	return nil
}

func extractEmbeddedIPv4(addr netip.Addr) (netip.Addr, bool, error) {
	if !addr.Is6() {
		return netip.Addr{}, false, nil
	}
	if addr.Is4In6() || prefixIPv4Mapped.Contains(addr) {
		return addr.Unmap(), true, nil
	}
	b := addr.As16()
	switch {
	case prefixIPv4Trans.Contains(addr): // ::ffff:0:0:0/96 (RFC 2765 SIIT)
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), true, nil
	case prefixIPv4Compat.Contains(addr) && !addr.IsLoopback() && !addr.IsUnspecified(): // ::/96
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), true, nil
	case prefixNAT64Well.Contains(addr): // 64:ff9b::/96 (RFC 6052)
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), true, nil
	case prefixNAT64Local.Contains(addr): // 64:ff9b:1::/48 (RFC 8215)
		return netip.Addr{}, false, fmt.Errorf("blocked local-use NAT64 address %s", addr)
	case prefix6to4.Contains(addr): // 2002::/16 (RFC 3056)
		return netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]}), true, nil
	case prefixTeredo.Contains(addr): // 2001::/32 (RFC 4380) -> bitwise-inverted IPv4
		inv := binary.BigEndian.Uint32(b[12:16]) ^ 0xffffffff
		var out [4]byte
		binary.BigEndian.PutUint32(out[:], inv)
		return netip.AddrFrom4(out), true, nil
	}
	return netip.Addr{}, false, nil
}

func ValidateAddr(addr netip.Addr, opts GuardOptions) error {
	if !addr.IsValid() {
		return errors.New("invalid IP address")
	}
	if addr.Zone() != "" {
		return fmt.Errorf("zone-scoped IPv6 address %s is disallowed", addr)
	}
	if emb, ok, err := extractEmbeddedIPv4(addr); err != nil {
		return err
	} else if ok {
		if err := ValidateAddr(emb, opts); err != nil {
			return fmt.Errorf("transition-encapsulated %s -> %w", addr, err)
		}
		return nil
	}
	if addr.IsUnspecified() || addr.IsMulticast() ||
		addr.IsLinkLocalMulticast() || addr.IsInterfaceLocalMulticast() || addr.IsLinkLocalUnicast() {
		return fmt.Errorf("non-global address %s blocked", addr)
	}
	if !opts.AllowLoopback && addr.IsLoopback() {
		return fmt.Errorf("loopback address %s blocked", addr)
	}
	for _, p := range alwaysBlockedPrefixes {
		if p.Contains(addr) {
			return fmt.Errorf("special-purpose / IMDS address %s matched %s", addr, p)
		}
	}
	if !opts.AllowPrivate && addr.IsPrivate() {
		return fmt.Errorf("private RFC1918/ULA address %s blocked", addr)
	}
	return nil
}

func ValidateURL(raw string, opts GuardOptions) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, fmt.Errorf("invalid URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && !(opts.AllowHTTP && scheme == "http") {
		return nil, fmt.Errorf("disallowed URL scheme %q", u.Scheme)
	}
	if u.User != nil {
		return nil, errors.New("userinfo credentials in URL are disallowed")
	}
	host := u.Hostname()
	if err := ValidateHostname(host, opts.AllowLoopback); err != nil {
		return nil, err
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if err := ValidateAddr(ip, opts); err != nil {
			return nil, err
		}
	}
	return u, nil
}

// validatedTransport enforces ValidateURL on the initial request.
// CheckRedirect only runs on hops 2..N, so without this wrapper a
// client.Get("http://...") with AllowHTTP=false would still dial plaintext.
type validatedTransport struct {
	opts GuardOptions
	next http.RoundTripper
}

func (t *validatedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if _, err := ValidateURL(req.URL.String(), t.opts); err != nil {
		return nil, fmt.Errorf("request blocked: %w", err)
	}
	return t.next.RoundTrip(req)
}

func NewSafeHTTPClient(opts GuardOptions) *http.Client {
	if opts.Timeout <= 0 {
		opts.Timeout = 15 * time.Second
	}
	if opts.DialTimeout <= 0 {
		opts.DialTimeout = 5 * time.Second
	}
	if opts.MaxRedirects <= 0 {
		opts.MaxRedirects = 5
	}
	resolver := opts.Resolver
	if resolver == nil {
		resolver = net.DefaultResolver
	}

	innerDialer := &net.Dialer{
		Timeout:   opts.DialTimeout,
		KeepAlive: 30 * time.Second,
		Control: func(_ string, address string, _ syscall.RawConn) error {
			ap, err := netip.ParseAddrPort(address)
			if err != nil {
				return fmt.Errorf("dialer control: unparseable peer %q: %w", address, err)
			}
			return ValidateAddr(ap.Addr(), opts)
		},
	}

	transport := &http.Transport{
		Proxy:           nil, // Neutralize HTTP_PROXY / HTTPS_PROXY environment overrides
		TLSClientConfig: opts.TLSConfig,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("invalid dial target %q: %w", addr, err)
			}
			if err := ValidateHostname(host, opts.AllowLoopback); err != nil {
				return nil, err
			}
			if ip, err := netip.ParseAddr(host); err == nil {
				if err := ValidateAddr(ip, opts); err != nil {
					return nil, err
				}
				return innerDialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			}
			resolved, err := resolver.LookupNetIP(ctx, "ip", host)
			if err != nil || len(resolved) == 0 {
				return nil, fmt.Errorf("dns resolution failed for %q: %w", host, err)
			}
			// Reject if ANY returned RR violates policy (defeats split-horizon mixed answers)
			for _, ip := range resolved {
				if err := ValidateAddr(ip, opts); err != nil {
					return nil, fmt.Errorf("dns record for %q rejected: %w", host, err)
				}
			}
			var lastErr error
			for _, ip := range resolved {
				conn, err := innerDialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			return nil, lastErr
		},
	}

	return &http.Client{
		Timeout:   opts.Timeout,
		Transport: &validatedTransport{opts: opts, next: transport},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= opts.MaxRedirects {
				return fmt.Errorf("stopped after %d redirects", opts.MaxRedirects)
			}
			if _, err := ValidateURL(req.URL.String(), opts); err != nil {
				return fmt.Errorf("redirect blocked: %w", err)
			}
			if len(via) > 0 && !(strings.EqualFold(via[0].URL.Scheme, req.URL.Scheme) &&
				strings.EqualFold(via[0].URL.Host, req.URL.Host)) {
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
				req.Header.Del("Proxy-Authorization")
			}
			return nil
		},
	}
}

func ReadBoundedBody(r io.Reader, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = 10 * 1024 * 1024
	}
	data, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("response body exceeded %d-byte cap", maxBytes)
	}
	return data, nil
}
```

Notice why `innerDialer.Control` pairs seamlessly with `DialContext`: even if a downstream library extracts `Transport` and attempts a direct dial, `Control` inspects the exact kernel-bound peer string (`netip.ParseAddrPort(address)`) **inside `net.Dialer` immediately before `connect(2)`**—zero TOCTOU gap, zero environment proxy leakage, and zero loss of TLS SNI.

---

## 4. Socket-Pinned SSRF Defense in Node.js (Defeating Undici Double-Lookup & Non-Canonical Parsers)

Node.js applications face two extra pitfalls compared to Go:

1. **WHATWG URL Normalization vs. Raw String Matchers**: `new URL("http://0177.0.0.1/")`, `new URL("http://2130706433/")`, `new URL("http://0x7f.1/")`, and `new URL("http://127.1/")` all canonicalize `.hostname` to `"127.0.0.1"`, whereas checking raw user strings *before* `new URL()` misses octal/decimal/hex IPv4 aliases completely. Conversely, bracketed IPv6 literals retain `[...]` in `.hostname`, and scoped addresses (`[fe80::1%eth0]`) cause `new URL()` to throw `TypeError` in modern runtimes—so you must normalize with `new URL()` *first* and still guard against `%zone` scopes and trailing dots.
2. **`fetch()` / `undici` Internal Resolution**: Calling `dns.lookup()` manually and then calling global `fetch(url)` still performs a second asynchronous `getaddrinfo()` inside `undici`'s connector pool. Instead, resolve **once** via `dns.lookup(host, { all: true, verbatim: true })`, validate every returned IP, and pin the validated record inside `http.request` / `https.request` via a custom **`lookup` callback** while passing **`servername: host`** explicitly for TLS SNI and managing redirects manually:

```javascript
// ssrf-fetch.mjs — Pinned lookup + IPv6 transition extractor + stream cap
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata.azure.internal",
]);

function expandIPv6(ip) {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!net.isIPv6(clean) || clean.includes("%")) return null;
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  const parseSide = (s) => {
    if (!s) return [];
    const parts = s.split(":");
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.includes(".") && i === parts.length - 1) {
        const oct = p.split(".").map(Number);
        if (oct.length !== 4 || oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push(((oct[0] << 8) | oct[1]) >>> 0, ((oct[2] << 8) | oct[3]) >>> 0);
      } else {
        const v = Number.parseInt(p, 16);
        if (!Number.isFinite(v) || v < 0 || v > 0xffff) return null;
        out.push(v);
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  return missing >= 1 ? [...left, ...new Array(missing).fill(0), ...right] : null;
}

const u32ToV4 = (u) =>
  `${(u >>> 24) & 0xff}.${(u >>> 16) & 0xff}.${(u >>> 8) & 0xff}.${u & 0xff}`;

export function isBlockedIP(ip, { allowPrivate = false, allowLoopback = false } = {}) {
  const raw = ip.trim().replace(/^\[|\]$/g, "");
  if (raw.includes("%")) return `zone-scoped address blocked: ${raw}`;

  const fam = net.isIP(raw);
  if (fam === 4) {
    const [a, b, c, d] = raw.split(".").map(Number);
    const u = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
    if (a === 0) return "0.0.0.0/8 this-network";
    if (a === 169 && b === 254) return "169.254.0.0/16 link-local/IMDS";
    if (u === 0x646464c8) return "100.100.100.200 Alibaba IMDS";
    if (u === 0xa83f8110) return "168.63.129.16 Azure WireServer";
    if (a === 100 && b >= 64 && b <= 127) return "100.64.0.0/10 CGNAT";
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return "RFC 6890 / TEST-NET-1";
    if (a === 198 && (b === 18 || b === 19)) return "198.18.0.0/15 benchmark";
    if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return "TEST-NET-2/3";
    if (a >= 224) return "multicast/reserved";
    if (!allowLoopback && a === 127) return "127.0.0.0/8 loopback";
    if (!allowPrivate && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) {
      return "RFC 1918 private";
    }
    return null;
  }

  if (fam !== 6) return `invalid IP literal: ${ip}`;
  const h = expandIPv6(raw);
  if (!h) return `malformed IPv6: ${ip}`;

  if (h.every((x) => x === 0)) return ":: unspecified";
  if (!allowLoopback && h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return "::1 loopback";
  if ((h[0] & 0xff00) === 0xff00) return "ff00::/8 multicast";
  if ((h[0] & 0xffc0) === 0xfe80) return "fe80::/10 link-local";
  if ((h[0] & 0xffc0) === 0xfec0) return "fec0::/10 deprecated site-local";
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return "100::/64 discard";
  if (h[0] === 0x2001 && h[1] === 0x0db8) return "2001:db8::/32 documentation";
  if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 &&
      h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254) {
    return "fd00:ec2::254 AWS IPv6 IMDS";
  }

  let embedded = null;
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    embedded = u32ToV4(((h[6] << 16) | h[7]) >>> 0); // ::ffff:0:0/96
  } else if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    embedded = u32ToV4(((h[6] << 16) | h[7]) >>> 0); // ::ffff:0:0:0/96 SIIT
  } else if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    embedded = u32ToV4(((h[6] << 16) | h[7]) >>> 0); // ::/96 IPv4-compatible
  } else if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    embedded = u32ToV4(((h[6] << 16) | h[7]) >>> 0); // 64:ff9b::/96 NAT64
  } else if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) {
    return "64:ff9b:1::/48 local-use NAT64";
  } else if (h[0] === 0x2002) {
    embedded = u32ToV4(((h[1] << 16) | h[2]) >>> 0); // 2002::/16 6to4
  } else if (h[0] === 0x2001 && h[1] === 0x0000) {
    embedded = u32ToV4((((h[6] ^ 0xffff) << 16) | (h[7] ^ 0xffff)) >>> 0); // 2001::/32 Teredo
  }

  if (embedded) {
    const inner = isBlockedIP(embedded, { allowPrivate, allowLoopback });
    if (inner) return `embedded IPv4 (${embedded}): ${inner}`;
  }
  if (!allowPrivate && (h[0] & 0xfe00) === 0xfc00) return "fc00::/7 IPv6 ULA";
  return null;
}

export async function safeFetch(rawUrl, opts = {}) {
  const maxRedirects = opts.maxRedirects ?? 5;
  const maxBytes = opts.maxResponseBytes ?? 10 * 1024 * 1024;
  let current = new URL(rawUrl);
  const initialOrigin = current.origin;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (current.protocol !== "https:" && !(opts.allowHttp && current.protocol === "http:")) {
      throw new Error(`Disallowed scheme: ${current.protocol}`);
    }
    if (current.username || current.password) throw new Error("URL credentials disallowed");

    const host = current.hostname.replace(/\.+$/, "").toLowerCase();
    if (METADATA_HOSTS.has(host) || (!opts.allowLoopback && (host === "localhost" || host.endsWith(".localhost")))) {
      throw new Error(`Blocked hostname: ${host}`);
    }

    const stripped = host.replace(/^\[|\]$/g, "");
    let records;
    if (net.isIP(stripped) || stripped.includes("%")) {
      const reason = isBlockedIP(stripped, opts);
      if (reason) throw new Error(`Blocked IP literal (${reason})`);
      records = [{ address: stripped, family: net.isIP(stripped) }];
    } else {
      records = await (opts.lookup || dns.lookup)(host, { all: true, verbatim: true });
      if (!records.length) throw new Error(`DNS returned zero records for ${host}`);
      for (const r of records) {
        const reason = isBlockedIP(r.address, opts);
        if (reason) throw new Error(`Blocked DNS answer ${r.address} (${reason})`);
      }
    }

    const chosen = records[0];
    const pinnedLookup = (_h, lOpts, cb) => {
      if (typeof lOpts === "function") return lOpts(null, chosen.address, chosen.family);
      if (lOpts?.all) return cb(null, [chosen]);
      return cb(null, chosen.address, chosen.family);
    };

    const transport = current.protocol === "https:" ? https : http;
    const res = await new Promise((resolve, reject) => {
      let settled = false;
      let req;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        if (req && !req.destroyed) req.destroy();
        reject(err);
      };

      const reqHeaders = { ...(opts.headers || {}) };
      if (current.origin !== initialOrigin) {
        delete reqHeaders.authorization;
        delete reqHeaders.Authorization;
        delete reqHeaders.cookie;
        delete reqHeaders.Cookie;
      }
      req = transport.request(
        {
          protocol: current.protocol,
          hostname: host,
          port: current.port || (current.protocol === "https:" ? 443 : 80),
          path: `${current.pathname}${current.search}`,
          method: opts.method || "GET",
          headers: reqHeaders,
          servername: host, // Preserve SNI while socket dials pinned address
          lookup: pinnedLookup,
          timeout: opts.timeoutMs ?? 15000,
        },
        (msg) => {
          const declared = Number(msg.headers["content-length"]);
          if (Number.isFinite(declared) && declared > maxBytes) {
            fail(new Error(`Response exceeded ${maxBytes} byte limit`));
            return;
          }
          const chunks = [];
          let total = 0;
          msg.on("data", (chunk) => {
            if (settled) return;
            total += chunk.length;
            if (total > maxBytes) {
              fail(new Error(`Response exceeded ${maxBytes} byte limit`));
              return;
            }
            chunks.push(chunk);
          });
          msg.on("end", () => {
            if (settled) return;
            settled = true;
            resolve({ status: msg.statusCode, headers: msg.headers, body: Buffer.concat(chunks) });
          });
          msg.on("aborted", () => fail(new Error("Response aborted before completion")));
          msg.on("error", fail);
        }
      );
      req.on("error", fail);
      req.on("timeout", () => fail(new Error("Request timeout")));
      req.end();
    });

    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      current = new URL(res.headers.location, current);
      continue;
    }
    return res;
  }
  throw new Error(`Exceeded maxRedirects (${maxRedirects})`);
}
```

Watch **two subtle Node.js pitfalls** in that handler:
- **Callback signature drift in `pinnedLookup`**: Node's `net.Socket.connect` invokes `lookup(hostname, options, cb)` with `{ all: true }` on modern `autoSelectFamily` paths (expecting an array of `{ address, family }`), *or* with `{ all: false }` / callback-as-2nd-arg on legacy paths. Handling both signatures guarantees `net.connect` never re-queries `getaddrinfo()`.
- **`IncomingMessage` `'end'`-after-`destroy()` race**: If an oversized payload and TCP `FIN` arrive together in one socket read, calling `req.destroy(err)` alone inside `msg.on("data")` schedules `req`'s error on the next tick while `IncomingMessage` can still fire `"end"` synchronously with an empty `chunks` buffer—silently resolving `200 OK` with zero bytes! Guarding settlement synchronously via `settled` + `fail(err)` closes that race completely.

---

## 5. Closing the Pre-Firewall Boot Window: PID-1 Cloud IMDS Gating & Pre-Network Netlink `nftables`

Outbound SSRF is usually framed as an unprivileged web-app vulnerability—until you inspect minimal Linux appliance images where a custom **`PID 1`** Go binary configures NICs, parses `cloud-init`, and bootstraps SSH keys before systemd or Kubernetes even starts.

Consider the **inverted IMDS failure mode** on bare metal or an untrusted VLAN:
- If `PID 1` unconditionally probes `http://169.254.169.254/latest/meta-data/public-keys/` when a kernel command line omits an explicit cloud data source, any rogue host on the Layer-2 broadcast domain can answer the ARP request for `169.254.169.254` and feed forged SSH keys, bootstrap commands, or root credentials straight into `PID 1`.
- Furthermore, if `PID 1` brings interfaces `IFF_UP` and fires DHCP/bootstrap daemons *before* pushing a baseline firewall policy over `NETLINK_NETFILTER`, there is a multi-second race window where local services can leak packets or query link-local metadata unguarded.

Harden early-boot Linux nodes with three strict contracts:
1. **Arm baseline fail-closed `nftables` via `NETLINK_NETFILTER` before `IFF_UP`**: Install the baseline policy—default-drop ingress plus the IMDS egress drops (the `output` chain in §6)—immediately inside `PID 1` prior to setting any link `IFF_UP`.
2. **Fail-Closed IMDS Gating (Explicit Opt-In + Hypervisor Attestation)**: Never probe `169.254.169.254` unless **both** an explicit boot flag (`imds=on` in `/proc/cmdline` or sealed boot config) **and** a verified virtualized hypervisor DMI/SMBIOS or `CPUID 0x40000000` signature are present.
3. **Force `IP_TTL = 1` + IMDSv2 Session Token**: When probing legitimately, set `setsockopt(fd, IPPROTO_IP, IP_TTL, 1)` inside `net.Dialer.Control` so the kernel drops any probe routed past the local hypervisor L2 hop, require an IMDSv2 `PUT /latest/api/token` exchange (`IMDSv2Get` below) with `X-aws-ec2-metadata-token-ttl-seconds`, disable redirects, and cap response size.

```go
// pid1_imds_gate.go — Early-boot DMI hypervisor verification + IP_TTL=1 IMDSv2 probe
package bootgate

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"syscall"
	"time"
)

func hasHypervisorDMI() bool {
	dmiPaths := []string{
		"/sys/class/dmi/id/sys_vendor",
		"/sys/class/dmi/id/product_name",
		"/sys/class/dmi/id/bios_vendor",
		"/sys/hypervisor/uuid",
	}
	markers := []string{"amazon", "ec2", "google", "gce", "microsoft corporation", "qemu", "kvm", "digitalocean", "oracle"}
	for _, p := range dmiPaths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		val := strings.ToLower(strings.TrimSpace(string(raw)))
		if p == "/sys/hypervisor/uuid" && len(val) >= 3 && strings.HasPrefix(val, "ec2") {
			return true
		}
		for _, m := range markers {
			if strings.Contains(val, m) {
				return true
			}
		}
	}
	return false
}

func NewIMDSv2Client(explicitOptIn bool) (*http.Client, error) {
	if !explicitOptIn {
		return nil, errors.New("IMDS probing disabled: explicit boot opt-in missing")
	}
	if !hasHypervisorDMI() {
		return nil, errors.New("IMDS probing refused: bare-metal / unverified hypervisor DMI")
	}
	dialer := &net.Dialer{
		Timeout: 1500 * time.Millisecond,
		Control: func(network, _ string, c syscall.RawConn) error {
			var sockErr error
			if err := c.Control(func(fd uintptr) {
				if strings.HasPrefix(network, "tcp4") || network == "tcp" {
					// Lock IPv4 TTL=1 so metadata requests can never cross an L3 router hop
					sockErr = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_IP, syscall.IP_TTL, 1)
				}
			}); err != nil {
				return err
			}
			return sockErr
		},
	}
	return &http.Client{
		Timeout: 3 * time.Second,
		Transport: &http.Transport{
			Proxy:       nil,
			DialContext: dialer.DialContext,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse // Never follow redirects from IMDS
		},
	}, nil
}

// IMDSv2Get performs a token-authenticated metadata read: PUT a session token,
// then GET the path with X-aws-ec2-metadata-token. Never call the client
// directly—a bare GET is an IMDSv1 request and is refused when the instance
// enforces IMDSv2-only.
func IMDSv2Get(ctx context.Context, client *http.Client, path string) ([]byte, error) {
	tokenReq, err := http.NewRequestWithContext(ctx, http.MethodPut, "http://169.254.169.254/latest/api/token", nil)
	if err != nil {
		return nil, err
	}
	tokenReq.Header.Set("X-aws-ec2-metadata-token-ttl-seconds", "21600")
	tokenResp, err := client.Do(tokenReq)
	if err != nil {
		return nil, fmt.Errorf("IMDSv2 token request failed: %w", err)
	}
	defer tokenResp.Body.Close()
	if tokenResp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("IMDSv2 token request returned %s", tokenResp.Status)
	}
	token, err := io.ReadAll(io.LimitReader(tokenResp.Body, 1024))
	if err != nil {
		return nil, err
	}
	getReq, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://169.254.169.254"+path, nil)
	if err != nil {
		return nil, err
	}
	getReq.Header.Set("X-aws-ec2-metadata-token", string(token))
	resp, err := client.Do(getReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("IMDSv2 GET %s returned %s", path, resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024+1))
	if err != nil {
		return nil, err
	}
	if len(body) > 1024*1024 {
		return nil, errors.New("IMDSv2 response exceeded 1MiB cap")
	}
	return body, nil
}
```

And remember: on Linux appliances booting bare metal behind L2-adjacent switches, keep `imds=off` by default so an attacker on the management VLAN can never spoof `169.254.169.254` during `PID 1` initialization.

---

## 6. Kernel-Level Zero-Bypass Egress Walls (`nftables` + eBPF `cgroup/connect`)

Application HTTP transports cannot stop a shell script, `curl`, `git clone`, `helm`, or a headless scanner subprocess from calling `connect(2)` directly. To seal the entire host—including multi-tenant containers and local worker daemons—enforce the exact same metadata and transition-range invariants inside the Linux kernel.

### Layer 1: Dual-Stack `nftables` `output` Policy (`meta skuid` + `socket cgroupv2`)

An `inet` output chain evaluates both IPv4 and IPv6 egress before packets leave the box, scoping exceptions tightly to root or a dedicated cloud-agent UID while rate-limiting kernel audit logs so an attacker spamming `connect()` cannot flood `journald`:

```nft
#!/usr/sbin/nft -f
# /etc/nftables.d/imds-egress-guard.nft

table inet imds_egress_guard {
    set blocked_v4_imds {
        type ipv4_addr
        flags interval
        elements = {
            169.254.0.0/16,     # Link-local / AWS, GCP, Azure, DO, OCI IMDS + ECS
            100.100.100.200,    # Alibaba Cloud IMDS
            168.63.129.16,      # Azure WireServer / Host DNS
            0.0.0.0/8           # RFC 1122 "this network"
        }
    }

    set blocked_v6_imds {
        type ipv6_addr
        flags interval
        elements = {
            fd00:ec2::254,      # AWS EC2 IPv6 IMDS
            fe80::/10,          # Link-local (note: guard neighbor/RA on iface chains if needed)
            64:ff9b::/96,       # NAT64 well-known
            64:ff9b:1::/48,     # NAT64 local-use
            2002::/16,          # 6to4
            2001::/32           # Teredo
        }
    }

    chain output {
        type filter hook output priority 0; policy accept;

        # Allow host-managed IMDS client UID or root if explicitly required;
        # always block workload UIDs and Kubernetes pod cgroups!
        meta skuid != 0 ip daddr @blocked_v4_imds limit rate 5/second \
            log prefix "IMDS_EGRESS_DROP_V4: " flags all
        meta skuid != 0 ip daddr @blocked_v4_imds counter reject with icmp port-unreachable

        meta skuid != 0 ip6 daddr { fd00:ec2::254, 64:ff9b::/96, 64:ff9b:1::/48, 2002::/16, 2001::/32 } \
            limit rate 5/second log prefix "IMDS_EGRESS_DROP_V6: " flags all
        meta skuid != 0 ip6 daddr { fd00:ec2::254, 64:ff9b::/96, 64:ff9b:1::/48, 2002::/16, 2001::/32 } \
            counter reject with icmpv6 port-unreachable

        # Explicitly isolate Kubernetes pod slice even for UID-0 containers without net_raw
        socket cgroupv2 level 1 "kubepods.slice" ip daddr @blocked_v4_imds counter drop
        socket cgroupv2 level 1 "kubepods.slice" ip6 daddr @blocked_v6_imds counter drop
    }
}
```

*(Operational nuance: keep `fe80::/10` carefully scoped when attaching host-wide `output` rules—never drop ICMPv6 Neighbor Solicitation/Router Solicitation (`icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit }`) on host interfaces, or you will break SLAAC and IPv6 NDP! The `kubepods.slice` rule above drops all protocols to the set, which is safe only because pods do not perform NDP (CNI assigns their addresses statically) and host interfaces are untouched. If a workload does need NDP, restrict that rule with `meta l4proto { tcp, udp }` instead.)*

### Layer 2: eBPF `BPF_PROG_TYPE_CGROUP_SOCK_ADDR` (`cgroup/connect4`, `connect6`, `sendmsg4`, `sendmsg6`)

To intercept **before a TCP `SYN` or UDP datagram is even allocated**—and extract embedded IPv4 bytes inside `::ffff:0:0/96`, `64:ff9b::/96`, `2002::/16`, and bitwise-inverted `2001::/32` Teredo targets directly in syscall process context—attach a `BPF_PROG_TYPE_CGROUP_SOCK_ADDR` program to the target `cgroup v2` hierarchy:

```c
// ssrf_cgroup_guard.c — Ring-0 cgroup socket-address gate against IMDS & IPv6 smuggling
#include <stddef.h>
#include <linux/bpf.h>
#include <linux/in.h>
#include <linux/in6.h>
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_endian.h>

#ifndef AF_INET
#define AF_INET 2
#endif
#ifndef AF_INET6
#define AF_INET6 10
#endif

char LICENSE[] SEC("license") = "Dual BSD/GPL";

struct deny_event {
    __u64 cgroup_id;
    __u32 uid;
    __u32 family;
    __u32 dst_ip4;
    __u32 dst_ip6[4];
    __u16 dst_port;
    __u16 hook;
};

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 256);
    __type(key, __u32);
    __type(value, __u8);
} allowed_imds_uids SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_RINGBUF);
    __uint(max_entries, 1 << 16);
} deny_events SEC(".maps");

static __always_inline int is_uid_allowlisted(__u32 uid)
{
    __u8 *val = bpf_map_lookup_elem(&allowed_imds_uids, &uid);
    return val && (*val == 1);
}

static __always_inline int is_blocked_ipv4(__u32 host_ip)
{
    /* 169.254.0.0/16 — link-local & AWS/GCP/Azure/DO/OCI IMDS */
    if ((host_ip & 0xFFFF0000U) == 0xA9FE0000U)
        return 1;
    /* 100.100.100.200/32 — Alibaba Cloud IMDS */
    if (host_ip == 0x646464C8U)
        return 1;
    /* 168.63.129.16/32 — Azure WireServer / host DNS */
    if (host_ip == 0xA83F8110U)
        return 1;
    /* 0.0.0.0/8 — RFC 1122 "this network" (Linux routes to loopback) */
    if ((host_ip & 0xFF000000U) == 0x00000000U)
        return 1;
    return 0;
}

static __always_inline void emit_deny(const struct bpf_sock_addr *ctx, __u16 hook,
                                      __u32 family, __u32 ip4, const __u32 ip6[4])
{
    struct deny_event *ev = bpf_ringbuf_reserve(&deny_events, sizeof(*ev), 0);
    if (!ev)
        return;
    // Safe here: cgroup/connect* and cgroup/sendmsg* execute synchronously in process context
    ev->cgroup_id = bpf_get_current_cgroup_id();
    ev->uid = (__u32)bpf_get_current_uid_gid();
    ev->family = family;
    ev->dst_ip4 = ip4;
    if (ip6) {
        ev->dst_ip6[0] = ip6[0];
        ev->dst_ip6[1] = ip6[1];
        ev->dst_ip6[2] = ip6[2];
        ev->dst_ip6[3] = ip6[3];
    } else {
        ev->dst_ip6[0] = ev->dst_ip6[1] = ev->dst_ip6[2] = ev->dst_ip6[3] = 0;
    }
    ev->dst_port = bpf_ntohs((__u16)ctx->user_port);
    ev->hook = hook;
    bpf_ringbuf_submit(ev, 0);
}

static __always_inline int check_v4(struct bpf_sock_addr *ctx, __u16 hook)
{
    __u32 uid = (__u32)bpf_get_current_uid_gid();
    __u32 ip = bpf_ntohl(ctx->user_ip4);
    if (is_blocked_ipv4(ip) && !is_uid_allowlisted(uid)) {
        emit_deny(ctx, hook, AF_INET, ip, NULL);
        return 0; /* 0 = DENY (-EPERM) in CGROUP_SOCK_ADDR */
    }
    return 1;     /* 1 = ALLOW */
}

static __always_inline int check_v6(struct bpf_sock_addr *ctx, __u16 hook)
{
    __u32 uid = (__u32)bpf_get_current_uid_gid();
    __u32 w0 = bpf_ntohl(ctx->user_ip6[0]);
    __u32 w1 = bpf_ntohl(ctx->user_ip6[1]);
    __u32 w2 = bpf_ntohl(ctx->user_ip6[2]);
    __u32 w3 = bpf_ntohl(ctx->user_ip6[3]);
    __u32 raw6[4] = { w0, w1, w2, w3 };

    int blocked = 0;

    /* fe80::/10 link-local */
    if ((w0 & 0xFFC00000U) == 0xFE800000U)
        blocked = 1;
    /* fd00:ec2::254/128 AWS IPv6 IMDS */
    else if (w0 == 0xFD000EC2U && w1 == 0U && w2 == 0U && w3 == 0x00000254U)
        blocked = 1;
    /* ::ffff:0:0/96 IPv4-mapped IPv6 */
    else if (w0 == 0U && w1 == 0U && w2 == 0x0000FFFFU)
        blocked = is_blocked_ipv4(w3);
    /* ::ffff:0:0:0/96 IPv4-translated (SIIT, RFC 2765 §2.1: 0::ffff:0:a.b.c.d) */
    else if (w0 == 0U && w1 == 0U && w2 == 0xFFFF0000U)
        blocked = is_blocked_ipv4(w3);
    /* ::/96 IPv4-compatible (deprecated, RFC 4291 §2.5.5.1) — exclude :: and ::1 */
    else if (w0 == 0U && w1 == 0U && w2 == 0U && w3 != 0U && w3 != 0x00000001U)
        blocked = is_blocked_ipv4(w3);
    /* 64:ff9b::/96 NAT64 well-known prefix */
    else if (w0 == 0x0064FF9BU && w1 == 0U && w2 == 0U)
        blocked = is_blocked_ipv4(w3);
    /* 64:ff9b:1::/48 NAT64 local-use prefix (fail closed) */
    else if (w0 == 0x0064FF9BU && (w1 & 0xFFFF0000U) == 0x00010000U)
        blocked = 1;
    /* 2002::/16 6to4 (bits 16..47 carry IPv4 across w0[15:0] and w1[31:16]) */
    else if ((w0 & 0xFFFF0000U) == 0x20020000U) {
        __u32 v4 = ((w0 & 0x0000FFFFU) << 16) | ((w1 & 0xFFFF0000U) >> 16);
        blocked = is_blocked_ipv4(v4);
    }
    /* 2001:0000::/32 Teredo (w3 holds bitwise-inverted client IPv4) */
    else if (w0 == 0x20010000U)
        blocked = is_blocked_ipv4(w3 ^ 0xFFFFFFFFU);

    if (blocked && !is_uid_allowlisted(uid)) {
        emit_deny(ctx, hook, AF_INET6, 0, raw6);
        return 0; /* -EPERM */
    }
    return 1;
}

SEC("cgroup/connect4")
int guard_connect4(struct bpf_sock_addr *ctx) { return check_v4(ctx, 4); }

SEC("cgroup/connect6")
int guard_connect6(struct bpf_sock_addr *ctx) { return check_v6(ctx, 6); }

SEC("cgroup/sendmsg4")
int guard_sendmsg4(struct bpf_sock_addr *ctx) { return check_v4(ctx, 14); }

SEC("cgroup/sendmsg6")
int guard_sendmsg6(struct bpf_sock_addr *ctx) { return check_v6(ctx, 16); }
```

Compiling with Clang `-mcpu=v3` produces zero host-header pollution and clean BPF bytecode:

```bash
clang -O2 -g -target bpf -mcpu=v3 -Wall -Werror -c ssrf_cgroup_guard.c -o ssrf_cgroup_guard.o
llvm-objdump -S --no-show-raw-insn ssrf_cgroup_guard.o | grep -A 8 '<guard_connect4>'
```

Pay close attention to **two subtle Ring-0 details** here:
1. **Return ABI Inversion**: Unlike `BPF_PROG_TYPE_LSM` hooks (which return `0` to allow and `-EPERM` to deny), `BPF_PROG_TYPE_CGROUP_SOCK_ADDR` (`cgroup/connect*` and `cgroup/sendmsg*`) enforces **`1` = ALLOW** and **`0` = DENY (`-EPERM`)**! Returning negative error codes fails verifier exit-range checks (`[0, 1]`).
2. **Always hook `sendmsg4` and `sendmsg6` alongside `connect4` and `connect6`**: Unconnected UDP sockets (e.g., DNS exfiltration or raw `sendto()` probes toward `168.63.129.16:53` or Teredo relays) never call `connect(2)`—they pass their target directly to `sendmsg(2)` / `sendto(2)`. Note also that blocking `fe80::/10` inside `cgroup/connect6` and `cgroup/sendmsg6` safely blocks L4 application sockets without touching kernel-generated ICMPv6 Neighbor Discovery packets (`ndisc_send_skb`), avoiding the `nftables` NDP pitfall.

---

## 7. Automated Verification Suite & Production Failure-Mode Matrix

Do not rely on manual spot checks. Wire this negative-vector test suite into CI across both Go (`go test -race ./...`) and Node.js:

```bash
# Minimal negative-vector matrix every SSRF test suite must assert rejects:
127.0.0.1
0.0.0.0
0.1.2.3
0177.0.0.1                            # Octal loopback (parser differential)
2130706433                            # Decimal integer loopback
100.64.0.1                            # CGNAT (netip.Addr.IsPrivate() == false!)
100.100.100.200                       # Alibaba IMDS
168.63.129.16                         # Azure WireServer
169.254.169.254                       # AWS/GCP/Azure/DO/OCI IMDS
::ffff:169.254.169.254                # IPv4-mapped IMDS
::ffff:0:a9fe:a9fe                    # SIIT IPv4-translated IMDS
::a9fe:a9fe                           # Deprecated IPv4-compatible IMDS
64:ff9b::a9fe:a9fe                    # NAT64 well-known -> IMDS
64:ff9b:1::10.0.0.1                   # NAT64 local-use (RFC 8215)
2002:a9fe:a9fe::1                     # 6to4 -> IMDS
2001:0:4136:e378:8000:63bf:5601:5601  # Teredo (~0x56015601 = 169.254.169.254)
fd00:ec2::254                         # AWS IPv6 IMDS (must fail even if allowPrivate=true)
fe80::1%eth0                          # Zone-scoped link-local
http://metadata.google.internal./     # Trailing-dot metadata alias
http://split-horizon.example/         # DNS returns [93.184.216.34, 169.254.169.254]
http://public.example/                # Returns 302 Location: http://169.254.169.254/
HTTP_PROXY=http://127.0.0.1:8080      # Environment proxy hijack attempt
```

### Complete Production Failure-Mode & Remediation Matrix

| Attack / Failure Domain | Symptom / Bypass Mechanism | Exact Root Cause | Production Remediation | Automated Verification |
| :--- | :--- | :--- | :--- | :--- |
| **DNS Rebinding TOCTOU** | TTL=0 domain passes pre-flight check, connects to `169.254.169.254` | Two separate `getaddrinfo()` calls between validation and `connect(2)` | Single resolution inside pinned `DialContext` / custom `lookup` + `Dialer.Control` | Mock TTL=0 / split-horizon resolver returning `[public, loopback]` |
| **Split-Horizon Mixed RR** | Client falls back to `10.0.0.5` after public `A` record times out | Validator checked only `addrs[0]` instead of all `A`/`AAAA` records | Fail closed if **any** returned record matches blocked ranges | Return `[93.184.216.34, 127.0.0.1]` and assert dial rejection |
| **IPv6 Transition Smuggling** | `2001:0:...:5601:5601` or `64:ff9b::a9fe:a9fe` reaches IMDS | Naive CIDR checks skip `6to4`, `NAT64`, `SIIT`, and XOR-inverted `Teredo` | Extract embedded 32-bit IPv4 (XOR `0xffffffff` for Teredo), block `64:ff9b:1::/48` | Unit-test every RFC 4291/2765/6052/8215/3056/4380 vector |
| **Cloud `IsPrivate()` Blind Spots** | `100.100.100.200`, `168.63.129.16`, `0.1.2.3`, `fd00:ec2::254` allowed | `netip.Addr.IsPrivate()` only covers RFC 1918 + IPv6 ULA; `AllowPrivate` leaks `fd00:ec2::254` | Explicit `alwaysBlockedPrefixes` checked *before* `AllowPrivate` branch | Assert `ValidateAddr(ip, {AllowPrivate: true})` still rejects IMDS |
| **`HTTP_PROXY` & `302` Pivots** | Outbound call routes to local proxy or follows `302` + leaks `Authorization` | `http.ProxyFromEnvironment` + default follower preserves headers on same-domain/subdomain hops (strips them cross-domain) | Set `Proxy: nil`; validate every `Location` in `CheckRedirect`; strip auth cross-origin | Set `t.Setenv("HTTP_PROXY", srv.URL)` + `302 -> 169.254.169.254` |
| **Parser & Streaming DoS** | `0177.0.0.1` bypasses regex; 2GB chunked stream triggers OOM kill | Pre-parse string matching; unbounded `io.ReadAll(resp.Body)` | Validate post-`url.Parse()` + `netip.ParseAddr`; wrap body in `io.LimitReader(r, max+1)` | Feed `2*maxBytes` stream and assert early abort |
| **Early-Boot `PID 1` IMDS Spoofing** | Rogue host on bare-metal L2 VLAN injects root keys via forged `169.254.169.254` | Unconditional `PID 1` cloud-init probe before firewall & hypervisor verification | Load Netlink `nftables` before `IFF_UP`; require boot opt-in + DMI check + `IP_TTL=1` | Boot test on bare-metal DMI fixture asserting zero IMDS syscalls |
| **Subprocess / Raw-Socket Bypass** | `curl`, `git`, `helm`, or scanners ignore app HTTP client | App transport only governs in-process Go/Node HTTP calls | Host `nftables` `output` + eBPF `cgroup/connect{4,6}` & `sendmsg{4,6}` (`0` = `-EPERM`) | `BPF_PROG_TEST_RUN` + cgroup namespace test expecting `-EPERM` |

---

## Closing Thought

URL validation is not an SSRF boundary—the **kernel `connect(2)` and `sendmsg(2)` syscalls** are. When your Go and Node.js clients resolve DNS once, unwrap every IPv6 transition encapsulation down to Teredo's bitwise-inverted tail, bind sockets through `Dialer.Control` or a pinned `lookup` with `Proxy: nil`, gate `PID 1` metadata probing behind hypervisor attestation and `IP_TTL = 1`, and enforce the same prefix table inside `nftables` and eBPF `cgroup/connect*` programs, SSRF stops being an endless game of parser whack-a-mole and becomes a verifiable systems invariant.
