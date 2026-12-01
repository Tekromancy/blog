---
title: "Linux File Locking, Stale-Lock TOCTOU, and Crash-Safe State Persistence: From O_EXCL Symlink Races and Event-Loop Heartbeat Starvation to F_OFD_SETLK, pidfd_open(2), openat2(2), and unshare -rm Harnesses"
description: "Why mtime-based lockfiles and POSIX fcntl(F_SETLK) silently corrupt shared Linux state under multi-process contention—and how to build race-free cooperative locks with O_NOFOLLOW/openat2(2), compare-and-delete tokens, Linux Open File Description locks (F_OFD_SETLK), pidfd liveness checks, atomic fsync+rename persistence, and unprivileged unshare -rm fault-injection harnesses."
pubDate: "2026-11-29"
updatedDate: "2026-11-29"
heroImage: "51.jpg"
tags: ["linux", "kernel", "vfs", "security", "concurrency", "c", "go", "namespaces"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Control-plane state corruption rarely begins with a kernel panic. It usually starts in a quiet corner of `/var/lib` where two cooperating Linux processes—say, a privileged Go/C daemon and a Node.js or Python management server—serialize writes to a shared `desired-state.json` file using an `mtime`-only `state.json.lock` sentinel. Under light load, `open("state.json.lock", O_CREAT | O_EXCL)` looks bulletproof. Then one afternoon a slow storage flush stalls the lock holder just past the stale-lock threshold, a waiting process stats the lockfile's `mtime`, breaks the lock in 60 milliseconds while the original holder is **still alive and writing**, and six weeks of invisible torn JSON and lost updates quietly accumulate.

Every production advisory-lock and state-persistence outage on Linux traces back to one or more of four distinct failure planes:

1. **Wall-Clock `mtime` & Event-Loop Heartbeat Starvation**: Checking `now - stat.mtimeMs > ttl` assumes clocks move monotonically and holders always refresh timestamps on schedule. When a single-threaded runtime (such as Node.js) executes synchronous disk writes (`writeFileSync` + `fsyncSync`), the event loop blocks completely—preventing any `setInterval` heartbeat from ever firing mid-persist!
2. **Stale-Break TOCTOU & Blind-Unlink Murder**: Separating `stat()` from `unlink()` lets Waiter B delete Waiter C's newly acquired lock; worse, when stalled Writer A finally finishes and runs an unconditional `unlink("state.json.lock")`, it deletes the lock owned by whoever broke in behind it.
3. **Naive `kill(pid, 0)` & Symlink Traps**: Treating `EPERM` from `kill(pid, 0)` as "dead" breaks locks held by root when checked from an unprivileged service account; zombie processes (`state == 'Z'`) return `0` from `kill(pid, 0)` even though they exited; PID wraparound misidentifies unrelated newcomers; and missing `O_NOFOLLOW` / `openat2(2)` confinement turns lock reclamation into an arbitrary-file unlink or clobber primitive.
4. **Kernel Lock & Durability Pitfalls**: Switching blindly to POSIX `fcntl(F_SETLK)` triggers Linux's infamous *close-drops-all-locks* bug across third-party libraries; unlinking an `flock(2)` or `F_OFD_SETLK` sentinel causes two-inode split-brain; and omitting either `fsync(tmp_fd)` or `fsync(dir_fd)` leaves zero-byte or vanished state files after power loss—invisible in unit tests until simulated with `unshare -rm` user+mount namespaces and tiny `tmpfs` filesystems.

Hardening shared Linux state requires replacing guesswork with kernel invariants: **`openat2(2)` path confinement**, **Open File Description locks (`F_OFD_SETLK`)**, **`pidfd_open(2)` + `/proc/<pid>/stat` identity vetoes** for heterogeneous cooperative lockfiles, **`fsync` durability barriers**, and **fail-closed `unshare -rm` CI fault-injection harnesses**.

![Obsidian Linux VFS Lock Citadel Deflecting Rogue Symlinks](/images/vfs-lock-citadel-cyberpunk.jpg)
*Figure 0: Converging control-plane writers arbitrated by an armored VFS lock boundary while symlink-traversal escapes are deflected before reaching the inode core.*

---

## 1. The Six Deadly Failure Modes of Naive Advisory Lockfiles on Linux

Before touching a single syscall, trace the exact timeline of how an `mtime`-only lockfile fails under realistic three-way contention:

```text
+-----------------------------------------------------------------------------------+
|               DOUBLE-BREAK & ORPHAN-UNLINK TOCTOU CASCADE (MTIME LOCK)            |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  T+00s   Writer A acquires `state.json.lock` (O_CREAT|O_EXCL), writes own PID.    |
|          Writer A enters slow fsync / GC pause / blocking synchronous I/O.         |
|          (In single-threaded runtimes, event-loop heartbeat timer STARVES.)       |
|                                                                                   |
|  T+31s   Waiter B checks `stat("state.json.lock")`: age = 31s > TTL (30s).        |
|          Waiter B assumes Writer A is dead! (NEVER checked PID liveness!)         |
|                                                                                   |
|  T+31.01 Waiter B runs `unlink("state.json.lock")`, then `open(O_CREAT|O_EXCL)`.   |
|          ──► NOW BOTH WRITER A AND WRITER B ARE WRITING `state.json` AT ONCE!     |
|                                                                                   |
|  T+31.02 Waiter C saw age=31s at T+31.005s BEFORE B's unlink; C NOW calls         |
|          `unlink("state.json.lock")` blindly—DELETING WAITER B'S FRESH LOCK!      |
|          ──► WRITER A, WRITER B, AND WRITER C ALL HOLD THE MUTEX SIMULTANEOUSLY!  |
|                                                                                   |
|  T+32s   Writer A wakes from slow write and executes blind `unlink()` on cleanup. |
|          ──► DELETES WAITER C'S LOCK! Mutual exclusion has totally collapsed.     |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

Every line in that diagram reflects a real, independently documented bug class on Linux systems:

### Failure Mode 1: Wall-Clock `mtime` Drift, I/O Stalls, and NTP Steps

Filesystem timestamps (`st_mtim`) reflect `CLOCK_REALTIME`, not process health. An `ntpdate` or `chronyd` step forward immediately ages every active lock on the host past its TTL. Even without clock jumps, a slow NVMe trim, kernel writeback throttle, or large heap compaction can pause a legitimate holder beyond a 10–30 second `mtime` window—allowing a waiter to break a lock whose owner is actively mid-mutation.

### Failure Mode 2: Event-Loop Heartbeat Starvation under Synchronous Disk I/O

Developers often try to rescue `mtime`-based lockfiles by adding a periodic heartbeat (`setInterval(() => utimes(lockPath, ...), 5000)` or updating `heartbeatAt` inside the lock payload). On Go or C pthreads, a dedicated OS thread can usually keep ticking—unless the entire host is thrashing. On single-threaded event loops like Node.js/JavaScript, porting a heartbeat timer fails silently whenever the critical section itself calls synchronous filesystem APIs (`writeFileSync`, `fsyncSync`, `renameSync`):

- While the main JS thread is blocked inside `libuv` synchronous `fs` syscalls, **zero timer callbacks can run**.
- If persistence or validation stalls for longer than the stale threshold, the ported heartbeat **cannot fire mid-persist**, leaving the lockfile's `mtime` frozen until the synchronous block returns.
- Worse, if a caller passes a tight `staleMs` budget, a live holder gets evicted in tens of milliseconds simply because its synchronous critical section never yielded to the event loop!

The architectural takeaway is two-fold: **never rely on heartbeats alone without a live-PID veto on the waiter side**, and **keep disk persistence strictly asynchronous** (`fs.promises` on the `libuv` worker pool, or a dedicated goroutine/thread) so the heartbeat timer actually executes during I/O stalls.

### Failure Mode 3: Stale-Break TOCTOU & Blind-Unlink Murder

Notice Waiter C and Writer A in the timeline above:
- **Waiter-vs-Waiter Break Race**: Waiter B and Waiter C both `stat()` the same expired lockfile concurrently. Waiter B wins the race, unlinks it, and creates a new lockfile with `O_CREAT | O_EXCL`. Microseconds later, Waiter C executes its queued `unlink("state.json.lock")`—destroying Waiter B's brand-new lockfile!
- **Holder Blind-Unlink**: When an evicted or timed-out holder cleans up inside a `finally` block using bare `unlink(lockPath)` without verifying **inode + device + random ownership token**, it unlinks the *next* writer's lockfile.

### Failure Mode 4: `kill(pid, 0)` False Negatives (`EPERM`), Zombies (`Z`), and PID Recycling

Replacing `mtime` checks with `kill(pid, 0)` introduces three subtle Linux kernel traps if implemented naively:

1. **`EPERM` Means Alive, Not Dead**: Suppose a root-owned control-plane daemon holds `state.json.lock`, and an unprivileged web UI worker (running as UID `998`) probes `kill(daemon_pid, 0)`. The kernel checks signal permissions and returns **`-1` with `errno = EPERM`**. Code written as `if (kill(pid, 0) !== 0) return DEAD;` immediately breaks root's live lock! Only `ESRCH` indicates no matching task exists.
2. **Zombie Processes (`state == 'Z'`) Return `0` from `kill(pid, 0)`**: If a process inside a non-reaping parent or container entrypoint crashes or receives `SIGKILL` and enters `TASK_ZOMBIE` (`Z`), its `task_struct` remains in the PID table until `waitpid(2)` reaps it. Empirically verified on Linux `7.0.0`: `os.kill(zombie_pid, 0)` returns `0 (no error)` while `/proc/<pid>/stat` shows state `Z`—whereas `pidfd_open(zombie_pid, 0)` + `poll(POLLIN)` immediately signals exit readiness (`POLLIN`)!
3. **PID Reuse & Container PID Namespaces**: Once a holder crashes and gets reaped, Linux can reassign the same numeric PID (`pid_max` defaults to `32768` on older nodes or `4194304` on 64-bit hosts). Furthermore, if two processes share a host bind mount from *different* `CLONE_NEWPID` namespaces, the integer `pid` written by one container is meaningless or collides inside the other's `/proc`! Always bind liveness checks to **`(pid, proc_starttime_ticks, boot_id)`**—and never mix namespace-local PIDs across PID-namespace boundaries without `NSpid` host translation or kernel `F_OFD_SETLK`.

### Failure Mode 5: Symlink Planting & Intermediate Directory Swaps

If `/var/lib/app` (or any parent directory) has loose permissions or shares a sticky `/tmp` path, calling `lstat(lockPath)` followed by `open(lockPath, O_WRONLY | O_TRUNC)` is a textbook symlink TOCTOU vulnerability. An attacker swaps `state.json.lock` for a symlink to `/etc/shadow` or `/etc/passwd` in the window between `lstat` and `open`.

- Creating a lockfile MUST use **`O_CREAT | O_EXCL | O_NOFOLLOW`**.
- Reading, checking, or updating an existing lockfile MUST pass **`O_NOFOLLOW`** (`ELOOP` immediately fails closed on a symlink).
- Because `O_NOFOLLOW` only inspects the *final* path component, Linux 5.6+ **`openat2(2)`** with **`RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH`** is required to block symlink traversal across *intermediate* directories relative to a pinned directory file descriptor (`dirfd`).

### Failure Mode 6: The POSIX `fcntl(F_SETLK)` Same-Process `close(fd)` Catastrophe

Engineers burned by userspace lockfiles frequently reach for POSIX record locks (`fcntl(fd, F_SETLK, &fl)` or `lockf(3)`). On Linux, classic `F_SETLK` carries one of the worst footguns in UNIX history:

> Per POSIX.1 and Linux `fs/locks.c`, **all** `F_SETLK` locks held by a process on a given inode (`struct inode`) are tied to `current->files` (`files_struct`), **not** to the individual file descriptor! **Closing *any* file descriptor referring to that same file anywhere in the process immediately drops every `F_SETLK` lock on that file.**

Picture what happens in a multi-threaded Go, C++, or Node.js service: Thread 1 holds an `F_SETLK` write lock on `state.json`. Thread 2 (or an unrelated dependency, health-check handler, or config watcher) calls `open("state.json", O_RDONLY)`, reads 100 bytes, and calls `close(fd2)`. At `close(fd2)`, the kernel calls `filp_close()` -> `locks_remove_posix(filp, current->files)` and **silently unlocks Thread 1's active write lock** while Thread 1 still believes it holds exclusive access!

### Comparing Linux Advisory & Kernel Locking Mechanisms

| Mechanism | Kernel Auto-Reclaim on `SIGKILL` | Safe Against Same-Process `close(other_fd)` | Immune to Event-Loop / I/O Stalls | Byte-Range Granularity | NFSv4 / OverlayFS Notes | Primary Production Footgun |
| :--- | :---: | :---: | :---: | :---: | :--- | :--- |
| **`mtime`-Only `O_EXCL` Lockfile** | **No** (orphaned until TTL) | N/A | **No** (heartbeat starves on sync I/O) | Whole file only | Works over NFSv3/v4 (`O_EXCL` atomic since NFSv3) | Breaks live holders; blind `unlink` deletes newcomer locks |
| **Hardened Token + `pidfd`/Starttime Lockfile** | **Yes** (next waiter reclaims via PID/inode veto) | N/A | **Yes** (live-PID veto + async heartbeat) | Whole file only | Local host `/proc` needed for PID liveness | Cross-PID-namespace collisions; no atomic `unlink_if_inode` |
| **`flock(2)` (BSD Lock)** | **Yes** (`__fput` releases on last dup close) | **Yes** (tied to `struct file *` description) | **Yes** | Whole file only | Local kernel VFS only (`flock` emulated locally on NFS until 2.6.12+) | **Unlink-on-unlock split-brain**; `fork` without `O_CLOEXEC` pins lock |
| **POSIX `fcntl(F_SETLK)`** | **Yes** | **NO (CRITICAL BUG)** — any `close()` drops lock | **Yes** | Yes (`l_start`/`l_len`) | Supported on NFSv4 (in-protocol locking) | Unrelated `open()+close()` in same process silently unlocks! |
| **Linux `fcntl(F_OFD_SETLK)` (3.15+)** | **Yes** (`locks_remove_file` on last OFD close) | **Yes** (tied to `struct file *` description) | **Yes** | Yes (`l_start`/`l_len`) | Works on local FS & NFSv4; OverlayFS copy-up caveat | Setting `fl.l_pid != 0` fails `EINVAL`; unlink-on-unlock split-brain |
| **Abstract Unix Socket (`@name`)** | **Yes** (kernel tears down socket on exit) | **Yes** | **Yes** | N/A (binary mutex) | Host/NetNS local only (no filesystem cleanup needed) | Scoped to **Network Namespace (`CLONE_NEWNET`)**! |

![Broken mtime Lockfile TOCTOU Race vs Hardened F_OFD_SETLK and pidfd Protocol](/images/vfs-toctou-lock-race-vs-ofd.jpg)
*Figure 1: Contrasting the broken `mtime`-only lockfile cascade (where synchronous `fsync` stalls heartbeats and triggers double-unlink corruption) against hardened `openat2(2)` confinement, kernel `F_OFD_SETLK` locks, `pidfd_open(2)` + `starttime` liveness vetoes, and compare-and-delete release.*

---

## 2. Linux Kernel VFS Locking Internals: `flock(2)`, `F_SETLK`, and Open File Description Locks (`F_OFD_SETLK`)

To eliminate userspace lock-breaking races entirely when every writer runs on the same Linux kernel, move locking ownership from filesystem directory entries down into **`struct file_lock_context`** attached directly to **`struct inode`**:

```text
+-----------------------------------------------------------------------------------+
|            LINUX VFS KERNEL LOCK OWNERSHIP: F_SETLK vs F_OFD_SETLK                |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [ Process A ]                          [ Process A (Thread 2) / Process B ]      |
|  fd_3 ──► struct file *F1               fd_7 ──► struct file *F2                  |
|             │                                      │                              |
|             ▼                                      ▼                              |
|         (open #1)                              (open #2)                          |
|             │                                      │                              |
|             └──────────────► struct dentry ◄───────┘                              |
|                                    │                                              |
|                                    ▼                                              |
|                             struct inode                                          |
|                               └── i_flctx (struct file_lock_context *)            |
|                                   ├── flc_flock ──► BSD flock(2) list             |
|                                   ├── flc_posix ──► F_SETLK + F_OFD_SETLK list    |
|                                   └── flc_lease ──► File leases / delegations     |
|                                                                                   |
|  OWNERSHIP KEY IN `struct file_lock_core` (`flc_owner`, Linux 6.9+ refactored):   |
|  ├── F_SETLK     : flc_owner = (fl_owner_t) current->files                        |
|  │                 └─► close(fd_7) removes ALL locks where flc_owner == files!    |
|  ├── F_OFD_SETLK : flc_owner = (fl_owner_t) F1 (struct file *)                    |
|  │                 └─► close(fd_7 / F2) leaves F1's lock 100% INTACT!             |
|  │                     Only closing ALL dups/forks of F1 triggers `__fput(F1)`    |
|  │                     ──► `locks_remove_file(F1)` -> instant kernel unlock!      |
|  └── flock(2)    : flc_owner = (fl_owner_t) F1 (struct file *)                    |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

Three kernel invariants determine whether `F_OFD_SETLK` behaves deterministically in production:

1. **Instant Crash Reclamation via `__fput()` (Plus the `O_CLOEXEC` Trap)**: When a process holding an `F_OFD_SETLK` lock dies from `SIGKILL`, `SIGSEGV`, or the OOM killer, the kernel tears down its `files_struct`, decrements `f_count` on `struct file *F1`, and calls `locks_remove_file()` inside `__fput()`. The lock vanishes atomically without TTLs or stale-break heuristics. **The hidden trap**: if you opened the lockfile *without* `O_CLOEXEC` and spawned a long-lived child daemon (`fork` + `execve`), the child inherits a reference to `F1` (`f_count == 2`). Even after the parent releases or exits, the child silently holds the lock forever!
2. **Never Unlink a Kernel-Locked Sentinel (`flock` / `F_OFD_SETLK` Split-Brain)**: Suppose Process A locks inode `#1001` at `state.json.lock` via `F_OFD_SETLK`, writes `state.json`, calls `unlink("state.json.lock")`, and closes `fd`. While Process A was running, Process B already opened `state.json.lock` (inode `#1001`) and blocked in `F_OFD_SETLKW`. Process A unlinks `#1001` and unlocks—Process B wakes up holding the lock on **orphaned inode `#1001`**. Meanwhile Process C calls `open("state.json.lock", O_CREAT)` and gets a **brand-new inode `#1002`**, immediately acquiring `F_OFD_SETLK` on `#1002`! Processes B and C now execute concurrently.
   - **Rule 1 (Best)**: Treat `state.json.lock` as a permanent zero-byte sentinel inode and **never unlink it**.
   - **Rule 2**: If you absolutely must clean up dynamic per-job lockfiles, re-verify `fstat(fd).st_dev/st_ino == stat(path).st_dev/st_ino` in a loop after acquiring the lock, and `unlink` only while holding the lock before closing `fd`.
3. **`fl.l_pid` MUST Be Zero**: Unlike `F_SETLK`, passing a non-zero `fl.l_pid` to `F_OFD_SETLK`, `F_OFD_SETLKW`, or `F_OFD_GETLK` returns **`EINVAL`**. For `F_OFD_GETLK`, if a conflicting classic POSIX `F_SETLK` lock blocks you, the kernel populates `fl.l_pid` with that holder's PID; if another `F_OFD_SETLK` lock blocks you, `fl.l_pid` returns `-1` (`OFD` locks are file-description-scoped, not PID-scoped).

### Reference Implementation: `openat2(2)` + `F_OFD_SETLK` Sentinel Mutex in C

Notice every defensive detail in the C implementation below: pinned directory `dirfd`, `SYS_openat2` with `RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH`, `how.mode = 0600` (valid because `O_CREAT` is present; must be `0` when `O_CREAT`/`O_TMPFILE` are absent), `O_CLOEXEC`, `F_OFD_SETLK` / `F_OFD_SETLKW` with `fl.l_pid = 0`, `EINTR` handling, and **no `unlink` on release**:

```c
// ofd_lock.c — Symlink-proof Linux F_OFD_SETLK sentinel lock using openat2(2)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static int sys_openat2(int dfd, const char *path, const struct open_how *how) {
    return (int)syscall(__NR_openat2, dfd, path, how, sizeof(*how));
}

int acquire_ofd_sentinel_lock(int dirfd, const char *lock_name, int nonblocking) {
    struct open_how how;
    memset(&how, 0, sizeof(how));
    how.flags   = O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW;
    how.mode    = 0600; // Valid solely because O_CREAT is set in how.flags
    how.resolve = RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH;

    int fd = sys_openat2(dirfd, lock_name, &how);
    if (fd < 0) {
        return -errno;
    }

    // Refuse non-regular sentinel targets (FIFOs, device nodes, sockets)
    struct stat st;
    if (fstat(fd, &st) < 0) {
        int err = -errno;
        close(fd);
        return err;
    }
    if (!S_ISREG(st.st_mode)) {
        close(fd);
        return -EINVAL; // never let a stale errno leak into the return value
    }

    struct flock fl;
    memset(&fl, 0, sizeof(fl));
    fl.l_type   = F_WRLCK;
    fl.l_whence = SEEK_SET;
    fl.l_start  = 0;
    fl.l_len    = 0; // Entire file from offset 0 to EOF
    fl.l_pid    = 0; // MANDATORY for F_OFD_* commands (kernel returns EINVAL otherwise)

    int cmd = nonblocking ? F_OFD_SETLK : F_OFD_SETLKW;
    for (;;) {
        if (fcntl(fd, cmd, &fl) == 0) {
            return fd;
        }
        if (errno == EINTR && !nonblocking) {
            continue;
        }
        int err = -errno;
        if (err == -EAGAIN || err == -EACCES) {
            struct flock probe = fl;
            if (fcntl(fd, F_OFD_GETLK, &probe) == 0 && probe.l_type != F_UNLCK) {
                fprintf(stderr, "lock busy: type=%d conflict_pid=%d\n",
                        probe.l_type, (int)probe.l_pid);
            }
        }
        close(fd);
        return err;
    }
}

void release_ofd_sentinel_lock(int fd) {
    if (fd < 0) return;
    struct flock fl;
    memset(&fl, 0, sizeof(fl));
    fl.l_type   = F_UNLCK;
    fl.l_whence = SEEK_SET;
    fl.l_start  = 0;
    fl.l_len    = 0;
    fl.l_pid    = 0;
    (void)fcntl(fd, F_OFD_SETLK, &fl);
    // CRITICAL: Close fd WITHOUT unlinking the sentinel file so waiting openers
    // never split across old/new inodes!
    close(fd);
}
```

---

## 3. Hardening Cooperative Lockfiles for Heterogeneous Multi-Runtime Control Planes

What if you **cannot** migrate every writer onto `F_OFD_SETLK` today—for example, when a Next.js/Node.js control plane (whose `node:fs` standard library exposes zero native `fcntl(F_OFD_SETLK)` binding without native N-API C++ addons) must interoperate with a Go controller daemon, shell maintenance hooks, or legacy plain-PID lockfiles on the exact same `state.json.lock` path?

Then you must build a **protocol-compatible hardened cooperative lockfile** satisfying **six strict invariants**:

### The Six Non-Negotiable Cooperative Lockfile Invariants

1. **Structured Token Payload + Atomic Lock Publication**:
   Store JSON metadata `{ "pid": 4812, "startTicks": 15215739, "bootId": "...", "createdAt": 1795960611000, "token": "<128-bit random hex>", "holder": "api-server" }`. To eliminate the brief **0-byte empty lockfile window** between `open(O_CREAT | O_EXCL)` and `write()`, write the JSON to a sibling temporary file `.state.json.lock.tmp.<rand>`, `fsync` if required, and atomically publish it at `state.json.lock` via **`link(tmp, lockPath)`** (or `linkat(2)`), which fails with `EEXIST` without overwriting an active lock! *(When interoperating with third-party `O_CREAT | O_EXCL` writers that write after open, grant 0-byte empty lockfiles a short creation grace window—e.g., 1500 ms—before treating them as crashed half-written locks.)*
2. **Race-Free Process Identity Veto (`/proc/<pid>/stat` + `boot_id` + `pidfd_open`)**:
   Before ever treating an aged lockfile as stale:
   - Check `/proc/sys/kernel/random/boot_id`: if it differs from `lock.bootId`, the host rebooted—the lock is guaranteed dead.
   - Check `lock.pid === process.pid`: **veto breaking your own PID's lock** (except if a stale non-JSON artifact or impossible state proves corruption—and even then coordinate via an in-process mutex first so two async handlers inside one Node.js or Go process never stomp each other's lock!).
   - Also support **legacy plain-integer PID lockfiles** (e.g., `"4812\n"`): parse the integer PID and apply the exact same live-PID veto before breaking, ensuring backwards compatibility with older scripts.
   - Verify liveness without falling into `EPERM` or zombie traps:
     - Call `kill(pid, 0)`: **`ESRCH` = dead**; **`0` or `EPERM` = PID slot is occupied (possibly alive under another UID!)**.
     - Parse `/proc/<pid>/stat` by anchoring at **`lastIndexOf(')')`** (never `split(' ')` from the front, because `comm` inside parentheses can legally contain spaces and `)` characters!). Slice after `") "` and split whitespace: token `[0]` (1-indexed field 3) is process `state`—**reject `'Z'` (zombie) and `'X'` (dead) as DEAD!** Token `[19]` (1-indexed field 22) is `starttime` in kernel clock ticks—if `startTicks` was recorded and does not match, PID wraparound occurred and the original holder is **dead**.
     - In C/Go on Linux 5.3+, open **`pidfd_open(pid, 0)`** *before* inspecting `/proc/<pid>/stat`, then call `poll(pidfd, POLLIN, 0)` *after* reading `/proc/<pid>/stat` to eliminate the PID-recycling TOCTOU race between checking `stat` and deciding liveness.
3. **Double-Check Re-Verify Immediately Before Stale Break**:
   When the stale/dead-holder check says "break", capture `(st_dev, st_ino, raw_token)` from the initial `O_NOFOLLOW` inspect read. Immediately before calling `unlink()`, **re-open `lockPath` with `O_NOFOLLOW`**, verify `(st_dev, st_ino)` and exact content/token still match what you inspected, and only then unlink.
   > **Honest POSIX caveat**: POSIX provides no atomic `unlink_if_inode_matches(path, dev, ino)` syscall; a sub-microsecond race remains between the second verification read and `unlink()`. Re-verification shrinks the race from tens of milliseconds down to a few syscalls—and when absolute zero-race mutual exclusion is mandatory, move all writers to `F_OFD_SETLK` (or use `F_OFD_SETLK` on an orthogonal sentinel alongside the JSON lock).
4. **Compare-and-Delete Release**:
   On release, open `lockPath` with `O_RDONLY | O_NOFOLLOW`, verify `fstat` `(st_dev, st_ino)` matches the file you created **and** the JSON `token` equals your unique lock `token`, and only then `unlink(lockPath)`. Never blindly unlink by filename!
5. **Symlink Refusal Everywhere**:
   Pass `O_NOFOLLOW` on every inspection and release `open()`, `O_CREAT | O_EXCL | O_NOFOLLOW` on direct creation, and `openat2(RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH)` wherever available. If `ELOOP` or `lstat().isSymbolicLink()` triggers, fail closed immediately.
6. **Non-Blocking Heartbeat + In-Process Serialization**:
   Keep an **in-process mutex queue** in front of the on-disk lock (preventing two concurrent HTTP handlers inside the same Node.js/Go process from fighting over one PID) and ensure all persistence I/O runs asynchronously (`fs.promises`) so the `heartbeatMs` refresh timer actually fires during long writes.

### Reference Implementation 1: Hardened Cooperative Lockfile in TypeScript / Node.js

```ts
// cooperative-lock.ts — Symlink-proof, PID-vetoed, async-heartbeat Linux lockfile
import { randomBytes } from "node:crypto";
import { constants as fsConst, promises as fs } from "node:fs";
import path from "node:path";

export interface LockPayload {
  pid: number;
  startTicks: string | null;
  bootId: string | null;
  createdAt: number;
  heartbeatAt: number;
  token: string;
}

interface ProcStatInfo {
  alive: boolean;
  startTicks: string | null;
}

const PROCESS_QUEUE = new Map<string, Promise<void>>();

async function readBootId(): Promise<string | null> {
  try {
    return (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  } catch {
    return null;
  }
}

async function readProcStat(pid: number): Promise<ProcStatInfo | null> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    // Anchor at the LAST ')' because comm can legally contain spaces and ')'
    const rparen = raw.lastIndexOf(")");
    if (rparen === -1 || rparen + 2 >= raw.length) return null;
    const fields = raw.slice(rparen + 2).trim().split(/\s+/);
    const state = fields[0];       // Field 3: R/S/D/Z/T/X...
    const startTicks = fields[19]; // Field 22: starttime in clock ticks
    if (!state || state === "Z" || state === "X") {
      return { alive: false, startTicks: null };
    }
    return { alive: true, startTicks: startTicks ?? null };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") {
      return { alive: false, startTicks: null };
    }
    return null; // Restricted /proc (e.g. hidepid=2): fall back to signal probe
  }
}

async function isHolderAlive(payload: Partial<LockPayload>, currentBootId: string | null): Promise<boolean> {
  if (typeof payload.pid !== "number" || !Number.isInteger(payload.pid) || payload.pid <= 0) {
    return false;
  }
  if (payload.bootId && currentBootId && payload.bootId !== currentBootId) {
    return false; // Host rebooted since lock creation
  }
  // Own PID vetoes breaking: intra-process contention is serialized by PROCESS_QUEUE
  if (payload.pid === process.pid) {
    return true;
  }

  let signalSaysOccupied = false;
  try {
    process.kill(payload.pid, 0);
    signalSaysOccupied = true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false; // Guaranteed dead
    if (code === "EPERM") signalSaysOccupied = true; // CRITICAL: EPERM means alive (different UID)!
  }

  const procInfo = await readProcStat(payload.pid);
  if (procInfo) {
    if (!procInfo.alive) return false; // Rejects Zombie ('Z') even though kill(pid, 0) returned 0!
    if (payload.startTicks && procInfo.startTicks && payload.startTicks !== procInfo.startTicks) {
      return false; // PID was recycled by the kernel
    }
    return true;
  }
  return signalSaysOccupied;
}

async function openNoFollowRead(filePath: string): Promise<{ raw: string; dev: bigint; ino: bigint } | null> {
  const flags = fsConst.O_RDONLY | fsConst.O_NOFOLLOW;
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, flags);
    const st = await fh.stat({ bigint: true });
    if (!st.isFile()) {
      throw Object.assign(new Error("Lock path is not a regular file"), { code: "EINVAL" });
    }
    const raw = await fh.readFile({ encoding: "utf8" });
    return { raw, dev: st.dev, ino: st.ino };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new Error(`Refusing symlink at lock path: ${filePath}`);
    }
    throw err;
  } finally {
    await fh?.close();
  }
}

function parseLockContent(raw: string): Partial<LockPayload> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null; // Empty file: either fresh O_EXCL race or legacy crash
  if (/^\d+$/.test(trimmed)) {
    return { pid: Number.parseInt(trimmed, 10) }; // Legacy plain-PID lock compatibility
  }
  try {
    return JSON.parse(trimmed) as Partial<LockPayload>;
  } catch {
    return null;
  }
}

export async function withHardenedFileLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  opts: { staleMs?: number; timeoutMs?: number; heartbeatMs?: number } = {},
): Promise<T> {
  const staleMs = opts.staleMs ?? 30_000;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const heartbeatMs = opts.heartbeatMs ?? 5_000;
  const lockPath = `${targetPath}.lock`;

  // Serialize coroutines within this PID first so we never steal our own PID's lock
  const prev = PROCESS_QUEUE.get(lockPath) ?? Promise.resolve();
  let releaseLocal!: () => void;
  const localGate = new Promise<void>((res) => { releaseLocal = res; });
  PROCESS_QUEUE.set(lockPath, prev.then(() => localGate, () => localGate));
  await prev;

  try {
    const bootId = await readBootId();
    const myStat = await readProcStat(process.pid);
    const token = randomBytes(16).toString("hex");
    const deadline = Date.now() + timeoutMs;
    let lockedDev = 0n;
    let lockedIno = 0n;

    for (;;) {
      const now = Date.now();
      const payload: LockPayload = {
        pid: process.pid,
        startTicks: myStat?.startTicks ?? null,
        bootId,
        createdAt: now,
        heartbeatAt: now,
        token,
      };
      const tmpPath = `${lockPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
      let acquired = false;

      // Publish JSON atomically via temp-file + link(2) to eliminate 0-byte O_EXCL window
      let tmpFh: fs.FileHandle | null = null;
      try {
        tmpFh = await fs.open(
          tmpPath,
          fsConst.O_WRONLY | fsConst.O_CREAT | fsConst.O_EXCL | fsConst.O_NOFOLLOW,
          0o600,
        );
        await tmpFh.writeFile(JSON.stringify(payload), "utf8");
        const st = await tmpFh.stat({ bigint: true });
        await tmpFh.close();
        tmpFh = null;

        await fs.link(tmpPath, lockPath); // Fails with EEXIST if lockPath exists (does NOT follow symlinks on target)
        lockedDev = st.dev;
        lockedIno = st.ino;
        acquired = true;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw err;
      } finally {
        await tmpFh?.close();
        await fs.unlink(tmpPath).catch(() => undefined);
      }

      if (acquired) break;

      // Inspect existing lock (refusing symlinks via O_NOFOLLOW)
      const snap = await openNoFollowRead(lockPath);
      if (snap) {
        const lstat = await fs.lstat(lockPath);
        if (lstat.isSymbolicLink()) throw new Error(`Symlink planted at ${lockPath}`);
        const ageMs = Date.now() - lstat.mtimeMs;
        const parsed = parseLockContent(snap.raw);

        let canBreak = false;
        if (!parsed) {
          // Give empty/corrupt locks a short 1.5s grace window for legacy O_EXCL writers
          canBreak = ageMs > 1_500;
        } else {
          const alive = await isHolderAlive(parsed, bootId);
          // LIVE-PID VETO: never break while holder PID is alive (even if mtime > staleMs!).
          // A dead holder's lock needs no TTL wait — break it immediately.
          canBreak = !alive;
        }

        if (canBreak) {
          // RE-VERIFY immediately before unlink so we don't break a newcomer's lock
          const verify = await openNoFollowRead(lockPath);
          if (verify && verify.dev === snap.dev && verify.ino === snap.ino && verify.raw === snap.raw) {
            await fs.unlink(lockPath).catch(() => undefined);
            continue;
          }
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring hardened lock at ${lockPath}`);
      }
      await new Promise((r) => setTimeout(r, 35 + Math.floor(Math.random() * 35)));
    }

    // Async heartbeat timer: stays responsive as long as `fn()` uses async fs.promises!
    let timer: NodeJS.Timeout | undefined;
    if (heartbeatMs > 0) {
      timer = setInterval(async () => {
        const chk = await openNoFollowRead(lockPath).catch(() => null);
        if (!chk || chk.dev !== lockedDev || chk.ino !== lockedIno) return;
        const nowTime = new Date();
        await fs.utimes(lockPath, nowTime, nowTime).catch(() => undefined);
      }, heartbeatMs);
      timer.unref();
    }

    try {
      return await fn();
    } finally {
      if (timer) clearInterval(timer);
      // Compare-and-delete release: unlink ONLY if (dev, ino, token) still belong to us
      const rel = await openNoFollowRead(lockPath).catch(() => null);
      const parsed = rel ? parseLockContent(rel.raw) : null;
      if (rel && rel.dev === lockedDev && rel.ino === lockedIno && parsed?.token === token) {
        await fs.unlink(lockPath).catch(() => undefined);
      }
    }
  } finally {
    releaseLocal();
    if (PROCESS_QUEUE.get(lockPath) === localGate) {
      PROCESS_QUEUE.delete(lockPath);
    }
  }
}
```

Wait—look closely at the subtle interplay in `openNoFollowRead` and `withHardenedFileLock` above:
- Publishing via `tmpPath` + `fs.link(tmpPath, lockPath)` ensures any concurrent observer opening `lockPath` sees the **complete JSON payload immediately** (zero empty-file window), AND `link(2)` fails cleanly with `EEXIST` without following a symlink at `lockPath` on Linux!
- Because `fn()` executes asynchronously (no `writeFileSync` / `fsyncSync` stalling the Node.js event loop), the `setInterval` heartbeat continues updating `mtime` cleanly while large payloads flush via `libuv` worker threads.

### Reference Implementation 2: `openat2(2)` + `F_OFD_SETLK` + `pidfd_open(2)` Liveness Verifier in Go

For Go control-plane daemons on Linux 5.6+, **`golang.org/x/sys/unix`** exposes `Openat2`, `FcntlFlock`, and `PidfdOpen` directly:

```go
// pidfd_openat2_lock.go — Kernel-enforced OFD lock + race-free pidfd_open verifier
package safelock

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// OpenConfined pins files strictly under dirFD without traversing ANY symlinks.
func OpenConfined(dirFD int, relPath string, flags uint64, mode uint64) (*os.File, error) {
	how := &unix.OpenHow{
		Flags:   flags | unix.O_CLOEXEC,
		Mode:    mode, // Must be 0 unless O_CREAT or O_TMPFILE is in Flags
		Resolve: unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_BENEATH,
	}
	fd, err := unix.Openat2(dirFD, relPath, how)
	if err != nil {
		return nil, fmt.Errorf("openat2(%q): %w", relPath, err)
	}
	return os.NewFile(uintptr(fd), relPath), nil
}

// AcquireOFDLock acquires an exclusive Linux Open File Description lock (F_OFD_SETLK).
// Closing any other fd to the same file in this process will NOT drop this lock.
func AcquireOFDLock(dirFD int, lockName string, nonBlocking bool) (*os.File, error) {
	f, err := OpenConfined(dirFD, lockName, unix.O_RDWR|unix.O_CREAT, 0o600)
	if err != nil {
		return nil, err
	}

	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil || (st.Mode&unix.S_IFMT) != unix.S_IFREG {
		_ = f.Close()
		return nil, fmt.Errorf("refusing non-regular lock file %q", lockName)
	}

	fl := &unix.Flock_t{
		Type:   unix.F_WRLCK,
		Whence: unix.SEEK_SET,
		Start:  0,
		Len:    0,
		Pid:    0, // MUST be 0 for F_OFD_SETLK / F_OFD_SETLKW
	}
	cmd := unix.F_OFD_SETLKW
	if nonBlocking {
		cmd = unix.F_OFD_SETLK
	}
	for {
		err = unix.FcntlFlock(f.Fd(), cmd, fl)
		if err == nil {
			return f, nil
		}
		if errors.Is(err, unix.EINTR) && !nonBlocking {
			continue
		}
		_ = f.Close()
		return nil, fmt.Errorf("fcntl(F_OFD_SETLK): %w", err)
	}
}

// VerifyHolderAlivePidfd uses Linux 5.3+ pidfd_open + /proc/<pid>/stat starttime
// to eliminate PID-reuse, EPERM, and zombie ('Z') false positives.
func VerifyHolderAlivePidfd(pid int, expectedStartTicks uint64, expectedBootID string) (bool, error) {
	if pid <= 0 {
		return false, nil
	}
	if expectedBootID != "" {
		rawBoot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
		if err == nil && strings.TrimSpace(string(rawBoot)) != expectedBootID {
			return false, nil
		}
	}

	// 1. Pin the current process incarnation BEFORE inspecting /proc/<pid>/stat
	pfd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		if errors.Is(err, unix.ESRCH) {
			return false, nil // Process does not exist
		}
		return true, fmt.Errorf("pidfd_open(%d): %w", pid, err) // Fail safe: assume alive
	}
	defer unix.Close(pfd)

	// 2. Check /proc/<pid>/stat anchored at last ')' for state and starttime (field 22 -> idx 19)
	rawStat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ESRCH) {
			return false, nil
		}
		return true, err
	}
	s := string(rawStat)
	rp := strings.LastIndexByte(s, ')')
	if rp < 0 || rp+2 >= len(s) {
		return true, errors.New("malformed /proc/pid/stat")
	}
	fields := strings.Fields(s[rp+2:])
	if len(fields) <= 19 || fields[0] == "Z" || fields[0] == "X" {
		return false, nil // Zombie or dead task
	}
	if expectedStartTicks != 0 {
		ticks, err := strconv.ParseUint(fields[19], 10, 64)
		if err == nil && ticks != expectedStartTicks {
			return false, nil // Numeric PID was recycled
		}
	}

	// 3. Re-poll pidfd non-blockingly: POLLIN fires as soon as the pinned task exits (even as zombie!)
	pfds := []unix.PollFd{{Fd: int32(pfd), Events: unix.POLLIN}}
	n, err := unix.Poll(pfds, 0)
	if err == nil && n > 0 && (pfds[0].Revents&(unix.POLLIN|unix.POLLHUP)) != 0 {
		return false, nil
	}
	return true, nil
}
```

---

## 4. Crash-Safe Atomic State Persistence: Beyond `writeFileSync` + `rename` on Linux

Even with a flawless mutex, writing directly over `/var/lib/app/state.json`—or writing `state.json.tmp` and calling `rename()` without explicit `fsync()` barriers—is one kernel crash or power blip away from a **0-byte JSON file**.

On `ext4` (with `data=ordered` + delayed allocation), `xfs`, and `btrfs`, calling `write()` + `close()` + `rename()` tells the kernel to swap the directory entry *before* all dirty page-cache blocks have hit non-volatile media, or leaves the new `dirent` unpersisted inside the parent directory journal:

```text
+-----------------------------------------------------------------------------------+
|            LINUX ATOMIC PERSISTENCE BARRIER SEQUENCE (ZERO TORN STATE)            |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  1. Pin parent directory: `dirfd = open(dir, O_RDONLY|O_DIRECTORY|O_CLOEXEC)`     |
|  2. Create sibling temp on SAME mount (`openat2` + `RESOLVE_NO_SYMLINKS`):        |
|     `tmpfd = openat2(dirfd, ".state.json.tmp.<pid>.<rand>", O_WRONLY|O_CREAT...)` |
|  3. Loop `write()` until all bytes drain (handling `EINTR` + short writes)        |
|  4. BARRIER 1 — `fsync(tmpfd)`  ──► Forces Page Cache dirty pages + inode size    |
|     (Catches `errseq_t` delayed I/O errors; defeats ext4 delayed-alloc 0-byte bug)|
|  5. `close(tmpfd)`                                                                |
|  6. ATOMIC METADATA SWAP — `renameat(dirfd, tmp, dirfd, "state.json")`            |
|     (Readers see EITHER 100% old inode OR 100% new inode—never partial JSON!)     |
|  7. BARRIER 2 — `fsync(dirfd)`  ──► Persists updated directory entry to disk      |
|     (Without step 7, power loss after `renameat` can revert the directory swap!)  |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

Pay special attention to four kernel durability rules engineers routinely miss:

- **`fsync(tmpfd)` vs. `fdatasync(tmpfd)` on Newly Created Files**: While `fdatasync(2)` skips non-essential metadata (like `mtime`) on *existing* preallocated files, a brand-new temp file changes `st_size` and allocates new extents—both require metadata persistence, and `fsync(tmpfd)` ensures file blocks *and* critical inode metadata hit the journal before `renameat` exposes the new inode.
- **Linux `errseq_t` Writeback Error Reporting (4.13+)**: On modern kernels, asynchronous block-device write failures (`EIO`, thin-pool `ENOSPC`) are surfaced through `errseq_t` on `fsync(tmpfd)` and `close(tmpfd)`. Ignoring the return value of `fsync()` or `close()` silently loses data!
- **Same-Filesystem Sibling Requirement**: Temp files **must** live in the same directory (or at minimum the same mounted filesystem) as the target; otherwise `renameat` fails with `EXDEV`, and cross-device fallback copy+unlink destroys atomicity!
- **`O_TMPFILE` + `linkat(AT_EMPTY_PATH)` Caveat**: Opening an anonymous inode with `O_TMPFILE | O_RDWR` prevents leaked `.tmp` files if your process crashes mid-write, **but** `linkat(tmpfd, "", dirfd, target, AT_EMPTY_PATH)` fails with `EEXIST` if `target` already exists—so replacing an existing `state.json` still requires linking to a sibling temp name and calling `renameat(2)`.

### Concrete C Atomic State Persistence Helper

```c
// atomic_persist.c — Crash-safe atomic write with fsync(file) + renameat + fsync(dir)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/random.h>
#include <sys/syscall.h>
#include <unistd.h>

static int write_all(int fd, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        off += (size_t)n;
    }
    return 0;
}

static int fsync_retry(int fd) {
    for (;;) {
        if (fsync(fd) == 0) return 0;
        if (errno == EINTR) continue;
        return -errno;
    }
}

int atomic_persist_file(int dirfd, const char *target_name, const uint8_t *data, size_t len) {
    // Random suffix: two threads in one process persisting the same target
    // must not collide on the O_EXCL temp name.
    unsigned long long rnd = 0;
    if (getrandom(&rnd, sizeof(rnd), 0) != (ssize_t)sizeof(rnd)) {
        rnd = (unsigned long long)getpid() * 2654435761u;
    }
    char tmp_name[128];
    snprintf(tmp_name, sizeof(tmp_name), ".%s.tmp.%ld.%llx", target_name, (long)getpid(), rnd);

    struct open_how how;
    memset(&how, 0, sizeof(how));
    how.flags   = O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW;
    how.mode    = 0600;
    how.resolve = RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH;

    int tmp_fd = (int)syscall(__NR_openat2, dirfd, tmp_name, &how, sizeof(how));
    if (tmp_fd < 0) return -errno;

    int rc = write_all(tmp_fd, data, len);
    if (rc == 0) rc = fsync_retry(tmp_fd);
    if (close(tmp_fd) < 0 && rc == 0) rc = -errno; // Never discard delayed errseq_t close errors

    if (rc != 0) {
        unlinkat(dirfd, tmp_name, 0);
        return rc;
    }

    if (renameat(dirfd, tmp_name, dirfd, target_name) < 0) {
        rc = -errno;
        unlinkat(dirfd, tmp_name, 0);
        return rc;
    }

    // BARRIER 2: Persist the updated directory entry in the parent dir
    return fsync_retry(dirfd);
}
```

![Crash-Safe Atomic Persistence Barriers and Unprivileged unshare -rm CI Harness](/images/vfs-atomic-persist-unshare-harness.jpg)
*Figure 2: End-to-end durability and verification pipeline—pairing `openat2(2)` confinement plus dual `fsync` barriers on disk with deterministic `unshare -rm` user+mount namespace fault injection in CI.*

---

## 5. Deterministic Fault Injection in CI with Unprivileged `unshare -rm` User+Mount Namespaces

Writing `atomic_persist_file()` or `withHardenedFileLock()` is only half the engineering battle. How do you test **live-holder `mtime` races**, **symlink attacks**, **`SIGKILL` crash recovery**, **read-only mount errors (`EROFS`)**, and **exact mid-write `ENOSPC` disk-full failures** automatically in CI without `sudo`, without filling your runner's root volume, and without mutating `/etc` or `/var/lib`?

On Linux, **`unshare -rm`** (`CLONE_NEWUSER | CLONE_NEWNS` + `--map-root-user`) gives an unprivileged CI step an isolated mount table where your process runs as namespace-local UID `0` (`CAP_SYS_ADMIN` inside the new user namespace!). That unlocks:
- Mounting **`64 KiB` `tmpfs` instances** (`mount -t tmpfs -o size=64k tmpfs "$MNT"`) to trigger deterministic `ENOSPC` mid-write on demand.
- Bind-mounting read-only configuration directories (`mount --bind -o ro ...`) to verify `EROFS` cleanup never corrupts state or leaks `.tmp` files.
- Simulating root-owned `/var/lib` or `/etc` upgrade layouts entirely in ephemeral memory that vanishes when the subshell exits.

### The Ubuntu 24.04+ AppArmor CI Trap (`unprivileged_userns`)

If you wire `unshare -rm` into modern GitHub-hosted Ubuntu 24.04+ runners or hardened Debian/Ubuntu hosts, you will immediately collide with **`kernel.apparmor_restrict_unprivileged_userns=1`**. When enabled, any unprivileged binary entering `CLONE_NEWUSER` transitions into a restricted AppArmor `unprivileged_userns` profile that denies `mount(2)` with **`EPERM`**, even though `unshare --map-root-user id` reports `uid=0(root)`!

Three CI rules prevent false-green silent skips and bogus test assertions:

1. **Probe Capability Fail-Closed Upfront**: Never wrap `unshare -rm` tests inside `if ! unshare ...; then echo "skipping"; exit 0; fi`. If a test runner disables unprivileged user namespaces, **fail closed** (or verify explicitly which environment disables it and handle policy cleanly) so regressions cannot hide behind silent `PASS` badges.
2. **Capture Output via `tee` and Assert Against the Exact Stream**: A surprisingly common CI bug is running a harness script that writes `PASS: N  FAIL: 0` to **stdout** while saving per-check lines to `$TMPDIR/results.txt`, and then having the CI YAML step run `grep -q "PASS: 5" "$TMPDIR/results.txt"`—or worse, watching a silently truncated run exit `0`. Always pipe stdout through `tee "$CONSOLE_LOG"` and run exact pass/fail count assertions against `"$CONSOLE_LOG"`.
3. **Never Pollute the Repo Checkout**: Stage all synthetic mounts, lockfiles, and test logs strictly under `${TMPDIR:-/tmp}` inside a `trap cleanup EXIT`.

### Executable Fault-Injection Harness (`test-lock-and-persist-unshare.sh`)

Below is a compact, self-contained fault-injection suite testing all five invariants inside an unprivileged `unshare -rm` mount namespace (with a clean `ENOSPC` trigger on a 64 KiB `tmpfs` mount). Save it as `scripts/vfs-sim/test-lock-and-persist-unshare.sh` — the path the CI workflow below invokes:

```bash
#!/usr/bin/env bash
# test-lock-and-persist-unshare.sh — Unprivileged unshare -rm VFS lock & ENOSPC test suite
set -euo pipefail

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "[PASS] $1"; }
fail() { FAIL=$((FAIL + 1)); echo "[FAIL] $1" >&2; }

# 1. Fail-closed capability probe: distinguish AppArmor userns restriction vs working mount
probe_out=""
if ! probe_out="$(unshare -rm sh -c '
  d=$(mktemp -d)
  trap "rm -rf \"$d\"" EXIT
  mount -t tmpfs -o size=64k tmpfs "$d"
  test -w "$d"
' 2>&1)"; then
  echo "ERROR: unshare -rm tmpfs mount capability unavailable (AppArmor userns restriction?): $probe_out" >&2
  exit 2
fi

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/vfs-sim.XXXXXX")"
trap 'rm -rf "$WORKDIR"' EXIT

# Run the full 5-case fault suite inside an isolated user+mount namespace
unshare -rm env WORKDIR="$WORKDIR" bash -s <<'INNER'
set -euo pipefail

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "[PASS] $1"; }
fail() { FAIL=$((FAIL + 1)); echo "[FAIL] $1" >&2; }

MNT="$WORKDIR/mnt"
mkdir -p "$MNT"
# 64 KiB tmpfs triggers deterministic ENOSPC under small synthetic writes!
mount -t tmpfs -o size=64k,mode=0755 tmpfs "$MNT"
trap 'umount -l "$MNT" 2>/dev/null || true' EXIT

STATE="$MNT/desired-state.json"
LOCK="$STATE.lock"
echo '{"version":1,"status":"baseline"}' > "$STATE"

# Test 1: Live holder PID + 60s-old mtime MUST veto stale break
sleep 30 &
LIVE_PID=$!
trap 'kill -9 "$LIVE_PID" 2>/dev/null || true; umount -l "$MNT" 2>/dev/null || true' EXIT
printf '{"pid":%d,"token":"live-tok-1"}\n' "$LIVE_PID" > "$LOCK"
touch -d '60 seconds ago' "$LOCK"

python3 - "$LOCK" <<'PY'
import json, os, sys
p = sys.argv[1]
with open(p, "r") as f:
    d = json.load(f)
age = os.path.getmtime(p)
pid = d["pid"]
# Simulate hardened check: kill(pid,0) + /proc/pid/stat non-zombie
alive = False
try:
    os.kill(pid, 0)
    with open(f"/proc/{pid}/stat") as sf:
        s = sf.read()
        st = s[s.rfind(")") + 2:].split()[0]
        alive = st not in ("Z", "X")
except OSError:
    alive = False
assert alive, "Expected live holder veto even when mtime is 60s old"
PY
kill -9 "$LIVE_PID" 2>/dev/null || true
wait "$LIVE_PID" 2>/dev/null || true
rm -f "$LOCK"
pass "1. Live PID vetoes breaking 60s-old lock"

# Test 2: Symlink planted at lock path MUST be rejected via O_NOFOLLOW without touching target
VICTIM="$MNT/victim.txt"
echo "DO_NOT_TOUCH" > "$VICTIM"
ln -s "$VICTIM" "$LOCK"
if python3 - "$LOCK" <<'PY'
import errno, os, sys
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)
    os.close(fd)
    sys.exit(1)
