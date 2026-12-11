---
title: "Owning Port 443 with HAProxy on Linux: L4 SNI Multiplexing vs. strict-sni crt-list Termination, Binary PROXY Protocol v2, SCM_RIGHTS Hitless Reloads, and SHA-256 SPKI Pinning"
description: "A Linux networking and TLS systems deep dive into multiplexing port 443 with HAProxy—dissecting why wrong certificates get served without strict-sni, raw TLS ClientHello SNI peeking without decryption, binary PROXY Protocol v2 framing and spoofing risks, SCM_RIGHTS zero-drop listener handoffs, IP_TRANSPARENT TPROXY, atomic Runtime-API ACME cert swaps, and SHA-256 SPKI pinning."
pubDate: "2026-12-09"
updatedDate: "2026-12-09"
heroImage: "63.jpg"
tags: ["linux", "haproxy", "tls", "networking", "security", "proxy-protocol", "sockets", "acme"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

You point `openssl s_client` at a newly provisioned subdomain on port 443:

```bash
echo | openssl s_client -connect portal.example.com:443 -servername portal.example.com 2>/dev/null \
  | openssl x509 -noout -subject -issuer -ext subjectAltName
```

And instead of `portal.example.com`, the edge returns:

```text
subject=CN=example.com
X509v3 Subject Alternative Name:
    DNS:example.com
```

Someone put a web server or reverse proxy on `:443` without **`strict-sni`**, omitted the subdomain from the default fallback certificate, or left an upstream proxy listening ahead of your SNI router—quietly breaking every browser, mTLS daemon, and `Kubernetes` API client hitting that IP.

Worse yet, modern infrastructure shares one public IPv4 `:443` across workloads with **incompatible TLS trust boundaries**:
- **Public HTTP/2/HTTP/3 apps** (`portal.example.com`, `api.example.com`) that want centralized ACME certificate termination, HSTS, and WAF inspection.
- **Zero-trust / mTLS / pinned endpoints** (`k8s.example.com`, federated inference nodes using **SHA-256 SPKI pinning**, or ACME `tls-alpn-01` responders) that **must never be decrypted at the perimeter**.

Putting **`HAProxy`** in charge of port `:443` via **two-stage L4-to-L7 SNI multiplexing**, **Unix abstract socket handoffs (`abns@`)**, **binary PROXY Protocol v2 (`PPv2`)**, **`SCM_RIGHTS` listener preservation**, and **atomic Runtime-API cert rotation** solves every piece of that puzzle cleanly.

![Isometric Dark Cyberpunk Cutaway of HAProxy Port-443 Edge Citadel Splitting Incoming ClientHello Streams Across Passthrough and Strict-SNI Termination Vaults](/images/haproxy-443-sni-citadel-cyberpunk.jpg)
*Figure 0: Architecture of a unified Port-443 HAProxy edge multiplexer—raw TCP `:443` frames pause briefly in `tcp-request inspect-delay` so `req.ssl_sni` inspects the unencrypted `ClientHello` `server_name` extension, routing mTLS/SPKI-pinned flows straight through at Layer 4 (`PPv2`) while steering HTTP workloads over an isolated Unix abstract socket (`abns@https_term`) to a `strict-sni` TLS 1.3 terminator.*

---

## 1. L4 SNI Passthrough (`req.ssl_sni`) vs. `strict-sni` `crt-list` Termination

Running a single `frontend` with `mode tcp` on public `:443` lets HAProxy inspect the cleartext TLS `ClientHello` handshake **without possessing a single private key**. Only traffic destined for terminated web applications crosses an internal Unix abstract socket (`abns@https_term`) into the `mode http` TLS termination frontend:

```text
+-----------------------------------------------------------------------------------+
|               DUAL-STAGE PORT-443 HAPROXY SNI MULTIPLEXER PIPELINE                |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  Internet Client (:ephemeral) ──► Public `:443` (`frontend ft_443_sni_mux`, TCP)  |
|                                      │                                            |
|                                      ├── `tcp-request inspect-delay 5s`           |
|                                      ├── `tcp-request content accept if           |
|                                      │      { req.ssl_hello_type 1 }`             |
|                                      │                                            |
|      ┌───────────────────────────────┴───────────────────────────────┐            |
|      ▼  [ ZERO-DECRYPTION L4 PASSTHROUGH ]                           ▼  [ L7 TLS ]|
|  `k8s.example.com` / `peers.example.com`                  `portal.example.com`    |
|  (`use_backend bk_k8s_l4 if sni_k8s`)                     (`default_backend       |
|      │                                                      bk_loopback_tls`)     |
|      │  (`send-proxy-v2` preserves client IP)                        │            |
|      ▼                                                               ▼            |
|  Backend APIServer / Peer Node                         `abns@https_term`          |
|  (End-to-End mTLS / SHA-256 SPKI Pinning Intact!)      (`accept-proxy strict-sni`)|
|                                                                      │            |
|                                                                      ▼            |
|                                                        `crt-list`                 |
|                                                        /etc/haproxy/crt-list.cfg  |
|                                                        -> HTTP/2                  |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

![Dark Cyberpunk PCB Dataflow Schematic Contrasting Zero-Decryption L4 SNI Passthrough Against Strict-SNI TLS 1.3 Termination and Kernel kTLS Splice](/images/haproxy-sni-passthrough-vs-termination-pipeline.jpg)
*Figure 1: Contrast between zero-decryption Layer-4 `req.ssl_sni` passthrough (upper cyan conduit preserving original mTLS/SPKI identities via binary PROXY Protocol v2) and local `strict-sni` `crt-list` TLS 1.3 termination (lower emerald path rejecting unmapped SNIs before certificate fallback can leak).*

### Why `strict-sni` and `crt-list` Stop Wrong-Certificate Leaks Cold

Without `strict-sni` on `bind`:
- If a client sends `SNI = portal.example.com` and HAProxy lacks a matching certificate (or only holds `CN=example.com`), HAProxy **silently falls back to the first declared certificate (config order)**, producing the classic `CN=example.com` mismatch on `portal.example.com`.
- Even wildcard certificates trap operators: per **RFC 6125 / CA/B Forum Baseline Requirements**, `*.example.com` matches **`portal.example.com`** and **`api.example.com`**, yet **does NOT match the apex `example.com`** (unless explicitly listed in `Subject Alternative Name`) and **does NOT match multi-label `a.b.example.com`**.

Enabling **`strict-sni`** forces HAProxy to **abort the TLS handshake (`unrecognized_name` alert)** whenever no certificate in `crt-list` explicitly matches the client's SNI—turning silent wrong-cert leakage into an immediate, diagnosable failure!

### Hardened Dual-Stage `haproxy.cfg` Reference

```haproxy
global
    log /dev/log local0 info
    chroot /var/lib/haproxy
    user haproxy
    group haproxy
    daemon
    # Expose listening socket descriptors over Unix socket for hitless SCM_RIGHTS reloads
    stats socket /run/haproxy/admin.sock mode 660 level admin expose-fd listeners
    stats timeout 30s
    ssl-default-bind-ciphersuites TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256
    ssl-default-bind-options prefer-client-ciphers ssl-min-ver TLSv1.3 no-tls-tickets  # no-tls-tickets only bites at TLS <=1.2; inert at a TLSv1.3 floor, kept as defense-in-depth

defaults
    log     global
    timeout connect 5s
    timeout client  60s
    timeout server  60s

# Stage 1: L4 TCP SNI Multiplexer on Public :443 (Zero Private Keys Loaded Here)
frontend ft_443_sni_mux
    mode tcp
    bind 0.0.0.0:443
    bind [::]:443 v6only
    option tcplog

    # CRITICAL: Wait up to 5s for TLS ClientHello before evaluating req.ssl_sni!
    tcp-request inspect-delay 5s
    tcp-request content accept if { req.ssl_hello_type 1 }

    acl sni_k8s      req.ssl_sni -i k8s.example.com
    acl sni_peers    req.ssl_sni -i -m end .peers.example.com
    acl alpn_acme    req.ssl_alpn acme-tls/1

    use_backend bk_acme_tls_alpn    if alpn_acme
    use_backend bk_k8s_l4_pass      if sni_k8s
    use_backend bk_peer_l4_pass     if sni_peers
    default_backend bk_local_tls_term

backend bk_k8s_l4_pass
    mode tcp
    server k8s-cp1 198.51.100.10:6443 send-proxy-v2 check

backend bk_peer_l4_pass
    mode tcp
    server gpu-peer1 203.0.113.44:8443 send-proxy-v2 check

backend bk_acme_tls_alpn
    mode tcp
    server acme-local 127.0.0.1:8443

backend bk_local_tls_term
    mode tcp
    server tls-term abns@https_term send-proxy-v2

# Stage 2: Isolated L7 TLS Terminator (Reachable ONLY via Linux Abstract Unix Socket)
frontend ft_https_terminated
    mode http
    bind abns@https_term accept-proxy ssl crt-list /etc/haproxy/crt-list.cfg strict-sni alpn h2,http/1.1
    option httplog
    option forwardfor

    http-request set-header X-Forwarded-Proto https
    acl host_portal hdr(host) -i portal.example.com
    use_backend bk_portal_http if host_portal
    default_backend bk_deny_unknown_host

backend bk_portal_http
    mode http
    server portal-app 192.0.2.20:3000 check

backend bk_deny_unknown_host
    mode http
    http-request deny deny_status 421
```

Look closely at **`bind abns@https_term accept-proxy`** combined with **`server tls-term abns@https_term send-proxy-v2`**:
- Using a Linux **abstract namespace Unix socket (`abns@`)** instead of `127.0.0.1:8443` eliminates loopback TCP overhead and makes `accept-proxy` completely unreachable from any LAN or WAN interface!
- Note one subtle **`chroot` + `abns@` detail**: abstract Unix sockets live in the **network namespace**, not the filesystem, so `abns@https_term` works seamlessly even inside `chroot /var/lib/haproxy`!

---

## 2. Binary PROXY Protocol v2 (`PPv2`), Spoofing Defense & `IP_TRANSPARENT` `TPROXY`

When HAProxy operates as an L4 SNI passthrough (`mode tcp`), it cannot inject `X-Forwarded-For` HTTP headers because the TLS payload is encrypted end-to-end. Instead, it prepends a **binary PROXY Protocol v2 (`PPv2`)** header directly ahead of the client's first `ClientHello` byte:

```text
+-----------------------------------------------------------------------------------+
|                 BINARY PROXY PROTOCOL v2 (PPv2) WIRE LAYOUT                       |
+-----------------------------------------------------------------------------------+
|  [0..11]   12-Byte Signature: `0D 0A 0D 0A 00 0D 0A 51 55 49 54 0A` (`\r\n\r\n..`) |
|  [12]      `ver_cmd`: `0x21` (Version 2 high nibble | Command PROXY = 1 low nibble)|
|  [13]      `fam_proto`: `0x11` (AF_INET|STREAM) or `0x21` (AF_INET6|STREAM)       |
|  [14..15]  `len` (Big-Endian uint16 total length of address block + TLVs)         |
|  [16..]    Address Block: `src_ip` | `dst_ip` | `src_port` (2B) | `dst_port` (2B) |
|  [tail]    TLVs: `type=0x02` (`PP2_TYPE_AUTHORITY` -> `portal.example.com`)       |
|                  `type=0x20` (`PP2_TYPE_SSL` client TLS version/cipher metadata)  |
+-----------------------------------------------------------------------------------+
```

### The `accept-proxy` Spoofing Footgun & `IP_TRANSPARENT` `TPROXY` Alternative

Never enable `accept-proxy` on any backend or ingress socket that untrusted clients can reach directly. Any peer that speaks those 28 binary bytes can trivially impersonate `src_ip = 127.0.0.1` or an internal management subnet, bypassing allowlists and rate limiters. Always enforce one of two boundaries:
1. Bind `accept-proxy` strictly to **`abns@`** / `unix@` sockets with `0660` permissions, or firewall backend TCP `accept-proxy` ports exclusively to the HAProxy edge IP via `nftables`.
2. When a legacy backend (e.g., an unmodified TCP appliance) cannot parse `PPv2`, use **Linux `IP_TRANSPARENT` (`TPROXY`)**:
   - Grant HAProxy `CAP_NET_ADMIN` + `source 0.0.0.0 usesrc clientip` in the backend.
   - Steer reply packets from the backend back through HAProxy using an `nftables` `tproxy` / `socket transparent` mark (`fwmark 0x1`) + `ip rule add fwmark 0x1 lookup 100` (`ip route add local 0.0.0.0/0 dev lo table 100`), remembering that HAProxy must sit cleanly inline as the backend's return gateway!

---

## 3. Linux Kernel Mechanics: `SCM_RIGHTS` Hitless Reloads, Atomic ACME Rotation & SPKI Pinning

Why does `systemctl reload haproxy` still drop occasional incoming `SYN` packets on busy TLS edges if `expose-fd listeners` is omitted?

Because when an old HAProxy worker closes its `:443` socket right as a new worker calls `bind()` + `listen()` via `SO_REUSEPORT`, **any TCP connections sitting mid-handshake or already completed in the old socket's kernel accept queue (`sk_ack_backlog`) are aborted with `RST` when that old file descriptor closes**!

Passing **`stats socket /run/haproxy/admin.sock ... expose-fd listeners`** alongside HAProxy's `-x /run/haproxy/admin.sock` flag fixes this at the Linux VFS/socket layer via **`sendmsg()` + `SCM_RIGHTS`**:
1. The new HAProxy worker connects to the old worker's admin socket, retrieves every bound listening FD (`:80`, `:443`, `abns@https_term`) over `AF_UNIX` `SCM_RIGHTS`, and binds directly to the exact underlying `struct socket` / `sk_ack_backlog`.
2. Even while old worker connections drain, **zero queued `SYN` or established backlog sockets are ever torn down**.

One scope note, straight from the HAProxy 2.7 configuration manual: in master-worker mode (`-Ws`, the stock Debian service default), the master already passes listeners to new workers over internal socketpairs, so `expose-fd listeners`/`-x` is not required there — the `-x` path above is what saves `daemon`-mode (`-sf`) reloads, which is the mode this config uses.

### Verified C `SCM_RIGHTS` Listener Handoff Proof (`scm_rights_reload.c`)

Compiled cleanly with `gcc -O2 -Wall -Werror` and executed live on Linux:

```c
/* SPDX-License-Identifier: GPL-2.0-only */
/*
 * SCM_RIGHTS listening TCP socket handoff demo (mirrors HAProxy `-x` expose-fd listeners).
 * Build & run:
 *   gcc -O2 -Wall -Werror -o scm_rights_reload scm_rights_reload.c && ./scm_rights_reload
 */

#include <arpa/inet.h>
#include <assert.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

static int send_fd(int unix_sock, int fd_to_send)
{
	char dummy = 'F';
	struct iovec iov = { .iov_base = &dummy, .iov_len = 1 };

	union {
		struct cmsghdr align;
		char buf[CMSG_SPACE(sizeof(int))];
	} u;
	memset(&u, 0, sizeof(u));

	struct msghdr msg = { 0 };
	msg.msg_iov = &iov;
	msg.msg_iovlen = 1;
	msg.msg_control = u.buf;
	msg.msg_controllen = sizeof(u.buf);

	struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
	cmsg->cmsg_level = SOL_SOCKET;
	cmsg->cmsg_type = SCM_RIGHTS;
	cmsg->cmsg_len = CMSG_LEN(sizeof(int));
	memcpy(CMSG_DATA(cmsg), &fd_to_send, sizeof(int));

	ssize_t n = sendmsg(unix_sock, &msg, 0);
	return (n == 1) ? 0 : -1;
}

static int recv_fd(int unix_sock)
{
	char dummy = 0;
	struct iovec iov = { .iov_base = &dummy, .iov_len = 1 };

	union {
		struct cmsghdr align;
		char buf[CMSG_SPACE(sizeof(int))];
	} u;
	memset(&u, 0, sizeof(u));

	struct msghdr msg = { 0 };
	msg.msg_iov = &iov;
	msg.msg_iovlen = 1;
	msg.msg_control = u.buf;
	msg.msg_controllen = sizeof(u.buf);

	if (recvmsg(unix_sock, &msg, 0) <= 0)
		return -1;

	for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg != NULL;
	     cmsg = CMSG_NXTHDR(&msg, cmsg)) {
		if (cmsg->cmsg_level == SOL_SOCKET &&
		    cmsg->cmsg_type == SCM_RIGHTS &&
		    cmsg->cmsg_len == CMSG_LEN(sizeof(int))) {
			int fd = -1;
			memcpy(&fd, CMSG_DATA(cmsg), sizeof(int));
			return fd;
		}
	}
	return -1;
}

