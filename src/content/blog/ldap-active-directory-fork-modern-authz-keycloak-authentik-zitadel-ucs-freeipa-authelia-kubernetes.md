---
title: "From X.500 & Active Directory's LDAP Fork to Modern AuthZ Chains: Evaluating Keycloak, Authentik, Zitadel, Univention UCS, FreeIPA, Authelia, Kanidm, and Kubernetes RBAC/CEL/ReBAC"
description: "How Microsoft embraced-and-extended LDAPv3 into Active Directory's Kerberos PAC monolith, where LDAP actually belongs in a 2026 zero-trust AuthZ chain, a giant architectural matrix separating Keycloak, Authentik, Zitadel, Univention UCS, FreeIPA, Authelia, Kanidm, Dex, Pinniped, Ory, and OpenFGA/OPA, and deep Kubernetes integration with v1.34+ AuthenticationConfiguration and v1.32+ AuthorizationConfiguration CEL."
pubDate: "2026-12-02"
updatedDate: "2026-12-02"
heroImage: "55.jpg"
tags: ["identity", "authz", "ldap", "active-directory", "oidc", "kubernetes", "security", "linux"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Most infrastructure teams choose an authorization architecture backwards. Someone asks *"how should we handle AuthZ?"*, and within fifteen minutes the thread turns into an argument between an old-guard systems engineer demanding Active Directory or FreeIPA, a platform engineer deploying Keycloak or Authentik, a homelab/edge purist advocating Authelia, and an application architect asking why none of them natively solve document-level permissions like Google Docs sharing.

They talk past one another because **"auth" spans four distinct control-plane responsibilities that legacy LDAP directories intentionally collapsed into one protocol**:

1. **Identity Store (Directory / System of Record)**: Stores principals, organizational trees, POSIX UIDs/GIDs, device objects, and lifecycle state (active, disabled, offboarded).
2. **Authentication Broker (AuthN / IdP)**: Proves *who* a human or workload is—via WebAuthn/passkeys, Kerberos TGTs, mTLS/SPIFFE, or OIDC/SAML federation—and mints signed assertions.
3. **Claims Projection & Policy Enforcement Point (PEP)**: Translates upstream identities into scoped tokens, strips stale or toxic claims, enforces MFA freshness, and intercepts network ingress (`ext_authz` / `ForwardAuth`) or API requests.
4. **Authorization Engine / Policy Decision Point (AuthZ / PDP)**: Answers *"can principal `P` perform verb `V` on resource `R` under context `C`?"*—via Kubernetes RBAC, attribute-based CEL/OPA rules, or Zanzibar-style Relationship-Based Access Control (ReBAC) tuples.

Understanding why **Active Directory** became the dominant enterprise monolith—and how **Keycloak**, **Authentik**, **Zitadel**, **Univention UCS**, **FreeIPA**, **Authelia**, **Kanidm**, **Dex**, **Pinniped**, **Ory**, and dedicated **OPA/OpenFGA/Cedar** engines partition those four layers—is the difference between a clean zero-trust stack and a brittle mess of LDAP bind sprawl and `431` cookie explosions.

![Obsidian AuthZ Gatehouse Separating Directory Core, Biometric Prism, Token Bridge, and Policy Lattice](/images/authz-identity-citadel-cyberpunk.jpg)
*Figure 0: The four modern verification planes in sequence—an amber directory store, an electric-cyan biometric/passkey authenticator, a violet cryptographic token bridge, and an emerald policy enforcement lattice rejecting unauthorized intrusion beams before reaching inner workloads.*

---

## 1. History of LDAP & How Microsoft Architecturally Forked It Into Active Directory

To understand why LDAP keeps haunting modern Kubernetes clusters, you have to trace its lineage from bloated OSI committee specs to Redmond's 1999 embrace-and-extend masterstroke.

```text
+-----------------------------------------------------------------------------------+
|               CHRONOLOGICAL LINEAGE: X.500 -> LDAPv3 -> ACTIVE DIRECTORY          |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  1988   ITU-T / ISO X.500 & DAP                                                   |
|         └── Full OSI 7-layer stack, heavy ASN.1 BER encoding; unrunnable on       |
|             commodity TCP/IP workstations.                                        |
|           │                                                                       |
|  1993   LDAPv1 (RFC 1487 — Tim Howes, Steve Kille, Wengyik Yeong, Colin Robbins)  |
|         └── University of Michigan TCP/IP proxy gateway (`ldapd`) front-ending    |
|             X.500 DSA over port 389; followed quickly by LDAPv2 (RFC 1777).       |
|           │                                                                       |
|  1995   Standalone `slapd` (UMich) ──► Splits into:                               |
|         ├── Netscape Directory Server ──► Fedora DS ──► 389 Directory Server      |
|         └── OpenLDAP (1998, Kurt Zeilenga et al.)                                 |
|           │                                                                       |
|  1997   LDAPv3 (RFC 2251, refined in RFC 4510–4519)                               |
|         └── UTF-8 strings, SASL auth, StartTLS, extensible Controls & Referrals.  |
|           │                                                                       |
|  1999   Microsoft Windows 2000 Active Directory (`ntds.dit` on ESE / JET Blue)    |
|         ├── NOT a C-code fork of OpenLDAP—built atop Exchange 5.5's ESE B-tree!   |
|         ├── Fuses LDAPv3 + Kerberos v5 (RFC 1510/4120) + DNS SRV + SMB/GPOs       |
|         └── Injects proprietary MS-PAC authorization SIDs & non-RFC OIDs.         |
|           │                                                                       |
|  2012   Samba 4.0 AD DC (Clean-Room Open-Source Re-implementation)                |
|         └── Implements MS-DRSR, Heimdal/MIT KDC + PAC, and AD-dialect LDAP on LDB;|
|             powers Univention UCS and open-source Samba AD domains today.         |
+-----------------------------------------------------------------------------------+
```

### Did Microsoft Fork OpenLDAP's Code? No—They Forked the *Architecture*

A persistent myth says Microsoft forked University of Michigan `slapd` or OpenLDAP. In reality, Microsoft **built Active Directory from scratch inside `ntds.dit` atop Exchange Server 5.5's Extensible Storage Engine (ESE / JET Blue)**—an indexed transactional B-tree database—and wrapped an LDAPv3 wire parser around it.

What Microsoft *did* fork was the **architectural contract of LDAP**. Classic IETF LDAP (`OpenLDAP`, `389-ds`) was deliberately designed as a **modular, TCP/IP-accessible hierarchical phonebook** whose core operations (`bind`, `search`, `compare`, `modify`) left authentication backends (SASL/Kerberos), DNS discovery, and host policy to separate UNIX daemons. Windows 2000 Active Directory fused **six tightly coupled subsystems** into one indivisible domain controller role:

1. **Multi-Protocol Fusion Over Mandatory DNS SRV**:
   An AD Domain Controller requires clients to locate it via DNS `_ldap._tcp.<domain>`, `_kerberos._tcp.<domain>`, and `_gc._tcp.<domain>` SRV records. It speaks **LDAP/LDAPS (`389/636`)**, **Global Catalog (`3268/3269`)**, **Kerberos v5 (`88`)**, **DNS updates (TSIG/GSS-TSIG)**, **SMB/CIFS SYSVOL** for Group Policy Objects (`GPO`), and **`MS-DRSR` (DRSUAPI over DCE/RPC)** for multi-master replication instead of IETF **`syncrepl` (RFC 4533)**.
2. **Kerberos `MS-PAC` Authorization Bloat**:
   Standard MIT/Heimdal Kerberos returns an *authentication* ticket (`TGT` / `TGS`) containing a client principal (`alice@EXAMPLE.ORG`) and zero authorization groups. Microsoft extended Kerberos `AuthorizationData` with the **Privilege Attribute Certificate (`MS-PAC`)**, stuffing every **Security Identifier (`SID`)**—domain users, nested domain groups, SIDHistory, and claims—directly inside the encrypted Kerberos ticket.
   - **Operational fallout**: Users accumulating 150+ nested AD groups overflow default Windows `MaxTokenSize` (`12 KB` historically, raised to `48 KB` in newer Windows Server builds), silently breaking IIS/NGINX SPNEGO/Negotiate HTTP headers (`400 Bad Request - Request Too Long`). Worse, forging or forging-around the PAC produced legendary domain-wide takeovers like **`MS14-068`** and **`CVE-2021-42287` (`noPac` / SamAccountName spoofing)**.
3. **Proprietary Schema, Auto-`memberOf`, and Non-Standard OIDs**:
   Every AD object carries an immutable binary **`objectGUID`** and domain-scoped **`objectSid`** alongside `sAMAccountName` (20-char NetBIOS legacy) and `userPrincipalName`. AD maintains bidirectional **`member` / `memberOf` linked attributes** natively—whereas stock LDAP originally forced clients to query `(&(objectClass=posixGroup)(memberUid=alice))` or maintain overlays (`slapo-memberof` in OpenLDAP, `memberOf` plugin in 389ds). Even worse, AD relies on **Microsoft-private matching-rule OIDs** that silently break standard LDAP parsers:
   - **`LDAP_MATCHING_RULE_BIT_AND` (`1.2.840.113556.1.4.803`)**: Required to test whether an account is disabled inside the `userAccountControl` bitmask (`0x0002`). Omitting `(!(userAccountControl:1.2.840.113556.1.4.803:=2))` lets **disabled employees continue logging into Linux/Kubernetes apps via LDAP bind**!
   - **`LDAP_MATCHING_RULE_IN_CHAIN` (`1.2.840.113556.1.4.1941`)**: Walks transitive nested group membership server-side—an expensive recursive evaluation unavailable on vanilla OpenLDAP/389ds without bespoke client loops.
4. **Silent `MaxPageSize = 1000` Truncation**:
   Active Directory caps unpaged `ldapsearch` responses at **1,000 entries** by default (`LDAP_ADMIN_LIMIT_EXCEEDED` or truncated result sets unless the client implements **RFC 2696 Simple Paged Results Control**). Countless naive IdP sync scripts silently dropped users #1001+ for years until paged queries became mandatory.
5. **Global Catalog (`3268`) Partial Attribute Omission**:
   In multi-domain AD forests, querying port `389` returns referrals across domains that naive clients fail to chase, while querying the Global Catalog (`3268`) searches the whole forest—*but strips attributes not marked `isMemberOfPartialAttributeSet`*, famously dropping RFC 2307 POSIX `uidNumber`, `gidNumber`, and `loginShell`—plus `sshPublicKey` from the OpenSSH LDAP schema—unless explicitly replicated into the GC schema.
6. **ANR (`Ambiguous Name Resolution`) & Non-Standard Controls**:
   Filters like `(anr=asmith)` expand internally across display name, surname, `sAMAccountName`, and mail—convenient for Outlook address books, disastrously non-portable when migrating to standard LDAP servers.

![Legacy LDAP and Active Directory Monolith vs Modern 4-Plane Zero-Trust AuthZ Chain](/images/authz-ldap-ad-to-modern-chain.jpg)
*Figure 1: Contrasting the monolithic Active Directory pattern (direct app LDAP binds + `MS-PAC` token bloat) against a decoupled 4-plane zero-trust AuthZ chain separating directory storage, OIDC/passkey authentication, PEP claim projection, and dedicated policy evaluation.*

---

## 2. Where LDAP Actually Fits in a Modern Zero-Trust AuthZ Chain

Once you dissect Active Directory's fork, the strategic question clarifies immediately: **should you rip out LDAP entirely, or constrain it to the specific layer where hierarchical directories still win?**

In a modern 2026 production architecture, **no web application, microservice, or Kubernetes API server should ever hold an LDAP service-account bind DN or prompt users for raw passwords to replay via `LDAP Simple Bind`**. Sending user passwords over `LDAPS` from every microservice defeats passkeys/WebAuthn, leaks plaintext credentials into application memory, kills MFA context, and triggers `MaxPageSize` or group-nesting outages.

Instead, place every protocol on its proper plane inside a **4-Plane AuthZ Chain**:

```text
+-----------------------------------------------------------------------------------+
|                    THE 4-PLANE MODERN ZERO-TRUST AUTHZ CHAIN                      |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  PLANE 1: IDENTITY STORE (Directory / DB)                                         |
|  ├── Enterprise Windows/Hybrid : Active Directory / Samba 4 AD (Univention UCS)   |
|  ├── Linux / POSIX Fleet       : FreeIPA (389ds) or Kanidm                        |
|  └── Cloud-Native / SaaS       : PostgreSQL inside Zitadel / Keycloak / Authentik |
|         │                                                                         |
|         │ (Inbound LDAP/LDAPS Sync, SCIM 2.0 Push, or Upstream Kerberos/OIDC)     |
|         ▼                                                                         |
|  PLANE 2: AUTHENTICATION BROKER (IdP — WebAuthn / Passkeys / OIDC / SAML / SPIFFE)|
|  ├── Keycloak / Authentik / Zitadel / Kanidm / Authelia / Dex / Pinniped          |
|  └── Issues short-lived signed JWTs (`ES256`/`EdDSA`), validates hardware FIDO2,  |
|      enforces MFA step-up, normalizes flat or nested directory groups.            |
|         │                                                                         |
|         │ (OIDC ID/Access Tokens + `amr` + filtered `groups`, or mTLS SPIFFE ID)  |
|         ▼                                                                         |
|  PLANE 3: CLAIMS PROJECTION & POLICY ENFORCEMENT POINT (PEP)                      |
|  ├── Control Plane : Kubernetes `AuthenticationConfiguration` CEL + `AuthorizationConfig`|
|  └── Data Plane    : Envoy Gateway `ext_authz` / Traefik `ForwardAuth` (Authelia/ |
|                      Authentik Outpost) / OAuth2-Proxy / SPIFFE Envoy SDS         |
|         │                                                                         |
|         │ (Filtered Identity + Resource Context)                                  |
|         ▼                                                                         |
|  PLANE 4: AUTHORIZATION ENGINE / POLICY DECISION POINT (PDP)                      |
|  ├── Coarse RBAC   : Kubernetes RBAC / IdP Role Claims                            |
|  ├── Context ABAC  : OPA (Rego) / Cedar / Kubernetes CEL Webhooks                 |
|  └── Fine ReBAC    : OpenFGA / SpiceDB / Ory Keto (Google Zanzibar relation tuples)|
+-----------------------------------------------------------------------------------+
```

### The Three Legitimate Roles Left for LDAP in 2026

1. **Upstream Enterprise Source of Truth Feeding Your OIDC IdP**:
   If HR provisions hires into Microsoft Active Directory, Univention UCS, or FreeIPA, **only one component**—your IdP (`Keycloak`, `Authentik`, `Zitadel`, `Dex`, or `Authelia`)—talks `LDAPS` (or SCIM / Kerberos) to the directory. Every downstream app speaks pure OIDC/OAuth2 + WebAuthn.
2. **Linux Host & Infrastructure AuthN/NSS (`SSSD` / `kanidm-unixd` / NFSv4 / `sudo`)**:
   Web protocols like OIDC do not natively populate `/etc/passwd` UID/GID mappings inside `getpwuid(3)` / `nsswitch.conf`, mount `sec=krb5p` NFSv4 exports, or enforce host-based `sudo` and HBAC rules on bare-metal SSH bastions. That remains the turf of **FreeIPA (`389ds` + `SSSD` + MIT Kerberos)** or **Kanidm (`kanidm-unixd`)**.
3. **Downstream Read-Only Virtual LDAP Outposts for Legacy Appliances**:
   Hardware network switches, IPMI/BMC management controllers, legacy NAS appliances, Jenkins plugins, and enterprise printers only speak LDAP bind. Modern platforms like **Authentik (LDAP Outpost)** and **Kanidm (read-only LDAPS gateway)** expose a locked-down virtual LDAP endpoint backed by their modern user database—letting you enforce MFA/app-passwords and zero direct AD exposure.

### Four Reasons Direct LDAP Fails as a Modern Application AuthZ Engine

- **No Object-Level ReBAC**: LDAP answers *"is Alice in `CN=finance-editors`?"* (`O(1)` group list). It cannot efficiently express Google-Drive-style ownership graphs (*"Alice can edit `doc:991` because she is an `editor` of `folder:Q4`, which is parent of `doc:991`, unless `doc:991` has `viewer_override`"*).
- **Zero Request-Time Context (No ABAC)**: LDAP schema attributes cannot evaluate request-time signals like source WireGuard subnet, device posture, hardware-key `amr == ["hwk"]`, time-of-day maintenance windows, or deployment freeze flags.
- **Bind Sprawl & Blast Radius**: Putting LDAP credentials in 40 app configmaps forces 40 TLS/filter configurations—most of which forget `userAccountControl` disabled checks (`1.2.840.113556.1.4.803:=2`) or silently truncate at 1,000 rows.
- **Static Group Explosion**: Encoding every `(tenant, environment, service, permission)` cross-product into AD security groups creates tens of thousands of groups, blowing past Kerberos `MaxTokenSize` and OIDC header limits (`8 KB` / `16 KB`).

---

## 3. Evaluating the Modern Options: The Core Six + Essential Contenders

Now let's dissect every system you named—**Keycloak**, **Authentik**, **Zitadel**, **Univention UCS**, **FreeIPA**, and **Authelia**—plus the critical **identity, federation, and AuthZ PDP engines** that round out the real-world toolkit.

### 3.1 Keycloak (The Java/Quarkus Enterprise Federation Titan)
- **Runtime & Storage**: Java on **Quarkus** (shifted off legacy WildFly in Keycloak 17+), backed by **PostgreSQL** (or MySQL/MariaDB/Oracle) with **Infinispan** for session caching/cluster state. Expect **`~512 MB–1.5 GB+` RAM** per pod under production load.
- **What It Excels At**:
  - Unmatched protocol breadth: certified **OIDC / OAuth 2.0**, **SAML 2.0**, **OAuth 2.0 Token Exchange**, **FAPI / mTLS client auth**, **Kerberos/SPNEGO**, native inbound **SCIM 2.0** (preview in 26.7, supported from 26.8, users + groups per realm), and rich bidirectional **LDAP/AD User Federation** (write-back, password sync, Kerberos principal linking).
  - **Keycloak Authorization Services (UMA 2.0)**: Unlike most IdPs, Keycloak embeds an actual **PDP** supporting resource servers, scopes, policies (RBAC, JS/time/client/regex/group rules), and **RPT (Requesting Party Token)** evaluation via `/token` (`uma-ticket`).
  - **Keycloak Organizations** (previewed in v25, fully supported from v26) gives B2B multi-tenant realm management without spawning hundreds of expensive separate realms.
- **Trade-offs & Footguns**: Heavy JVM footprint compared to Go/Rust peers, historically tricky Infinispan split-brain tuning across multi-AZ Kubernetes (improved greatly in persistent-session / non-distributed-cache modes), complex UI/themes (`Keycloakify` helps), and no virtual LDAP *server* to expose users to legacy appliances.

### 3.2 Authentik (The Flow-Driven Python/Go Swiss-Army Knife)
- **Runtime & Storage**: **Python/Django** core (`server` + `worker`) paired with ultra-lean **Go Outposts** (`proxy`, `ldap`, `radius`, `rac`). Crucially, starting in **Authentik 2025.10, Redis was completely removed**—background tasks, WebSockets, and proxy outpost sessions now live solely inside **PostgreSQL** (simplifying HA ops, though expect roughly **~50% more PostgreSQL connections**, so deploy `PgBouncer` or size `max_connections` appropriately). Baseline footprint is **`~450 MB–900 MB` RAM**.
- **What It Excels At**:
  - **Programmable Flows, Stages & Policies**: Visual/Blueprint YAML state machine where login, enrollment, passwordless WebAuthn, geolocation risk checks, and group-mapping Expression Policies (Python-sandboxed) compose cleanly.
  - **First-Class Outposts (Kubernetes-Integrated)**: Authentik can automatically deploy and reconcile **Go Outpost pods/ingresses** directly inside your Kubernetes cluster for **LDAP server exposure**, **RADIUS**, **Reverse-Proxy `ForwardAuth` / `ext_authz`**, and **RAC (RDP/SSH/VNC bastion)**.
  - **Licensing Clarity**: Core IAM, OIDC, SAML, SCIM, Flows, WebAuthn, and basic LDAP/Proxy/RADIUS outposts are **MIT-licensed**; the `authentik/enterprise/` code path unlocks paid commercial add-ons (PAM, Entra ID/Google Workspace native sync, FIPS, Chrome device trust, mTLS auth enhancements, scheduled offboarding).
- **Trade-offs & Footguns**: Higher RAM/CPU than Go binaries like Authelia/Zitadel; Python expression policies require discipline under GitOps (`Blueprints` YAML) so manual UI clicks don't drift from IaC.

### 3.3 Zitadel (The Event-Sourced Go Cloud-Native & Multi-Tenant Platform)
- **Runtime & Storage**: Single **Go binary** (`~100–250 MB` RAM) backed by **PostgreSQL 14–18**. Note an important architectural shift: **Zitadel v3 officially dropped CockroachDB support** in favor of standardizing purely on **PostgreSQL** to streamline managed cloud deployments, operational stability, and query predictability.
- **What It Excels At**:
  - **Event Sourcing / CQRS Architecture**: Every identity mutation, role grant, organization creation, and login event is appended as an immutable cryptographic audit event—a dream for SOC 2 / ISO 27001 / regulated B2B SaaS auditability and point-in-time state reconstruction.
  - **True Multi-Tenancy Out of the Box**: First-class hierarchy of **Instances -> Organizations -> Projects -> Roles -> Authorizations (Grants)**, letting B2B customers self-administer their own IdPs, branding, and custom domains via **gRPC / REST APIs** without stepping on sibling tenants.
  - **Actions (in-process JavaScript via goja / HTTP-webhook Actions V2)**: Mutate JWT claims or block logins mid-flow cleanly without restarting Java runtimes.
  - **License**: **AGPL-3.0** core (login UI & SDKs under MIT/Apache-2.0).
- **Trade-offs & Footguns**: Can consume **upstream LDAP/AD** as an external login provider, **but does NOT run a virtual LDAP server** or RADIUS server or Linux POSIX `nsswitch` daemon—and has no reverse-proxy forward-auth mode. Built for modern OIDC/SAML/API apps, not legacy switches or Linux PAM.

### 3.4 Univention Corporate Server (UCS 5.2) & Nubus for Kubernetes
- **Runtime & Storage**: Debian 12 (*Bookworm*) appliance platform (UCS 5.2) combining **Samba 4 AD DC** (providing full Active Directory Domain Controller compatibility including GPOs, Kerberos, SMB, and domain joins for Windows workstations!), **OpenLDAP** synchronized via Univention's bidirectional **`S4-Connector`**, **BIND DNS**, and **Keycloak** (in **UCS 5.2**, Univention retired SimpleSAMLphp/Kopano Konnect and standardized on **Keycloak as the sole default Identity Provider**).
- **What It Excels At**:
  - The premier **open-source drop-in replacement for Microsoft Active Directory** when you still have Windows desktops, Group Policies, SMB file shares, and domain-joined servers—coupled cleanly with a modern Keycloak OIDC/SAML portal and an integrated enterprise App Center.
  - **Univention Nubus for Kubernetes**: Packaging UCS's core identity engine (Univention Management Console, Portal, UDM directory API, Keycloak, and directory sync) as **Helm-deployable Kubernetes microservices**—bridging enterprise self-service portals with K8s-native GitOps.
- **Trade-offs & Footguns**: UCS itself is a stateful multi-daemon Linux appliance VM/bare-metal suite (`~2–4 GB+` RAM)—far heavier than needed if you have zero Windows domain-join or SMB/GPO requirements.

### 3.5 FreeIPA / Red Hat IdM (The Linux Infrastructure & POSIX Authority)
- **Runtime & Storage**: Integrated RHEL/Fedora/Rocky/Debian-client suite binding **389 Directory Server** (multi-master LDAP), **MIT Kerberos KDC**, **Dogtag Certificate System (PKI CA)**, **BIND DNS (`bind-dyndb-ldap`)**, and client **`SSSD`**. Expect **`~1.5–3 GB` RAM** per replica VM.
- **What It Excels At**:
  - The undisputed gold standard for **Linux host & bare-metal infrastructure IAM**: centralized POSIX UIDs/GIDs, **`sudo` rules**, **HBAC (Host-Based Access Control)** determining which engineers may SSH into which hosts from where, automatic **SSH public key & host-certificate distribution**, **Certmonger** internal host/service TLS auto-renewal, and **native Cross-Realm AD Forest Trusts** (letting Windows AD users log into Linux servers via Kerberos without duplicating passwords!).
  - Supports **External IdP (`ipa-idp`) authentication** via OAuth2 Device Authorization Grant / OIDC (Keycloak, Entra ID, Okta) so even SSH logins can enforce upstream WebAuthn/MFA.
- **Trade-offs & Footguns**: FreeIPA is **not** a native OIDC/SAML web SSO IdP—it explicitly expects you to pair it with **Keycloak**, **Authentik**, or **Ipsilon** for web/Kubernetes OIDC tokens! Running FreeIPA *inside* ephemeral Kubernetes pods is strongly discouraged (deep `systemd`/PKI/Kerberos/DNS host coupling); keep it on dedicated immutable VMs or bare-metal replicas.

### 3.6 Authelia (The Featherweight Edge Gateway & OIDC/Forward-Auth Guardian)
- **Runtime & Storage**: Single **Go binary** (`~30–60 MB` RAM!) backed by **SQLite**, **PostgreSQL**, or **MySQL/MariaDB** plus optional **Redis** for multi-replica HA state/rate-limiting. **Apache-2.0** licensed.
- **What It Excels At**:
  - **Certified OpenID Connect 1.0 Provider** (including PKCE, JWT client assertions, PAR, dynamic/static clients) **combined with a rock-solid Reverse-Proxy PEP (`ForwardAuth` / `ext_authz`)** that drops cleanly in front of **Envoy Gateway, Traefik, NGINX, Caddy, or HAProxy**.
  - Fine-grained declarative YAML **Access Control Rules** evaluated right at the HTTP edge (`domain`, `domain_regex`, `resources`, `methods`, `networks` CIDR, `subject` user/group, enforcing `one_factor`, `two_factor` with FIDO2 WebAuthn/TOTP/Duo, or `deny`).
- **Trade-offs & Footguns**: Authelia intentionally **is NOT a user directory CRUD server**—there is no admin panel to create/edit users or reset passwords inside Authelia's UI. You pair it with an external LDAP backend (**LLDAP**, **AD**, **FreeIPA**, **OpenLDAP**, **389ds**) or a YAML file backend. It also intentionally omits SAML 2.0 and SCIM provisioning.

---

### 3.7 What You Shouldn't Forget: 6 Critical Complementary Tools in 2026

Evaluating only those six omits the platforms solving **half of modern Kubernetes and zero-trust AuthZ** today:

1. **Kanidm (Rust Memory-Safe Identity Platform)**:
   Written end-to-end in **Rust** around an ACID SQLite store, Kanidm replaces *both* lightweight IdPs and heavy Linux POSIX directories (`~50–120 MB` RAM, MPL-2.0). It ships **passkey/WebAuthn-first** auth, **OAuth2/OIDC** (`ES256`), **`kanidm-unixd`** (NSS/PAM + TPM-backed offline login + SSH public keys), a **read-only LDAPS gateway** for legacy apps, **built-in RADIUS (`EAP-TLS` / `MSCHAPv2`)** for Wi-Fi/VPNs, and **SCIM import**. For pure-Linux + K8s shops with zero Windows AD dependencies, Kanidm is arguably the cleanest 2026 challenger to FreeIPA + Keycloak combined.
2. **Dex (CNCF Sandbox Stateless OIDC Broker)**:
   A tiny stateless Go daemon built specifically to **bridge `kube-apiserver` to upstream GitHub, GitLab, AD/LDAP, SAML, or multiple OIDC IdPs** when you only need a thin normalization shim (though Kubernetes v1.34+ `AuthenticationConfiguration` reduces how often you need Dex for multi-issuer OIDC!).
3. **LLDAP + Pocket ID (The Minimalist Sovereign Stack)**:
   - **LLDAP** (Rust, `<30 MB` RAM): an opinionated, simple web-UI + GraphQL + read-only LDAP directory specifically built for Authelia and homelab/SMB self-hosting without 1990s LDIF pain.
   - **Pocket ID** (Go, `<30 MB` RAM): a sleek **passkey-only OIDC provider** with zero passwords—perfect when paired with OIDC-native apps and `kubectl` passkey flows.
4. **Pinniped (The Managed-Kubernetes Multi-Cluster Auth Bridge)**:
   On **EKS, GKE, or AKS**, cloud providers **do not let you pass custom `--authentication-config` flags to `kube-apiserver`** or trust arbitrary internal OIDC IdPs consistently across 50 clusters. **Pinniped** solves this cleanly via a Supervisor + Concierge architecture: users authenticate once to Keycloak/Zitadel/AD at the Supervisor, and each cluster's **Concierge** issues short-lived (`5-minute`) client X.509 certificates impersonating the authenticated user into `kube-apiserver` via standard `TokenCredentialRequest` APIs!
5. **Ory Stack (`Kratos` + `Hydra` + `Keto`)**:
   Modular Go microservices (Apache-2.0) splitting **user management/flows (`Kratos`)**, **high-throughput OAuth2/OIDC (`Hydra`)**, and **Google-Zanzibar ReBAC (`Keto`)**—ideal when engineering teams want embedded headless APIs rather than an off-the-shelf portal.
6. **Dedicated Policy Engines (PDPs) & Workload Identity**:
   - **OPA (Open Policy Agent / Rego)** & **Kyverno**: Declarative ABAC and Kubernetes admission/authorization policy engines evaluating arbitrary JSON/JWT/context payloads.
   - **OpenFGA (CNCF) / AuthZed SpiceDB**: Purpose-built **Google Zanzibar Relationship-Based Access Control (ReBAC)** engines answering sub-10ms graph checks (*"`user:alice` `can_deploy` `cluster:prod-01`"*) that LDAP and static JWT roles cannot model.
   - **Cedar**: Rust-backed, formally analyzable RBAC + ABAC policy language (from AWS) with millisecond local evaluation.
   - **SPIFFE / SPIRE**: Cryptographic workload identity (`spiffe://cluster.local/ns/.../sa/...` X.509 SVIDs & JWT SVIDs) eliminating static API keys and LDAP service binds between pods.

---

## 4. The Giant Comparison Matrix (14 Platforms Separated by Architectural Differences)

Use this matrix to separate directories, IdP brokers, reverse-proxy gateways, and true policy engines across every architectural axis:

| Platform | Primary Layer / Role | Runtime & Typical RAM | Storage Backend | Inbound LDAP/AD Auth? | Exposes Outbound LDAP Server? | Kerberos / POSIX (`NSS/PAM`) / Win AD Join? | OIDC / SAML / SCIM Support | Native AuthZ Model | WebAuthn / Passkeys & MFA | License | Kubernetes Fit |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- | :--- | :--- | :---: | :--- | :--- |
| **Keycloak** | Enterprise IdP + Federation Broker + UMA PDP | Java (Quarkus) / `512M–1.5G+` | PostgreSQL (+ Infinispan cache) | **Yes** (Full sync, write-back, Krb) | **No** | Kerberos/SPNEGO browser auth; no POSIX/Win join | **OIDC + SAML 2.0 + SCIM 2.0** (native SCIM preview in 26.7, supported from 26.8) | RBAC, Organizations, **UMA 2.0 Policy PDP** | **Full** (FIDO2, TOTP, Step-up) | Apache-2.0 | **High** (Official Operator, HA, heavy RAM) |
| **Authentik** | Flow-Based IdP + Multi-Protocol Outposts | Python/Django + Go Outposts / `450M–900M` | **PostgreSQL only** (Redis removed in 2025.10) | **Yes** (AD/LDAP sync & auth) | **Yes** (Go LDAP Outpost) | RADIUS outpost (`EAP-TLS` Ent); no native POSIX/KDC | **OIDC + SAML + SCIM 2.0** | Flows/Stages + Python Expression Policies + Proxy ACLs | **Full** (WebAuthn, TOTP, Duo) | **MIT core** + paid `enterprise/` | **Very High** (Auto-reconciles K8s Outposts) |
| **Zitadel** | Cloud-Native Event-Sourced Multi-Tenant IdP | Go binary / `100M–250M` | **PostgreSQL 14–18** (CockroachDB dropped in v3) | **Yes** (Upstream LDAP login IDP) | **No** | None | **OIDC + SAML** (Actions/APIs for sync; gRPC-first) | Multi-tenant Orgs, Projects, Role Grants, JS (goja) / HTTP-webhook Actions V2 | **Full** (Passkeys/FIDO2, TOTP) | **AGPL-3.0** core | **Very High** (Stateless Go pods + PG) |
| **Univention UCS 5.2 (+ Nubus)** | Full AD-Compatible Enterprise Suite + Portal | Debian 12: Samba 4 + OpenLDAP + **Keycloak** / `2G–4G+` | Samba LDB + OpenLDAP + PG | **Yes** (AD Trusts / Sync) | **Yes** (Full AD LDAP + OpenLDAP) | **Full Win AD DC (`Samba 4`), Kerberos, GPO, SMB, POSIX** | **OIDC + SAML** (via Keycloak in 5.2; Nubus UDM API) | AD ACLs + UDM Roles + Keycloak | **Full** (via Keycloak) | GPL/AGPL + Commercial Support | **Medium/High** (UCS on VMs; **Nubus** built for K8s) |
| **FreeIPA (Red Hat IdM)** | Linux Infrastructure Directory, PKI & Kerberos | C/Python (`389ds` + MIT Krb + Dogtag + BIND) / `1.5G–3G` | 389ds (LMDB) multi-master | **Cross-Realm AD Trusts** | **Yes** (Full 389ds LDAPv3) | **Gold-standard POSIX `SSSD`, `sudo`, HBAC, SSH keys, Krb, CA** | External IdP auth (`ipa-idp`); pair w/ Keycloak for SSO | **Host HBAC, `sudo`, SELinux user maps** | Smartcards, OTP, external IdP FIDO2 | GPLv3+ | **Poor inside pods** (Run on VMs; pair w/ Keycloak/Dex for K8s) |
| **Authelia** | Lightweight Forward-Auth PEP + OIDC IdP | Go binary / `30M–60M` | SQLite / PostgreSQL (+ opt Redis) | **Yes** (Primary auth backend: AD/LDAP/LLDAP) | **No** | None | **Certified OIDC 1.0** (No SAML, No SCIM) | Edge HTTP ACLs (domain, path, method, CIDR, subject, 1FA/2FA) | **Full** (WebAuthn/Passkeys, TOTP, Duo) | Apache-2.0 | **Excellent** (Ingress/Gateway API `ext_authz` champ) |
| **Kanidm** | Modern Unified IdP + POSIX + RADIUS + LDAPS | Rust binary / `50M–120M` | Embedded ACID SQLite | SCIM import (designed as primary SoT) | **Yes** (Read-only LDAPS gateway) | **`kanidm-unixd` NSS/PAM, TPM offline auth, SSH keys, RADIUS** | **OIDC/OAuth2 + SCIM import** (No SAML) | Role/Group OIDC scopes + UNIX POSIX + RADIUS policies | **Passkey/WebAuthn-first** (Attested FIDO2) | MPL-2.0 | **High** (Tiny Rust pod + SSH/Linux fleet unity) |
| **Dex** | Stateless Kubernetes OIDC Federation Broker | Go binary / `30M–80M` | Kubernetes CRDs / SQLite / PG | **Yes** (Upstream LDAP/AD connector) | **No** | None | **OIDC output** <- SAML/OIDC/GitHub/LDAP upstream | Pass-through group mapping only | Delegated to upstream IdPs | Apache-2.0 | **Classic K8s shim** (Fewer reasons to deploy post-K8s 1.34) |
| **LLDAP + Pocket ID** | Minimalist Directory + Passkey-Only OIDC IdP | Rust + Go / `<60M` total | SQLite / PostgreSQL | N/A (LLDAP *is* the directory) | **Yes** (Simple read-only LDAP) | Minimal (`uid`/`mail`/groups; no full POSIX/Krb) | **OIDC** (Pocket ID) + LDAP (LLDAP) | Basic groups; pair w/ Authelia for edge ACLs | **Passkey-only** (Pocket ID) | GPL-3.0 / BSD-2 | **High** (Tiny homelab / edge cluster footprint) |
| **Pinniped** | Multi-Cluster Managed-K8s Auth Supervisor | Go controllers / `50M–150M` | Kubernetes CRDs / Secrets | **Yes** (LDAP/AD, OIDC, GitHub connectors) | **No** | None (Issues short-lived K8s X.509 client certs) | Consumes OIDC/LDAP -> K8s `TokenCredentialRequest` | Delegates to target cluster K8s RBAC | Delegated + `kubelogin`/CLI browser flow | Apache-2.0 | **Essential for EKS/GKE/AKS** multi-cluster SSO |
| **Ory (`Kratos`/`Hydra`/`Keto`)** | Composable Headless AuthN + OAuth2 + ReBAC | Go services / `150M–400M` | PostgreSQL / MySQL / CockroachDB | Custom hooks/SCIM (API-first) | **No** | None | **Certified OIDC + OAuth2** (SAML via Enterprise/Polis) | **`Ory Keto`: Google Zanzibar ReBAC tuples** | **Full** (WebAuthn, TOTP, Passkeys) | Apache-2.0 | **High** (Microservice-native Helm charts) |
| **OpenFGA / SpiceDB** | Dedicated Fine-Grained ReBAC AuthZ PDP | Go binaries / `80M–250M` | PostgreSQL / MySQL / CockroachDB | **No** (Pure PDP) | **No** | None | **No** (Consumes authenticated subject IDs via gRPC/REST) | **True Google Zanzibar ReBAC graph (`<10ms`)** | N/A (Pure AuthZ) | Apache-2.0 | **Very High** (CNCF OpenFGA sidecar/service or Webhook) |
| **OPA / Cedar** | Dedicated Policy-as-Code ABAC/RBAC PDP | Go (`OPA`) / Rust (`Cedar`) / `30M–120M` | In-memory bundle / git / OCI | **No** (Pure PDP) | **No** | None | **No** (Evaluates JWT claims + JSON resource context) | **Arbitrary Rego (`OPA`) or provable RBAC+ABAC (`Cedar`)** | N/A (Pure AuthZ) | Apache-2.0 | **Native K8s PDP** (Envoy `ext_authz`, Webhook, Admission) |
| **Microsoft AD / Samba 4 AD** | Legacy Enterprise Domain Controller Monolith | C++ (`ntds.dit`) / C (`Samba 4 LDB`) / `2G–8G` | ESE JET Blue (`ntds.dit`) / LDB | Native Authority | **Yes** (AD-dialect LDAP + GC `3268`) | **Native Windows GPO, Kerberos `MS-PAC`, SMB, DNS** | **Requires AD FS / Entra / Keycloak** for OIDC/SAML | Static nested SIDs/ACLs (bloat-prone) | Windows Hello / FIDO2 (via Entra/AD FS) | Proprietary / GPLv3 (`Samba`) | **Poor direct** (Wrap behind Keycloak/Authentik/Pinniped) |

### Reference Architecture Pairing Matrix: Picking the Right Stack

| Organization / Fleet Profile | Recommended Stack | Why This Combination Wins |
| :--- | :--- | :--- |
| **Windows-Heavy Enterprise + Mixed Linux/K8s** | **AD / Univention UCS 5.2** -> **Keycloak** -> **K8s `AuthenticationConfiguration` + RBAC** | Keeps Windows GPOs, SMB, and domain joins intact inside UCS/AD while shielding every web app and K8s cluster behind pure OIDC (`ES256`) and group filtering. |
| **Pure-Linux Bare-Metal Fleet + Kubernetes** | **FreeIPA** (on VMs) + **Keycloak** (or **Kanidm** alone for modern shops) | FreeIPA handles `SSSD`, `sudo`, HBAC, and host PKI; Keycloak bridges FreeIPA into OIDC for Kubernetes. Alternatively, **Kanidm** replaces *both* with a single 80 MB Rust binary if you don't need Dogtag CA or legacy MIT Kerberos trusts. |
| **Multi-Tenant B2B SaaS Platform** | **Zitadel** (IdP) + **OpenFGA** (or **SpiceDB**) + **Envoy + OPA** | Zitadel gives cryptographic event-sourced tenant/organization isolation in Go + PostgreSQL, while OpenFGA answers sub-10ms document/workspace ReBAC checks that JWT claims cannot express. |
| **Fleet of Managed EKS / GKE / AKS Clusters** | **Corporate IdP (Keycloak / Authentik / Zitadel)** + **Pinniped** | Pinniped works identically across cloud providers without modifying managed `kube-apiserver` flags, eliminating static `kubeconfig` secrets. |
| **Lean Self-Hosted / Sovereign K8s Cluster** | **LLDAP** (or **Kanidm**) + **Authelia** + **Gateway API (`extAuth`)** | Total memory footprint under `150 MB`, certified OIDC for `kubectl` and apps, plus declarative HTTP `ForwardAuth`/`ext_authz` ACLs in front of every internal UI. |
| **Homelab / Zero-Legacy Passkey-Only** | **Pocket ID** (or **Kanidm**) + **Envoy Gateway** | Zero passwords, hardware-backed passkey OIDC login across apps and cluster dashboards. |

---

## 5. Deep Dive: Fitting Modern AuthN & AuthZ Into Kubernetes

Integrating identity and authorization into **Kubernetes** splits across **two entirely different planes**:
1. **The Control Plane (`kube-apiserver`)**: Authenticating `kubectl` engineers and CI runners (`AuthenticationConfiguration`), then gating API verbs on Pods, Secrets, and CRDs (`AuthorizationConfiguration` + RBAC + Webhook).
2. **The Data Plane (Gateway API / Ingress / Workload Mesh)**: Protecting dashboards (`Grafana`, `Argo CD`, `Harbor`) via `ext_authz` / `ForwardAuth`, and enforcing fine-grained app permissions via **OPA**, **OpenFGA**, and **SPIFFE/SPIRE**.

![Kubernetes v1.34+ Control Plane and Data Plane Authentication and Authorization Mesh](/images/authz-kubernetes-oidc-cel-rbac-mesh.jpg)
*Figure 2: Dual-plane Kubernetes architecture—the Control Plane verifies `kubelogin` OIDC JWTs via `v1.34+` `AuthenticationConfiguration` CEL and chains `Node -> RBAC -> CEL Webhook` in `AuthorizationConfiguration`, while the Data Plane routes browser/API traffic through Gateway API `ext_authz` outposts and workload-level OPA/OpenFGA/SPIFFE engines.*

### 5.1 Control Plane AuthN: `AuthenticationConfiguration` (`apiserver.config.k8s.io/v1`, GA in v1.34)

Before Kubernetes v1.30–v1.34, `kube-apiserver` forced operators into rigid `--oidc-issuer-url`, `--oidc-username-claim`, and `--oidc-groups-prefix` flags: **only one issuer**, **no hot reload**, and **no conditional validation**.

**`StructuredAuthenticationConfiguration` graduated to GA (`apiserver.config.k8s.io/v1`) in Kubernetes v1.34**, passed via `--authentication-config=/etc/kubernetes/auth-config.yaml` (note: mixing legacy `--oidc-*` flags with `--authentication-config` causes `kube-apiserver` to fail startup immediately!). It brings **multiple OIDC/JWT issuers**, **automatic file hot-reload**, and **inline Common Expression Language (`CEL`) claim validation & mapping**:

```yaml
# /etc/kubernetes/auth-config.yaml (Kubernetes v1.34+ GA)
apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
jwt:
  - issuer:
      url: https://idp.example.org/realms/platform
      audiences:
        - https://kubernetes.default.svc
    claimValidationRules:
      - expression: "claims.email_verified == true"
        message: "Verified email claim is required for cluster authentication"
      # Enforce hardware passkey (hwk) or MFA (mfa) right at the API server door!
      - expression: "has(claims.amr) && ('hwk' in claims.amr || 'mfa' in claims.amr)"
        message: "Hardware WebAuthn (hwk) or verified MFA (mfa) is required"
    claimMappings:
      username:
        expression: "'oidc:' + claims.email"
      groups:
        # Defense-in-depth: strip any spoofed system:* group from upstream directory/IdP!
        expression: "claims.groups.filter(g, !g.startsWith('system:')).map(g, 'oidc:' + g)"
      uid:
        expression: "claims.sub"
      extra:
        - key: "auth.example.org/department"
          valueExpression: "has(claims.department) ? [claims.department] : []"
    userValidationRules:
      - expression: "!user.groups.exists(g, g == 'system:masters' || g == 'oidc:system:masters')"
        message: "Upstream claims cannot bind privileged system groups"
```

Look closely at the **CEL security guard** in `claimMappings.groups` and `userValidationRules`: if an upstream Active Directory group happens to be named `system:masters` (or a compromised OIDC connector injects it), stripping `system:` and rejecting `system:masters` inside `kube-apiserver` prevents silent privilege escalation to cluster-admin!

### 5.2 Control Plane AuthZ: `AuthorizationConfiguration` (`apiserver.config.k8s.io/v1`, GA in v1.32; `Node -> RBAC -> CEL Webhook`)

Every authenticated principal now enters the **Authorization chain** (`--authorization-config=/etc/kubernetes/authz-config.yaml`). Historically, adding an OPA/Cedar `Webhook` authorizer forced `kube-apiserver` to serialize **every single API read/write** (`kubelet` heartbeats, pod watches, metrics scrapes) across HTTP to your webhook—killing API server latency under load.

With **`AuthorizationConfiguration` (`apiserver.config.k8s.io/v1`)**, you chain native `Node` + `RBAC` alongside **multiple scoped `Webhook` authorizers gated by CEL `matchConditions`**:

```yaml
# /etc/kubernetes/authz-config.yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AuthorizationConfiguration
authorizers:
  - type: Node
    name: node-authorizer
  - type: RBAC
    name: rbac-authorizer
  - type: Webhook
    name: opa-crd-and-prod-guard
    webhook:
      timeout: 3s
      authorizedTTL: 5m
      unauthorizedTTL: 30s
      subjectAccessReviewVersion: v1
      failurePolicy: Deny   # Fail CLOSED for sensitive production & CRD mutations
      matchConditionSubjectAccessReviewVersion: v1
      matchConditions:
        - expression: "has(request.resourceAttributes)"
        - expression: "request.resourceAttributes.namespace == 'production' || request.resourceAttributes.resource == 'customresourcedefinitions'"
        - expression: "!('system:masters' in request.groups)"
      connectionInfo:
        type: KubeConfigFile
        kubeConfigFile: /etc/kubernetes/authz-webhook-kubeconfig.yaml
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: oidc-platform-sre-admin
subjects:
  - kind: Group
    name: "oidc:platform-sre"
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: cluster-admin
  apiGroup: rbac.authorization.k8s.io
```

Because `AuthorizationConfiguration` short-circuits on **`Allow`** or **`Deny`** and continues on **`NoOpinion`**, routine `staging` traffic hits `RBAC` with zero webhook network overhead, while `production` secrets or `customresourcedefinitions` mutations route straight into your `OPA` / `OpenFGA` / `Cedar` webhook (`failurePolicy: Deny`). Note: if you want the webhook to *veto* requests even when an overly broad RBAC `ClusterRole` might otherwise allow them, place the `Webhook` **before** `RBAC` in `authorizers:` so its `Deny` short-circuits ahead of `RBAC`'s `Allow`!

### 5.3 Data Plane PEP: Gateway API `ext_authz` (`Authelia` / `Authentik Outpost`) & Header-Size Trap

For web apps and internal engineering tools behind **Envoy Gateway / Cilium Gateway API / Traefik**, place **Authelia** or an **Authentik Proxy Outpost** directly on the HTTP request path via `extAuth` / `ForwardAuth`:

```yaml
# Envoy Gateway SecurityPolicy wiring Authelia as fail-closed ext_authz PEP
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata:
  name: authelia-ext-authz
  namespace: ingress-gateway
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: internal-admin-console
  extAuth:
    failOpen: false
    headersToExtAuth:
      - Cookie
      - Authorization
      - X-Forwarded-Proto
      - X-Forwarded-Host
      - X-Forwarded-Uri
    http:
      backendRefs:
        - name: authelia
          namespace: auth-system
          port: 9091
      path: /api/authz/ext-authz/
      headersToBackend:
        - Remote-User
        - Remote-Groups
        - Remote-Email
        - Remote-Name
```

**Three production traps on the Kubernetes data plane**:
1. **Header Spoofing Unless Edge Sanitizes `Remote-*`**: If a client can reach your backend pod directly (bypassing Envoy/Traefik), or if the proxy doesn't strip client-supplied `Remote-User` / `X-Auth-Request-User` headers before `ext_authz`, attackers forge admin headers trivially! Enforce **Cilium/Kubernetes `NetworkPolicy`** permitting pod ingress *strictly* from the Gateway namespace and configure your proxy to overwrite/strip untrusted identity headers.
2. **AD Group Bloat -> HTTP `431 Request Header Fields Too Large`**: When an employee belongs to 180 nested AD groups and Keycloak/Authentik serializes all 180 full DNs into the OIDC token or `Remote-Groups` header, Envoy/NGINX rejects requests with **`431`** or **`502 Bad Gateway`**! Always configure regex/prefix group filtering (`k8s-*`, `app-*`) at the IdP mapper so only cluster-relevant groups enter tokens and proxy headers.
3. **The In-Cluster IdP Chicken-and-Egg Trap**: If your Keycloak/Authentik/Zitadel runs *inside* the same Kubernetes cluster whose `kube-apiserver` trusts it for OIDC, a broken CNI upgrade or PostgreSQL outage locks operators out of `kubectl` right when they need to fix it! **Always** isolate the IdP's database (external HA PostgreSQL or independent `CloudNativePG` with local `NodePort`/emergency access), keep an offline break-glass client X.509 certificate (`system:masters` in an encrypted vault / YubiKey, rotated regularly), and never place your IdP pod's health behind the ingress it authenticates.

### 5.4 Race-Tested Go AuthZ Chain & Claims Pipeline Verification Harness

Below is a self-contained Go verification package (`go test -race -v -count=1 ./...`) modeling the complete path from **Active Directory `userAccountControl` & cycle-safe nested group resolution** -> **`AuthenticationConfiguration` CEL OIDC validation & `system:` guard** -> **ordered `AuthorizationConfiguration` (`RBAC` + CEL-matched `Webhook`)** -> **Zanzibar ReBAC tuple graph evaluation**:

```go
// authz_chain.go
package authzchain

import (
	"errors"
	"fmt"
	"strings"
)

// Active Directory userAccountControl bitmask flags.
const (
	UACAccountDisable uint32 = 0x0002 // LDAP_MATCHING_RULE_BIT_AND (1.2.840.113556.1.4.803)
	UACLockout        uint32 = 0x0010
)

var (
	ErrUserDisabled      = errors.New("AD account disabled (userAccountControl & 0x0002)")
	ErrUserLockedOut     = errors.New("AD account locked out")
	ErrUserNotFound      = errors.New("directory entry not found")
	ErrInvalidIssuer     = errors.New("OIDC issuer mismatch")
	ErrInvalidAudience   = errors.New("OIDC audience mismatch")
	ErrClaimRuleRejected = errors.New("CEL-equivalent claimValidationRule rejected token")
)

type DirectoryEntry struct {
	SAMAccountName     string
	UserPrincipalName  string
	UserAccountControl uint32
	MemberOf           []string
}

type Directory struct {
	Users  map[string]DirectoryEntry
	Groups map[string][]string // Group DN -> parent group DNs (supports cycles)
}

// ResolveEffectiveGroups models Active Directory's
// (&(sAMAccountName=...)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))
// plus cycle-safe LDAP_MATCHING_RULE_IN_CHAIN (1.2.840.113556.1.4.1941) expansion.
func (d *Directory) ResolveEffectiveGroups(sam string) ([]string, error) {
	u, ok := d.Users[sam]
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrUserNotFound, sam)
	}
	if u.UserAccountControl&UACAccountDisable != 0 {
		return nil, fmt.Errorf("%w: %s", ErrUserDisabled, sam)
	}
	if u.UserAccountControl&UACLockout != 0 {
		return nil, fmt.Errorf("%w: %s", ErrUserLockedOut, sam)
	}

	visited := make(map[string]bool)
	queue := append([]string(nil), u.MemberOf...)
	var out []string

	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		if visited[cur] {
			continue // Cycle guard prevents infinite recursion on circular AD groups
		}
		visited[cur] = true
		out = append(out, cur)
		for _, parent := range d.Groups[cur] {
			if !visited[parent] {
				queue = append(queue, parent)
			}
		}
	}
	return out, nil
}

type OIDCClaims struct {
	Issuer        string
	Audiences     []string
	Email         string
	EmailVerified bool
	AMR           []string
	Groups        []string
	Department    string
}

type Principal struct {
	Username string
	Groups   []string
	Extra    map[string]string
}

type K8sJWTAuthenticator struct {
	ExpectedIssuer   string
	ExpectedAudience string
	UsernamePrefix   string
	GroupPrefix      string
	RequireMFA       bool
}

func (a *K8sJWTAuthenticator) Authenticate(c OIDCClaims) (Principal, error) {
	if c.Issuer != a.ExpectedIssuer {
		return Principal{}, fmt.Errorf("%w: got %q", ErrInvalidIssuer, c.Issuer)
	}
	audOK := false
	for _, aud := range c.Audiences {
		if aud == a.ExpectedAudience {
			audOK = true
			break
		}
	}
	if !audOK {
		return Principal{}, ErrInvalidAudience
	}
	if !c.EmailVerified || c.Email == "" {
		return Principal{}, fmt.Errorf("%w: email_verified must be true", ErrClaimRuleRejected)
	}
	if a.RequireMFA {
		mfaOK := false
		for _, method := range c.AMR {
			if method == "mfa" || method == "hwk" {
				mfaOK = true
				break
			}
		}
		if !mfaOK {
			return Principal{}, fmt.Errorf("%w: missing hardware/MFA claim in amr", ErrClaimRuleRejected)
		}
	}

	groups := make([]string, 0, len(c.Groups))
	for _, g := range c.Groups {
		if strings.HasPrefix(g, "system:") {
			return Principal{}, fmt.Errorf("%w: reserved group prefix %q", ErrClaimRuleRejected, g)
		}
		groups = append(groups, a.GroupPrefix+g)
	}

	return Principal{
		Username: a.UsernamePrefix + c.Email,
		Groups:   groups,
		Extra:    map[string]string{"auth.example.org/department": c.Department},
	}, nil
}

type Decision int

const (
	NoOpinion Decision = iota
	Allow
	Deny
)

type AccessRequest struct {
	Principal Principal
	Namespace string
	Resource  string
	Verb      string
	ObjectID  string
}

type Authorizer interface {
	Name() string
	Authorize(req AccessRequest) Decision
}

func EvaluateAuthorizationChain(chain []Authorizer, req AccessRequest) (Decision, string) {
	for _, az := range chain {
		switch az.Authorize(req) {
		case Allow:
			return Allow, az.Name()
		case Deny:
			return Deny, az.Name()
		case NoOpinion:
			continue
		}
	}
	return Deny, "default-deny"
}

type RBACAuthorizer struct {
	Bindings map[string][]struct {
		Namespace string
		Resource  string
		Verb      string
	}
}

func (r *RBACAuthorizer) Name() string { return "RBAC" }

func (r *RBACAuthorizer) Authorize(req AccessRequest) Decision {
	for _, g := range req.Principal.Groups {
		for _, rule := range r.Bindings[g] {
			nsOK := rule.Namespace == "*" || rule.Namespace == req.Namespace
			resOK := rule.Resource == "*" || rule.Resource == req.Resource
			verbOK := rule.Verb == "*" || rule.Verb == req.Verb
			if nsOK && resOK && verbOK {
				return Allow
			}
		}
	}
	return NoOpinion
}

type ScopedWebhookAuthorizer struct {
	WebhookName  string
	MatchFunc    func(AccessRequest) bool
	FailureDeny  bool
	Healthy      bool
	AllowHandler func(AccessRequest) Decision
}

func (w *ScopedWebhookAuthorizer) Name() string { return w.WebhookName }

func (w *ScopedWebhookAuthorizer) Authorize(req AccessRequest) Decision {
	if w.MatchFunc != nil && !w.MatchFunc(req) {
		return NoOpinion // Skipped by CEL matchConditions
	}
	if !w.Healthy {
		if w.FailureDeny {
			return Deny
		}
		return NoOpinion
	}
	return w.AllowHandler(req)
}

type RelationTuple struct {
	Subject  string
	Relation string
	Object   string
}

type ReBACGraph struct {
	Tuples []RelationTuple
}

func (g *ReBACGraph) Check(subject, relation, object string, maxDepth int) bool {
	return g.checkDepth(subject, relation, object, maxDepth, make(map[string]bool))
}

func (g *ReBACGraph) checkDepth(subject, relation, object string, depth int, seen map[string]bool) bool {
	if depth < 0 {
		return false
	}
	key := subject + "|" + relation + "|" + object
	if seen[key] {
		return false
	}
	seen[key] = true

	for _, t := range g.Tuples {
		if t.Subject == subject && t.Relation == relation && t.Object == object {
			return true
		}
	}
	for _, t := range g.Tuples {
		if t.Subject == subject && t.Relation == "member" {
			if g.checkDepth(t.Object+"#member", relation, object, depth-1, seen) {
				return true
			}
		}
	}
	return false
}
```

And the companion race-tested verification suite (`go test -race -v -count=1 ./...`, all 5 tests passing):

```go
// authz_chain_test.go
package authzchain

import (
	"errors"
	"sync"
	"testing"
)

func TestADDisabledAccountBlockedAndCyclicGroupsSafe(t *testing.T) {
	dir := Directory{
		Users: map[string]DirectoryEntry{
			"alice": {
				SAMAccountName:     "alice",
				UserAccountControl: 0x0200,
				MemberOf:           []string{"CN=k8s-admins,OU=Groups,DC=corp"},
			},
			"disabled_bob": {
				SAMAccountName:     "disabled_bob",
				UserAccountControl: 0x0200 | UACAccountDisable,
				MemberOf:           []string{"CN=k8s-admins,OU=Groups,DC=corp"},
			},
		},
		Groups: map[string][]string{
			"CN=k8s-admins,OU=Groups,DC=corp":   {"CN=platform-ops,OU=Groups,DC=corp"},
			"CN=platform-ops,OU=Groups,DC=corp": {"CN=k8s-admins,OU=Groups,DC=corp", "CN=sre-all,OU=Groups,DC=corp"},
			"CN=sre-all,OU=Groups,DC=corp":      nil,
		},
	}

	groups, err := dir.ResolveEffectiveGroups("alice")
	if err != nil {
		t.Fatalf("unexpected error for alice: %v", err)
	}
	if len(groups) != 3 {
		t.Fatalf("expected 3 unique groups despite cycle, got %v", groups)
	}
	if _, err := dir.ResolveEffectiveGroups("disabled_bob"); !errors.Is(err, ErrUserDisabled) {
		t.Fatalf("expected ErrUserDisabled for disabled_bob, got %v", err)
	}
}

func TestK8sOIDCClaimsValidationAndSystemGroupPrefixGuard(t *testing.T) {
	auth := K8sJWTAuthenticator{
		ExpectedIssuer:   "https://idp.example.org/realms/platform",
		ExpectedAudience: "https://kubernetes.default.svc",
		UsernamePrefix:   "oidc:",
		GroupPrefix:      "oidc:",
		RequireMFA:       true,
	}

	_, err := auth.Authenticate(OIDCClaims{
		Issuer:        auth.ExpectedIssuer,
		Audiences:     []string{auth.ExpectedAudience},
		Email:         "alice@example.org",
		EmailVerified: true,
		AMR:           []string{"pwd"},
		Groups:        []string{"platform-sre"},
	})
	if !errors.Is(err, ErrClaimRuleRejected) {
		t.Fatalf("expected ErrClaimRuleRejected without MFA, got %v", err)
	}

	_, err = auth.Authenticate(OIDCClaims{
		Issuer:        auth.ExpectedIssuer,
		Audiences:     []string{auth.ExpectedAudience},
		Email:         "attacker@example.org",
		EmailVerified: true,
		AMR:           []string{"pwd", "hwk"},
		Groups:        []string{"system:masters"},
	})
	if !errors.Is(err, ErrClaimRuleRejected) {
		t.Fatalf("expected ErrClaimRuleRejected for system: group, got %v", err)
	}

	p, err := auth.Authenticate(OIDCClaims{
		Issuer:        auth.ExpectedIssuer,
		Audiences:     []string{auth.ExpectedAudience},
		Email:         "alice@example.org",
		EmailVerified: true,
		AMR:           []string{"hwk"},
		Groups:        []string{"platform-sre"},
		Department:    "infra",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if p.Username != "oidc:alice@example.org" || len(p.Groups) != 1 || p.Groups[0] != "oidc:platform-sre" {
		t.Fatalf("unexpected principal mapping: %+v", p)
	}
}

func TestLayeredAuthZChainAllowDenyNoOpinionShortCircuit(t *testing.T) {
	rbac := &RBACAuthorizer{
		Bindings: map[string][]struct {
			Namespace string
			Resource  string
			Verb      string
		}{
			"oidc:app-devs": {{Namespace: "staging", Resource: "deployments", Verb: "update"}},
		},
	}
	prodWebhook := &ScopedWebhookAuthorizer{
		WebhookName: "opa-prod-guard",
		MatchFunc: func(r AccessRequest) bool {
			return r.Namespace == "production" || r.Resource == "networkpolicies"
		},
		FailureDeny: true,
		Healthy:     true,
		AllowHandler: func(r AccessRequest) Decision {
			if r.Principal.Extra["auth.example.org/department"] == "secops" {
				return Allow
			}
			return Deny
		},
	}
	chain := []Authorizer{rbac, prodWebhook}
	dev := Principal{
		Username: "oidc:dev@example.org",
		Groups:   []string{"oidc:app-devs"},
		Extra:    map[string]string{"auth.example.org/department": "apps"},
	}

	if dec, by := EvaluateAuthorizationChain(chain, AccessRequest{
		Principal: dev, Namespace: "staging", Resource: "deployments", Verb: "update",
	}); dec != Allow || by != "RBAC" {
		t.Fatalf("expected Allow by RBAC, got dec=%v by=%s", dec, by)
	}
	if dec, by := EvaluateAuthorizationChain(chain, AccessRequest{
		Principal: dev, Namespace: "production", Resource: "secrets", Verb: "get",
	}); dec != Deny || by != "opa-prod-guard" {
		t.Fatalf("expected Deny by opa-prod-guard, got dec=%v by=%s", dec, by)
	}
}

func TestReBACTupleGraphTransitiveGrant(t *testing.T) {
	graph := ReBACGraph{
		Tuples: []RelationTuple{
			{Subject: "user:oidc:alice@example.org", Relation: "member", Object: "team:core-infra"},
			{Subject: "team:core-infra#member", Relation: "member", Object: "group:prod-deployers"},
			{Subject: "group:prod-deployers#member", Relation: "can_deploy", Object: "cluster:prod-01"},
		},
	}
	if !graph.Check("user:oidc:alice@example.org", "can_deploy", "cluster:prod-01", 4) {
		t.Fatal("expected transitive Zanzibar tuple grant to evaluate true")
	}
	if graph.Check("user:oidc:mallory@example.org", "can_deploy", "cluster:prod-01", 4) {
		t.Fatal("expected unauthorized user to evaluate false")
	}
}

func TestConcurrentAuthZEvaluationRaceFree(t *testing.T) {
	rbac := &RBACAuthorizer{
		Bindings: map[string][]struct {
			Namespace string
			Resource  string
			Verb      string
		}{
			"oidc:platform-sre": {{Namespace: "*", Resource: "pods", Verb: "get"}},
		},
	}
	chain := []Authorizer{rbac}
	p := Principal{Username: "oidc:sre@example.org", Groups: []string{"oidc:platform-sre"}}
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if dec, _ := EvaluateAuthorizationChain(chain, AccessRequest{
				Principal: p, Namespace: "default", Resource: "pods", Verb: "get",
			}); dec != Allow {
				t.Errorf("expected Allow, got %v", dec)
			}
		}()
	}
	wg.Wait()
}
```

### 5.5 Production AuthZ & Kubernetes Failure-Mode Matrix

| Failure Mode | Root Mechanism | Observable Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **Disabled AD Accounts Stay Logged In** | LDAP bind filter checks `sAMAccountName` without AD `userAccountControl` bitmask | Offboarded user logs in cleanly via LDAP connector | Enforce `(!(userAccountControl:1.2.840.113556.1.4.803:=2))` and short-lived OIDC tokens + SCIM deprovisioning |
| **Silent User Truncation at 1,000** | Active Directory `MaxPageSize=1000` caps unpaged LDAP searches | Users #1001+ vanish from IdP sync without fatal error | Enable **RFC 2696 Paged Results** (`pageSize <= 500`) in every LDAP federation connector |
| **Global Catalog Drops POSIX UIDs** | Querying AD port `3268` omits attributes outside Partial Attribute Set | `uidNumber`/`gidNumber`/`sshPublicKey` return empty | Query domain port `389/636` or mark POSIX attrs in GC replication / isolate Linux POSIX in FreeIPA/Kanidm |
| **`MS-PAC` & Cookie `431` Overflow** | Deeply nested AD groups bloat Kerberos tickets & OIDC JWT headers | `400 Bad Request` / `431 Request Header Fields Too Large` | Filter OIDC `groups` mappers to app-relevant prefixes (`k8s-*`) and fetch app grants via `/userinfo` or OpenFGA |
| **`kube-apiserver` Rejects Flag Combo** | Passing legacy `--oidc-*` flags alongside `--authentication-config` | `kube-apiserver` refuses to start on upgrade | Migrate all OIDC flags cleanly into `apiserver.config.k8s.io/v1` `AuthenticationConfiguration` |
| **Upstream `system:masters` Spoofing** | Unprefixed OIDC `groups` claim allows directory group named `system:masters` | Directory admin silently gains full `cluster-admin` | Set `groups` prefix (`oidc:`) + CEL `filter(g, !g.startsWith('system:'))` + `userValidationRules` |
| **RBAC Bypass of Guardrail Webhook** | `RBAC` placed *before* `Webhook` in `AuthorizationConfiguration` | `RBAC` `Allow` short-circuits before protective `Webhook` runs | Place vetoing `Webhook` ahead of `RBAC` (gated by tight CEL `matchConditions`) |
| **Webhook Latency Storm on `kube-apiserver`** | External AuthZ webhook intercepts all `Node` & `list/watch` traffic | Control-plane CPU/latency spikes across cluster | Put `Node` first, set `authorizedTTL`/`unauthorizedTTL`, and filter strictly via CEL `matchConditions` |
| **In-Cluster IdP Boot Deadlock** | `kube-apiserver` trusts OIDC pod inside same cluster during CNI/DB outage | `kubectl` returns `Unauthorized`; cannot debug broken cluster | Maintain hardware-backed offline break-glass X.509 cert + isolated HA PostgreSQL |
| **Authentik 2025.10+ PG Connection Exhaustion** | Removal of Redis shifts sessions, tasks, and WebSockets onto PostgreSQL | `FATAL: remaining connection slots are reserved` after upgrade | Increase PostgreSQL `max_connections` by ~50%+ or place `PgBouncer` in front of DB |
| **Zitadel v3 / CockroachDB Upgrade Surprise** | Zitadel v3 dropped CockroachDB support for PostgreSQL 14–18 | Upgrade blocked on legacy v2 CockroachDB storage clusters | Run Zitadel's database mirror/migration path onto PostgreSQL 16+ prior to v3 upgrade |
| **Proxy `Remote-User` Header Forgery** | Direct pod access or misconfigured proxy leaves client `Remote-User` intact | Attacker sends `Remote-User: admin` straight to backend | Lock pod ingress with `NetworkPolicy` to Gateway namespace and strip/overwrite headers at PEP |

---

## Closing Thought

Active Directory unified directory storage, Kerberos tickets, and authorization groups inside one proprietary domain controller—a brilliant trade-off for 2000s Windows LANs that turns toxic inside multi-tenant cloud and Kubernetes infrastructure. In 2026, treating **LDAP strictly as a specialized directory/POSIX substrate**, terminating human and workload AuthN at a **dedicated OIDC/passkey broker** (`Keycloak`, `Authentik`, `Zitadel`, `Kanidm`, `Authelia`, or `Pinniped`), validating tokens at **`kube-apiserver` `AuthenticationConfiguration` CEL** and **Gateway API `ext_authz`**, and delegating fine-grained resource decisions to **`AuthorizationConfiguration` RBAC/OPA/OpenFGA/Cedar** lets every layer do the one job it was actually engineered to win.
