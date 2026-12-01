---
title: "Testing NVFP4, MXFP4, Hadamard Rotation, and SVDQuant on Real Silicon: A Grace Hopper GH200 & vLLM 0.30 Empirical Audit"
description: "An empirical reality check of our FP4 microscaling and Hadamard rotation deep dive on a live NVIDIA GH200 (SM90) and vLLM 0.30.0—catching a 2x B200 PFLOPS erratum, exposing BOS-sink smearing under global FWHT vs. SVDQuant, and fixing broken ModelOpt and non-power-of-2 code."
pubDate: "2026-12-01"
updatedDate: "2026-12-01"
heroImage: "54.jpg"
tags:
  ["ai-ml", "llm", "cuda", "hardware", "performance", "vllm", "quantization"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Publishing a systems deep dive without running every equation, Python snippet, CLI flag, and quantization assumption against real silicon is how subtle errors survive into production runbooks.

After publishing [Sub-4-Bit Frontier: OCP Microscaling (MXFP4), NVIDIA NVFP4, and Hadamard Outlier Rotation for Lossless LLM Inference](/blog/fp4-mx-microscaling-blackwell-nvfp4-quantization-aware-llm-inference), we built a reproducible verification harness and audited every claim from that article—bit-by-bit, kernel-by-kernel, and layer-by-layer—on a live **NVIDIA Grace Hopper `GH200 480GB` (`sm_90`)** node running **PyTorch `2.13.0+cu132`**, **vLLM `0.30.0`**, and **Transformers `5.17.0`**, evaluated against cached weights for **`unsloth/Llama-3.2-1B`** (`d_interm = 8192`), **`Qwen/Qwen3.5-4B`** (`d_interm = 9216`), and **`nm-testing/Qwen3-30B-A3B-MXFP4A16`**.

The results split cleanly into **core math that holds up down to the bit**, **concrete CLI/spec errata that fail on real machines**, and **one unexpected numerical twist on real transformers** where blind global Walsh-Hadamard rotation actually _degraded_ `NVFP4` unless paired with calibration or `SVDQuant`.

---

## Executive Verification Scorecard

| Claim / Section Audited                                     |           Verdict           | Measured Reality on GH200 (`sm_90`) & `vLLM 0.30.0`                                                                                                                                                                                                                                                                                                            |
| :---------------------------------------------------------- | :-------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **B200 FP4 Peak (`20` dense / `40` sparse PFLOPS per GPU)** |      **FAIL (2x off)**      | Single Blackwell B200 GPU peaks at **`9–10 PFLOPS` dense / `18–20 PFLOPS` sparse** (`72 / 144 PFLOPS` per 8-GPU DGX B200). `20 / 40 PFLOPS` is dual-GPU GB200 Superchip compute.                                                                                                                                                                               |
| **Hopper vs. Blackwell FP4 Tensor Core Dispatch**           |          **PASS**           | `vLLM 0.30.0` reports `cutlass_scaled_mm_supports_fp4(sm_90) == False` (`sm_100`/`sm_120 == True`) and dispatches NVFP4 weights on GH200 to **`MarlinNvFp4LinearKernel`** (`W4A16`).                                                                                                                                                                           |
| **`E2M1` Bit Patterns, Bitwidths & 70B Weight Size**        |          **PASS**           | All 16 patterns decode strictly to `±{0, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0}` (zero `Inf`/`NaN`). Effective bitwidths (`4.125` / `4.25` / `4.50`) give `39.38 GB` decimal (`36.67 GiB` binary) for `70B NVFP4`.                                                                                                                                                 |
| **`E8M0` Sawtooth Cliff & `~2.4×` NVFP4 MSE Advantage**     | **PASS (Regime-dependent)** | Crossing `amax: 6.00 → 6.05` triggers a **`+48.3%`** MXFP4 MSE jump while NVFP4 stays smooth; `MSE(MXFP4)/MSE(NVFP4)` measures `1.47×` (Gaussian), `2.03×` (Laplace), `2.78×` (Student-t df=3), and **`2.16×`** on `Qwen3.5-4B` Layer 6.                                                                                                                       |
| **Verbatim `fast_hadamard_rotate_block` Correctness**       |      **PASS w/ Bugs**       | Norm check (`atol=1e-4`), orthogonal invariance (`2.82e-4` FP32), and exact `90.51×` impulse damping at `d = 8192` pass. **Bugs:** docstring wrongly claims _"In-place"_ (`x.clone()` is used) and `d = 28672` (`Llama-3.3-70B`) / `d = 9216` (`Qwen3.5-4B`) crash with `AssertionError`.                                                                      |
| **FWHT Latency `<8 µs` at `d = 8192`**                      |      **FAIL (Python)**      | Verbatim Python loop runs in **`695.9 µs` eager** (`638.5 µs` batched) and **`93.9 µs` compiled** (`70.7 µs` batched) in `bf16` on GH200. Sub-8 µs requires a custom fused CUDA C++ kernel, not pure PyTorch.                                                                                                                                                  |
| **Extreme `SiLU_and_Mul → down_proj` Outliers**             |          **PASS**           | Observed up to **`191,258×`** max/median on `Llama-3.2-1B` Layer 1 (`raw_max = 1144.0`) and **`2,346×`** on `Qwen3.5-4B` Layer 6 (`raw_max = 111.5` at Layer 31).                                                                                                                                                                                              |
| **Hadamard Helps `W4A4` Accuracy Unconditionally**          |    **NUANCED / CAVEAT**     | Rotation improves **`MXFP4`** reliably (`10.54 → 9.81` PPL; `+1.1 to +1.8 dB` on non-sink layers). On **`NVFP4`**, unrotated `NVFP4` already outperforms `MXFP4` (`8.12` vs `10.54` PPL), while global FWHT smears sparse token-0 sink spikes across all `512` micro-blocks unless paired with calibration or **`SVDQuant-R16`** (**`5.3972`** best W4A4 PPL). |
| **Section 3 `modelopt` PTQ Command**                        |          **FAIL**           | `-m modelopt.torch.quantization.examples.llm_ptq` is not an importable module, `--model` should be `--pyt_ckpt_path`, `--export_fmt hf` is missing, `--auto_quantize_bits` is deprecated in ModelOpt `v0.46+`, and `--qformat nvfp4` alone does not enable Hadamard rotation.                                                                                  |
| **Section 3 `vllm serve` Flags**                            |         **CAVEAT**          | `--quantization modelopt` silently works via `override_quantization_method` (`NVFP4` → `modelopt_fp4`), though explicit `--quantization modelopt_fp4` (or auto-detect) is canonical. `--kv-cache-dtype fp8_e4m3` is valid in `vLLM 0.30.0`.                                                                                                                    |
| **Section 4 Benchmark Table (`76.1%`, `3.42×`)**            |     **UNVERIFIED HERE**     | Consistent with NVIDIA's published `nvidia/Llama-3.3-70B-Instruct-NVFP4` retention (`>98–99%`), but `sm_90` GH200 hardware cannot execute Blackwell `tcgen05` W4A4 kernels to verify the `3.42×` speedup locally.                                                                                                                                              |

---

## 1. Erratum #1 & Hopper (`SM90`) vs. Blackwell (`SM100`) Dispatch in `vLLM 0.30.0`

First, a direct hardware specification correction to line 87 of the original article:

> **Correction:** The original post listed Blackwell `SM100` `tcgen05.mma.kind::mxf4nvf4` throughput at **20 PFLOPS dense (40 PFLOPS sparse) per B200 GPU**. According to official NVIDIA HGX/DGX B200 datasheets (`144 PFLOPS sparse / 72 PFLOPS dense` across an 8-GPU baseboard), a **single B200 GPU peaks at 9–10 PFLOPS dense / 18–20 PFLOPS sparse FP4**. `20 PFLOPS dense / 40 PFLOPS sparse` is dual-GPU **GB200** compute (two B200 dies coupled to a Grace CPU)—double the single-die B200 ceiling.

Second, what actually happens when you feed an `NVFP4` checkpoint into **vLLM `0.30.0`** on Hopper **`SM90`** (`NVIDIA GH200 480GB`)? Does vLLM reject the model, run software emulation, or convert it cleanly? We probed vLLM's quantization registry, CUTLASS capability checks, and kernel factory directly on the GH200:

```text
+---------------------------------------------------------------------------------+
|               vLLM 0.30.0 NVFP4 CHECKPOINT DISPATCH BY GPU ARCHITECTURE         |
+---------------------------------------------------------------------------------+
|                                                                                 |
|  Checkpoint: config.json -> {"quant_method": "modelopt", "quant_algo": "NVFP4"} |
|    └─> ModelOptNvFp4Config.override_quantization_method() => "modelopt_fp4"     |
|    └─> Weight spec: u8 packed E2M1, scale(fp8_e4m3fn, 1x16), scale2(fp32)       |
|                                                                                 |
|  Branch A: NVIDIA GH200 / H200 / H100 (SM90)                                    |
|    ├── cutlass_scaled_mm_supports_fp4(sm_90)      ==> False                     |
|    ├── TorchNvFp4LinearKernel                     ==> Unsupported (needs sm_10x)|
|    ├── FlashInferCutlass/CuteDslNvFp4LinearKernel ==> Unsupported (needs sm_10x)|
|    └── Selected Kernel: MarlinNvFp4LinearKernel                                 |
|        └─> Dequantizes E2M1 weights to BF16/FP16 on the fly (W4A16 Tensor Core) |
|                                                                                 |
|  Branch B: NVIDIA Blackwell B200 / GB200 (SM100) / RTX 5090 (SM120)             |
|    ├── cutlass_scaled_mm_supports_fp4(sm_100/120) ==> True                      |
|    └── Selected Kernel: CutlassNvFp4LinearKernel / FlashInfer CuteDSL           |
|        └─> Native hardware W4A4 microscaled tcgen05.mma execution               |
+---------------------------------------------------------------------------------+
```

![vLLM 0.30 NVFP4 Kernel Dispatch Across Hopper SM90 Marlin Fallback and Blackwell SM100 Native W4A4](/images/gh200-sm90-marlin-vs-sm100-nvfp4-dispatch.jpg)
_Figure 1: `vLLM 0.30.0` routes the exact same `modelopt_fp4` checkpoint onto `MarlinNvFp4LinearKernel` (`W4A16`) on Hopper `SM90` versus native `W4A4` CUTLASS/FlashInfer kernels on Blackwell `SM100`/`SM120`._

Probing every `NvFp4LinearKernel` subclass inside `vLLM 0.30.0` on `athena` confirmed the exact capability gates:

- **`cutlass_scaled_mm_supports_fp4()`:** `sm_80 = False`, `sm_89 = False`, **`sm_90 = False`**, **`sm_100 = True`**, **`sm_120 = True`**.
- **Disabled W4A4/Blackwell kernels on GH200 (`sm_90`):** `CutlassNvFp4LinearKernel`, `TorchNvFp4LinearKernel` (`'Torch NVFP4 requires sm_10x (Blackwell)'`), `FlashInferCuteDslNvFp4LinearKernel` (`'FlashInfer cutedsl requires sm_10x'`), `FlashInferCutlassNvFp4LinearKernel`, and `B12xNvFp4LinearKernel`.
- **Supported fallback kernels on GH200 (`sm_90`):** `MarlinNvFp4LinearKernel`, `HummingNvFp4LinearKernel`, and `EmulationNvFp4LinearKernel`.
- **Runtime selection:** Both `init_nvfp4_linear_kernel(use_a16=False)` and `init_nvfp4_linear_kernel(use_a16=True)` log `Using MarlinNvFp4LinearKernel for NVFP4 GEMM`—meaning **NVFP4 weights still save 3.5× memory bandwidth on Hopper (`W4A16`), but W4A4 compute throughput gains require `SM100`/`SM120` hardware**.

We also verified the internal weight contract resolved by `vllm.model_executor.layers.quantization.modelopt.resolve("NVFP4", ...)`:

```text
QuantKey(u8, scale(f8e4m3fn, static, GroupShape(row=1, col=16)), scale2(f32, static, per_tensor), symmetric)
```

And inspecting the cached `nm-testing/Qwen3-30B-A3B-MXFP4A16` safetensors shards confirmed production `MXFP4` checkpoints likewise store packed `U8` pairs (`[2048, 384]` for a `K = 768` intermediate projection) alongside 8-bit `U8` `E8M0` scales (`[2048, 24]`, exact `768 / 32 = 24` groups).

---

## 2. Bit-Exact `E2M1`, the `E8M0` Sawtooth Cliff, and the `2.4×` MSE Ratio

Next we built bit-exact PyTorch quantizers (`FP8 E4M3` via hardware `torch.float8_e4m3fn`, `INT4-g128` symmetric/asymmetric with `FP16` scales, `OCP MXFP4` with 32-element blocks and `2^ceil(log2(amax / 6.0))` `E8M0` scales, and `NVIDIA NVFP4` with 16-element blocks, `FP32` global `S_tensor`, and `FP8 E4M3` block scales).

### Exhaustive Bit Encoding & 70B Footprint Accounting

1. **`E2M1` 4-bit decode (`0b0000`–`0b1111`):** With exponent bias `b = 1` and zero `Inf`/`NaN` encodings, all 16 bit patterns evaluate to exact `[0.0, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0, -0.0, -0.5, -1.0, -1.5, -2.0, -3.0, -4.0, -6.0]`. Verified.
2. **Effective bitwidths:**
   - `INT4-g128` (symmetric, 16-bit FP16 scale): `(128 × 4 + 16) / 128 = 4.125` bits/weight.
   - `OCP MXFP4` (32-elem, 8-bit E8M0 scale): `(32 × 4 + 8) / 32 = 4.250` bits/weight.
   - `NVIDIA NVFP4` (16-elem, 8-bit E4M3 scale + 32-bit tensor scalar): `(16 × 4 + 8) / 16 = 4.500` bits/weight.
3. **Decimal `GB` (`10⁹`) vs. Binary `GiB` (`2³⁰`) for 70B weights:** The original article mixed SI `GB` (`10⁹`) against typical GPU tooling that reports `GiB` (`2³⁰`). On a pure `70 × 10⁹` parameter weight budget:
   - `BF16` (`16.0 bpw`): **`140.00 GB`** (`130.39 GiB`)
   - `FP8` (`8.0 bpw`): **`70.00 GB`** (`65.19 GiB`)
   - `NVFP4` (`4.50 bpw`): **`39.38 GB`** (`36.67 GiB`)
   - `MXFP4` (`4.25 bpw`): **`37.19 GB`** (`34.63 GiB`)
   - `INT4-g128` (`4.125 bpw`): **`36.09 GB`** (`33.61 GiB`; the article's `36.2 GB` accounts for unquantized `embed_tokens`/`lm_head` and norm overheads)

### Measuring the `E8M0` Sawtooth Discontinuity

We tested the exact failure mode described in Section 1 of the original post by scaling a fixed 32-element Gaussian block across the `6.00 → 6.05` and `11.90 → 12.05` power-of-two octaves on CUDA:

| Block `amax` |     `MXFP4` `E8M0` Scale      |         `MXFP4` MSE          | `NVFP4` MSE | MSE Ratio (`MX / NV`) |
| :----------: | :---------------------------: | :--------------------------: | :---------: | :-------------------: |
|    `5.95`    |            `1.00`             |          `0.06289`           |  `0.06068`  |        `1.04×`        |
|    `6.00`    |            `1.00`             |          `0.06157`           |  `0.06170`  |        `1.00×`        |
|  **`6.05`**  | **`2.00`** _(2× octave jump)_ | **`0.09132`** _(+48.3% MSE)_ |  `0.06274`  |      **`1.46×`**      |
|   `11.90`    |            `2.00`             |          `0.25156`           |  `0.24272`  |        `1.04×`        |
| **`12.05`**  | **`4.00`** _(2× octave jump)_ | **`0.36650`** _(+45.7% MSE)_ |  `0.24888`  |      **`1.47×`**      |

Crossing `6.00 → 6.05` immediately forces `MXFP4`'s `E8M0` scale to double from `1.00` to `2.00`, spiking block reconstruction MSE by **+48.3%** in a single step while `NVFP4`'s `FP8 E4M3` mantissa bits track the amplitude smoothly.

### Where Does "`~2.4×` Lower MSE" Hold?

Running the same quantizers across `1024 × 4096` synthetic tensors and real transformer layers reveals that the `2.4×` MSE reduction depends heavily on **tail heaviness**:

| Tensor / Distribution                                  |   `MXFP4` MSE / SQNR    |   `NVFP4` MSE / SQNR    | Measured `MSE(MX) / MSE(NV)` |
| :----------------------------------------------------- | :---------------------: | :---------------------: | :--------------------------: |
| Synthetic `Gaussian N(0,1)`                            | `0.013289` (`18.76 dB`) | `0.009035` (`20.44 dB`) |         **`1.47×`**          |
| Synthetic `Laplace(0,1)`                               | `0.034877` (`17.58 dB`) | `0.017155` (`20.66 dB`) |         **`2.03×`**          |
| Synthetic `Student-t (df=3)`                           | `0.067606` (`16.46 dB`) | `0.024290` (`20.91 dB`) |         **`2.78×`**          |
| Synthetic `N(0, 0.5²)` + Spike `Ch0 = 120` (unrotated) | `0.020812` (`22.57 dB`) | `0.003176` (`30.74 dB`) |         **`6.55×`**          |
| Synthetic Spike `Ch0 = 120` after `FWHT`               | `0.043857` (`19.34 dB`) | `0.041011` (`19.63 dB`) |         **`1.07×`**          |
| Real `Qwen3.5-4B` `layers[6].mlp.down_proj` (`W4A4`)   | `0.000108` (`15.51 dB`) | `0.000050` (`18.84 dB`) |         **`2.16×`**          |
| Real `Llama-3.2-1B` `layers[1].mlp.down_proj` (`W4A4`) | `0.015477` (`17.61 dB`) | `0.001707` (`27.19 dB`) |         **`9.07×`**          |

**Takeaway:** Pure Gaussian weights only gain ~`1.47×`, whereas heavy-tailed Student-t/Laplace distributions and real `SiLU_and_Mul` activations land squarely at **`2.0×–2.8×`** (and up to `9×` under unrotated outliers), validating the article's `~2.4×` claim in realistic heavy-tailed inference workloads.

---

## 3. Auditing `fast_hadamard_rotate_block`: Non-In-Place Code, `d = 28672` Crashes, and `<8 µs` vs. `695.9 µs`

Running lines 117–150 of the original article verbatim on CPU and CUDA passed every mathematical invariant check:

- **Norm preservation & damping:** At `d = 256` with `N(0, 0.5²)` + spike `120.0`, raw max/median (`403.7×`) dropped to `1.2×` (`8.86`), and `torch.allclose(norm(x_raw), norm(x_rot), atol=1e-4)` passed.
- **Line 114 `d = 8192` impulse check:** On a pure `120.0` impulse at `d = 8192`, `fast_hadamard_rotate_block` damped peak amplitude to exact `120 / sqrt(8192) = 1.3258` (**`90.51×` damping**). Adding `N(0, 0.5²)` background noise gave `raw_max = 120.00` (`354.6×` max/median) → `rot_max = 3.24` (`2.4×` max/median).
- **Linear-layer orthogonal invariance:** Testing `(X @ W.T) - (FWHT(X) @ FWHT(W).T)` on `16 × 8192` activations and `2048 × 8192` weights produced max error **`2.82e-4`** in `FP32` and `3.50` under `BF16` accumulation.

However, empirical testing surfaced **three concrete issues** in that code block:

1. **Docstring contradicts code (`"In-place"` vs `x.clone()`):** Line 121 advertises _"In-place Fast Walsh-Hadamard Transform"_, but line 129 calls `h = x.clone().view(-1, d)` and returns a new tensor—`x_raw` is untouched.
2. **Crashes on non-power-of-2 LLM dimensions (`Llama-3.3-70B` & `Qwen3.5-4B`):** Despite the article targeting `Llama-3.3-70B` (`intermediate_size = 28672 = 7 × 4096`) and `Qwen3.5-4B` (`9216 = 9 × 1024`), passing `d = 28672` to the verbatim function throws:
   `AssertionError: Dimension must be a power of 2`.
   Production frameworks handle non-power-of-2 `down_proj` widths via **block-diagonal Hadamard transforms** (factoring `d` into blocks of power-of-2 size such as `B = 1024`, `B = 64`, or `B = 16` aligned to `NVFP4`'s micro-block size, or via Kronecker factorization like `H_7 × H_4096` / `H_12 × H_1024`):

```python
import torch

def fast_hadamard_blockwise(x: torch.Tensor, block_size: int | None = None) -> torch.Tensor:
    """Block-diagonal FWHT supporting non-power-of-2 LLM widths (e.g., 9216 = 9x1024, 28672 = 7x4096)."""
    orig_shape = x.shape
    d = orig_shape[-1]
    bs = d if block_size is None else block_size
    if bs <= 0 or (bs & (bs - 1)) != 0:
        raise ValueError(f"block_size must be a positive power of 2, got {bs}")
    if d % bs != 0:
        raise ValueError(f"Last dimension {d} must be divisible by block_size {bs}")

    h = x.reshape(-1, d // bs, bs).reshape(-1, bs)
    step = 1
    while step < bs:
        h = h.view(-1, bs // (2 * step), 2, step)
        a, b = h[:, :, 0, :], h[:, :, 1, :]
        h = torch.stack((a + b, a - b), dim=2).view(-1, bs)
        step *= 2
    return (h / (bs ** 0.5)).reshape(orig_shape)
```

3. **GH200 CUDA Latency (`<8 µs` vs. `695.9 µs`):** Timing the verbatim PyTorch loop with `torch.cuda.Event` (`100` warmup, `500` measured iterations) on `NVIDIA GH200`:

| Shape & Dtype (`d = 8192`) | Eager PyTorch (Median) | Eager Batched | `torch.compile(mode="reduce-overhead")` | Compiled Batched |
| :------------------------- | :--------------------: | :-----------: | :-------------------------------------: | :--------------: |
| `(1, 8192)` `bf16`         |     **`695.9 µs`**     |  `638.5 µs`   |              **`93.9 µs`**              |    `70.7 µs`     |
| `(32, 8192)` `bf16`        |       `689.2 µs`       |  `646.0 µs`   |                `98.5 µs`                |    `73.0 µs`     |
| `(1, 8192)` `fp32`         |       `686.6 µs`       |  `632.9 µs`   |                `94.2 µs`                |    `68.4 µs`     |
| `(32, 8192)` `fp32`        |       `683.2 µs`       |  `631.7 µs`   |                `97.3 µs`                |    `74.4 µs`     |

Because `log2(8192) = 13` stages launch ~26 small PyTorch ops per call, **even CUDA-Graphed `torch.compile` (`70.7–93.9 µs`) is ~9–12× slower than `<8 µs`**, and eager PyTorch (`695.9 µs`) is **~87× slower**. Sub-8 µs execution is real—only when implemented inside a **single fused CUDA C++ warp-shuffle / shared-memory kernel** (e.g., Dao-AI `fast_hadamard_transform` or TensorRT-LLM's fused `SiLU_and_Mul + FWHT` epilogue).

---

## 4. The Real Surprise: BOS Sink-Token Smearing Under Global FWHT vs. `MXFP4`, `NVFP4`, and `SVDQuant`

The biggest lesson from running tests on **real cached transformer weights** (`Llama-3.2-1B` and `Qwen3.5-4B`) rather than synthetic Gaussian/single-spike vectors is how differently **`OCP MXFP4`** and **`NVIDIA NVFP4`** react to uncalibrated Walsh-Hadamard rotation.

### Real `SiLU_and_Mul → down_proj` Outlier Profiles

Capturing actual `mlp.down_proj` inputs across reasoning and code prompts confirmed extreme outlier spikes in both architectures:

- **`unsloth/Llama-3.2-1B` (`16` layers, `d = 8192`):**
  - Layer 0: `raw_max = 49.50` (`13,405.1×` max/median) → after `H_8192`: `max = 0.72` (`71.4×`).
  - Layer 1: `raw_max = 1144.00` (**`191,258.1×`** max/median) → after `H_8192`: `max = 13.35` (`1,021.5×`).
  - Layers 2–14: `109.4×–474.7×` → `7.7×–10.7×`.
  - Layer 15: `raw_max = 360.00` (`9,896.4×`) → `9.23` (`59.8×`).
- **`Qwen/Qwen3.5-4B` (`32` layers, `d = 9216`, block-FWHT `B = 1024`):**
  - Layer 0: `raw_max = 2.38` (`841.3×`) → `25.4×` after block-FWHT(`1024`).
  - Layer 6 (worst): **`2,346.3×`** max/median.
  - Layer 31: `raw_max = 111.50` (`988.5×`) → `max = 14.08` (`58.5×`).

Look closely at Layer 1 of `Llama-3.2-1B` and Layer 31 of `Qwen3.5-4B`. Isolating token 0 (`BOS` / attention-sink token) from tokens `1:` revealed why **global `H_d` rotation helped `MXFP4` on normal tokens while hurting uncalibrated `NVFP4` on sink tokens**:

```text
  PATH A: GLOBAL FWHT ON SPARSE BOS-SINK TOKEN + 16-ELEMENT NVFP4 (UNSCALED PTQ)
  Token 0 has 1 massive channel spike (e.g. 624.0..1144.0), normal channels ~0.006:
    [624.0, 0.01, ..., 0.01] --(FWHT H_8192)--> [~7.25, ~7.25, ..., ~7.25] across 512 blocks!
                                                     └── Quantizing BOTH X and W across all 8192 dims
                                                         multiplies weight noise across every channel!

  PATH B: UNROTATED NVFP4 OR NVFP4 + SVDQUANT RANK-16 BF16 BYPASS
    [624.0, 0.01, ..., 0.01] --> 1 block of 16 absorbs 624.0 via FP8 E4M3 scale; 511 blocks stay tiny!
                             └── + Rank-16 BF16 branch (L1 @ L2) captures top outlier modes without FP4 loss!
```

![Global Hadamard Smearing Sparse BOS-Sink Spikes Across All NVFP4 Micro-Blocks vs NVFP4 SVDQuant Rank-16 Bypass](/images/hadamard-bos-sink-smear-vs-svdquant-nvfp4.jpg)
_Figure 2: Global FWHT smears a sparse BOS/sink spike (`624–1144`) evenly across every 16-element block (amplifying weight quantization error against all rotated coordinates), whereas `NVFP4`'s 16-element `FP8 E4M3` block scale naturally quarantines sparse spikes—and `SVDQuant-R16` absorbs remaining heavy directions into a low-rank `BF16` bypass._

### Per-Layer `mlp.down_proj` SQNR Results (GH200)

Testing real `X @ W_down.T` error (`dB`, higher = better; single forward capture on prompt/corpus):

| Quantization Format (`W4A4` unless noted) | `Llama-3.2-1B` Layer 1 (`all`) | `Llama-3.2-1B` Layer 1 (`no BOS`) | `Llama-3.2-1B` Layer 7 (`all`) | `Llama-3.2-1B` Layer 15 (`all`) | `Qwen3.5-4B` Layer 6 (`all`)  |
| :---------------------------------------- | :----------------------------: | :-------------------------------: | :----------------------------: | :-----------------------------: | :---------------------------: |
| **`FP8` (`W8A8 E4M3`)**                   |           `34.56 dB`           |                 —                 |               —                |                —                |          `29.73 dB`           |
| **`INT4-g128` (`W4A16` / `W4A4 sym`)**    |      `25.62` / `25.54 dB`      |                 —                 |               —                |                —                |               —               |
| **`OCP MXFP4` (Unrotated)**               |           `17.61 dB`           |            `14.92 dB`             |           `14.70 dB`           |           `18.24 dB`            |          `15.51 dB`           |
| **`OCP MXFP4 + FWHT` (Full or `B=16`)**   |           `15.97 dB`           |   **`15.91 dB`** _(`+1.0 dB`)_    | **`15.94 dB`** _(`+1.24 dB`)_  |  **`20.04 dB`** _(`+1.80 dB`)_  | **`16.61 dB`** _(`+1.10 dB`)_ |
| **`NVIDIA NVFP4` (Unrotated, per-token)** |         **`27.23 dB`**         |          **`18.26 dB`**           |         **`17.82 dB`**         |         **`23.22 dB`**          |        **`18.84 dB`**         |
| **`NVIDIA NVFP4 + FWHT` (per-token)**     | `18.74 dB` _(RHT: `18.60 dB`)_ |            `17.68 dB`             |           `17.64 dB`           |           `21.82 dB`            |      `18.18 dB` (`B=16`)      |

Randomized Hadamard (`D · H_d` with random `±1` diagonal `signs`, RHT) showed the exact same pattern (`18.60 dB` on Layer 1 `NVFP4`, vs **`15.98 dB` on No-BOS `MXFP4`**).

### Full-Model 16-Layer Next-Token Perplexity (`Llama-3.2-1B`, Uncalibrated PTQ)

Quantizing all 16 transformer blocks (`q/k/v/o/gate/up/down`, keeping `embed_tokens` and `lm_head` in `BF16`) confirmed the exact same hierarchy end-to-end across two evaluation runs:

| Configuration (16-Layer `Llama-3.2-1B`, Uncalibrated PTQ)           |  326-Token Split (`PPL` / `avg_nll`)  |   1,387-Token Block-Size Sweep (`PPL`)    |
| :------------------------------------------------------------------ | :-----------------------------------: | :---------------------------------------: |
| **`BF16` Baseline**                                                 |        **`4.7638`** (`1.5611`)        |               **`6.6661`**                |
| **`FP8` (`W8A8 E4M3`)**                                             |        **`4.7779`** (`1.5640`)        |               **`6.7580`**                |
| **`NVIDIA NVFP4 + SVDQuant-R16` (`W4A4`, no FWHT)**                 | **`5.3972`** (`1.6859`) _(Best W4A4)_ |                     —                     |
| **`NVIDIA NVFP4` (`W4A4` unrotated, per-token act)**                |          `5.5512` (`1.7140`)          |    **`8.1197`** (`per-tensor: 8.1346`)    |
| **`NVIDIA NVFP4` (`W4A16` weight-only)**                            |                   —                   |                 `7.6299`                  |
| **`NVIDIA NVFP4 + R4 only` (`down_proj FWHT`)**                     |          `5.7652` (`1.7518`)          |                     —                     |
| **`NVIDIA NVFP4 + Hadamard FWHT + SVDQuant-R16`**                   |          `5.8322` (`1.7634`)          |                     —                     |
| **`INT4-g128` (`W4A16` weight-only)**                               |          `6.0758` (`1.8043`)          |                     —                     |
| **`INT4-g128` (`W4A4` asym / sym unrotated)**                       |          `6.8369` / `9.9446`          |                     —                     |
| **`OCP MXFP4` (`W4A4` unrotated)**                                  |          `6.9554` (`1.9395`)          |                 `10.5436`                 |
| **`OCP MXFP4 + block-FWHT (B=16)`**                                 |                   —                   | **`9.8053`** _(`-0.74 PPL` improvement)_  |
| **`NVIDIA NVFP4 + Hadamard FWHT` (`B=16 / 64 / 256 / 2048 / all`)** |     `6.9770` (`1.9426`, all-lin)      | `8.5385` / `8.7407` / `8.2610` / `8.2638` |

Two crucial engineering conclusions jump out of those tables:

1. **Why uncalibrated 1B PTQ is not `99.6%` lossless:** Unlike 70B models calibrated with `512+` samples (or QAT / SmoothQuant-style per-channel scale migration), a tiny `1B` model quantized naively without calibration loses noticeable capacity under `W4A4` (`BF16 4.76 → NVFP4 5.55`, vs `FP8 4.78`), showing why Section 3's calibration pass matters in production.
2. **`NVFP4` already outperforms `MXFP4` cleanly (`8.12` vs `10.54` PPL), and `SVDQuant` wins `W4A4` (`5.40`):** Global uncalibrated Hadamard helps `MXFP4` (`10.54 → 9.81` at `B=16`), whereas blindly turning on uncalibrated global Hadamard on top of `NVFP4` raises perplexity unless **rank-16 `SVDQuant`** or learned/calibrated per-layer rotation strategies (e.g., selective exclusion of BOS-heavy layers or `SmoothQuant` migration) absorb the sink directions.

---

## 5. Fixing the Section 3 `nvidia-modelopt` & `vllm serve` Recipes

Auditing the bash commands in Section 3 of the original article against `vLLM 0.30.0` and `NVIDIA/Model-Optimizer` uncovered four bugs in the PTQ command and one important subtlety in `vllm serve`:

### Broken vs. Corrected `nvidia-modelopt` PTQ Command

| Original Line in Article                                  | Failure on Real Tooling                                                                                                                      | Corrected Flag / Usage                                                                                    |
| :-------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| `python3 -m modelopt.torch.quantization.examples.llm_ptq` | `examples` is not an importable package module inside installed `modelopt` (`No module named ...`).                                          | Run the cloned script directly: `python3 examples/llm_ptq/hf_ptq.py` (or `examples/hf_ptq/hf_ptq.py`).    |
| `--model "$MODEL_IN"`                                     | Invalid flag in `hf_ptq.py`.                                                                                                                 | Use `--pyt_ckpt_path "$MODEL_IN"`.                                                                        |
| Missing export format                                     | Defaults target TensorRT-LLM builds on some ModelOpt versions rather than HuggingFace/vLLM checkpoints.                                      | Pass `--export_fmt hf`.                                                                                   |
| `--auto_quantize_bits 4.5`                                | Deprecated/removed in ModelOpt `v0.46+` in favor of structured AutoQuantize recipes.                                                         | Omit for pure `nvfp4` PTQ, or use `--recipe general/auto_quantize/<name>` when mixing precisions.         |
| Comment claiming Hadamard rotation                        | `--qformat nvfp4` alone does **not** activate Hadamard/QuaRot transforms (`fast_hadamard_transform` + explicit rotation config is separate). | Install `fast_hadamard_transform` and enable a rotation/QuaRot recipe explicitly if rotating `down_proj`. |

Corrected quantization + serving recipe:

```bash
#!/usr/bin/env bash
set -euo pipefail

MODEL_IN="meta-llama/Llama-3.3-70B-Instruct"
EXPORT_DIR="/models/Llama-3.3-70B-Instruct-NVFP4"

# 1. Run TensorRT ModelOpt PTQ using the upstream hf_ptq.py script
#    (requires cloning NVIDIA/Model-Optimizer; add fast_hadamard_transform + rotation recipe if using QuaRot)
python3 /opt/Model-Optimizer/examples/llm_ptq/hf_ptq.py \
  --pyt_ckpt_path "$MODEL_IN" \
  --qformat nvfp4 \
  --kv_cache_dtype fp8 \
  --calib_size 512 \
  --export_fmt hf \
  --export_path "$EXPORT_DIR" \
  --trust_remote_code

# 2. Serve with vLLM using explicit modelopt_fp4 (or omit --quantization for auto-detect)
#    Note: Native W4A4 executes on Blackwell SM100/SM120; Hopper SM90 falls back to Marlin W4A16.
vllm serve "$EXPORT_DIR" \
  --quantization modelopt_fp4 \
  --kv-cache-dtype fp8_e4m3 \
  --tensor-parallel-size 1 \
  --gpu-memory-utilization 0.92 \
  --port 8000
```

### Live `vLLM` Kernel & Capability Self-Check Script

Before trusting any claimed `W4A4` speedup on a cluster node, run this 10-line read-only check inside your `vLLM` environment:

```python
from vllm._custom_ops import cutlass_scaled_mm_supports_fp4
from vllm.model_executor.kernels.linear import init_nvfp4_linear_kernel
import torch

major, minor = torch.cuda.get_device_capability(0)
cc = major * 10 + minor
print(f"GPU={torch.cuda.get_device_name(0)} (sm_{cc})")
print(f"CUTLASS FP4 W4A4 supported: {cutlass_scaled_mm_supports_fp4(cc)}")
print(f"vLLM W4A4 kernel pick:      {type(init_nvfp4_linear_kernel(use_a16=False)).__name__}")
print(f"vLLM W4A16 kernel pick:     {type(init_nvfp4_linear_kernel(use_a16=True)).__name__}")
```

### Note on Reproducing Section 4's Multi-Format Sweep Over a Gateway

We could not reproduce the original Section 4 `Llama-3.3-70B` `BF16` vs `FP8` vs `INT4-AWQ` vs `NVFP4` table on `athena` because `athena` is a single Hopper `GH200` (`sm_90`) rather than Blackwell `B200` (`sm_100`), and neither the `Llama-3.3-70B` `BF16` weights (`140 GB`) nor an exported `Llama-3.3-70B-Instruct-NVFP4` snapshot were cached locally. Published NVIDIA benchmarks (`nvidia/Llama-3.3-70B-Instruct-NVFP4`) corroborate `>98–99%` `BF16` accuracy retention, while reproducing exact end-to-end throughput speedups (`3.42×`) requires `SM100` hardware and primary workload metadata (concurrency, prompt/decode lengths).

When benchmarking format and quantization headers across a gateway like `Eluvix` (such as passing `X-Eluvix-Quantization`), also isolate semantic caches per request (`X-Eluvix-Cache-Bypass: 1` and `X-Eluvix-Skip-Memory: 1`) so earlier `FP8` completions are never served back verbatim during `NVFP4` accuracy sweeps.

---

## Complete Errata & Production Remediation Matrix

| Item Audited                               | Observed Issue                                                                | Impact if Uncaught                                                  | Verified Fix / Guideline                                                                                                                 |
| :----------------------------------------- | :---------------------------------------------------------------------------- | :------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------- |
| **B200 FP4 Peak**                          | Listed as `20` dense / `40` sparse per B200 GPU                               | Doubles expected roofline ops on 1-GPU B200 planning                | Use **`9–10 PFLOPS` dense / `18–20 PFLOPS` sparse** per B200 GPU (`20/40` = dual-GPU GB200)                                              |
| **GH200 NVFP4 Kernel**                     | Assumes `NVFP4` executes `W4A4` everywhere                                    | Expects `3.42×` compute scaling on `SM90` H200/GH200                | `vLLM 0.30.0` falls back to **`MarlinNvFp4LinearKernel` (`W4A16`)** on `SM90`; native `W4A4` requires `SM100`/`SM120`                    |
| **`fast_hadamard_rotate_block` Docstring** | Claims _"In-place"_, allocates `x.clone()`                                    | Subtle memory surprises inside tight loops                          | Update docstring or implement explicit in-place buffers                                                                                  |
| **Non-Power-of-2 Dimensions**              | `assert (d & (d - 1)) == 0` fails on `28672` & `9216`                         | Crashes immediately on `Llama-3.3-70B` and `Qwen3.5-4B` `down_proj` | Use **`fast_hadamard_blockwise(x, block_size=1024)`** (or `B=16/64`)                                                                     |
| **Python FWHT Speed Claim**                | Article claims `<8 µs`; eager PyTorch hits `695.9 µs` (`93.9 µs` compiled)    | Runtime epilogue becomes latency bottleneck in Python               | Compile fused CUDA C++ warp kernel (`fast_hadamard_transform` / TRT-LLM fused epilogue)                                                  |
| **Uncalibrated FWHT on `NVFP4`**           | Global FWHT smears BOS-sink spikes (`624–1144`) across all `512` micro-blocks | Raises PPL on uncalibrated `Llama-3.2-1B` (`5.55 → 6.98`)           | Pair `NVFP4` with **`SVDQuant-R16`** (`5.40` PPL), calibration (`--calib_size 512`), or restrict global FWHT to `MXFP4` (`10.54 → 9.81`) |
| **`modelopt` PTQ CLI**                     | `-m ...examples.llm_ptq --model ... --auto_quantize_bits 4.5` fails           | Quantization job aborts immediately                                 | Call `hf_ptq.py --pyt_ckpt_path ... --qformat nvfp4 --export_fmt hf` + `--recipe` if mixed-bit                                           |
| **`vllm serve --quantization`**            | Passing `modelopt` relies on silent `override_quantization_method`            | Confusing logs (`modelopt` vs `modelopt_fp4`)                       | Pass explicit **`--quantization modelopt_fp4`** (or omit for auto-detect)                                                                |

---

## Closing Thought

Empirical silicon testing confirmed the core premise of [Sub-4-Bit Frontier](/blog/fp4-mx-microscaling-blackwell-nvfp4-quantization-aware-llm-inference): `NVFP4`'s 16-element `FP8 E4M3` microscaling cleanly defeats `OCP MXFP4`'s power-of-two `E8M0` sawtooth error—delivering `2.0×–2.8×` lower heavy-tailed reconstruction MSE and beating `MXFP4` by over `2.4` perplexity points even uncalibrated on `Llama-3.2-1B`.

At the same time, real hardware and real checkpoints humbled three shortcuts: PyTorch Hadamard loops don't hit `8 µs`, real models don't have power-of-2 MLP widths, and blindly smearing extreme BOS-sink spikes across all `8192` dimensions helps coarse `MXFP4` (`E8M0`) far more than fine-grained `NVFP4` (`E4M3`), where **rank-16 `SVDQuant` bypass absorption** takes home the accuracy crown.

---

### Related Reading

- [Sub-4-Bit Frontier: OCP Microscaling (MXFP4), NVIDIA NVFP4, and Hadamard Outlier Rotation for Lossless LLM Inference](/blog/fp4-mx-microscaling-blackwell-nvfp4-quantization-aware-llm-inference) — Original theoretical breakdown and quantization taxonomy audited in this post.
- [Inside FlashAttention-3 & Warp-Specialized CUDA Kernels](/blog/flashattention-3-warp-specialization-wgmma-tma-hopper-blackwell-cuda) — Asynchronous WGMMA, TMA, and FP8 Ping-Pong scheduling across Hopper `SM90` and Blackwell `SM100`.
- [Disaggregated LLM Serving: Separating Prefill and Decode Across RDMA / RoCEv2 Fabrics](/blog/disaggregated-llm-serving-prefill-decode-rdma-rocev2) — FP8/FP4 KV-cache sizing and compute vs. bandwidth rooflines on `d = 8192` models.
- [vLLM vs SGLang vs TensorRT-LLM: The Definitive 2026 Production Inference Shootout](/blog/vllm-vs-sglang-tensorrt-llm-benchmark) — Production serving engine comparison across quantized weights and KV-cache policies.
- [Speculative Decoding in Production: Accelerating LLM Inference Without Accuracy Loss](/blog/speculative-decoding-production-llm-inference-acceleration) — Orthogonal token-throughput multiplication for memory-bound decode.
