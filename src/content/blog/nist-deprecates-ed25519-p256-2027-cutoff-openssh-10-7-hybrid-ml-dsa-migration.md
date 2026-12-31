---
title: "Ed25519 Deprecated Overnight: Inside NIST's Accelerated Dec 31, 2027 Cutoff, OpenSSH 10.7 Composite Keys, and the Linux Post-Quantum Migration"
description: "Dissecting NIST's December 30, 2026 immediate deprecation of Ed25519 and ECDSA P-256, the eight-year pull-forward from IR 8547, why 112-bit RSA-2048 outlives 128-bit 256-bit curves, the post-2027 hybrid and legacy verification carve-outs, and zero-outage Linux migrations across OpenSSH 10.7, TLS 1.3, Nginx, Certbot, WireGuard, and JWT/code signing."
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

Even more startling for production Linux operators: two days earlier (**December 28, 2026**), **OpenSSH 10.7** quietly dropped `Ed25519` as the default `ssh-keygen` key type in favor of **ECDSA P-384**, shipped `ssh-mldsa87-p384` composite keys, and demoted `curve25519-sha256` below P-384 and P-521 in key-exchange preference. And in **Q1 2027**, major cloud and browser root programs begin rejecting public P-256 CA chains **within days**.

This dispatch dissects the exact transition timeline, why 112-bit-strength `RSA-2048` now legally outlasts 128-bit `Ed25519` under NIST rules, the two explicit post-2027 carve-outs (composite hybrids and timestamped legacy verification), and concrete zero-outage Linux migration playbooks across **OpenSSH 10.7**, **WireGuard**, **TLS 1.3 / Certbot / Nginx**, and **`ML-DSA` signature sizing**.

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
|               └── No new standalone Ed25519/P-256/X25519 signatures or KEX         |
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

1. **Tier 1 — Mitigate Immediately (Disallowed Now):**
   - `DSA` signatures.
   - Deprecated VPN Diffie-Hellman groups (**IKE groups 22, 23, and 24**, plus finite-field DH groups `< 2048` bits).
   - Finite-field Diffie-Hellman using FIPS 186 parameters.
   - Elliptic-curve pairing-based cryptography (such as **`BLS12-381`**, widely used in consensus attestations and threshold signatures).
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

That keeps all of the following valid with **no scheduled NIST end date**:
- **TLS 1.3 hybrid KEX:** `X25519MLKEM768`
- **SSH hybrid KEX:** `mlkem768x25519-sha256`
- **Dual signatures:** `Ed25519 + ML-DSA` (provided the verifier strictly enforces **both** signatures via logical `AND`—never `OR`!)

> **The Jan 1, 2028 FIPS 140 Validation Trap:** During 2027, hybrid schemes ride on the classical half's approval. From **January 1, 2028 onward**, once the 256-bit curve loses standalone approval, **the `ML-KEM` or `ML-DSA` module itself must hold FIPS 140 validation** in regulated environments. Running an unvalidated pure-Rust or vendored C implementation of `ML-KEM` alongside `X25519` will fail a 2028 FIPS audit even though the wire protocol itself is an approved hybrid.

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
| **WireGuard & VPNs** | `X25519` ECDH; IKE Group 19/31 | 256-bit `PresharedKey` per WireGuard peer; IKE Group 20 (`P-384`) | PQ-KEM-derived WireGuard PSK (pending WireGuard v2); IPsec RFC 9370 `ML-KEM` |
| **TLS 1.3 & ACME** | `ECDSA P-256` certs (`prime256v1`); `X25519` | `ECDSA P-384` (`secp384r1`) or `RSA-3072+` certs | `X25519MLKEM768` KEX (OpenSSL 3.5+); `ML-DSA` or Merkle Tree Certs |
| **Code, Git, GPG & JWTs** | `Ed25519`, `EdDSA`, `ES256` | `ES384` (`P-384`) or `RSA-3072+` | `ML-DSA-65` (FIPS 204 default) or dual `Ed25519 + ML-DSA` signatures |

Four real-world operational traps routinely break Linux fleets during 2027 rotations. Here is how to audit and fix each one before it pages you.

### Trap 1: OpenSSH 10.7 Fleet Inventory & Composite Keys

Good news first: existing `ssh-ed25519` keys in `~/.ssh/authorized_keys` **still work** in OpenSSH 10.7. Where endpoints aren't yet on OpenSSH 10.6+ (including external Git forges like GitHub), the immediate recommendation is **`ecdsa -b 384`** (or **`RSA-4096`**).

Where you control **both** client and `sshd` on **OpenSSH 10.6/10.7+**, jump straight to composite keys (`ssh-mldsa44-ed25519` or `ssh-mldsa87-p384`) so you avoid a *second* painful key rotation when `P-384` enters deprecation after December 31, 2028. Remember: **the next OpenSSH release plans to disable `<384-bit` prime-field ECDH in `sshd` by default.**

