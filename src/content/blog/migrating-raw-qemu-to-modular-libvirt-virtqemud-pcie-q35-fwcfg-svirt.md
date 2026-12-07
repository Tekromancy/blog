---
title: "Migrating Raw KVM/QEMU Fleets to Modular libvirt (virtqemud): Q35 PCIe Root-Port Determinism, Native fw_cfg Without sVirt Taint, OVMF NVRAM & UKI Boot, and Zero-Surprise Runtime Cutover"
description: "A Linux virtualization deep dive into migrating hand-rolled QEMU/QMP workloads onto modular libvirt (virtqemud)—covering why raw -fw_cfg args break AppArmor/SELinux sVirt confinement, how pc-q35 PCIe root-port drift renames guest NICs (enpXs0), OVMF pflash/NVRAM & diskless UKI boot, vhost-net multiqueue + io_uring iothread tuning, and a RelaxNG-validated Go migration compiler."
pubDate: "2026-12-07"
updatedDate: "2026-12-07"
heroImage: "61.jpg"
tags: ["linux", "kvm", "qemu", "libvirt", "virtualization", "systemd", "security", "networking"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Teams routinely start KVM/QEMU appliances with a direct `systemd` unit calling `/usr/bin/qemu-system-x86_64` and a bare QMP Unix socket. For one or two fixed micro-VMs, raw QEMU looks wonderfully minimal—until you need `sVirt` MAC confinement, `virtlockd` disk lease protection, live NIC/disk hotplug, standardized `virt-manager` / SPICE / VNC inspection, `systemd-machined` cgroup-v2 accounting, or declarative Terraform/Kubernetes orchestration.

Naively translating a raw QEMU command line into a `libvirt` XML file, however, breaks production guests in **four predictable ways** on first boot:

1. **Passing `-fw_cfg` via `<qemu:commandline>` breaks `sVirt`**: Custom QEMU args trigger `VIR_DOMAIN_TAINT_CUSTOM_ARGV` and bypass `virSecurityManagerSetAllLabel()`, causing AppArmor (`virt-aa-helper`) or SELinux (`svirt_t`) to block QEMU with **`EACCES`** on the injected file.
2. **Auto-assigned `pc-q35` PCIe root ports silently rename guest NICs**: Adding a `virtio-rng`, `virtio-serial`, or extra disk controller shifts auto-allocated `bus='0x01'` -> `bus='0x02'`, causing `systemd-udevd` (`net_id`) inside the guest to rename `enp1s0` -> `enp2s0` and break `nftables` / `systemd-networkd`.
3. **Dropping `VARS.fd` wipes UEFI `BootOrder` across reboots**: Switching from raw `-drive if=pflash` to generic BIOS/EFI XML without explicit NVRAM path preservation resets UEFI boot variables.
4. **Overlapping native and `libvirt` starts corrupt QCOW2/raw disks**: Launching `virsh start` before the original raw QEMU PID releases its file descriptors creates a catastrophic dual-writer race.

![Isometric Dark Cyberpunk Cutaway of Linux KVM Hypervisor Citadel Transitioning to Modular virtqemud](/images/qemu-libvirt-hypervisor-citadel-cyberpunk.jpg)
*Figure 0: Transitioning from monolithic raw QEMU units to modular `libvirt` (`virtqemud`)—isolated `sVirt` AppArmor/SELinux security shields, `vhost-net` multiqueue network lanes, and `io_uring` `iothread` storage rails inside a hardened KVM hypervisor citadel.*

---

## 1. Modular `libvirt` (`virtqemud`) Architecture vs. Raw QEMU Supervision

Modern `libvirt` (`>= 8.x` through `12.8`) replaces the monolithic `libvirtd` daemon with **split socket-activated modular daemons**. Each subsystem runs in its own least-privilege unit while coordinating QEMU lifecycle, security labeling, and disk locking cleanly:

```text
+-----------------------------------------------------------------------------------+
|            MODULAR LIBVIRT (`virtqemud`) VS. RAW QEMU SUPERVISION                 |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [ CLI / API / Terraform / `virt-manager` ]                                       |
|          │  (`qemu+unix:///system` -> `/run/libvirt/virtqemud-sock`)              |
|          ▼                                                                        |
|  [ `virtqemud` (Socket-Activated Hypervisor Driver) ]                             |
|    ├── RelaxNG Schema Gate (`domain.rng` / `virt-xml-validate`)                   |
|    ├── `sVirt` Security Driver (`virt-aa-helper` AppArmor / `svirt_t` SELinux)    |
|    ├── `systemd-machined` Registration (`machine.slice/machine-qemu...scope`)     |
|    ├── `virtlockd` (Mandatory `fcntl()` Lease Lock on Every Disk Image)           |
|    ├── `virtlogd` (Ring-Buffered Serial/Console Logging Outside QEMU Process)     |
|    └── `virtnetworkd` / `virtstoraged` (Isolated Bridge & Pool Lifecycle)         |
|          │                                                                        |
|          ▼  (Spawns Confined `qemu-system-x86_64` + Passes Pre-Opened FDs)        |
|  [ Hardened `pc-q35` Guest Process (`libvirt-qemu` UID + `sVirt` Profile) ]       |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

| Operational Dimension | Raw `qemu-system-x86_64` + `systemd` | Modular `libvirt` (`virtqemud` Stack) |
| :--- | :--- | :--- |
| **MAC Confinement (`sVirt`)** | Shared host profile or manual `AppArmor` rules per VM | Automatic per-UUID AppArmor/SELinux label scoped strictly to that VM's files |
| **Disk Dual-Writer Protection** | None unless wrapped in custom `flock` scripts | **`virtlockd`** enforces `fcntl()` leases across every storage block/file |
| **QMP & Hotplug Orchestration** | Custom JSON-RPC client + reconnect/race handling | Managed QMP socket, atomic `virsh attach-device`, guest-agent sync |
| **`fw_cfg` / Kernel Injection** | Raw `-fw_cfg` CLI flags | Native **`<sysinfo type='fwcfg'>`** (automatically labeled by `sVirt`) |
| **Console Log Bloat / DoS** | Direct file redirect risks filling `/var/log` | **`virtlogd`** enforces fixed-size rotating rings without restarting QEMU |
| **Tooling & Ecosystem** | Bespoke scripts only | Native `virsh`, `virt-manager`, `virt-viewer`, `guestfish`, Terraform/Ansible |

---

## 2. `pc-q35` PCIe Root-Port Determinism: Stopping `enpXs0` NIC Renaming

Inside modern Linux guests, `systemd-udevd`'s `net_id` builtin derives predictable network interface names directly from QEMU's virtual PCI topology:

- **`enpXs0`** comes from **PCI bus `X`, slot `0`** (`pcie-root-port` topology typical of `pc-q35`).
- **`ensY`** comes from ACPI `_SUN` hotplug slot numbers (typical of legacy `i440fx` `pc` machine types).

When migrating from raw QEMU—or even from `i440fx` to `pc-q35`—if you omit explicit `<controller type='pci' model='pcie-root-port'>` and `<address type='pci'>` elements, `libvirt` assigns buses sequentially as it iterates XML device blocks. The moment you insert a `<rng>`, `<channel>`, or second `<disk>` ahead of your `<interface>` definitions on a future edit, every NIC's `bus` attribute bumps by `+1` (`0x01` -> `0x02`), silently renaming `enp1s0` to `enp2s0` inside the guest and locking out WAN/LAN traffic!

![Dark Cyberpunk PCB Hardware Schematic Showing Q35 Root-Complex Fanning Out Pinned PCIe Bus Traces](/images/libvirt-pcie-q35-slot-topology.jpg)
*Figure 1: Deterministic `pc-q35` PCIe bus allocation—number multifunction `pcie-root-port` bridges (`slot='0x02'`, `function='0..2'`) and pin NICs onto fixed lower buses (`0x01..0x0N`) ahead of storage and auxiliary devices so guest interface names never shift.*

### Three Ironclad PCIe Pinning Rules

1. **Allocate multifunction `pcie-root-port` bridges explicitly** on `bus='0x00'`, `slot='0x02'`, `function='0x0'..'0x7'` (`multifunction='on'` on function `0`). Each `virtio-net` or `virtio-blk` endpoint sits behind its own dedicated `pcie-root-port` at `slot='0x00', function='0x0'` on that port's downstream `bus`.
2. **Reserve lower buses (`0x01..0x0N`) strictly for NICs** before allocating buses for disks, serial controllers, or passthrough devices. Adding a data disk later consumes `bus='0x04'` without ever touching WAN (`0x01`) or LAN (`0x02`).
3. **Layer guest `MACAddress=` matching (`systemd.link`)**: Always preserve exact `<mac address='52:54:00:aa:bb:01'/>` values during migration and pair them with explicit `/etc/systemd/network/10-wan.link` MAC-pinned rules inside the guest so even a machine-type bump cannot break link identity.

---

## 3. Native `<sysinfo type='fwcfg'>`, OVMF `VARS.fd` NVRAM & UKI Boot Without `sVirt` Taint

### Why `<qemu:commandline>` `-fw_cfg` Fails Under `sVirt`

Many raw QEMU edge routers and cloud-init appliances inject JSON or Ignition/bootstrap payloads via QEMU's firmware configuration interface:

```bash
-fw_cfg name=opt/org.tekromancy/edge-bootstrap,file=/var/lib/libvirt/fwcfg/edge-uki-01.json
```

When migrating to `libvirt`, engineers frequently wrap that flag inside `<qemu:commandline><qemu:arg value='-fw_cfg'/>...`. That immediately causes **two production failures**:
1. `libvirt` marks the domain **tainted (`VIR_DOMAIN_TAINT_CUSTOM_ARGV`)**.
2. Because `libvirt`'s security driver (`virSecurityManager`) cannot inspect arbitrary `<qemu:commandline>` strings, **`virt-aa-helper` (AppArmor) and SELinux (`svirt_t`) never grant read permission** to `/var/lib/libvirt/fwcfg/edge-uki-01.json`. QEMU exits immediately with `Permission denied` (`EACCES`).

Instead, use **`libvirt`'s native `<sysinfo type='fwcfg'>`** block directly under `<domain>`:

```xml
<sysinfo type='fwcfg'>
  <entry name='opt/org.tekromancy/edge-bootstrap' file='/var/lib/libvirt/fwcfg/edge-uki-01.json'/>
</sysinfo>
```

Because `<sysinfo type='fwcfg'>` is a first-class schema element in `domain.rng`, `virtqemud` automatically labels the backing file for `sVirt`, avoids taint flags, and generates the exact `-fw_cfg` CLI argument cleanly.

### Diskless UKI Direct Boot vs. Persistent OVMF `VARS.fd` NVRAM

- **Diskless Unified Kernel Image (UKI) Edge VMs**: Booting an immutable `.efi` UKI directly via `<os firmware='efi'><type arch='x86_64' machine='pc-q35-9.2'>hvm</type><kernel>/var/lib/libvirt/images/edge-uki-01.efi</kernel><boot dev='hd'/></os>` eliminates boot-disk corruption while keeping OVMF UEFI services active for `fw_cfg` and Secure Boot/measured boot paths.
- **Disk-Backed UEFI Guests**: Always copy the VM's existing `VARS.fd` file into `/var/lib/libvirt/qemu/nvram/<vm>_VARS.fd` and declare `<nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd'>...</nvram>` explicitly so custom UEFI `BootOrder` entries survive migration.

### Data-Plane Tuning: `vhost-net` Multiqueue, `io_uring` & Zero-Balloon Determinism

- **`vhost-net` Multiqueue**: Set `<driver name='vhost' queues='4' rx_queue_size='1024' tx_queue_size='1024'/>` on `virtio` NICs, clamping **`queues <= vcpu`** as a rule: a queue pair with no vCPU to service it buys nothing — the guest driver only activates one pair per online CPU — while each extra pair still burns MSI-X vectors (`vectors = 2·queues + 2`) and host tap queues. Inside Linux guests, activate all queues with `ethtool -L <iface> combined 4`.
- **`io_uring` Storage + Dedicated `iothreads`**: Declare `<iothreads>2</iothreads>` and set `cache='none' io='io_uring' discard='unmap' iothread='1'` on `virtio-blk` volumes to eliminate double-buffering in the host page cache.
- **Disable Memory Ballooning on Latency-Sensitive Gateways**: Set `<memballoon model='none'/>` and add `<watchdog model='itco' action='reset'/>` so host memory pressure never steals pages from `nf_conntrack` or triggers silent VM hangs.

---

## 4. Transactional Native-QEMU-to-`libvirt` Cutover & Hardened Domain XML

Never run `virsh start` while the legacy QEMU process still owns a disk lock or TAP bridge slot. Execute a deterministic **five-stage state-machine cutover**:

![Dark Cyberpunk Five-Stage Migration State Machine Pipeline with Safety Rollback Arc](/images/qemu-to-libvirt-migration-fsm.jpg)
*Figure 2: Transactional native-to-`libvirt` cutover—QMP/cmdline discovery feeds a RelaxNG-verified XML compiler, followed by a strict PID-exit quiesce barrier before `virsh define` / `virsh start`, `sVirt` labeling, and guest health verification with an automated fallback rail.*

1. **Inspect Live QMP / `/proc/<pid>/cmdline`**: Extract exact `uuid`, `machine`, `vcpu`, `memory`, `MAC` addresses, `fw_cfg` paths, and disk formats.
2. **Compile & Schema-Validate (`virt-xml-validate - domain`)**: Reject any migration plan with `<qemu:commandline>` taint, `queues > vcpu`, missing `UUID`, or missing `VARS.fd` before touching a running VM.
3. **Quiesce Legacy Unit + PID Disappearance Barrier**: Issue `system_powerdown` via QMP (falling back to `SIGTERM` after timeout) and poll `/proc/<pid>` until the legacy QEMU PID exits completely and releases all file descriptors.
4. **Stage Permissions, `virsh define` & `virsh start`**: Ensure image/fwcfg directories grant `libvirt-qemu` traversal (`+x`) and read/write permissions, define the XML persistently, and start under `virtqemud`.
5. **Verify Guest Agent / Control-Plane Readiness (with Rollback Rail)**: Poll `org.qemu.guest_agent.0` (`virsh qemu-agent-command ... '{"execute":"guest-ping"}'`) or management reachability within a bounded deadline; if health checks fail, `virsh destroy` and restart the original native `systemd` unit immediately.

### RelaxNG-Validated `edge-uki-q35-hardened.xml`

The complete XML below was validated directly against `libvirt 12.8.0`'s `domain.rng` schema via `virt-xml-validate`:

```xml
<domain type='kvm'>
  <name>edge-uki-01</name>
  <uuid>6a3d8c1e-4b2a-4c9f-9a12-7e01c8b4f201</uuid>
  <memory unit='MiB'>2048</memory>
  <vcpu placement='static'>4</vcpu>
  <iothreads>2</iothreads>
  <sysinfo type='fwcfg'>
    <entry name='opt/org.tekromancy/edge-bootstrap' file='/var/lib/libvirt/fwcfg/edge-uki-01.json'/>
  </sysinfo>
  <os firmware='efi'>
    <type arch='x86_64' machine='pc-q35-9.2'>hvm</type>
    <kernel>/var/lib/libvirt/images/edge-uki-01.efi</kernel>
    <boot dev='hd'/>
  </os>
  <features>
    <acpi/>
    <apic/>
  </features>
  <cpu mode='host-passthrough' check='none' migratable='on'/>
  <clock offset='utc'/>
  <devices>
    <emulator>/usr/bin/qemu-system-x86_64</emulator>
    <controller type='pci' index='0' model='pcie-root'/>
    <controller type='pci' index='1' model='pcie-root-port'>
      <model name='pcie-root-port'/>
      <target chassis='1' port='0x10'/>
      <address type='pci' domain='0x0000' bus='0x00' slot='0x02' function='0x0' multifunction='on'/>
    </controller>
    <controller type='pci' index='2' model='pcie-root-port'>
      <model name='pcie-root-port'/>
      <target chassis='2' port='0x11'/>
      <address type='pci' domain='0x0000' bus='0x00' slot='0x02' function='0x1'/>
    </controller>
    <controller type='pci' index='3' model='pcie-root-port'>
      <model name='pcie-root-port'/>
      <target chassis='3' port='0x12'/>
      <address type='pci' domain='0x0000' bus='0x00' slot='0x02' function='0x2'/>
    </controller>
    <disk type='file' device='disk'>
      <driver name='qemu' type='raw' cache='none' io='io_uring' discard='unmap' iothread='1'/>
      <source file='/var/lib/libvirt/images/edge-uki-01-state.raw'/>
      <target dev='vda' bus='virtio'/>
      <address type='pci' domain='0x0000' bus='0x03' slot='0x00' function='0x0'/>
    </disk>
    <interface type='bridge'>
      <mac address='52:54:00:aa:bb:01'/>
      <source bridge='br-wan'/>
      <model type='virtio'/>
      <driver name='vhost' queues='4' rx_queue_size='1024' tx_queue_size='1024'/>
      <address type='pci' domain='0x0000' bus='0x01' slot='0x00' function='0x0'/>
    </interface>
    <interface type='bridge'>
      <mac address='52:54:00:aa:bb:02'/>
      <source bridge='br-lan'/>
      <model type='virtio'/>
      <driver name='vhost' queues='4' rx_queue_size='1024' tx_queue_size='1024'/>
      <address type='pci' domain='0x0000' bus='0x02' slot='0x00' function='0x0'/>
    </interface>
    <channel type='unix'>
      <target type='virtio' name='org.qemu.guest_agent.0'/>
    </channel>
    <serial type='pty'><target port='0'/></serial>
    <console type='pty'><target type='serial' port='0'/></console>
    <watchdog model='itco' action='reset'/>
    <memballoon model='none'/>
    <rng model='virtio'><backend model='random'>/dev/urandom</backend></rng>
  </devices>
</domain>
```

---

## 5. Verified Go Migration Compiler & Live `virt-xml-validate` Test Harness

The self-contained Go compiler, pre-cutover auditor, and RelaxNG test suite below (`qemu_to_libvirt_test.go`) passes `go vet ./...` and `go test -race -v ./...`, invoking `/usr/bin/virt-xml-validate - domain` directly against the compiled XML:

```go
package libvirtmig

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"testing"
)