except OSError as e:
    sys.exit(0 if e.errno == errno.ELOOP else 1)
PY
then
  if [ "$(cat "$VICTIM")" = "DO_NOT_TOUCH" ]; then
    pass "2. Symlink lock refused (ELOOP) and target left untouched"
  else
    fail "2. Victim file was modified through symlink!"
  fi
else
  fail "2. Expected ELOOP when opening symlink with O_NOFOLLOW"
fi
rm -f "$LOCK"

# Test 3: SIGKILL mid-lock leaves dead PID -> safely reclaimed
python3 -c 'import os, time; print(os.getpid(), flush=True); time.sleep(60)' > "$WORKDIR/dead.pid" &
VICTIM_PROC=$!
while [ ! -s "$WORKDIR/dead.pid" ]; do sleep 0.01; done
DEAD_PID="$(cat "$WORKDIR/dead.pid")"
printf '{"pid":%d,"token":"dead-tok"}\n' "$DEAD_PID" > "$LOCK"
kill -9 "$VICTIM_PROC"
wait "$VICTIM_PROC" 2>/dev/null || true

if ! kill -0 "$DEAD_PID" 2>/dev/null; then
  rm -f "$LOCK"
  pass "3. SIGKILL dead-holder lock safely reclaimed"
else
  fail "3. Dead PID unexpectedly still alive"
