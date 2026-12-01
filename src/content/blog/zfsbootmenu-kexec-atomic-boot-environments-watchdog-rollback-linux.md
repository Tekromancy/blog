---
title: "ZFSBootMenu, kexec_file_load(2), and Autonomous Boot-Watchdog Rollback: Engineering Atomic A/B Linux Rootfs Upgrades Without GRUB2 or Out-of-Band IPMI"
description: "Why GRUB2 feature-flag limits and split /boot pools break atomic Linux upgrades—and how to engineer self-healing OpenZFS Boot Environments using ZFSBootMenu, kexec_file_load(2), canmount=noauto dataset isolation, setup.d watchdog rollback hooks, and boot_id-verified canary rollouts."
pubDate: "2026-12-01"
updatedDate: "2026-12-01"
heroImage: "53.jpg"
tags: ["linux", "zfs", "kernel", "kexec", "bootloader", "reliability", "c", "go"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Remote bare-metal Linux infrastructure almost never dies because of a single catastrophic bug. It dies silently at the exact boundary between an old root filesystem and a new kernel: an operator runs `apt upgrade` or swaps a root image, triggers `systemctl reboot`, watches SSH disappear—and then realizes the host dropped into an `initramfs>` rescue shell or a `grub rescue>` prompt three states away without reachable out-of-band IPMI/iDRAC.

On OpenZFS-backed Linux systems, those bricked reboots almost always trace back to **four colliding failure planes**:

1. **GRUB2 ZFS Feature-Flag Skew & Split-`bpool` Non-Atomicity**: GRUB2's clean-room ZFS parser lags years behind upstream OpenZFS (`large_dnode`, `edonr`, `draid`, `block_cloning`, `allocation_classes` — plus `zstd` on any GRUB 2.12 or older), forcing fragile two-pool `bpool`/`rpool` splits where `/boot` kernels and `/lib/modules` drift out of sync across rollbacks.
2. **In-Place Rootfs Mutation & Incomplete Stage Verification**: Upgrading packages directly on the live `/` dataset leaves half-written libraries, mismatched `initramfs` hooks, or missing `zfs.ko` kernel modules whenever a power loss or post-install trigger fails mid-flight.
3. **`canmount=on` Collisions, Dependent-Clone Deadlocks, and Stale `zpool.cache` / Key Handoffs**: Creating two boot environments with `canmount=on` and `mountpoint=/` makes `zfs mount -a` shadow your live root on the next boot; pruning an old BE deadlocks on `zfs clone` origin pointers until `zfs promote` runs; and native encryption (`aes-256-gcm`) plus `zpool.cache` hostid mismatches strand early userspace before `systemd` ever starts.
4. **Blind Watchdog-Free Reboots & False-Positive Fleet Polls**: Without a Stage-1 pre-`kexec` trial counter paired with a hardware watchdog (`WDIOC_SETTIMEOUT`) and Stage-2 health commit, a kernel panic loops forever; and fleet scripts that merely `sleep 30 && ssh` mistake a pre-shutdown SSH daemon or a rolled-back host for a successful upgrade because they never verified `/proc/sys/kernel/random/boot_id` and the active root dataset.

Replacing GRUB2 with **ZFSBootMenu (`vmlinuz.efi` Unified Kernel Image)**, **`kexec_file_load(2)`**, **isolated `zroot/ROOT/*` OpenZFS Boot Environments (`canmount=noauto`)**, **pre-`kexec` `setup.d` watchdog rollback hooks**, and **`boot_id`-gated canary orchestration** collapses all four failure planes into a self-healing, atomic A/B boot pipeline.

![Obsidian ZFSBootMenu Citadel with Twin A/B Rootfs Monoliths and Amber Watchdog Arc](/images/zbm-boot-citadel-cyberpunk.jpg)
*Figure 0: Two-stage bare-metal boot architecture—UEFI hands control to a signed Stage-1 ZFSBootMenu micro-kernel prism arbitrating isolated A/B OpenZFS root filesystems through a `kexec_file_load(2)` conduit and an autonomous amber hardware-watchdog rollback arc.*

---

## 1. Why GRUB2 + Split `bpool` Fails on Modern OpenZFS—And How ZFSBootMenu Turns Linux Into Its Own Bootloader

To understand why **ZFSBootMenu (ZBM)** eliminates an entire class of boot outages, compare what runs at firmware handoff in both designs.

In a traditional GRUB2-on-ZFS setup, GRUB executes in EFI/real-mode using a **reimplemented read-only C driver (`grub-core/fs/zfs/zfs.c`)**. It does not run OpenZFS. Every time upstream OpenZFS enables a modern pool feature that GRUB's frozen read list (`spa_feature_names` in `grub-core/fs/zfs/zfs.c`) does not know—`large_dnode`, `allocation_classes`, `draid`, `block_cloning`, or `edonr`—GRUB refuses to open the pool (`error: unknown filesystem`). `zstd` is the version trap inside that list: upstream added `zstd_compress` to GRUB only after the 2.12 release — the 2.12 tag's `spa_feature_names` has no `zstd_compress` entry while current master does — so the GRUB 2.12 builds shipping in Ubuntu 24.04 and Debian trixie still drop a `zstd` pool to `grub rescue>`, while `head_errlog` is already readable by modern GRUB. To dodge that limitation, distributions invented the split **`bpool` + `rpool`** workaround:
- A tiny `bpool` restricted to `-o compatibility=grub2` holds `/boot/vmlinuz-*` and `/boot/initrd.img-*`.
- A separate `rpool` holds `/`, `/usr`, `/lib/modules`, and `/var`.
- **The hidden failure mode**: rolling back `rpool` to an older snapshot without perfectly rolling back the matching `bpool` snapshot boots kernel `6.12.x` from `bpool` against `/lib/modules/6.8.y` in `rpool`. ZFS module loading fails, networking drivers never probe, and the server dies headless.

ZFSBootMenu deletes that split completely by **making Linux itself the bootloader**:

```text
+-----------------------------------------------------------------------------------+
|          TWO-STAGE ZFSBOOTMENU + KEXEC_FILE_LOAD(2) BOOT ARCHITECTURE             |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [ STAGE 0: UEFI FIRMWARE / ESP (/boot/efi/EFI/ZBM/vmlinuz.efi) ]                 |
|    └── Loads single signed Unified Kernel Image (Linux + ZFS + ZBM userspace)     |
|                                                                                   |
|  [ STAGE 1: ZFSBOOTMENU MICRO-LINUX (Initramfs in RAM, zroot Read-Only) ]         |
|    1. Imports `zroot` strictly `-N -o readonly=on` (zero pool metadata writes!)    |
|    2. Runs `setup.d` hooks (e.g., `20-boot-watchdog-rollback.sh`):                |
|       ├── Fast path (`boot_pending == "-"`): stays read-only, 0 writes.           |
|       └── Trial path (`boot_pending` set): increments tries or flips `bootfs`     |
|           back to `boot_fallback`, arms `/dev/watchdog0`.                         |
|    3. Reads target kernel + initramfs DIRECTLY from `/boot` INSIDE the chosen BE  |
|       dataset (`zroot/ROOT/os-1.1/boot/{vmlinuz,initramfs}`) + cmdline property.  |
|    4. Calls `kexec_file_load(kernel_fd, initrd_fd, cmdline)` + `reboot(EXEC)`.    |
|                                                                                   |
|  [ STAGE 2: PRODUCTION KERNEL + TARGET BOOT ENVIRONMENT (zroot/ROOT/os-1.1) ]     |
|    1. Stage-2 initramfs imports `zroot`, mounts ONLY selected BE (`mountpoint=/`) |
|    2. Mounts shared persistent datasets (`/var/lib`, `/var/log`, `/home`) cleanly  |
|    3. Latches `/proc/sys/kernel/kexec_load_disabled = 1` (one-way security lock)  |
|    4. `be-health-commit.service` verifies health -> clears `boot_pending`,        |
|       writes `'V'` magic close to disarm `/dev/watchdog0`.                        |
+-----------------------------------------------------------------------------------+
```

Because Stage-1 ZBM runs an actual Linux kernel compiled against upstream **OpenZFS (`zfs.ko`)**, it supports every OpenZFS feature flag natively—RAIDZ2, dRAID, Zstd compression, native `aes-256-gcm` encryption, NVMe special-vdev metadata classes, and multi-disk mirrors—with **one unified pool (`zroot`)** where `/boot/vmlinuz-*`, `/boot/initrd.img-*`, and `/lib/modules/*` always live atomically inside the exact same `zroot/ROOT/<be>` dataset.

![Two-Stage ZFSBootMenu and kexec_file_load Pipeline Across UEFI, setup.d Watchdog, and Stage-2 Rootfs](/images/zbm-kexec-two-stage-pipeline.jpg)
*Figure 1: Complete four-phase boot pipeline—from UEFI UKI launch and read-only pool discovery through pre-`kexec` `setup.d` watchdog arbitration, `kexec_file_load(2)` signature verification, and Stage-2 health commitment.*

### Comparing Atomic Bare-Metal Linux Rootfs & Bootloader Architectures

| Architecture | Full OpenZFS Features (`zstd`, `draid`, `encryption`) | Kernel + `/lib/modules` Atomically Coupled? | Zero-IPMI Autonomous Rollback Mechanism | Runtime `kexec` / Secure Boot Surface | Primary Production Operational Trap |
| :--- | :---: | :---: | :---: | :--- | :--- |
| **GRUB2 + Single ext4 `/boot`** | Root on ZFS requires `grub2` feature caps | **No** (`/boot` mutates in place; partial overwrite bricks) | None natively (manual menu pick over IPMI) | Shim -> GRUB2 -> Linux | Split `/boot` fails out of sync with root snapshots; full-disk ESP space exhaustion |
| **GRUB2 + Split `bpool` (`compatibility=grub2`)** | **No** (pool frozen at GRUB2 subset; `zpool upgrade` bricks) | **No** (separate pool snapshots drift easily) | Fragile manual script syncing two pools | Shim -> GRUB2 -> Linux | Operator runs `zpool upgrade -a` on `bpool` and permanently bricks bootloader |
| **`systemd-boot` + A/B UKI Partitions** | Rootfs independent of ESP UKIs | **Yes** (inside each UKI + verity/Btrfs/LVM) | Built-in Boot Loader Spec (`tries` counter on FAT32 ESP) | UEFI -> `systemd-boot` -> UKI | Requires fixed-size FAT32 ESP holding multiple huge UKIs; no ZFS snapshot/clone agility |
| **`OSTree` / `bootc` (ext4/XFS/Btrfs)** | No native OpenZFS root pools | **Yes** (`ostree` deployment commits) | `greenboot` systemd health check + `grubby`/`bootupd` | Standard UEFI/GRUB2/`systemd-boot` | Harder to inspect/clone arbitrary host trees with instant `zfs send \| recv` replication |
| **ZFSBootMenu + `kexec_file_load(2)` + `setup.d` Watchdog** | **Yes (100% upstream `zfs.ko`)** | **Yes** (single pool; kernel, initrd, modules in `zroot/ROOT/*`) | **`setup.d` pre-`kexec` counter + HW watchdog + Stage-2 health commit** | **UEFI -> Signed ZBM UKI -> `kexec_file_load(2)` + `kexec_load_disabled=1`** | Requires careful `canmount=noauto`, `zfs promote` pruning, and DMA/TPM2 handling |

---

## 2. OpenZFS Boot-Environment Dataset Taxonomy, `canmount=noauto`, Clone Promotion, and `zpool.cache` Traps

Atomic upgrades depend on **strictly separating immutable OS code from mutable persistent host state** at the OpenZFS dataset boundary. If `/var/lib/etcd`, `/var/log`, or `/etc/ssh` live inside `zroot/ROOT/os-1.0`, switching to `zroot/ROOT/os-1.1` (or rolling back after a bad upgrade) silently rewinds your database state, TLS certificates, or container volumes!

Design your OpenZFS hierarchy like a layered container filesystem:

```text
zroot                                  (canmount=off, mountpoint=none)
├── zroot/ROOT                         (canmount=off, mountpoint=none)
│   │  # ZBM & rollback metadata properties live on zroot/ROOT and BE datasets:
│   │  # org.zfsbootmenu:commandline="quiet root=zfs:AUTO rw"
│   │  # com.example:boot_pending="-", com.example:boot_fallback="...", boot_tries="0"
│   ├── zroot/ROOT/os-1.0              (canmount=noauto, mountpoint=/)  <-- Fallback BE
│   └── zroot/ROOT/os-1.1              (canmount=noauto, mountpoint=/)  <-- Active BE
├── zroot/var                          (canmount=off, mountpoint=/var)
│   ├── zroot/var/lib                  (canmount=on,  mountpoint=/var/lib)   # Persistent DB/K8s state
│   ├── zroot/var/log                  (canmount=on,  mountpoint=/var/log)   # Preserved across rollbacks!
│   └── zroot/var/cache                (canmount=on,  mountpoint=/var/cache) # Excluded from snapshots
├── zroot/home                         (canmount=on,  mountpoint=/home)
└── zroot/srv                          (canmount=on,  mountpoint=/srv)
```

Provisioning that layout cleanly on a new pool requires explicit `canmount=off` parent containers, `canmount=noauto` on every root BE, and `org.zfsbootmenu:*` inheritance on `zroot/ROOT`:

```bash
# 1. Create non-mountable container hierarchy
zfs create -o canmount=off -o mountpoint=none zroot/ROOT
zfs create -o canmount=off -o mountpoint=/var zroot/var

# 2. Set ZFSBootMenu kernel command-line & active policy on zroot/ROOT
zfs set org.zfsbootmenu:commandline="ro zfs.zfs_arc_max=4294967296 mitigations=auto" zroot/ROOT
zfs set com.example:boot_pending="-" zroot/ROOT
zfs set com.example:boot_tries="0" zroot/ROOT
zfs set com.example:boot_max_tries="2" zroot/ROOT

# 3. Create initial Boot Environment with canmount=noauto (CRITICAL!)
zfs create -o canmount=noauto -o mountpoint=/ zroot/ROOT/os-1.0
zpool set bootfs=zroot/ROOT/os-1.0 zroot

# 4. Separate persistent state datasets (survive A/B root swaps & rollbacks)
zfs create -o canmount=on -o mountpoint=/var/lib   zroot/var/lib
zfs create -o canmount=on -o mountpoint=/var/log   zroot/var/log
zfs create -o canmount=on -o mountpoint=/var/cache -o com.sun:auto-snapshot=false zroot/var/cache
zfs create -o canmount=on -o mountpoint=/home      zroot/home
```

### Five OpenZFS Boot-Environment Pitfalls That Break Production Hosts

1. **The `canmount=on` Mountpoint Shadowing Catastrophe**:
   Every BE under `zroot/ROOT/*` has `mountpoint=/`. If **more than one** BE has `canmount=on`, when Stage-2 `systemd` runs `zfs-mount.service` (`zfs mount -a`), OpenZFS mounts the *inactive* BE's dataset directly over `/`—or fails the boot unit with `directory '/' is not empty`! Always enforce `canmount=noauto` on every `zroot/ROOT/*` dataset so **only** the Stage-2 initramfs mounts the single BE selected by `bootfs` / `root=zfs:...`.
2. **Mount-Order Shadowing & `overlay=on` Under `/var/lib`**:
   Suppose `zroot/ROOT/os-1.1` contains pre-populated placeholder files inside `/var/lib/apt` or `/var/lib/kubelet` from image extraction, and `zroot/var/lib` mounts on top during early boot (`zfs-mount.service`). On Linux, the `overlay` property defaults to **`on`** — mounting over a non-empty directory succeeds and **silently hides** whatever was written into the BE's `/var/lib` before `zfs-mount.service` ran (verify with `zfs get overlay zroot/var/lib`). Only `overlay=off` makes the mount fail loudly instead. Always ship OS BE tarballs with **empty** mountpoint directories (`/var/lib`, `/var/log`, `/home`) and order dependent services explicitly `After=zfs-mount.service`.
3. **The `zfs clone` Origin Dependency Deadlock (`zfs promote`)**:
   If you create `zroot/ROOT/os-1.1` as a fast copy-on-write clone (`zfs clone zroot/ROOT/os-1.0@pre-1.1 zroot/ROOT/os-1.1`), OpenZFS links `os-1.1` backward to `@pre-1.1`. Three months later, your cleanup timer tries `zfs destroy -r zroot/ROOT/os-1.0`—and fails with `cannot destroy 'zroot/ROOT/os-1.0@pre-1.1': snapshot has dependent clones`!
   - Either stage full independent BEs (`zfs create`) for clean A/B independence, **or** always run **`zfs promote zroot/ROOT/os-1.1`** immediately after committing the new BE so ownership of shared blocks flips onto the active BE before pruning the older dataset.
4. **HostID & Stale `/etc/zfs/zpool.cache` Early-Boot Failure**:
   On Linux, ZFS records the 32-bit host identity from **`/etc/hostid`** (`zgenhostid`) inside pool labels at `zpool import`. If you generate a fresh OS BE image without copying the running host's `/etc/hostid` and updated `/etc/zfs/zpool.cache` into the staged rootfs, Stage-2 initramfs refuses to import `zroot` without `-f` (`pool was previously in use from another system`), dropping straight to an emergency shell! Similarly, `zfs-mount-generator` caches dataset mount lists under `/etc/zfs/zfs-list.cache/<pool>`—keep that cache updated or rely on ZED (`zed`) hooks so newly created persistent datasets mount at boot.
5. **Native ZFS Encryption (`aes-256-gcm`) Key Handoff Across `kexec`**:
   Encrypted root pools store keys in kernel memory, which **disappears across `kexec_file_load(2)`** unless explicitly passed to Stage-2! Setting `org.zfsbootmenu:keysource=/zroot/keystore` lets ZBM unlock the pool once in Stage-1 (via TPM2 Clevis/PCR unlock, local console, or early Dropbear SSH), locate the cached keyfile, and inject it into the Stage-2 initramfs `cpio` archive in memory so Stage-2 unlocks `zroot` unattended without prompting twice. Note the security trade-off: the key temporarily resides in the Stage-2 initramfs RAM buffer during the `kexec` transition, so keep `zroot` Stage-2 swap encrypted or disabled and lock down `/boot` / `initrd` permissions (`0600` inside root-owned initramfs).

---

## 3. Inside Linux `kexec_file_load(2)`: Secure Boot Lockdown, Kernel Signatures, TPM2 PCR Trust Gaps, and Hardware DMA Quiescence

When ZFSBootMenu boots a chosen Boot Environment, it does **not** jump back through BIOS/UEFI POST. Instead, it invokes Linux's **`kexec_file_load(2)`** syscall followed by `reboot(LINUX_REBOOT_CMD_KEXEC)` (`0x45584543`).

Understanding why **`kexec_file_load(2)`** (syscall number `320` on `x86_64`) replaced legacy `kexec_load(2)` is critical for kernel security:
- **Legacy `kexec_load(2)`** takes raw userspace memory segments (`struct kexec_segment *segments` in `<linux/kexec.h>`): userspace constructs page tables, ELF headers, and binary payloads itself and asks the kernel to jump to an arbitrary physical address. Under **`CONFIG_LOCKDOWN_INTEGRITY`** or UEFI Secure Boot, **`kexec_load(2)` is unconditionally rejected with `-EPERM`** because it trivially executes unsigned Ring-0 payloads!
- **`kexec_file_load(int kernel_fd, int initrd_fd, unsigned long cmdline_len, const char *cmdline, unsigned long flags)`** pushes image parsing and cryptographic verification **into the running Stage-1 kernel**:
  - The Stage-1 kernel reads the `PE/COFF` bzImage (or `Image` on `arm64`) directly via `kernel_fd`, verifies its **Authenticode / PKCS#7 signature** against `.builtin_trusted_keys`, `.secondary_trusted_keys`, and `.platform` (UEFI MokList/db) when `CONFIG_KEXEC_SIG=y` and `CONFIG_KEXEC_SIG_FORCE=y` are enabled, and rejects tampered target BE kernels before transition.
  - Notice what `<linux/kexec.h>` exposes for `flags`: `KEXEC_FILE_UNLOAD` (`0x01`), `KEXEC_FILE_ON_CRASH` (`0x02`), `KEXEC_FILE_NO_INITRAMFS` (`0x04`), and `KEXEC_FILE_DEBUG` (`0x08`). (There is no `KEXEC_FILE_FORCE_DTB` flag — `force_dtb` is only an internal `bool` in the kernel's `struct kimage`, not a userspace flag.)

### Three Critical `kexec` Security & Hardware Invariants

1. **The TPM2 PCR Sealing Trap Across `kexec`**:
   UEFI firmware measures `vmlinuz.efi` into **TPM2 PCR 4** (and Secure Boot policy into **PCR 7**) before calling `ExitBootServices()`. When Stage-1 ZBM calls `kexec_file_load(2)` to launch Stage-2's kernel, UEFI firmware **is never re-invoked**—meaning PCR 4 and PCR 7 still hold Stage-1's measurements, **not** Stage-2's kernel hash!
   - If you seal a LUKS/ZFS disk encryption key solely to **PCR 4 + PCR 7**, Stage-1 ZBM unlocks the disk cleanly, passes the key in memory, and locks Stage-2 down—**but** a compromised Stage-2 kernel image inside an unauthenticated root dataset would inherit that unlock unless `CONFIG_KEXEC_SIG_FORCE=y` (or kernel IMA measurement extending PCR 10) enforces signature verification on the Stage-2 kernel before `kexec`!
   - **Rule**: Never enable `kexec` alongside Secure Boot / TPM2 sealing without `CONFIG_KEXEC_SIG_FORCE=y` (and stripping untrusted signing keys from MOK), and extend a dedicated PCR (or cap key disclosure in Stage-1) before `kexec` executes.
2. **The One-Way Runtime Latch (`kernel.kexec_load_disabled = 1`)**:
   Once Stage-2 enters the production OS, leaving `kexec_file_load(2)` enabled lets any future root compromise load a signed older vulnerable kernel at runtime and bypass post-boot runtime state. Writing `1` to **`/proc/sys/kernel/kexec_load_disabled`** is a **permanent one-way kernel latch**: its sysctl entry uses `proc_dointvec_minmax` with both bounds clamped to `1` (`extra1 = extra2 = SYSCTL_ONE` — the kernel's own comment reads *"only handle a transition from default '0' to '1'"*), so once set to `1`, even `CAP_SYS_BOOT` / real UID `0` **cannot reset it back to `0`** until a cold hardware reset! (If your fleet uses `kdump` crash kernels, note that `kexec_load_disabled=1` blocks loading a crash kernel *after* the latch—so load your `kdump` kernel first inside early boot, then write `1` to `kexec_load_disabled`!).
3. **Bare-Metal PCIe DMA Quiescence & Watchdog Continuity**:
   Unlike a cold PCIe bus reset, `kexec` relies on every Stage-1 Linux device driver cleanly implementing `.shutdown()` to halt NIC RX rings, NVMe queues, and HBA DMA descriptors before relocating pages. Keep Stage-1 ZBM's `initramfs` **minimal** (storage + basic console/NIC drivers only—no GPU drivers, Wi-Fi blobs, or InfiniBand RDMA modules loaded in Stage-1!), and verify `iommu=pt` / `intel_iommu=on` / `amd_iommu=on` so rogue in-flight DMA cannot scribble across Stage-2 kernel memory.

### Compile-Tested Stage-2 Guard & Watchdog Controller (`boot_guard_ctl.c`)

Here is a self-contained C utility (`gcc -Wall -Wextra -Werror -O2`) demonstrating four kernel interfaces every automated BE guard relies on: parsing **`/proc/self/mountinfo`** safely past optional fields to discover the true `/` `fstype` and `mount_source`, inspecting **`/proc/sys/kernel/random/boot_id`** and **`/sys/kernel/security/lockdown`**, enforcing the one-way **`kexec_load_disabled=1`** latch, and driving **`/dev/watchdog0`** via `<linux/watchdog.h>` (`WDIOC_SETTIMEOUT`, `WDIOC_KEEPALIVE`, and explicit `'V'` magic-close disarm *only* upon verified Stage-2 commit):

```c
// boot_guard_ctl.c — Stage-2 Linux Boot Environment Guard, Mountinfo Inspector & HW Watchdog Controller
// Build: gcc -Wall -Wextra -Werror -O2 boot_guard_ctl.c -o boot_guard_ctl
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/watchdog.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

static int read_trimmed_file(const char *path, char *buf, size_t len) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        return -errno;
    }
    ssize_t n = read(fd, buf, len - 1);
    int saved = errno;
    close(fd);
    if (n < 0) {
        return -saved;
    }
    buf[n] = '\0';
    while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r' || buf[n - 1] == ' ')) {
        buf[--n] = '\0';
    }
    return 0;
}

// Parse /proc/self/mountinfo safely:
// Columns: mount_id parent_id major:minor root mount_point options [optional_fields...] - fstype mount_source super_options
static int find_root_mount(char *fstype, size_t fstype_sz, char *source, size_t source_sz) {
    FILE *fp = fopen("/proc/self/mountinfo", "re");
    if (!fp) {
        return -errno;
    }

    char line[4096];
    int rc = -ENOENT;
    while (fgets(line, sizeof(line), fp) != NULL) {
        char *saveptr = NULL;
        char *cols[128];
        int n = 0;

        for (char *tok = strtok_r(line, " \t\n", &saveptr);
             tok != NULL && n < 128;
             tok = strtok_r(NULL, " \t\n", &saveptr)) {
            cols[n++] = tok;
        }
        if (n < 9) {
            continue;
        }

        // Field 4 (0-indexed) is mount_point.
        if (strcmp(cols[4], "/") != 0) {
            continue;
        }

        // Skip zero or more optional fields (shared:N, master:N, etc.) until literal "-".
        int dash = -1;
        for (int i = 6; i < n; i++) {
            if (strcmp(cols[i], "-") == 0) {
                dash = i;
                break;
            }
        }
        if (dash < 0 || dash + 2 >= n) {
            continue;
        }

        snprintf(fstype, fstype_sz, "%.*s", (int)(fstype_sz - 1), cols[dash + 1]);
        snprintf(source, source_sz, "%.*s", (int)(source_sz - 1), cols[dash + 2]);
        rc = 0;
        break;
    }

    fclose(fp);
    return rc;
}

static int parse_lockdown_mode(char *out, size_t out_sz) {
    char raw[256];
    int rc = read_trimmed_file("/sys/kernel/security/lockdown", raw, sizeof(raw));
    if (rc < 0) {
        snprintf(out, out_sz, "unavailable(%s)", strerror(-rc));
        return rc;
    }
    char *lbr = strchr(raw, '[');
    char *rbr = lbr ? strchr(lbr + 1, ']') : NULL;
    if (lbr && rbr && rbr > lbr + 1) {
        size_t len = (size_t)(rbr - (lbr + 1));
        if (len >= out_sz) {
            len = out_sz - 1;
        }
        memcpy(out, lbr + 1, len);
        out[len] = '\0';
        return 0;
    }
    snprintf(out, out_sz, "%.*s", (int)(out_sz - 1), raw);
    return 0;
}

static int inspect_host(void) {
    char boot_id[128] = "unknown";
    char kexec_disabled[32] = "unknown";
    char lockdown[64] = "unknown";
    char root_fstype[64] = "unknown";
    char root_source[256] = "unknown";

    (void)read_trimmed_file("/proc/sys/kernel/random/boot_id", boot_id, sizeof(boot_id));
    (void)read_trimmed_file("/proc/sys/kernel/kexec_load_disabled", kexec_disabled, sizeof(kexec_disabled));
    (void)parse_lockdown_mode(lockdown, sizeof(lockdown));
    int mrc = find_root_mount(root_fstype, sizeof(root_fstype), root_source, sizeof(root_source));

    printf("boot_id=%s\n", boot_id);
    printf("kexec_load_disabled=%s\n", kexec_disabled);
    printf("lockdown=%s\n", lockdown);
    if (mrc == 0) {
        printf("root_fstype=%s\n", root_fstype);
        printf("root_source=%s\n", root_source);
    } else {
        printf("root_mount_error=%s\n", strerror(-mrc));
        return 1;
    }
    return 0;
}

static int arm_watchdog(const char *dev, int timeout_sec) {
    int fd = open(dev, O_WRONLY | O_CLOEXEC);
    if (fd < 0) {
        fprintf(stderr, "open(%s): %s\n", dev, strerror(errno));
        return 1;
    }

    struct watchdog_info ident;
    memset(&ident, 0, sizeof(ident));
    if (ioctl(fd, WDIOC_GETSUPPORT, &ident) < 0) {
        fprintf(stderr, "WDIOC_GETSUPPORT failed: %s\n", strerror(errno));
        close(fd);
        return 1;
    }

    int actual_timeout = timeout_sec;
    if (ioctl(fd, WDIOC_SETTIMEOUT, &actual_timeout) < 0) {
        fprintf(stderr, "WDIOC_SETTIMEOUT(%d) failed: %s\n", timeout_sec, strerror(errno));
        close(fd);
        return 1;
    }

    if (ioctl(fd, WDIOC_KEEPALIVE, 0) < 0) {
        fprintf(stderr, "WDIOC_KEEPALIVE failed: %s\n", strerror(errno));
        close(fd);
        return 1;
    }

    // Intentionally omit writing 'V' when WDIOF_MAGICCLOSE is active:
    // if Stage-2 hangs or panics before explicit commit, the hardware timer resets the box.
    printf("watchdog_armed identity=\"%s\" options=0x%x timeout=%ds magicclose=%s\n",
           (const char *)ident.identity,
           ident.options,
           actual_timeout,
           (ident.options & WDIOF_MAGICCLOSE) ? "supported" : "not-advertised");

    close(fd);
    return 0;
}

static int commit_disarm_watchdog(const char *dev) {
    int fd = open(dev, O_WRONLY | O_CLOEXEC);
    if (fd < 0) {
        fprintf(stderr, "open(%s): %s\n", dev, strerror(errno));
        return 1;
    }

    const char magic = 'V';
    if (write(fd, &magic, 1) != 1) {
        fprintf(stderr, "magic close write('V') failed: %s\n", strerror(errno));
        close(fd);
        return 1;
    }
    close(fd);
    printf("watchdog_disarmed=magic_close\n");
    return 0;
}

static int lock_kexec_latch(void) {
    int fd = open("/proc/sys/kernel/kexec_load_disabled", O_WRONLY | O_CLOEXEC);
    if (fd < 0) {
        fprintf(stderr, "open(kexec_load_disabled): %s\n", strerror(errno));
        return 1;
    }
    const char one[] = "1\n";
    ssize_t w = write(fd, one, sizeof(one) - 1);
    int saved = errno;
    close(fd);
    if (w != (ssize_t)(sizeof(one) - 1)) {
        fprintf(stderr, "write(kexec_load_disabled=1): %s\n", strerror(saved));
        return 1;
    }
    printf("kexec_load_disabled=1\n");
    return 0;
}

int main(int argc, char **argv) {
    if (argc >= 2 && strcmp(argv[1], "--inspect") == 0) {
        return inspect_host();
    }
    if (argc == 3 && strcmp(argv[1], "--arm-watchdog") == 0) {
        int sec = atoi(argv[2]);
        if (sec <= 0 || sec > 3600) {
            fprintf(stderr, "timeout must be 1..3600 seconds\n");
            return 2;
        }
        return arm_watchdog("/dev/watchdog0", sec);
    }
    if (argc == 2 && strcmp(argv[1], "--commit-disarm") == 0) {
        return commit_disarm_watchdog("/dev/watchdog0");
    }
    if (argc == 2 && strcmp(argv[1], "--lock-kexec") == 0) {
        return lock_kexec_latch();
    }

    fprintf(stderr,
            "Usage: %s --inspect | --arm-watchdog <sec> | --commit-disarm | --lock-kexec\n",
            argv[0]);
    return 2;
}
```

Compiled with `gcc -Wall -Wextra -Werror -O2` and executed on Linux `7.2.15`, `--inspect` confirms kernel telemetry and `mountinfo` extraction immediately:

```text
$ ./boot_guard_ctl --inspect
boot_id=0194b1a2-7c3e-4d5f-8a1b-9c2d3e4f5a60   # representative host boot UUID
kexec_load_disabled=0
lockdown=none
root_fstype=zfs
root_source=zroot/ROOT/os-1.1
```

Watch the subtle hardware watchdog trap in `arm_watchdog()`: on Linux, drivers advertising `WDIOF_MAGICCLOSE` stop counting *only* when userspace writes `'V'` prior to `close(fd)`; drivers loaded without the `nowayout=1` module parameter that lack `WDIOF_MAGICCLOSE` stop on *any* `close(fd)` — and there is no `WDIOF_NOWAYOUT` flag in `<linux/watchdog.h>` at all, `nowayout` is purely a watchdog-core module parameter. When arming a hardware watchdog (`iTCO_wdt`, `sp5100_tco`, `ipmi_watchdog`) inside Stage-1 or early Stage-2, either set `nowayout=1` module parameter or keep a tiny daemon pinging `WDIOC_KEEPALIVE` until the health gate commits—so an early crash guarantees a cold reboot back into ZFSBootMenu!

---

## 4. Autonomous Zero-IPMI Boot-Watchdog Rollback (`setup.d` Hook, Atomic BE Staging, and Stage-2 Health Commit)

ZFSBootMenu executes user hook scripts embedded inside its Stage-1 initramfs at five clean lifecycle phases — all five installed from the hook root (`/etc/zfsbootmenu/hooks/<stage>.d`) when `generate-zbm` builds the image; `config.yaml` controls image generation, not hook wiring:
- `early-setup.d`: runs before pool import (branding, kernel module params, network setup).
- `setup.d`: runs **after** pool discovery (`zpool import -N -o readonly=on`) and **before** ZBM chooses the default BE and invokes `kexec`.
- `load-key.d`: runs before ZBM attempts to unlock encrypted datasets (key loading, TPM2/Dropbear unlock).
- `boot-sel.d`: runs after a boot environment is selected, before its kernel is loaded via `kexec` (per-BE final arbitration).
- `teardown.d`: runs immediately before `kexec` transfers control to Stage-2.

> **Trap — the man page lies about the countdown.** The `zfsbootmenu(7)` man page (v2.2.2 and v3.1.0) warns that setup hooks "will not be run if the countdown timer expires (or was set to zero) and the default boot environment is automatically selected." Read against the 3.1.0 source, that sentence is stale: `zfsbootmenu/bin/zfsbootmenu` runs the setup hooks unconditionally at line 76, *before* the menu loop and its countdown (`draw_be`) ever start — so on a headless host with `zbm.timeout=5`, the rollback hook below runs on every boot, countdown expiry included. Trust the code here, not the docs; on an older ZBM, verify the hook order in your own image before relying on it.

Embedding an autonomous rollback state machine inside **`/etc/zfsbootmenu/hooks/setup.d/20-boot-watchdog-rollback.sh`** gives you zero-IPMI self-healing for *both* kernel panics and broken userspace services:

```text
+-----------------------------------------------------------------------------------+
|                FOUR-STATE AUTONOMOUS ZFSBOOTMENU ROLLBACK FSM                     |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|   [ STABLE: boot_pending="-", bootfs=BE-A ]                                       |
|      ├── Normal boot: `setup.d` sees `boot_pending == "-"`                        |
|      │                ──► ZERO `zpool import RW`! Pool stays strictly `readonly`. |
|      │                                                                            |
|      ▼ (Operator / Agent runs `stage-zfs-be.sh BE-B`)                              |
|   [ STAGED: boot_fallback=BE-A, boot_pending=BE-B, tries=0, bootfs=BE-B ]         |
|      │                                                                            |
|      ▼ (Reboot -> UEFI -> ZBM UKI -> `setup.d`)                                   |
|   [ TRIAL_BOOT: tries++ (1..2 <= max_tries=2), arm /dev/watchdog0, kexec BE-B ]   |
|      ├── Kernel panic / initramfs hang ──► HW Watchdog resets machine!            |
|      ├── Stage-2 service health fails  ──► `be-health-commit` calls `reboot -f`!  |
|      │                                                                            |
|      ├──► When `setup.d` sees `tries > max_tries`:                                |
|      │       [ AUTO_ROLLBACK ]: `zpool set bootfs=BE-A zroot`                     |
|      │                          `boot_last_failed=BE-B`, `boot_pending="-"`       |
|      │                          ZBM immediately kexecs proven BE-A!               |
|      │                                                                            |
|      └──► When Stage-2 `be-health-commit.service` passes all checks:              |
|              [ COMMITTED ]: clears `boot_pending="-"`, `boot_tries=0`,            |
|                             latches `kexec_load_disabled=1`, writes `'V'` to WDT. |
+-----------------------------------------------------------------------------------+
```

Notice the **critical zero-write steady-state invariant**: in ZFSBootMenu, pools are deliberately imported **`-N -o readonly=on`** during Stage-1 so a failing host never dirties `zpool` labels or `uberblock` transactions unnecessarily. Our `setup.d` hook reads `com.example:boot_pending` **while the pool is still read-only**. On 99.9% of reboots (`boot_pending == "-"`), it exits `0` immediately with **zero RW pool imports**. Only during an active staged trial does it briefly re-import read-write (`zpool import -f -N`), update the attempt counter (or execute rollback), `zpool sync`, and restore clean `readonly=on` pool state via an `EXIT` trap before `kexec`!

![Naive GRUB2 Split-Boot Failure vs. ZFSBootMenu Autonomous Watchdog Rollback FSM](/images/zbm-autonomous-rollback-fsm.jpg)
*Figure 2: Comparing naive in-place/split-boot upgrades (where feature skew or module drift strands remote servers permanently) against ZFSBootMenu's `setup.d` trial counter and autonomous rollback back to `BE-A`.*

### 4.1 ZFSBootMenu `config.yaml` & `setup.d` Pre-`kexec` Rollback Hook

Configure `/etc/zfsbootmenu/config.yaml` so `generate-zbm` builds the UKI at `/boot/efi/EFI/ZBM/vmlinuz.efi` (ZBM itself keeps host pools read-only by default — see the zero-write fast path below):

```yaml
# /etc/zfsbootmenu/config.yaml
Global:
  ManageImages: true
  BootMountPoint: /boot/efi
  DracutConfDir: /etc/zfsbootmenu/dracut.conf.d
Components:
  Enabled: false
EFI:
  ImageDir: /boot/efi/EFI/ZBM
  Versions: false
  Enabled: true
Kernel:
  CommandLine: ro quiet loglevel=4 zbm.timeout=5
```

Hook wiring lives outside this file: `generate-zbm` installs every executable under the hook root `/etc/zfsbootmenu/hooks/{early-setup,setup,load-key,boot-sel,teardown}.d` into the image automatically. There is no `HooksDir` or `TeardownHooksDir` key in current `generate-zbm` — an unknown key is silently ignored — and `Global.PreHooksDir` is a *generate-time* hook directory (scripts `generate-zbm` itself executes after mounting the ESP), not the `early-setup.d` boot-hook directory, so never point it at your boot hooks or they will execute on the build host during image generation. (mkinitcpio users instead set `Global.InitCPIO: true` plus `InitCPIOConfig`; the dracut `DracutConfDir` above is ignored in that mode.)

And the production `setup.d` hook itself (validated by `bash -n` and exercised across clean boot, trial attempts `1..2`, and autonomous rollback on attempt `3` under mocked `zpool`/`zfs` state transitions):

```bash
#!/bin/bash
# /etc/zfsbootmenu/hooks/setup.d/20-boot-watchdog-rollback.sh
# Runs inside Stage-1 ZFSBootMenu after pool discovery and BEFORE kexec selection.
#
# Invariants:
#   1. Zero-write fast path: when boot_pending is unset ("-"), never re-import RW.
#   2. Autonomous rollback: when boot_tries exceeds boot_max_tries, flip bootfs
#      back to boot_fallback, clear boot_pending, record boot_last_failed, and export.
#   3. Bounded trial boot: increment boot_tries and arm hardware watchdog before kexec.

set -euo pipefail

POOL="${ZBM_POOL:-zroot}"
ROOT_PREFIX="${ZBM_ROOT_PREFIX:-${POOL}/ROOT}"
PENDING_PROP="com.example:boot_pending"
FALLBACK_PROP="com.example:boot_fallback"
TRIES_PROP="com.example:boot_tries"
MAX_TRIES_PROP="com.example:boot_max_tries"
FAILED_PROP="com.example:boot_last_failed"
WDT_TIMEOUT="${ZBM_WDT_TIMEOUT:-180}"

log() {
  echo "[zbm-watchdog] $*" >&2
}

get_prop() {
  local ds="$1" prop="$2" val
  val="$(zfs get -H -o value "$prop" "$ds" 2>/dev/null || true)"
  if [[ -z "$val" || "$val" == "-" || "$val" == "none" ]]; then
    echo ""
  else
    echo "$val"
  fi
}

# If pool is not yet imported by ZBM, nothing for this hook to arbitrate.
if ! zpool list -H -o name "$POOL" >/dev/null 2>&1; then
  exit 0
fi

PENDING="$(get_prop "$ROOT_PREFIX" "$PENDING_PROP")"
if [[ -z "$PENDING" ]]; then
  # Clean production boot: stay strictly read-only until Stage-2 pivots.
  exit 0
fi

FALLBACK="$(get_prop "$ROOT_PREFIX" "$FALLBACK_PROP")"
TRIES_RAW="$(get_prop "$ROOT_PREFIX" "$TRIES_PROP")"
MAX_RAW="$(get_prop "$ROOT_PREFIX" "$MAX_TRIES_PROP")"

TRIES=0
MAX_TRIES=2
[[ "$TRIES_RAW" =~ ^[0-9]+$ ]] && TRIES="$TRIES_RAW"
[[ "$MAX_RAW" =~ ^[0-9]+$ ]] && MAX_TRIES="$MAX_RAW"

if [[ -z "$FALLBACK" ]]; then
  log "WARNING: $PENDING_PROP='$PENDING' has empty $FALLBACK_PROP; skipping mutation."
  exit 0
fi

# Verify fallback dataset actually exists before ever committing to it.
if ! zfs list -H -o name "$FALLBACK" >/dev/null 2>&1; then
  log "ERROR: fallback dataset '$FALLBACK' not found; refusing to flip bootfs."
  exit 0
fi

log "Trial state detected: pending=$PENDING fallback=$FALLBACK tries=$TRIES/$MAX_TRIES"

# Re-import RW strictly without mounting datasets (-N) and restore RO state on exit.
reimported_rw=0
cleanup() {
  if [[ "$reimported_rw" -eq 1 ]]; then
    zpool sync "$POOL" >/dev/null 2>&1 || true
    zpool export "$POOL" >/dev/null 2>&1 || true
    zpool import -N -o readonly=on "$POOL" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

zpool export "$POOL"
zpool import -f -N "$POOL"
reimported_rw=1

NEXT_TRIES=$((TRIES + 1))

if (( NEXT_TRIES > MAX_TRIES )); then
  log "CRITICAL: $PENDING failed after $TRIES attempts; rolling bootfs back to $FALLBACK"
  zpool set "bootfs=${FALLBACK}" "$POOL"
  zfs set "${FAILED_PROP}=${PENDING}" "$ROOT_PREFIX"
  zfs set "${PENDING_PROP}=-" "$ROOT_PREFIX"
  zfs set "${TRIES_PROP}=0" "$ROOT_PREFIX"
  log "Rollback complete: bootfs=$(zpool get -H -o value bootfs "$POOL")"
  exit 0
fi

# Still within trial budget: persist incremented attempt counter before kexec.
zfs set "${TRIES_PROP}=${NEXT_TRIES}" "$ROOT_PREFIX"

# Arm hardware watchdog if supported inside Stage-1 initramfs.
if [[ -c /dev/watchdog0 ]] && command -v wdctl >/dev/null 2>&1; then
  if wdctl -s "$WDT_TIMEOUT" /dev/watchdog0 >/dev/null 2>&1; then
    log "Armed /dev/watchdog0 for ${WDT_TIMEOUT}s trial window (attempt ${NEXT_TRIES}/${MAX_TRIES})."
  fi
fi

log "Proceeding to kexec trial attempt ${NEXT_TRIES}/${MAX_TRIES} for $PENDING"
```

Note one important operational detail: if your Stage-1 ZBM image is generated inside an initramfs environment that relies on `dracut` (`install_items`), remember to include `/etc/zfsbootmenu/hooks/setup.d/20-boot-watchdog-rollback.sh` (and `wdctl` if arming `/dev/watchdog0` in Stage-1) in your ZBM image build and re-run `generate-zbm` whenever updating hooks! Also avoid putting `-o readonly=on` assumptions in your hook if ZBM is booted with `zbm.import_policy=hostid` and `rw`—`zpool export` + `zpool import -f -N` handles both cleanly.

### 4.2 Atomic A/B Rootfs Stager (`stage-zfs-be.sh`)

Staging a new rootfs into `zroot/ROOT/<new-be>` must fail closed on partial extraction, verify matching `vmlinuz-*` + `initramfs`/`initrd` + `/lib/modules/<kver>`, copy `/etc/hostid`, `/etc/machine-id`, and `/etc/zfs/zpool.cache`, and flip `zpool set bootfs` **only as the final atomic step**:

```bash
#!/bin/bash
# stage-zfs-be.sh — Atomic A/B ZFS Boot Environment Staging & Transaction Arming
set -euo pipefail

POOL="${ZFS_POOL:-zroot}"
ROOT_PREFIX="${POOL}/ROOT"
NEW_BE_NAME="${1:?usage: $0 <new-be-name> <rootfs-tar-or-dir>}"
ROOTFS_SRC="${2:?usage: $0 <new-be-name> <rootfs-tar-or-dir>}"
NEW_BE="${ROOT_PREFIX}/${NEW_BE_NAME}"
PENDING_PROP="com.example:boot_pending"
FALLBACK_PROP="com.example:boot_fallback"
TRIES_PROP="com.example:boot_tries"
MAX_TRIES_PROP="com.example:boot_max_tries"

ACTIVE_BE="$(findmnt -n -o SOURCE /)"
PREV_BOOTFS="$(zpool get -H -o value bootfs "$POOL")"
STAGE_MNT="$(mktemp -d /run/be-stage.XXXXXX)"
BE_CREATED=0
ARMED=0

rollback_on_error() {
  local rc=$?
  if [[ "$rc" -ne 0 ]]; then
    echo "[stage-be] ERROR (exit $rc): cleaning partial stage..." >&2
    if [[ "$ARMED" -eq 1 ]]; then
      zpool set "bootfs=${PREV_BOOTFS}" "$POOL" >/dev/null 2>&1 || true
      zfs set "${PENDING_PROP}=-" "$ROOT_PREFIX" >/dev/null 2>&1 || true
      zfs set "${TRIES_PROP}=0" "$ROOT_PREFIX" >/dev/null 2>&1 || true
    fi
    umount -R "$STAGE_MNT" >/dev/null 2>&1 || true
    if [[ "$BE_CREATED" -eq 1 ]]; then
      zfs destroy -r "$NEW_BE" >/dev/null 2>&1 || true
    fi
  fi
  rmdir "$STAGE_MNT" >/dev/null 2>&1 || true
  exit "$rc"
}
trap rollback_on_error EXIT

if [[ "$ACTIVE_BE" != "${ROOT_PREFIX}/"* ]]; then
  echo "[stage-be] FATAL: active / ('$ACTIVE_BE') is not under '$ROOT_PREFIX'" >&2
  exit 1
fi
if zfs list -H -o name "$NEW_BE" >/dev/null 2>&1; then
  echo "[stage-be] FATAL: target BE '$NEW_BE' already exists" >&2
  exit 1
fi

# 1. Record an immutable pre-upgrade snapshot of the currently running BE.
PRE_SNAP="${ACTIVE_BE}@pre-${NEW_BE_NAME}-$(date -u +%Y%m%dT%H%M%SZ)"
zfs snapshot "$PRE_SNAP"

# 2. Create an independent OS dataset (canmount=noauto prevents mount collision!).
zfs create -o canmount=noauto -o mountpoint=/ "$NEW_BE"
BE_CREATED=1
mount -t zfs "$NEW_BE" "$STAGE_MNT"

# 3. Extract or sync immutable OS rootfs into the new BE.
if [[ -d "$ROOTFS_SRC" ]]; then
  rsync -aHAX --numeric-ids --delete "$ROOTFS_SRC"/ "$STAGE_MNT"/
else
  tar --xattrs --xattrs-include='*' --numeric-ids -xpf "$ROOTFS_SRC" -C "$STAGE_MNT"
fi

# 4. Preserve host identity and pool topology inside the staged BE.
for f in /etc/hostid /etc/machine-id /etc/zfs/zpool.cache; do
  if [[ -e "$f" ]]; then
    install -d -m 0755 "${STAGE_MNT}$(dirname "$f")"
    cp -a "$f" "${STAGE_MNT}${f}"
  fi
done

# 5. Fail-closed artifact check: kernel, initramfs, and matching /lib/modules must exist.
shopt -s nullglob
kver=""
for vml in "${STAGE_MNT}"/boot/vmlinuz-*; do
  cand="${vml##*/vmlinuz-}"
  if [[ -f "${STAGE_MNT}/boot/initrd.img-${cand}" || -f "${STAGE_MNT}/boot/initramfs-${cand}.img" ]]; then
    if [[ -d "${STAGE_MNT}/lib/modules/${cand}" ]]; then
      kver="$cand"
      break
    fi
  fi
done
shopt -u nullglob

if [[ -z "$kver" ]]; then
  echo "[stage-be] FATAL: missing consistent kernel + initramfs + /lib/modules in $NEW_BE" >&2
  exit 1
fi
echo "[stage-be] Verified kernel+initramfs+modules for $kver in $NEW_BE"

umount "$STAGE_MNT"

# 6. Arm the autonomous rollback state machine BEFORE flipping bootfs.
zfs set "${FALLBACK_PROP}=${ACTIVE_BE}" "$ROOT_PREFIX"
zfs set "${PENDING_PROP}=${NEW_BE}" "$ROOT_PREFIX"
zfs set "${TRIES_PROP}=0" "$ROOT_PREFIX"
zfs set "${MAX_TRIES_PROP}=2" "$ROOT_PREFIX"
zfs set org.zfsbootmenu:active=on "$NEW_BE"

# 7. Single atomic metadata pointer flip.
zpool set "bootfs=${NEW_BE}" "$POOL"
ARMED=1
zpool sync "$POOL"

echo "[stage-be] Staged & armed: active=$ACTIVE_BE fallback=$ACTIVE_BE pending=$NEW_BE"
```

### 4.3 Stage-2 Post-Boot Health Gate & Watchdog Commit Daemon

Inside the newly booted Stage-2 OS, `be-health-commit.service` executes **after** `zfs-mount.service` and network/control-plane targets settle. It latches `kexec_load_disabled=1`, verifies required services and `/var/lib` mount health, clears `com.example:boot_pending`, and sends `'V'` magic-close to `/dev/watchdog0`. If health fails before the deadline, it triggers an immediate reboot so Stage-1 ZBM takes over:

```ini
# /etc/systemd/system/be-health-commit.service
[Unit]
Description=Verify Stage-2 ZFS Boot Environment and Commit Watchdog State
After=zfs-mount.service network-online.target sshd.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/be-health-commit.sh
RemainAfterExit=yes
TimeoutStartSec=120

[Install]
WantedBy=multi-user.target
```

```bash
#!/bin/bash
# /usr/local/sbin/be-health-commit.sh — Stage-2 Post-Boot Health Gate & Watchdog Commit Daemon
set -euo pipefail

POOL="${ZFS_POOL:-zroot}"
ROOT_PREFIX="${POOL}/ROOT"
PENDING_PROP="com.example:boot_pending"
TRIES_PROP="com.example:boot_tries"
COMMITTED_PROP="com.example:boot_committed_at"
HEALTH_DEADLINE_SEC="${BE_HEALTH_DEADLINE:-90}"
REQUIRED_UNITS="${BE_REQUIRED_UNITS:-systemd-journald.service sshd.service}"

ACTIVE_BE="$(findmnt -n -o SOURCE /)"
PENDING="$(zfs get -H -o value "$PENDING_PROP" "$ROOT_PREFIX" 2>/dev/null || true)"
[[ "$PENDING" == "-" ]] && PENDING=""

# One-way runtime latch blocking unauthorized kexec after Stage-2 boots.
if [[ -w /proc/sys/kernel/kexec_load_disabled ]]; then
  echo 1 > /proc/sys/kernel/kexec_load_disabled
fi

if [[ -z "$PENDING" ]]; then
  echo "[be-commit] Normal steady-state boot ($ACTIVE_BE); no pending commit."
  exit 0
fi

if [[ "$ACTIVE_BE" != "$PENDING" ]]; then
  # Either ZBM already rolled back to fallback, or operator manually chose another BE.
  echo "[be-commit] Booted '$ACTIVE_BE' while pending was '$PENDING'; preserving current state."
  exit 0
fi

echo "[be-commit] Verifying trial Boot Environment '$ACTIVE_BE' (deadline ${HEALTH_DEADLINE_SEC}s)..."
deadline=$(( $(date +%s) + HEALTH_DEADLINE_SEC ))

health_ok() {
  for unit in $REQUIRED_UNITS; do
    systemctl is-active --quiet "$unit" || return 1
  done
  findmnt -n /var/lib >/dev/null 2>&1 || return 1
  return 0
}

while (( $(date +%s) < deadline )); do
  if health_ok; then
    zfs set "${COMMITTED_PROP}=$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$ACTIVE_BE"
    zfs set "${PENDING_PROP}=-" "$ROOT_PREFIX"
    zfs set "${TRIES_PROP}=0" "$ROOT_PREFIX"
    zpool sync "$POOL"

    if [[ -c /dev/watchdog0 ]] && command -v boot_guard_ctl >/dev/null 2>&1; then
      boot_guard_ctl --commit-disarm || true
    fi
    echo "[be-commit] Committed '$ACTIVE_BE'; rollback armed cleared."
    exit 0
  fi
  sleep 3
done

echo "[be-commit] FATAL: '$ACTIVE_BE' failed health gates before deadline; triggering autonomous rollback reboot!" >&2
systemctl reboot --force
```

---

## 5. `boot_id`-Verified Canary Fleet Orchestration, Race-Tested Go Verifier Harness, and Production Failure Matrix

Even with autonomous Stage-1 rollback in place, a classic distributed-systems bug ruins naive fleet rollout scripts: **the pre-shutdown SSH false positive**.

Suppose an orchestrator executes:

```bash
ssh "$NODE" 'sudo systemctl reboot'
sleep 25
ssh "$NODE" 'systemctl is-active my-daemon'  # <-- DANGEROUS!
```

What goes wrong in production?
1. On a busy node whose systemd shutdown sequence waits 30 seconds draining a storage daemon or container runtime, `ssh` at `T+25s` connects back to the **old pre-reboot kernel** right before it powers down—logging "upgrade succeeded!" seconds before the node reboots into a failure!
2. Conversely, if the node actually **rolled back autonomously** to `zroot/ROOT/os-1.0`, `systemctl is-active my-daemon` returns `active` on the old BE—so the orchestrator happily declares the fleet upgraded to `os-1.1` when the canary is still running `os-1.0`!

Eliminate both failure modes by pairing **strict pre/post `/proc/sys/kernel/random/boot_id` inequality** with **active `/` dataset verification (`findmnt -n -o SOURCE /`)** and **cleared `boot_pending`** on the canary node (`192.0.2.10`) before ever fanning out to wave nodes (`192.0.2.11..14`):

```bash
#!/bin/bash
# canary-rollout.sh — boot_id-Verified Canary Rollout Gate Before Parallel Fleet Fan-Out
set -euo pipefail

TARGET_BE="${1:?usage: $0 <target-be-dataset> <canary-ip> [wave-ip...]}"
CANARY_IP="${2:?usage: $0 <target-be-dataset> <canary-ip> [wave-ip...]}"
shift 2
WAVE_IPS=("$@")

POLL_TIMEOUT_SEC=240
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new)

verify_node_transition() {
  local host="$1" expected_be="$2"
  local old_boot_id next_bootfs deadline new_boot_id active_be pending

  old_boot_id="$(ssh "${SSH_OPTS[@]}" "$host" 'cat /proc/sys/kernel/random/boot_id')"
  next_bootfs="$(ssh "${SSH_OPTS[@]}" "$host" 'sudo -n zpool get -H -o value bootfs zroot')"

  if [[ "$next_bootfs" != "$expected_be" ]]; then
    echo "[$host] ABORT: zpool bootfs is '$next_bootfs', expected '$expected_be'" >&2
    return 1
  fi

  echo "[$host] Pre-reboot boot_id=$old_boot_id target=$expected_be — triggering reboot"
  ssh "${SSH_OPTS[@]}" "$host" 'sudo -n systemctl reboot' >/dev/null 2>&1 || true

  deadline=$(( $(date +%s) + POLL_TIMEOUT_SEC ))
  while (( $(date +%s) < deadline )); do
    new_boot_id="$(ssh "${SSH_OPTS[@]}" "$host" 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null || true)"
    if [[ -n "$new_boot_id" && "$new_boot_id" != "$old_boot_id" ]]; then
      active_be="$(ssh "${SSH_OPTS[@]}" "$host" 'findmnt -n -o SOURCE /' 2>/dev/null || true)"
      pending="$(ssh "${SSH_OPTS[@]}" "$host" 'zfs get -H -o value com.example:boot_pending zroot/ROOT' 2>/dev/null || true)"
      if [[ "$active_be" == "$expected_be" && ( "$pending" == "-" || -z "$pending" ) ]]; then
        echo "[$host] VERIFIED: new_boot_id=$new_boot_id active_be=$active_be"
        return 0
      fi
      if [[ "$active_be" != "$expected_be" && ( "$pending" == "-" || -z "$pending" ) ]]; then
        echo "[$host] ROLLBACK DETECTED: returned on fallback '$active_be' instead of '$expected_be'!" >&2
        return 1
      fi
    fi
    sleep 4
  done

  echo "[$host] TIMEOUT: host did not complete transition within ${POLL_TIMEOUT_SEC}s" >&2
  return 1
}

echo "=== Phase 1: Canary Gate ($CANARY_IP) ==="
if ! verify_node_transition "$CANARY_IP" "$TARGET_BE"; then
  echo "FATAL: Canary failed verification; halting fleet rollout." >&2
  exit 1
fi

echo "=== Phase 2: Parallel Wave (${#WAVE_IPS[@]} nodes) ==="
pids=()
for ip in "${WAVE_IPS[@]}"; do
  verify_node_transition "$ip" "$TARGET_BE" &
  pids+=("$!")
done

rc=0
for pid in "${pids[@]}"; do
  wait "$pid" || rc=1
done
exit "$rc"
```

### Race-Tested Go State-Machine & Clone-Promotion Verifier (`go test -race`)

When authoring fleet control planes in Go, encode your ZBM state transitions, zero-RW clean-boot invariant, clone promotion (`zfs promote`), and canary `boot_id` gates in deterministic unit tests before ever touching bare-metal hosts:

```go
// be_rollback_fsm.go
package zbmfsm

import (
	"errors"
	"fmt"
	"sync"
)

var (
	ErrDatasetNotFound   = errors.New("dataset not found")
	ErrHasDependentClone = errors.New("cannot destroy snapshot: snapshot has dependent clone (run zfs promote first)")
	ErrCanaryFailed      = errors.New("canary failed boot_id or active boot environment gate")
)

type BootEnvironment struct {
	Name            string
	CanMount        string // Must be "noauto" for zroot/ROOT/*
	MountPoint      string // Must be "/"
	OriginSnapshot  string // Non-empty if created via zfs clone
	HasConsistentOS bool
}

type PoolState struct {
	mu            sync.Mutex
	BootFS        string
	BootPending   string
	BootFallback  string
	BootTries     int
	MaxTries      int
	LastFailed    string
	RWImports     int
	WatchdogArmed bool
	KexecLocked   bool
	Datasets      map[string]*BootEnvironment
	Snapshots     map[string]bool
}

func NewPoolState(initialBE string) *PoolState {
	return &PoolState{
		BootFS:   initialBE,
		MaxTries: 2,
		Datasets: map[string]*BootEnvironment{
			initialBE: {
				Name:            initialBE,
				CanMount:        "noauto",
				MountPoint:      "/",
				HasConsistentOS: true,
			},
		},
		Snapshots: make(map[string]bool),
	}
}

func (p *PoolState) StageAndArm(newBE, originSnap string) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	if _, ok := p.Datasets[p.BootFS]; !ok {
		return fmt.Errorf("%w: %s", ErrDatasetNotFound, p.BootFS)
	}
	if originSnap != "" {
		p.Snapshots[originSnap] = true
	}

	p.Datasets[newBE] = &BootEnvironment{
		Name:            newBE,
		CanMount:        "noauto",
		MountPoint:      "/",
		OriginSnapshot:  originSnap,
		HasConsistentOS: true,
	}
	p.BootFallback = p.BootFS
	p.BootPending = newBE
	p.BootTries = 0
	p.BootFS = newBE
	return nil
}

// SetupDHook models ZFSBootMenu's pre-kexec setup.d watchdog evaluation.
func (p *PoolState) SetupDHook() (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	p.WatchdogArmed = false
	p.KexecLocked = false

	// Fast path: zero RW pool imports when no trial upgrade is pending.
	if p.BootPending == "" {
		return p.BootFS, nil
	}

	p.RWImports++
	p.BootTries++

	if p.BootTries > p.MaxTries {
		if _, ok := p.Datasets[p.BootFallback]; !ok {
			return "", fmt.Errorf("%w: %s", ErrDatasetNotFound, p.BootFallback)
		}
		p.LastFailed = p.BootPending
		p.BootFS = p.BootFallback
		p.BootPending = ""
		p.BootTries = 0
		return p.BootFS, nil
	}

	p.WatchdogArmed = true
	return p.BootPending, nil
}

// Stage2Boot models Stage-2 OS startup, health evaluation, kexec latch, and watchdog commit.
func (p *PoolState) Stage2Boot(bootedBE string, healthy bool) (committed bool) {
	p.mu.Lock()
	defer p.mu.Unlock()

	p.KexecLocked = true

	if p.BootPending == "" || bootedBE != p.BootPending {
		return false
	}
	if !healthy {
		return false
	}

	p.BootPending = ""
	p.BootTries = 0
	p.WatchdogArmed = false
	return true
}

func (p *PoolState) DestroySnapshot(snap string) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	if !p.Snapshots[snap] {
		return fmt.Errorf("%w: %s", ErrDatasetNotFound, snap)
	}
	for _, be := range p.Datasets {
		if be.OriginSnapshot == snap {
			return fmt.Errorf("%w: %s -> %s", ErrHasDependentClone, snap, be.Name)
		}
	}
	delete(p.Snapshots, snap)
	return nil
}

func (p *PoolState) PromoteClone(cloneBE, oldBE string) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	clone, ok := p.Datasets[cloneBE]
	if !ok {
		return fmt.Errorf("%w: %s", ErrDatasetNotFound, cloneBE)
	}
	old, ok := p.Datasets[oldBE]
	if !ok {
		return fmt.Errorf("%w: %s", ErrDatasetNotFound, oldBE)
	}
	if clone.OriginSnapshot == "" {
		return nil
	}
	snap := clone.OriginSnapshot
	clone.OriginSnapshot = ""
	old.OriginSnapshot = snap
	return nil
}
```

```go
// be_rollback_fsm_test.go — Verified cleanly under `go test -race -v -count=1 ./...`
package zbmfsm

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
)

func TestCleanBootZeroRWImports(t *testing.T) {
	p := NewPoolState("zroot/ROOT/os-1.0")
	selected, err := p.SetupDHook()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if selected != "zroot/ROOT/os-1.0" || p.RWImports != 0 {
		t.Fatalf("got selected=%q rw=%d, want os-1.0 and 0 RW imports", selected, p.RWImports)
	}
}

func TestHappyPathTrialAndCommit(t *testing.T) {
	p := NewPoolState("zroot/ROOT/os-1.0")
	if err := p.StageAndArm("zroot/ROOT/os-1.1", ""); err != nil {
		t.Fatal(err)
	}

	selected, err := p.SetupDHook()
	if err != nil {
		t.Fatal(err)
	}
	if selected != "zroot/ROOT/os-1.1" || !p.WatchdogArmed || p.RWImports != 1 {
		t.Fatalf("unexpected trial state: selected=%q armed=%v rw=%d", selected, p.WatchdogArmed, p.RWImports)
	}
	if !p.Stage2Boot(selected, true) {
		t.Fatal("expected Stage2Boot commit to return true")
	}
	if p.WatchdogArmed || p.BootPending != "" || p.BootTries != 0 || !p.KexecLocked {
		t.Fatalf("post-commit state invalid: %+v", p)
	}

	// Subsequent steady-state boot must skip RW import completely.
	selected, err = p.SetupDHook()
	if err != nil {
		t.Fatal(err)
	}
	if selected != "zroot/ROOT/os-1.1" || p.RWImports != 1 {
		t.Fatalf("expected zero additional RW imports, got selected=%q rw=%d", selected, p.RWImports)
	}
}

func TestPanicTriggersAutonomousRollback(t *testing.T) {
	p := NewPoolState("zroot/ROOT/os-1.0")
	if err := p.StageAndArm("zroot/ROOT/os-bad", ""); err != nil {
		t.Fatal(err)
	}

	for attempt := 1; attempt <= 2; attempt++ {
		selected, err := p.SetupDHook()
		if err != nil {
			t.Fatal(err)
		}
		if selected != "zroot/ROOT/os-bad" || p.BootTries != attempt {
			t.Fatalf("attempt %d: got selected=%q tries=%d", attempt, selected, p.BootTries)
		}
	}

	// Attempt 3: tries (3) > MaxTries (2) -> autonomous rollback to os-1.0.
	selected, err := p.SetupDHook()
	if err != nil {
		t.Fatal(err)
	}
	if selected != "zroot/ROOT/os-1.0" || p.BootFS != "zroot/ROOT/os-1.0" {
		t.Fatalf("expected rollback to os-1.0, got selected=%q bootfs=%q", selected, p.BootFS)
	}
	if p.LastFailed != "zroot/ROOT/os-bad" || p.BootPending != "" || p.BootTries != 0 {
		t.Fatalf("unexpected post-rollback metadata: %+v", p)
	}
}

func TestStage2HealthFailureTriggersRollback(t *testing.T) {
	p := NewPoolState("zroot/ROOT/os-1.0")
	if err := p.StageAndArm("zroot/ROOT/os-broken-svc", ""); err != nil {
		t.Fatal(err)
	}

	for i := 0; i < 2; i++ {
		selected, _ := p.SetupDHook()
		if committed := p.Stage2Boot(selected, false); committed {
			t.Fatal("unhealthy boot must not commit")
		}
		if !p.WatchdogArmed {
			t.Fatal("watchdog must remain armed on failed Stage-2 gate")
		}
	}

	selected, err := p.SetupDHook()
	if err != nil {
		t.Fatal(err)
	}
	if selected != "zroot/ROOT/os-1.0" {
		t.Fatalf("expected rollback to os-1.0 after repeated Stage-2 failures, got %q", selected)
	}
}

func TestClonePromotionRequiredBeforeOriginDestroy(t *testing.T) {
	p := NewPoolState("zroot/ROOT/os-1.0")
	snap := "zroot/ROOT/os-1.0@pre-1.1"
	if err := p.StageAndArm("zroot/ROOT/os-1.1", snap); err != nil {
		t.Fatal(err)
	}

	if err := p.DestroySnapshot(snap); !errors.Is(err, ErrHasDependentClone) {
		t.Fatalf("expected ErrHasDependentClone before promote, got %v", err)
	}
	if err := p.PromoteClone("zroot/ROOT/os-1.1", "zroot/ROOT/os-1.0"); err != nil {
		t.Fatal(err)
	}
	delete(p.Datasets, "zroot/ROOT/os-1.0")
	if err := p.DestroySnapshot(snap); err != nil {
		t.Fatalf("expected snapshot destroy to succeed after promote+prune, got %v", err)
	}
}

func TestCanaryBootIDGateBlocksFalsePositiveAndFansOut(t *testing.T) {
	type node struct {
		bootID   string
		activeBE string
		pending  string
	}
	verify := func(oldBootID string, n node, targetBE string) error {
		if n.bootID == "" || n.bootID == oldBootID {
			return ErrCanaryFailed
		}
		if n.activeBE != targetBE || n.pending != "" {
			return ErrCanaryFailed
		}
		return nil
	}

	stale := node{bootID: "uuid-old", activeBE: "zroot/ROOT/os-1.0", pending: "zroot/ROOT/os-1.1"}
	if err := verify("uuid-old", stale, "zroot/ROOT/os-1.1"); !errors.Is(err, ErrCanaryFailed) {
		t.Fatalf("expected stale boot_id to be rejected, got %v", err)
	}

	rolledBack := node{bootID: "uuid-new", activeBE: "zroot/ROOT/os-1.0", pending: ""}
	if err := verify("uuid-old", rolledBack, "zroot/ROOT/os-1.1"); !errors.Is(err, ErrCanaryFailed) {
		t.Fatalf("expected rollback on canary to halt wave, got %v", err)
	}

	canaryOK := node{bootID: "uuid-new", activeBE: "zroot/ROOT/os-1.1", pending: ""}
	var completed atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := verify("uuid-old", canaryOK, "zroot/ROOT/os-1.1"); err != nil {
				t.Errorf("wave verification failed: %v", err)
				return
			}
			completed.Add(1)
		}()
	}
	wg.Wait()
	if completed.Load() != 4 {
		t.Fatalf("completed=%d, want 4", completed.Load())
	}
}
```

### Live Linux, OpenZFS & ZFSBootMenu Diagnostics Cheatsheet

Before rebooting any remote bare-metal host—and immediately after a canary transition—inspect these exact kernel and pool states:

```bash
# 1. Verify active root dataset, pool bootfs pointer, and pending/fallback properties
findmnt -no SOURCE,FSTYPE,OPTIONS /
zpool get -H bootfs zroot
zfs list -o name,canmount,mountpoint,origin,used -r zroot/ROOT
zfs get -r -o name,property,value org.zfsbootmenu:commandline,com.example:boot_pending,com.example:boot_fallback,com.example:boot_tries,com.example:boot_last_failed zroot/ROOT

# 2. Verify UEFI boot order and presence of the ZFSBootMenu Unified Kernel Image
efibootmgr -v
ls -lh /boot/efi/EFI/ZBM/vmlinuz.efi

# 3. Inspect kernel kexec lock state, Secure Boot lockdown, hardware watchdog, and Stage-2 commit log
cat /proc/sys/kernel/random/boot_id
cat /proc/sys/kernel/kexec_load_disabled
cat /sys/kernel/security/lockdown
wdctl /dev/watchdog0
journalctl -u be-health-commit.service -b --no-pager
```

### Complete Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Kernel / ZFS Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **GRUB2 `unknown filesystem` Lockout** | Pool upgraded with `large_dnode`/`draid`/`block_cloning` — or `zstd` on GRUB 2.12 and older — unsupported by GRUB2 | Host drops to `grub rescue>` after `zpool upgrade` | Replace GRUB2 + split `bpool` with **ZFSBootMenu UKI** running upstream `zfs.ko` |
| **Split-`bpool` Kernel/Module Skew** | `rpool` rolled back without matching `bpool` kernel snapshot | Kernel boots without matching `/lib/modules/<kver>` ZFS/NIC drivers | Unify `/boot` inside `zroot/ROOT/<be>` and validate `vmlinuz` + `initramfs` + `/lib/modules` at stage time |
| **Shadowed `/` Mount Collision** | Multiple `zroot/ROOT/*` datasets set to `canmount=on` | `zfs mount -a` overwrites `/` or fails `zfs-mount.service` | Enforce **`canmount=noauto,mountpoint=/`** on all BE datasets; `canmount=off` on `zroot/ROOT` |
| **Stateful Data Rewind on Rollback** | `/var/lib` or `/var/log` kept inside root BE instead of child datasets | Rolling back OS rewinds etcd/DB/TLS certs or deletes boot logs | Isolate `zroot/var/lib`, `zroot/var/log`, `zroot/home` as independent persistent datasets |
| **Clone-Origin Cleanup Deadlock** | Old BE deleted after `zfs clone` without promoting active BE | `cannot destroy snapshot: snapshot has dependent clones` | Run **`zfs promote <active-be>`** before pruning older BEs or stage independent `zfs create` BEs |
| **Stage-2 HostID Import Failure** | Staged BE lacks `/etc/hostid` or current `/etc/zfs/zpool.cache` | Stage-2 initramfs aborts: `pool was previously in use from another system` | Copy `/etc/hostid`, `/etc/machine-id`, and `zpool.cache` into every newly staged BE |
| **Native Encryption Double-Prompt** | `kexec_file_load(2)` wipes kernel memory keys between Stage-1 and Stage-2 | Headless reboot hangs at Stage-2 passphrase prompt | Configure `org.zfsbootmenu:keysource` + Dropbear/TPM2 Stage-1 unlock and inject key into Stage-2 initramfs |
| **`kexec_load(2)` Blocked (`-EPERM`)** | Legacy `kexec_load` passes unsigned userspace memory segments | `kexec` rejected under UEFI Secure Boot / `lockdown=integrity` | Use **`kexec_file_load(2)`** + signed kernels (`CONFIG_KEXEC_SIG_FORCE=y`) |
| **Post-Boot Runtime Kernel Swap** | Leaving `kexec_file_load` open inside production OS | Root compromise loads older signed kernel in memory | Write `1` to **`/proc/sys/kernel/kexec_load_disabled`** one-way latch in Stage-2 |
| **TPM2 PCR 4/7 Sealed-Secret Drift** | `kexec` skips UEFI firmware so PCR 4/7 still hold Stage-1 ZBM hashes | Stage-2 kernel runs unmeasured unless verified in Stage-1 | Enforce `CONFIG_KEXEC_SIG_FORCE=y` in Stage-1 ZBM UKI + IMA PCR extension |
| **Corrupt Pool Metadata on Every Boot** | `setup.d` hook blindly re-imports `zroot` read-write on normal boots | Unnecessary `uberblock` writes risk pool metadata during unstable power | Keep Stage-1 **`readonly=on` fast path** whenever `boot_pending` is unset (`-`) |
| **Pre-Shutdown SSH False Positive** | Fleet script runs `sleep N && ssh` without checking `boot_id` or `/` source | Orchestrator reports success against dying old kernel or rolled-back fallback | Poll **`/proc/sys/kernel/random/boot_id` != pre-reboot UUID** + **`findmnt / == TARGET_BE`** + cleared `boot_pending` |

---

## Closing Thought

Atomic upgrades on bare-metal Linux fail whenever the bootloader is blind to the filesystem and the filesystem is blind to boot health. Moving boot selection into **ZFSBootMenu** inside a signed Stage-1 Linux environment bridges that gap completely: every Boot Environment carries its own verified kernel, initramfs, and `/lib/modules` inside `zroot/ROOT/*`, persistent application state rides cleanly on independent datasets, Stage-1 `setup.d` hooks arbitrate trial counters and `/dev/watchdog0` while staying strictly read-only on steady-state boots, Stage-2 latches `kexec_load_disabled=1`, and `boot_id`-gated canary rollouts guarantee fleet convergence without ever touching an out-of-band IPMI console.
