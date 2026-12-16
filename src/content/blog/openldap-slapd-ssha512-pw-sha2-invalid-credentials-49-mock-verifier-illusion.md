---
title: "Invalid Credentials (49) by Design: OpenLDAP slapd, Missing pw-sha2 Modules, {SSHA512} Lockouts, and the Mock-Verifier Illusion"
description: "How upgrading Go LDAP password hashing from {SSHA} to {SSHA512} passes 100% of pure-Go tests while triggering live ldap_bind Invalid credentials (49) on stock slapd, and how to enforce capability-gated scheme selection, bind smoke tests, and trapped-entry self-healing."
pubDate: "2026-12-16"
updatedDate: "2026-12-16"
heroImage: "69.jpg"
tags: ["linux", "openldap", "security", "cryptography", "golang", "identity", "systems-engineering"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Security audits love low-hanging cryptographic upgrades—and nothing looks safer on paper than replacing `{SSHA}` (salted SHA-1) inside an LDAP directory bootstrapper with **`{SSHA512}`** (salted SHA-512 with a 32-byte random salt).

You swap `sha1.New()` for `sha512.New()`, keep `{SSHA}` in your `VerifySSHA()` reader for backward compatibility, confirm your Go crypto unit tests pass cleanly across both formats, cut a release, and roll it out to bare-metal hosts running OpenLDAP (`slapd`).

Everything looks healthy until the next daemon convergence cycle or admin password reset runs—and suddenly **every LDAP bind on the cluster fails with:**

```text
ldap_bind: Invalid credentials (49)
```

Admin CLI binds fail. Service accounts (`cn=svc-daemon`, `cn=svc-sssd`, `cn=replicator`) fail. Re-running password reset tools just writes another `{SSHA512}` string that `slapd` rejects identically. Yet your Go service still passes `VerifySSHA(pw, storedHash) == true`!

Here is why pure-Go verification creates a classic **Mock-Verifier Illusion**, how OpenLDAP's C `liblutil` password scheme registry actually dispatches binds at runtime, and how to build capability-gated hash selection with zero-lockout self-healing.

---

## 1. The Mock-Verifier Illusion: Passing 100% of Go Tests While Breaking Every Live Bind

Two independent processes evaluate passwords in an automated OpenLDAP stack:

1. **Your control daemon / web console (written in Go)**: Runs `crypto/sha1` or `crypto/sha512` from the Go standard library (which *always* compiles SHA-512 into every static binary), hashes plaintext passwords with `HashSSHA512()`, and asserts round-trip correctness inside `go test` using your own pure-Go `VerifySSHA()` function.
2. **OpenLDAP `slapd` (written in C, packaged separately by Debian/Alpine/RHEL)**: Evaluates Simple Binds (`ldap_bind`) inside its own process space, using **only the password scheme structs registered inside `slapd`'s loaded binary and `cn=module{0}` dynamically linked libraries**.

![Mock-Verifier Illusion vs Live slapd Error 49 Lockout](/images/openldap-ssha512-mock-verifier-illusion.jpg)
*Figure 1: Pure-Go unit tests validate `{SSHA512}` inside stdlib memory (`PASS 100%`, top), completely hiding the absence of `pw-sha2.so` inside `slapd` that turns live DIT binds into `Invalid credentials (49)` lockouts (bottom).*

Look closely at the silent double failure mode when those two evaluators drift out of sync:

- Because **`{SSHA512}` is NOT compiled into core OpenLDAP `liblutil`**—it lives in a contrib module (`pw-sha2`)—a stock `slapd` bootstrap loading only `back_mdb`, `syncprov`, `ppolicy`, and `unique` has zero knowledge of `{SSHA512}`.
- Worse, once a broken convergence helper inspects an account like `cn=svc-sssd,ou=services,dc=example,dc=net`, sees a `{SSHA512}` prefix, and follows a naive guard like *"if not legacy `{SSHA}`, assume modern hash is already upgraded and return early"*, **bootstrap locks itself out permanently** until manual intervention removes or re-hashes the trapped attribute!

---

## 2. Inside OpenLDAP `liblutil/passwd.c`: Built-in Schemes vs. `pw-sha2.so` and `pw-argon2.so`

When a client issues a Simple Bind with DN and plaintext credential `cred`, OpenLDAP routes verification down to `libraries/liblutil/passwd.c` (`lutil_passwd()`):

```text
  Simple Bind: cred = "correct-horse...", stored = "{SSHA512}Base64DigestAndSalt"
         |
         v
  lutil_passwd(stored, cred)
         |
         +--> Scans leading "{SCHEME}" prefix -> extracts "SSHA512"
         |
         +--> Walks linked list `pw_schemes` (registered `struct pw_scheme`):
                 |-- "{SSHA}"   [BUILT-IN] -> chk_ssha1()  (20B SHA-1 + salt; slapd mints 4B)
                 |-- "{SHA}"    [BUILT-IN] -> chk_sha1()
                 |-- "{SMD5}"   [BUILT-IN] -> chk_smd5()
                 |-- "{CRYPT}"  [OPTIONAL] -> chk_crypt()  (only if built --enable-crypt)
                 |-- "{SSHA512}"[CONTRIB!] -> absent unless pw-sha2 module init ran!
                 '-- "{ARGON2}" [MODULE]   -> absent unless argon2 module init ran!
         |
         v
  No registered scheme matches the prefix!
         |
         '--> lutil_passwd() returns LUTIL_PASSWD_ERR (-1)
              -> simple bind fails LDAP_INVALID_CREDENTIALS (49)!
```

![OpenLDAP liblutil/passwd.c Scheme Registry Dispatch Anatomy](/images/slapd-liblutil-pw-sha2-module-dispatch.jpg)
*Figure 2: Inside `liblutil/passwd.c`, core RFC 2307 `{SSHA}` is statically compiled while `{SSHA512}` (contrib `pw-sha2`) and `{ARGON2}` (core `argon2` module since OpenLDAP 2.5, contrib `pw-argon2` before that) depend on shared objects loaded via `cn=module{0},cn=config`.*

### Why Unloaded Schemes Return `49` Instead of `53` (`UNWILLING_TO_PERFORM`)

Operators often ask why `slapd` doesn't return `LDAP_UNWILLING_TO_PERFORM (53)` or tell the bind caller *"unsupported password scheme `{SSHA512}`"*. Whatever the original intent, the effect is side-channel resistance: a distinct error code for unrecognized prefixes would let unauthenticated attackers probe whether specific privileged DNs store `{SSHA}`, `{SSHA512}`, `{ARGON2}`, or plaintext/locked markers. Instead `lutil_passwd()` collapses unverified hashes, wrong passwords, and unloaded scheme prefixes into the same `LUTIL_PASSWD_ERR` (`-1`), and the bind layer maps any password-check failure to `0x31` (**`49 Invalid credentials`**, RFC 4511 `invalidCredentials`). The distinction may still exist in server-side logs — it just never reaches the wire.

### Wire Layouts & Distribution Packaging Matrix

Understanding exact payload layouts explains why both formats look clean to Go yet behave differently in C packaging:

| Scheme Prefix | Hash / KDF Algorithm | Salt Size | Package Requirement (Debian / Ubuntu) | Package Requirement (Alpine / RHEL) | Safe Without Extra `olcModuleLoad`? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`{SSHA}`** | SHA-1 (`20 B` + salt) | `4 B` minted by slapd (verify accepts any trailing salt) | `slapd` (built-in) | `openldap` / built-in | **Yes (universal baseline)** |
| **`{CRYPT}`** (`$6$` / `$y$`) | SHA-512 / yescrypt via `crypt(3)` | format-dependent (`$6$` salt ≤ `16` chars) | `slapd` (`--enable-crypt` compiled) | Depends on build flags (`--enable-crypt`) | Only if `crypt()` build flag enabled |
| **`{SSHA256}` / `{SSHA512}`** | SHA-256 / SHA-512 (`32`/`64 B` + salt) | `8 B` minted by `pw-sha2` (verify accepts any trailing salt; the Go writer above uses `32 B`) | `slapd` package ships `pw-sha2.la` in `/usr/lib/ldap` (contrib module, main package) | **`openldap-passwd-sha2`** on Alpine; check your RHEL-family build | **No — returns Error 49 until loaded!** |
| **`{ARGON2}`** | Memory-hard Argon2id/i/d | `16 B` default | `slapd` package ships core `argon2` module since 2.5 (`pw-argon2` in contrib before) | **`openldap-passwd-argon2`** on Alpine | **No — returns Error 49 until loaded!** |

Note that even with `/usr/lib/ldap/pw-sha2.so` and `.la` sitting on disk—**nothing registers `{SSHA512}` inside a running directory until `cn=module{0},cn=config` explicitly includes `olcModuleLoad: pw-sha2.la` (on every primary AND every `syncrepl` replica!)**. Package presence is not scheme registration; that gap is the whole trap.

---

## 3. Zero-Lockout Hash Scheme Migration & Self-Healing Trapped Accounts

Never deploy an upgraded LDAP password writer (`{SSHA512}` or `{ARGON2}`) before verifying runtime capabilities across the live `cn=config` tree. Worse: if an earlier bad rollout already wrote trapped `{SSHA512}` strings into `olcRootPW` or service account entries, recovery must heal them automatically without tearing down the directory.

![Safe OpenLDAP Hash Migration Pipeline and Self-Heal FSM](/images/ldap-hash-migration-reconcile-fsm.jpg)
*Figure 3: Five-stage capability-gated pipeline combining `cn=module{0}` LDIF inspection, multi-node `pw-sha2` convergence, automatic re-minting of trapped `{SSHA512}` service hashes, and post-write `ldapwhoami -y` verification.*

### Reconciling `cn=module{0},cn=config` Before Flipping Mint Scheme

If you actually ship the `pw-sha2` module across your base images, apply the module addition idempotently across **every** LDAP node before enabling `{SSHA512}` writes:

```text
# check existing loaded modules first:
# ldapsearch -Y EXTERNAL -H ldapi:/// -b cn=config '(objectClass=olcModuleList)' olcModuleLoad

dn: cn=module{0},cn=config
changetype: modify
add: olcModuleLoad
olcModuleLoad: pw-sha2.la
```

And observe two critical operational guardrails during rollout:

1. **Always Re-Converge `olcRootPW` and Deterministic Service DNs**: Daemon accounts (`cn=svc-daemon`, `cn=svc-sssd`, `cn=replicator`) usually possess locally persisted secret files (`/run/secrets/ldap/daemon.pw`) with strict `0600` permissions. On startup—especially after noticing `!caps.HasPWSHA2` alongside a trapped `{SSHA512}` prefix—re-hash from the persisted plaintext secret using **`SelectSafeMintScheme(caps)`** (`{SSHA}` when `pw-sha2` is absent, `{SSHA512}` only once `pw-sha2` is loaded!) rather than treating non-`{SSHA}` prefixes as "already modern."
2. **Smoke-Test Real Binds With `ldapwhoami -y`, Never Mock-Only Unit Tests**: Before reporting LDAP readiness healthy, execute an actual bind (`ldapwhoami -H ldapi:/// -x -D <dn> -y <pwfile>`) across `cn=admin`, `cn=svc-daemon`, `cn=svc-sssd`, and `cn=replicator`. Note **`-y <pwfile>` reads raw file bytes without stripping trailing `\n`** (`echo -n` or `printf '%s'` is mandatory—while `-w <pass>` leaks credentials cleanly into `/proc/<pid>/cmdline`!).
3. **Human Accounts Caught in Trapped State**: Unlike service accounts backed by persisted daemon keys, human user passwords minted `{SSHA512}` while `pw-sha2` was missing cannot be reversed from the hash alone (unless `pw-sha2` is subsequently installed and loaded—at which point `{SSHA512}` hashes immediately begin verifying cleanly without touching user entries!). If keeping stock `slapd` without `pw-sha2`, trigger a forced one-time password reset flag for users modified during that window.

---

## 4. Race-Tested Go Implementation: Scheme Introspection, Bind Simulation, and Self-Heal

The Go snippet below (`go vet ./... && go test -race -v ./...`) models OpenLDAP's runtime scheme table faithfully: it proves why `VerifyAnySSHA()` creates false CI confidence, parses real `cn=module{0},cn=config` LDIF strings (`olcModuleLoad: {N}pw-sha2.la`), simulates `Invalid credentials (49)` when `{SSHA512}` meets stock `slapd`, gates scheme selection, and idempotently repairs trapped service credentials:

```go
package ldapscheme

import (
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
)

var (
	ErrLDAPInvalidCredentials49 = errors.New("ldap_bind: Invalid credentials (49)")
	ErrUnsupportedWriteScheme   = errors.New("requested LDAP hash scheme unsupported by live slapd module set")
)

type HashScheme string

const (
	SchemeSSHA    HashScheme = "{SSHA}"
	SchemeSSHA512 HashScheme = "{SSHA512}"
	SchemeArgon2  HashScheme = "{ARGON2}"
)

func HashSSHA(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("read salt: %w", err)
	}
	h := sha1.New()
	h.Write([]byte(password))
	h.Write(salt)
	digest := append(h.Sum(nil), salt...)
	return string(SchemeSSHA) + base64.StdEncoding.EncodeToString(digest), nil
}

func HashSSHA512(password string) (string, error) {
	salt := make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("read salt: %w", err)
	}
	h := sha512.New()
	h.Write([]byte(password))
	h.Write(salt)
	digest := append(h.Sum(nil), salt...)
	return string(SchemeSSHA512) + base64.StdEncoding.EncodeToString(digest), nil
}

// VerifyAnySSHA decodes and verifies both RFC 2307 {SSHA} and OpenLDAP {SSHA512}
// in pure Go using constant-time digest comparisons.
func VerifyAnySSHA(password, encoded string) bool {
	switch {
	case strings.HasPrefix(encoded, string(SchemeSSHA512)):
		raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(encoded, string(SchemeSSHA512)))
		if err != nil || len(raw) <= sha512.Size {
			return false
		}
		digest, salt := raw[:sha512.Size], raw[sha512.Size:]
		h := sha512.New()
		h.Write([]byte(password))
		h.Write(salt)
		return subtle.ConstantTimeCompare(h.Sum(nil), digest) == 1

	case strings.HasPrefix(encoded, string(SchemeSSHA)):
		raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(encoded, string(SchemeSSHA)))
		if err != nil || len(raw) <= sha1.Size {
			return false
		}
		digest, salt := raw[:sha1.Size], raw[sha1.Size:]
		h := sha1.New()
		h.Write([]byte(password))
		h.Write(salt)
		return subtle.ConstantTimeCompare(h.Sum(nil), digest) == 1

	default:
		return false
	}
}

type SlapdCapabilities struct {
	LoadedModules []string
	HasPWSHA2     bool
	HasPWArgon2   bool
}

// ParseLoadedModulesLDIF inspects `cn=module{0},cn=config` LDIF output to determine
// whether contrib password modules (pw-sha2 / pw-argon2) are actually loaded by slapd.
func ParseLoadedModulesLDIF(ldif string) SlapdCapabilities {
	var caps SlapdCapabilities
	seen := make(map[string]struct{})

	for _, rawLine := range strings.Split(ldif, "\n") {
		line := strings.TrimSpace(rawLine)
		if !strings.HasPrefix(strings.ToLower(line), "olcmoduleload:") {
			continue
		}
		val := strings.TrimSpace(strings.SplitN(line, ":", 2)[1])
		// Strip OpenLDAP ordered value prefix `{0}` if present.
		if strings.HasPrefix(val, "{") {
			if closeIdx := strings.IndexByte(val, '}'); closeIdx > 0 {
				val = strings.TrimSpace(val[closeIdx+1:])
			}
		}
		// olcModuleLoad may carry a path and module arguments
		// (e.g. "argon2 m=65536,t=3"); keep only the module name.
		if fields := strings.Fields(val); len(fields) > 0 {
			val = fields[0]
		}
		if slash := strings.LastIndexByte(val, '/'); slash >= 0 {
			val = val[slash+1:]
		}
		norm := strings.ToLower(val)
		norm = strings.TrimSuffix(norm, ".la")
		norm = strings.TrimSuffix(norm, ".so")
		if _, dup := seen[norm]; !dup && norm != "" {
			seen[norm] = struct{}{}
			caps.LoadedModules = append(caps.LoadedModules, norm)
		}
		switch norm {
		case "pw-sha2":
			caps.HasPWSHA2 = true
		case "pw-argon2", "argon2":
			caps.HasPWArgon2 = true
		}
	}
	return caps
}

// SimulateSlapdBind reproduces OpenLDAP liblutil/passwd.c runtime evaluation:
// {SSHA} always verifies; {SSHA512} returns LDAP Invalid credentials (49) unless
// pw-sha2 is loaded into slapd!
func SimulateSlapdBind(password, storedHash string, caps SlapdCapabilities) error {
	switch {
	case strings.HasPrefix(storedHash, string(SchemeSSHA)):
		if VerifyAnySSHA(password, storedHash) {
			return nil
		}
		return ErrLDAPInvalidCredentials49
	case strings.HasPrefix(storedHash, string(SchemeSSHA512)):
		if !caps.HasPWSHA2 {
			// Stock slapd has no scheme entry for {SSHA512}, so lutil_passwd fails -> 49.
			return fmt.Errorf("%w: {SSHA512} stored but pw-sha2 module not loaded", ErrLDAPInvalidCredentials49)
		}
		if VerifyAnySSHA(password, storedHash) {
			return nil
		}
		return ErrLDAPInvalidCredentials49
	default:
		return ErrLDAPInvalidCredentials49
	}
}

func SelectSafeMintScheme(caps SlapdCapabilities) HashScheme {
	if caps.HasPWSHA2 {
		return SchemeSSHA512
	}
	return SchemeSSHA
}

// HealTrappedServiceHash guarantees bootstrap / convergence never exits early when
// a service account carries an unbindable {SSHA512} hash on a slapd missing pw-sha2.
func HealTrappedServiceHash(currentHash, plaintext string, caps SlapdCapabilities) (string, bool, error) {
	if plaintext == "" {
		return "", false, errors.New("empty service plaintext")
	}

	bindableNow := SimulateSlapdBind(plaintext, currentHash, caps) == nil
	if bindableNow {
		return currentHash, false, nil
	}

	switch SelectSafeMintScheme(caps) {
	case SchemeSSHA512:
		if !caps.HasPWSHA2 {
			return "", false, ErrUnsupportedWriteScheme
		}
		h, err := HashSSHA512(plaintext)
		return h, true, err
	default:
		h, err := HashSSHA(plaintext)
		return h, true, err
	}
}
```

---

## 5. Live `slapd` Capability & Bind Verification Runbook

Before shipping any password-hashing change into CI or bare-metal appliance images, inspect the live directory daemon directly over UNIX socket (`ldapi:///`):

```bash
# 1. Inspect every dynamically loaded slapd module in cn=config
ldapsearch -LLL -Q -Y EXTERNAL -H ldapi:/// \
  -b cn=config '(objectClass=olcModuleList)' olcModulePath olcModuleLoad

# 2. Verify whether slappasswd / slapd supports {SSHA512} natively or via module-load
printf '%s' 'probe-only' > /tmp/.pw-probe
slappasswd -h '{SSHA512}' -T /tmp/.pw-probe 2>&1 \
  || slappasswd -o module-path=/usr/lib/ldap -o module-load=pw-sha2 -h '{SSHA512}' -T /tmp/.pw-probe
rm -f /tmp/.pw-probe

# 3. Audit prefix schemes in use without printing raw password hashes
ldapsearch -LLL -Q -Y EXTERNAL -H ldapi:/// \
  -b dc=example,dc=net '(userPassword=*)' dn userPassword \
  | awk '/^dn:/{dn=$0} /^userPassword::/{cmd="echo "$2" | base64 -d | grep -oE \"^\\{[^}]+\\}\""; cmd | getline pfx; close(cmd); print dn, pfx}'

# 4. Run real bind smoke tests using -y (secret file WITHOUT trailing newline)
ldapwhoami -H ldapi:/// -x -D cn=svc-daemon,ou=services,dc=example,dc=net -y /run/secrets/daemon.pw
ldapwhoami -H ldapi:/// -x -D cn=svc-sssd,ou=services,dc=example,dc=net   -y /run/secrets/sssd.pw
ldapwhoami -H ldapi:/// -x -D cn=replicator,ou=services,dc=example,dc=net -y /run/secrets/replicator.pw
```

*(Watch out for base64 `userPassword::` attributes in `ldapsearch`: `userPassword` is octet-string typed in OpenLDAP, so `ldapsearch` prints `userPassword:: <base64-of-'{SSHA512}...'>` unless decoded once with `base64 -d`!)*

---

## 6. Production Failure-Mode & Remediation Matrix

| Symptom | Root Cause | Hardened Remediation |
| :--- | :--- | :--- |
| **`ldap_bind: Invalid credentials (49)` right after upgrading `{SSHA}` -> `{SSHA512}`** | Stock `slapd` has zero `pw-sha2` module loaded, so `lutil_passwd()` rejects `{SSHA512}` with Error 49. | Ship the `pw-sha2` module + load it in `cn=module{0}`, OR fall back minting to `{SSHA}` via `SelectSafeMintScheme()`. |
| **Unit tests pass 100% in CI while production fails every bind** | Pure-Go `VerifySSHA()` tests stdlib `crypto/sha512` rather than actual target `slapd` module state. | Run an ephemeral `slapd` + `ldapwhoami` bind test inside CI integration pipelines matching target `olcModuleLoad`. |
| **Module package is installed on disk yet Error 49 persists** | `.so`/`.la` exists in the module directory, but `cn=module{0},cn=config` never ran `olcModuleLoad: pw-sha2.la`. | Query `cn=module{0}` dynamically and converge `olcModuleLoad` across every node before enabling `{SSHA512}`. |
| **Upgraded module LDIF fails `slapd` startup on Alpine vs Debian** | Module path differs by distro (`/usr/lib/ldap` on Debian, `/usr/lib/openldap` in upstream-style layouts) or extension mismatch (`.la` vs `.so`). | Read existing `olcModulePath` from `cn=module{0}` instead of hardcoding distro paths in migration scripts. |
| **Bootstrap skips repairing broken service accounts across restarts** | Early-return helper (`if !strings.HasPrefix(h, "{SSHA}")`) assumes trapped `{SSHA512}` is healthy. | Test live bind or explicitly treat unsupported schemes as trapped via `HealTrappedServiceHash()` and re-mint. |
| **`{CRYPT}` (`$6$`/`$y$`) hashes work in `/etc/shadow` yet fail inside `slapd`** | `slapd` compiled without `--enable-crypt` or missing `libxcrypt` `crypt_r()` scheme registration. | Test `{CRYPT}` explicitly with `slappasswd -h '{CRYPT}'` against target OS image before relying on crypt schemes. |
| **`ldapwhoami -y /run/secrets/pw` fails even with exact `{SSHA}` hash matching secret** | Secret file ends with a trailing newline `\n`, which `-y` includes verbatim in the bind password (or `-w` exposed secret via `/proc`). | Always write `-y` password files with `printf '%s'` (`0600`, zero trailing newline) and never pass secrets on CLI `-w`. |
| **Multi-primary `syncrepl` users bind on Node A and fail (49) on Node B** | Node A loaded `pw-sha2` / `pw-argon2` while replica Node B replicated `{SSHA512}` attributes without loading the module locally. | Enforce symmetric `olcModuleLoad` lists across every replica via automated config check before upgrading mint schemes. |

Stronger hashes only improve security if your runtime directory engine actually implements them. Treat every pure-Go verification helper as half a proof—and let **`cn=module{0}` introspection plus a real `ldapwhoami -y` bind** be the gate that unlocks production.