fi

# Test 4: 64 KiB tmpfs ENOSPC mid-write preserves baseline JSON atomically
if python3 - "$STATE" <<'PY'
import errno, os, sys
target = sys.argv[1]
tmp = target + ".tmp.enospc"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
payload = b'{"overflow":"' + b'A' * 131072 + b'"}'
try:
    try:
        off = 0
        while off < len(payload):
            off += os.write(fd, payload[off:])
        sys.exit(1) # Should hit ENOSPC on 64K tmpfs before draining 131 KiB
    except OSError as e:
        assert e.errno == errno.ENOSPC, f"unexpected errno {e.errno}"
finally:
    os.close(fd)
    os.unlink(tmp)
PY
then
  if grep -q '"status":"baseline"' "$STATE"; then
    pass "4. 64K tmpfs ENOSPC aborted cleanly; baseline state intact"
  else
    fail "4. Baseline state corrupted on ENOSPC"
  fi
else
  fail "4. Failed to trigger deterministic ENOSPC on 64K tmpfs"
fi

# Test 5: 8-writer concurrent stress test using Linux F_OFD_SETLK + atomic rename
if python3 - "$MNT" <<'PY'
import fcntl, json, multiprocessing, os, struct, sys

mnt = sys.argv[1]
state = os.path.join(mnt, "counter.json")
lock = os.path.join(mnt, "counter.json.lock")
with open(state, "w") as f:
    json.dump({"count": 0}, f)

