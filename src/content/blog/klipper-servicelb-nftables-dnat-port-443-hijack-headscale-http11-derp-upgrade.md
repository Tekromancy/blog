---
title: "Phantom Port 443 and Silent DERP Drops: Debugging Klipper ServiceLB nftables DNAT Hijacks and HTTP/1.1 Upgrade: DERP Failures on Bare-Metal K3s"
description: "How a Klipper ServiceLB hostPort claim silently steals TCP 443 ahead of host HAProxy via PREROUTING DNAT, why a healthy Headscale control plane can mask a broken HTTP/1.1 101 DERP upgrade, and how to validate relay frames end-to-end in Go."
pubDate: "2026-12-15"
updatedDate: "2026-12-15"
heroImage: "68.jpg"
tags: ["linux", "nftables", "kubernetes", "k3s", "haproxy", "wireguard", "headscale", "networking"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

You run `ss -tlnp | grep :443` on a bare-metal edge hypervisor running both HAProxy (`127.0.0.1:8443` Caddy/Headscale backend for `mesh.example.net`) and a co-located K3s cluster (`ingress-nginx-controller`). The kernel prints cleanly:

```text
LISTEN 0 4096 0.0.0.0:443 0.0.0.0:* users:(("haproxy",pid=1234,fd=9))
```

HAProxy owns TCP `:443`, `haproxy -c` passes cleanly, and Caddy's ACME TLS endpoint (`127.0.0.1:8443`) serves valid Let's Encrypt certificates when tested locally. Yet every external request to `https://mesh.example.net/health` or `GET /derp` fails TLS validation with **`CN=ingress.local`**—without a single byte ever appearing in HAProxy's access logs.

Worse still, once you reclaim port `443` and bring `https://mesh.example.net` online, an enrolled remote overlay node (`agent-01`, `100.64.0.42`) sits cleanly inside `headscale` ACL groups, polls its Noise-encrypted map, passes `/derp/latency-check` (`200 OK`), sees every subnet route (`192.168.50.0/24`), and then **silently drops every peer TCP connection** after a few seconds while `magicsock` logs:

```text
magicsock: derp-999 does not know about peer [xXxXx], removing route
```

Here is the Netfilter packet-path reality behind phantom port-443 interception, the RFC 9113 HTTP/2 vs. HTTP/1.1 `101 Switching Protocols` incompatibility inside Tailscale/Headscale DERP, and a race-tested Go verification harness to catch both bugs before deploy.

---

## 1. The Phantom Port 443: Why `ss -tlnp` Says HAProxy Owns `:443` While Klipper Steals Every Packet

In Linux networking, listening on a host socket (`ss -tlnp`) only matters **if packets survive routing and Netfilter until `NF_INET_LOCAL_IN` (`sk_lookup`)**.

By default, K3s ships **Klipper ServiceLB**, which schedules `svclb-*` DaemonSet pods onto nodes whenever any `Service` uses `type: LoadBalancer` (such as a Helm-installed `ingress-nginx-controller`). Each `svclb-*` pod declares the Service port as a **`hostPort`** and runs an entry script that installs iptables DNAT rules forwarding to the Service **ClusterIP**. The Kubernetes scheduler arbitrates `hostPort` claims between pods — it knows nothing about sockets held by host daemons — so HAProxy binds `0.0.0.0:443` without complaint while the CNI portmap plugin's host-side **`NF_INET_PRE_ROUTING` (`priority -100` / `dstnat`)** rules quietly DNAT node `:443` into the `svclb` pod first.

![Linux Netfilter PREROUTING DNAT Hijack vs Reclaimed Host HAProxy Path](/images/klipper-servicelb-prerouting-dnat-port443-hijack.jpg)
*Figure 1: The `svclb` `hostPort` claim makes CNI portmap `PREROUTING` DNAT intercept incoming `:443` ahead of `NF_INET_LOCAL_IN`, chaining through the ClusterIP to the ingress pod (`CN=ingress.local`) (top); switching `ingress-nginx` to `type: NodePort` removes the `hostPort` claim so HAProxy `req.ssl_sni` reclaims `:443` (bottom). Note: the figure's baked-in labels simplify the chain to a direct DNAT to the pod IP — see the packet walk below for the exact hops.*

Look at the exact kernel packet traversal order on host ingress (`eth0`):

```text
[ NIC RX: Dst=192.0.2.11:443, SNI=mesh.example.net ]
         |
         v
[ NF_INET_PRE_ROUTING (priority -100 dstnat) ]
         |-- Hijacked by the svclb hostPort claim:
         |     CNI portmap dnat 192.0.2.11:443 -> svclb pod IP:443
         |     -> svclb entry-script iptables (its own netns PREROUTING)
         |        dnat -> ClusterIP 10.43.x.x:443 (K3s default svc CIDR)
         |     -> kube-proxy KUBE-SERVICES dnat -> ingress pod
         |        10.42.0.19:443 (K3s default pod CIDR, fake cert!)
         |     -> HAProxy (LOCAL_IN) NEVER receives a single SYN!
         |
         '-- Reclaimed (ingress-nginx type: NodePort 31121):
               No hostPort claim, no PREROUTING match on dport 443!
               -> ip_route_input_noref() returns RTN_LOCAL
               -> Enters NF_INET_LOCAL_IN -> sk_lookup() -> HAProxy :443
```

On the host you will see this as the CNI portmap plugin's `CNI-HOSTPORT-DNAT` chain hanging off `PREROUTING` (or the `cni_hostport` table if your CNI config selects portmap's nftables backend). One wrinkle: when the destination address *is* the node's LoadBalancer ingress IP, kube-proxy's own `KUBE-SERVICES` rules may intercept the packet directly to an endpoint before the hostPort path matters — K3s documents both routes. Either way the SYN is DNAT-rewritten in `PREROUTING` and HAProxy never sees it; only the chain names in `nft list ruleset` change.