int main(void)
{
	int old_listen = socket(AF_INET, SOCK_STREAM, 0);
	assert(old_listen >= 0);

	int one = 1;
	assert(setsockopt(old_listen, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)) == 0);
	assert(setsockopt(old_listen, SOL_SOCKET, SO_REUSEPORT, &one, sizeof(one)) == 0);

	struct sockaddr_in addr;
	memset(&addr, 0, sizeof(addr));
	addr.sin_family = AF_INET;
	addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	addr.sin_port = 0;
	assert(bind(old_listen, (struct sockaddr *)&addr, sizeof(addr)) == 0);
	assert(listen(old_listen, 64) == 0);

	socklen_t alen = sizeof(addr);
	assert(getsockname(old_listen, (struct sockaddr *)&addr, &alen) == 0);
	uint16_t port = ntohs(addr.sin_port);

	int client = socket(AF_INET, SOCK_STREAM, 0);
	assert(client >= 0);
	assert(connect(client, (struct sockaddr *)&addr, sizeof(addr)) == 0);

	int sv[2];
	assert(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
	assert(send_fd(sv[0], old_listen) == 0);
	int new_listen = recv_fd(sv[1]);
	assert(new_listen >= 0);

	struct sockaddr_in addr2;
	socklen_t alen2 = sizeof(addr2);
	assert(getsockname(new_listen, (struct sockaddr *)&addr2, &alen2) == 0);
	assert(ntohs(addr2.sin_port) == port);

	close(old_listen);

	int accepted = accept(new_listen, NULL, NULL);
	assert(accepted >= 0);

	const char *ping = "PING_443";
	char buf[16] = { 0 };
	assert(send(client, ping, strlen(ping), 0) == (ssize_t)strlen(ping));
	assert(recv(accepted, buf, sizeof(buf) - 1, 0) == (ssize_t)strlen(ping));
	assert(strcmp(buf, ping) == 0);

	printf("SCM_RIGHTS hitless reload verified on 127.0.0.1:%u (old_fd=%d -> new_fd=%d, payload=%s)\n",
	       port, old_listen, new_listen, buf);

	close(accepted);
	close(client);
	close(new_listen);
	close(sv[0]);
	close(sv[1]);
	return 0;
}
```

### Atomic Runtime-API ACME Certificate Rotation & SHA-256 SPKI Pinning

For routine Let's Encrypt / ACME certificate renewals, you don't even need a worker reload: push the renewed PEM bundle straight into HAProxy's live SSL store atomically via the admin socket:

```bash
# Atomic zero-reload certificate swap over HAProxy Runtime API
printf "set ssl cert /etc/haproxy/certs/portal.example.com.pem <<\n%s\n\ncommit ssl cert /etc/haproxy/certs/portal.example.com.pem\n" \
  "$(cat /etc/haproxy/certs/portal.example.com.pem)" \
  | socat - UNIX-CONNECT:/run/haproxy/admin.sock
