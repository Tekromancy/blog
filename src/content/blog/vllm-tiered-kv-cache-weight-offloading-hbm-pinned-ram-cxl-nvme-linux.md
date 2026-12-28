---
title: "Breaking the HBM Wall in vLLM V1: Tiered KV-Cache Offloading, LMCache O_DIRECT & GPUDirect Storage, UVA/CXL vs. Async Weight Prefetching, and Linux Pinned-Memory Internals"
description: "A systems-engineering deep dive into tiered LLM serving across GPU HBM, pinned host DRAM, CXL.mem, and NVMe/NVRAM—covering vLLM V1 OffloadingConnector (TieringOffloadingSpec), LMCacheConnectorV1 with O_DIRECT and cuFile GPUDirect Storage, Zero-Copy UVA (--cpu-offload-gb) vs. Async Layerwise Prefetching (--offload-backend prefetch), roofline bandwidth walls, Linux Unevictable page OOM traps, NUMA locality, and Kubernetes GPU pod blueprints."
pubDate: "2026-12-04"
updatedDate: "2026-12-04"
heroImage: "57.jpg"
tags: ["linux", "vllm", "llm-inference", "gpu", "cxl", "nvme", "kubernetes", "performance"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Production LLM inference hits two completely different GPU **High Bandwidth Memory (HBM)** walls—and engineers routinely break latency, burn through NVMe drives, or trigger Linux host OOM kills by conflating them:

1. **The KV-Cache Wall (Ephemeral, Prefix-Reusable State)**: Agentic tool loops, multi-turn coding assistants, and 128K-token RAG prompts explode KV-cache capacity while repeating identical prompt prefixes across requests. Evicted KV blocks can be spilled to **pinned host DRAM**, **CXL Type-3 memory**, or **NVMe flash** and promoted back asynchronously on prefix hits—skipping redundant $O(n^2)$ attention prefill compute.
2. **The Weight Wall (Static, Step-Invariant Parameters)**: When quantized or dense model weights exceed GPU HBM altogether, every single decode token must touch offloaded layers over **PCIe** or **NVLink-C2C**. If you cannot hide host-to-device (H2D) transfer latency behind resident layer execution, Time-Per-Output-Token (TPOT) collapses straight into your PCIe bandwidth ceiling.

Crucially, **vLLM does not treat NVMe block storage or NVRAM filesystems as byte-addressable GPU VRAM**. NVMe sits behind block I/O queues, PCIe DMA engines, and Linux page-cache semantics. Bridging HBM and non-GPU memory cleanly requires understanding the exact contract between **vLLM V1's `OffloadingConnector` (`TieringOffloadingSpec`)**, **LMCache (`LMCacheConnectorV1`) with `O_DIRECT` or NVIDIA `cuFile` GPUDirect Storage (GDS)**, **Zero-Copy UVA / CXL (`--cpu-offload-gb`) vs. Async Layerwise Prefetching (`--offload-backend prefetch`)**, and the **Linux kernel memory, NUMA, and `nvme` internals** underneath.

![Subterranean Four-Tier AI Memory Citadel Cutaway Linking HBM3e, Pinned DDR5, CXL Optical Memory, and NVMe Blades with a Crimson GPUDirect Laser Shaft](/images/vllm-memory-hierarchy-citadel-cyberpunk.jpg)
*Figure 0: The four-tier LLM inference memory citadel—cyan HBM3e stacks fused to the GPU compute core at the apex, clamped emerald pinned DDR5 host memory monoliths enforcing DMA staging, violet CXL expansion blades extending coherent capacity, and amber NVMe storage arrays bridged back to GPU HBM through either staged DMA or a direct crimson GPUDirect Storage (`cuFile`) shaft.*

---

## 1. The Hardware Memory Hierarchy & Roofline Reality Check

Before tuning a single vLLM flag or YAML key, map your hardware interconnects. Every offloading topology obeys one ruthless equation:

$$\text{Bandwidth Ratio} = \frac{BW_{\text{HBM}}}{BW_{\text{Tier}}}$$

When HBM3 delivers **3.35 TB/s** (`H100 SXM`; HBM3e on the `H200` reaches **4.8 TB/s**) and PCIe Gen5 x16 delivers **~50–55 GB/s** effective unidirectional DMA throughput (64 GB/s raw link rate minus TLP framing and PCIe protocol overhead), crossing the PCIe root complex introduces a **~60× bandwidth cliff**.

```text
+-----------------------------------------------------------------------------------+
|               FIVE-TIER LLM MEMORY & INTERCONNECT HIERARCHY                       |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  TIER 0: GPU HBM3 / HBM3e (Active Weights + Hot PagedAttention KV Blocks)         |
|          ├── Capacity: 24–192 GiB/GPU   | BW: 1.0–8.0 TB/s   | Latency: ~100 ns   |
|          └── Direct Tensor Core & FlashAttention access (zero host bus hops)      |
|                 ▲  ▲                                                              |
|    cudaMemcpyAsync │  └─── GPUDirect Storage (cuFile/hipFile) DMA Peer-to-Peer    |
|     (Pinned DMA)   │       Bypasses CPU DRAM & Linux Page Cache (`nvidia-fs.ko`)  |
|                    ▼                                                              |
|  TIER 1: Pinned Host DDR5 DRAM (Mandatory DMA Staging Pool for vLLM V1)           |
|          ├── Interconnect: PCIe Gen5 x16 (~52 GB/s) or NVLink-C2C (~450+ GB/s)    |
|          └── Linux `Unevictable` / `mlock` pages (`RLIMIT_MEMLOCK=infinity`)      |
|                 ▲                                                                 |
|                 ├──► TIER 2: CXL 2.0/3.0 Type-3 Memory (`kmem` NUMA Node)         |
|                 │      ├── Byte-addressable via CPU load/store (`daxctl`)         |
|                 │      └── ~32–64 GB/s per x8/x16 link; ~250–400 ns access        |
|                 │                                                                 |
|                 └──► TIER 3: Local NVMe Gen5 / NVMe-oF / Shared Cluster FS        |
|                        ├── `O_DIRECT` bypasses OS Page Cache (no double-buffer)   |
|                        └── ~14–28 GB/s RAID-0; block-addressed (4 KiB LBA)        |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

### Concrete Interconnect Bandwidth & Latency Envelope

| Memory / Storage Tier | Addressing Model | Effective Bandwidth (Unidirectional) | Typical Access Latency | Direct GPU Access? | Primary Role in vLLM Serving |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **HBM3 (`H100`) / HBM3e (`H200`)** | Device VRAM (`cudaMalloc`) | `3,350–4,800 GB/s` | `~100 ns` | Native | Active weights, CUDA Graph buffers, hot KV blocks |
| **NVLink-C2C (`Grace-Hopper` / `GB200`)** | Coherent Unified Memory | `~450+ GB/s` (900 GB/s bidir) | `~150–250 ns` | Native (coherent) | High-speed KV & weight spill without PCIe cliff |
| **Pinned DDR5 (`PCIe Gen5 x16`)** | `cudaHostAlloc` (`Unevictable`) | `~50–55 GB/s` | `~80–120 ns` (CPU) / `~1–2 us` (DMA) | Async DMA / UVA | Mandatory KV staging pool (`OffloadingConnector`), prefetch weights |
| **Pinned DDR5 (`PCIe Gen4 x16`)** | `cudaHostAlloc` (`Unevictable`) | `~24–27 GB/s` | `~80–120 ns` (CPU) / `~2 us` (DMA) | Async DMA / UVA | Workstation / legacy server KV & cold MoE spill |
| **CXL 2.0/3.0 Type-3 (`daxctl kmem`)** | CPU-exposed NUMA RAM | `~32–64 GB/s` (per link) | `~250–400 ns` | Via host UVA / DMA | Cheap terabyte-scale KV/weight DRAM expansion |
| **Gen5 NVMe RAID-0 (`O_DIRECT` / GDS)** | 4 KiB Block LBA / `cuFile` | `~14–28 GB/s` | `~15–40 us` | Only via `cuFile` GDS | Persistent multi-terabyte prefix KV cache |
| **Shared NFS / Object Store (NIXL)** | POSIX FS / S3 HTTP | `~1–25 GB/s` (NIC-bound) | `~100 us–10 ms` | Via CPU or RDMA NIXL | Multi-replica cross-node KV prefix sharing |

### Worked Roofline Math: KV-Cache TTFT Win vs. Weight-Offload Decode Wall

Consider **Llama-3.1-70B-Instruct** (`70.6B` parameters, `80` layers, `GQA` with `8` KV heads, `head_dim = 128`):

1. **Exact KV Footprint per Token (`BF16`, 2 bytes/element)**:
   $$\text{KV}_{\text{token}} = 2 \times 80 \times 8 \times 128 \times 2\text{ B} = 327,680\text{ B} = \mathbf{320\text{ KiB/token}}$$
   At **128K context (`131,072` tokens)**, a single request's KV cache consumes:
   $$131,072 \times 320\text{ KiB} = \mathbf{40.0\text{ GiB}}\quad(\text{or }\mathbf{20.0\text{ GiB}}\text{ with FP8 KV cache})$$

2. **Prefill-vs-Load Crossover (`128K` context on an `H100` at 989 BF16 TFLOPS, 45% MFU = 445 TFLOPS effective)**:
   - **Cold Prefill Compute**: $\frac{2 \times 70.6\times 10^9 \times 131,072}{445.05 \times 10^{12}} \approx \mathbf{41.59\text{ s}}$ TTFT (even ignoring quadratic attention terms).
   - **Pinned RAM DMA Restore (`52 GB/s` PCIe Gen5)**: $40.0\text{ GiB} = 42.95\text{ GB}$, so $\frac{42.95\text{ GB}}{52\text{ GB/s}} \approx \mathbf{0.83\text{ s}}$ (**50.3× faster TTFT**).
   - **Gen5 NVMe RAID-0 Restore (`24 GB/s` sequential read)**: $\frac{42.95\text{ GB}}{24\text{ GB/s}} \approx \mathbf{1.79\text{ s}}$ (**23.2× faster TTFT**).

3. **Weight-Offload Decode Roofline (`Batch = 1` vs. High Batch)**:
   Now contrast that KV win against offloading **50% (`70.6 GB`)** of Llama-3.1-70B BF16 weights across that exact same `52 GB/s` PCIe Gen5 link:
   - At **`batch_size = 1`**, every generated token reads `70.6 GB` over PCIe:
     $$\text{TPOT}_{\text{min}} \ge \frac{70.6\text{ GB}}{52\text{ GB/s}} \approx \mathbf{1,358\text{ ms/token}} \implies \mathbf{0.74\text{ tok/s}}$$
   - Even if you switch to FP8 (`~35.3 GB` offloaded), single-stream decode still hits a `~679 ms` TPOT ceiling (`~1.47 tok/s`).
   - Only **large batching** (`batch_size = 32+`, amortizing each offloaded weight fetch across dozens of concurrent decode queries) or **NVLink-C2C (`450+ GB/s`)** raises aggregate throughput past the PCIe ridge point—and interactive single-user TPOT remains bus-bound.

> **Architectural Rule of Thumb**: Offload **KV caches** aggressively across RAM, CXL, and NVMe whenever your workload has shared prefixes or long multi-turn contexts (`>4K–128K` tokens). Only offload **model weights** over PCIe when your primary objective is offline batch throughput or low-concurrency feasibility rather than low single-stream TPOT—unless you run over NVLink-C2C or an ultra-sparse Mixture-of-Experts (MoE) cold-expert tier.

---

## 2. Tiered KV-Cache Offloading in vLLM V1: `OffloadingConnector` vs. `LMCacheConnectorV1`

vLLM V1 ships two complementary production mechanisms to extend GPU prefix caching beyond HBM:

1. **Native `OffloadingConnector` + `TieringOffloadingSpec`** (`vllm.v1.kv_offload`): Built directly into vLLM V1's scheduler and KV-connector interface—zero external Python dependencies, using a pinned CPU primary tier with asynchronous `cudaMemcpyAsync` DMA and optional cascading secondary tiers (`fs` or NIXL `obj`).
2. **`LMCacheConnectorV1` (`LMCACHE_CONFIG_FILE`)**: A dedicated external KV-cache fabric that hooks into vLLM V1 via `--kv-transfer-config`, adding fine-grained token chunking (`chunk_size: 256`), `O_DIRECT` page-cache bypass, selective decode-cache persistence, cross-node P2P sharing, and **NVIDIA `cuFile` / AMD `hipFile` GPUDirect Storage (GDS)** direct GPU-to-NVMe DMA. (LMCache's in-process mode is deprecated upstream in favor of MP mode — the V1 connector config below still works, but evaluate MP mode for new deployments.)

![KV-Cache Tiering Data Paths Comparing Staged DMA + O_DIRECT Against Zero-Copy GPUDirect Storage Bypass](/images/vllm-kv-tiering-vs-gds-pipeline.jpg)
*Figure 1: Contrast between staged host-RAM KV-cache tiering (`HBM → async DMA → Pinned Host RAM → O_DIRECT → NVMe`, cyan/emerald upper track) and zero-copy GPUDirect Storage (`HBM → cuFile GDS → NVMe`, amber/crimson lower track) bypassing the Linux OS page cache completely.*

### Path A: Native vLLM V1 `OffloadingConnector` & `TieringOffloadingSpec`

Inside vLLM V1's `TieringOffloadingSpec`, the **CPU primary tier is mandatory**: secondary tiers (`"fs"` local/NFS filesystem or `"obj"` S3-compatible store via NIXL) never talk to GPU HBM directly. Completed GPU KV blocks stream out to pinned host memory via `cudaMemcpyAsync` overlapped with forward compute, cascade asynchronously down to `secondary_tiers`, and promote back up through the pinned CPU gateway on prefix cache hits:

```text
[GPU HBM PagedAttention Blocks]
       │  (1) Async D2H/H2D DMA (`cudaMemcpyAsync` over CUDA copy stream)
       ▼
[CPU Primary Tier: `cpu_bytes_to_use` Pinned Host RAM (`lru` / `arc` eviction)]
       │  (2) Background Worker Threads (`n_write_threads` / `n_read_threads`)
       ▼
[Secondary Tiers: Content-Addressed `type: "fs"` (`/mnt/nvme/vllm-kv`) or NIXL `"obj"`]
```

To launch vLLM V1 with **32 GiB of pinned host RAM** backed by a content-addressed **NVMe filesystem secondary tier** (`/mnt/nvme/vllm-kv`), pass `TieringOffloadingSpec` inside `--kv-transfer-config` (`cpu_bytes_to_use` is specified in **bytes**):

```bash
# Native vLLM V1 Tiered KV Cache: HBM -> 32 GiB Pinned Host RAM -> NVMe Filesystem
mkdir -p /mnt/nvme/vllm-kv

vllm serve meta-llama/Llama-3.1-70B-Instruct \
  --tensor-parallel-size 2 \
  --gpu-memory-utilization 0.90 \
  --enable-prefix-caching \
  --kv-transfer-config '{
    "kv_connector": "OffloadingConnector",
    "kv_role": "kv_both",
    "kv_connector_extra_config": {
      "spec_name": "TieringOffloadingSpec",
      "cpu_bytes_to_use": 34359738368,
      "block_size": 16,
      "eviction_policy": "lru",
      "secondary_tiers": [
        {
          "type": "fs",
          "root_dir": "/mnt/nvme/vllm-kv",
          "n_read_threads": 32,
          "n_write_threads": 16
        }
      ]
    }
  }'