Use OpenSSH 10.7's new **`ssh-keyscan -O json`** flag to build a fleet-wide host-key and KEX inventory immediately:

```bash
# 1. Inventory host keys and KEX exposure across your bastion/cluster list (OpenSSH 10.7+)
ssh-keyscan -O json -f /etc/ansible/ssh_hosts.txt \
  | jq -r '.[] | select(.keytype == "ssh-ed25519" or .keytype == "ecdsa-sha2-nistp256") | "\(.host)\t\(.port)\t\(.keytype)"'

# 2. Generate composite PQ keys where client + sshd run OpenSSH 10.7+ (avoids a 2028 re-rotation)
ssh-keygen -t mldsa87-p384 -C "ops@bastion-2027" -f ~/.ssh/id_mldsa87_p384

# 3. Generate a P-384 bridge key for GitHub / legacy OpenSSH <10.6 hosts
ssh-keygen -t ecdsa -b 384 -C "github-bridge@2027" -f ~/.ssh/id_ecdsa_p384
```

Drop this hardened policy snippet onto OpenSSH 10.7+ servers to prefer hybrid `mlkem768x25519-sha256` KEX and P-384/composite host keys without severing older monitoring clients mid-migration:

```sshconfig
# /etc/ssh/sshd_config.d/10-pq-2027.conf
# Prefer PQ-hybrid KEX first, then P-384/P-521 bridges; remove curve25519-sha256 before 2028
KexAlgorithms mlkem768x25519-sha256,ecdh-sha2-nistp384,ecdh-sha2-nistp521,diffie-hellman-group16-sha512

# Prefer composite ML-DSA-87 + P-384 host keys, with P-384 & RSA-3072+ fallbacks
HostKeyAlgorithms ssh-mldsa87-p384,ssh-mldsa44-ed25519,ecdsa-sha2-nistp384,rsa-sha2-512
PubkeyAcceptedAlgorithms ssh-mldsa87-p384,ssh-mldsa44-ed25519,ecdsa-sha2-nistp384,rsa-sha2-512,ssh-ed25519

# Plan to drop trailing `ssh-ed25519` above after fleet audit hits 0% legacy keys prior to 2027-12-31
```

### Trap 2: WireGuard Mesh Links (`X25519`)

Standalone `X25519` ECDH is **not FIPS-approved**, which means NIST-mandated environments cannot run stock WireGuard without an approved wrapper or IPsec underlay (`IKE Group 20 / P-384` + RFC 9370 `ML-KEM`).

For non-federal sovereign meshes, mixing WireGuard's built-in 256-bit symmetric **`PresharedKey`** into every peer session hardens the `Noise_IKpsk2` chaining key against Harvest-Now-Decrypt-Later immediately—and rotating that PSK dynamically via **Rosenpass** (`Classic McEliece 460896` + `ML-KEM`) gives you ephemeral post-quantum forward secrecy right now (see our full deployment walkthrough in [Post-Quantum WireGuard & Zero-Trust Mesh: Hybrid ML-KEM (Kyber) Key Exchange with Rosenpass](https://tekromancy.com/blog/post-quantum-wireguard-hybrid-ml-kem-rosenpass-mesh/)).

```bash
# Quick audit: find any active WireGuard peers running with an empty (all-zero) PresharedKey
wg show all preshared-keys | awk '$3 == "(none)" { print "EXPOSED_X25519_ONLY:", $1, $2 }'

# Immediate static PSK remediation (better than naked X25519; upgrade to Rosenpass for PQ-FS)
PSK=$(wg genpsk)
wg set wg0 peer <PEER_BASE64_PUBKEY> preshared-key <(printf '%s\n' "$PSK")
```

### Trap 3: Hidden TLS Pins — Certbot `--reuse-key` & Hardcoded Nginx `ssl_ecdh_curve`

Browser and cloud P-256 CA distrust lands in **January–March 2027**—not December 2027. Two silent config pins routinely sabotage automated TLS upgrades:

1. **Certbot `--reuse-key` keeps old P-256 private keys alive:** Even though Certbot `5.11.0+` defaults to `secp384r1`, any renewal config containing `reuse_key = True` quietly reuses the existing `prime256v1` key material indefinitely until you explicitly pass `--new-key`!
2. **Nginx `ssl_ecdh_curve` silently strips `X25519MLKEM768`:** OpenSSL `3.5+` negotiates the post-quantum hybrid `X25519MLKEM768` group automatically—*unless* an old copy-pasted hardening guide left `ssl_ecdh_curve X25519:prime256v1:secp384r1;` inside `/etc/nginx/`, which explicitly disables hybrid negotiation. (If you terminate TLS behind HAProxy SNI multiplexing instead, review our [HAProxy Port-443 SNI & SPKI Pinning architecture](https://tekromancy.com/blog/haproxy-port-443-sni-multiplexing-proxy-protocol-v2-scm-rights-spki-pinning/)—SPKI pins also change whenever you flip from P-256 to P-384!)

```bash
# 1. Audit Certbot renewal configs for silent P-256 key reuse
grep -rn 'reuse_key\s*=\s*True' /etc/letsencrypt/renewal/ || true

# Inspect actual key curve of every live Let's Encrypt certificate
for pem in /etc/letsencrypt/live/*/fullchain.pem; do
  curve=$(openssl x509 -in "$pem" -noout -text 2>/dev/null | grep -oE 'ASN1 OID: [A-Za-z0-9]+' || echo "RSA")
  printf "%-55s %s\n" "$pem" "$curve"
done

# Force rotation onto secp384r1 and drop reuse_key
certbot certonly --force-renewal --new-key --key-type ecdsa --elliptic-curve secp384r1 -d api.example.com

# 2. Catch hardcoded Nginx curve pins that strip X25519MLKEM768 on OpenSSL 3.5+
grep -rn 'ssl_ecdh_curve' /etc/nginx/
# Remove the legacy directive (or explicitly prepend X25519MLKEM768):
#   ssl_ecdh_curve X25519MLKEM768:secp384r1:X25519;
```

### Trap 4: `ML-DSA` Payload & Database Column Bloat

Moving tokens, SSH certificates, passkeys, or webhook signatures off `Ed25519` / `ES256` into lattice-based **`ML-DSA` (FIPS 204)** expands wire and storage sizes by **~38× to ~72×**:

| Algorithm | Security Level | Public Key Size | Signature Size | Combined PK + Sig |
| :--- | :--- | :---: | :---: | :---: |
| **`Ed25519` / `ECDSA P-256`** | Classical ~128-bit | **`32–65 B`** | **`64–72 B`** | **`~96–137 B`** |
| **`ECDSA P-384`** *(bridge)* | Classical ~192-bit | `97 B` | `104 B` | `~201 B` |
| **`ML-DSA-44`** *(FIPS 204)* | NIST Cat 2 | **`1,312 B`** | **`2,420 B`** | **`3,732 B`** |
| **`ML-DSA-65`** *(FIPS 204 default)* | NIST Cat 3 | **`1,952 B`** | **`3,309 B`** | **`5,261 B`** |
| **`ML-DSA-87`** *(FIPS 204 max)* | NIST Cat 5 | **`2,592 B`** | **`4,627 B`** | **`7,219 B`** |

Even a compact **`ML-DSA-44`** JWT signature consumes **~3.2 KB** once Base64URL-encoded—before you add a single claim! In production Linux stacks, that immediately triggers four silent failures:
- **`4 KB` Browser Cookie Truncation:** `ML-DSA` JWTs stored in `Set-Cookie` headers are silently dropped by browsers once header value + attributes cross `4,096` bytes. Switch to opaque random session IDs backed by Redis/Postgres or split cookies.
- **`8 KB` Reverse-Proxy Header Limits (`HTTP 431` / `502`):** Dual `Ed25519 + ML-DSA-65` `Authorization: Bearer` tokens easily blow past Nginx's default `large_client_header_buffers 4 8k;` or Envoy's default header buffer. Bump to `16k`–`32k` when rolling out lattice JWTs:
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

## 5. Immediate 2027 Execution Checklist

1. **This week (before Jan 6, 2027):** Audit every Certbot/ACME renewal config for `reuse_key = True` and P-256 keys; rotate public TLS certificates to `secp384r1` or `RSA-3072+` ahead of AWS ACM (Jan 6), Apple (Jan 15), Windows (Feb 23), and Chrome/Edge/Firefox (Mar 15) P-256 distrust cutoffs.
2. **This month:** Run `ssh-keyscan -O json` (OpenSSH 10.7+) across your host fleet, remove hardcoded `ssl_ecdh_curve` lines that strip `X25519MLKEM768` on OpenSSL 3.5+, and verify zero empty WireGuard `PresharedKey` entries.
3. **Q1–Q2 2027:** Upgrade managed Linux hosts and developer workstations to OpenSSH 10.7+, issue `ssh-mldsa87-p384` composite keys where both ends support them (or `ecdsa -b 384` / `RSA-4096` bridges for GitHub/legacy systems), and resize HTTP header buffers + SQL `pubkey`/`signature` columns to `>= 8 KB` / `TEXT`.
4. **Before Dec 31, 2027:** Attach non-256-bit RFC 3161 timestamps to long-lived 2027 `Ed25519` release signatures, eliminate all standalone `<384-bit` curve generation in interactive protocols (SSH, TLS, OCSP/CRL, JWT), and verify your hybrid `ML-KEM`/`ML-DSA` modules hold FIPS 140 validation if subject to federal/regulated compliance.