// RawNIC models a raw QEMU -netdev / -device virtio-net-pci pair.
type RawNIC struct {
	ID        string
	Bridge    string
	MAC       string
	Vhost     bool
	Queues    int
	RxQueueSz int
	TxQueueSz int
}

// RawDisk models a raw QEMU -drive / virtio-blk device.
type RawDisk struct {
	Path    string
	Format  string
	Cache   string
	AIO     string
	Discard string
}

// RawFwCfg models a raw QEMU -fw_cfg name=...,file=... argument.
type RawFwCfg struct {
	Name string
	File string
}

// RawQEMUSpec captures an existing native QEMU invocation discovered via
// systemd unit / /proc/<pid>/cmdline / QMP inspection.
type RawQEMUSpec struct {
	Name        string
	UUID        string
	Machine     string
	MemoryMiB   int
	VCPUs       int
	KernelEFI   string
	LoaderRO    string
	NvramVARS   string
	FwCfgs      []RawFwCfg
	NICs        []RawNIC
	Disks       []RawDisk
	UseCustomFW bool // true if caller kept raw <qemu:commandline> instead of native <sysinfo>
}

// ParseQEMUArgs parses key raw QEMU CLI flags into a normalized RawQEMUSpec.
func ParseQEMUArgs(args []string) RawQEMUSpec {
	spec := RawQEMUSpec{Machine: "pc-q35-9.2"}
	netBridges := map[string]string{}

	for i := 0; i < len(args); i++ {
		arg := args[i]
		val := ""
		if i+1 < len(args) && strings.HasPrefix(arg, "-") {
			val = args[i+1]
		}
		switch arg {
		case "-name":
			spec.Name = strings.Split(val, ",")[0]
			i++
		case "-uuid":
			spec.UUID = val
			i++
		case "-machine":
			spec.Machine = strings.Split(val, ",")[0]
			i++
		case "-m":
			m := strings.TrimSuffix(strings.TrimSuffix(strings.ToUpper(val), "M"), "MIB")
			if n, err := strconv.Atoi(m); err == nil {
				spec.MemoryMiB = n
			}
			i++
		case "-smp":
			if n, err := strconv.Atoi(strings.Split(val, ",")[0]); err == nil {
				spec.VCPUs = n
			}
			i++
		case "-kernel":
			spec.KernelEFI = val
			i++
		case "-fw_cfg":
			var fc RawFwCfg
			for _, kv := range strings.Split(val, ",") {
				if k, v, ok := strings.Cut(kv, "="); ok {
					switch k {
					case "name":
						fc.Name = v
					case "file":
						fc.File = v
					}
				}
			}
			if fc.Name != "" && fc.File != "" {
				spec.FwCfgs = append(spec.FwCfgs, fc)
			}
			i++
		case "-netdev":
			var id, br string
			for _, kv := range strings.Split(val, ",") {
				if k, v, ok := strings.Cut(kv, "="); ok {
					switch k {
					case "id":
						id = v
					case "br":
						br = v
					}
				}
			}
			if id != "" && br != "" {
				netBridges[id] = br
			}
			i++
		case "-drive":
			d := RawDisk{Format: "raw", Cache: "none", AIO: "io_uring", Discard: "unmap"}
			for _, kv := range strings.Split(val, ",") {
				if k, v, ok := strings.Cut(kv, "="); ok {
					switch k {
					case "file":
						d.Path = v
					case "format":
						d.Format = v
					case "cache":
						d.Cache = v
					case "aio":
						d.AIO = v
					}
				}
			}
			if d.Path != "" {
				spec.Disks = append(spec.Disks, d)
			}
			i++
		case "-device":
			if strings.HasPrefix(val, "virtio-net-pci") {
				nic := RawNIC{Vhost: true, Queues: 1}
				for _, kv := range strings.Split(val, ",") {
					if k, v, ok := strings.Cut(kv, "="); ok {
						switch k {
						case "netdev":
							nic.ID = v
							nic.Bridge = netBridges[v]
						case "mac":
							nic.MAC = v
						case "vectors":
							// QEMU vectors = 2*queues + 2 for virtio-net MSI-X
							if vec, err := strconv.Atoi(v); err == nil && vec >= 4 {
								nic.Queues = (vec - 2) / 2
							}
						}
					}
				}
				spec.NICs = append(spec.NICs, nic)
			}
			i++
		}
	}
	return spec
}