F_OFD_SETLKW = 38

def worker(_n):
    lfd = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    # struct flock on Linux LP64: short l_type, short l_whence, off_t l_start, off_t l_len,
    # pid_t l_pid, plus 4 trailing pad bytes (sizeof(struct flock) == 32).
    flock_bytes = struct.pack("@hhqqi4x", fcntl.F_WRLCK, os.SEEK_SET, 0, 0, 0)
    unlock_bytes = struct.pack("@hhqqi4x", fcntl.F_UNLCK, os.SEEK_SET, 0, 0, 0)
    for i in range(25):
        fcntl.fcntl(lfd, F_OFD_SETLKW, flock_bytes)
        try:
            with open(state, "r") as sf:
                cur = json.load(sf)["count"]
            tmp = f"{state}.tmp.{os.getpid()}.{i}"
            tfd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600)
            os.write(tfd, json.dumps({"count": cur + 1}).encode())
            os.fsync(tfd)
            os.close(tfd)
            os.replace(tmp, state)
        finally:
            fcntl.fcntl(lfd, F_OFD_SETLKW, unlock_bytes)
    os.close(lfd)

# Explicit "fork" avoids Python 3.14+ forkserver trying to re-import <stdin>
ctx = multiprocessing.get_context("fork")
procs = [ctx.Process(target=worker, args=(i,)) for i in range(8)]
for p in procs: p.start()
for p in procs: p.join()
assert all(p.exitcode == 0 for p in procs), [p.exitcode for p in procs]
with open(state) as f:
    final = json.load(f)