```

And for **internal federated services or GPU/inference peers** using **SHA-256 TLS pinning**, always pin the **`SubjectPublicKeyInfo` (SPKI) SHA-256 digest** rather than the full leaf certificate fingerprint:

```bash
openssl x509 -in /etc/haproxy/certs/portal.example.com.pem -pubkey -noout \
  | openssl pkey -pubin -outform DER \
  | openssl dgst -sha256 -binary | base64
```

Why? When ACME rotates a certificate every 60–90 days using `--reuse-key` (or a pre-generated backup keypair), the leaf `X.509` serial and validity bytes change—breaking leaf-hash pins immediately—while the **`SubjectPublicKeyInfo` SHA-256 pin remains invariant**, keeping zero-trust peer connections alive through automated renewals!

![Dark Cyberpunk Architectural Schematic of Hitless HAProxy Worker Reload Passing Live Listening Socket Over SCM_RIGHTS Bridge](/images/haproxy-ppv2-scm-rights-hitless-reload.jpg)
*Figure 2: Zero-drop Linux worker replacement—an exiting HAProxy process transfers bound listening socket file descriptors across an `AF_UNIX` `SCM_RIGHTS` control channel directly into the incoming worker, preserving the kernel `sk_ack_backlog` SYN/accept queue without resetting active handshakes.*

---

## 4. Verified Go TLS `ClientHello` SNI Peeker, Binary `PPv2` Codec & SPKI Auditor (`sni_proxyv2_test.go`)

The complete Go test harness below (`go vet ./... && go test -race -v ./...`) validates raw TLS 1.3 `ClientHello` SNI extraction against a live `crypto/tls` handshake over `net.Pipe()`, IPv4/IPv6 binary `PPv2` encoding/decoding, `strict-sni` apex vs. wildcard rejection, SHA-256 SPKI pinning, and automated `haproxy.cfg` auditing:

```go
package sni443

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/netip"
	"testing"
	"time"
)