// MigrationFinding captures a deterministic compatibility or security risk.
type MigrationFinding struct {
	Code   string
	Detail string
}

// AuditMigrationPlan validates a RawQEMUSpec before cutover to modular virtqemud.
func AuditMigrationPlan(spec RawQEMUSpec) []MigrationFinding {
	var out []MigrationFinding
	if spec.UseCustomFW {
		out = append(out, MigrationFinding{
			Code:   "TAINT_CUSTOM_ARGV_FWCFG",
			Detail: "raw <qemu:commandline> -fw_cfg taints domain and bypasses sVirt AppArmor/SELinux labeling (use native <sysinfo type='fwcfg'>)",
		})
	}
	if spec.UUID == "" {
		out = append(out, MigrationFinding{
			Code:   "MISSING_UUID_STABILITY",
			Detail: "missing stable <uuid> causes virtqemud/guest DMI product_uuid drift across re-defines",
		})
	}
	for _, n := range spec.NICs {
		if n.Queues > spec.VCPUs && spec.VCPUs > 0 {
			out = append(out, MigrationFinding{
				Code:   "VHOST_QUEUES_EXCEED_VCPUS",
				Detail: fmt.Sprintf("NIC %s requests %d vhost queues > %d vCPUs (clamp queues <= vCPU)", n.Bridge, n.Queues, spec.VCPUs),
			})
		}
		if n.MAC == "" {
			out = append(out, MigrationFinding{
				Code:   "EPHEMERAL_MAC_DRIFT",
				Detail: fmt.Sprintf("NIC on %s lacks explicit MAC; libvirt will auto-generate a new MAC", n.Bridge),
			})
		}
	}
	if spec.KernelEFI == "" && spec.LoaderRO != "" && spec.NvramVARS == "" {
		out = append(out, MigrationFinding{
			Code:   "OVMF_NVRAM_VARS_MISSING",
			Detail: "OVMF pflash loader specified without persistent VARS.fd nvram path (UEFI BootOrder will reset)",
		})
	}
	return out
}