```

**Operational Notes on `TieringOffloadingSpec`**:
- **Set `eviction_policy: "arc"`** (Adaptive Replacement Cache) instead of `"lru"` when workloads mix short chat bursts with large recurring RAG document scans—ARC avoids scan-pollution thrashing in the pinned CPU pool.
- **Keep `block_size` aligned** with vLLM's paged KV block size (or omit it so vLLM inherits the GPU block size cleanly).
- **Multi-node shared prefix caches**: Pointing `root_dir` at a high-throughput shared NVMe-oF/Lustre/NFS mount allows multiple stateless vLLM replicas to discover content-addressed KV blocks across pods without a separate metadata broker, gated solely by POSIX metadata/read throughput.

### Path B: `LMCacheConnectorV1` with `O_DIRECT` and `cuFile` GPUDirect Storage

When you need deterministic NVMe bandwidth without polluting the Linux OS page cache—or direct **GPU-to-NVMe DMA** bypassing host DDR5 altogether—use **`LMCacheConnectorV1`** configured via `LMCACHE_CONFIG_FILE`.

#### Profile 1: Pinned Host RAM + NVMe Disk with `O_DIRECT` Page-Cache Bypass

If you run `local_disk` without `use_odirect: true`, the Linux kernel quietly buffers every written and read KV chunk inside the OS page cache (`Cached` in `/proc/meminfo`) **in addition to** LMCache's pinned CPU buffer (`max_local_cpu_size`). On a 256 GiB host with 64 GiB pinned for LMCache and heavy disk churn, double-buffering exhausts reclaimable headroom and causes violent page-reclaim stalls.

```yaml
# /etc/vllm/lmcache_odirect.yaml — Pinned DRAM + O_DIRECT NVMe Tier
chunk_size: 256
local_cpu: true
max_local_cpu_size: 32.0        # GiB pinned host DRAM staging tier
local_disk: "file:///mnt/nvme/lmcache/"
max_local_disk_size: 400.0      # GiB cap on local NVMe tier
save_decode_cache: false        # Persist shared prefill prefixes; spare NVMe DWPD
extra_config:
  use_odirect: true             # Bypass OS page cache -> zero double-buffering
  disk_io_threads: 8