// ExtractClientHelloSNI parses a raw TLS record (type 0x16 Handshake / 0x01 ClientHello)
// and extracts extension 0x0000 (SNI host_name) without terminating TLS.
func ExtractClientHelloSNI(rec []byte) (string, error) {
	if len(rec) < 5 {
		return "", errors.New("tls record too short")
	}
	if rec[0] != 0x16 {
		return "", fmt.Errorf("not a TLS handshake record: 0x%02x", rec[0])
	}
	recLen := int(binary.BigEndian.Uint16(rec[3:5]))
	if len(rec) < 5+recLen || recLen < 4 {
		return "", errors.New("truncated TLS handshake payload")
	}
	hs := rec[5 : 5+recLen]
	if hs[0] != 0x01 {
		return "", fmt.Errorf("not a ClientHello handshake message: 0x%02x", hs[0])
	}
	hsLen := int(hs[1])<<16 | int(hs[2])<<8 | int(hs[3])
	if len(hs) < 4+hsLen {
		return "", errors.New("truncated ClientHello body")
	}
	body := hs[4 : 4+hsLen]
	if len(body) < 35 {
		return "", errors.New("ClientHello missing version/random/session_id_len")
	}
	pos := 34
	sidLen := int(body[pos])
	pos += 1 + sidLen
	if len(body) < pos+2 {
		return "", errors.New("ClientHello missing cipher_suites_len")
	}
	csLen := int(binary.BigEndian.Uint16(body[pos : pos+2]))
	pos += 2 + csLen
	if len(body) < pos+1 {
		return "", errors.New("ClientHello missing compression_methods_len")
	}
	compLen := int(body[pos])
	pos += 1 + compLen
	if len(body) < pos+2 {
		return "", errors.New("ClientHello has no extensions")
	}
	extTotal := int(binary.BigEndian.Uint16(body[pos : pos+2]))
	pos += 2
	if len(body) < pos+extTotal {
		return "", errors.New("truncated ClientHello extensions")
	}
	exts := body[pos : pos+extTotal]
	for len(exts) >= 4 {
		extType := binary.BigEndian.Uint16(exts[0:2])
		extLen := int(binary.BigEndian.Uint16(exts[2:4]))
		if len(exts) < 4+extLen {
			return "", errors.New("truncated TLS extension")
		}
		extData := exts[4 : 4+extLen]
		exts = exts[4+extLen:]

		if extType == 0x0000 {
			if len(extData) < 2 {
				return "", errors.New("empty server_name list")
			}
			listLen := int(binary.BigEndian.Uint16(extData[0:2]))
			if len(extData) < 2+listLen {
				return "", errors.New("truncated server_name list")
			}
			sniList := extData[2 : 2+listLen]
			for len(sniList) >= 3 {
				nameType := sniList[0]
				nameLen := int(binary.BigEndian.Uint16(sniList[1:3]))
				if len(sniList) < 3+nameLen {
					return "", errors.New("truncated server_name entry")
				}
				if nameType == 0x00 {
					return string(sniList[3 : 3+nameLen]), nil
				}
				sniList = sniList[3+nameLen:]
			}
		}
	}
	return "", errors.New("SNI extension absent")
}