// --- XML Structs matching libvirt domain.rng ---

type domainXML struct {
	XMLName   xml.Name    `xml:"domain"`
	Type      string      `xml:"type,attr"`
	Name      string      `xml:"name"`
	UUID      string      `xml:"uuid"`
	Memory    memXML      `xml:"memory"`
	VCPU      vcpuXML     `xml:"vcpu"`
	IOThreads int         `xml:"iothreads"`
	SysInfo   *sysInfoXML `xml:"sysinfo,omitempty"`
	OS        osXML       `xml:"os"`
	Features  featuresXML `xml:"features"`
	CPU       cpuXML      `xml:"cpu"`
	Clock     clockXML    `xml:"clock"`
	Devices   devicesXML  `xml:"devices"`
}

type memXML struct {
	Unit  string `xml:"unit,attr"`
	Value int    `xml:",chardata"`
}

type vcpuXML struct {
	Placement string `xml:"placement,attr"`
	Value     int    `xml:",chardata"`
}

type sysInfoXML struct {
	Type    string       `xml:"type,attr"`
	Entries []fwCfgEntry `xml:"entry"`
}

type fwCfgEntry struct {
	Name string `xml:"name,attr"`
	File string `xml:"file,attr"`
}

type osXML struct {
	Firmware string  `xml:"firmware,attr,omitempty"`
	Type     osType  `xml:"type"`
	Kernel   string  `xml:"kernel,omitempty"`
	Boot     bootXML `xml:"boot"`
}