```

```bash
export LMCACHE_CONFIG_FILE=/etc/vllm/lmcache_odirect.yaml
export LMCACHE_USE_EXPERIMENTAL=True

vllm serve meta-llama/Llama-3.1-70B-Instruct \
  --tensor-parallel-size 2 \
  --gpu-memory-utilization 0.90 \
  --kv-transfer-config '{"kv_connector":"LMCacheConnectorV1","kv_role":"kv_both"}'
```

#### Profile 2: Zero-Copy GPUDirect Storage (`gds_path` + `cuFile` / `hipFile`)

When your host pairs PCIe Gen5 NVMe arrays with NVIDIA **`nvidia-fs.ko`** and **`libcufile.so`** (or AMD `hipFile`) under a PCIe switch or root complex supporting P2P DMA, LMCache's **GDS backend** eliminates the CPU bounce buffer completely:

```yaml
# /etc/vllm/lmcache_gds.yaml — GPUDirect Storage (cuFile) Direct GPU <-> NVMe
chunk_size: 256
local_cpu: false                # Disable CPU staging so transfers never bounce via host RAM
gds_path: "/mnt/nvme0/gds-kv,/mnt/nvme1/gds-kv"
gds_buffer_size: 8192           # MiB pre-registered in GPU HBM for cuFile DMA!
save_decode_cache: false
extra_config:
  gds_path_sharding: "by_gpu"   # Pin each TP rank to its NUMA-local NVMe mount
```

> **The `gds_buffer_size` HBM Overcommit Trap**: Notice `gds_buffer_size: 8192` reserves **8 GiB inside GPU HBM** for `cuFile` DMA bounce/registration buffers. (Key name is mode-dependent: `gds_buffer_size` in LMCache MP mode, `cufile_buffer_size` in the deprecated in-process mode.) On an 80 GiB GPU, that is **10% of total VRAM** (`0.10`). Leaving `--gpu-memory-utilization 0.90` alongside an 8 GiB GDS buffer pushes total HBM demand to **100%** and crashes KV-block allocation on startup! Lower `--gpu-memory-utilization` explicitly (e.g., to `0.80` on 80 GiB or `0.85` on 141 GiB H200) before enabling GDS.

### KV-Cache Tiering Architecture Matrix

| Mechanism | Primary Staging Tier | Secondary Storage Tier | OS Page Cache Bypass | Direct GPU-to-NVMe DMA | Multi-Replica Sharing |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **`CPUOffloadingSpec`** | Pinned Host DRAM (`cudaMemcpyAsync`) | None | N/A | No | No |
| **`TieringOffloadingSpec`** | Pinned Host DRAM (mandatory gateway) | `"fs"` (local/shared POSIX), `"obj"` (NIXL S3) | Buffered POSIX unless tuned | No | Yes (via shared `"fs"` / NIXL `"obj"`) |
| **`LMCacheConnectorV1` (`O_DIRECT`)** | Pinned Host DRAM (`max_local_cpu_size`) | `local_disk` (`file://...`, multi-path sharded) | **Yes (`use_odirect: true`)** | No (staged via CPU) | Yes (with LMCache controller/P2P/Redis) |
| **`LMCacheConnectorV1` (GDS)** | GPU HBM (`gds_buffer_size` MiB) | `gds_path` (`cuFile` / `hipFile` mount) | **Yes (`nvidia-fs` P2P)** | **Yes (Zero CPU Bounce)** | Node-local NVMe (unless GDS over NVMe-oF/Weka/Lustre) |

---

## 3. Model Weight Offloading: Zero-Copy UVA / CXL vs. Async Layerwise Prefetching

KV-cache offloading moves **completed attention state** asynchronously and tolerates latency spikes because only missed prefixes fetch from disk. **Model weight offloading** is brutally different: every single transformer layer's parameters must be readable before the next layer's matrix multiplication can proceed.

vLLM exposes two weight-offloading backends via `--offload-backend {auto,uva,prefetch}`:

![Comparison of Zero-Copy UVA Bottleneck Bridge vs. Synchronized Async Layerwise Prefetch Double-Buffer Pipeline](/images/vllm-weight-uva-vs-async-prefetch.jpg)
*Figure 2: Architectural contrast between Zero-Copy UVA over PCIe/CXL (upper violet/amber lane, where Tensor Cores stall behind serialized memory-bus fetches) and Async Layerwise Prefetching (lower emerald/cyan lane, where a dedicated H2D DMA copy stream preloads trailing group layers into a static double-buffer ring concurrently with GPU compute).*

### Backend 1: Zero-Copy UVA (`--offload-backend uva --cpu-offload-gb <N>`)

Setting `--cpu-offload-gb <N>` (or explicitly `--offload-backend uva`) registers host RAM—or **CXL Type-3 memory exposed as a Linux `System RAM` NUMA node**—into the GPU's **Unified Virtual Addressing (UVA)** space via `cudaHostRegister` / mapped pinned allocations:

```bash
# Zero-Copy UVA Weight Offloading across 48 GiB Host DDR5 / CXL.mem
vllm serve Qwen/Qwen2.5-72B-Instruct \
  --gpu-memory-utilization 0.90 \
  --offload-backend uva \
  --cpu-offload-gb 48
```

**What happens inside the kernel & driver**:
- Weights placed in the CPU/CXL pool never copy into bulk HBM; instead, GPU SMs issue zero-copy PCIe/C2C reads (or on Grace-Hopper coherent interconnects, cache-line fetches) on demand during GEMM execution.
- **When UVA shines**: On **NVLink-C2C** platforms (`Grace-Hopper` / `GB200` at 450+ GB/s), or for **MoE architectures** where most cold experts stay unactivated per token.
- **When UVA stalls**: On standard x86/ARM PCIe Gen4/Gen5 hosts running dense models, random/strided zero-copy kernel reads starve warp schedulers, break memory coalescing, and serialize compute behind PCIe round-trip latency (`~1–2 us`).

### Backend 2: Async Layerwise Prefetching (`--offload-backend prefetch`)

To keep **`torch.compile` and CUDA Graphs intact** while hiding PCIe latency on dense models, vLLM's **`prefetch` backend** divides the model's sequential transformer blocks into groups of `G` layers (`--offload-group-size`), pins the first `G - K` layers permanently in HBM, offloads the trailing `K` layers (`--offload-num-in-group`) to pinned host RAM, and streams each upcoming layer over a dedicated **asynchronous CUDA H2D copy stream** `S` steps (`--offload-prefetch-step`) ahead of the compute stream into **static HBM staging buffers**:

```text
+-----------------------------------------------------------------------------------+
|       ASYNC LAYERWISE WEIGHT PREFETCH TIMELINE (group_size=4, num_in_group=2)     |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  Group Structure: [ L0 (HBM) ] [ L1 (HBM) ] [ L2 (CPU->BufA) ] [ L3 (CPU->BufB) ] |
|                                                                                   |
|  CUDA Compute Stream : ──► [ L0 ] ──► [ L1 ] ──► [ L2 ] ──► [ L3 ] ──► [ L4 ]     |
|                              │          ▲          │          ▲                   |
|                              │ event    │ wait     │ event    │ wait              |
|  CUDA H2D DMA Stream : ──► [DMA L2 -> BufA] ───► [DMA L3 -> BufB] ───► [DMA L6]   |
|                                                                                   |
|  Static Double-Buffer Rule: `torch.compile` & CUDA Graphs stay valid because      |
|  virtual HBM addresses of BufA/BufB NEVER reallocate between forward passes!      |
+-----------------------------------------------------------------------------------+
```

```bash
# Async Layerwise Prefetching: group 4 layers, offload 2 per group, prefetch 1 step ahead
vllm serve Qwen/Qwen2.5-72B-Instruct \
  --gpu-memory-utilization 0.90 \
  --offload-backend prefetch \
  --offload-group-size 4 \
  --offload-num-in-group 2 \
  --offload-prefetch-step 1
```

Notice the strict invariants enforced by `PrefetchOffloadConfig`:
- `offload_group_size > 0` triggers `prefetch` automatically when `--offload-backend auto` is left at its default.
- `1 <= offload_num_in_group <= offload_group_size` (offloading more layers than exist in a group is invalid).
- `offload_prefetch_step >= 0` in vLLM's schema (`Field(ge=0)`, default `1`); `0` means no lookahead — schema-valid but it hides nothing, so use `>= 1` in practice (higher lookahead hides more latency at the cost of extra static HBM scratchpad buffers).

#### The Overlap Inequality & The Hybrid PCIe Contention Trap

For async prefetching to hide H2D latency completely, the time spent computing the HBM-resident layers in each group (plus already-staged layers) must equal or exceed the DMA transfer time of the offloaded layers:

$$T_{\text{compute, group}} \ge T_{\text{H2D, offloaded}} \implies \frac{(G - K)\cdot W_{\text{layer}}}{\text{Compute/HBM Time}} \ge \frac{K \cdot W_{\text{layer}}}{BW_{\text{PCIe}}}$$

Notice from our `vllm_tier_audit.py` roofline model on Llama-3.1-70B BF16 (`H100` PCIe Gen5): at `batch_size = 1`, HBM reads run ~**64× faster** than PCIe (`3,350 GB/s` vs. `52 GB/s`), so `overlap_ratio` for `group_size=4, num_in_group=2` is **`0.0155`**—compute finishes in milliseconds while H2D DMA still crawls across PCIe. Only large **prefill chunks** or **large decode batches** raise `T_compute` high enough (`>= 50–100×` longer per group) to push `overlap_ratio >= 1.0`.

Even worse: **combining heavy KV-cache tiering and weight offloading simultaneously on one PCIe x16 root complex (`PCIE_HYBRID_CONTENTION`)** forces bidirectional KV writes/reads (`D2H` + `H2D`) and layerwise weight `H2D` streams to fight for the same PCIe lanes and host memory controllers—causing tail-latency jitter across *both* TTFT and TPOT. Keep KV tiering and weight offloading decoupled on PCIe hosts unless your hardware uses coherent NVLink-C2C.

---

## 4. Linux Kernel Internals: `Unevictable` Pages, NUMA PCIe Locality, CXL `kmem`, `O_DIRECT`, and NVMe Wear

Most production "vLLM tiering bugs" are actually **Linux kernel configuration bugs**. Four low-level subsystems govern whether your serving cluster runs cleanly for months or panics inside an hour.

### 1. The Pinned-Memory OOM-Killer Trap (`Unevictable` / `mlock` / `RLIMIT_MEMLOCK`)

Both `OffloadingConnector` (`cpu_bytes_to_use`) and `LMCacheConnectorV1` (`max_local_cpu_size`) allocate **CUDA page-locked host memory (`cudaHostAlloc` / `mlock`)** so the GPU DMA engine can scatter-gather physical pages without OS page faults.

To the Linux kernel (`mm/vmscan.c`), pinned memory is marked **`Unevictable`** (`Mlocked`). Unlike normal process heap or file page cache:
- **`kswapd` cannot swap `Unevictable` pages out** to zram or NVMe swap.
- **Cgroup v2 memory limits (`memory.max`) count pinned CUDA allocations against the pod's cgroup**, and when `Anon + Unevictable + File_dirty` hits the ceiling, the **Linux OOM killer immediately sends `SIGKILL` (`OOMKilled`)** to `vllm`—often without raising an intelligible Python CUDA error first!

Verify host headroom and lock limits before launching vLLM:

```bash
# 1. Inspect kernel Unevictable / Mlocked pages live on the host
grep -E 'MemTotal|MemAvailable|Unevictable|Mlocked|Cached|Buffers' /proc/meminfo

# 2. Verify cgroup v2 non-reclaimable memory inside a running container/service
cat /sys/fs/cgroup/memory.stat | grep -E 'anon|file|unevictable|slab'

# 3. Ensure RLIMIT_MEMLOCK is unlimited (required for >64 KiB pinned DMA pools)
ulimit -l   # Must report `unlimited`, NOT `64` or `8192`!

# 4. Systemd service override for bare-metal vLLM deployments
# /etc/systemd/system/vllm.service.d/limits.conf
# [Service]
# LimitMEMLOCK=infinity
# LimitNOFILE=1048576
```

**Sizing Invariant**: Reserve at least **15–20% of physical RAM** (plus `24–36 GiB` for Python/PyTorch/vLLM host overhead and NIC/NVMe buffers) outside all pinned pools:

$$\text{RAM}_{\text{base}} + \text{KV}_{\text{pinned}} + \text{Weights}_{\text{pinned}} \le 0.85 \times \text{RAM}_{\text{host}}$$

