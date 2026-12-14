---
title: "Killing the Zombie VIP: Healing K3s Embedded etcd/raft commitTo Panics, Keepalived /readyz Weight Math, and the cluster-init: true Split-Brain Trap"
description: "Why interface-only Keepalived leaves floating Kubernetes VIPs glued to panicked etcd nodes, how go.etcd.io/raft/v3 commitTo panics lock up control planes, and how quorum-gated member rejoins plus atomic config rewrites prevent 1-node split-brain."
pubDate: "2026-12-14"
updatedDate: "2026-12-14"
heroImage: "66.jpg"
tags: ["kubernetes", "k3s", "etcd", "raft", "keepalived", "vrrp", "linux", "high-availability"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

You run a five-node bare-metal K3s control plane (`cp-01` through `cp-05`, `192.0.2.11`–`192.0.2.15`) fronted by a floating VRRP virtual IP (`192.0.2.10:6443`) managed by Keepalived. You designed it for `F = 2` fault tolerance: two entire control-plane servers can burn to ash and `etcd` still maintains a `3/5` Raft voting quorum.

Yet when **one** power supply hiccups or an unsynced storage write cache drops tail WAL frames on `cp-01` (`priority 120`), the **entire cluster goes dark**. Worker kubelets stall, `kubectl` gets `connection refused` from `192.0.2.10:6443` (the host is up; nothing is listening), and `etcdctl` run directly against `cp-02..cp-05` reports four completely healthy control planes sitting idle.

When you SSH onto `cp-01`, the root cause jumps straight off `journalctl`:

1. Embedded `etcd` panicked during boot because its persisted `HardState.Commit` (482910) pointed past the last WAL entry that survived on disk (482895) — the `state.commit … is out of range` / `tocommit(482910) is out of range [lastIndex(482895)]` family of Raft panics — crashing `k3s` into a tight `systemd` restart loop before opening `:6443`.
2. Because `keepalived` only watched Layer-1 Ethernet link state on `eth0` (which is still `LOWER_UP`), `cp-01` stubbornly held `192.0.2.10` as a **Zombie VIP**—refusing to cede traffic to four healthy backups.
3. Worse still: if an engineer clears the crash loop by deleting `/var/lib/rancher/k3s/server/db/etcd` on the node that originally bootstrapped the cluster (`cp-01`) while **`cluster-init: true`** still sits inside `/etc/rancher/k3s/config.yaml`, K3s silently initializes a brand-new empty 1-node etcd cluster, passes `:6443/readyz`, steals the VIP back, and leaves every pod in the fleet stranded in silent split-brain.

Here is how those three failures chain together across Linux VRRP, `go.etcd.io/raft/v3`, and K3s bootstrap state—and the hardened configurations and Go preflight checks that neutralize every single one.

---

## 1. The Zombie VIP: Why Interface-Only Keepalived Blackholes Your Kubernetes Control Plane

A floating IP is an L3 construct (`ip addr add 192.0.2.10/32 dev eth0`), while Kubernetes control-plane liveness lives seven layers up inside `kube-apiserver` and its backing Raft store. When `keepalived.conf` tracks only `eth0` carrier or daemon PID existence (`pgrep k3s`), VRRP decouples IP ownership from actual API health.

![Zombie VIP failure vs Keepalived /readyz weight preemption](/images/k3s-zombie-vip-vrrp-weight-preemption.jpg)
*Figure 1: Interface-only Keepalived holding `192.0.2.10` on a panicked `cp-01` node (top) versus `chk_k3s_api` probing local `/readyz` with `weight -30`, forcing preemption onto healthy `cp-02` after roughly 6–10 seconds of detection plus VRRP master-down time (bottom).*

### `/readyz` vs. `/livez` vs. Raw TCP `:6443`

Choosing the wrong health probe still leaves subtle Zombie VIP cracks:

| Probe Target | What It Actually Verifies | Failure Mode If Used Alone |
| :--- | :--- | :--- |
| **TCP connect `:6443` (`nc -z`)** | Socket is bound and listening | Passes during early startup or shutdown drain *before* `etcd` attaches or after informer caches stall; TLS handshake isn't checked |
| **`GET /livez`** | `kube-apiserver` process hasn't deadlocked internally | Answers "should this process be restarted?", not "should it receive traffic?"; it can return `200` while the server is still initializing or draining and storage reads are failing |
| **`GET /readyz`** | `kube-apiserver` *plus* `etcd`, poststarthooks, informer sync, and shutdown checks (verbose output names them: `[+]etcd`, `[+]shutdown`, …) | **Correct L7 gate.** Returns non-200 when its etcd check fails or `kube-apiserver` enters graceful termination — though the etcd check itself can take a few seconds to time out, so treat this as a seconds-scale signal, not an instantaneous one |

Watch one crucial production auth wrinkle: if your cluster sets `--anonymous-auth=false` on `kube-apiserver`, `curl -k https://127.0.0.1:6443/readyz` returns HTTP **`401 Unauthorized`**, making `-f` (`--fail`) demote **every node in the fleet** into backup/fault! On `--anonymous-auth=false` clusters, pass Keepalived a dedicated readiness credential — a ServiceAccount token bound to a role allowing `get` on the `/readyz` non-resource URL, or a client certificate/key:

```bash
curl -sSf --max-time 2 \
  --cacert /var/lib/rancher/k3s/server/tls/server-ca.crt \
  --cert /var/lib/rancher/k3s/server/tls/client-admin.crt \
  --key /var/lib/rancher/k3s/server/tls/client-admin.key \
  https://127.0.0.1:6443/readyz -o /dev/null
```

*(Note: `client-admin` is full cluster-admin — shown only because it is the credential already on disk. Prefer a least-privilege readiness token/cert, readable only by the user the script runs as; do not hand cluster-admin to a health-check script as a permanent arrangement.)*

### VRRP Weight Math: Beating Master-Backup Priority Deltas Without `weight 0` Blackouts

Keepalived `vrrp_script` weights follow one strict arithmetic inequality whenever a node loses health checks:

$$|w| > P_{\text{master}} - P_{\text{backup}}$$

Look closely at what happens when priorities are chosen sloppily:
- Suppose `cp-01` has `priority 120`, `cp-02` has `priority 100`, and an engineer writes `weight -15`. When `cp-01` fails `/readyz`, its effective priority drops to `120 - 15 = 105`. Because **`105 > 100`**, `cp-01` *still* outranks `cp-02` and keeps the Zombie VIP!
- Suppose instead you omit `weight` or set **`weight 0`**: Keepalived treats script failure as a fatal **`FAULT`** state transition, completely withdrawing from VRRP elections. That works when only one host fails—until an overloaded local loopback probe stalls for 4 seconds on *all* control planes simultaneously during an API spike, dropping every node into `FAULT` and leaving **`0` owners for `192.0.2.10`**.
- Setting **`weight -30`** on `[120, 100]` satisfies `|-30| > 20`: single-node `cp-01` failure demotes it cleanly to `90 < 100` (after `fall 2` failed probes — 3–6s of detection at `interval 3`, plus the VRRP master-down interval (`3 × advert_int + skew_time`, ≈3.6s at `advert_int 1` and priority 100) before `cp-02` actually takes the VIP, so budget roughly 6–10s end to end), while a synchronized transient blip across all nodes shifts `120 -> 90` and `100 -> 70`, preserving `cp-01` as active VIP holder instead of blackholing the subnet!

Here is the hardened Keepalived configuration fragment enforcing both script security and preemption:

```ini
global_defs {
    router_id k3s_cp_01
    script_user keepalived_script
    enable_script_security
    vrrp_garp_master_refresh 60
}

vrrp_script chk_k3s_api {
    # Assumes anonymous /readyz is allowed; on --anonymous-auth=false clusters use the credentialed variant above.
    script "/usr/bin/curl -ksSf --max-time 2 https://127.0.0.1:6443/readyz -o /dev/null"
    interval 3
    fall 2
    rise 2
    weight -30
}

vrrp_instance VI_K8S_API {
    state BACKUP
    interface eth0
    virtual_router_id 51
    priority 120          # cp-02 uses 100, cp-03 uses 90, etc.; no nopreempt, so a healed cp-01 preempts back
    advert_int 1

    authentication {
        auth_type PASS
        auth_pass changeme   # only the first 8 chars are used; PASS auth is trivially sniffable and non-compliant with RFC 5798 — treat as a typo guard, not security
    }

    virtual_ipaddress {
        192.0.2.10/32 dev eth0
    }

    track_script {
        chk_k3s_api
    }
}
```

---

## 2. Inside `etcd/raft` `commitTo` Out-of-Range Panics: WAL Tail Loss vs. `HardState.Commit`

Why does embedded `etcd` refuse to boot at all instead of asking peers for missing log entries? Inside `go.etcd.io/raft/v3`, local Raft log replay obeys a non-negotiable persistence invariant:

```text
  Disk Snapshot + Write-Ahead Log (WAL)           WAL HardState Record
+---------------------------------------+       +----------------------------+
|  ... | #482894 | #482895 |  TORN TAIL |       | Term: 18 | Vote: cp-01     |
+--------------------------+------------+       | HardState.Commit: 482910   |
                           ^                    +----------------------------+
                    WAL lastIndex(482895)                     |
                                                              v
  INVARIANT VIOLATION: tocommit(482910) > lastIndex(482895)  ===>  panic()!
```

![Inside etcd/raft commitTo panic WAL anatomy and quorum recovery](/images/etcd-raft-committo-panic-wal-anatomy.jpg)
*Figure 2: Raft WAL tail truncation leaving `HardState.Commit` pointing past `lastIndex` (top) and the 6-step quorum-gated member eviction and snapshot resync sequence (bottom).*

During normal operation, etcd's WAL `Save` writes new log entries first and the `HardState` record (term, vote, commit index — it lives in the WAL, not in the bbolt MVCC backend) after them, then syncs. That ordering is what makes `HardState.Commit ≤ lastIndex` an invariant. It breaks when storage reorders what `fsync` promised: a virtualization write cache that lies about durability, a power loss that flushes the later HardState sector but drops earlier entry sectors, or a hypervisor snapshot that captures the WAL directory inconsistently:

- On reboot, `etcd` loads snapshots and replays WAL segments up to `lastIndex(482895)`.
- On restart, Raft loads that `HardState` and checks whether the committed index it records actually exists in local Raft storage.
- Finding commit 482910 past `lastIndex` 482895, Raft deliberately panics — at load time as `state.commit 482910 is out of range [0, 482895]`, and the same invariant guards runtime advancement in `raftLog.commitTo` as **`tocommit(482910) is out of range [lastIndex(482895)]. Was the raft log corrupted, truncated, or lost?`** — rather than silently serving Kubernetes API reads and watches across missing state transitions!

Because `etcd` is mathematically corrupted locally on `cp-01` while four voting peers (`cp-02..cp-05`) hold intact replicas of entries `#482896..#482910`, **restarting `k3s` will crash-loop until the member is repaired**, and **running `k3s server --cluster-reset` is strictly forbidden unless majority quorum itself is dead** (`< 3` surviving members in a 5-node cluster): `--cluster-reset` discards the peer membership table and forces a solo cluster seed, throwing away quorum divergence safeguards.

### The Quorum-Gated Single-Member Rejoin Protocol

When majority quorum is healthy (`healthyCount >= (N/2) + 1`), recovery takes six surgical steps:

1. **Verify Majority Quorum on Surviving Peers**: Run `etcdctl member list` and `etcdctl endpoint health` from `cp-02` (`192.0.2.12`). Only proceed with local deletion if quorum is alive (`>= 3/5` healthy voters).
2. **Fence the Dead Node First**: Stop `k3s` on `cp-01` (and `keepalived` too, if the old interface-only config still holds the VIP) so nothing on the poisoned node can rejoin or reclaim traffic mid-repair. If the node is unreachable, skip to eviction.
3. **Evict ONLY the Dead Member ID**: From a surviving peer, `etcdctl member remove <dead-member-id>` (with the etcd client certs, as in the runbook) cleanly removes `cp-01`'s poisoned Raft member slot from the healthy cluster without interrupting active leaders or writes.
4. **Archive ONLY `/var/lib/rancher/k3s/server/db/etcd`**: Archive *exclusively* `db/etcd` on `cp-01` (move it aside; delete only after the node has rejoined cleanly). **Never wipe `/var/lib/rancher/k3s/server/tls`**—keeping the cluster CA, service-account signing keys, and node certs intact is what lets the node rejoin under the existing trust root instead of forcing a TLS rotation across every worker kubelet.
5. **Sanitize `config.yaml` (`cluster-init: true` -> `server: https://<healthy-peer>:6443`)**, and confirm the join `token:` is still present in the config (or supplied via environment) — a `server:` URL without the token cannot join. Remove bootstrap initialization flags before touching `systemctl start k3s` (Section 3 explains why).
6. **Rejoin as Raft Learner -> Full Voter**: K3s joins the live cluster as a non-voting learner (`MemberAddAsLearner`), catches up from the leader — snapshot plus log tail — and K3s's own promotion loop promotes it to full voting status once it is in sync. Verify with `etcdctl member list` that it shows as a started voter, and that `:6443/readyz` returns `200`, before calling the node healed.

---

## 3. The Sticky `cluster-init: true` Landmine: How Wiping `db/etcd` Forks a Second Cluster

This is the classic second-order operational disaster that turns a 2-minute node recovery into a cluster-wide outage.

When engineers first bring up a multi-node K3s HA control plane, node `cp-01` is bootstrapped with:

```yaml
# /etc/rancher/k3s/config.yaml written on Day 0
cluster-init: true
token: "K10..."
```

While an etcd datastore already exists on disk, K3s ignores the datastore arguments (`cluster-init`, `server`, …) across ordinary reboots — the K3s docs say exactly this. **The trap arms itself silently months later when an operator stops `k3s` and removes `db/etcd` to heal Raft corruption—forgetting to edit `/etc/rancher/k3s/config.yaml`.**

![Sticky cluster-init: true split-brain trap vs atomic peer config rewrite](/images/k3s-cluster-init-split-brain-rewrite.jpg)
*Figure 3: Deleting `db/etcd` while `cluster-init: true` remains in `config.yaml` forks an empty 1-node etcd database that passes `:6443/readyz` and steals the VIP back (top); atomic config rewriting targets an explicit healthy peer instead of the VIP (bottom).*

Look at the exact chain reaction inside K3s when `systemctl start k3s` executes with an empty `db/etcd` directory and sticky `cluster-init: true`:

1. K3s checks `db/etcd`: empty. It reads `config.yaml`: `cluster-init: true`.
2. Instead of joining `cp-02..cp-05`, `cp-01` **initializes a completely separate single-node etcd cluster with a new Cluster ID and zero pods/secrets/nodes**.
3. That empty single-node `etcd` achieves `1/1` local quorum instantly!
4. Local `kube-apiserver` initializes default namespaces (`default`, `kube-system`) and starts returning **`200 ok`** on **`https://127.0.0.1:6443/readyz`**.
5. Keepalived's `chk_k3s_api` passes `rise 2`, restores `cp-01`'s priority from `90` back to **`120`**, and — preemption being enabled — **steals the floating VIP `192.0.2.10` right off `cp-02`!**
6. Worker kubelets dialing `https://192.0.2.10:6443` suddenly hit an empty apiserver — same CA, if `tls/` was preserved, so TLS validates fine against a cluster with none of their node objects, pods, or secrets — while `cp-02..cp-05` hold the real production database behind closed doors.

### Why Recovery Should Set `server:` to a Surviving Peer IP—Not Your Own VIP

Joining through a fixed registration address or VIP is a normal, documented K3s HA pattern — but recovery is the one moment it bites. Setting `server: https://192.0.2.10:6443` (the floating VIP itself) looks clean on paper, until `cp-01` is the node holding `192.0.2.10` with its apiserver down: `k3s` then dials itself, gets `ECONNREFUSED`, and retries the join against its own dead port until Keepalived moves the VIP away — which, in the zombie-VIP failure that started this incident, it never does.

Pinning `server: https://192.0.2.12:6443` (or iterating across verified non-VIP healthy peer IPs from your quorum check) makes rejoin traffic deterministic directly onto a live voting etcd member—while replacing `config.yaml` via symlink-safe temp file + `fsync` + `rename` (+ directory `fsync`) ensures a crash mid-edit leaves either the old config or the new one, never a torn half-write.

---

## 4. Go Verification Harness: VRRP Weight Math, Quorum Gate, and Atomic Rewrite

To prevent regression inside infrastructure daemons or cluster reconciliation scripts, encode all three invariants directly into preflight code. Below is the complete Go module implementing VRRP preemption verification, `commitTo` log parsing with Raft quorum gating, and symlink-safe atomic `config.yaml` rewriting:

```go
package k3sha

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var (
	ErrZeroWeightFaultRisk     = errors.New("keepalived vrrp_script weight=0 triggers FAULT state blackouts on transient blips")
	ErrInsufficientWeightDelta = errors.New("abs(scriptWeight) must exceed masterPrio - backupPrio for preemption")
	ErrQuorumUnsafe            = errors.New("insufficient healthy voting etcd peers to preserve quorum; refusing member wipe")
	ErrSelfVIPJoinLoop         = errors.New("no non-VIP healthy peer server URL available; joining via local VIP risks self-dial loop")
	ErrSymlinkTarget           = errors.New("refusing to rewrite symlinked config path")

	// Runtime advancement panic from raftLog.commitTo, and the load-time
	// variant from raft.loadState when HardState.Commit is past the WAL tail.
	commitToRe    = regexp.MustCompile(`tocommit\((\d+)\)\s+is\s+out\s+of\s+range\s+\[lastIndex\((\d+)\)\]`)
	stateCommitRe = regexp.MustCompile(`state\.commit\s+(\d+)\s+is\s+out\s+of\s+range\s+\[\d+,\s*(\d+)\]`)
)

type VRRPDecision struct {
	Owner               string // "master" or "backup"
	MasterEffectivePrio int
	BackupEffectivePrio int
}

func clampVRRPPriority(p int) int {
	if p < 1 {
		return 1
	}
	if p > 254 {
		return 254
	}
	return p
}

// EvaluateVRRPPreemption validates RFC 5798 VRRP base priority clamping [1, 254],
// enforces |weight| > masterPrio - backupPrio, forbids weight=0 FAULT blackouts,
// and computes deterministic active VIP ownership across health states.
func EvaluateVRRPPreemption(masterPrio, backupPrio, scriptWeight int, masterHealthy, backupHealthy bool) (VRRPDecision, error) {
	if scriptWeight == 0 {
		return VRRPDecision{}, ErrZeroWeightFaultRisk
	}
	if scriptWeight < -253 || scriptWeight > 253 {
		return VRRPDecision{}, fmt.Errorf("keepalived vrrp_script weight %d out of range [-253, 253]", scriptWeight)
	}
	mp := clampVRRPPriority(masterPrio)
	bp := clampVRRPPriority(backupPrio)

	absWeight := scriptWeight
	if absWeight < 0 {
		absWeight = -absWeight
	}
	if mp >= bp && absWeight <= (mp-bp) {
		return VRRPDecision{}, fmt.Errorf("%w: |%d| <= (%d - %d)", ErrInsufficientWeightDelta, scriptWeight, mp, bp)
	}

	effective := func(base int, healthy bool) int {
		if scriptWeight < 0 {
			if healthy {
				return base
			}
			return clampVRRPPriority(base + scriptWeight)
		}
		if healthy {
			return clampVRRPPriority(base + scriptWeight)
		}
		return base
	}

	effM := effective(mp, masterHealthy)
	effB := effective(bp, backupHealthy)

	// Ties are broken in VRRP by the higher primary IP address; with no IP
	// input here, a tie is reported as master retention — size weights so
	// the degraded comparison is never a tie.
	owner := "master"
	if effB > effM {
		owner = "backup"
	}
	return VRRPDecision{
		Owner:               owner,
		MasterEffectivePrio: effM,
		BackupEffectivePrio: effB,
	}, nil
}

type RaftPanicInfo struct {
	ToCommit  uint64
	LastIndex uint64
	RawLine   string
}

// DetectRaftCommitToPanic scans systemd/journal lines for go.etcd.io/raft
// commitTo out-of-range WAL corruption signatures.
func DetectRaftCommitToPanic(journalLines []string) (RaftPanicInfo, bool) {
	for _, line := range journalLines {
		m := commitToRe.FindStringSubmatch(line)
		if len(m) != 3 {
			m = stateCommitRe.FindStringSubmatch(line)
		}
		if len(m) != 3 {
			continue
		}
		tc, err1 := strconv.ParseUint(m[1], 10, 64)
		li, err2 := strconv.ParseUint(m[2], 10, 64)
		if err1 != nil || err2 != nil || tc <= li {
			continue
		}
		return RaftPanicInfo{
			ToCommit:  tc,
			LastIndex: li,
			RawLine:   line,
		}, true
	}
	return RaftPanicInfo{}, false
}

type PeerHealth struct {
	MemberID  string
	Name      string
	ServerURL string
	Healthy   bool
}

type HealPlan struct {
	TargetJoinURL    string
	Commands         []string
	PreservedPKIPath string
	WipedEtcdDBPath  string
}

// PlanEtcdMemberHeal verifies Raft voting quorum before permitting a local db/etcd
// wipe and selects an explicit non-VIP healthy peer URL for safe learner->voter rejoin.
func PlanEtcdMemberHeal(panicInfo RaftPanicInfo, deadMemberID string, peers []PeerHealth, totalVotingMembers int, localVIP string) (HealPlan, error) {
	if panicInfo.ToCommit <= panicInfo.LastIndex {
		return HealPlan{}, fmt.Errorf("invalid panic state: tocommit(%d) <= lastIndex(%d)", panicInfo.ToCommit, panicInfo.LastIndex)
	}
	if totalVotingMembers < 3 {
		return HealPlan{}, fmt.Errorf("%w: totalVotingMembers=%d has no HA redundancy", ErrQuorumUnsafe, totalVotingMembers)
	}

	healthyCount := 0
	var chosenPeer *PeerHealth
	cleanVIP := strings.TrimSpace(localVIP)

	for i := range peers {
		p := &peers[i]
		if !p.Healthy || p.MemberID == deadMemberID {
			continue
		}
		healthyCount++
		u, err := url.Parse(p.ServerURL)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" {
			continue
		}
		if cleanVIP != "" && u.Hostname() == cleanVIP {
			continue
		}
		if chosenPeer == nil {
			chosenPeer = p
		}
	}

	quorumNeeded := (totalVotingMembers / 2) + 1
	if healthyCount < quorumNeeded {
		return HealPlan{}, fmt.Errorf("%w: %d healthy peers < %d quorum needed", ErrQuorumUnsafe, healthyCount, quorumNeeded)
	}
	if chosenPeer == nil {
		return HealPlan{}, ErrSelfVIPJoinLoop
	}

	return HealPlan{
		TargetJoinURL:    chosenPeer.ServerURL,
		PreservedPKIPath: "/var/lib/rancher/k3s/server/tls",
		WipedEtcdDBPath:  "/var/lib/rancher/k3s/server/db/etcd",
		Commands: []string{
			"systemctl stop k3s # on the dead node; also stop keepalived if it still holds the VIP",
			fmt.Sprintf("etcdctl member remove %s # from a surviving peer, with etcd client certs", deadMemberID),
			"mv /var/lib/rancher/k3s/server/db/etcd /var/lib/rancher/k3s/server/db/etcd.corrupt.$(date +%s)",
			fmt.Sprintf("rewrite /etc/rancher/k3s/config.yaml -> server: %s", chosenPeer.ServerURL),
			"systemctl start k3s",
		},
	}, nil
}

// RewriteClusterInitAtomic strips sticky "cluster-init: true" from config.yaml
// and pins "server: <peerServerURL>" atomically, rejecting symlinks and preserving comments.
func RewriteClusterInitAtomic(configPath, peerServerURL string) (bool, error) {
	u, err := url.Parse(peerServerURL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" {
		return false, fmt.Errorf("invalid https peer server URL %q", peerServerURL)
	}
	if fi, err := os.Lstat(configPath); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return false, fmt.Errorf("%w: %s", ErrSymlinkTarget, configPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}

	raw, err := os.ReadFile(configPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}

	orig := string(raw)
	lines := strings.Split(strings.TrimSuffix(orig, "\n"), "\n")
	if orig == "" {
		lines = nil
	}

	outLines := make([]string, 0, len(lines)+1)
	sawServer := false
	desiredServerLine := "server: " + peerServerURL
	changed := false

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			outLines = append(outLines, line)
			continue
		}
		if strings.HasPrefix(trimmed, "cluster-init:") {
			val := strings.TrimSpace(strings.TrimPrefix(trimmed, "cluster-init:"))
			val = strings.Trim(strings.TrimSpace(strings.SplitN(val, "#", 2)[0]), `"'`)
			if strings.EqualFold(val, "true") {
				changed = true
				continue
			}
		}
		if strings.HasPrefix(trimmed, "server:") {
			if sawServer {
				// Drop duplicate server: keys; YAML parsers disagree on
				// first-vs-last wins, which is exactly the ambiguity a
				// recovery rewrite must not leave behind.
				changed = true
				continue
			}
			sawServer = true
			if trimmed != desiredServerLine {
				outLines = append(outLines, desiredServerLine)
				changed = true
				continue
			}
		}
		outLines = append(outLines, line)
	}

	if !sawServer {
		outLines = append(outLines, desiredServerLine)
		changed = true
	}
	if !changed {
		return false, nil
	}

	dir := filepath.Dir(configPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false, err
	}
	tmp, err := os.CreateTemp(dir, ".k3s-config-*.tmp")
	if err != nil {
		return false, err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	payload := strings.Join(outLines, "\n") + "\n"
	if _, err := tmp.WriteString(payload); err != nil {
		_ = tmp.Close()
		return false, err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return false, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return false, err
	}
	if err := tmp.Close(); err != nil {
		return false, err
	}
	if err := os.Rename(tmpName, configPath); err != nil {
		return false, err
	}
	cleanup = false
	// fsync the directory so the rename itself survives a crash, not just
	// the file contents.
	dirFile, err := os.Open(dir)
	if err != nil {
		return true, err
	}
	defer dirFile.Close()
	if err := dirFile.Sync(); err != nil {
		return true, err
	}
	return true, nil
}
```

---

## 5. Incident Triage & Recovery Runbook

When a floating control-plane VIP stops answering despite healthy standby nodes, walk these six checks in exact order:

```bash
# 1. Confirm who currently holds the VIP and whether local :6443/readyz is 200
ip -4 addr show dev eth0 | grep 192.0.2.10
curl -ksS --max-time 2 -w '\nHTTP %{http_code}\n' 'https://127.0.0.1:6443/readyz?verbose'