type osType struct {
	Arch    string `xml:"arch,attr"`
	Machine string `xml:"machine,attr"`
	Value   string `xml:",chardata"`
}

type bootXML struct {
	Dev string `xml:"dev,attr"`
}

type featuresXML struct {
	ACPI struct{} `xml:"acpi"`
	APIC struct{} `xml:"apic"`
}

type cpuXML struct {
	Mode       string `xml:"mode,attr"`
	Check      string `xml:"check,attr"`
	Migratable string `xml:"migratable,attr"`
}

type clockXML struct {
	Offset string `xml:"offset,attr"`
}

type devicesXML struct {
	Emulator    string          `xml:"emulator"`
	Controllers []controllerXML `xml:"controller"`
	Disks       []diskXML       `xml:"disk"`
	Interfaces  []ifaceXML      `xml:"interface"`
	Channels    []channelXML    `xml:"channel"`
	Serial      serialXML       `xml:"serial"`
	Console     consoleXML      `xml:"console"`
	Watchdog    watchdogXML     `xml:"watchdog"`
	Memballoon  memballoonXML   `xml:"memballoon"`
	RNG         rngXML          `xml:"rng"`
}

type pciAddrXML struct {
	Type          string `xml:"type,attr"`
	Domain        string `xml:"domain,attr"`
	Bus           string `xml:"bus,attr"`
	Slot          string `xml:"slot,attr"`
	Function      string `xml:"function,attr"`
	Multifunction string `xml:"multifunction,attr,omitempty"`
}