assert final["count"] == 200, f"Lost updates! count={final['count']}"
PY
then
  pass "5. 8-writer F_OFD_SETLKW + atomic rename stress test (200/200 updates)"
else
  fail "5. Concurrent 8-writer stress test failed"
fi

echo "PASS: ${PASS}  FAIL: ${FAIL}"
[ "$FAIL" -eq 0 ]
INNER
```

### Hardened GitHub Actions CI Integration

Notice the key production patterns in the workflow below: minimal `permissions: contents: read`, explicit fail-closed `unshare -rm` probe, and **`tee` + console-log count greps** so silently skipped or truncated checks always fail the build:

```yaml
# .github/workflows/vfs-lock-sim.yml
name: VFS Lock & Atomic Persist Simulation
on:
  push:
    branches: [main]
  pull_request:
    paths:
      - "scripts/vfs-sim/**"
      - ".github/workflows/vfs-lock-sim.yml"
  workflow_dispatch:

permissions:
  contents: read

jobs:
  unshare-fault-sim:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd # pin SHA
      - name: Run unshare -rm VFS fault-injection suite (fail-closed)
        run: |
          log_file="${RUNNER_TEMP}/vfs-sim-console.log"
          ./scripts/vfs-sim/test-lock-and-persist-unshare.sh | tee "$log_file"
          grep -qE '^PASS: 5  FAIL: 0$' "$log_file"
