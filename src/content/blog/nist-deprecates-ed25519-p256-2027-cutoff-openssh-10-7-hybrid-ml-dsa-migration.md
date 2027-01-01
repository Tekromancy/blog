---
title: "Ed25519 Deprecated Overnight: Inside NIST's Accelerated Dec 31, 2027 Cutoff, OpenSSH 10.7 Composite Keys, and the Linux Post-Quantum Migration"
description: "Dissecting NIST's December 30, 2026 immediate deprecation of Ed25519 and ECDSA P-256, the eight-year pull-forward from IR 8547, why 112-bit RSA-2048 outlives 128-bit 256-bit curves, the post-2027 hybrid and legacy verification carve-outs, and zero-outage Linux migrations across OpenSSH 10.7, Go 1.24+/Traefik, TLS 1.3, Nginx, Certbot, OpenSSL 3.5+ ML-KEM-1024 WireGuard PSK rotation, Git/artifact dual signing, and RFC 9964 JWT/WebAuthn passkeys."
pubDate: "2026-12-31"
updatedDate: "2026-12-31"
heroImage: "70.jpg"
tags: ["cryptography", "security", "linux", "openssh", "tls", "wireguard", "post-quantum", "nist"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

For the past decade, every Linux hardening checklist gave the exact same two-line cryptographic advice: *ban RSA-2048/DSA, switch `ssh-keygen` to `ed25519`, and move TLS certificates to `ECDSA P-256` (`prime256v1`).* It was fast, side-channel resistant by design, tiny on the wire (32-byte public keys, 64-byte signatures), and universally supported across OpenSSH, OpenSSL, WireGuard, Git, Sigstore, and JOSE/JWT stacks.

On **December 30, 2026**, that era ended overnight.

**NIST** formally **deprecated `Ed25519`**, **`ECDSA P-256` (`secp256r1`)**, and every elliptic curve smaller than 384 bits **effective immediately**, pulling their final cutoff forward by **eight years**—**disallowing standalone use for new signatures and key exchanges after December 31, 2027**. The revised schedule supersedes the October 27, 2026 **NIST IR 8547** baseline (which had given Ed25519 and P-256 until 2030/2035) and landed alongside a five-agency **USG Follow-Up Joint Statement on Post-Quantum Cryptography** issued by **ODNI, ONCD, NSA, CISA, and NIST**.

Even more startling for production Linux operators: two days earlier (**December 28, 2026**), **OpenSSH 10.7** quietly dropped `Ed25519` as the default `ssh-keygen` key type in favor of **ECDSA P-384**, shipped `ssh-mldsa87-p384` composite keys, and demoted `curve25519-sha256` below P-384 and P-521 in key-exchange preference. And in **Q1 2027**, major cloud and browser root programs begin rejecting P-256 certificate requests and, by March, public P-256 CA chains.

This dispatch dissects the exact transition timeline, why 112-bit-strength `RSA-2048` now outlasts, under NIST's schedule, 128-bit `Ed25519` under NIST rules, the two explicit post-2027 carve-outs (composite hybrids and timestamped legacy verification), and concrete zero-outage Linux migration playbooks across **OpenSSH 10.7**, **OpenSSL 3.5+ `ML-KEM-1024` WireGuard PSK rotation**, **TLS 1.3 / Go 1.24+ / Traefik / Certbot / Nginx**, **`ML-DSA` payload sizing**, **Git/dual artifact signing**, and **RFC 9964 (`ML-DSA` in JOSE/JWT & WebAuthn COSE passkeys)**.

---

## 1. The Accelerated Extinction Schedule (Oct 2026 – Dec 2032)

The compressed timeline leaves almost no room for passive "wait for the distro upgrade" roadmaps. Every date below represents a hard standards, upstream-default, or WebPKI trust-store inflection point:

![Dark Cyberpunk Cryptographic Transition Timeline Showing Tier 1 Immediate Disallowance, Tier 2 2027 Exit for Under-384-Bit Curves, and Tier 3 Bridge into FIPS 203/204/205 Lattice Vaults](/images/nist-ed25519-p256-2027-cutoff-timeline.jpg)
*Figure 1: NIST's December 30, 2026 schedule compresses the classical-to-lattice transition into three urgency corridors—immediately disallowing DSA/FIPS-186 DH (left, crimson), forcing standalone `<384-bit` curves (`Ed25519`, `P-256`) out during 2027 (center, amber), and routing `P-384`/`RSA-3072+` bridges into `FIPS 203/204/205` post-quantum modules (right, cyan/emerald).*

```text
+------------------------------------------------------------------------------------+
|              ACCELERATED POST-QUANTUM CUTOFF TIMELINE (OCT 2026 - 2032)            |
+------------------------------------------------------------------------------------+
|                                                                                    |
|  2026-10-27   NIST IR 8547 Baseline (SUPERSEDED)                                   |
|               └── Classical PQ-vulnerable algos: Deprecate >2030, Disallow >2035   |
|                                                                                    |
|  2026-12-28   OpenSSH 10.7 Released                                                |
|               ├── ssh-keygen default flips: ed25519  --->  ecdsa (P-384)           |
|               ├── Adds composite key: ssh-mldsa87-p384                             |
|               └── KEX preference demotes curve25519-sha256 below P-384 & P-521     |
|                                                                                    |
|  2026-12-30   NIST + 5-Agency Coalition (ODNI, ONCD, NSA, CISA, NIST)              |
|               ├── [DISALLOWED NOW]  DSA & FIPS 186 Finite-Field DH                 |
|               └── [DEPRECATED NOW]  All curves < 384 bits (Ed25519, P-256, P-224)  |
|                                                                                    |
|  2027 Q1      Cloud & Browser P-256 CA Trust-Store Cutoffs                         |
|               ├── 2027-01-06  AWS ACM ACME rejects P-256 certificate requests      |
|               ├── 2027-01-15  Apple bars CA signing with P-256                     |
|               ├── 2027-02-23  Windows removes P-256 root trust                     |
|               └── 2027-03-15  Chrome, Edge, Firefox & Apple distrust P-256 chains  |
|                                                                                    |
|  >2027-12-31  STANDALONE <384-BIT CURVES DISALLOWED (8-year pull-forward)          |
|               └── No new standalone Ed25519/P-256 signatures or P-256 KEX (X25519 is unnamed in NIST's schedule; treat it as exposed, not scheduled)         |
|                   (Legacy pre-2028 verification & PQ hybrids remain permitted)     |
|                                                                                    |
|  >2028-12-31  LARGER CLASSICAL PRIMITIVES DEPRECATED                               |
|               └── P-384, P-521, Ed448, RSA-2048+, Safe-Prime DH >= 2048 bits       |
|                                                                                    |
|  >2032-12-31  FULL CLASSICAL DISALLOWANCE                                          |
|               └── Mandatory shift to FIPS 203 (ML-KEM), 204 (ML-DSA), 205 (SLH-DSA)|
|                                                                                    |
+------------------------------------------------------------------------------------+
```

| Milestone Date | Authority / Upstream | Operational Impact |
| :--- | :--- | :--- |
| **Oct 27, 2026** | NIST (`IR 8547`) | Initial baseline: quantum-vulnerable public-key algorithms deprecated after 2030, disallowed after 2035. |
| **Dec 28, 2026** | OpenSSH `10.7` | `ssh-keygen` defaults to `ecdsa-sha2-nistp384`, adds `ssh-mldsa87-p384` composite keys, moves `curve25519-sha256` below P-384/P-521 in KEX order. |
| **Dec 30, 2026** | NIST + ODNI/ONCD/NSA/CISA | Immediate deprecation of `Ed25519`, `P-256`, `P-224`; immediate disallowance of DSA and FIPS 186 finite-field DH. |
| **Jan 6, 2027** | AWS Certificate Manager | ACME endpoint rejects new `P-256` CSRs. |
| **Jan 15, 2027** | Apple Root Program | Bars CA signing with `P-256`. |
| **Feb 23, 2027** | Microsoft Windows | Removes `P-256` root trust. |
| **Mar 15, 2027** | Chrome / Edge / Firefox / Apple | Publicly distrusts `P-256` CA certificate chains across browsers. |
| **After Dec 31, 2027** | NIST | Standalone `Ed25519`, `P-256`, and all curves `<384` bits disallowed for new signatures and key exchanges. |
| **After Dec 31, 2028** | NIST | `P-384`, `P-521`, `Ed448`, `RSA-2048+`, and `2048-bit+` safe-prime DH enter deprecated status. |
| **After Dec 31, 2032** | NIST | All remaining quantum-vulnerable classical public-key algorithms disallowed in favor of `ML-KEM`, `ML-DSA`, and `SLH-DSA`. |

---

## 2. Why NIST Pulled the Cutoff Forward by Eight Years

NIST and the five-agency coalition cited two catalysts behind the sudden acceleration:
1. Steady hardware progress toward a **cryptanalytically relevant quantum computer (CRQC)**.
2. **Mathematical and cryptanalytic advances recently disclosed by U.S. frontier advanced-AI ("SI") labs** affecting traditional public-key cryptography.

Two critical clarifications keep panic grounded in engineering reality:
- **No active exploit in the wild today:** Neither NIST nor the joint statement indicates that `Ed25519` or `P-256` is actively broken right now—an earlier December joint assessment explicitly noted no immediate, widespread break.
- **Post-quantum lattice and hash standards are unaffected:** NIST confirmed that **FIPS 203 (`ML-KEM`)**, **FIPS 204 (`ML-DSA`)**, and **FIPS 205 (`SLH-DSA`)** remain completely intact.

### The Three Urgency Tiers — And the RSA-2048 vs. Ed25519 Paradox

Because the newly disclosed mathematical risk falls **unevenly across algebraic structures**, the coalition did **not** retire primitives by classical bit strength. Instead, classical algorithms were split into three distinct tiers:

1. **Tier 1 — Mitigate Immediately:**
   - `DSA` signatures (already withdrawn for signing in 2023; legacy verification only).
   - Deprecated VPN Diffie-Hellman groups (**IKE groups 22, 23, and 24** — group 22 was already disallowed; 23/24 are 2048-bit primes with small subgroups, not `< 2048`-bit groups).
   - Finite-field Diffie-Hellman/MQV using FIPS 186-type parameters — **disallowed now** in NIST's schedule.
   - Elliptic-curve pairing-based cryptography (such as **`BLS12-381`**): the joint statement says mitigate immediately; NIST's schedule does not itself mark pairings disallowed.
2. **Tier 2 — Exit During 2027 (Deprecated Now, Disallowed After Dec 31, 2027):**
   - Prime-field elliptic curves smaller than 384 bits—explicitly naming **`Ed25519`** and **`ECDSA`/`ECDH P-256`** (`prime256v1`/`secp256r1`), as well as `P-224`.
   - *What "deprecated" actually means in 2027:* Nothing switches off automatically inside your kernel or runtime today, and non-federal operators are not legally bound unless contractually tied to NIST/FIPS compliance (FedRAMP, CMMC, GovCloud, regulated finance). However, upstream defaults and browser trust stores are moving *ahead* of the NIST cutoff—relying parties must manage the supply-chain breakages as they land.
3. **Tier 3 — Bridge Until 2028–2032 (Acceptable Through Dec 31, 2028):**
   - **`P-384`**, **`P-521`**, **`RSA-2048+`** (with **`RSA-3072+`** preferred by NSA CA guidance and European agencies), and safe-prime DH `>= 2048` bits.
   - **The Structural Paradox:** Under classical complexity, `RSA-2048` delivers **~112 bits** of security while `Ed25519` delivers **~128 bits**. Yet under the December 30, 2026 rules, **112-bit `RSA-2048` outlasts 128-bit `Ed25519`**, because `RSA` rests on the integer factorization problem rather than smaller elliptic curves!
   - **Watch the `Ed448` Nuance:** While NIST's table groups `Ed448` with `P-384` through 2028, the five-agency joint statement explicitly urges moving quickly off *all* prime-field curves other than `P-384` and `P-521`. Do **not** build a 2027 migration plan around `Ed448`—jump straight to `P-384` as a short bridge or composite `ML-DSA` / `ML-KEM`.

---

## 3. The Two Post-2027 Survival Carve-Outs: Composite Hybrids & Timestamped Verification

NIST carved out two explicit exceptions to prevent a hard flag-day outage on **January 1, 2028**:

![Dark Cyberpunk PCB Dataflow Schematic Showing Dual-Rail Classical Curve and Post-Quantum Lattice Combiner Feeding SSH, TLS 1.3, and WireGuard Modules](/images/hybrid-pq-composite-ssh-tls-wireguard.jpg)
*Figure 2: Dual-rail hybrid construction—pairing an otherwise-disallowed 256-bit classical curve (top, amber) with a FIPS-validated post-quantum lattice primitive (bottom, emerald) through a strict combiner / logical `AND` gate yields an approved composite that remains compliant past December 31, 2027 across SSH, TLS 1.3, and WireGuard.*

### Carve-Out 1: Composite / Hybrid Schemes Stay Valid Indefinitely

An otherwise disallowed 256-bit curve remains compliant **after December 31, 2027** when combined as one input into an approved post-quantum composite scheme:

$$k_{\text{session}} = \text{KDF}\!\left(\text{SS}_{\text{X25519}} \;\parallel\; \text{SS}_{\text{ML-KEM-768}}\right)$$

$$\text{Verify}_{\text{dual}}\!\left(m, (\sigma_{\text{Ed25519}}, \sigma_{\text{ML-DSA}})\right) = \text{Verify}_{\text{Ed25519}}(m, \sigma_{\text{Ed25519}}) \;\land\; \text{Verify}_{\text{ML-DSA}}(m, \sigma_{\text{ML-DSA}})$$

That keeps all of the following valid past the 2027 cutoff, with **no end date in the current schedule** (NIST says it will update the schedule as research lands):
- **TLS 1.3 hybrid KEX:** `X25519MLKEM768`
- **SSH hybrid KEX:** `mlkem768x25519-sha256`
- **Dual signatures:** `Ed25519 + ML-DSA` (provided the verifier strictly enforces **both** signatures via logical `AND`—never `OR`!)

> **The FIPS 140 Validation Trap:** The composite carve-out is about algorithm approval, not module validation. In regulated environments the implementation still has to live inside a FIPS 140-validated module boundary — an unvalidated pure-Rust or vendored C `ML-KEM` beside `X25519` was never going to pass a FIPS audit, in 2027 or 2028. Verify how your module's certificate covers the hybrid before assuming the carve-out saves you.

### Carve-Out 2: Legacy Signature Verification vs. Interactive Session Signing

After December 31, 2027, verifiers may still validate historical `Ed25519` signatures created **before 2028** (and decrypt or recompute keys for previously protected archives).

Where teams get burned is confusing *archival verification* with **interactive authentication**:
- **Allowed post-2027:** Verifying a 2027 Git commit tag or OS package signed before 2028.
- **Disallowed post-2027:** SSH logins, TLS 1.3 `CertificateVerify` handshakes, OCSP/CRL signing, and `EdDSA`/`ES256` JWT issuance. Every handshake or token mints a **fresh signature**, which counts as disallowed *new protection*.

For long-lived software releases, firmware images, or container SBOMs signed with `Ed25519` during 2027, attach an **RFC 3161 external timestamp token** signed by a **non-256-bit timestamp authority** (`P-384` or `RSA-3072+`) **before December 31, 2027** so verifiers can cryptographically prove the signature predates 2028:

```bash
# Attach a P-384 / RSA-3072+ RFC 3161 timestamp to a 2027 Ed25519 release signature
RELEASE_SIG="my-service-v2.4.0-linux-amd64.tar.zst.ed25519.sig"

# 1. Generate SHA-384 timestamp query covering the detached Ed25519 signature
openssl ts -query -data "${RELEASE_SIG}" -sha384 -cert -no_nonce -out "${RELEASE_SIG}.tsq"

# 2. Submit to a compliant non-256-bit RFC 3161 TSA (verify TSA leaf cert is P-384 or RSA-3072+)
curl -sS -H "Content-Type: application/timestamp-query" \
  --data-binary @"${RELEASE_SIG}.tsq" \
  https://timestamp.example.org/rfc3161 -o "${RELEASE_SIG}.tsr"

# 3. Verify the timestamp token locally and archive .sig + .tsr alongside the artifact
openssl ts -verify -data "${RELEASE_SIG}" -in "${RELEASE_SIG}.tsr" \
  -CAfile /etc/ssl/certs/ca-certificates.crt
```

---

## 4. Production Replacement Matrix & The Four Operational Traps

| Workload / Surface | Affected 256-Bit Primitive | Classical Bridge (Valid to 2028 / 2032) | Post-Quantum / Hybrid Target |
| :--- | :--- | :--- | :--- |
| **SSH Auth & KEX** | `ssh-ed25519`, `curve25519-sha256` | `ecdsa-sha2-nistp384` or `RSA-3072+` | `ssh-mldsa44-ed25519` (10.6+) or `ssh-mldsa87-p384` (10.7+); `mlkem768x25519-sha256` KEX |
| **WireGuard & VPNs** | `X25519` ECDH; IKE Group 19/31 | 256-bit `PresharedKey` per WireGuard peer; IKE Group 20 (`P-384`) | PQ-KEM-derived WireGuard PSK (pending WireGuard v2); IPsec multiple-KE (RFC 9370) carrying `ML-KEM` (draft-ietf-ipsecme-ikev2-mlkem) |
| **TLS 1.3 & ACME** | `ECDSA P-256` certs (`prime256v1`); `X25519` | `ECDSA P-384` (`secp384r1`) or `RSA-3072+` certs | `X25519MLKEM768` KEX (OpenSSL 3.5+); `ML-DSA` or Merkle Tree Certs |
| **Code, Git, GPG & JWTs** | `Ed25519`, `EdDSA`, `ES256` | `ES384` (`P-384`) or `RSA-3072+` | `ML-DSA-65` (NIST's recommended default parameter set) or dual `Ed25519 + ML-DSA` signatures |

Four real-world operational traps routinely break Linux fleets during 2027 rotations. Here is how to audit and fix each one before it pages you.

### Trap 1: OpenSSH 10.7 Pre-Upgrade Gotchas, Fleet Inventory & Composite Keys

Good news first: existing `ssh-ed25519` keys in `~/.ssh/authorized_keys` **still work** in OpenSSH 10.7. Where endpoints aren't yet on OpenSSH 10.6+ (including external Git forges like GitHub), the immediate recommendation is **`ecdsa -b 384`** (or **`RSA-4096`**).

Before upgrading `openssh-client` or appliance images to **10.7**, handle two breaking behavioral changes:

1. **Drain multiplexed `ControlMaster` sockets first:** OpenSSH 10.7 changed how `%C` and `%j` `ControlPath` tokens are hashed. Close existing multiplexed sockets before upgrading so live sessions do not hang or mismatch:
   ```bash
   # Drain active ControlPath sockets before upgrading openssh-client
   for sock in ~/.ssh/ctl/* ~/.ssh/master-*; do
     [ -S "$sock" ] && ssh -S "$sock" -O exit dummy 2>/dev/null || rm -f "$sock"
   done
   ```
2. **Audit scripts copying from `/proc` over `scp`:** OpenSSH 10.7 blocks SFTP reads of Linux `procfs` files (`Permission denied`, even as `root`), and modern `scp` uses SFTP by default. Replace `scp host:/proc/...` in health checks and diagnostics with streamed reads instead of weakening `sftp-server -O allow-procfs`:
   ```bash
   # Safe replacement on OpenSSH 10.7+ without re-enabling procfs over SFTP
   ssh root@node01.example.internal 'cat /proc/spl/kstat/zfs/arcstats' > arcstats.txt
   ```

Where you control **both** client and `sshd` on **OpenSSH 10.6/10.7+**, jump straight to composite keys (`ssh-mldsa44-ed25519` or `ssh-mldsa87-p384`) so you avoid a *second* painful key rotation when `P-384` enters deprecation after December 31, 2028. Remember: **the next OpenSSH release plans to disable `<384-bit` prime-field ECDH in `sshd` by default.**

Use OpenSSH 10.7's new **`ssh-keyscan -O json`** flag alongside OpenSSH 10.6+'s default `WarnWeakCrypto` logs to build a fleet-wide host-key and KEX inventory immediately:

```bash
# 1. Inventory host keys and KEX exposure across your bastion/cluster list (OpenSSH 10.7+)
ssh-keyscan -O json -f /etc/ansible/ssh_hosts.txt \
  | jq -r 'select(.hostkey.type == "ssh-ed25519" or .hostkey.type == "ecdsa-sha2-nistp256") | "\(.host)\t\(.port)\t\(.hostkey.type)"'

# 2. Hunt lagging non-PQ SSH clients in auth logs (OpenSSH 10.6+ WarnWeakCrypto default)
journalctl -u ssh -u sshd --since "7 days ago" --no-pager 2>/dev/null \
  | grep "is not using a post-quantum key exchange algorithm" \
  || grep "is not using a post-quantum key exchange algorithm" /var/log/auth.log /var/log/messages 2>/dev/null

# 3. Generate composite PQ keys where client + sshd run OpenSSH 10.7+ (avoids a 2028 re-rotation)
ssh-keygen -t mldsa87-p384 -C "ops@bastion-2027" -f ~/.ssh/id_mldsa87_p384

# 4. Alternative composite key for OpenSSH 10.6+ hosts (permitted post-2027 under the NIST hybrid rule)
ssh-keygen -t mldsa44-ed25519 -C "ops@hybrid-2027" -f ~/.ssh/id_mldsa44_ed25519

# 5. Generate a P-384 bridge key for GitHub / legacy OpenSSH <10.6 hosts
ssh-keygen -t ecdsa -b 384 -C "github-bridge@2027" -f ~/.ssh/id_ecdsa_p384

# 6. Hardware FIDO2 security keys (requires token firmware with ES384 / P-384 support)
ssh-keygen -t ecdsa384-sk -O resident -O verify-required -f ~/.ssh/id_ecdsa384_sk -C "ops@fido-p384"
```

Use a **two-stage zero-lockout `sshd_config` cutover**. During Stage 1, generate composite and P-384 host keys alongside existing Ed25519 keys so older monitoring clients continue connecting while you audit and upgrade:

```bash
# Generate composite (10.7+) and P-384 host keys on each server
sudo ssh-keygen -t mldsa87-p384 -f /etc/ssh/ssh_host_mldsa87_p384_key -N ""
sudo ssh-keygen -t ecdsa -b 384 -f /etc/ssh/ssh_host_ecdsa_p384_key -N ""
```

```text
# /etc/ssh/sshd_config.d/10-pq-2027.conf
# Stage 1: Prefer PQ-hybrid KEX first, then >=384-bit ECDH & safe-prime DH bridges
KexAlgorithms mlkem768x25519-sha256,sntrup761x25519-sha512,ecdh-sha2-nistp384,ecdh-sha2-nistp521,diffie-hellman-group16-sha512

# Serve composite, P-384, and legacy Ed25519 host keys concurrently during transition
HostKey /etc/ssh/ssh_host_mldsa87_p384_key
HostKey /etc/ssh/ssh_host_ecdsa_p384_key
HostKey /etc/ssh/ssh_host_ed25519_key

# Prefer composite ML-DSA-87 + P-384 host/user signatures, incl. certs and FIDO2 P-384 keys
HostKeyAlgorithms ssh-mldsa87-p384,ssh-mldsa44-ed25519,ecdsa-sha2-nistp384,rsa-sha2-512,ssh-ed25519
PubkeyAcceptedAlgorithms ssh-mldsa87-p384,ssh-mldsa87-p384-cert-v01@openssh.com,ssh-mldsa44-ed25519,ecdsa-sha2-nistp384,ecdsa-sha2-nistp384-cert-v01@openssh.com,sk-ecdsa-sha2-nistp384@openssh.com,rsa-sha2-512,ssh-ed25519

WarnWeakCrypto yes
```

Always validate syntax with `sudo sshd -t && sudo systemctl reload sshd` and verify login in a *second* terminal before closing your session. In **Stage 2** (before December 31, 2027), once `authorized_keys` and logs show 0% legacy key usage, remove `HostKey /etc/ssh/ssh_host_ed25519_key`, drop `,ssh-ed25519` from both algorithm lists, and audit CI/CD, Terraform, and Ansible node-bootstrap scripts so nothing still invokes bare `ssh-keygen -t ed25519`.

### Trap 2: WireGuard Mesh Links (`X25519`)

Standalone `X25519` ECDH is **not a NIST-approved algorithm and is never named in the Dec 30 schedule** — so there is no NIST date for it, only the joint statement's prime-field-curve warning hanging over its sibling `Ed25519`, which means NIST-mandated environments cannot run stock WireGuard without an approved wrapper or IPsec underlay (**IKE Group 20 `P-384`** + RFC 9370 `ML-KEM`, stripping disallowed IKE groups `1, 2, 5, 22, 23, 24`).

For non-federal sovereign meshes, mixing WireGuard's built-in 256-bit symmetric **`PresharedKey`** into every peer session hardens the `Noise_IKpsk2` chaining key against Harvest-Now-Decrypt-Later immediately—and rotating that PSK dynamically via **Rosenpass** (`Classic McEliece 460896` + `ML-KEM`) gives you ephemeral post-quantum forward secrecy right now (see our full deployment walkthrough in [Post-Quantum WireGuard & Zero-Trust Mesh: Hybrid ML-KEM (Kyber) Key Exchange with Rosenpass](https://tekromancy.com/blog/post-quantum-wireguard-hybrid-ml-kem-rosenpass-mesh/)).

```bash
# Quick audit: find any active WireGuard peers running with an empty (all-zero) PresharedKey
wg show all preshared-keys | awk '$3 == "(none)" { print "EXPOSED_X25519_ONLY:", $1, $2 }'

# Immediate static PSK remediation (better than naked X25519; rotate dynamically for PQ-FS)
PSK=$(wg genpsk)
wg set wg0 peer <PEER_BASE64_PUBKEY> preshared-key <(printf '%s\n' "$PSK")
```

#### Zero-Daemon Dynamic `ML-KEM-1024 + HKDF-SHA256` PSK Rotation (OpenSSL 3.5+)

A static PSK still leaves previously captured traffic exposed if the key file leaks years later. If you don't want an extra daemon or kernel module alongside WireGuard, standard Linux nodes running **OpenSSL 3.5+** can rotate per-peer PSKs every few hours on a `systemd` timer by encapsulating a **`ML-KEM-1024`** secret (1,568-byte ciphertext, 32-byte shared secret), mixing a 32-byte classical salt nonce via `HKDF-SHA256` bound to the interface and ordered peer public keys, and hot-injecting the result with `wg set`:

```bash
# 1. One-time Responder setup (e.g., hub router or ingress gateway):
umask 077
sudo mkdir -p /etc/wireguard/pq
openssl genpkey -algorithm ML-KEM-1024 -out /etc/wireguard/pq/node_mlkem1024.key
openssl pkey -in /etc/wireguard/pq/node_mlkem1024.key -pubout -out /etc/wireguard/pq/node_mlkem1024.pub

# 2. Initiator rotation job (run via systemd timer over an authenticated SSH/control channel):
WG_IFACE="wg0"
INIT_WG_PUB="$(sudo wg show "$WG_IFACE" public-key)"
RESP_WG_PUB="<RESPONDER_WG_PUBKEY>"
RESP_HOST="hub.example.internal"

TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT
chmod 700 "$TMPDIR"

# Encapsulate against Responder's ML-KEM-1024 public key
openssl pkeyutl -encap -pubin \
  -inkey "/etc/wireguard/pq/${RESP_HOST}_mlkem1024.pub" \
  -out "$TMPDIR/ct.bin" \
  -secret "$TMPDIR/pq_ss.bin"

# Mix a 32-byte random salt nonce for domain separation (it is sent to the responder;
# it is NOT a second secret — secrecy rests on the ML-KEM shared secret)
openssl rand 32 > "$TMPDIR/classical_salt.bin"

# Derive 32-byte Base64 WireGuard PSK via HKDF-SHA256 bound to iface + ordered peer keys
python3 - "$TMPDIR/pq_ss.bin" "$TMPDIR/classical_salt.bin" "$WG_IFACE:$INIT_WG_PUB:$RESP_WG_PUB" > "$TMPDIR/wg.psk" <<'PY'
import base64, hashlib, hmac, sys
ikm = open(sys.argv[1], "rb").read()
salt = open(sys.argv[2], "rb").read()
info = sys.argv[3].encode()
prk = hmac.new(salt, ikm, hashlib.sha256).digest()
okm = hmac.new(prk, info + b"\x01", hashlib.sha256).digest()
print(base64.b64encode(okm).decode())
PY

# Ship the responder script first (a heredoc and a pipe cannot both own ssh's stdin),
# then stream ciphertext+salt to it. NOTE: the two `wg set` calls are not atomic —
# handshakes fail in the brief window where only one side has the new PSK, so rotate
# on a cadence your peers tolerate, or coordinate a two-phase commit.
ssh "root@${RESP_HOST}" 'cat > /usr/local/lib/wg-pq-rotate.py' <<'REMOTE_PY'
import base64, hashlib, hmac, subprocess, sys, tempfile
iface, peer_pub, info = sys.argv[1], sys.argv[2], sys.argv[3].encode()
blob = sys.stdin.buffer.read()
ct, salt = blob[:1568], blob[1568:1600]  # ML-KEM-1024 ciphertext = 1,568 bytes
with tempfile.TemporaryDirectory() as d:
    ct_p, ss_p, psk_p = f"{d}/ct", f"{d}/ss", f"{d}/psk"
    open(ct_p, "wb").write(ct)
    subprocess.run(["openssl", "pkeyutl", "-decap", "-inkey", "/etc/wireguard/pq/node_mlkem1024.key", "-in", ct_p, "-secret", ss_p], check=True)
    prk = hmac.new(salt, open(ss_p, "rb").read(), hashlib.sha256).digest()
    okm = hmac.new(prk, info + b"\x01", hashlib.sha256).digest()
    open(psk_p, "w").write(base64.b64encode(okm).decode() + "\n")
    subprocess.run(["wg", "set", iface, "peer", peer_pub, "preshared-key", psk_p], check=True)
REMOTE_PY
cat "$TMPDIR/ct.bin" "$TMPDIR/classical_salt.bin" \
  | ssh "root@${RESP_HOST}" "python3 /usr/local/lib/wg-pq-rotate.py '$WG_IFACE' '$INIT_WG_PUB' '$WG_IFACE:$INIT_WG_PUB:$RESP_WG_PUB'"

sudo wg set "$WG_IFACE" peer "$RESP_WG_PUB" preshared-key "$TMPDIR/wg.psk"
```

### Trap 3: Hidden TLS Pins — Multi-Leg `X25519MLKEM768`, Go 1.24+ / Traefik, Certbot & Nginx

Browser and cloud P-256 CA distrust lands in **January–March 2027**—not December 2027. Production requests also commonly cross **multiple independent TLS legs** (`Client -> Edge CDN -> Tunnel / Traefik / Envoy / Nginx -> Backend Origin`), and **each leg** must be verified separately.

#### Multi-Leg Verification & The OpenSSL 3.0.x False-Negative Trap

Stock OpenSSL `3.0.x` (Debian 12 / Ubuntu 24.04) does not know **`X25519MLKEM768` (RFC 10024)** and aborts locally *before dialing*—producing a false failure when probing a healthy PQ-enabled server. Always verify from an **OpenSSL 3.5+** binary:

```bash
# Confirm local OpenSSL is 3.5+ with built-in ML-KEM TLS 1.3 group support
openssl version && openssl list -tls1_3 -tls-groups | tr ':' '\n' | grep -E 'MLKEM'

# Probe every TLS leg separately (public edge CDN AND internal ingress/origin)
for target in api.example.com:443 edge.example.com:443 node01.example.internal:443; do
  host="${target%:*}"
  echo "=== Testing $target ==="
  openssl s_client -connect "$target" -servername "$host" -tls1_3 -groups X25519MLKEM768 -brief </dev/null 2>&1 \
    | grep -E "Negotiated TLS1.3 group|Peer signature|Verification|alert"
done
```

#### Go 1.24+ (`tls.X25519MLKEM768`) & Traefik Ingress Traps

**Go 1.24+** enables `tls.X25519MLKEM768` (`0x11EC`) automatically—meaning Go-based ingress proxies and tunnel daemons (`Traefik`, `cloudflared`, `Caddy`) negotiate hybrid PQ TLS out of the box **unless**:
- `GODEBUG=tlsmlkem=0` is set in the environment, or
- Traefik's `TLSOptions.curvePreferences` explicitly pins classical curves only (such as `CurveP256`/`X25519`).

Check binary build metadata with `go version -m $(which traefik)` (must be **Go 1.24+**), omit restrictive `curvePreferences`, and flip Traefik's ACME resolver `keyType` from `EC256` / `RSA2048` to **`EC384`**:

```yaml
# Traefik static config (traefik.yml / Helm values)
certificatesResolvers:
  letsencrypt:
    acme:
      email: tls-ops@example.com
      storage: /data/acme.json
      keyType: EC384   # Replaces EC256 (P-256) / RSA2048 with NIST-approved P-384
      tlsChallenge: {}

# Dynamic TLSOptions: do NOT pin CurveP256/X25519 alone without Go 1.24 defaults
tls:
  options:
    default:
      minVersion: VersionTLS13
```

#### Certbot `--reuse-key`, Nginx `ssl_ecdh_curve`, and Full Chain Curve Audits

Two silent config pins also sabotage automated TLS upgrades:
1. **Certbot `--reuse-key` keeps old P-256 private keys alive:** Even though Certbot `5.11.0+` defaults to `secp384r1`, any renewal config containing `reuse_key = True` quietly reuses the existing `prime256v1` key material indefinitely until you explicitly pass `--new-key`!
2. **Nginx `ssl_ecdh_curve` silently strips `X25519MLKEM768`:** OpenSSL `3.5+` negotiates the post-quantum hybrid `X25519MLKEM768` group automatically—*unless* an old copy-pasted hardening guide left `ssl_ecdh_curve X25519:prime256v1:secp384r1;` inside `/etc/nginx/`, which explicitly disables hybrid negotiation. (If you terminate TLS behind HAProxy SNI multiplexing instead, review our [HAProxy Port-443 SNI & SPKI Pinning architecture](https://tekromancy.com/blog/haproxy-port-443-sni-multiplexing-proxy-protocol-v2-scm-rights-spki-pinning/)—SPKI pins also change whenever you flip from P-256 to P-384!)

```bash
# 1. Inspect the FULL live cert chain (intermediates + leaf) for any P-256 CA (Feb 23 / Mar 15 cutoff)
openssl s_client -connect api.example.com:443 -servername api.example.com -showcerts </dev/null 2>/dev/null \
  | awk '/BEGIN CERTIFICATE/,/END CERTIFICATE/{ if(/BEGIN/){i++}; out="cert_"i".pem"; print >out }'
for c in cert_*.pem; do
  echo "--- $c ---"
  openssl x509 -in "$c" -noout -subject -issuer -dates -text \
    | grep -E "Subject:|Issuer:|Not After|Public-Key:|ASN1 OID:|NIST CURVE:"
  rm -f "$c"
done

# 2. Audit Certbot renewal configs for silent P-256 key reuse and force rotation onto secp384r1
grep -rn 'reuse_key\s*=\s*True' /etc/letsencrypt/renewal/ || true
sudo certbot renew --force-renewal --reuse-key --new-key --elliptic-curve secp384r1  # official 5.11 migration form; keeps reuse_key for future renewals

# 3. Catch hardcoded Nginx curve pins that strip X25519MLKEM768 on OpenSSL 3.5+
grep -rn 'ssl_ecdh_curve' /etc/nginx/
# Remove the legacy directive (or explicitly prepend X25519MLKEM768):
#   ssl_ecdh_curve X25519MLKEM768:secp384r1:X25519;
```

### Trap 4: `ML-DSA` Payload & Database Column Bloat

Moving tokens, SSH certificates, passkeys, or webhook signatures off `Ed25519` / `ES256` into lattice-based **`ML-DSA` (FIPS 204)** expands wire and storage sizes by **~38× to ~72×**:

| Algorithm | Security Level | Public Key Size | Signature Size | Combined PK + Sig |
| :--- | :--- | :---: | :---: | :---: |
| **`Ed25519` / `ECDSA P-256`** | Classical ~128-bit | **`32–65 B`** | **`64–72 B`** | **`~96–137 B`** |
| **`ECDSA P-384`** *(bridge)* | Classical ~192-bit | `97 B` (SEC1 uncompressed; 96 B raw x‖y in JOSE) | `~104 B` DER (96 B raw in JOSE) | `~201 B` |
| **`ML-DSA-44`** *(FIPS 204)* | NIST Cat 2 | **`1,312 B`** | **`2,420 B`** | **`3,732 B`** |
| **`ML-DSA-65`** *(FIPS 204 default)* | NIST Cat 3 | **`1,952 B`** | **`3,309 B`** | **`5,261 B`** |
| **`ML-DSA-87`** *(FIPS 204 max)* | NIST Cat 5 | **`2,592 B`** | **`4,627 B`** | **`7,219 B`** |

Even a compact **`ML-DSA-44`** JWT signature consumes **~3.2 KB** once Base64URL-encoded—before you add a single claim! In production Linux stacks, that immediately triggers four silent failures:
- **`4 KB` Browser Cookie Truncation:** `ML-DSA` JWTs stored in `Set-Cookie` headers are silently dropped by browsers once header value + attributes cross `4,096` bytes. Switch to opaque random session IDs backed by Redis/Postgres or split cookies.
- **`8 KB` Reverse-Proxy Header Limits (`HTTP 431` / `502`):** Dual `Ed25519 + ML-DSA-65` `Authorization: Bearer` tokens easily blow past Nginx's default `large_client_header_buffers 4 8k;` or other tight header caps (Envoy's default is roomier: 60 KiB total request headers). Bump to `16k`–`32k` when rolling out lattice JWTs:
  ```nginx
  # /etc/nginx/conf.d/00-pq-headers.conf
  large_client_header_buffers 4 16k;
  proxy_buffer_size           16k;
  proxy_buffers               4 16k;
  ```
- **SQL `VARCHAR(255)` / `VARCHAR(1024)` Schema Truncation:** Audit identity tables storing user public keys, passkeys, webhooks, or audit signatures before enabling `ML-DSA`:
  ```sql
  SELECT table_name, column_name, data_type, character_maximum_length
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND (column_name ILIKE '%pub%key%' OR column_name ILIKE '%signature%' OR column_name ILIKE '%jwt%')
    AND character_maximum_length IS NOT NULL
    AND character_maximum_length < 8192;
  ```
  Migrate those columns to `TEXT` or `BYTEA` well before flipping key generation to `ML-DSA-65` or dual signatures.
- **UDP / DNS Fragmentation:** `DNSSEC` records, RADIUS packets, and custom UDP auth protocols carrying `ML-DSA` signatures exceed standard `1232`-byte EDNS0 / `1500`-byte Ethernet MTU budgets and silently fall back to TCP (or time out behind aggressive UDP firewall rules).

---

## 5. Git Signing, OpenSSL 3.5+ Dual Artifact Signatures, RFC 9964 JWTs & WebAuthn Passkeys

Transport encryption is only half the blast radius. Supply-chain signatures, bearer tokens, and passkeys all rely on 256-bit elliptic curves by default—and each requires a distinct migration path to avoid breaking historical verification or browser clients.

### 5.1 Git Commit & Tag Signing (`gpg.format = ssh`) Without Breaking Historical Tags

With `Git 2.34+` SSH signing, migrate to a dedicated **ECDSA P-384** signing key (separate from your SSH login key) while keeping your pre-rotation `id_ed25519.pub` listed in `~/.config/git/allowed_signers` so historical pre-2028 tags continue verifying locally:

```bash
# 1. Generate a dedicated P-384 Git signing key
ssh-keygen -t ecdsa -b 384 -f ~/.ssh/id_git_signing_p384 -C "release-signing@example.org"

# 2. Keep the legacy Ed25519 key alongside P-384 for historical tag verification
mkdir -p ~/.config/git
{
  [ -f ~/.ssh/id_ed25519.pub ] && echo "release-signing@example.org namespaces=\"git\" $(cat ~/.ssh/id_ed25519.pub)"
  echo "release-signing@example.org namespaces=\"git\" $(cat ~/.ssh/id_git_signing_p384.pub)"
} >> ~/.config/git/allowed_signers

# 3. Switch Git global signing to the new P-384 key
git config --global gpg.format ssh
git config --global user.signingkey ~/.ssh/id_git_signing_p384.pub
git config --global gpg.ssh.allowedSignersFile ~/.config/git/allowed_signers
git config --global commit.gpgsign true
git config --global tag.gpgsign true
```

Upload `~/.ssh/id_git_signing_p384.pub` to your Git forge as a **"Signing Key"**—and avoid revoking old keys that are still required to verify historical signed commits or release tags.

### 5.2 Fail-Closed Dual Artifact Signing (`ML-DSA-65 + ECDSA P-384`) & Cosign

For OS images, firmware, or release tarballs, signing with **both** `ECDSA P-384` and **`ML-DSA-65`** (FIPS 204 default) satisfies NIST's composite rule past 2027 **only if verifiers enforce logical `AND` (both signatures must exit `0`)**:

```bash
# Generate offline release signing keys with OpenSSL 3.5+
openssl genpkey -algorithm ML-DSA-65 -out release-mldsa65.key
openssl pkey -in release-mldsa65.key -pubout -out release-mldsa65.pub

openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out release-p384.key
openssl pkey -in release-p384.key -pubout -out release-p384.pub

# Sign an ISO / release bundle with BOTH algorithms
ARTIFACT="linux-image-v2.4.0-x86_64.iso"
openssl pkeyutl -sign -inkey release-mldsa65.key -rawin -in "$ARTIFACT" -out "${ARTIFACT}.sig.mldsa65"
openssl dgst -sha384 -sign release-p384.key -out "${ARTIFACT}.sig.p384" "$ARTIFACT"

# Fail-closed dual verification (updater MUST require BOTH commands to exit 0)
openssl pkeyutl -verify -pubin -inkey release-mldsa65.pub -rawin -in "$ARTIFACT" -sigfile "${ARTIFACT}.sig.mldsa65" \
  && openssl dgst -sha384 -verify release-p384.pub -signature "${ARTIFACT}.sig.p384" "$ARTIFACT"
```

For container registries and Helm charts signed with **Cosign**, rotate static keypairs off the default `P-256` curve to `P-384` (or KMS-backed `P-384` / `ML-DSA-65` keys) and pin immutable `sha256:` image digests.

### 5.3 RFC 9964 (`ML-DSA` in JOSE/JWT) & Zero-Downtime 3-Stage JWKS Cutover

**IETF [RFC 9964](https://datatracker.ietf.org/doc/rfc9964/)** (May 2026) standardized `ML-DSA-44`, `ML-DSA-65`, and `ML-DSA-87` for JOSE/JWT using key type **`"kty": "AKP"`**. Base64url signature overhead determines where each algorithm fits:

| JWS Algorithm | NIST Cutoff | Public Key | Raw Signature | Base64url Sig Overhead | Best Fit |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **`EdDSA` / `ES256`** | **Dec 31, 2027** | `32–64 B` | `64 B` | `~86 B` | Retire via dual-`kid` JWKS during 2027 |
| **`ES384` (`P-384`)** | Dec 31, 2032 *(dep. >2028)* | `96 B` | `96 B` | `~128 B` | Browser cookies, mobile clients, external OIDC |
| **`ML-DSA-44`** *(RFC 9964)* | No end date | `1,312 B` | `2,420 B` | `~3,227 B` | Internal service-to-service RPC (`16k` header buffers) |
| **`ML-DSA-65`** *(RFC 9964)* | No end date | `1,952 B` | `3,309 B` | `~4,412 B` | High-value API/workload tokens *(never embed `jwk`/`x5c` inline)* |

Execute the migration with zero dropped sessions using a **3-stage `kid` JWKS cutover**:
1. **Stage 1 — Dual Verification:** Mint a new `ES384` key (`kid: "2027-01-es384"`)—and an `ML-DSA-65` `AKP` key (`kid: "2027-01-mldsa65"`) for internal RPC meshes with `16k` header buffers—and publish them in the JWKS endpoint alongside the legacy `EdDSA`/`ES256` `kid`.
2. **Stage 2 — Flip Active Signer:** After the maximum JWKS cache TTL has elapsed across verifiers, switch token issuance to `2027-01-es384` (or `2027-01-mldsa65`). Keep legacy verification active only until the longest outstanding token TTL expires.
3. **Stage 3 — Decommission & Block:** Remove the old `EdDSA`/`ES256` `kid` from JWKS and explicitly reject `alg: "EdDSA"` and `alg: "ES256"` at the verifier boundary so retired 256-bit keys cannot forge tokens.

### 5.4 WebAuthn Level 3 & RFC 9964 Passkey COSE Readiness

While most platform authenticators today still mint **`ES256` (`-7`)** passkeys, password managers have begun rolling out **`ML-DSA` passkeys** using RFC 9964 COSE algorithm identifiers. Prepare relying-party registration and storage schemas now:

1. **Order `pubKeyCredParams` strongest-first** so capable authenticators enroll `ML-DSA` or `P-384` automatically without breaking legacy devices:
   ```json
   "pubKeyCredParams": [
     { "type": "public-key", "alg": -49 },
     { "type": "public-key", "alg": -48 },
     { "type": "public-key", "alg": -50 },
     { "type": "public-key", "alg": -35 },
     { "type": "public-key", "alg": -257 },
     { "type": "public-key", "alg": -7 },
     { "type": "public-key", "alg": -8 }
   ]
   ```
   *(COSE IDs: `-49` = `ML-DSA-65`, `-48` = `ML-DSA-44`, `-50` = `ML-DSA-87`, `-35` = `ES384`, `-257` = `RS256`, `-7` = `ES256`, `-8` = `EdDSA`.)*
2. **Size columns for lattice keys and track `cose_alg`:** Use unbounded `BLOB`/`BYTEA` columns (accommodating `1,952`-byte `ML-DSA-65` COSE public keys and `3,309`-byte signatures) and persist `cose_alg INTEGER NOT NULL` per credential row. That lets you prompt admins holding only `-7`/`-8` credentials to enroll a secondary `-49` (`ML-DSA-65`) or `-35` (`ES384`) credential—or enforce step-up verification on privileged approvals—before December 31, 2027.

---

## 6. Immediate 2027 Execution Checklist

1. **This week (before Jan 6, 2027):** Audit every Certbot/ACME renewal config (and Traefik ACME `keyType`) for `reuse_key = True` and P-256 keys; inspect full `-showcerts` chains and rotate public TLS certificates to `secp384r1` or `RSA-3072+` ahead of AWS ACM (Jan 6), Apple (Jan 15), Windows (Feb 23), and Chrome/Edge/Firefox (Mar 15) P-256 distrust cutoffs.
2. **This month:** Drain multiplexed `ControlMaster` sockets before upgrading to OpenSSH 10.7+, replace `scp host:/proc/...` calls in scripts, run `ssh-keyscan -O json` across your fleet, remove hardcoded `ssl_ecdh_curve` / `curvePreferences` pins that strip `X25519MLKEM768`, verify each TLS leg with **OpenSSL 3.5+**, and eliminate empty WireGuard `PresharedKey` entries.
3. **Q1–Q2 2027:** Issue `ssh-mldsa87-p384` composite keys where both ends run OpenSSH 10.7+ (or `ecdsa -b 384` / `ecdsa384-sk` / `RSA-4096` bridges), rotate Git SSH signing keys while keeping legacy keys in `allowed_signers`, move internal WireGuard links to dynamic `ML-KEM-1024` PSK rotation (or Rosenpass), resize HTTP header buffers (`16k`) + SQL/WebAuthn `BLOB`/`BYTEA` columns, and begin the 3-stage `kid` JWKS cutover.
4. **Before Dec 31, 2027:** Attach non-256-bit RFC 3161 timestamps to long-lived 2027 `Ed25519` release signatures, adopt fail-closed `ML-DSA-65 + P-384` dual signing for releases, complete Stage 2 `sshd_config` and Stage 3 JWKS cutovers, and verify your hybrid `ML-KEM`/`ML-DSA` modules hold FIPS 140 validation if subject to federal or regulated compliance.

---

## 7. Primary References

- [NIST CSRC — Accelerating Cryptographic Algorithm Transition Timelines (Dec 30, 2026)](https://csrc.nist.gov/News/2026/accelerating-cryptographic-algorithm-transition)
- [ODNI / ONCD / NSA / CISA / NIST — USG Follow-Up Joint Statement on Post-Quantum Cryptography (Dec 30, 2026)](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4687735/usg-follow-up-joint-statement-on-post-quantum-cryptography/)
- [OpenSSH 10.7 Release Notes (Dec 28, 2026)](https://www.openssh.org/txt/release-10.7)
- [IETF RFC 9964 — Use of ML-DSA in JOSE and COSE](https://datatracker.ietf.org/doc/rfc9964/)
- [Cloudflare SSL/TLS — Post-Quantum Cryptography Support (`X25519MLKEM768` & `ML-DSA`)](https://developers.cloudflare.com/ssl/post-quantum-cryptography/pqc-support/)