type controllerXML struct {
	Type    string         `xml:"type,attr"`
	Index   int            `xml:"index,attr"`
	Model   string         `xml:"model,attr"`
	SubMod  *ctrlModelXML  `xml:"model,omitempty"`
	Target  *ctrlTargetXML `xml:"target,omitempty"`
	Address *pciAddrXML    `xml:"address,omitempty"`
}

type ctrlModelXML struct {
	Name string `xml:"name,attr"`
}

type ctrlTargetXML struct {
	Chassis int    `xml:"chassis,attr"`
	Port    string `xml:"port,attr"`
}

type diskXML struct {
	Type    string        `xml:"type,attr"`
	Device  string        `xml:"device,attr"`
	Driver  diskDriverXML `xml:"driver"`
	Source  diskSourceXML `xml:"source"`
	Target  diskTargetXML `xml:"target"`
	Address pciAddrXML    `xml:"address"`
}

type diskDriverXML struct {
	Name     string `xml:"name,attr"`
	Type     string `xml:"type,attr"`
	Cache    string `xml:"cache,attr"`
	IO       string `xml:"io,attr"`
	Discard  string `xml:"discard,attr"`
	IOThread int    `xml:"iothread,attr"`
}

type diskSourceXML struct {
	File string `xml:"file,attr"`
}

type diskTargetXML struct {
	Dev string `xml:"dev,attr"`
	Bus string `xml:"bus,attr"`
}

type ifaceXML struct {
	Type    string         `xml:"type,attr"`
	MAC     macXML         `xml:"mac"`
	Source  ifaceSourceXML `xml:"source"`
	Model   ifaceModelXML  `xml:"model"`
	Driver  ifaceDriverXML `xml:"driver"`
	Address pciAddrXML     `xml:"address"`
}

type macXML struct {
	Address string `xml:"address,attr"`
}

type ifaceSourceXML struct {
	Bridge string `xml:"bridge,attr"`
}

type ifaceModelXML struct {
	Type string `xml:"type,attr"`
}

type ifaceDriverXML struct {
	Name        string `xml:"name,attr"`
	Queues      int    `xml:"queues,attr"`
	RxQueueSize int    `xml:"rx_queue_size,attr,omitempty"`
	TxQueueSize int    `xml:"tx_queue_size,attr,omitempty"`
}

type channelXML struct {
	Type   string           `xml:"type,attr"`
	Target channelTargetXML `xml:"target"`
}

type channelTargetXML struct {
	Type string `xml:"type,attr"`
	Name string `xml:"name,attr"`
}

type serialXML struct {
	Type   string     `xml:"type,attr"`
	Target portTarget `xml:"target"`
}

type consoleXML struct {
	Type   string     `xml:"type,attr"`
	Target consoleTgt `xml:"target"`
}

type portTarget struct {
	Port int `xml:"port,attr"`
}

type consoleTgt struct {
	Type string `xml:"type,attr"`
	Port int    `xml:"port,attr"`
}

type watchdogXML struct {
	Model  string `xml:"model,attr"`
	Action string `xml:"action,attr"`
}

type memballoonXML struct {
	Model string `xml:"model,attr"`
}

type rngXML struct {
	Model   string        `xml:"model,attr"`
	Backend rngBackendXML `xml:"backend"`
}

type rngBackendXML struct {
	Model string `xml:"model,attr"`
	Value string `xml:",chardata"`
}