### 2. NUMA & PCIe Root-Complex Pinning (`nvidia-smi topo -m` + `numactl`)

On dual-socket EPYC/Xeon servers, half the PCIe slots and half the NVMe bays attach to **NUMA Node 0** and half attach to **NUMA Node 1**. If GPU 0 (`NUMA 0`) runs DMA against pinned host DRAM or a Gen5 NVMe controller wired to `NUMA 1`, every byte traverses the inter-socket **UPI / Infinity Fabric (xGMI)** link—burning CPU memory bandwidth and cutting sustained DMA throughput by **35–50%**.

```bash
# 1. Inspect GPU <-> NIC <-> NUMA affinity matrix
nvidia-smi topo -m

# 2. Check exact NUMA node of your GPU and NVMe PCIe functions
cat /sys/bus/pci/devices/0000:17:00.0/numa_node   # GPU PCIe BDF
cat /sys/block/nvme0n1/device/numa_node            # NVMe block device

# 3. Pin a single-NUMA vLLM worker strictly to Socket 0 CPU, RAM, and NVMe
numactl --cpunodebind=0 --membind=0 \
  vllm serve meta-llama/Llama-3.1-70B-Instruct --gpu-memory-utilization 0.90 ...
```

### 3. Exposing CXL 2.0/3.0 Type-3 Expanders as Tiered Linux `kmem` Nodes

When scaling host KV/weight capacity with **CXL Type-3 memory expanders** (e.g., 512 GiB–2 TiB behind PCIe/CXL switches), Linux binds the CXL region to `device_dax` (`/dev/dax0.0`) or directly onlines it as a **CPU-less NUMA node (`System RAM`)** via `daxctl`:

```bash
# Convert a CXL DAX region into a hotplugged Linux NUMA System RAM node (`kmem`)
sudo daxctl reconfigure-device --mode=system-ram --no-online dax0.0
sudo daxctl online-memory dax0.0

# Confirm the new CPU-less NUMA node (e.g., node 2) and its higher latency distance
numactl --hardware

# Prefer local DDR5 (node 0) for Python runtime while allowing overflow to CXL (node 2),
# or bind vLLM's offloaded pool explicitly with NUMA weighted interleaving (Linux 6.9+)
numactl --cpunodebind=0 --interleave=0,2 vllm serve ...
```

> **Linux 6.9+ Weighted Interleaving**: Linux `6.9+` introduced `/sys/kernel/mm/mempolicy/weighted_interleave/` so operators can stripe allocations across DDR5 (`weight=4`) and CXL (`weight=1`) proportionally to link bandwidth instead of 50/50 round-robin starving DDR5!

### 4. NVMe Filesystem Tuning (`O_DIRECT`) & The SSD Endurance (`DWPD`) Burnout Hazard

If you point `LMCacheConnectorV1` (`local_disk`) or `TieringOffloadingSpec` (`secondary_tiers: fs`) at NVMe flash:

1. **Mount cleanly & disable legacy block I/O schedulers**:
   ```bash
   # Format XFS/ext4 on NVMe RAID-0 (mdadm or LVM stripe) aligned to 4 KiB sectors
   mkfs.xfs -f -d su=128k,sw=2 /dev/md/kv_nvme
   mount -o noatime,nodiratime,discard=async /dev/md/kv_nvme /mnt/nvme

   # NVMe already has deep hardware submission queues; set scheduler=none
   echo none | sudo tee /sys/block/nvme0n1/queue/scheduler
   ```
2. **Respect `save_decode_cache` vs. Drive Write Endurance (DWPD)**:
   Look closely at `save_decode_cache: true` in `lmcache_config.yaml`. While **prefill** prefixes are written once and reused thousands of times, **decode tokens** are mostly unique per user generation. Persisting every single decoded token on Llama-3.1-70B BF16 (`320 KiB/tok`) at `120 tok/s` sustained throughput writes:
   $$120\text{ tok/s} \times 327,680\text{ B/tok} \times 86,400\text{ s/day} \approx \mathbf{3.40\text{ TB/day}}$$
   On a **1.92 TB consumer/read-intensive NVMe drive rated at 0.6 DWPD (`1.15 TB/day`)**, enabling `save_decode_cache: true` silently burns **`3×` the drive's daily endurance budget** and wears out the flash in months! Keep `save_decode_cache: false` on NVMe tiers unless your workload genuinely branches/replays multi-agent decode trajectories across long sessions—or target high-endurance `3+ DWPD` enterprise NVMe / `DAX` tiers.

---

## 5. Production Kubernetes GPU Pod Blueprint & Verified Preflight Auditor

On bare-metal Kubernetes (`kubelet`), enabling `topologyManagerPolicy: single-numa-node` (`Static` CPU manager) ensures the scheduler only places a GPU pod on a node where the **GPU PCIe device, pinned CPU cores, and local NUMA memory** align on the same socket. Pair that with `emptyDir` backed by RAM for `/dev/shm` (`>= 8–32 GiB` for NCCL/SHM), a dedicated `local-nvme` scratch mount, and explicit `IPC_LOCK` capabilities:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: vllm-lmcache-config
  namespace: ai-serving
data:
  lmcache_config.yaml: |
    chunk_size: 256
    local_cpu: true
    max_local_cpu_size: 48.0
    local_disk: "file:///mnt/nvme/lmcache/"
    max_local_disk_size: 800.0
    save_decode_cache: false
    extra_config:
      use_odirect: true
      disk_io_threads: 8
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: vllm-llama70b-tiered
  namespace: ai-serving
spec:
  serviceName: vllm-llama70b-tiered
  replicas: 1
  selector:
    matchLabels:
      app: vllm-llama70b-tiered
  template:
    metadata:
      labels:
        app: vllm-llama70b-tiered
    spec:
      containers:
        - name: vllm
          image: vllm/vllm-openai:v0.34.0  # current stable (Nov 16, 2026); v0.33+ ships CUDA 13.0-only builds, needs an R580+ driver
          args:
            - "--model=meta-llama/Llama-3.1-70B-Instruct"
            - "--tensor-parallel-size=2"
            - "--gpu-memory-utilization=0.90"
            - "--enable-prefix-caching"
            - "--kv-transfer-config"
            - '{"kv_connector":"LMCacheConnectorV1","kv_role":"kv_both"}'
          env:
            - name: LMCACHE_CONFIG_FILE
              value: /etc/lmcache/lmcache_config.yaml
            - name: LMCACHE_USE_EXPERIMENTAL
              value: "True"
          securityContext:
            capabilities:
              add: ["IPC_LOCK"]  # Permits cudaHostAlloc / mlock > RLIMIT_MEMLOCK default
          resources:
            # Guaranteed QoS: requests == limits; RAM covers Python/CUDA base + 48 GiB pinned KV
            requests:
              cpu: "16"
              memory: "96Gi"
              nvidia.com/gpu: "2"
            limits:
              cpu: "16"
              memory: "96Gi"
              nvidia.com/gpu: "2"
          volumeMounts:
            - name: dshm
              mountPath: /dev/shm
            - name: lmcache-cfg
              mountPath: /etc/lmcache
              readOnly: true
            - name: nvme-kv
              mountPath: /mnt/nvme/lmcache
      volumes:
        - name: dshm
          emptyDir:
            medium: Memory
            sizeLimit: 32Gi
        - name: lmcache-cfg
          configMap:
            name: vllm-lmcache-config
        - name: nvme-kv
          hostPath:
            path: /mnt/nvme/lmcache
            type: DirectoryOrCreate