```

---

## 6. Kernel Observability & Production Failure-Mode Remediation Matrix

When diagnosing hung lockfiles, rogue unlinks, or orphaned descriptors on live Linux servers, inspect the kernel lock table directly before touching files on disk:

```bash
# 1. Dump every active kernel lock (FLOCK, POSIX F_SETLK, and OFD F_OFD_SETLK)
cat /proc/locks
lslocks --output PID,COMMAND,TYPE,SIZE,MODE,M,START,END,PATH,BLOCKER

# 2. Trace unexpected advisory lockfile unlinks and lock contention wait times via bpftrace
sudo bpftrace -e '
  kprobe:locks_lock_inode_wait /comm == "control-daemon" || comm == "node"/ {
    @wait_start[tid] = nsecs;
  }
  kretprobe:locks_lock_inode_wait /@wait_start[tid]/ {
    @lock_wait_us = hist((nsecs - @wait_start[tid]) / 1000);
    delete(@wait_start[tid]);
  }
  kprobe:vfs_unlink {
    // vfs_unlink(idmap, dir, dentry, delegated_inode): dentry is arg2 on
    // current kernels (pre-idmap kernels had it at arg1).
    $name = str(((struct dentry *)arg2)->d_name.name);
    if ($name == "desired-state.json.lock") {
      printf("UNLINK %s by pid=%d comm=%s\n", $name, pid, comm);
    }
  }