// CompileDomainXML translates a RawQEMUSpec into RelaxNG-valid libvirt Domain XML
// with deterministic pc-q35 root-port pinning and native <sysinfo type='fwcfg'>.
func CompileDomainXML(spec RawQEMUSpec) ([]byte, error) {
	if spec.Name == "" || spec.UUID == "" {
		return nil, fmt.Errorf("domain requires stable name and uuid")
	}
	vcpus := spec.VCPUs
	if vcpus <= 0 {
		vcpus = 2
	}

	dom := domainXML{
		Type:      "kvm",
		Name:      spec.Name,
		UUID:      spec.UUID,
		Memory:    memXML{Unit: "MiB", Value: spec.MemoryMiB},
		VCPU:      vcpuXML{Placement: "static", Value: vcpus},
		IOThreads: 2,
		OS: osXML{
			Firmware: "efi",
			Type:     osType{Arch: "x86_64", Machine: spec.Machine, Value: "hvm"},
			Kernel:   spec.KernelEFI,
			Boot:     bootXML{Dev: "hd"},
		},
		CPU:   cpuXML{Mode: "host-passthrough", Check: "none", Migratable: "on"},
		Clock: clockXML{Offset: "utc"},
		Devices: devicesXML{
			Emulator: "/usr/bin/qemu-system-x86_64",
			Controllers: []controllerXML{
				{Type: "pci", Index: 0, Model: "pcie-root"},
			},
			Channels: []channelXML{
				{Type: "unix", Target: channelTargetXML{Type: "virtio", Name: "org.qemu.guest_agent.0"}},
			},
			Serial:     serialXML{Type: "pty", Target: portTarget{Port: 0}},
			Console:    consoleXML{Type: "pty", Target: consoleTgt{Type: "serial", Port: 0}},
			Watchdog:   watchdogXML{Model: "itco", Action: "reset"},
			Memballoon: memballoonXML{Model: "none"},
			RNG:        rngXML{Model: "virtio", Backend: rngBackendXML{Model: "random", Value: "/dev/urandom"}},
		},
	}

	if len(spec.FwCfgs) > 0 {
		si := &sysInfoXML{Type: "fwcfg"}
		for _, fc := range spec.FwCfgs {
			si.Entries = append(si.Entries, fwCfgEntry{Name: fc.Name, File: fc.File})
		}
		dom.SysInfo = si
	}

	portIdx := 1
	addRootPort := func() string {
		multi := ""
		if portIdx == 1 {
			multi = "on"
		}
		fn := (portIdx - 1) % 8
		slot := 0x02 + (portIdx-1)/8
		dom.Devices.Controllers = append(dom.Devices.Controllers, controllerXML{
			Type:   "pci",
			Index:  portIdx,
			Model:  "pcie-root-port",
			SubMod: &ctrlModelXML{Name: "pcie-root-port"},
			Target: &ctrlTargetXML{Chassis: portIdx, Port: fmt.Sprintf("0x%02x", 0x0f+portIdx)},
			Address: &pciAddrXML{
				Type:          "pci",
				Domain:        "0x0000",
				Bus:           "0x00",
				Slot:          fmt.Sprintf("0x%02x", slot),
				Function:      fmt.Sprintf("0x%x", fn),
				Multifunction: multi,
			},
		})
		busHex := fmt.Sprintf("0x%02x", portIdx)
		portIdx++
		return busHex
	}

	// Pin NICs first onto buses 0x01..0x0N so guest enp1s0/enp2s0 stay invariant
	// regardless of how many disks or auxiliary devices are added later.
	for _, n := range spec.NICs {
		bus := addRootPort()
		q := n.Queues
		if q <= 0 {
			q = 1
		}
		if q > vcpus {
			q = vcpus
		}
		dom.Devices.Interfaces = append(dom.Devices.Interfaces, ifaceXML{
			Type:   "bridge",
			MAC:    macXML{Address: n.MAC},
			Source: ifaceSourceXML{Bridge: n.Bridge},
			Model:  ifaceModelXML{Type: "virtio"},
			Driver: ifaceDriverXML{
				Name:        "vhost",
				Queues:      q,
				RxQueueSize: n.RxQueueSz,
				TxQueueSize: n.TxQueueSz,
			},
			Address: pciAddrXML{Type: "pci", Domain: "0x0000", Bus: bus, Slot: "0x00", Function: "0x0"},
		})
	}

	for i, d := range spec.Disks {
		bus := addRootPort()
		dom.Devices.Disks = append(dom.Devices.Disks, diskXML{
			Type:   "file",
			Device: "disk",
			Driver: diskDriverXML{
				Name:     "qemu",
				Type:     d.Format,
				Cache:    d.Cache,
				IO:       d.AIO,
				Discard:  d.Discard,
				IOThread: 1 + (i % 2),
			},
			Source:  diskSourceXML{File: d.Path},
			Target:  diskTargetXML{Dev: fmt.Sprintf("vd%c", 'a'+i), Bus: "virtio"},
			Address: pciAddrXML{Type: "pci", Domain: "0x0000", Bus: bus, Slot: "0x00", Function: "0x0"},
		})
	}

	var buf bytes.Buffer
	buf.WriteString(xml.Header)
	enc := xml.NewEncoder(&buf)
	enc.Indent("", "  ")
	if err := enc.Encode(dom); err != nil {
		return nil, err
	}
	buf.WriteByte('\n')
	return buf.Bytes(), nil
}