var ppv2Sig = [12]byte{0x0D, 0x0A, 0x0D, 0x0A, 0x00, 0x0D, 0x0A, 0x51, 0x55, 0x49, 0x54, 0x0A}

const pp2TypeAuthority = 0x02

type ProxyV2Header struct {
	Src       netip.AddrPort
	Dst       netip.AddrPort
	Authority string
}

func EncodeProxyV2(h ProxyV2Header) ([]byte, error) {
	if !h.Src.IsValid() || !h.Dst.IsValid() || h.Src.Addr().Is4() != h.Dst.Addr().Is4() {
		return nil, errors.New("ppv2: src and dst must be valid and share IP family")
	}

	var addrBlock bytes.Buffer
	var famProto byte
	if h.Src.Addr().Is4() {
		famProto = 0x11
		s4 := h.Src.Addr().As4()
		d4 := h.Dst.Addr().As4()
		addrBlock.Write(s4[:])
		addrBlock.Write(d4[:])
	} else {
		famProto = 0x21
		s6 := h.Src.Addr().As16()
		d6 := h.Dst.Addr().As16()
		addrBlock.Write(s6[:])
		addrBlock.Write(d6[:])
	}
	var ports [4]byte
	binary.BigEndian.PutUint16(ports[0:2], h.Src.Port())
	binary.BigEndian.PutUint16(ports[2:4], h.Dst.Port())
	addrBlock.Write(ports[:])

	if h.Authority != "" {
		if len(h.Authority) > 255 {
			return nil, errors.New("ppv2: authority TLV exceeds 255 bytes")
		}
		addrBlock.WriteByte(pp2TypeAuthority)
		var tlvLen [2]byte
		binary.BigEndian.PutUint16(tlvLen[:], uint16(len(h.Authority)))
		addrBlock.Write(tlvLen[:])
		addrBlock.WriteString(h.Authority)
	}

	var out bytes.Buffer
	out.Write(ppv2Sig[:])
	out.WriteByte(0x21)
	out.WriteByte(famProto)
	var totalLen [2]byte
	binary.BigEndian.PutUint16(totalLen[:], uint16(addrBlock.Len()))
	out.Write(totalLen[:])
	out.Write(addrBlock.Bytes())
	return out.Bytes(), nil
}