```

### Executable Roofline & Topology Preflight Auditor (`vllm_tier_audit.py`)

Before deploying a configuration to bare metal or Kubernetes, run a deterministic preflight validator that checks all eight invariants—**host pinned-memory OOM headroom (`Unevictable`), `gds_buffer_size` HBM overcommit, hybrid PCIe contention, NUMA socket alignment, `O_DIRECT` double-buffering, NVMe DWPD wear rate, `prefetch` group constraints, and `RLIMIT_MEMLOCK` / `/dev/shm` sizing**:

```python
"""Preflight capacity, roofline, and Linux topology auditor for tiered vLLM serving."""

from __future__ import annotations

from dataclasses import dataclass
from typing import List


GIB = 1024 ** 3
GB_DEC = 1000 ** 3


@dataclass(frozen=True)
class ModelSpec:
    name: str
    params_b: float
    n_layers: int
    n_kv_heads: int
    head_dim: int
    weight_bytes_per_param: float = 2.0  # 2.0=BF16/FP16, 1.0=FP8/INT8, 0.5=FP4
    kv_bytes_per_elem: int = 2  # 2=BF16/FP16, 1=FP8


@dataclass(frozen=True)
class HardwareSpec:
    hbm_gb: float
    hbm_bw_gbps: float
    pcie_effective_gbps: float
    nvme_read_gbps: float
    nvme_write_gbps: float
    nvme_capacity_gb: float
    nvme_dwpd: float
    host_ram_gb: float
    shm_gb: float
    memlock_limit_gb: float  # float("inf") for unlimited
    gpu_numa_node: int
    cpu_mem_numa_node: int
    nvme_numa_node: int
    has_nvlink_c2c: bool
    tflops_bf16: float
    mfu: float = 0.45


@dataclass(frozen=True)
class OffloadPlan:
    gpu_memory_utilization: float
    kv_connector: str  # "none" | "OffloadingConnector" | "LMCacheConnectorV1"
    cpu_kv_gb: float
    use_local_disk: bool
    use_odirect: bool
    save_decode_cache: bool
    gds_buffer_mib: int
    weight_mode: str  # "none" | "uva" | "prefetch"
    cpu_offload_gb: float
    offload_group_size: int = 0
    offload_num_in_group: int = 0
    offload_prefetch_step: int = 1
    base_runtime_ram_gb: float = 28.0
    sustained_decode_tok_s: float = 120.0


@dataclass(frozen=True)
class Finding:
    severity: str
    code: str
    detail: str


def kv_bytes_per_token(model: ModelSpec) -> int:
    """Return exact K+V footprint in bytes per sequence token (GQA-aware)."""
    return 2 * model.n_layers * model.n_kv_heads * model.head_dim * model.kv_bytes_per_elem


def estimate_prefill_vs_load_sec(
    model: ModelSpec, hw: HardwareSpec, prompt_tokens: int
) -> dict[str, float]:
    """Compare cold prefill TTFT against pinned-RAM DMA and NVMe KV restore latency."""
    if prompt_tokens <= 0:
        raise ValueError("prompt_tokens must be positive")
    effective_flops = hw.tflops_bf16 * 1e12 * hw.mfu
    cold_prefill_s = (2.0 * model.params_b * 1e9 * prompt_tokens) / effective_flops

    kv_bytes = kv_bytes_per_token(model) * prompt_tokens
    kv_gib = kv_bytes / GIB
    # PCIe/NVMe rates are GB/s (decimal), so convert KV bytes to GB first —
    # dividing GiB by GB/s understates load time by ~7%.
    kv_gb = kv_bytes / GB_DEC
    ram_dma_s = kv_gb / hw.pcie_effective_gbps
    nvme_stage_s = kv_gb / min(hw.nvme_read_gbps, hw.pcie_effective_gbps)

    return {
        "kv_gib": round(kv_gib, 3),
        "cold_prefill_s": round(cold_prefill_s, 3),
        "ram_dma_load_s": round(ram_dma_s, 3),
        "nvme_load_s": round(nvme_stage_s, 3),
        "ram_speedup_x": round(cold_prefill_s / ram_dma_s, 2),
        "nvme_speedup_x": round(cold_prefill_s / nvme_stage_s, 2),
    }


def estimate_weight_offload_decode(
    model: ModelSpec, hw: HardwareSpec, plan: OffloadPlan, batch_size: int = 1
) -> dict[str, float]:
    """Compute decode TPOT/throughput roofline and layerwise prefetch overlap ratio."""
    total_weight_gb = model.params_b * model.weight_bytes_per_param
    if plan.weight_mode == "prefetch" and plan.offload_group_size > 0:
        offload_frac = min(1.0, plan.offload_num_in_group / plan.offload_group_size)
    elif plan.weight_mode == "uva":
        offload_frac = min(1.0, plan.cpu_offload_gb / max(total_weight_gb, 1e-6))
    else:
        offload_frac = 0.0

    offloaded_gb = total_weight_gb * offload_frac
    resident_gb = max(0.0, total_weight_gb - offloaded_gb)

    hbm_step_s = resident_gb / hw.hbm_bw_gbps
    bus_step_s = offloaded_gb / hw.pcie_effective_gbps

    if plan.weight_mode == "prefetch" and plan.offload_group_size > 0:
        resident_in_group = max(1, plan.offload_group_size - plan.offload_num_in_group)
        per_layer_gb = total_weight_gb / model.n_layers
        group_compute_s = (resident_in_group * per_layer_gb) / hw.hbm_bw_gbps
        group_h2d_s = (plan.offload_num_in_group * per_layer_gb) / hw.pcie_effective_gbps
        overlap_ratio = group_compute_s / max(group_h2d_s, 1e-9)
        step_s = max(hbm_step_s, bus_step_s)
    else:
        overlap_ratio = 0.0
        step_s = hbm_step_s + bus_step_s

    tok_s = batch_size / max(step_s, 1e-9)
    return {
        "total_weight_gb": round(total_weight_gb, 2),
        "offloaded_weight_gb": round(offloaded_gb, 2),
        "tpot_ms": round(step_s * 1000.0, 2),
        "decode_tok_s": round(tok_s, 2),
        "overlap_ratio": round(overlap_ratio, 4),
    }