func TestParseCompileAuditAndVirtXmlValidate(t *testing.T) {
	rawArgs := []string{
		"-name", "edge-uki-01,process=qemu:edge-uki-01",
		"-uuid", "6a3d8c1e-4b2a-4c9f-9a12-7e01c8b4f201",
		"-machine", "pc-q35-9.2,accel=kvm",
		"-m", "2048",
		"-smp", "4",
		"-kernel", "/var/lib/libvirt/images/edge-uki-01.efi",
		"-fw_cfg", "name=opt/org.tekromancy/edge-bootstrap,file=/var/lib/libvirt/fwcfg/edge-uki-01.json",
		"-drive", "file=/var/lib/libvirt/images/edge-uki-01-state.raw,format=raw,cache=none,aio=io_uring",
		"-netdev", "bridge,id=net0,br=br-wan",
		"-device", "virtio-net-pci,netdev=net0,mac=52:54:00:aa:bb:01,vectors=18",
		"-netdev", "bridge,id=net1,br=br-lan",
		"-device", "virtio-net-pci,netdev=net1,mac=52:54:00:aa:bb:02,vectors=10",
	}

	spec := ParseQEMUArgs(rawArgs)
	if len(spec.NICs) != 2 || spec.NICs[0].Queues != 8 {
		t.Fatalf("unexpected NIC parse result: %+v", spec.NICs)
	}

	findings := AuditMigrationPlan(spec)
	if len(findings) != 1 || findings[0].Code != "VHOST_QUEUES_EXCEED_VCPUS" {
		t.Fatalf("expected VHOST_QUEUES_EXCEED_VCPUS finding, got %+v", findings)
	}

	taintedSpec := RawQEMUSpec{
		Name:        "legacy-fw",
		VCPUs:       2,
		LoaderRO:    "/usr/share/OVMF/OVMF_CODE.fd",
		UseCustomFW: true,
		NICs:        []RawNIC{{Bridge: "br-lan", Queues: 1}},
	}
	badCodes := map[string]bool{}
	for _, f := range AuditMigrationPlan(taintedSpec) {
		badCodes[f.Code] = true
	}
	for _, want := range []string{"TAINT_CUSTOM_ARGV_FWCFG", "MISSING_UUID_STABILITY", "EPHEMERAL_MAC_DRIFT", "OVMF_NVRAM_VARS_MISSING"} {
		if !badCodes[want] {
			t.Fatalf("missing expected finding %s in %+v", want, badCodes)
		}
	}

	xmlBytes, err := CompileDomainXML(spec)
	if err != nil {
		t.Fatalf("CompileDomainXML failed: %v", err)
	}
	xmlStr := string(xmlBytes)
	if !strings.Contains(xmlStr, `<sysinfo type="fwcfg">`) {
		t.Fatalf("expected native <sysinfo type=\"fwcfg\"> in XML:\n%s", xmlStr)
	}
	if strings.Contains(xmlStr, `queues="8"`) || !strings.Contains(xmlStr, `queues="4"`) {
		t.Fatalf("expected vhost queues clamped to 4 vCPUs:\n%s", xmlStr)
	}

	cmd := exec.Command("virt-xml-validate", "-", "domain")
	cmd.Stdin = bytes.NewReader(xmlBytes)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("virt-xml-validate failed: %v\nOutput: %s\nXML:\n%s", err, out, xmlStr)
	}
	if !strings.Contains(string(out), "validates") {
		t.Fatalf("unexpected virt-xml-validate output: %s", out)
	}
}
```

---

## 6. Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Observable Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **`<qemu:commandline>` `-fw_cfg` `EACCES`** | Custom CLI args bypass `virSecurityManagerSetAllLabel()` under AppArmor/SELinux `sVirt` | VM fails boot with `Permission denied` reading bootstrap JSON while taint flag is set | Replace `<qemu:commandline>` with native **`<sysinfo type='fwcfg'>`** |
| **Guest NIC Renaming (`enp1s0` -> `enp2s0`)** | Unpinned `pc-q35` PCIe root ports shift bus indices when devices are added | Guest boots cleanly yet WAN/LAN interfaces swap or vanish from `nftables` | Pin multifunction `pcie-root-port` controllers and reserve lower buses (`0x01..0x0N`) for NICs |
| **Dual-Writer QCOW2 Corruption** | `virsh start` executed before legacy QEMU PID closed its disk file descriptors | Filesystem journal corruption or `virtlockd` `Resource temporarily unavailable` | Enforce a `/proc/<pid>` exit barrier after QMP `system_powerdown` before `virsh start` |
| **`vhost` Multiqueue Over-Provisioning** | `<driver name='vhost' queues='N'/>` configured with `N > vcpu` | Extra queue pairs sit idle — the guest activates one pair per online CPU — while burning MSI-X vectors (`vectors = 2·queues + 2`) and host tap queues | Clamp `queues <= vcpu` in XML compiler and set `ethtool -L` inside guest |
| **Lost UEFI `BootOrder` / NVRAM** | Migrating `pflash` guest without copying original `VARS.fd` file | VM drops into UEFI Interactive Shell (`FS0:\>`) after cutover | Copy `VARS.fd` to `/var/lib/libvirt/qemu/nvram/` and reference it in `<nvram>` |
| **`libvirt-qemu` DAC Directory `EACCES`** | Image or `fw_cfg` lives inside a `0700` `root`-owned parent folder | AppArmor allows path yet kernel DAC blocks `libvirt-qemu` UID traversal | Place assets under `/var/lib/libvirt/` or grant `o+x` traversal on parent dirs |
| **Balloon Memory Starvation on Routers** | Host memory pressure triggers `virtio-balloon` deflation on edge firewall VM | Sudden `nf_conntrack` drops or OOM kills inside virtual router | Explicitly disable ballooning via **`<memballoon model='none'/>`** |
| **`virtqemud` vs. `libvirtd` Socket Conflict** | Enabling both monolithic `libvirtd.service` and modular `virtqemud.socket` | `virsh` commands fail intermittently or units fight over `/run/libvirt/libvirt-sock` | Choose strictly modular sockets (`virtqemud.socket`, `virtnetworkd.socket`, `virtstoraged.socket`) |
| **No-Op Serial Logging Under `virtlogd`** | Legacy raw `-serial file:/var/log/...` translated to raw `<serial type='file'>` | Unbounded guest boot spam fills host root filesystem | Use `<serial type='pty'>` / `<console type='pty'>` managed by `virtlogd` |
| **Machine-Type ABI Drift Across Upgrades** | Unpinned `<type machine='q35'>` alias floats to newer QEMU ABI on upgrade | Guest PCI/ACPI layout or licensed software activation breaks across cold reboots | Pin explicit minor version (`pc-q35-9.2`) in domain XML until deliberate upgrade |

---

## Closing Thought

Migrating from raw `qemu-system-x86_64` units to modular `libvirt` (`virtqemud`) does not mean sacrificing speed or deterministic edge control—provided you treat the Domain XML as a strict hardware contract. Pin your `pc-q35` root ports so guest NIC names never drift, migrate `-fw_cfg` into native `<sysinfo type='fwcfg'>` so `sVirt` protects rather than blocks your bootstrap payload, clamp `vhost` queues to vCPUs, validate every generated manifest with `virt-xml-validate`, and enforce a clean PID-exit barrier during cutover.