Because `svclb` never binds a local TCP socket at all — `hostPort` is a NAT reservation, not a `listen()` — `ss -tlnp` happily reports HAProxy bound to `0.0.0.0:443` while **every external SYN packet is DNAT-rewritten at `PREROUTING` and forwarded into the pod network before `NF_INET_LOCAL_IN` ever runs**.

### Fixing `svclb` Hijacks Without Losing Kubernetes Ingress

Stop fighting port ownership between K3s `LoadBalancer` pods and host edge proxies: convert `ingress-nginx-controller` to **`type: NodePort`** and let HAProxy inspect `req.ssl_sni` on host `:443`, forwarding cluster app domains cleanly to `127.0.0.1:<nodePort>`!

```bash
kubectl -n ingress-nginx patch svc ingress-nginx-controller \
  -p '{"spec":{"type":"NodePort","externalTrafficPolicy":"Local","ports":[{"name":"http","port":80,"nodePort":30912},{"name":"https","port":443,"nodePort":31121}]}}'
```

*(Setting `externalTrafficPolicy: Local` avoids extra `kube-proxy` MASQUERADE SNAT hops across nodes when traffic already enters on an edge node hosting an ingress pod—and wait: if another node has zero ingress pods, keep `Cluster` or co-schedule `ingress-nginx` pods via DaemonSet. Also persist this in your Helm values — `controller.service.type: NodePort` plus the nodePorts — or the next `helm upgrade` will happily revert the patch and re-summon `svclb`.)*

### Watch Out for HAProxy `req_ssl_sni` vs. `req.ssl_sni`

Simultaneously audit old edge `haproxy.cfg` templates: the underscore TLS sample fetches (`req_ssl_hello_type`, `req_ssl_sni`) are long-deprecated aliases for the dot-notation fetches. They still parse on current HAProxy (`2.8` / `3.x`) — this is hygiene, not a reload emergency — but new config should use **`req.ssl_hello_type`** and **`req.ssl_sni`**, validating via `haproxy -c -f /etc/haproxy/haproxy.cfg` before reload:

```ini
defaults
    mode tcp
    timeout connect 5s
    # DERP is a long-lived idle-ish TCP stream; short client/server
    # timeouts will guillotine healthy relay connections.
    timeout client 2h
    timeout server 2h

frontend ft_https_sni
    bind 0.0.0.0:443
    mode tcp
    option tcplog
    tcp-request inspect-delay 5s
    tcp-request content accept if { req.ssl_hello_type 1 }

    use_backend bk_headscale_mesh if { req.ssl_sni -i mesh.example.net }
    default_backend bk_k3s_ingress_nodeport

backend bk_headscale_mesh
    mode tcp
    server local_caddy 127.0.0.1:8443 send-proxy-v2 check

backend bk_k3s_ingress_nodeport
    mode tcp
    server k3s_https 127.0.0.1:31121 check
```

*(Important: only add `send-proxy-v2` if `127.0.0.1:8443` Caddy/downstream explicitly enables PROXY protocol listener wrappers; otherwise omit `send-proxy-v2` so plain TLS passthrough lands intact.)*

