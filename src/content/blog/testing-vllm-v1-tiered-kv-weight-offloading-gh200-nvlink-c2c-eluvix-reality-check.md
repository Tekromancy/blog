---
title: "Testing vLLM V1 Tiered Offloading, FP8 vs. NVFP4 Scaling, and Multi-Engine Routing on Grace Hopper GH200: /dev/shm SharedOffloadRegion, 64 KiB ARM64 Alignment, cuFile GDS, and Spec Errata"
description: "An empirical follow-up audit on a live NVIDIA GH200 480GB (aarch64 64k kernel)—catching five vLLM V1 offloading & Linux GUP memory-accounting errata, benchmarking 128x128 FP8 (2,996 tok/s, 7.22 tok/J) head-to-head against NVFP4 NVLink-C2C MoE spill and BF16, and dissecting 56–475 GiB frontier FP8 safetensors."
pubDate: "2026-12-06"
updatedDate: "2026-12-06"
heroImage: "59.jpg"
tags: ["linux", "vllm", "llm-inference", "gpu", "arm64", "nvme", "cuda", "performance", "quantization"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Theory-only runbooks rot the instant they meet real kernel page tables, container namespaces, and upstream C++ bindings.

In [Breaking the HBM Wall in vLLM V1: Tiered KV-Cache Offloading, LMCache O_DIRECT & GPUDirect Storage, UVA/CXL vs. Async Weight Prefetching, and Linux Pinned-Memory Internals](/blog/vllm-tiered-kv-cache-weight-offloading-hbm-pinned-ram-cxl-nvme-linux), we mapped out the five-tier memory hierarchy from GPU HBM down to NVMe flash and derived roofline models for KV-cache prefix restoration versus layerwise weight prefetching. Following the same zero-trust verification standard we applied in [Testing NVFP4, MXFP4, Hadamard Rotation, and SVDQuant on Real Silicon: A Grace Hopper GH200 & vLLM 0.30 Empirical Audit](/blog/testing-nvfp4-mxfp4-hadamard-svdquant-gh200-vllm-reality-check), we wired full-stack **HBM + NVRAM Offloading** into the **Eluvix** sovereign AI routing gateway (`@eluvix/router-core/vllm-offload`) and audited every single CLI flag, JSON schema, `/proc/meminfo` counter, and storage path against a live **NVIDIA Grace Hopper `GH200 480GB`** node (`athena`, `Linux 6.8.0-1068-nvidia-64k`, `aarch64`, Driver `620.70.10` / CUDA `13.5`, `vLLM 0.1.dev26393+gf247de72b` with `vllm-frontend-rs`).

The live silicon audit exposed **five concrete errata**—spanning widely circulated community snippets, two-stage Pydantic validation traps, Linux `pin_user_pages` (`GUP`) vs. `Unevictable` memory accounting, and ARM64 `64 KiB` page-alignment waste—while pitting **native Hopper `SM90` `128×128` block-scaled `FP8` (`W8A8`)** head-to-head against **`NVFP4` (`W4A16` + `900 GB/s` NVLink-C2C MoE expert spill)**, **`32×32` `UE8M0` `MXFP8`**, and **dense `BF16` (`W16A16`)** across four co-resident production engines occupying `94.41 / 95.58 GiB` (`98.8%`) of HBM3.

![Isometric NVIDIA Grace Hopper GH200 Sovereign AI Citadel Cutaway Showing 72 ARM Neoverse-V2 Cores, 480 GiB LPDDR5X /dev/shm Monoliths, 900 GB/s NVLink-C2C Bridge, 96 GiB HBM3 Four-Engine Core, NVMe O_DIRECT Blades, and L7 Switchyard Prism](/images/gh200-vllm-tiered-offload-switchyard-citadel.jpg)
*Figure 0: The empirical Grace Hopper GH200 serving topology on `athena`—an overhead Eluvix L7 Switchyard prism steers requests across four co-resident HBM3 inference engines (`96 GiB` cyan stacks) coupled over a `900 GB/s` violet-gold NVLink-C2C bridge to `72` ARM Neoverse-V2 cores, `480 GiB` emerald LPDDR5X `/dev/shm` regions, and amber `O_DIRECT` storage arrays.*

---

## Executive Empirical Verification Scorecard

| Claim / Snippet Audited | Verdict | Measured Reality on `GH200 480GB` (`6.8.0-1068-nvidia-64k`) & `vLLM V1` |
| :--- | :---: | :--- |
| **Community Snippet `"secondary_tiers": ["STORAGE"]`** | **FAIL (`AssertionError`)** | Crashes `TieringOffloadingSpec._get_secondary_tiers()` immediately (`assert isinstance(tier_config, dict)`). Even `[{"type": "STORAGE"}]` raises `ValueError`; registered built-in types are `['example', 'fs', 'p2p', 'obj', 'kvcr']`. |
| **Dec 4 Claim: `offload_prefetch_step = 0` is Schema-Valid** | **FAIL (`ValidationError`)** | Although `PrefetchOffloadConfig` declares `Field(default=1, ge=0)`, the outer `OffloadConfig.validate_offload_config` (`@model_validator(mode="after")`) explicitly raises `ValueError: offload_prefetch_step (0) must be >= 1` whenever prefetching is enabled. |
| **Dec 4 Matrix: Native vLLM Lacks `O_DIRECT` & `cuFile` GDS** | **ERRATUM (Outdated)** | Native `FileSystemTierManager` auto-probes `O_DIRECT` at init via C++ `vllm.fs_io_C` (`_HAS_FSIO_C = True`), and `OffloadingSpecFactory` ships **`FSOffloadingSpec`** (`GDSOffloadingWorker`) for direct `cuFile` GPU↔NVMe DMA (`cuFileDriverOpen: SUCCESS`, `ALLOW_COMPAT_MODE = False`). |
| **Dec 4 Claim: Pinned KV Pools Use `cudaHostAlloc`, Require `ulimit -l unlimited`, and Track Under `Unevictable`** | **ERRATUM (Kernel Nuance)** | `CPUOffloadingSpec` / `TieringOffloadingSpec` mmap **`/dev/shm/vllm_offload_<id>.mmap`** (`check_shm_free_space`) and call **`cudaHostRegister`**. Inside `athena-qwen4` (`ulimit -l 8192`), registering `512 MiB` succeeded (`True` in `119.5 ms`) with **`dUnevictable = 0 kB`, `dMlocked = 0 kB`, `dShmem = +580,608 kB`** (`nvidia.ko` pins via `pin_user_pages`, invisible to `Unevictable`). Furthermore, `host_register()` logs a warning and degrades to pageable DMA rather than aborting if registration fails. |
| **Docker Default `/dev/shm` (`64 MiB`) + OverlayFS Target** | **PASS (Confirmed Trap)** | Without `--ipc=host` or `--shm-size`, `check_shm_free_space` aborts any multi-GiB `SharedOffloadRegion`. Writing `256 MiB` of KV chunks to container `overlayfs` (`/tmp`) caps at **`1,421.9 MiB/s`** with zero thread scaling (`1 -> 16` threads), versus **`2,707.2 MiB/s` write / `6,099.2 MiB/s` read** on bind-mounted XFS. |
| **ARM64 `64 KiB` Kernel Page Alignment (`BLOCK_SIZE_ALIGNMENT`)** | **NEW DISCOVERY** | On `6.8.0-1068-nvidia-64k`, `SharedOffloadRegion.BLOCK_SIZE_ALIGNMENT = mmap.PAGESIZE = 65,536` (`16×` x86_64's `4,096 B`). At `block_size = 16`, a `3 KiB/tok/rank` `NVFP4` KV slice (`49,152 B`) wastes **25.0% of `/dev/shm`** as padding (`75.0%` efficiency); `block_size = 64` restores **`100.0%`**. |
| **Prefix-Cache TTFT Speedup (`88,380` Tokens on `Qwen4-35B-A3B-FP8`)** | **PASS (`17.1×` Speedup)** | Measured end-to-end through Eluvix Switchyard: cold `88,380`-token prompt prefill took **`1,941.4 ms`** (`45.5K tok/s`) vs. **`113.5 ms`** on warm prefix hit (**`17.1×` faster TTFT**), decoding `128` tokens at **`447.5–479.3 tok/s`** (`MTP=3`, `NVFP4` KV). |
| **NVLink-C2C Sparse MoE Weight Spill vs. Dense PCIe UVA** | **PASS (`58.0–71.9 tok/s`)** | `Caveling-2-Mini` (`26B` MoE `NVFP4` + `--n-cpu-moe 99` spilling experts across `900 GB/s` NVLink-C2C into Grace LPDDR5X) holds just **`16.82 GiB` HBM3** while streaming at **`58.0–71.9 tok/s`** (`199–261 ms` TTFT)—`40–97×` faster than dense PCIe Gen5 UVA (`0.74–1.47 tok/s`). |
| **Naive `"35B FP8 = ~33 GiB"` Checkpoint Sizing Rule** | **FAIL (`56.03 GiB` Actual)** | Dissecting cached frontier `"FP8"` safetensors shows `Qwen4-35B-A3B-FP8` is **`56.03 GiB`** (`30.75 GiB` `128×128` `FP8` experts + **`19.07 GiB` `FP8` `ple_ngram` lookup** + **`6.19 GiB` across `809` modules kept in `BF16`**), `GLM-5.3-Flash` keeps `1,509` modules (`12.90 GiB`) in `BF16` alongside `290.25 GiB` `FP8` experts, and `DeepSeek-V4.1-Flash` (`475.25 GiB`) mixes `32×32` `UE8M0` `MXFP8` with `FP4` routed experts. |
| **Hopper `SM90` Native `FP8` (`W8A8`) vs. `NVFP4` (`W4A16` + C2C) & `BF16`** | **MEASURED CROSSOVER** | At `C = 16`, `Qwen4-35B-A3B-FP8` reaches **`2,996.3 tok/s` (`7.22 tok/J` at `415 W`)** and **`47,463 prefill tok/s`** (`24.3×` faster cold prefill than `NVFP4 + C2C` and **`15.3×` faster** across a 5-task reasoning suite: `6.98s` vs. `107.08s`), while `NVFP4 + C2C` cuts HBM3 residency by **`3.46×` (`16.82` vs. `58.17 GiB`)**. |

---

## 1. Auditing vLLM V1's Real Schema Registry on `GH200`: Three Offload Specs & Two Crashes

Before starting any benchmark, we inspected the live `vllm.v1.kv_offload` and `vllm.config.offload` modules directly inside `athena`'s production container (`vllm 0.1.dev26393+gf247de72b` on Python `3.14` / CUDA `13.5`). Three discrepancies surfaced immediately.

### Crash #1: Why `"secondary_tiers": ["STORAGE"]` Fails at Boot

Search results and AI-generated configuration snippets frequently suggest enabling vLLM tiered storage with `"secondary_tiers": ["STORAGE"]`. Feeding that payload into `TieringOffloadingSpec._get_secondary_tiers()` on `athena` fails instantaneously:

```text
Candidate ['STORAGE']            -> REJECTED: AssertionError
Candidate [{'type': 'STORAGE'}]  -> REJECTED: ValueError: Unknown secondary tier type: 'STORAGE'.
                                    Supported types: ['example', 'fs', 'p2p', 'obj', 'kvcr'].
                                    For an out-of-tree tier, also set 'module_path'.
Candidate [{'type': 'fs', 'root_dir': '/mnt/nvme/vllm-kv'}]
                                 -> VALID: [('FileSystemTierManager')]
```

Inside `vllm/v1/kv_offload/tiering/spec.py`, every entry in `secondary_tiers` **must be a dictionary** dispatched through `SecondaryTierFactory`, which pre-registers four production secondary managers (`fs`, `p2p`, `obj`, and `kvcr` checkpoint-restore, plus `example` and out-of-tree `module_path` plugins) and supports per-tier `EMABackpressureDetector` policies (`DropStorePolicy`) so slow disks drop cascading KV stores rather than stalling the GPU scheduler.

During this audit, we caught this exact bug live in Eluvix's `@eluvix/router-core/vllm-offload` builder — and it is **not yet fixed upstream**: as of Eluvix origin `main` (`3d33ee0`, December 5, PR `#59`), `buildVllmKvTransferConfig()` still emits bare string tiers (`secondary_tiers: ['STORAGE']`), which `TieringOffloadingSpec` rejects at startup with the `AssertionError` above. The required fix is to emit validated `FileSystemTierManager` dictionaries (`{ "type": "fs", "root_dir": "/var/cache/vllm-nvram", "n_read_threads": 16, "n_write_threads": 16 }`) mapped automatically to host vs. container bind-mount paths — until that lands, any Eluvix-compiled `TieringOffloadingSpec` config must be hand-patched to dict form before it reaches `athena`.

### Crash #2: The Two-Stage `offload_prefetch_step = 0` Validation Trap

In our December 4 article's finalization pass, inspecting `PrefetchOffloadConfig` alone showed `offload_prefetch_step: int = Field(default=1, ge=0)`, leading us to note that `0` was schema-valid ("no lookahead"). Testing `OffloadConfig` live on `athena` proved why static field inspection is never enough:

```python
# Inside vllm/config/offload.py -> OffloadConfig.validate_offload_config (@model_validator(mode="after")):
if self.offload_backend == "prefetch" or self.prefetch.offload_group_size > 0:
    if self.prefetch.offload_prefetch_step < 1:
        raise ValueError(
            f"offload_prefetch_step ({self.prefetch.offload_prefetch_step})"
            f" must be >= 1 when prefetch offloading is enabled"
            f" (offload_group_size > 0)"
        )
```

`Field(ge=0)` only exists so the *inactive default sub-config* doesn't trip when `offload_group_size == 0`. The moment you activate `--offload-backend prefetch` or set `--offload-group-size > 0`, `OffloadConfig`'s cross-field `@model_validator` rejects `offload_prefetch_step = 0` with a `ValidationError`.

### Correction #3: Native `FSOffloadingSpec` (`cuFile` GDS) & Selective Weight Parameter Matching

Inspecting `OffloadingSpecFactory` and `EngineArgs` on `athena` also revealed two first-class native capabilities that our December 4 comparison table under-credited:

1. **Three Built-In `OffloadingConnector` Specs (`CPUOffloadingSpec`, `TieringOffloadingSpec`, and `FSOffloadingSpec`)**:
   In addition to staged `GPU -> /dev/shm CPU -> Secondary Tier` (`TieringOffloadingSpec`), upstream vLLM V1 now registers **`FSOffloadingSpec`** (`vllm.v1.kv_offload.fs.spec`), whose default backend (`fs_backend: "gds"`) instantiates **`GDSOffloadingWorker`**. At engine startup, `GDSOffloadingWorker._validate_gds()` calls:
   ```python
   cuFileSetParameterBool(
       CUfileBoolConfigParameter.CUFILE_PARAM_PROPERTIES_ALLOW_COMPAT_MODE,
       False,
   )
   cuFileDriverOpen()
   ```
   Disabling `ALLOW_COMPAT_MODE` prevents `libcufile` from silently falling back to slow POSIX bounce buffers, and because `cuFileWrite` / `cuFileRead` DMA directly against PagedAttention KV tensor views, native `FSOffloadingSpec` incurs **zero separate `gds_buffer_size` HBM carveout** (probed on `athena`: `cuFileDriverOpen: SUCCESS`).
2. **Selective Parameter Segment Offloading (`--cpu-offload-params` & `--offload-params`)**:
   Both `UVAOffloadConfig` and `PrefetchOffloadConfig` accept exact dot-segment filters (`--cpu-offload-params experts` or `--offload-params w13_weight w2_weight`). Matching `"experts"` offloads `mlp.experts.w2_weight` while keeping `self_attn`, norms, router gates, and `w2_weight_scale` tensors pinned in HBM—critical for sparse MoE architectures. (vLLM also exposes `--kv-offloading-size <GiB> --kv-offloading-backend {native,lmcache}` as a CLI shorthand when you want single-tier CPU DRAM KV spill without hand-writing JSON.)

---

## 2. Inside `/dev/shm` `SharedOffloadRegion`: Why `Unevictable` Reads `0` While Gigabytes Stay Pinned

In Section 4.1 of our December 4 deep dive, we warned operators that vLLM's CPU KV pool allocates pinned memory via `cudaHostAlloc`, requires `ulimit -l unlimited` (`RLIMIT_MEMLOCK`), and shows up under `Unevictable` / `Mlocked` in `/proc/meminfo`.

When we SSH'd into `athena`—where four GPU processes were actively serving traffic with `94.41 GiB` of HBM3 allocated—`/proc/meminfo` and container `ulimit` told a startlingly different story:

```text
# Inside running athena-qwen4 container:
locked memory (kbytes) (-l): 8192      # Only 8 MiB RLIMIT_MEMLOCK!

# Host /proc/meminfo on athena (478 GiB LPDDR5X):
MemTotal:       502055424 kB  (~478.8 GiB)
MemAvailable:   412575936 kB  (~393.5 GiB)
Shmem:           21528256 kB  (~20.53 GiB)
Unevictable:        39296 kB  (~38.4 MiB!)
Mlocked:            30272 kB  (~29.6 MiB!)
```

Why did `Unevictable` sit at a microscopic `38 MiB`? Reading `vllm/v1/kv_offload/cpu/shared_offload_region.py` and `host_register.py`—and running an instrumented `512 MiB` region test live on `athena`—exposed the exact kernel mechanics:

![Architecture Comparison of x86_64 4 KiB vs ARM64 Grace Hopper 64 KiB SharedOffloadRegion inside /dev/shm/vllm_offload.mmap with cudaHostRegister pin_user_pages GUP Bypassing Unevictable and DualQueueThreadPool O_DIRECT vs FSOffloadingSpec cuFile GDS](/images/vllm-shm-mmap-64k-alignment.jpg)
*Figure 1: Real vLLM V1 host-offload memory plumbing—`SharedOffloadRegion` allocates `/dev/shm/vllm_offload_<engine_id>.mmap` (`tmpfs`), pre-faults pages with `MADV_POPULATE_WRITE`, and pins them for DMA via `cudaHostRegister` (`nvidia.ko` `pin_user_pages_fast()` GUP pins, invisible to `/proc/meminfo` `Unevictable`), before cascading chunks through `DualQueueThreadPool` `O_DIRECT`—or bypassing host RAM completely via `FSOffloadingSpec` `cuFile` GDS.*

1. **POSIX `/dev/shm` Shared Memory (`SharedOffloadRegion`), Not Anonymous Heap**:
   Because vLLM V1 decouples the scheduler process from rank worker processes, secondary-tier managers in the scheduler need zero-copy `memoryview` access to the exact same host KV buffer that GPU workers DMA into. `SharedOffloadRegion` creates `/dev/shm/vllm_offload_<engine_id>.mmap`, verifies capacity upfront via `check_shm_free_space()`, `mmap`s the file `MAP_SHARED`, and pre-faults physical LPDDR5X/DDR5 pages via Linux `madvise(..., MADV_POPULATE_WRITE)` (`21,029 MiB/s`—faulting `512 MiB` in **`24.35 ms`** on Grace Neoverse-V2).
2. **`cudaHostRegister` Pins via Kernel `pin_user_pages` (`GUP`), Not POSIX `mlock()`**:
   Because the buffer already exists as a shared `tmpfs` mapping, workers cannot allocate it via `cudaHostAlloc`; instead they call `cudart.cudaHostRegister(ptr, num_bytes)`. On Linux `6.8` with NVIDIA's `620.70.10` driver, `nvidia.ko` pins the underlying `tmpfs` folios using kernel **`pin_user_pages_fast()` (`FOLL_LONGTERM` GUP)** rather than `mlock()`:
   - **`RLIMIT_MEMLOCK` (`ulimit -l 8192`) is NOT enforced** on `cudaHostRegister` (`512 MiB` pinned cleanly in `119.54 ms`, returning `cudaHostRegister = True`).
   - **`/proc/meminfo` `Unevictable` and `Mlocked` change by `0 kB`**, while **`Shmem` increases by `+580,608 kB`**! Those GUP-pinned `Shmem` pages are **still completely unswappable** (`kswapd` cannot evict elevated-refcount GUP pages), meaning an operator alerting only on `Unevictable` is flying blind right into a cgroup `memory.max` `OOMKilled` (`SIGKILL`)!
3. **Silent Unpinned Fallback (`host_register.py`)**:
   Even on platforms or restricted sandboxes where `cudaHostRegister` returns non-zero, `host_register()` **does not raise an exception**—it logs a single `WARNING: cudaHostRegister failed — transfers will still work but may be slower (unpinned DMA)` and keeps serving with degraded pageable copies! Always grep startup logs for `cudaHostRegister failed` alongside monitoring `Shmem` + `/dev/shm` usage.

---

## 3. The ARM64 `64 KiB` Page-Alignment Tax & Multi-Threaded `O_DIRECT` Scaling

Grace Hopper Ubuntu kernels (`6.8.0-1068-nvidia-64k`) compile with **`CONFIG_ARM64_64K_PAGES=y`** (`getconf PAGESIZE` = **`65,536` bytes**) to reduce TLB pressure across `96 GiB` HBM3 + `480 GiB` LPDDR5X unified address spaces.

Inside `SharedOffloadRegion`, chunk row stride is strictly aligned to the OS page size:

```python
BLOCK_SIZE_ALIGNMENT = mmap.PAGESIZE  # 4,096 B on x86_64  vs.  65,536 B on GH200 ARM64!
```

Even subtler: `CPUOffloadingSpec` sets `SHARED_REGION_PER_RANK = True` (page-aligning *each TP worker's individual slice*), whereas `TieringOffloadingSpec` overrides `SHARED_REGION_PER_RANK = False` (page-aligning the *combined row* across local workers). Benchmarking the exact `round_up()` math on `athena` shows when `64 KiB` pages silently eat 25% of your `/dev/shm` KV budget:

| Model & KV Format | Bytes / Token (Per Worker) | `block_size` (Tokens) | Raw Slice Bytes | x86_64 (`4 KiB`) Efficiency | GH200 (`64 KiB`) Aligned Bytes | GH200 (`64 KiB`) Efficiency |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Llama-3.3-70B` GQA-8 `FP8` (`TP=4`)** | `40,960 B` | `16` | `655,360 B` | `100.0%` | `655,360 B` | **`100.0%`** |
| **`DeepSeek-V3` MLA `FP8` (Replicated)** | `35,136 B` | `16` | `562,176 B` | `99.5%` | `589,824 B` | **`95.3%`** *(`4.7%` pad)* |
| **`DeepSeek-V3` MLA `FP8` (Replicated)** | `35,136 B` | `64` | `2,248,704 B` | `100.0%` | `2,293,760 B` | **`98.0%`** |
| **`Qwen4-35B-A3B` Hybrid `NVFP4` KV (`TP=1`)** | `12,288 B` | `16` | `196,608 B` | `100.0%` | `196,608 B` | **`100.0%`** |
| **`Qwen4-35B-A3B` Hybrid `NVFP4` KV (`TP=4`, Per-Rank)** | `3,072 B` | `16` | `49,152 B` | `100.0%` | `65,536 B` | **`75.0%`** *(**`25.0%` wasted!**)* |
| **`Qwen4-35B-A3B` Hybrid `NVFP4` KV (`TP=4`, Per-Rank)** | `3,072 B` | **`64`** | `196,608 B` | `100.0%` | `196,608 B` | **`100.0%`** *(Fixed)* |

> **ARM64 `64K`-Kernel Rule**: Whenever `NVFP4` KV quantization, hybrid linear/GQA attention (like `Qwen4-35B-A3B`), or high tensor parallelism shrinks `worker_kv_bytes_per_block` below `65,536 B`, set `"block_size": 64` inside `kv_connector_extra_config` so multiple GPU blocks coalesce into a `64 KiB`-aligned chunk with zero `/dev/shm` padding waste.

### `vllm.fs_io_C` `O_DIRECT` Benchmark: Bind-Mounted XFS vs. Docker `overlayfs`

Next, we benchmarked vLLM's compiled C++ `batch_store_block` / `batch_load_block` engine (`vllm.fs_io_C`, driven by `FileSystemTierManager`'s `DualQueueThreadPool` across `128 × 2 MiB = 256 MiB` of random KV payloads) comparing a bind-mounted host **XFS** volume (`/mnt/extra`) against the container's default **`overlayfs`** (`/tmp` backed by NVMe):

| Target Mount Inside Container | `probe_o_direct()` | Threads (`n_read` / `n_write`) | Store Write Throughput | Load Read Promotion Throughput |
| :--- | :---: | :---: | :---: | :---: |
| **Bind-Mounted Host XFS (`/mnt/extra`)** | `True` | `1` | `2,584.5 MiB/s` (`99.1 ms`) | `3,484.1 MiB/s` (`73.5 ms`) |
| **Bind-Mounted Host XFS (`/mnt/extra`)** | `True` | `4` | `2,705.1 MiB/s` (`94.6 ms`) | `5,568.6 MiB/s` (`46.0 ms`) |
| **Bind-Mounted Host XFS (`/mnt/extra`)** | `True` | **`16`** *(vLLM default)* | **`2,707.2 MiB/s`** (`94.6 ms`) | **`6,099.2 MiB/s`** (`42.0 ms`) |
| **Container `overlayfs` (`/tmp` on NVMe)** | `True` | `1` | `1,421.7 MiB/s` (`180.1 ms`) | `3,471.5 MiB/s` (`73.7 ms`) |
| **Container `overlayfs` (`/tmp` on NVMe)** | `True` | **`16`** *(vLLM default)* | **`1,421.9 MiB/s`** (`180.0 ms`) | **`4,829.8 MiB/s`** (`53.0 ms`) |

Notice the subtle trap: modern Linux `6.8` `overlayfs` over NVMe actually passes `probe_o_direct("/tmp") == True`—so vLLM logs zero warning!—yet atomic temp-file creation + `os.replace()` across `overlayfs` upperdir metadata caps writes at **`1,421.9 MiB/s` (`1.90×` slower)** with flat `1 -> 16` thread scaling. Always bind-mount a raw host XFS/ext4 directory (`-v /mnt/nvme/vllm-kv:/var/cache/vllm-nvram`) for `FileSystemTierManager` and `LMCacheConnectorV1`.

---

## 4. Sovereign Multi-Engine Co-Residency on One `GH200` Behind Eluvix Switchyard

Why does memory tiering and NVLink-C2C matter so much in day-to-day operations? Because real sovereign infrastructure rarely dedicates an entire `$30,000+` Grace Hopper node to a single model.

On `athena`, **`96,678 MiB / 97,871 MiB` (`98.8%`)** of HBM3 is continuously occupied by **four specialized inference engines** running side-by-side—leaving just `1.17 GiB` of unallocated HBM3 headroom while `393 GiB` of coherent LPDDR5X sits ready across the **`900 GB/s` bidirectional NVLink-C2C** fabric:

![Eluvix Sovereign Switchyard and MCP Gateway Topology Routing Into Four Co-Resident Engines on an NVIDIA GH200 480GB Node Using 94.4 of 95.6 GiB HBM3 Plus 480 GiB NVLink-C2C LPDDR5X MoE Expert Spillover](/images/gh200-eluvix-four-engine-topology.jpg)
*Figure 2: Live four-engine sovereign topology on `athena` (`94.4 / 95.6 GiB` HBM3)—Eluvix's Switchyard & MCP `2025-06-18` server steers frontier/long-context workloads to `Qwen4-35B-A3B-FP8` (`58.2 GiB` HBM, `NVFP4` KV, `1M` context), general/multimodal turns to `Caveling-2-Mini` (`16.8 GiB` HBM with cold MoE experts spilled over `900 GB/s` NVLink-C2C to `480 GiB` LPDDR5X), safety checks to `Qwen3Guard-Gen-4B` (`12.3 GiB`), and speech transcription to `Whisper-Large-v3` (`7.1 GiB`).*

### Live End-to-End Benchmarks Through Eluvix (`Switchyard` + `eluvix-mcp`)

We connected **Eluvix** (`egressPolicy: "local-only"`, `kvPrefixAffinity: true`, `cost-complexity` Switchyard + `eluvix-mcp` stdio `2025-06-18`) to `athena`'s live engines and measured exact tokenizer-reported streaming performance (`stream_options: { include_usage: true }`):

| Workload Routed via Eluvix | Selected GH200 Engine | HBM3 Resident | Prompt Tokens | TTFT (`ms`) | Decode Throughput | Cost |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **`88K`-Token Cold Telemetry Analysis** | `Qwen/Qwen4-35B-A3B-FP8` (`vLLM`, `NVFP4` KV, `MTP=3`) | `58.17 GiB` | `88,380` | `1,941.4 ms` | **`479.3 tok/s`** | `$0.00` |
| **`88K`-Token Warm Follow-Up (`kvPrefixAffinity`)** | `Qwen/Qwen4-35B-A3B-FP8` (`vLLM`, Prefix Hit) | `58.17 GiB` | `88,380` | **`113.5 ms`** *(**`17.1×` faster**)* | **`447.5 tok/s`** | `$0.00` |
| **`7.4K`-Token Cold -> Warm Multi-Turn** | `Qwen/Qwen4-35B-A3B-FP8` (`vLLM`, Prefix Hit) | `58.17 GiB` | `~7,385` | `370.5 ms -> 106.3 ms` *(**`3.49×`**)* | `~286 tok/s` | `$0.00` |
| **Interactive Chat / Multimodal (`MoE` C2C Spill)** | `caveling-2-mini` (`26B` `NVFP4` + `--n-cpu-moe 99`) | **`16.82 GiB`** | `36` | **`261.4 ms`** | **`58.0 tok/s`** | `$0.00` |
| **Agentic MCP `2025-06-18` `eluvix_route_chat`** | `eluvix-mcp` stdio (`17` tools) -> `gh200-qwen4-35b` | Shared | `14` | `< 120 ms` | Native NDJSON | `$0.00` |

Two architectural takeaways jump straight out of these measurements:

1. **Why NVLink-C2C + Sparse MoE Breaks the Weight-Offload Roofline Wall**:
   On a PCIe Gen5 x16 server (`~52 GB/s`), offloading half of a dense 70B model craters single-stream decode to `0.74–1.47 tok/s`. On `athena`, `Caveling-2-Mini` (`26.07B` parameters) keeps attention, norms, multimodal `mmproj`, and its `dspark` speculative draft model in `16.82 GiB` of HBM3 while spilling MoE expert FFN weights (`--n-cpu-moe 99`, equivalent to vLLM's `--cpu-offload-gb <N> --cpu-offload-params experts`) into Grace LPDDR5X. Because MoE routing activates only a small subset of experts per token *and* NVLink-C2C delivers `~450+ GB/s` unidirectional coherent bandwidth (`~9×` PCIe Gen5), single-stream decode sustains a crisp **`58.0 tok/s`**—freeing `~20+ GiB` of HBM3 so `Qwen4-35B-A3B-FP8` can hold a **1,048,576-token `NVFP4` KV arena** alongside `Qwen3Guard-Gen-4B` and `Whisper-Large-v3`!
2. **Compiler-Enforced Hygiene in Eluvix (`@eluvix/router-core/vllm-offload`)**:
   Instead of hand-crafting brittle JSON strings, configuring **HBM + NVRAM Offload** on a `vllmNode` inside the **Eluvix Visual Node Routing Editor** now compiles hardened `vllm-offload.sh` scripts, `lmcache_config.yaml` (`use_odirect: true`, `save_decode_cache: false`), and Docker Compose overrides (`ipc: host` + dedicated host NVMe bind mounts, never `overlayfs`), while static graph diagnostics (`VLLM_OFFLOAD_CONFLICT` and `VRAM_OVERCOMMIT`) flag `NixlConnector` vs. `OffloadingConnector` collisions and out-of-bounds prefetch ratios before deployment.

```bash
# Exact GH200-verified vLLM V1 Tiered KV + Selective MoE UVA Offload Command Emitted by Eluvix:
mkdir -p /mnt/extra/vllm-kv

vllm serve Qwen/Qwen4-35B-A3B-FP8 \
  --gpu-memory-utilization 0.88 \
  --kv-cache-dtype nvfp4 \
  --enable-prefix-caching \
  --cpu-offload-gb 32 \
  --cpu-offload-params experts \
  --kv-transfer-config '{
    "kv_connector": "OffloadingConnector",
    "kv_role": "kv_both",
    "kv_connector_extra_config": {
      "spec_name": "TieringOffloadingSpec",
      "cpu_bytes_to_use": 34359738368,
      "block_size": 64,
      "eviction_policy": "arc",
      "secondary_tiers": [
        {
          "type": "fs",
          "root_dir": "/mnt/extra/vllm-kv",
          "n_read_threads": 16,
          "n_write_threads": 16
        }
      ]
    }
  }'
```

---

## 5. Head-to-Head Against Modern `FP8` Models on `GH200`: Safetensors Anatomy, `128×128` Fidelity, Batch Scaling, and Reasoning Latency

Whenever engineers debate `FP8` versus 4-bit formats (`NVFP4`, `MXFP4`, `AWQ`) or unquantized `BF16` for tiered and co-resident serving, two myths dominate: first, that an `"FP8"` model is uniformly quantized per-tensor at `1 byte/param`; second, that single-stream `tok/s` tells you how two formats behave under batch concurrency, long-context prefill, or multi-step `<think>` reasoning.

To ground that comparison in real weights and live Hopper silicon—without evicting a single active container on `athena`—we ran a four-part audit across `athena`'s cached frontier checkpoints and live `vLLM` / `llama.cpp` engines.

![Split-Panel Comparison of Qwen4-35B-A3B-FP8 56.0 GiB Safetensors Anatomy and GH200 SM90 Native FP8 W8A8 2,996 tok/s Throughput Crossover vs NVFP4 NVLink-C2C Spill and Dense BF16](/images/gh200-fp8-vs-nvfp4-comparison.jpg)
*Figure 3: Measured FP8 reality on `athena`—(left) safetensors header dissection of `Qwen4-35B-A3B-FP8` (`56.03 GiB`) revealing three distinct precision tiers (`30.75 GiB` `128×128` `FP8` routed experts, `19.1 GiB` `FP8` `ple_ngram` lookup table, and `809` modules totaling `6.2 GiB` kept in `BF16`), and (right) live `GH200` `SM90` throughput/energy scaling where native `FP8` `W8A8` hits `2,996.3 tok/s` (`7.22 tok/J`) at `C = 16` while `NVFP4 + C2C` preserves a `16.8 GiB` HBM3 footprint.*

### 5.1 Safetensors Dissection: Why Modern `"FP8"` Checkpoints Are Hybrid Precision Hierarchies

Parsing the raw `.safetensors` binary headers across three frontier checkpoints cached in `/mnt/extra/hf/hub` on `athena` immediately explains why naive `"N billion × 1 byte"` HBM capacity estimates fail in production:

| Cached Checkpoint on `athena` | On-Disk Size | `quantization_config` Scheme | Routed MoE Experts | PLE / N-Gram Lookup | Excluded `BF16` Modules (`Attn` / `Shared` / `Embed` / `Vision`) | Scale Overhead |
| :--- | :---: | :--- | :---: | :---: | :---: | :---: |
| **`Qwen/Qwen4-35B-A3B-FP8`** *(33 shards)* | **`56.03 GiB`** | `128×128` `FP8` + dynamic `1×128` act (`809` skipped) | `30.75 GiB` (`F8_E4M3`) | **`19.07 GiB`** (`F8_E4M3` + `0.04 GiB` `BF16`) | **`6.19 GiB` `BF16`** (attn/shared, embed/head, vision, MTP) | `8 MiB` (`F32`) |
| **`zai-org/GLM-5.3-Flash`** *(62 shards)* | **`305.79 GiB`** | `128×128` `FP8` + dynamic `1×128` act (`1,509` skipped) | **`290.25 GiB`** (`F8_E4M3`) | `0.03 GiB` (`BF16`) | **`12.90 GiB` `BF16`** + `2.56 GiB` `FP8` attn (`9.49` attn/shared, `2.36` embed, `1.02` vision) | `73 MiB` (`F32`) |
| **`deepseek-ai/DeepSeek-V4.1-Flash-1017`** *(48 shards)* | **`475.25 GiB`** | **`32×32` `UE8M0` `MXFP8`** + **`expert_dtype: "fp4"`** | **`253.13 GiB` `FP4`** (`I8` packed) + `6.33 GiB` MTP `FP4` | **`183.40 GiB`** (`F8_E4M3`) | **`3.68 GiB` `BF16`** + `6.60 GiB` `FP8` attn/MTP | **`21.95 GiB`** (`F8_E8M0`) |

Three hardware-co-design lessons jump straight out of those byte totals:

1. **Why `"Qwen4-35B-A3B-FP8"` Occupies `56.03 GiB` on Disk (`58.17 GiB` HBM3) Instead of `32.6 GiB`**:
   First, Qwen4's Per-Layer Embedding (`ple.ple_embedding.ngram_embedding`, `10,000,000` 3-gram rows × `2,048` width) adds **`19.07 GiB` of `F8_E4M3` lookup tables** on top of the `30.75 GiB` of routed MoE experts. Second, `modules_to_not_convert` explicitly exempts **`809` sensitive modules (`6.19 GiB`)**—every `linear_attn`, `self_attn`, `shared_expert`, hyper-connection mixer, router gate, token embedding, and vision block remains in full **`BF16`**!
2. **Why Block-Scaled `FP8` MoEs Pair Ideally with Selective NVLink-C2C UVA Offload**:
   Look at `GLM-5.3-Flash` (`305.79 GiB`): it cannot fit into `96 GiB` of HBM3 as a monolithic deployment, yet **`94.9%` (`290.25 GiB`)** of its bytes sit inside sparse routed `F8_E4M3` experts while dense attention, norms, and embeddings total just **`~15.5 GiB`**. On a `GH200 480GB`, pinning the `15.5 GiB` dense backbone in HBM3 and passing `--cpu-offload-gb 291 --cpu-offload-params experts` stages all `290.25 GiB` of `FP8` experts inside Grace's `480 GiB` LPDDR5X (`1 byte/weight` over `900 GB/s` NVLink-C2C—half the C2C transfer traffic of `BF16` experts with zero `W4A16` bit-unpacking overhead). Even on `Qwen4-35B-A3B-FP8`, offloading `ngram_embedding` (`--cpu-offload-params ngram_embedding`) reclaims **`19.07 GiB` of HBM3** at near-zero bandwidth cost because each token gathers only `O(1)` n-gram rows.
3. **Why Next-Gen Checkpoints Split Precision by Operator Arithmetic Intensity (`DeepSeek-V4.1`)**:
   Dense/batched attention projections are compute-bound on Hopper/Blackwell (`W8A8` `FP8`/`MXFP8`), whereas sparse `top-6-of-384` MoE experts are memory-bandwidth-bound at low batch sizes (`FP4` cuts expert bytes in half from `~506 GiB` `FP8` to `253.13 GiB` `FP4` + `21.95 GiB` `E8M0` scales).

### 5.2 Numerical Fidelity on Real `Qwen4` Tensors & the `1,144×` BOS Sink Activation Cliff

Using `athena`'s 72 Grace ARM64 cores (`CUDA_VISIBLE_DEVICES=""`, zero GPU memory touched), we loaded six real `BF16` weight matrices directly from `Qwen4-35B-A3B-FP8` shards and quantized each across all five modern formats:

| Real `Qwen4-35B-A3B` Tensor (`BF16` Ground Truth) | Shape (`Max/Med`) | `128×128` `FP8` (`FP32` Scale) | Per-Tensor `FP8` (`FP32` Scale) | `32×32` `MXFP8` (`UE8M0` Scale) | `1×16` `NVFP4` (`E4M3`+`FP32`) | `1×32` `MXFP4` (`UE8M0` Scale) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`layers.3.self_attn.q_proj`** | `8192×2048` (`78.1×`) | **`31.57 dB`** *(MaxErr `0.020`)* | `31.54 dB` *(MaxErr `0.041`)* | `31.49 dB` *(MaxErr `0.063`)* | `20.59 dB` *(MSE **`12.5×` worse**)* | `17.90 dB` *(MSE **`23.3×` worse**)* |
| **`layers.3.self_attn.o_proj`** | `2048×4096` (`82.3×`) | **`31.61 dB`** *(MaxErr `0.027`)* | `31.50 dB` *(MaxErr `0.044`)* | `31.50 dB` *(MaxErr `0.039`)* | `20.58 dB` *(MSE **`12.7×` worse**)* | `17.92 dB` *(MSE **`23.4×` worse**)* |
| **`layers.3.shared_expert.down_proj`** | `2048×512` (`50.7×`) | **`31.58 dB`** *(MaxErr `0.021`)* | `31.54 dB` *(MaxErr `0.023`)* | `31.50 dB` *(MaxErr `0.027`)* | `20.59 dB` *(MSE **`12.6×` worse**)* | `17.84 dB` *(MSE **`23.7×` worse**)* |
| **`layers.2.linear_attn.out_proj`** | `2048×4096` (`61.3×`) | **`31.58 dB`** *(MaxErr `0.029`)* | `31.51 dB` *(MaxErr `0.031`)* | `31.50 dB` *(MaxErr `0.027`)* | `20.54 dB` *(MSE **`12.7×` worse**)* | `18.13 dB` *(MSE **`22.2×` worse**)* |
| **`layers.23.self_attn.q_proj`** | `8192×2048` (`93.1×`) | **`31.59 dB`** *(MaxErr `0.028`)* | `31.55 dB` *(MaxErr `0.045`)* | `31.50 dB` *(MaxErr `0.031`)* | `20.62 dB` *(MSE **`12.5×` worse**)* | `17.86 dB` *(MSE **`23.6×` worse**)* |

On static weights, `128×128` `FP8` delivers an **`11.0 dB` SQNR advantage (`12.5×` lower MSE)** over `NVFP4` (`13.7 dB` / `23.3×` over `MXFP4`) and halves peak elementwise error compared to per-tensor `FP8` (`0.0198` vs. `0.0407`). Where per-tensor `FP8` truly breaks is **dynamic activations** (`W8A8`): injecting the exact `1,144.0` Token-0 BOS `SiLU_and_Mul` sink spike we measured on `athena` into a `64 × 4096` post-gate activation batch (`std = 0.03`) forces per-tensor `FP8`'s scale to `1144 / 448 = 2.554`, pushing normal channels into subnormal/zero underflow:

- **Per-Tensor Dynamic `FP8`**: Non-sink token SQNR drops **`5.49 dB` (`31.80 -> 26.31 dB`, `3.54×` higher MSE)** and **flushes `6.6%` of non-zero activations across every token in the batch to `0.0`**.
- **`1×128` Token-Group Dynamic `FP8`** (`Qwen4` / `GLM-5.3` `"act_per_tensor": false`): Isolates the spike to a single `128`-wide tile on Token 0, holding **`31.80 dB` (`0.0%` flushed to zero)** on tokens `1..63` and **`31.73 dB`** across the other `3,968` channels of Token 0 itself (`1×32` `MXFP8` `UE8M0` lands at **`31.52 dB`**, `0.0%` flushed).

### 5.3 Live `GH200` Concurrency (`C = 1..16`), GPU Energy (`tok/J`), and `47K` Context Scaling

Why keep `Qwen4-35B-A3B-FP8` resident in `58.17 GiB` of HBM3 when `Caveling-2-Mini-NVFP4` (`26B` MoE + C2C spill) needs only `16.82 GiB`? Because on Hopper `SM90` (`cutlass_scaled_mm_supports_fp4(sm_90) == False`), **`FP8` executes natively on `W8A8` Tensor Cores (`1,979 TFLOPS` dense)** whereas `NVFP4` must dequantize to `BF16`/`FP16` (`W4A16`) and stream expert weights across NVLink-C2C. Sweeping batch concurrency (`256` output tokens/req, sampled alongside `nvidia-smi` `power.draw` at `120 ms` intervals) exposes the massive multi-user divergence:

| Live Engine on `athena` (`GH200 480GB`) | Precision & KV Regime | Concurrency (`C`) | Aggregate Throughput | Per-Stream Decode | `p50` TTFT | Mean / Peak GPU Power | Energy Efficiency |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Qwen/Qwen4-35B-A3B-FP8`** *(58.2 GiB HBM)* | `SM90` `128×128` `FP8` `W8A8` + `NVFP4` KV (`MTP=3`) | `1` | `398.2 tok/s` | **`423.8–459.4 tok/s`** | `37.6 ms` | `164.5 W` / `227.3 W` | `2.42 tok/J` |
| **`Qwen/Qwen4-35B-A3B-FP8`** *(58.2 GiB HBM)* | `SM90` `128×128` `FP8` `W8A8` + `NVFP4` KV (`MTP=3`) | `4` | `1,050.1 tok/s` | `321.0 tok/s` | `155.1 ms` | `321.3 W` / `362.3 W` | `3.27 tok/J` |
| **`Qwen/Qwen4-35B-A3B-FP8`** *(58.2 GiB HBM)* | `SM90` `128×128` `FP8` `W8A8` + `NVFP4` KV (`MTP=3`) | `8` | `1,813.6 tok/s` | `275.9 tok/s` | `144.7 ms` | `366.1 W` / `409.1 W` | `4.95 tok/J` |
| **`Qwen/Qwen4-35B-A3B-FP8`** *(58.2 GiB HBM)* | `SM90` `128×128` `FP8` `W8A8` + `NVFP4` KV (`MTP=3`) | **`16`** | **`2,996.3 tok/s`** | **`223.7 tok/s`** | `147.2 ms` | `415.3 W` / `468.0 W` | **`7.22 tok/J`** |
| **`Caveling-2-Mini-NVFP4`** *(16.8 GiB HBM)* | `26B` MoE `NVFP4` `W4A16` + `C2C` Spill (`dspark`) | `1` | `62.5 tok/s` | `71.9 tok/s` | `199.4 ms` | `153.9 W` / `183.3 W` | `0.41 tok/J` |
| **`Caveling-2-Mini-NVFP4`** *(16.8 GiB HBM)* | `26B` MoE `NVFP4` `W4A16` + `C2C` Spill (`dspark`) | `4` | **`88.3 tok/s`** *(ceiling)* | `27.1 tok/s` | `685.3 ms` | `139.5 W` / `162.5 W` | `0.63 tok/J` |
| **`Qwen/Qwen3Guard-Gen-4B`** *(12.3 GiB HBM)* | Dense `4B` `BF16` `W16A16` + `BF16` KV | `1` | `268.0 tok/s` | `278.4 tok/s` | `35.3 ms` | `386.7 W` / `435.9 W` | `0.69 tok/J` |
| **`Qwen/Qwen3Guard-Gen-4B`** *(12.3 GiB HBM)* | Dense `4B` `BF16` `W16A16` + `BF16` KV | `4` | `1,031.3 tok/s` | `274.1 tok/s` | `57.9 ms` | `359.9 W` / `361.2 W` | `2.87 tok/J` |

Look at how starkly those numbers separate the three regimes:
- **Outrunning a `4B` Dense `BF16` Model with a `35B` `FP8` MoE**: At `C = 1`, `Qwen4-35B-A3B-FP8` (`3B` active `FP8` weights + `MTP=3`) decodes **`1.52×` faster** (`423.8` vs. `278.4 tok/s`) at **`3.5×` higher tokens per Joule** (`2.42` vs. `0.69 tok/J`) than a dense `4B` `BF16` model (`8 GB` of `BF16` weights streamed per token vs. `~3 GB` of active `FP8` weights!).
- **`33.9×` Aggregate Throughput Advantage Under Batch Load**: Moving from `C = 1` to `C = 16`, `Qwen4-35B-A3B-FP8` scales **`7.52×` in aggregate throughput (`398.2 -> 2,996.3 tok/s`)** while steady-state per-stream decode at `C = 16` still holds **`223.7 tok/s`** — and the aggregate `2,996.3 tok/s` at `415 W` works out to **`7.22 tok/J`**. (The two are different measurements — the aggregate rate includes prefill, so it is not `223.7 × 16`.) By contrast, `Caveling-2-Mini-NVFP4` (`--n-cpu-moe 99`) saturates Grace CPU + NVLink-C2C expert dispatch around **`88.3 tok/s`** at `C = 4`.

The gap widens even further on **long-context prefill**, where compute-bound prompt ingestion hits Hopper's native `FP8` Tensor Cores squarely:

| Prompt Scale | `Qwen4-35B-A3B-FP8` Cold TTFT (`Prefill tok/s`) | `Qwen4-35B-A3B-FP8` Warm Prefix TTFT | `Caveling-2-Mini-NVFP4` (`+C2C`) Cold TTFT (`Prefill tok/s`) | `Caveling-2-Mini-NVFP4` Warm Prefix TTFT | Cold Prefill Speedup (`FP8 / NVFP4+C2C`) |
| :---: | :---: | :---: | :---: | :---: | :---: |
| **`~850` tok** | `105.4 ms` (`7,811 tok/s`) | `97.9 ms` (`1.1×`) | `478.1 ms` (`1,878 tok/s`) | `344.2 ms` (`1.4×`) | **`4.5×` faster TTFT** |
| **`~5,900` tok** | `125.0 ms` (**`47,548 tok/s`**) | `108.3 ms` (`1.2×`) | `3,101.7 ms` (`2,151 tok/s`) | `372.5 ms` (`8.3×`) | **`24.8×` faster TTFT** |
| **`~23,600` tok** | `501.5 ms` (**`46,994 tok/s`**) | **`107.9 ms`** (`4.6×`) | `13,589.2 ms` (`1,954 tok/s`) | `466.5 ms` (**`29.1×`**) | **`27.1×` faster TTFT** |
| **`47,070` tok** | `991.7 ms` (**`47,463 tok/s`**) | **`109.2 ms`** (`9.1×`) | — *(exceeds interactive budget)* | — | — |
| **`88,380` tok** | `1,941.4 ms` (**`45,524 tok/s`**) | **`113.5 ms`** (**`17.1×`**) | — *(`131K` max ctx)* | — | — |

Notice how KV-cache quantization also acts as a **linear NVMe `O_DIRECT` bandwidth multiplier** for `TieringOffloadingSpec` and `FSOffloadingSpec`: at `athena`'s measured **`6,099.2 MiB/s` XFS `O_DIRECT` read rate**, restoring `Llama-3.3-70B` (`TP=1`) KV blocks from NVMe runs at `~19,517 tok/s` in `BF16` (`320 KiB/tok`), **`~39,035 tok/s` in `FP8` (`160 KiB/tok`, `2.0×`)**, and—on `Qwen4-35B-A3B`'s hybrid linear/GQA `NVFP4` KV (`12 KiB/tok`)—an astonishing **`~520,465 tok/s` from NVMe** (`11.4×` faster than cold `45.5K tok/s` GPU prefill, making NVMe tiering overwhelmingly net-positive even before `cuFile` GDS!).

### 5.4 Deterministic Engineering Quality & the Compound `<think>` Wall-Clock Penalty

Finally, we ran five deterministic systems-engineering tasks (`temperature = 0`, `max_tokens = 2048`) head-to-head against both reasoning models to measure accuracy alongside `<think>` token overhead and total wall-clock time-to-answer:

| Verification Task (`temperature = 0`, `max_tokens = 2048`) | `Qwen4-35B-A3B-FP8` Result & Wall Time | `Caveling-2-Mini-NVFP4` Result & Wall Time | Wall-Clock Ratio |
| :--- | :--- | :--- | :---: |
| **1. OCP `FP8 E4M3FN` Hex Decode (`0x7E = 448.0`, `0x7F = NaN`)** | **PASS** in **`1.00 s`** (`428` tok @ `446.2 tok/s`) | **FAIL (Timeout @ `2,048` `<think>` tok)** in **`31.11 s`** *(spun second-guessing IEEE `Inf` vs. `E4M3FN` `448`)* | **`31.1×` faster** |
| **2. ARM64 `64 KiB` Padding Math (`49,152 -> 65,536 B`)** | **PASS** (`75%` / `25%`) in **`0.52 s`** (`218` tok) | **PASS** (`75.0%` / `25.0%`) in **`2.55 s`** (`172` tok) | **`4.9×` faster** |
| **3. `align_odirect_range()` Python Synthesis (`4` Unit Asserts)** | **PASS** (`exec` verified) in **`1.41 s`** (`604` tok @ `440.3 tok/s`) | **PASS** (`exec` verified) in **`31.53 s`** (`1,944` tok @ `62.1 tok/s`) | **`22.4×` faster** |
| **4. `TieringOffloadingSpec` `secondary_tiers` Diagnosis** | **PASS** (identifies object/dict schema vs. string) in **`1.97 s`** (`759` tok) | **PASS** (identifies tier-spec objects, `1,983` `<think>` tok) in **`30.71 s`** (`2,048` tok) | **`15.6×` faster** |
| **5. SSRF `dns.lookup` -> `fetch` TOCTOU / DNS Rebinding Fix** | **PASS** (names DNS rebinding + IP pinning) in **`2.08 s`** (`779` tok) | **PASS** (names DNS rebinding + single resolve) in **`11.18 s`** (`640` tok) | **`5.4×` faster** |
| **5-Task Engineering Suite Total** | **`5 / 5` Passed in `6.98 s` Total** | **`4 / 5` Passed in `107.08 s` Total** | **`15.3×` faster** |

Look closely at Task #3 (`align_odirect_range`): **both models wrote 100% bug-free Python that passed all four `O_DIRECT` alignment assertions**, yet `Caveling-2-Mini-NVFP4` took **`31.53 seconds` vs. `1.41 seconds` (`22.4×` slower)**! With reasoning models, lower bit precision and smaller capacity often lengthen internal `<think>` self-verification chains (`1,829` vs. `170` reasoning chunks) *at the exact same time* that `W4A16` + C2C offload runs `7×` slower per token—creating a **quadratic-feeling latency penalty (`tokens × ms/token`)** on hard synthesis tasks unless an L7 router like Eluvix Switchyard escalates complex/code prompts to the HBM-resident `FP8` engine while keeping lightweight chat and multimodal turns on the `16.8 GiB` `NVFP4` worker.

---

## 6. Reproducible GH200 & ARM64 `64K` Preflight Auditor (`gh200_vllm_offload_audit.py`)

We distilled every failure mode uncovered on `athena`—`secondary_tiers` dictionary validation, the two-stage `offload_prefetch_step >= 1` rule, `/dev/shm` `SharedOffloadRegion` capacity checks, `cudaHostRegister` GUP `Shmem` OOM budgeting, ARM64 `64 KiB` `SHARED_REGION_PER_RANK` padding waste, and Docker `overlayfs` write penalties—into a zero-dependency Python 3.12+ preflight auditor verified directly inside `athena-qwen4`:

```python
#!/usr/bin/env python3
"""gh200_vllm_offload_audit.py — Empirical preflight auditor for vLLM V1
OffloadingConnector, SharedOffloadRegion (/dev/shm + 64K ARM64 pages),
FSOffloadingSpec (cuFile GDS), and OffloadConfig (UVA / Prefetch).

Verified on NVIDIA GH200 480GB (Linux 6.8.0-1068-nvidia-64k, vLLM 0.1.dev26393).
Run self-tests: python3 gh200_vllm_offload_audit.py
"""
from __future__ import annotations

import unittest
from dataclasses import dataclass
from typing import Any


def round_up(x: int, align: int) -> int:
    return ((x + align - 1) // align) * align


@dataclass(frozen=True)
class HostEnvelope:
    page_size_bytes: int = 65536          # 64 KiB on Grace Hopper 64k kernels (4096 on x86_64)
    shm_free_bytes: int = 240 * (1 << 30) # /dev/shm free capacity (64 MiB default in Docker!)
    host_ram_avail_bytes: int = 393 * (1 << 30)
    has_nvlink_c2c: bool = True
    is_overlayfs_target: bool = False


@dataclass(frozen=True)
class AuditFinding:
    severity: str  # "ERROR" | "WARN"
    code: str
    detail: str


def compute_shared_region_layout(
    worker_kv_bytes_per_token: int,
    tokens_per_block: int,
    blocks_per_chunk: int,
    cpu_bytes_to_use: int,
    world_size: int = 1,
    replicated_layout: bool = False,
    per_rank_shared_region: bool = False,
    page_size_bytes: int = 65536,
) -> dict[str, float | int]:
    """Mirrors vllm.v1.kv_offload.cpu.spec.CPUOffloadingSpec.__init__ math.

    Note: CPUOffloadingSpec sets SHARED_REGION_PER_RANK = True (aligning each rank's
    slot to mmap.PAGESIZE), while TieringOffloadingSpec sets SHARED_REGION_PER_RANK = False
    (aligning the combined row across local ranks).
    """
    num_copies = 1 if replicated_layout else world_size
    raw_worker_chunk = worker_kv_bytes_per_token * tokens_per_block * blocks_per_chunk
    raw_total_chunk = raw_worker_chunk * num_copies
    if per_rank_shared_region and not replicated_layout:
        aligned_chunk = world_size * round_up(raw_worker_chunk, page_size_bytes)
    else:
        aligned_chunk = round_up(raw_total_chunk, page_size_bytes)
    num_chunks = cpu_bytes_to_use // aligned_chunk if aligned_chunk > 0 else 0
    efficiency = (raw_total_chunk / aligned_chunk) if aligned_chunk > 0 else 0.0
    return {
        "raw_chunk_bytes": raw_total_chunk,
        "aligned_chunk_bytes": aligned_chunk,
        "num_chunks": num_chunks,
        "usable_kv_bytes": num_chunks * raw_total_chunk,
        "padding_efficiency": round(efficiency, 4),
    }


def validate_vllm_v1_offload(
    host: HostEnvelope,
    kv_transfer_extra: dict[str, Any] | None,
    offload_backend: str = "none",
    cpu_offload_gb: float = 0.0,
    offload_group_size: int = 0,
    offload_num_in_group: int = 1,
    offload_prefetch_step: int = 1,
    worker_kv_bytes_per_token: int = 12288,
    tokens_per_block: int = 16,
    blocks_per_chunk: int = 1,
    world_size: int = 1,
) -> list[AuditFinding]:
    findings: list[AuditFinding] = []
    valid_specs = {"CPUOffloadingSpec", "TieringOffloadingSpec", "FSOffloadingSpec"}
    valid_tier_types = {"fs", "p2p", "obj", "kvcr", "example"}

    # 1. OffloadConfig two-stage validation (Field(ge=0) vs @model_validator >= 1)
    if offload_backend == "prefetch" or offload_group_size > 0:
        if offload_group_size <= 0:
            findings.append(AuditFinding("ERROR", "PREFETCH_GROUP_ZERO", "offload_group_size must be > 0."))
        elif offload_num_in_group < 1 or offload_num_in_group > offload_group_size:
            findings.append(AuditFinding("ERROR", "PREFETCH_NUM_OUT_OF_RANGE", "1 <= num_in_group <= group_size required."))
        if offload_prefetch_step < 1:
            findings.append(
                AuditFinding(
                    "ERROR",
                    "PREFETCH_STEP_UNDERFLOW",
                    "OffloadConfig.validate_offload_config rejects offload_prefetch_step < 1 despite Field(ge=0).",
                )
            )

    if not kv_transfer_extra:
        return findings

    spec_name = kv_transfer_extra.get("spec_name", "CPUOffloadingSpec")
    if spec_name not in valid_specs and not kv_transfer_extra.get("spec_module_path"):
        findings.append(AuditFinding("ERROR", "UNKNOWN_OFFLOAD_SPEC", f"Unsupported spec_name={spec_name!r}."))
        return findings

    if spec_name in ("CPUOffloadingSpec", "TieringOffloadingSpec"):
        cpu_bytes = int(kv_transfer_extra.get("cpu_bytes_to_use", 0) or 0)
        if cpu_bytes <= 0:
            findings.append(AuditFinding("ERROR", "MISSING_CPU_BYTES", "cpu_bytes_to_use > 0 is mandatory."))
        else:
            if cpu_bytes > host.shm_free_bytes:
                findings.append(
                    AuditFinding(
                        "ERROR",
                        "SHM_CAPACITY_EXCEEDED",
                        f"SharedOffloadRegion requires {cpu_bytes} B in /dev/shm (only {host.shm_free_bytes} B free).",
                    )
                )
            if cpu_bytes + int(cpu_offload_gb * (1 << 30)) > int(0.85 * host.host_ram_avail_bytes):
                findings.append(
                    AuditFinding(
                        "WARN",
                        "GUP_SHMEM_OOM_RISK",
                        "cudaHostRegister pins /dev/shm via GUP (invisible to Unevictable); budget exceeds 85% available RAM.",
                    )
                )

            layout = compute_shared_region_layout(
                worker_kv_bytes_per_token=worker_kv_bytes_per_token,
                tokens_per_block=tokens_per_block,
                blocks_per_chunk=blocks_per_chunk,
                cpu_bytes_to_use=cpu_bytes,
                world_size=world_size,
                per_rank_shared_region=(spec_name == "CPUOffloadingSpec"),
                page_size_bytes=host.page_size_bytes,
            )
            if float(layout["padding_efficiency"]) < 0.85:
                findings.append(
                    AuditFinding(
                        "WARN",
                        "PAGE_64K_PADDING_WASTE",
                        f"Padding efficiency is {layout['padding_efficiency']*100:.1f}% on {host.page_size_bytes}B pages; raise block_size.",
                    )
                )

    if spec_name == "TieringOffloadingSpec":
        if int(kv_transfer_extra.get("store_threshold", 0)) >= 2:
            findings.append(AuditFinding("ERROR", "STORE_THRESHOLD_UNSUPPORTED", "TieringOffloadingSpec forbids store_threshold >= 2."))
        tiers = kv_transfer_extra.get("secondary_tiers", [])
        if not isinstance(tiers, list):
            findings.append(AuditFinding("ERROR", "SECONDARY_TIERS_NOT_LIST", "secondary_tiers must be a list of dicts."))
        else:
            for idx, item in enumerate(tiers):
                if not isinstance(item, dict):
                    findings.append(
                        AuditFinding(
                            "ERROR",
                            "SECONDARY_TIER_NOT_DICT",
                            f"secondary_tiers[{idx}]={item!r} crashes TieringOffloadingSpec with AssertionError.",
                        )
                    )
                    continue
                t_type = item.get("type")
                if not t_type or (t_type not in valid_tier_types and not item.get("module_path")):
                    findings.append(AuditFinding("ERROR", "UNKNOWN_SECONDARY_TIER", f"Unknown secondary tier type {t_type!r}."))
                if t_type == "fs" and not item.get("root_dir"):
                    findings.append(AuditFinding("ERROR", "FS_TIER_MISSING_ROOT_DIR", "FileSystemTierManager requires root_dir."))
                if t_type == "fs" and host.is_overlayfs_target:
                    findings.append(AuditFinding("WARN", "OVERLAYFS_WRITE_PENALTY", "overlayfs target halves O_DIRECT write bandwidth."))

    if spec_name == "FSOffloadingSpec" and not kv_transfer_extra.get("root_dir"):
        findings.append(AuditFinding("ERROR", "FS_SPEC_MISSING_ROOT_DIR", "FSOffloadingSpec requires root_dir."))

    return findings


def estimate_hybrid_fp8_checkpoint_gib(
    fp8_expert_params: int,
    bf16_excluded_params: int,
    fp8_ple_ngram_params: int = 0,
    block_2d: tuple[int, int] = (128, 128),
) -> dict[str, float]:
    """Computes real hybrid FP8 checkpoint footprint (including BF16 exclusions,
    PLE/Engram lookup tables, and FP32 128x128 block scales) vs naive 1-byte/param.
    """
    bh, bw = block_2d
    scale_bytes = ((fp8_expert_params + fp8_ple_ngram_params) // (bh * bw)) * 4
    actual_bytes = fp8_expert_params + fp8_ple_ngram_params + (2 * bf16_excluded_params) + scale_bytes
    naive_core_fp8_bytes = fp8_expert_params + bf16_excluded_params
    gib = float(1 << 30)
    return {
        "naive_core_fp8_gib": round(naive_core_fp8_bytes / gib, 2),
        "actual_checkpoint_gib": round(actual_bytes / gib, 2),
        "hbm_resident_without_experts_or_ple_gib": round((2 * bf16_excluded_params) / gib, 2),
    }


def nvme_o_direct_kv_tokens_per_sec(read_mib_per_s: float, kv_bytes_per_token: int) -> float:
    """Effective KV tokens/sec restored from NVMe O_DIRECT for BF16 vs FP8 vs NVFP4 KV."""
    return (read_mib_per_s * float(1 << 20)) / float(kv_bytes_per_token)


class AuditTests(unittest.TestCase):
    def test_catches_broken_snippets_and_docker_shm_and_64k_per_rank_pad(self) -> None:
        docker_default = HostEnvelope(
            page_size_bytes=65536,
            shm_free_bytes=64 * (1 << 20),  # 64 MiB default Docker /dev/shm
            is_overlayfs_target=True,
        )
        # 1) TieringOffloadingSpec with string ["STORAGE"], step=0, and 64 MiB /dev/shm
        bad_tiering = {
            "spec_name": "TieringOffloadingSpec",
            "cpu_bytes_to_use": 34359738368,
            "secondary_tiers": ["STORAGE"],
        }
        codes_tiering = {
            f.code
            for f in validate_vllm_v1_offload(
                docker_default,
                bad_tiering,
                offload_backend="prefetch",
                offload_group_size=4,
                offload_num_in_group=2,
                offload_prefetch_step=0,
            )
        }
        self.assertEqual(
            codes_tiering,
            {"PREFETCH_STEP_UNDERFLOW", "SHM_CAPACITY_EXCEEDED", "SECONDARY_TIER_NOT_DICT"},
        )

        # 2) CPUOffloadingSpec (SHARED_REGION_PER_RANK=True) at TP=4 with 3 KiB/tok NVFP4 KV -> 75% efficiency
        gh200 = HostEnvelope(page_size_bytes=65536, shm_free_bytes=240 * (1 << 30))
        cpu_spec_tp4 = {"spec_name": "CPUOffloadingSpec", "cpu_bytes_to_use": 34359738368}
        codes_pad = {
            f.code
            for f in validate_vllm_v1_offload(
                gh200,
                cpu_spec_tp4,
                worker_kv_bytes_per_token=3072,
                tokens_per_block=16,
                world_size=4,
            )
        }
        self.assertIn("PAGE_64K_PADDING_WASTE", codes_pad)

    def test_gh200_hardened_eluvix_config_passes_cleanly(self) -> None:
        gh200 = HostEnvelope(page_size_bytes=65536, shm_free_bytes=240 * (1 << 30))
        good_extra = {
            "spec_name": "TieringOffloadingSpec",
            "cpu_bytes_to_use": 34359738368,
            "eviction_policy": "arc",
            "secondary_tiers": [
                {
                    "type": "fs",
                    "root_dir": "/var/cache/vllm-nvram",
                    "n_read_threads": 16,
                    "n_write_threads": 16,
                }
            ],
        }
        findings = validate_vllm_v1_offload(
            gh200,
            good_extra,
            offload_backend="uva",
            cpu_offload_gb=32.0,
            worker_kv_bytes_per_token=12288,
            tokens_per_block=64,
            world_size=1,
        )
        self.assertEqual(findings, [])

    def test_hybrid_fp8_safetensors_envelope_and_o_direct_kv_rates(self) -> None:
        # Qwen4-35B-A3B-FP8: ~30.75 GiB routed/MTP FP8 + ~3.10B BF16 excluded + ~19.07 GiB FP8 PLE n-gram
        qwen4_env = estimate_hybrid_fp8_checkpoint_gib(
            fp8_expert_params=int(30.75 * (1 << 30)),
            bf16_excluded_params=int(3.097 * (1 << 30)),
            fp8_ple_ngram_params=int(19.074 * (1 << 30)),
        )
        self.assertGreater(qwen4_env["actual_checkpoint_gib"], 55.9)
        self.assertLess(qwen4_env["naive_core_fp8_gib"], 34.0)

        # At 6,099.2 MiB/s XFS O_DIRECT read, FP8 KV (160 KiB/tok) doubles BF16 (320 KiB/tok),
        # and hybrid NVFP4 KV (12 KiB/tok) exceeds 500K tok/s
        bf16_tps = nvme_o_direct_kv_tokens_per_sec(6099.2, 320 * 1024)
        fp8_tps = nvme_o_direct_kv_tokens_per_sec(6099.2, 160 * 1024)
        nvfp4_hybrid_tps = nvme_o_direct_kv_tokens_per_sec(6099.2, 12 * 1024)
        self.assertAlmostEqual(fp8_tps / bf16_tps, 2.0, places=5)
        self.assertGreater(nvfp4_hybrid_tps, 500_000.0)


if __name__ == "__main__":
    unittest.main()
```

---

## 7. Updated Grace Hopper & ARM64 Production Checklist

1. **Never pass string arrays to `secondary_tiers`**: Use `{"type": "fs", "root_dir": "<mounted_xfs_or_ext4>", "n_read_threads": 16, "n_write_threads": 16}` (or `FSOffloadingSpec` with `"fs_backend": "gds"` when `nvidia-fs` / `cuFileDriverOpen` is verified).
2. **Size `/dev/shm` for `cpu_bytes_to_use`, and monitor `Shmem`—not `Unevictable`**: Always pass `--ipc=host` (or `--shm-size >= cpu_bytes_to_use + 16g`) in Docker and size Kubernetes `emptyDir: { medium: Memory }` to hold **both** `SharedOffloadRegion` and NCCL IPC. Alert on `/proc/meminfo` `Shmem` + cgroup `memory.current` rather than `Unevictable`, and check logs for `cudaHostRegister failed`.
3. **Set `block_size: 64` on `64 KiB`-page ARM64 kernels (`Grace Hopper` / `Grace Blackwell`)** whenever `NVFP4` KV quantization or `TP >= 4` shrinks per-rank block bytes below `65,536 B`.
4. **Bind-mount real XFS/ext4 NVMe directories into containers**: Even when Docker `overlayfs` passes `probe_o_direct() == True`, `overlayfs` metadata updates cut KV store bandwidth nearly in half (`1.42 GiB/s` vs. `2.71 GiB/s`).
5. **Exploit `--cpu-offload-params experts` (and `ngram_embedding`) on NVLink-C2C, and inspect `.safetensors` headers before sizing HBM**: Modern `"FP8"` checkpoints keep `6–13 GiB` of attention/vision modules in `BF16` and may embed `19–183 GiB` of PLE/Engram tables; selective parameter offloading stages sparse experts or n-gram tables in LPDDR5X while keeping hot dense layers in HBM3.
6. **Pair HBM-resident `128×128` `FP8` (`W8A8`) with `NVFP4 + C2C` behind Switchyard on Hopper `SM90`**: Use `128×128` `FP8` (`+11.0 dB` SQNR over `NVFP4`, `2,996 tok/s` at `C = 16`, `47.5K prefill tok/s`, and `15.3×` faster `<think>` turnaround) for long-context, high-concurrency, and deep-reasoning traffic, while reserving `NVFP4 + NVLink-C2C` (`3.46×` smaller HBM footprint) for low-concurrency multimodal and auxiliary co-resident workloads.