def audit_offload_plan(
    model: ModelSpec, hw: HardwareSpec, plan: OffloadPlan
) -> List[Finding]:
    """Validate pinned RAM, HBM headroom, PCIe contention, NUMA, O_DIRECT, DWPD, and prefetch math."""
    findings: List[Finding] = []
    pinned_total_gb = plan.cpu_kv_gb + plan.cpu_offload_gb

    # 1. Host pinned-memory OOM hazard (cudaHostAlloc / mlock creates Unevictable pages)
    total_host_commit_gb = plan.base_runtime_ram_gb + pinned_total_gb
    if total_host_commit_gb > 0.85 * hw.host_ram_gb:
        findings.append(
            Finding(
                severity="CRITICAL",
                code="PINNED_MEMORY_OOM_RISK",
                detail=(
                    f"base({plan.base_runtime_ram_gb:.1f} GiB) + pinned({pinned_total_gb:.1f} GiB) = "
                    f"{total_host_commit_gb:.1f} GiB exceeds 85% of host RAM ({hw.host_ram_gb:.1f} GiB)"
                ),
            )
        )

    # 2. GPU HBM utilization + cuFile GDS pre-registered buffer overcommit
    gds_frac = (plan.gds_buffer_mib / 1024.0) / hw.hbm_gb
    if plan.gpu_memory_utilization + gds_frac > 0.96:
        findings.append(
            Finding(
                severity="HIGH",
                code="GPU_UTIL_GDS_OVERCOMMIT",
                detail=(
                    f"gpu_memory_utilization ({plan.gpu_memory_utilization:.2f}) + "
                    f"gds_buffer ({gds_frac:.3f}) exceeds 0.96 HBM safety ceiling"
                ),
            )
        )

    # 3. Simultaneous KV + weight PCIe DMA contention without NVLink-C2C
    kv_active = plan.kv_connector != "none" and (plan.cpu_kv_gb > 0 or plan.use_local_disk or plan.gds_buffer_mib > 0)
    weight_active = plan.weight_mode != "none"
    if kv_active and weight_active and not hw.has_nvlink_c2c:
        findings.append(
            Finding(
                severity="HIGH",
                code="PCIE_HYBRID_CONTENTION",
                detail=(
                    "Simultaneous KV-cache offloading and model weight offloading share one PCIe root "
                    "complex without NVLink-C2C coherence, causing severe H2D/D2H bandwidth contention"
                ),
            )
        )

    # 4. Cross-socket NUMA DMA penalty
    if hw.gpu_numa_node != hw.cpu_mem_numa_node or (
        plan.use_local_disk and hw.gpu_numa_node != hw.nvme_numa_node
    ):
        findings.append(
            Finding(
                severity="HIGH",
                code="NUMA_CROSS_SOCKET_DMA",
                detail=(
                    f"GPU on NUMA {hw.gpu_numa_node} mismatched with RAM NUMA {hw.cpu_mem_numa_node} "
                    f"or NVMe NUMA {hw.nvme_numa_node}; cross-UPI/xGMI bounce halves DMA throughput"
                ),
            )
        )

    # 5. Page-cache double buffering when local_disk lacks O_DIRECT or GDS
    if (
        plan.use_local_disk
        and not plan.use_odirect
        and plan.gds_buffer_mib == 0
        and pinned_total_gb >= 0.4 * hw.host_ram_gb
    ):
        findings.append(
            Finding(
                severity="HIGH",
                code="PAGE_CACHE_DOUBLE_BUFFER",
                detail=(
                    "NVMe disk tier lacks use_odirect=true or GDS; Linux page cache duplicates "
                    "KV chunks alongside pinned DRAM and starves Unevictable headroom"
                ),
            )
        )

    # 6. NVMe endurance / DWPD burnout under save_decode_cache
    if plan.use_local_disk and plan.save_decode_cache:
        daily_bytes = plan.sustained_decode_tok_s * kv_bytes_per_token(model) * 86400.0
        daily_budget_bytes = hw.nvme_capacity_gb * GB_DEC * hw.nvme_dwpd
        if daily_bytes > daily_budget_bytes:
            findings.append(
                Finding(
                    severity="HIGH",
                    code="NVME_DWPD_WEAR_HAZARD",
                    detail=(
                        f"save_decode_cache writes {daily_bytes / 1e12:.2f} TB/day, exceeding "
                        f"drive DWPD budget ({daily_budget_bytes / 1e12:.2f} TB/day)"
                    ),
                )
            )

    # 7. Prefetch group parameter invariants (vLLM schema: step is ge=0, so only
    #    negative steps are invalid; step 0 is valid but prefetches nothing)
    if plan.weight_mode == "prefetch":
        if (
            plan.offload_group_size <= 0
            or plan.offload_num_in_group <= 0
            or plan.offload_num_in_group > plan.offload_group_size
            or plan.offload_prefetch_step < 0
        ):
            findings.append(
                Finding(
                    severity="CRITICAL",
                    code="PREFETCH_GROUP_INVALID",
                    detail=(
                        f"Invalid prefetch tuple group_size={plan.offload_group_size}, "
                        f"num_in_group={plan.offload_num_in_group}, step={plan.offload_prefetch_step}"
                    ),
                )
            )

    # 8. RLIMIT_MEMLOCK / IPC_LOCK & /dev/shm checks
    if pinned_total_gb > hw.memlock_limit_gb or hw.shm_gb < 8.0:
        findings.append(
            Finding(
                severity="HIGH",
                code="MEMLOCK_OR_SHM_UNDERSIZED",
                detail=(
                    f"Pinned allocation ({pinned_total_gb:.1f} GiB) vs RLIMIT_MEMLOCK "
                    f"({hw.memlock_limit_gb:.1f} GiB) or /dev/shm ({hw.shm_gb:.1f} GiB < 8 GiB)"
                ),
            )
        )

    return findings
```

And its verified `unittest` suite (`test_vllm_tier_audit.py`), passing 4/4 checks:

```python
import math
import unittest

from vllm_tier_audit import (
    HardwareSpec,
    ModelSpec,
    OffloadPlan,
    audit_offload_plan,
    estimate_prefill_vs_load_sec,
    estimate_weight_offload_decode,
    kv_bytes_per_token,
)


LLAMA3_70B_BF16 = ModelSpec(
    name="Llama-3.1-70B-Instruct",
    params_b=70.6,
    n_layers=80,
    n_kv_heads=8,
    head_dim=128,
    weight_bytes_per_param=2.0,
    kv_bytes_per_elem=2,
)

H100_PCIE5_HOST = HardwareSpec(
    hbm_gb=80.0,
    hbm_bw_gbps=3350.0,
    pcie_effective_gbps=52.0,
    nvme_read_gbps=24.0,
    nvme_write_gbps=14.0,
    nvme_capacity_gb=1920.0,
    nvme_dwpd=0.6,
    host_ram_gb=256.0,
    shm_gb=32.0,
    memlock_limit_gb=math.inf,
    gpu_numa_node=0,
    cpu_mem_numa_node=0,
    nvme_numa_node=0,
    has_nvlink_c2c=False,
    tflops_bf16=989.0,
    mfu=0.45,
)