# 2. Check failed unit logs for Raft commitTo out-of-range panics
journalctl -u k3s -n 120 --no-pager | grep -E 'tocommit|state\.commit|lastIndex'

# 3. Inspect live etcd quorum from a SURVIVING control plane (e.g., cp-02)
ETCDCTL_API=3 etcdctl \
  --endpoints=https://192.0.2.12:2379,https://192.0.2.13:2379,https://192.0.2.14:2379,https://192.0.2.15:2379 \
  --cacert=/var/lib/rancher/k3s/server/tls/etcd/server-ca.crt \
  --cert=/var/lib/rancher/k3s/server/tls/etcd/server-client.crt \
  --key=/var/lib/rancher/k3s/server/tls/etcd/server-client.key \
  member list -w table

# 4. Fence the dead node (stop k3s there; keepalived too if it holds the VIP),
#    then, only after confirming >= (N/2)+1 healthy peers, evict ONLY the dead ID on cp-02:
#    etcdctl ... member remove <dead-member-id>

# 5. On dead node cp-01: stop k3s (and keepalived, if it still holds the VIP),
#    archive db/etcd (NEVER touch tls/), strip cluster-init, pin a peer.
#    Prefer the atomic RewriteClusterInitAtomic() above; this sed is the
#    emergency manual equivalent and is not symlink-safe.
systemctl stop k3s
mv /var/lib/rancher/k3s/server/db/etcd /var/lib/rancher/k3s/server/db/etcd.corrupt.$(date +%s)
sed -i -E '/^cluster-init:/d; s|^server:.*|server: https://192.0.2.12:6443|' /etc/rancher/k3s/config.yaml
grep -q '^server:' /etc/rancher/k3s/config.yaml || echo 'server: https://192.0.2.12:6443' >> /etc/rancher/k3s/config.yaml
grep -q '^token:' /etc/rancher/k3s/config.yaml || echo 'WARNING: no token in config.yaml — join will fail without it'
systemctl start k3s