func DecodeProxyV2(buf []byte) (ProxyV2Header, int, error) {
	if len(buf) < 16 || !bytes.Equal(buf[:12], ppv2Sig[:]) {
		return ProxyV2Header{}, 0, errors.New("ppv2: invalid signature or short header")
	}
	if buf[12] != 0x21 {
		return ProxyV2Header{}, 0, fmt.Errorf("ppv2: unsupported ver_cmd 0x%02x", buf[12])
	}
	payLen := int(binary.BigEndian.Uint16(buf[14:16]))
	if len(buf) < 16+payLen {
		return ProxyV2Header{}, 0, errors.New("ppv2: truncated payload")
	}
	pay := buf[16 : 16+payLen]

	var hdr ProxyV2Header
	var off int
	switch buf[13] {
	case 0x11:
		if len(pay) < 12 {
			return ProxyV2Header{}, 0, errors.New("ppv2: short IPv4 addr block")
		}
		var s4, d4 [4]byte
		copy(s4[:], pay[0:4])
		copy(d4[:], pay[4:8])
		sp := binary.BigEndian.Uint16(pay[8:10])
		dp := binary.BigEndian.Uint16(pay[10:12])
		hdr.Src = netip.AddrPortFrom(netip.AddrFrom4(s4), sp)
		hdr.Dst = netip.AddrPortFrom(netip.AddrFrom4(d4), dp)
		off = 12
	case 0x21:
		if len(pay) < 36 {
			return ProxyV2Header{}, 0, errors.New("ppv2: short IPv6 addr block")
		}
		var s6, d6 [16]byte
		copy(s6[:], pay[0:16])
		copy(d6[:], pay[16:32])
		sp := binary.BigEndian.Uint16(pay[32:34])
		dp := binary.BigEndian.Uint16(pay[34:36])
		hdr.Src = netip.AddrPortFrom(netip.AddrFrom16(s6), sp)
		hdr.Dst = netip.AddrPortFrom(netip.AddrFrom16(d6), dp)
		off = 36
	default:
		return ProxyV2Header{}, 0, fmt.Errorf("ppv2: unsupported family 0x%02x", buf[13])
	}

	tlvs := pay[off:]
	for len(tlvs) >= 3 {
		t := tlvs[0]
		l := int(binary.BigEndian.Uint16(tlvs[1:3]))
		if len(tlvs) < 3+l {
			return ProxyV2Header{}, 0, errors.New("ppv2: truncated TLV")
		}
		if t == pp2TypeAuthority {
			hdr.Authority = string(tlvs[3 : 3+l])
		}
		tlvs = tlvs[3+l:]
	}
	if len(tlvs) != 0 {
		return ProxyV2Header{}, 0, errors.New("ppv2: trailing malformed TLV bytes")
	}
	return hdr, 16 + payLen, nil
}

func ComputeSPKIPinSHA256(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return base64.StdEncoding.EncodeToString(sum[:])
}