---

## 2. Why the Control Plane Works While `magicsock` Logs `derp-999 does not know about peer`

Once `https://mesh.example.net` serves authentic TLS through HAProxy, debugging a stuck remote node (`agent-01`, `100.64.0.42`) exposes a deceptively misleading split between the **Headscale control plane** and the **DERP data relay**.

In Headscale logs and CLI output:
- `agent-01` fetches `/key`, completes the `/ts2021` Noise upgrade, passes `/derp/latency-check` (`200 OK`), and receives the full `NetMap` over the Noise-encrypted map poll—including ACL `PacketFilter` permissions and approved subnet routes (`192.168.50.0/24`). (Headscale's `/register/{auth_id}` is the browser OIDC page, not node registration; node register/map traffic rides inside Noise.)
- Meanwhile, because `agent-01` sits behind symmetric or UDP-firewalled NAT with **zero direct UDP endpoints**, every single packet between `gw-01` (`100.64.0.41`) and `agent-01` (`100.64.0.42`) **must relay through `derp-999` (`mesh.example.net:443`)**.

Yet **`headscale` receives zero `GET /derp` requests from `agent-01`!** When `gw-01` sends a WireGuard/Disco packet via `derp-999`, the DERP switch looks up `agent-01`'s Curve25519 `NodeKey`, finds no active `/derp` Upgrade connection in its switch map, drops the packet, and answers (rate-limited) with **`FramePeerGone (0x08)`, reason `0x01` (`PeerGoneReasonNotHere`)**—producing `magicsock: derp-999 does not know about peer, removing route`.

![Headscale HTTP/2 Control Plane vs HTTP/1.1 101 Upgrade: DERP Failures](/images/headscale-http2-vs-http11-derp-upgrade-fsm.jpg)
*Figure 2: Why control-plane checks (`/key`, `/ts2021`, `/derp/latency-check`) can succeed while `GET /derp` silently fails whenever a custom client's TLS ALPN negotiates `h2`, proxies strip `Upgrade: DERP`, or custom `DERPMap` nodes omit an explicit `IPv4` literal. (Baked-in figure labels still show the old `0x06` PeerGone value and pre-generalization addresses — the text is authoritative.)*

### Three Root Causes That Break `GET /derp` Silently

1. **RFC 9113 HTTP/2 Forbids Hop-by-Hop `101 Switching Protocols` (`Upgrade: DERP`)**: DERP uses custom non-WebSocket binary framing switched via HTTP **`Connection: Upgrade`** + **`Upgrade: DERP`** returning **`101 Switching Protocols`**. HTTP/2 explicitly outlaws connection-specific `Connection:` and `Upgrade:` headers (RFC 9113 Section 8.2.2) and cannot hand off a raw duplex TCP byte stream after HTTP headers without extended CONNECT. If a custom/Rust/Go client dials Caddy or HAProxy offering TLS `NextProtos: ["h2", "http/1.1"]`, ALPN can negotiate **`h2`**—fine for ordinary HTTPS endpoints, fatal for `GET /derp`. Any DERP client dialer **must force `NextProtos = ["http/1.1"]`** (or offer no ALPN) before the TLS handshake begins. Stock `tailscaled` already does this correctly, so if a stock client never dials `/derp`, suspect causes 2 and 3 — or HomeDERP/ACL selection — before blaming ALPN.
2. **Reverse-Proxy Stripping of `Connection` / `Upgrade` Headers**: Certain ingress controllers, CDNs, and HTTP L7 reverse proxies normalize HTTP requests or reject non-`websocket` `Upgrade` tokens (returning `200 OK` from a static route or `400 Bad Request` / `426 Upgrade Required` before forwarding upstream). Passing `mesh.example.net` via HAProxy L4 TLS passthrough (`req.ssl_sni`) straight to Caddy/Headscale ensures `Upgrade: DERP` survives untouched.
3. **Missing Explicit `derp.server.ipv4` Inside `DERPMap` (`region_id: 999`)**: Standard Go `tailscaled` runs full happy-eyeballs DNS lookups against `Node.HostName` even when `Node.IPv4` is empty in `DERPMap`. By contrast, minimal userspace WireGuard stacks or constrained sandboxes may handle a blank `IPv4` poorly — Headscale's own docs note empty `derp.server.ipv4` leaves clients to DNS, which is exactly what an egress-restricted runtime may not have. Treat an explicit **`IPv4`** literal in `DERPMap.Regions["999"].Nodes[0]` as a cheap audit item, not a proven root cause.

---

## 3. Inside the Stateless DERP Binary Relay Switch & Reclaimed Bare-Metal Configs

Once `GET /derp` (`HTTP/1.1` ALPN) receives `101 Switching Protocols` and `Upgrade: DERP`, HTTP ends completely. The raw TLS/TCP socket becomes a lightweight Curve25519 key-switched packet backplane using five-byte binary frame headers:

```text
+---------------+------------------------------------+----------------------------------+
| FrameType (1B)| Length (4B big-endian uint32)      | Payload (Length bytes)           |
+---------------+------------------------------------+----------------------------------+
  0x01 ServerKey:  [8B Magic "DERP🔑" + 32B Server Public Key]
  0x02 ClientInfo: [32B Client NodeKey + 24B Nonce + NaCl Box JSON -> Registers in Map!]
  0x03 ServerInfo: [24B Nonce + NaCl Box JSON from server]
  0x04 SendPacket: [32B Dest NodeKey + Outer WireGuard/Disco Encrypted Bytes]
  0x05 RecvPacket: [32B Src NodeKey + Encrypted Bytes forwarded to Dest Socket]
  0x06 KeepAlive:  [no payload]
  0x07 NotePreferred: [1B: 0x01 if this is the client's home node]
  0x08 PeerGone:   [32B Unreachable Dest NodeKey + 1B Reason
                    (0x00 = disconnected, 0x01 = not here / unknown)]
```

![Reclaimed Bare-Metal Relay Architecture and DERP Binary Frame Switch](/images/derp-binary-switch-and-ipv4-map-architecture.jpg)
*Figure 3: Complete reclaimed sovereign packet pipeline from `agent-01` (ALPN `http/1.1` + explicit `DERPMap.IPv4`) through un-hijacked Linux `LOCAL_IN` -> HAProxy `req.ssl_sni` -> Headscale `0x04`/`0x05` binary switch to subnet router `gw-01` (`192.168.50.0/24`). (Baked-in figure labels still show `0x06 PeerGone` and a "32B Magic" — both wrong; the frame table above is authoritative.)*

Note two operational invariants inside `/etc/headscale/config.yaml`:

```yaml
derp:
  server:
    enabled: true
    region_id: 999
    region_code: "sovereign"
    region_name: "Embedded Sovereign Mesh Relay"
    # Always pin explicit public/overlay IPv4 (and IPv6 if reachable) so minimal clients
    # do not stall parsing blank IPv4 entries in DERPMap JSON!
    ipv4: 198.51.100.10
    stun_listen_addr: "0.0.0.0:3478"
    private_key_path: /var/lib/headscale/derp_server_private.key

  # Keep public Tailscale DERP map OR redundant secondary relays enabled in HA deployments;
  # setting urls: [] makes derp-999 a single region SPOF for UDP-blocked clients!
  urls:
    - https://controlplane.tailscale.com/derpmap/default
```

Also remember **UDP `:3478` (`STUN`)**: permitting it in `nftables` ingress lets clients learn their reflexive endpoints (`netcheck`), which is what `Disco` hole-punching builds on. Block it and you bias peers toward `100%` TCP DERP relaying even when a direct path was possible.

---

## 4. Race-Tested Go Audit & DERP Switch Verification Harness

Rather than discovering Klipper DNAT hijacks or stripped `Upgrade: DERP` headers manually after an outage, automate preflight validation in Go. Below is a race-tested, zero-dependency implementation (`go vet ./... && go test -race -v ./...`) covering `nft list ruleset` DNAT hijack detection, `DERPMap` embedded-region validation, strict HTTP/1.1 `101 Upgrade: DERP` client probing, and a full in-memory binary `MiniDERPSwitch` demonstrating both `FramePeerGone (0x08)` and live peer delivery. It is a model, not a DERP server: no NaCl box crypto, no `verify_clients`, no mesh forwarding:

```go
package derpaudit

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

var (
	ErrMissingDERPNodeIPv4 = errors.New("embedded DERP node lacks explicit IPv4 literal in DERPMap")
	ErrDERPUpgradeRejected = errors.New("server did not accept HTTP/1.1 101 Switching Protocols Upgrade: DERP")
	ErrFrameTooLarge       = errors.New("DERP frame payload exceeds sanity limit")
)

// Frame types per tailscale.com/derp (derp.go). Note PeerGone is 0x08;
// 0x06 is KeepAlive and 0x07 is NotePreferred.
const (
	FrameServerKey     byte = 0x01 // 8B magic + 32B server public key
	FrameClientInfo    byte = 0x02 // 32B node key + 24B nonce + NaCl box JSON
	FrameServerInfo    byte = 0x03 // 24B nonce + NaCl box JSON
	FrameSendPacket    byte = 0x04 // 32B dest node key + packet
	FrameRecvPacket    byte = 0x05 // 32B src node key + packet (protocol v2)
	FrameKeepAlive     byte = 0x06 // no payload
	FrameNotePreferred byte = 0x07 // 1B home-region flag
	FramePeerGone      byte = 0x08 // 32B peer key + 1B reason

	PeerGoneDisconnected byte = 0x00
	PeerGoneNotHere      byte = 0x01

	derpMagic        = "DERP\U0001f511" // 8 bytes on the wire
	maxDERPFrameSize = 1 << 20          // 1 MiB safety bound
)

type DNATHijackFinding struct {
	Chain      string
	DestTarget string
	RuleLine   string
}

var (
	chainHeaderRe = regexp.MustCompile(`^\s*chain\s+(\S+)\s+\{`)
	dnatTargetRe  = regexp.MustCompile(`dnat(?:\s+ip(?:\s+addr\s+\.\s+port)?)?\s+to\s+([0-9a-fA-F.:[\]]+)`)
)

// AuditPreroutingDNATHijack scans an nftables ruleset for PREROUTING / ServiceLB / KUBE-SERVICES
// DNAT rules matching tcp dport <hostPort> that divert traffic ahead of NF_INET_LOCAL_IN listeners.
func AuditPreroutingDNATHijack(nftRuleset string, hostPort uint16, hostIPs []string) []DNATHijackFinding {
	// Word-boundary the port: "dport 443" must not match "dport 4430".
	portRe := regexp.MustCompile(fmt.Sprintf(`dport\s+(?:\{\s*)?%d\b`, hostPort))
	var findings []DNATHijackFinding
	currentChain := ""
	inSuspiciousChain := false

	for _, rawLine := range strings.Split(nftRuleset, "\n") {
		line := strings.TrimSpace(rawLine)
		if m := chainHeaderRe.FindStringSubmatch(line); len(m) == 2 {
			currentChain = m[1]
			upper := strings.ToUpper(currentChain)
			inSuspiciousChain = strings.Contains(upper, "PREROUTING") ||
				strings.Contains(upper, "KUBE-SERVICES") ||
				strings.Contains(upper, "KUBE-EXT") ||
				strings.Contains(upper, "SVCLB") ||
				// CNI portmap nftables backend: table ip cni_hostport, chain hostports
				strings.Contains(upper, "HOSTPORT") ||
				strings.Contains(upper, "CNI")
			continue
		}
		if line == "}" {
			inSuspiciousChain = false
			currentChain = ""
			continue
		}
		hookMatches := strings.Contains(strings.ToLower(line), "hook prerouting")
		if !inSuspiciousChain && !hookMatches {
			continue
		}
		if !portRe.MatchString(line) {
			continue
		}
		dm := dnatTargetRe.FindStringSubmatch(line)
		if len(dm) != 2 {
			continue
		}
		if len(hostIPs) > 0 && strings.Contains(line, "daddr ") {
			matched := false
			for _, hip := range hostIPs {
				if strings.Contains(line, hip) {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		findings = append(findings, DNATHijackFinding{
			Chain:      currentChain,
			DestTarget: dm[1],
			RuleLine:   line,
		})
	}
	return findings
}

type DERPNode struct {
	Name     string `json:"Name"`
	RegionID int    `json:"RegionID"`
	HostName string `json:"HostName"`
	IPv4     string `json:"IPv4"`
	IPv6     string `json:"IPv6,omitempty"`
	DERPPort int    `json:"DERPPort,omitempty"`
	STUNPort int    `json:"STUNPort,omitempty"`
}

type DERPRegion struct {
	RegionID   int        `json:"RegionID"`
	RegionCode string     `json:"RegionCode"`
	RegionName string     `json:"RegionName"`
	Nodes      []DERPNode `json:"Nodes"`
}

type DERPMap struct {
	Regions map[string]DERPRegion `json:"Regions"`
}

type DERPMapAudit struct {
	EmbeddedRegions int
	Issues          []string
}

// AuditDERPMap validates embedded sovereign DERP regions (>= 900), ensuring nodes
// populate explicit IPv4 literals so minimal clients without ambient DNS fallback do not stall.
func AuditDERPMap(rawJSON []byte) (DERPMapAudit, error) {
	var dm DERPMap
	if err := json.Unmarshal(rawJSON, &dm); err != nil {
		return DERPMapAudit{}, fmt.Errorf("unmarshal DERPMap: %w", err)
	}
	var audit DERPMapAudit
	var firstErr error

	regionKeys := make([]string, 0, len(dm.Regions))
	for k := range dm.Regions {
		regionKeys = append(regionKeys, k)
	}
	slices.Sort(regionKeys)

	for _, rk := range regionKeys {
		reg := dm.Regions[rk]
		if reg.RegionID < 900 {
			continue
		}
		audit.EmbeddedRegions++
		if len(reg.Nodes) == 0 {
			audit.Issues = append(audit.Issues, fmt.Sprintf("region %d (%s) has no nodes", reg.RegionID, reg.RegionCode))
		}
		for _, node := range reg.Nodes {
			port := node.DERPPort
			if port == 0 {
				port = 443
			}
			if port < 1 || port > 65535 {
				audit.Issues = append(audit.Issues, fmt.Sprintf("region %d node %s invalid DERPPort %d", reg.RegionID, node.Name, node.DERPPort))
			}
			if strings.TrimSpace(node.HostName) == "" {
				audit.Issues = append(audit.Issues, fmt.Sprintf("region %d node %s empty HostName", reg.RegionID, node.Name))
			}
			ip, err := netip.ParseAddr(strings.TrimSpace(node.IPv4))
			if err != nil || !ip.Is4() {
				msg := fmt.Sprintf("region %d (%s) node %q lacks valid IPv4 field", reg.RegionID, reg.RegionCode, node.Name)
				audit.Issues = append(audit.Issues, msg)
				if firstErr == nil {
					firstErr = fmt.Errorf("%w: %s", ErrMissingDERPNodeIPv4, msg)
				}
			}
		}
	}
	if firstErr != nil {
		return audit, firstErr
	}
	return audit, nil
}

// ProbeDERPUpgrade executes an explicit HTTP/1.1 GET /derp Upgrade: DERP handshake,
// forcing NextProtos=["http/1.1"] over TLS so RFC 9113 HTTP/2 ALPN cannot hijack the relay upgrade.
func ProbeDERPUpgrade(ctx context.Context, addr, host string, tlsCfg *tls.Config) (net.Conn, *bufio.Reader, error) {
	var dialer net.Dialer
	var conn net.Conn
	var err error

	if tlsCfg != nil {
		cloned := tlsCfg.Clone()
		cloned.NextProtos = []string{"http/1.1"}
		td := tls.Dialer{NetDialer: &dialer, Config: cloned}
		conn, err = td.DialContext(ctx, "tcp", addr)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return nil, nil, err
	}

	cleanup := true
	defer func() {
		if cleanup {
			_ = conn.Close()
		}
	}()

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	}

	reqStr := fmt.Sprintf("GET /derp HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: DERP\r\n\r\n", host)
	if _, err := io.WriteString(conn, reqStr); err != nil {
		return nil, nil, err
	}

	br := bufio.NewReaderSize(conn, 4096)
	dummyReq := &http.Request{Method: http.MethodGet}
	resp, err := http.ReadResponse(br, dummyReq)
	if err != nil {
		return nil, nil, err
	}
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols ||
		!strings.EqualFold(resp.Header.Get("Upgrade"), "DERP") ||
		!strings.Contains(strings.ToLower(resp.Header.Get("Connection")), "upgrade") {
		return nil, nil, fmt.Errorf("%w: status=%d upgrade=%q connection=%q",
			ErrDERPUpgradeRejected, resp.StatusCode,
			resp.Header.Get("Upgrade"), resp.Header.Get("Connection"))
	}

	_ = conn.SetDeadline(time.Time{})
	cleanup = false
	return conn, br, nil
}

func WriteDERPFrame(w io.Writer, frameType byte, payload []byte) error {
	if len(payload) > maxDERPFrameSize {
		return fmt.Errorf("%w: %d bytes", ErrFrameTooLarge, len(payload))
	}
	var hdr [5]byte
	hdr[0] = frameType
	binary.BigEndian.PutUint32(hdr[1:5], uint32(len(payload)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		_, err := w.Write(payload)
		return err
	}
	return nil
}

func ReadDERPFrame(r io.Reader) (byte, []byte, error) {
	var hdr [5]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	ln := binary.BigEndian.Uint32(hdr[1:5])
	if ln > maxDERPFrameSize {
		return 0, nil, fmt.Errorf("%w: %d bytes", ErrFrameTooLarge, ln)
	}
	payload := make([]byte, ln)
	if ln > 0 {
		if _, err := io.ReadFull(r, payload); err != nil {
			return 0, nil, err
		}
	}
	return hdr[0], payload, nil
}

// MiniDERPSwitch is a minimal in-memory stateless binary DERP relay switch modeling
// HTTP/1.1 101 Upgrade: DERP and 32-byte NodeKey packet switching / PeerGone behavior.
// peerConn serializes frame writes: many senders may target one peer
// concurrently, and unsynchronized header/payload writes would interleave.
type peerConn struct {
	conn net.Conn
	mu   sync.Mutex
}

func (pc *peerConn) writeFrame(frameType byte, payload []byte) error {
	pc.mu.Lock()
	defer pc.mu.Unlock()
	return WriteDERPFrame(pc.conn, frameType, payload)
}

type MiniDERPSwitch struct {
	mu    sync.RWMutex
	peers map[[32]byte]*peerConn
}

func NewMiniDERPSwitch() *MiniDERPSwitch {
	return &MiniDERPSwitch{peers: make(map[[32]byte]*peerConn)}
}

func (s *MiniDERPSwitch) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/derp" || !strings.EqualFold(r.Header.Get("Upgrade"), "DERP") ||
		!strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade") {
		http.Error(w, "upgrade required", http.StatusUpgradeRequired)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return
	}
	conn, brw, err := hj.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()

	_, _ = brw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: DERP\r\n\r\n")
	if err := brw.Flush(); err != nil {
		return
	}

	var srvKey [32]byte
	_, _ = rand.Read(srvKey[:])
	serverKey := append([]byte(derpMagic), srvKey[:]...)
	if err := WriteDERPFrame(conn, FrameServerKey, serverKey); err != nil {
		return
	}

	ft, payload, err := ReadDERPFrame(brw.Reader)
	if err != nil || ft != FrameClientInfo || len(payload) < 32 {
		return
	}
	var srcKey [32]byte
	copy(srcKey[:], payload[:32])

	self := &peerConn{conn: conn}
	s.mu.Lock()
	s.peers[srcKey] = self
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		if cur, ok := s.peers[srcKey]; ok && cur == self {
			delete(s.peers, srcKey)
		}
		s.mu.Unlock()
	}()

	// Real DERP answers ClientInfo with a NaCl-boxed ServerInfo frame;
	// the mini switch sends a bare 24B nonce placeholder instead.
	if err := self.writeFrame(FrameServerInfo, make([]byte, 24)); err != nil {
		return
	}

	for {
		ft, pkt, err := ReadDERPFrame(brw.Reader)
		if err != nil {
			return
		}
		if ft != FrameSendPacket || len(pkt) < 32 {
			continue
		}
		var dstKey [32]byte
		copy(dstKey[:], pkt[:32])
		body := pkt[32:]

		s.mu.RLock()
		dst := s.peers[dstKey]
		s.mu.RUnlock()

		if dst == nil {
			var gone [33]byte
			copy(gone[:32], dstKey[:])
			gone[32] = PeerGoneNotHere
			_ = self.writeFrame(FramePeerGone, gone[:])
			continue
		}

		out := make([]byte, 32+len(body))
		copy(out[:32], srcKey[:])
		copy(out[32:], body)
		_ = dst.writeFrame(FrameRecvPacket, out)
	}
}
```

---

## 5. Packet-Level Forensic Runbook

Whenever a host-level reverse proxy or sovereign DERP relay silently breaks behind Kubernetes or TLS upgrades, walk these five checks directly on the host:

```bash
# 1. Catch phantom PREROUTING DNAT hijacks BEFORE checking host daemons
nft list ruleset | grep -B3 -A5 -E 'dport 443([^0-9]|$)'

# 2. Prove whether local host HAProxy vs pod ingress answers TLS SNI on 192.0.2.11
openssl s_client -connect 192.0.2.11:443 -servername mesh.example.net </dev/null \
  | openssl x509 -noout -subject -issuer

# 3. Verify explicit HTTP/1.1 101 Switching Protocols Upgrade: DERP end-to-end
curl --http1.1 -is --max-time 5 \
  -H 'Connection: Upgrade' -H 'Upgrade: DERP' \
  https://mesh.example.net/derp | head -n 6
# Expect: HTTP/1.1 101 Switching Protocols + Upgrade: DERP
# (curl then sits on the raw DERP stream until --max-time; that is success)

# 4. Inspect the DERPMap a client actually received (client-side command;
#    there is no `headscale debug derp-map`)
tailscale debug derp-map | jq '.Regions["999"].Nodes'
tailscale netcheck   # STUN reachability + per-region DERP latency

# 5. Watch reverse-proxy access logs while triggering a peer ping (derp-999).
#    Headscale itself may not log /derp upgrades at info level; the proxy
#    log line (or its absence) is the evidence.
journalctl -u caddy -n 80 --no-pager | grep -E '/derp|101|Upgrade'
```

---

## 6. Production Failure-Mode & Remediation Matrix

| Symptom | Kernel / Protocol Root Cause | Hardened Fix |
| :--- | :--- | :--- |
| **External TLS returns `CN=ingress.local` while `ss -tlnp` shows HAProxy on `:443`** | K3s Klipper ServiceLB (`type: LoadBalancer`) claims `hostPort: 443`; CNI portmap `PREROUTING` DNAT intercepts `:443` before `NF_INET_LOCAL_IN`, chaining via ClusterIP to the ingress pod. | Patch `ingress-nginx-controller` to `type: NodePort` (`31121`, persisted in Helm values), pin ServiceLB to other nodes (`svccontroller.k3s.cattle.io/lbpool`), or disable ServiceLB; let HAProxy own host `:443`. |
| **HAProxy config carries legacy TLS SNI ACL lines** | `req_ssl_hello_type` / `req_ssl_sni` are deprecated underscore aliases (still parsing on `2.8`–`3.x`, not removed). | Migrate ACLs to **`req.ssl_hello_type`** and **`req.ssl_sni`** and gate reloads with `haproxy -c`. |
| **Control plane healthy (`/key`, `/ts2021`, latency-check) while `GET /derp` silently fails** | A custom client's TLS dialer negotiates ALPN `h2`; RFC 9113 §8.2.2 prohibits hop-by-hop `Connection`/`Upgrade` fields, so no `101 Switching Protocols` `Upgrade: DERP` is possible. Stock `tailscaled` already dials correctly. | Force `NextProtos: []string{"http/1.1"}` (equivalent to `curl --http1.1`) for the `/derp` relay socket in custom clients; for stock clients, check proxy stripping and `DERPMap` next. |
| **`GET /derp` returns `200 OK` or `426 Upgrade Required` via edge proxy** | L7 proxy stripped `Connection: Upgrade` / `Upgrade: DERP` or routed `/derp` through buffered HTTP/2 backend pool. | Terminate `/derp` via L4 TCP SNI passthrough (`req.ssl_sni`) straight to Caddy/Headscale or preserve explicit `Upgrade: DERP` hop-by-hop headers. |
| **Constrained peer sees `HomeDERP: 999` in NetMap yet never opens `/derp`** | Possibly `derp.server.ipv4` omitted, shipping `Node.IPv4 == ""` inside `DERPMap` — stock clients fall back to DNS, minimal stacks may not. Audit item, not proven root cause. | Set explicit `derp.server.ipv4: 198.51.100.10` and validate via `AuditDERPMap()`. |
| **`derp-999` restart or ISP blip disconnects every UDP-firewalled peer at once** | `derp.urls: []` disabled public/secondary DERP maps, turning embedded `region 999` into a hard single point of failure. | Keep public/secondary DERP regions enabled or deploy multi-region embedded relays alongside `999`. |
| **`magicsock: derp-999 does not know about peer` on every overlay dial** | Sender's `FrameSendPacket (0x04)` hits DERP switch lacking a `FrameClientInfo (0x02)` socket for target `NodeKey` -> rate-limited `FramePeerGone (0x08)`, reason `0x01`. | Verify target node appears as an active `/derp` `101` connection on `derp-999` and check UDP `3478` STUN rules for direct path upgrades. |
| **Pod apps behind `NodePort` reverse proxy see `127.0.0.1` instead of client IPs** | `externalTrafficPolicy: Cluster` performs `kube-proxy` MASQUERADE SNAT across node hops. | Set `externalTrafficPolicy: Local` where edge pods run locally, or forward `PROXY protocol v2` carefully where supported end-to-end. |

Don't trust `ss -tlnp` when Linux Netfilter hooks (`PREROUTING` vs. `LOCAL_IN`) haven't been inspected—and don't trust `200 OK` health checks on control endpoints when your WireGuard relay dataplane depends on raw **`HTTP/1.1 101 Upgrade: DERP`** frames.