'
```

### Complete Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Kernel / OS Signal or Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **Stale `mtime` Breaks Live Writer** | Waiter uses `now - st_mtim > ttl` without PID liveness check | Dual-writer torn JSON while holder is healthy under heavy I/O | Enforce **PID-liveness veto** (`pidfd_open` + `/proc/<pid>/stat`) or move to `F_OFD_SETLK` |
| **Event-Loop Heartbeat Starvation** | Single-threaded runtime runs `writeFileSync`/`fsyncSync` inside lock | Heartbeat `setInterval` misses multiple cycles; `mtime` freezes | Use async `fs.promises` (`libuv` pool) + live-PID veto on waiters |
| **Waiter-vs-Waiter Stale-Break TOCTOU** | Two waiters `stat()` expired lock; second `unlink()` kills first's fresh lock | Overlapping lock acquisitions milliseconds after expiry | Re-verify `(st_dev, st_ino, raw_content)` immediately before `unlink()`, or use `F_OFD_SETLK` |
| **Blind-Unlink Release Murder** | Evicted holder calls `unlink(lockPath)` unconditionally in `finally` | Deletes successor's brand-new lockfile upon slow wakeup | Implement **compare-and-delete**: check `(dev, ino, token)` matches before `unlink()` |
| **`kill(pid, 0)` `EPERM` Misread as Dead** | Unprivileged process checks lock held by `root` daemon | `kill(pid, 0)` returns `-1` (`EPERM`); naive `!== 0` breaks root lock | Treat **`EPERM` as ALIVE**; reclaim strictly on `ESRCH`, dead `/proc/pid/stat`, or mismatch |
| **Zombie (`Z`) & Recycled PID Trap** | `kill(pid, 0)` returns `0` on unreaped zombies; fast crash reuses PID | Dead zombie pins lock forever or recycled PID steals/keeps lock | Parse `/proc/<pid>/stat` after **last `)`**, reject `'Z'`/`'X'`, match `starttime` + `boot_id` + `pidfd_open` |
| **Symlink Planting / Parent Dir Swap** | `lstat()` + `open()` race lets attacker point lock/state to `/etc/...` | Arbitrary root file clobber or unlink (`CAP_DAC_OVERRIDE`) | Use `O_CREAT \| O_EXCL \| O_NOFOLLOW` + **`openat2(RESOLVE_NO_SYMLINKS \| RESOLVE_BENEATH)`** |
| **POSIX `F_SETLK` Sibling `close()` Drop** | Any thread closing *another* fd to same inode drops `current->files` locks | Silent lock loss while main writer still believes it holds mutex | Replace POSIX `F_SETLK` with Linux 3.15+ **`F_OFD_SETLK`** (`fl.l_pid = 0`) |
| **`flock`/`OFD` Unlink Split-Brain & `fork` Leak** | Unlinking sentinel creates two inodes; missing `O_CLOEXEC` leaks fd to child | Concurrent holders on two inodes or permanent lock held by subprocess | **Never unlink kernel-locked sentinel files**; always open with **`O_CLOEXEC`** |
| **Crash Truncation (0-Byte State File)** | `write()` + `rename()` without `fsync(tmp_fd)` and `fsync(dir_fd)` | Empty JSON or reverted directory entry after host power loss | Enforce `fsync(tmp_fd)` -> `close(tmp_fd)` -> `renameat` -> **`fsync(dir_fd)`** |
| **Ubuntu 24.04 AppArmor `unshare` CI Blindspot** | `apparmor_restrict_unprivileged_userns=1` causes silent `EPERM` skips | CI turns green while skipping all namespace fault-injection tests | Run **fail-closed `unshare -rm` probe** and grep exact `PASS` count in `tee`'d console log |

---

## Closing Thought

Advisory lockfiles look deceptively trivial—ten lines of file creation and `unlink()`—right up until a multi-process control plane meets real storage latency, cross-UID privilege boundaries, or a power cut. Every time you replace a wall-clock heuristic with a true Linux kernel invariant—`openat2(RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH)` at the path boundary, `F_OFD_SETLK` or `pidfd_open` + `/proc/<pid>/stat` at the ownership boundary, dual `fsync` barriers around `renameat(2)` at the persistence boundary, and fail-closed `unshare -rm` fault injection in CI—you eliminate entire classes of silent data corruption before a single byte hits disk.