func VerifyStrictSNIAndPin(cert *x509.Certificate, serverName, expectedSPKIPin string) error {
	if err := cert.VerifyHostname(serverName); err != nil {
		return fmt.Errorf("strict-sni hostname mismatch (%s): %w", serverName, err)
	}
	if expectedSPKIPin != "" {
		gotPin := ComputeSPKIPinSHA256(cert)
		if gotPin != expectedSPKIPin {
			return fmt.Errorf("spki pin mismatch: got %s, want %s", gotPin, expectedSPKIPin)
		}
	}
	return nil
}

type HAProxyEdgeSpec struct {
	HasInspectDelay    bool
	StrictSNI          bool
	AcceptProxyExposed bool
	ExposeFDListeners  bool
	WildcardHasApexSAN bool
}

type AuditFinding struct {
	Code   string
	Detail string
}

func AuditHAProxy443Config(cfg HAProxyEdgeSpec) []AuditFinding {
	var out []AuditFinding
	if !cfg.HasInspectDelay {
		out = append(out, AuditFinding{"MISSING_TCP_INSPECT_DELAY", "L4 mode tcp frontend requires tcp-request inspect-delay before req.ssl_sni ACLs"})
	}
	if !cfg.StrictSNI {
		out = append(out, AuditFinding{"MISSING_STRICT_SNI", "omitting strict-sni allows fallback default cert (e.g. apex) to be served for unknown subdomains"})
	}
	if cfg.AcceptProxyExposed {
		out = append(out, AuditFinding{"UNTRUSTED_ACCEPT_PROXY", "accept-proxy on reachable TCP port allows X-Forwarded/PPv2 client IP spoofing"})
	}
	if !cfg.ExposeFDListeners {
		out = append(out, AuditFinding{"MISSING_SEAMLESS_RELOAD_SOCK", "missing stats socket expose-fd listeners drops queued SYNs on reload"})
	}
	if !cfg.WildcardHasApexSAN {
		out = append(out, AuditFinding{"WILDCARD_APEX_SAN_GAP", "wildcard *.example.com certificate does not cover apex example.com without explicit apex SAN"})
	}
	return out
}

func testSelfSignedCert(t *testing.T, cn string, sans []string) *x509.Certificate {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: cn},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		DNSNames:     sans,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("ParseCertificate: %v", err)
	}
	return cert
}