class TestVllmTierAudit(unittest.TestCase):
    def test_llama70b_kv_footprint_and_ttft_crossover(self) -> None:
        self.assertEqual(kv_bytes_per_token(LLAMA3_70B_BF16), 327_680)
        stats = estimate_prefill_vs_load_sec(LLAMA3_70B_BF16, H100_PCIE5_HOST, 131_072)
        self.assertAlmostEqual(stats["kv_gib"], 40.0, places=2)
        self.assertGreater(stats["ram_speedup_x"], 25.0)
        self.assertGreater(stats["nvme_speedup_x"], 10.0)

    def test_batch1_weight_offload_hits_pcie_wall(self) -> None:
        plan = OffloadPlan(
            gpu_memory_utilization=0.90,
            kv_connector="none",
            cpu_kv_gb=0.0,
            use_local_disk=False,
            use_odirect=False,
            save_decode_cache=False,
            gds_buffer_mib=0,
            weight_mode="prefetch",
            cpu_offload_gb=70.0,
            offload_group_size=4,
            offload_num_in_group=2,
            offload_prefetch_step=1,
        )
        perf = estimate_weight_offload_decode(LLAMA3_70B_BF16, H100_PCIE5_HOST, plan, batch_size=1)
        # 50% of 141.2 GB offloaded across 52 GB/s PCIe cannot exceed ~1.4 tok/s at batch=1
        self.assertLess(perf["decode_tok_s"], 2.0)
        self.assertLess(perf["overlap_ratio"], 0.1)

    def test_broken_plan_triggers_all_eight_findings(self) -> None:
        broken_hw = HardwareSpec(
            hbm_gb=80.0,
            hbm_bw_gbps=3350.0,
            pcie_effective_gbps=52.0,
            nvme_read_gbps=14.0,
            nvme_write_gbps=8.0,
            nvme_capacity_gb=1920.0,
            nvme_dwpd=0.3,
            host_ram_gb=128.0,
            shm_gb=2.0,
            memlock_limit_gb=16.0,
            gpu_numa_node=0,
            cpu_mem_numa_node=1,
            nvme_numa_node=1,
            has_nvlink_c2c=False,
            tflops_bf16=989.0,
        )
        broken_plan = OffloadPlan(
            gpu_memory_utilization=0.92,
            kv_connector="LMCacheConnectorV1",
            cpu_kv_gb=64.0,
            use_local_disk=True,
            use_odirect=False,
            save_decode_cache=True,
            gds_buffer_mib=8192,
            weight_mode="prefetch",
            cpu_offload_gb=48.0,
            offload_group_size=4,
            offload_num_in_group=6,  # invalid > group_size
            offload_prefetch_step=-1,  # invalid: vLLM schema is ge=0 (0 = no lookahead)
            base_runtime_ram_gb=24.0,
            sustained_decode_tok_s=150.0,
        )
        codes = {f.code for f in audit_offload_plan(LLAMA3_70B_BF16, broken_hw, broken_plan)}
        expected_seven = {
            "PINNED_MEMORY_OOM_RISK",
            "GPU_UTIL_GDS_OVERCOMMIT",
            "PCIE_HYBRID_CONTENTION",
            "NUMA_CROSS_SOCKET_DMA",
            "NVME_DWPD_WEAR_HAZARD",
            "PREFETCH_GROUP_INVALID",
            "MEMLOCK_OR_SHM_UNDERSIZED",
        }
        self.assertTrue(expected_seven.issubset(codes), f"missing codes: {expected_seven - codes}")

        no_gds_plan = OffloadPlan(
            gpu_memory_utilization=0.90,
            kv_connector="LMCacheConnectorV1",
            cpu_kv_gb=64.0,
            use_local_disk=True,
            use_odirect=False,
            save_decode_cache=False,
            gds_buffer_mib=0,
            weight_mode="none",
            cpu_offload_gb=0.0,
        )
        no_gds_codes = {f.code for f in audit_offload_plan(LLAMA3_70B_BF16, broken_hw, no_gds_plan)}
        self.assertIn("PAGE_CACHE_DOUBLE_BUFFER", no_gds_codes)

    def test_hardened_plan_passes_cleanly(self) -> None:
        hardened_plan = OffloadPlan(
            gpu_memory_utilization=0.90,
            kv_connector="LMCacheConnectorV1",
            cpu_kv_gb=48.0,
            use_local_disk=True,
            use_odirect=True,
            save_decode_cache=False,
            gds_buffer_mib=0,
            weight_mode="none",
            cpu_offload_gb=0.0,
            base_runtime_ram_gb=32.0,
        )
        self.assertEqual(audit_offload_plan(LLAMA3_70B_BF16, H100_PCIE5_HOST, hardened_plan), [])


if __name__ == "__main__":
    unittest.main()
```

---

## 6. Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Observable Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **`OOMKilled` (`SIGKILL`) on Active Serving Pod** | `cudaHostAlloc` creates `Unevictable` Linux pages; swap cannot reclaim pinned KV/weight buffers | Sudden `Exit 137` under load while `nvidia-smi` shows plenty of free VRAM | Budget `base + cpu_kv + cpu_offload <= 0.85 * host_ram`; align `memory.limits` |
| **CUDA / `cuMemHostAlloc` Startup Failure** | Container `RLIMIT_MEMLOCK` defaults to 64 KiB without `IPC_LOCK` | `cudaErrorMemoryAllocation` or pinned pool initialization abort | Set `LimitMEMLOCK=infinity` in systemd or add `IPC_LOCK` in Kubernetes |
| **GDS HBM Allocation Crash** | `gds_buffer_size` (e.g., `8192` MiB) eats HBM not subtracted from `--gpu-memory-utilization` | Engine crashes during KV-cache block allocation right after model weight load | Subtract `gds_buffer_size / hbm_gb` from `--gpu-memory-utilization` (`<= 0.80`) |
| **Page-Cache Double-Buffering Thrash** | `LMCacheConnectorV1` writes/reads `local_disk` via buffered POSIX VFS without `O_DIRECT` | Host `Cached` RAM balloons to 100%, starving pinned RAM and spiking disk tail latency | Enable `extra_config: { use_odirect: true }` (or switch to `cuFile` GDS) |
| **Cross-Socket NUMA DMA Cliff** | GPU on NUMA 0 accesses pinned RAM or NVMe controller wired to NUMA 1 | H2D/D2H KV restore drops by ~35–50% (`nvidia-smi topo -m` shows `SYS`) | Pin pod/service via `numactl --cpunodebind=N --membind=N` or `single-numa-node` |
| **Batch=1 Weight Offload TPOT Collapse** | Offloading 50% of dense weights over PCIe Gen5 forces `70+ GB` reads per decode token | Single-stream TPOT jumps past `1.3 s/tok` (`< 1 tok/s`) | Keep weights resident (quantize FP8/FP4 or add TP), or restrict weight spill to high-batch/C2C |
| **Hybrid KV + Weight PCIe Saturation** | KV offload (`D2H`/`H2D`) and weight prefetch (`H2D`) share one PCIe x16 root complex | Both TTFT and TPOT degrade erratically whenever long-context prefill overlaps decode | Separate KV tiering and weight offloading on PCIe hosts; reserve hybrid for NVLink-C2C |
| **Prefetch Configuration Rejection** | `offload_num_in_group > offload_group_size` or `offload_prefetch_step < 0` | Immediate vLLM config validation error at boot (`ge=0` schema) | Enforce `offload_group_size > 0`, `1 <= num_in_group <= group_size`, `step >= 0` (use `>= 1` in practice — `0` prefetches nothing) |
| **Premature NVMe Flash Wear-Out** | `save_decode_cache: true` flushes every unique decode token (`320 KiB/tok`) to low-DWPD SSD | Multi-terabyte daily writes exhaust drive SMART media wearout months early | Set `save_decode_cache: false` for standard chat/RAG; reserve decode persistence for `3+ DWPD` |
| **Missing CPU Gateway in `TieringOffloadingSpec`** | Operator omits `cpu_bytes_to_use` assuming GPU DMA writes straight to `"fs"` | `TieringOffloadingSpec` rejects config or stalls because secondary tiers lack GPU DMA | Always size a pinned CPU primary tier (`cpu_bytes_to_use` in bytes) ahead of `"fs"` |
| **`/dev/shm` `Bus error` in TP Workers** | Default Docker/K8s `/dev/shm` (`64 MiB`) overflows during multi-GPU PyTorch/NCCL IPC | Worker crashes with `SIGBUS` or hangs during tensor-parallel initialization | Mount `emptyDir: { medium: Memory, sizeLimit: 32Gi }` at `/dev/shm` |
| **Zero-Copy UVA Stalls on Dense Layers** | `--cpu-offload-gb` triggers fine-grained uncoalesced GPU reads over PCIe | GPU SM utilization drops below 10% with extreme warp-stall `long_scoreboard` metrics | Switch dense PCIe models from `uva` to `--offload-backend prefetch` with `torch.compile` |

---

## Closing Thought

Breaking the HBM wall in **vLLM V1** is never about pretending an NVMe SSD is VRAM. It is an exercise in **tiering discipline**: letting GPU HBM hold active compute and hot blocks, using **pinned host RAM** (and **CXL `kmem`**) as an explicit `cudaMemcpyAsync` staging bridge or **static double-buffered layerwise prefetch ring**, bypassing Linux's page cache with **`O_DIRECT`** or **`cuFile` GPUDirect Storage**, respecting **PCIe/NUMA topology and `Unevictable` memory limits**, and keeping **prefix-reusable KV tiering** cleanly separated from **bus-bound weight offloading**.