# 6. Verify 5/5 control-plane convergence & healthy VIP routing
kubectl --kubeconfig=/etc/rancher/k3s/k3s.yaml get nodes -o wide
```

---

## 6. Production Failure-Mode & Remediation Matrix

| Symptom | Root Cause | Hardened Fix |
| :--- | :--- | :--- |
| **`192.0.2.10:6443` refuses connections while 4/5 nodes are healthy** | Keepalived only tracks `eth0` link or PID, letting a crashed control-plane node hold a Zombie VIP indefinitely. | Add `vrrp_script chk_k3s_api` probing `https://127.0.0.1:6443/readyz` (`interval 3`, `fall 2`, `weight -30`). |
| **Keepalived ignores `/readyz` failure and stays MASTER** | Negative `scriptWeight` magnitude doesn't exceed `masterPrio - backupPrio` (`120 - 15 = 105 > 100`). | Assert `abs(weight) > masterPrio - backupPrio` across every HA site before deploying `keepalived.conf`. |
| **Short API latency spike drops ALL control-plane nodes out of VIP ownership** | `vrrp_script` uses `weight 0`, putting every node into `FAULT` simultaneously during transient overload. | Replace `weight 0` with bounded negative priority (`weight -30`); highest degraded node cleanly retains the VIP. |
| **Keepalived `/readyz` probe demotes healthy nodes with `401`** | Cluster enforces `--anonymous-auth=false`, so unauthenticated `curl -f https://127.0.0.1:6443/readyz` fails. | Authenticate the health probe with a dedicated least-privilege health-check credential. |
| **`k3s` crash-loops endlessly on `tocommit(N) > lastIndex(M)`** | Torn NVMe/cache flush truncated trailing WAL segments below committed `HardState.Commit` on one node. | Verify surviving majority quorum (`>= (N/2)+1`), run `etcdctl member remove`, archive `db/etcd`, preserve `tls/`, and rejoin. |
| **Wiping `db/etcd` on `cp-01` resets entire cluster to zero workloads** | Day-0 **`cluster-init: true`** stayed in `/etc/rancher/k3s/config.yaml`, causing empty restart -> 1-node fork -> VIP reclaim! | Strip `cluster-init: true` everywhere post-bootstrap and enforce atomic `RewriteClusterInitAtomic()` before `systemctl start k3s`. |
| **Rejoining node retries dialing `:6443` against itself** | During recovery, `server: https://192.0.2.10:6443` pointed at a VIP the dead node itself still held, instead of a surviving peer's physical IP. | For the recovery join, explicitly target a verified non-VIP healthy peer IP (`https://192.0.2.12:6443`); a VIP registration address is fine for normal joins once failover works. |
| **Automating `--cluster-reset` loses Pod/Secret/CRD history** | Automated healer ran `--cluster-reset` while quorum was still healthy, discarding the live membership instead of repairing one member. | Gate all recovery automation strictly on `healthyCount >= (N/2) + 1`, and never run `--cluster-reset` automatically without operator quarantine. |

Bare-metal high availability fails in the seams *between* daemons: where Linux VRRP thinks Layer 1 equals Layer 7, where Raft refuses corrupted disk history, and where a day-0 YAML flag outlives its welcome. Make `/readyz` govern the VIP, gate every wipe behind Raft quorum math, and strip `cluster-init: true` atomically the moment your cluster holds three healthy voters.
