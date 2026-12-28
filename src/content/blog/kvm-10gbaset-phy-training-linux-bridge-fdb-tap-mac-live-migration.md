---
title: "Four Seconds of NO-CARRIER: 10GBase-T PHY Training, Linux bridge.ko MAC Collisions, and Split-Brain-Free KVM Live Migration"
description: "Why naive 3-second link checks falsely declare 10GBase-T cables dead during PAM-16 DSP training, how Linux bridge port MACs and 30-second STP delays swallow QEMU live-migration RARP bursts, and how a zero-root Go sysfs preflight harness eliminates split-brain cutovers."
pubDate: "2026-12-13"
updatedDate: "2026-12-13"
heroImage: "65.jpg"
tags: ["linux", "kvm", "qemu", "networking", "virtualization", "bridge", "10gbaset", "systems-engineering"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

You plug a Cat6a patch cord directly between two bare-metal hypervisors (`hv-node-a` on `enp5s0f1` and `hv-node-b` on `ens7f1`) to carry a dedicated Layer-2 firewall heartbeat (`vmbr2`) ahead of a live KVM migration. You run the classic one-liner to verify physical continuity:

```bash
ip link set ens7f1 up && sleep 3 && ip -br link show ens7f1
```

And the terminal prints:

```text
ens7f1           DOWN           a0:36:9f:33:44:02 <NO-CARRIER,BROADCAST,MULTICAST,UP>
```

Two engineers immediately start tracing patch panels, swapping cables, or assuming the peer interface wasn't actually wired to `vmbr2`. Yet **one second later**, `ip -br link show ens7f1` flips to `UP 10000Mb/s Full` without anyone touching a single RJ45 latch.

Copper **10GBase-T (IEEE 802.3an)** is fundamentally hostile to `sleep 3` shell scripts—and that physical-layer quirk sits directly downstream of two subtle Linux `bridge.ko` and QEMU live-migration failure modes that can turn a routine VM evacuation (`fw-active` migrating from `hv-node-a` to `hv-node-b` while `fw-standby` watches VRRP/CARP heartbeats on `192.0.2.2/30`) into a **dual-master firewall split-brain**.

Here is the physics, kernel bridge code, QEMU announce timing, and Go preflight verification needed to make bare-metal L2 live migrations deterministic.

---

## 1. The 3-Second Lie: IEEE 802.3an 10GBase-T DSP Training vs. Naive `sleep 3` Checks

Fiber (`10GBASE-SR`) and passive twinax DAC (`10GBASE-CR`) transceivers lock optical/serial SerDes lanes inside roughly **100–150 milliseconds**. You can toggle an SFP+ interface up and see `LOWER_UP` before your finger leaves the Enter key.

**10GBase-T over twisted-pair copper runs an asymmetric digital signal processing marathon before raising `CARRIER=1`.** Sending `10 Gbps` bidirectionally across four unshielded or shielded copper pairs within a single sheath requires squeezing **800 megasymbols per second** (`800 MBd`) through a noisy analog medium using **DSQ128** constellation mapping combined with **16-level Pulse Amplitude Modulation (PAM-16)**, **LDPC(2048, 1723)** forward error correction, and **Tomlinson-Harashima Precoding (THP)**.

![IEEE 802.3an 10GBase-T PHY training timeline vs naive sleep 3 checks and STP blackouts](/images/kvm-10gbaset-phy-training-timeline.jpg)
*Figure 1: Non-linear timeline contrasting SFP+ lock (`<150 ms`), IEEE 802.3an 10GBase-T DSP training (`~2.5–4.5 s`—causing false `NO-CARRIER` at `t = 3.0s`), and 30-second STP port blackouts swallowing QEMU's `0.8 s` RARP burst.*

### Why 10GBase-T Needs ~2.5 to 4.5 Seconds to Reach `LOWER_UP`

When `ip link set ens7f1 up` triggers PHY reset/un-isolation across copper pairs, neither NIC can simply blast user Ethernet frames. Both PHYs must sequentially converge four interdependent DSP loops:

1. **Clause 28 Fast Link Pulse (FLP) & Autonegotiation (`~0.5 s`)**: Both partners advertise `10000baseT/Full`, resolve master/slave clock roles (one side drives loop timing while the other recovers phase), and exchange Energy-Efficient Ethernet (IEEE 802.3az EEE) capabilities. IEEE time-to-link measurements put 10GBASE-T autonegotiation completion at roughly `0.44–0.73 s`.
2. **`PMA_Train1` / `PMA_Train2` Canceller Convergence (the bulk, `~2–3 s`)**: Clause 55 PHY Control now runs its training state machine. The master transmits first while the slave stays silent (`PMA_Train1_S`), then both sides transmit rugged 2-level **PAM-2 training frames**—known pseudo-random symbol sequences, not DSQ128 data—so adaptive FIR **echo cancellers** learn to subtract each NIC's own simultaneous outbound signal from its inbound hybrid transformer, while **NEXT/FEXT cancellers** solve the 4x4 crosstalk matrix across all four pairs inside the same Cat6a jacket. An 8-octet **InfoField** riding each training frame exchanges `loc_rcvr_status` and a quantized `snr_margin` reading so each receiver can tell its partner when its cancellers and equalizer have converged.
3. **`PMA_Coeff_Exch` THP Coefficient Exchange**: Receiver-computed Tomlinson-Harashima precoder taps (64 coefficients across the four pairs) propagate back to the partner transmitter inside InfoFields, so ISI pre-distortion is in place before real data flows.
4. **`PMA_Fine_Adj` → `PCS_Data`**: Final fine adjustment, LDPC frame boundaries lock, PHY Control asserts `link_status = OK`, and only then does the MAC signal link-up to the kernel driver (`netif_carrier_on()`).

Depending on PHY silicon generation (e.g., Intel X550/X710-T vs. Aquantia/Marvell AQC107 vs. Broadcom BCM57416), Cat6a length, and asymmetric master/slave convergence, measured 10GBASE-T training alone runs **2.0–3.0 seconds** on top of autonegotiation—total wall-clock link-up routinely lands between **~2.5 and 4.5 seconds**, with worst observed cases past 5 seconds once break-link waits are included. Newer PHYs advertise faster startup (Marvell's Alaska X claims under 2 seconds), which only makes the trap nastier: **`sleep 3` is a coin flip**. Sometimes carrier is up, sometimes the PHY is still mid-training and the check lies `NO-CARRIER`—and from that output alone you cannot tell a slow-but-healthy copper link from a dead cable.

| Link Medium | Line Encoding | Adaptive Canceller Load | Cold Link-Up Time (`netif_carrier_on`) | Sensitive to `sleep 3` False Negative? |
| :--- | :--- | :--- | :--- | :--- |
| **SFP+ 10GBASE-CR (Passive DAC)** | 64b/66b NRZ (single diff pair/dir) | CTLE/DFE only; no echo/NEXT | **`~80–150 ms`** | No (ready before `0.2s`) |
| **SFP+ 10GBASE-SR (850nm Fiber)** | 64b/66b NRZ optical | Clock data recovery (CDR) | **`~100–250 ms`** | No |
| **1000Base-T (1G Copper)** | PAM-5 (`125 MBd`) | Moderate echo/NEXT; no THP/LDPC | **`~1.5–2.2 s`** | Rarely (mostly up by `2.5s`) |
| **10GBase-T (10G Copper IEEE 802.3an)** | PAM-16 DSQ128 + LDPC + THP (`800 MBd`) | Heavy 4-pair Echo + NEXT + FEXT DSP | **`~2.5–4.5 s` (5s+ worst case)** | **Yes—coin-flip `NO-CARRIER` at `t=3s`** |

### Checking Training Progress Without Guessing

Instead of sleeping an arbitrary integer, inspect PHY partner advertisement and Error-Free / Margin telemetry via `ethtool`:

```bash
$ ethtool ens7f1
Settings for ens7f1:
        Supported ports: [ TP ]
        Supported link modes:   100baseT/Full
                                1000baseT/Full
                                10000baseT/Full
        Advertised link modes:  10000baseT/Full
        Link partner advertised link modes:  10000baseT/Full
        Speed: 10000Mb/s
        Duplex: Full
        Auto-negotiation: on
        Link detected: yes
```

Notice `Link partner advertised link modes` populates within the **first second**, as soon as Clause 28 autonegotiation completes—proof the cable is physically terminated to a live peer—while `Link detected` remains `no` until Clause 55 DSP training completes seconds later at **t ~ 2.5–4s**!

Also disable **IEEE 802.3az Energy-Efficient Ethernet (EEE)** on dedicated HA/heartbeat copper links: Low Power Idle (LPI) quiet/refresh cycling on a link carrying only 1 pps VRRP/CARP heartbeats is a known trigger for link flaps and retrains on buggy PHY/driver combinations—the specified LPI wake time itself is only ~4.48 µs, so the danger is not wake latency, it is silicon errata in the sleep/refresh state machine:

```bash
ethtool --set-eee enp5s0f1 eee off
ethtool --set-eee ens7f1 eee off
```

---

## 2. Inside Linux `bridge.ko`: FDB Ageing, Bridge-ID Selection, and Host TAP `fe:` MAC Collisions

Once your physical `10GBase-T` wire trains cleanly at `10000Mb/s`, layer-2 forwarding between KVM virtual machines moves inside `net/bridge/` (`bridge.ko`). Every KVM hypervisor attaching guests (`fw-active`, `fw-standby`) and physical NICs (`enp5s0f1` / `ens7f1`) to `vmbr2` inherits three subtle kernel behaviors that trigger subtle outages during boot or VM migration.

![Dual-hypervisor Linux bridge.ko FDB swap and 0xfe TAP MAC guard topology](/images/linux-bridge-fdb-tap-mac-collision.jpg)
*Figure 2: Dual-hypervisor `vmbr2` layer-2 datapath across `hv-node-a` and `hv-node-b`, isolating host TAP MACs under `0xfe` so neither FDB learning nor `br_stp_recalculate_bridge_id()` glitches during live migration.*

```text
  Hypervisor A (hv-node-a)                                Hypervisor B (hv-node-b)
+-----------------------------------+                   +-----------------------------------+
| VM: fw-active (pre-migration)     |                   | VM: fw-standby (peer)             |
|  eth2 MAC: 02:00:5e:10:00:01      |                   |  eth2 MAC: 02:00:5e:10:00:02      |
|  IP: 192.0.2.1/30                 |                   |  IP: 192.0.2.2/30                 |
+-----------------+-----------------+                   +-----------------+-----------------+
                  | virtio-net                                            | virtio-net
        [ Host TAP: tap102i2 ]                                  [ Host TAP: tap104i2 ]
        MAC: fe:7a:91:c0:01:02                                  MAC: fe:9c:22:1f:04:05
                  |                                                       |
         +--------v--------+                                     +--------v--------+
         |     vmbr2       |                                     |     vmbr2       |
         |  bridge-stp off |                                     |  bridge-stp off |
         |  bridge-fd 0    |                                     |  bridge-fd 0    |
         +--------+--------+                                     +--------+--------+
                  |                                                       |
         [ PHY NIC: enp5s0f1 ] === Direct 10GBase-T (Cat6a) === [ PHY NIC: ens7f1 ]
         MAC: a0:36:9f:11:22:01      ~4.0s PHY train            MAC: a0:36:9f:33:44:02
```

### Why Host TAP Interfaces Must Carry Distinct `0xfe` MACs

On Linux KVM hosts, *two completely separate MAC addresses* exist for every virtual NIC:

1. **The Guest-Visible MAC (`eth2` inside QEMU, e.g., `02:00:5e:10:00:01`)**: Encapsulated as Ethernet Source/Destination MAC inside guest frames and stored in the bridge's dynamic **Forwarding Database (FDB)** via `br_fdb_update()`.
2. **The Host TAP Character Device MAC (`/sys/class/net/tap102i2/address`)**: Owned by the kernel `tun` interface in the hypervisor namespace and visible in `/sys/class/net/vmbr2/brif/`.

Why does the host TAP MAC matter if QEMU frames carry the *guest's* MAC? Two kernel mechanisms inside `net/bridge/br_stp_if.c` and `br_fdb.c` make unsafe TAP MACs toxic:

1. **`br_stp_recalculate_bridge_id()` Bridge-ID Flaps**: Unless a bridge has an explicit fixed MAC or `br_stp` computes an invariant hardware ID, Linux walks every enslaved port in `brif/` and selects the **numerically lowest MAC address** as the bridge interface's own identity (`vmbr2`). When a TAP interface is created with an ordinary or low MAC (such as `02:00:...` or `00:16:...` matching a guest VRRP/OUIs), enslaving or destroying `tap102i2` flips `vmbr2`'s MAC address mid-flight—re-triggering STP/TCN storms, breaking host management ARP tables anchored on `vmbr2`, and racing with boot ordering! Setting the leading octet of host TAP devices to **`0xfe`** (`fe:xx:xx:xx:xx:xx`, which is unicast with the IEEE locally-administered bit `0x02` set and arithmetically higher than hardware NIC OUIs like `a0:36:9f`) is exactly why libvirt stamps host TAPs this way (`virNetDevTapCreateInBridgePort` copies the guest MAC and overwrites the first octet with `0xfe`—or `0xfa` if the guest already starts with `0xfe`): the physical NIC always wins bridge-ID selection cleanly.
2. **Duplicate TAP/vNet MAC Poisoning After Physical Bridge Enslavement**: Even when `0xfe` is used, if boot orchestration or hot-plug scripts autostart guests **before** physical NICs join `vmbr2`—or clone TAP device definitions carelessly—two virtual ports (`tap102i2` and `tap103i2`) or a TAP and a guest can collide on the exact same MAC in `/sys/class/net/<port>/address`. Worse, local static FDB entries (`permanent` entries inserted on host bridge port attach for the port's own device MAC) confuse software switch lookups and leak frames locally. Running a **post-enslavement `brif/` sweep** after physical bridge members join catches and re-assigns colliding virtual `tap*`/`vnet*` MACs deterministically before guests begin migrating.

### How `br_fdb_update()` Moves a Guest Across the Cable

Inside `hv-node-a`'s kernel `vmbr2` FDB before migration:

```text
02:00:5e:10:00:01 dev tap102i2 master vmbr2
```

Notice the source of truth: **`fw-active`'s frames previously arrived on `tap102i2`**. As long as `hv-node-a`'s FDB still points `02:00:5e:10:00:01` toward `tap102i2`, any traffic from *other* guests or local bridge sockets on `hv-node-a` gets forwarded into a dead local port instead of crossing `enp5s0f1` to `hv-node-b`. Unless cleared or updated within seconds, `hv-node-a` and `hv-node-b` see disjoint reachability—even though the direct 10GBase-T cable is healthy!

---

## 3. QEMU Live Migration Meets STP: How 30 Seconds of `forward_delay` Swallows a 0.8-Second RARP Burst

This is the single most lethal Layer-2 trap on STP-enabled Linux bridges during firewall/router live migration.

When QEMU completes live migration stop-and-copy cutover (`hv-node-a` -> `hv-node-b`), the target VM (`fw-active`) immediately begins running on `tap103i2` on `hv-node-b`. To rewrite upstream FDB entries (`hv-node-a`'s `vmbr2` FDB and any Top-of-Rack switch), QEMU fires `qemu_announce_self()` from `net/announce.c` (defaults in `migration/options.c`), and virtio-net additionally raises **`VIRTIO_NET_S_ANNOUNCE`** so the guest can emit its own Gratuitous ARPs:

- `initial = 50 ms`
- `step = 100 ms`
- `max = 550 ms`
- `rounds = 5`

Read `net/announce.c` closely and the timeline is even more front-loaded than the parameter names suggest: `qemu_announce_self()` emits the **first RARP synchronously at cutover**, before any timer fires. Only the inter-frame delays use the parameters—`initial`, `initial + step`, `initial + 2·step`, … capped at `max` (a cap the defaults never reach). The exact millisecond timeline for those **5 broadcast RARP (`EtherType 0x8035`)** frames leaving `tap103i2`:

$$\begin{aligned}
t_1 &= 0\,\text{ms} \quad \text{(immediate)} \\
t_2 &= 0 + 50 = 50\,\text{ms} \\
t_3 &= 50 + 150 = 200\,\text{ms} \\
t_4 &= 200 + 250 = 450\,\text{ms} \\
t_5 &= 450 + 350 = 800\,\text{ms}
\end{aligned}$$

All **five** self-announce packets finish emitting in **0.8 seconds**!

![KVM live migration cutover FSM and QEMU RARP 0x8035 burst vs STP blackout](/images/kvm-live-migration-garp-heartbeat-fsm.jpg)
*Figure 3: End-to-end live migration state machine showing QEMU's 5-frame RARP (`0x8035`) burst completing at `t = 800 ms` and converging `hv-node-a`/`hv-node-b` FDBs with zero dropped VRRP/CARP heartbeats when `bridge-fd 0` is configured.*

Now look at what happens if `vmbr2` runs with STP enabled (`stp_state = 1`) and the classic IEEE 802.1D `forward_delay = 15s` (`1500` centiseconds in sysfs). Note the kernel default is `stp_state = 0`—this trap springs on hosts where STP was switched on for loop safety and `forward_delay` left at its 15-second default:

1. When QEMU brings up target `tap103i2` on `hv-node-b` and enslaves it to `vmbr2`, the new bridge port does **not** enter `FORWARDING` immediately!
2. Under IEEE 802.1D classic STP:
   - **`t = 0s .. 15s` (`BR_STATE_LISTENING`)**: Drops all non-BPDU frames; **does not learn MACs; does not forward `0x8035` RARP out `ens7f1`**.
   - **`t = 15s .. 30s` (`BR_STATE_LEARNING`)**: Learns local MACs, **still drops all forwarded data frames**.
   - **`t = 30s` (`BR_STATE_FORWARDING`)**: Only *now* can frames cross `ens7f1`!
3. Because QEMU's entire 5-packet RARP burst ended at **`t = 0.8 s`**, **all 5 self-announce frames are silently dropped inside `LISTENING`**.
4. Worse: because VRRP / OpenBSD CARP firewall heartbeats run a typical **`3.0 second`** dead interval (`3 × 1s` advertisement missed), **`fw-standby` declares `fw-active` dead at `t = 3.0s`** and promotes itself to **MASTER**—creating a **simultaneous active-active VIP (`198.51.100.1`) split-brain** for nearly half a minute even though `fw-active` itself paused for only a few tens of milliseconds during stop-and-copy!

### Configuring Loop-Free Point-to-Point Migration Bridges (`bridge-stp off`, `bridge-fd 0`)

On a dedicated **point-to-point** direct link between two hypervisors (`hv-node-a` `enp5s0f1` <-> `hv-node-b` `ens7f1`), no Layer-2 ring exists to form a broadcast storm. Disabling STP and zeroing forward delay puts freshly plugged TAP interfaces into `FORWARDING` **immediately** on link-up:

In Debian / Proxmox `/etc/network/interfaces`:

```ini
auto vmbr2
iface vmbr2 inet manual
    bridge-ports enp5s0f1
    bridge-stp off
    bridge-fd 0
    bridge-ageing 300
    mtu 1500
    # Ensure 10GBase-T stays deterministic without 802.3az micro-sleep jitter
    post-up ethtool --set-eee enp5s0f1 eee off || true
```

Or on live nodes via `iproute2`:

```bash
ip link set vmbr2 type bridge stp_state 0 forward_delay 0
```

*(What if `vmbr2` instead plugs into physical top-of-rack Ethernet switches where disabling STP risks a loop? Never turn off STP on switched fabrics—configure **`portfast` / `edge-port` (`admin-edge`) + BPDU Guard** on switch access ports facing hypervisors and keep host bridge `forward_delay 0` with edge-safe RSTP (`mstpd`), so host TAP attach transitions to `FORWARDING` immediately without blinding loop protection on uplinks.)*

---

## 4. Verified Go Preflight Harness: Sysfs TAP MAC Guard, Carrier State Machine, and Announce Simulator

Rather than trusting brittle shell one-liners before evacuating a firewall, wrap your hypervisor preflight into deterministic Go code that checks three invariants:

1. **Sysfs `brif/` Audit & Safe `0xfe` Derivation (`AuditBridgeMemberMACs`)**: Detects duplicate MACs across `vmbr2` members and rejects virtual `tap*`/`vnet*` ports lacking a leading `0xfe` locally-administered octet before live migration or VM boot.
2. **State-Driven Carrier Poller (`WaitForCarrier`)**: Replaces hardcoded `sleep 3` commands with clean polling against `operstate`, `carrier`, and `speed` registers until full `10000Mb/s` convergence.
3. **STP vs. QEMU Announce Verifier (`SimulateAnnounceVsSTP`)**: Models QEMU's `[0, 50, 200, 450, 800 ms]` burst against any host bridge `forward_delay` (`2 * forward_delay` blackout) so automation aborts any migration onto a slow-forwarding bridge.

Here is the complete Go implementation (verified locally with `go vet` and `go test -race` against a stub sysfs/probe harness covering duplicate-MAC, non-`0xfe` TAP, carrier-polling, and announce-vs-STP cases):

```go
package bridgepreflight

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

var (
	ErrDuplicateBridgeMAC    = errors.New("duplicate MAC address detected among bridge member ports")
	ErrTapBridgeIDHijackRisk = errors.New("tap/vnet member lacks 0xfe locally-administered prefix and risks Linux bridge-ID hijack")
)

type MemberFinding struct {
	Interface   string
	MAC         string
	IsVirtual   bool
	SuggestedFE string
	Err         error
}

type AuditReport struct {
	Bridge   string
	Members  []MemberFinding
	Clean    bool
	Warnings []MemberFinding
}

func isVirtualBridgePort(iface string) bool {
	return strings.HasPrefix(iface, "tap") || strings.HasPrefix(iface, "vnet")
}

// DeriveSafeTapMAC computes a collision-free locally-administered 0xfe MAC
// (matching libvirt/Linux host tap isolation convention so br_stp_recalculate_bridge_id
// prefers physical uplinks over synthetic virtual taps).
func DeriveSafeTapMAC(existing map[string]struct{}, iface string) string {
	for nonce := uint32(0); ; nonce++ {
		var buf [64]byte
		copy(buf[:], iface)
		binary.LittleEndian.PutUint32(buf[len(buf)-4:], nonce)
		sum := sha256.Sum256(buf[:])
		mac := net.HardwareAddr{
			0xfe,
			sum[0],
			sum[1],
			sum[2],
			sum[3],
			sum[4],
		}
		candidate := strings.ToLower(mac.String())
		if _, exists := existing[candidate]; !exists {
			return candidate
		}
	}
}

// AuditBridgeMemberMACs inspects /sys/class/net/<bridgeName>/brif/* to surface
// duplicate MAC entries and non-0xfe virtual tap/vnet interfaces before migration or boot.
func AuditBridgeMemberMACs(sysfsRoot, bridgeName string) (AuditReport, error) {
	brifDir := filepath.Join(sysfsRoot, bridgeName, "brif")
	entries, err := os.ReadDir(brifDir)
	if err != nil {
		return AuditReport{}, fmt.Errorf("read %s: %w", brifDir, err)
	}

	sortNames := make([]string, 0, len(entries))
	for _, entry := range entries {
		sortNames = append(sortNames, entry.Name())
	}
	slices.Sort(sortNames)

	report := AuditReport{
		Bridge:  bridgeName,
		Clean:   true,
		Members: make([]MemberFinding, 0, len(sortNames)),
	}
	seenMACs := make(map[string]string, len(sortNames))
	takenMACs := make(map[string]struct{}, len(sortNames))
	parsed := make([]struct {
		iface string
		hw    net.HardwareAddr
		norm  string
	}, 0, len(sortNames))

	for _, ifName := range sortNames {
		raw, err := os.ReadFile(filepath.Join(sysfsRoot, ifName, "address"))
		if err != nil {
			return AuditReport{}, fmt.Errorf("read %s address: %w", ifName, err)
		}
		macStr := strings.TrimSpace(string(raw))
		hw, err := net.ParseMAC(macStr)
		if err != nil || len(hw) != 6 {
			return AuditReport{}, fmt.Errorf("invalid MAC %q on %s: %v", macStr, ifName, err)
		}
		norm := strings.ToLower(hw.String())
		takenMACs[norm] = struct{}{}
		parsed = append(parsed, struct {
			iface string
			hw    net.HardwareAddr
			norm  string
		}{iface: ifName, hw: hw, norm: norm})
	}

	for _, item := range parsed {
		isVirt := isVirtualBridgePort(item.iface)
		finding := MemberFinding{
			Interface: item.iface,
			MAC:       item.norm,
			IsVirtual: isVirt,
		}
		var errs []error
		if prevIface, dup := seenMACs[item.norm]; dup {
			errs = append(errs, fmt.Errorf("%w: %s collides with %s (%s)", ErrDuplicateBridgeMAC, item.iface, prevIface, item.norm))
		} else {
			seenMACs[item.norm] = item.iface
		}
		// Enforce 0xfe prefix (which also sets the locally-administered 0x02 bit).
		if isVirt && (item.hw[0] != 0xfe || (item.hw[0]&0x02) == 0) {
			errs = append(errs, fmt.Errorf("%w: %s has MAC %s", ErrTapBridgeIDHijackRisk, item.iface, item.norm))
		}

		if len(errs) > 0 {
			finding.Err = errors.Join(errs...)
			if isVirt {
				safe := DeriveSafeTapMAC(takenMACs, item.iface)
				takenMACs[safe] = struct{}{}
				finding.SuggestedFE = safe
			}
			report.Clean = false
			report.Warnings = append(report.Warnings, finding)
		}
		report.Members = append(report.Members, finding)
	}
	return report, nil
}

type LinkSnapshot struct {
	OperState string
	Carrier   int
	SpeedMbps int
}

type CarrierProbe interface {
	Probe(ctx context.Context) (LinkSnapshot, error)
}

type CarrierResult struct {
	Snapshot        LinkSnapshot
	Polls           int
	Elapsed         time.Duration
	SlowPhyTraining bool
}

// WaitForCarrier polls physical NIC state until operstate=up, carrier=1, and
// negotiated speed reaches expectedSpeedMbps, avoiding fixed "sleep 3" races on 10GBase-T.
func WaitForCarrier(ctx context.Context, probe CarrierProbe, expectedSpeedMbps int, pollInterval time.Duration) (CarrierResult, error) {
	if pollInterval <= 0 {
		pollInterval = 250 * time.Millisecond
	}
	start := time.Now()
	polls := 0

	for {
		polls++
		snap, err := probe.Probe(ctx)
		if err == nil && snap.OperState == "up" && snap.Carrier == 1 && snap.SpeedMbps >= expectedSpeedMbps {
			elapsed := time.Since(start)
			return CarrierResult{
				Snapshot:        snap,
				Polls:           polls,
				Elapsed:         elapsed,
				SlowPhyTraining: elapsed >= 3*time.Second,
			}, nil
		}

		timer := time.NewTimer(pollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return CarrierResult{Snapshot: snap, Polls: polls, Elapsed: time.Since(start)}, ctx.Err()
		case <-timer.C:
		}
	}
}

type AnnounceFrame struct {
	Round       int
	DeliveredAt time.Duration
	Dropped     bool
}

type AnnounceOutcome struct {
	STPBlackout time.Duration
	Delivered   int
	Dropped     int
	Frames      []AnnounceFrame
}

// SimulateAnnounceVsSTP models QEMU net/announce.c default timing
// (initial=50ms, step=100ms, max=550ms, rounds=5) against Linux bridge
// IEEE 802.1D STP blackout windows (2 * forward_delay). QEMU emits the
// first RARP immediately at cutover; inter-frame delays are initial,
// initial+step, initial+2*step, ... capped at max, so the default burst
// lands at t = 0, 50, 200, 450, 800 ms.
func SimulateAnnounceVsSTP(stpForwardDelay time.Duration) AnnounceOutcome {
	const (
		initial = 50 * time.Millisecond
		step    = 100 * time.Millisecond
		maxWait = 550 * time.Millisecond
		rounds  = 5
	)
	blackout := 2 * stpForwardDelay
	if stpForwardDelay <= 0 {
		blackout = 0
	}

	out := AnnounceOutcome{
		STPBlackout: blackout,
		Frames:      make([]AnnounceFrame, 0, rounds),
	}
	var elapsed time.Duration
	for r := 1; r <= rounds; r++ {
		if r > 1 {
			elapsed += min(initial+time.Duration(r-2)*step, maxWait)
		}
		dropped := elapsed < blackout
		if dropped {
			out.Dropped++
		} else {
			out.Delivered++
		}
		out.Frames = append(out.Frames, AnnounceFrame{
			Round:       r,
			DeliveredAt: elapsed,
			Dropped:     dropped,
		})
	}
	return out
}
```

---

## 5. Deterministic Bare-Metal Wire & Live-Migration Verification Runbook

Never eyeball `ip link` after a single fixed sleep. Run this four-step check before and immediately after live migration:

### Step 1: Identify & Poll Physical 10GBase-T Training Up to `10s`

```bash
# Blink physical RJ45 LEDs for 10s when confirming physical port mapping in the rack:
ethtool -p ens7f1 10

# Replace brittle "sleep 3" with bounded sysfs carrier polling:
ip link set ens7f1 up
for i in $(seq 1 40); do
  if [ "$(cat /sys/class/net/ens7f1/carrier 2>/dev/null)" = "1" ]; then
    printf "CARRIER UP at %.2fs (speed=%s Mb/s)\n" \
      "$(echo "$i * 0.25" | bc)" "$(cat /sys/class/net/ens7f1/speed)"
    break
  fi
  sleep 0.25
done
```

### Step 2: Confirm Bridge Port States & `0xfe` TAP Isolation

```bash
$ bridge -d link show dev vmbr2
4: enp5s0f1: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master vmbr2 state forwarding priority 32 cost 2
    hairpin off guard off root_block off fastleave off learning on flood on mcast_flood on
27: tap103i2: <BROADCAST,MULTICAST,PROMISC,UP,LOWER_UP> mtu 1500 master vmbr2 state forwarding priority 32 cost 100
```

Verify **`stp_state` = `0`**, **`forward_delay` = `0`**, and every port shows `state forwarding`:

```bash
cat /sys/class/net/vmbr2/bridge/stp_state /sys/class/net/vmbr2/bridge/forward_delay
# Expect: 0 and 0 (or 0 on an RSTP/portfast edge setup)
```

### Step 3: Trace Live RARP (`0x8035`), GARP (`0x0806`), and VRRP (`ip proto 112`) Across Cutover

Leave a capture open on the *destination* bridge `vmbr2` during migration to prove QEMU's announce burst escapes the hypervisor immediately:

```bash
tcpdump -e -n -i vmbr2 'ether proto 0x8035 or arp or ip proto 112'
```

Expect 5 burst frames (`02:00:5e:10:00:01 -> ff:ff:ff:ff:ff:ff`) inside the first `0.8 s`—the first one essentially at cutover—followed by continuous `1s` VRRP/CARP advertisements with zero 3-second gaps.

### Step 4: Verify Symmetric Peer Reachability & Clean Kernel FDB Convergence

Check `hv-node-a`'s old FDB and both firewall guests' neighbor tables right after cutover:

```bash
# On source hypervisor hv-node-a: FDB MUST now point guest MAC to physical cable enp5s0f1
bridge fdb show br vmbr2 | grep 02:00:5e:10:00:01

# Inside migrated guest fw-active -> fw-standby across direct 10GBase-T bridge
ping -c 3 -i 0.2 192.0.2.2
ip neigh show 192.0.2.2   # Expect REACHABLE, RTT ~0.3-0.5 ms, 0% packet loss
```

---

## 6. Production Failure-Mode & Remediation Matrix

Keep this diagnostic table handy whenever bare-metal KVM clusters cross physical 10GBase-T links or evacuate HA appliances:

| Symptom | Kernel / PHY Root Cause | Verified Remediation |
| :--- | :--- | :--- |
| **`ip link set up && sleep 3` reports `<NO-CARRIER>` on wired Cat6a port** | IEEE 802.3an 10GBase-T autonegotiation plus Echo/NEXT/FEXT + THP + LDPC training takes **`~2.5–4.5 s`**, straddling the `t = 3.0s` sample window. | Poll `/sys/class/net/<iface>/carrier` (`10s` max timeout) instead of fixed `sleep 3`, and verify `Link partner advertised link modes` via `ethtool`. |
| **HA firewall goes dual-MASTER split-brain on live migration despite a tens-of-ms pause** | Host bridge has IEEE 802.1D STP enabled (`stp_state = 1`, `forward_delay = 15s`), dropping all 5 QEMU `0.8s` RARP frames during the `30s` `LISTENING + LEARNING` window. | Set `bridge-stp off` and `bridge-fd 0` on loop-free direct P2P links (or enable switch `portfast`/`edge-port` + RSTP on switched fabrics). |
| **Bridge MAC flips on guest start/stop; sporadic local packet drops across guests** | Host `tap*`/`vnet*` enslaved with non-`0xfe` MAC or duplicate MAC after physical NIC join (`br_stp_recalculate_bridge_id()` picks lowest `brif/` MAC). | Enforce `0xfe` locally-administered host TAP MACs and re-run a post-enslavement `/sys/class/net/<br>/brif/*` MAC uniqueness sweep. |
| **Random carrier resets or retrain flaps on quiet HA heartbeat links** | IEEE 802.3az Energy-Efficient Ethernet (EEE) Low Power Idle quiet/refresh cycling between sparse `1 pps` VRRP packets trips PHY/driver LPI errata (specified wake time is only ~4.48 µs—the flaps are bugs, not wake latency). | Disable EEE permanently on point-to-point/heartbeat NICs (`ethtool --set-eee <iface> eee off`). |
| **External traffic blackholes for ~300s after migrating onto another host sharing a switch** | Top-of-Rack physical switch missed or rate-limited GARP/RARP and waits for FDB ageing timeout (`300s`) unless bidirectional traffic kicks a port move. | Verify guest sends GARP on link/migration, keep `vlan_filtering`/BPDU filters clean on switch ports, and inspect switch MAC tables if external VIPs stall. |
| **Heartbeat works inside one hypervisor (`hv-node-b`) but dies crossing the cable** | `bridge-vlan-aware` / `vlan_filtering 1` mismatches native PVID (`1` vs tagged VLAN) across `enp5s0f1` / `ens7f1` / `tap103i2`. | Inspect `bridge vlan show dev enp5s0f1` and ensure identical `PVID Untagged` membership on both uplinks and guest TAP ports. |
| **Multicast/unicast VRRP/CARP replies arrive on `eth2` but silently drop at guest IP stack** | Asymmetric path or guest `net.ipv4.conf.eth2.rp_filter=1` rejects frames after failover/migration during transient route convergence. | Set strict/point-to-point L2 heartbeats cleanly in `/30` subnets and configure `rp_filter=2` (loose) or dedicated VRRP interfaces where asymmetric VIP replies occur. |
| **TCP works inside local hypervisor bridge, stalls only across physical NIC (`enp5s0f1 <-> ens7f1`)** | Hardware `tx-checksum-ip-generic`, TSO/GSO, or LRO mismatch across `virtio-net` + `vhost-net` + physical copper NIC checksum offload. | Test with `ethtool -K <iface> gro off gso off tso off tx off` to isolate offload bugs cleanly without blaming QEMU or cables. |

A `10GBase-T` RJ45 link isn't broken just because a three-second stopwatch lost patience—and a tens-of-milliseconds KVM freeze isn't guaranteed split-brain-free until you account for every millisecond of PHY training, Linux bridge-ID election, and `forward_delay` blackout inside `bridge.ko`.