func TestLiveClientHelloSNIProxyV2SPKIAndAudit(t *testing.T) {
	cConn, sConn := net.Pipe()
	defer cConn.Close()
	defer sConn.Close()

	errCh := make(chan error, 1)
	go func() {
		tc := tls.Client(cConn, &tls.Config{ServerName: "portal.example.com", InsecureSkipVerify: true})
		_ = tc.Handshake()
		errCh <- nil
	}()

	buf := make([]byte, 2048)
	n, err := sConn.Read(buf)
	if err != nil {
		t.Fatalf("sConn.Read ClientHello: %v", err)
	}
	_ = sConn.Close()
	<-errCh

	sni, err := ExtractClientHelloSNI(buf[:n])
	if err != nil {
		t.Fatalf("ExtractClientHelloSNI: %v", err)
	}
	if sni != "portal.example.com" {
		t.Fatalf("got SNI %q, want portal.example.com", sni)
	}

	for _, tc := range []ProxyV2Header{
		{Src: netip.MustParseAddrPort("198.51.100.10:54321"), Dst: netip.MustParseAddrPort("203.0.113.44:443"), Authority: "portal.example.com"},
		{Src: netip.MustParseAddrPort("[2001:db8:1::10]:51234"), Dst: netip.MustParseAddrPort("[2001:db8:2::443]:443"), Authority: "k8s.example.com"},
	} {
		wire, err := EncodeProxyV2(tc)
		if err != nil {
			t.Fatalf("EncodeProxyV2: %v", err)
		}
		got, consumed, err := DecodeProxyV2(wire)
		if err != nil || consumed != len(wire) {
			t.Fatalf("DecodeProxyV2 failed: err=%v consumed=%d len=%d", err, consumed, len(wire))
		}
		if got != tc {
			t.Fatalf("PPv2 mismatch: got %+v, want %+v", got, tc)
		}
	}
	if _, _, err := DecodeProxyV2([]byte("PROXY TCP4 198.51.100.1 203.0.113.1 123 443\r\n")); err == nil {
		t.Fatal("expected v1 ASCII header to be rejected by binary PPv2 decoder")
	}

	apexCert := testSelfSignedCert(t, "example.com", []string{"example.com"})
	if err := VerifyStrictSNIAndPin(apexCert, "portal.example.com", ""); err == nil {
		t.Fatal("expected apex certificate (example.com) to fail hostname check for portal.example.com")
	}

	wildCert := testSelfSignedCert(t, "*.example.com", []string{"*.example.com", "example.com"})
	pin := ComputeSPKIPinSHA256(wildCert)
	if err := VerifyStrictSNIAndPin(wildCert, "portal.example.com", pin); err != nil {
		t.Fatalf("expected wildcard cert + matching SPKI pin to succeed: %v", err)
	}
	if err := VerifyStrictSNIAndPin(wildCert, "a.b.example.com", pin); err == nil {
		t.Fatal("expected multi-label subdomain a.b.example.com to fail single-label *.example.com")
	}
	if err := VerifyStrictSNIAndPin(wildCert, "portal.example.com", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="); err == nil {
		t.Fatal("expected mismatched SPKI pin to fail closed")
	}

	findings := AuditHAProxy443Config(HAProxyEdgeSpec{AcceptProxyExposed: true})
	if len(findings) != 5 {
		t.Fatalf("expected 5 audit findings on broken config, got %d: %+v", len(findings), findings)
	}
	clean := AuditHAProxy443Config(HAProxyEdgeSpec{
		HasInspectDelay:    true,
		StrictSNI:          true,
		AcceptProxyExposed: false,
		ExposeFDListeners:  true,
		WildcardHasApexSAN: true,
	})
	if len(clean) != 0 {
		t.Fatalf("expected 0 findings on hardened config, got %+v", clean)
	}
}
```

---

## 5. Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Observable Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **Apex Cert Served for Subdomain** | Missing `strict-sni` allows HAProxy fallback to default alphabetical cert | `openssl s_client` shows `CN=example.com` for `portal.example.com` | Add `strict-sni` + explicit `crt-list` mapping |
| **`req.ssl_sni` Always Empty in `mode tcp`** | `tcp-request inspect-delay` omitted, so ACLs evaluate before `ClientHello` arrives | All traffic falls through to `default_backend` intermittently | Add `tcp-request inspect-delay 5s` + `accept if { req.ssl_hello_type 1 }` |
| **Wildcard `*.example.com` Rejects Apex** | Per RFC 6125, `*.example.com` excludes apex `example.com` and `a.b.example.com` | `portal.example.com` passes TLS while `https://example.com` fails | Issue SANs covering both `example.com` and `*.example.com` |
| **Rogue Port-443 Listener Conflict** | Another web proxy (e.g., nginx/caddy) already bound `:443` ahead of HAProxy | HAProxy fails start with `cannot bind socket (0.0.0.0:443)` | Keep HAProxy exclusive owner of `:443`; move web backends behind `abns@` |
| **Client IP Spoofing via `accept-proxy`** | Internal TCP `accept-proxy` port reachable from untrusted LAN/cluster hosts | Attacker sends fake PPv2 header (`127.0.0.1`) to bypass IP ACLs | Bind `accept-proxy` exclusively on `abns@` / Unix sockets or `nftables`-gated loopback |
| **Double PROXY Protocol Header Failure** | `send-proxy-v2` pointed at a backend that does not enable `accept-proxy` (or vice versa) | Instant TLS handshake reset (`SSL_ERROR_SYSCALL`) with garbage `0D 0A` logs | Match `send-proxy-v2` <-> `accept-proxy` symmetrically on every hop |
| **SYN Backlog Drops on Reload** | `systemctl reload haproxy` closes old listening FD without `expose-fd listeners` | Transient `ECONNRESET` / dropped connections under steady `:443` load | Configure `stats socket ... expose-fd listeners` + `-x /run/haproxy/admin.sock` |
| **SPKI Pin Breaks After ACME Renewal** | Client pinned leaf X.509 certificate fingerprint instead of SPKI SHA-256 hash | Federated peer links fail cleanly on day 60–90 after Let's Encrypt renew | Pin **SPKI SHA-256** + reuse keypair (or ship primary + backup SPKI pins) |
| **Non-Atomic Cert Write Breaks Reloads** | Writing `.key` and `.crt` separately leaves HAProxy reading half-updated `.pem` | Reload fails with `inconsistencies between private key and certificate` | Use atomic `set ssl cert` + `commit ssl cert` via Runtime API (or atomic `rename`) |
| **`TPROXY` Return-Path Asymmetry** | Backend replies directly to client IP instead of routing back through HAProxy | SYN-ACK leaves backend directly; handshake stalls completely | Use `PPv2` over `abns@` where supported, or enforce symmetric `TPROXY` gateway routing |
| **Silent Logs Under `chroot`** | `log /dev/log` resolves inside the jail, so the host syslog socket is invisible to the worker | Zero HAProxy logs despite a valid config and a running process | Point rsyslog at the jail (`$AddUnixListenSocket /var/lib/haproxy/dev/log`) or log to UDP `127.0.0.1:514` |

---

## Closing Thought

Giving **`HAProxy`** exclusive ownership of `:443` eliminates port contention and wrong-certificate surprises without forcing every workload through the same trust boundary. Inspect `ClientHello` SNIs cleanly in `mode tcp` (`tcp-request inspect-delay`), keep mTLS and SHA-256 SPKI-pinned services untouched at Layer 4 with `PPv2`, route decrypted HTTP apps across an unreachable `abns@` socket into `strict-sni` `crt-list` termination, preserve every queued SYN across reloads with `SCM_RIGHTS`, and rotate ACME certs atomically over the Runtime API.
