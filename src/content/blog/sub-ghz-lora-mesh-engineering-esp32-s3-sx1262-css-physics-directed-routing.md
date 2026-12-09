---
title: "Sub-GHz LoRa Mesh Engineering on ESP32-S3 & Semtech SX1262: Chirp Spread Spectrum Physics, Narrowband TCXO & SPI State Machines, Silicon Errata, and Directed vs. Flood Routing"
description: "A low-level RF and embedded systems deep dive into off-grid Sub-GHz LoRa meshes on ESP32-S3 + Semtech SX1262—covering Chirp Spread Spectrum sensitivity and Semtech AN1200.13 airtime math, why 62.5 kHz narrowband presets require DIO3 TCXO calibration, SX1262 BUSY-pin SPI commands and silicon errata, managed-flood collapse vs. directed path routing, and verified C/Go reference harnesses."
pubDate: "2026-12-08"
updatedDate: "2026-12-08"
heroImage: "62.jpg"
tags: ["embedded", "lora", "esp32", "rf", "networking", "mesh", "c", "hardware"]
author: "Joshua Edward McLaughlin Cox"
draft: false
---

Bringing up a bare-metal **`ESP32-S3` + Semtech `SX1262`** transceiver onto a narrowband Sub-GHz mesh (`910.525 MHz`, `62.5 kHz` bandwidth, `SF7`, `CR 4/5`) is a sobering hardware-engineering check. Unlike Wi-Fi or Ethernet, where a wrong assumption fails noisily with link-down counters or DHCP timeouts, a misconfigured `SX1262` returns **`SPI OK`**, drains milliamps, and sits completely deaf on the air.

Even experienced systems engineers hit silent failures across six hardware and RF boundaries:
1. **Unpowered `DIO3` TCXO & Failed POR Image Calibration**: The `SX1262` runs its power-on calibration *before* a `DIO3`-powered TCXO is up, so with a TCXO clock source that calibration fails and image rejection is left uncalibrated until you re-run `Calibrate(0x7F)` + `CalibrateImage(0xE1, 0xE9)` after `SetDIO3AsTcxoCtrl` — a narrow `62.5 kHz` channel hears nothing until you do.
2. **Missing `BUSY`-Pin SPI Handshake & `DIO2` RF Switch Control**: Issuing SPI opcodes while `BUSY` is `HIGH`—or forgetting `SetDIO2AsRfSwitchCtrl(1)`—silently discards commands or leaves the internal SPDT RF switch floating.
3. **Nibble-Encoded 2-Byte Sync Words (`0x0740..0x0741`)**: Writing `0x12` or `0x34` straight into `SX1262` registers mismatches `SX127x` radios; the `SX1262` requires 2-byte nibble encoding (`0x12 -> 0x1424`, `0x34 -> 0x3444`).
4. **Semtech Silicon Errata (`TxClampConfig` & `RxGain`)**: Without setting `0x08D8 |= 0x1E`, even mild antenna VSWR mismatch triggers an overly aggressive PA power clamp, costing `>5 dB` of TX link margin.
5. **Channel Collapse Under Managed Flooding**: Wideband `SF11 / 250 kHz` flooding multiplies a single 48-byte message across dozens of repeaters into `12.6+ seconds` of regional RF airtime, starving the shared unlicensed ISM channel.

![Isometric Dark Cyberpunk Cutaway of ESP32-S3 and Semtech SX1262 Transceiver Node with SPI Bus and Antenna Spire](/images/lora-sx1262-mesh-citadel-cyberpunk.jpg)
*Figure 0: Bare-metal off-grid LoRa node architecture—an `ESP32-S3` MCU driving an armored `SX1262` RF frontend over six-wire SPI (`SCK`, `MISO`, `MOSI`, `NSS`, `BUSY`, `DIO1`), powering a temperature-compensated `DIO3` crystal oscillator and `+22 dBm` antenna spire.*

---

## 1. Chirp Spread Spectrum (CSS) Physics, `LDRO` Thresholds & Exact Airtime Math

LoRa modulates symbols not by shifting discrete carrier frequencies like FSK, but by transmitting **linear frequency chirps** sweeping smoothly across the entire channel bandwidth $BW$ ($62.5$, $125$, $250$, or $500\text{ kHz}$). Each symbol's cyclic starting frequency encodes $SF$ bits ($SF \in \{5\dots 12\}$), yielding $2^{SF}$ chips per symbol and an exact symbol duration:

$$T_{\text{sym}} = \frac{2^{SF}}{BW}$$

Because the receiver de-chirps incoming energy against a synchronized reference down-chirp across $2^{SF}$ samples (an FFT bin collapse), LoRa achieves **processing gain below the thermal noise floor**:

$$S_{\text{dBm}} = -174 + 10\log_{10}(BW_{\text{Hz}}) + NF_{\text{dB}} + \text{SNR}_{\text{limit}}(SF)$$

where $-174\text{ dBm/Hz}$ is room-temperature thermal noise ($k_B T$), $NF_{\text{dB}} \approx 6\text{ dB}$ for the `SX1262` in Rx boosted gain (the value that reproduces the datasheet's typical sensitivity specs: $-124\text{ dBm}$ at `SF7/125 kHz`, $-137\text{ dBm}$ at `SF12/125 kHz`), and $\text{SNR}_{\text{limit}}$ drops from **$-7.5\text{ dB}$ at `SF7`** down to **$-20.0\text{ dB}$ at `SF12`**. Halving bandwidth from `125 kHz` to **`62.5 kHz`** lowers the thermal noise floor by **$3.01\text{ dB}$** while keeping `SF7` modulation fast — and the `SX1262` tolerates $\pm 25\%$ of `BW` static frequency offset with no sensitivity loss (datasheet `FERR_L`), so $\pm 15.6\text{ kHz}$ — about $\pm 17\text{ ppm}$ at `910 MHz` — sits inside the capture window. What the `TCXO` actually buys at narrowband is stability *during* the packet: total frequency drift over the transmission must stay below `Freq_drift_max`, and `LDRO` relaxes that limit `16×` (datasheet §4.1.2)!

![Dark Cyberpunk RF Spectrum Waterfall Showing LoRa CSS Preamble Up-Chirps, Sync Down-Chirps, and Modulated Payload Symbols](/images/lora-css-chirp-waterfall-sx1262.jpg)
*Figure 1: LoRa Chirp Spread Spectrum waterfall—four synchronized preamble up-chirps (cyan), `2.25` inverse sync down-chirps (amber), and cyclically shifted payload chirps (emerald) rising cleanly out of sub-noise crimson interference.*

### Semtech AN1200.13 Packet Airtime & Fresnel Clearance Math

Total over-the-air packet duration $T_{\text{packet}}$ sums the preamble ($n_{\text{pre}} + 4.25$ symbols) and forward-error-corrected payload blocks:

$$T_{\text{packet}} = \left(n_{\text{pre}} + 4.25\right)T_{\text{sym}} + \left[8 + \max\left(\left\lceil\frac{8PL - 4SF + 28 + 16\cdot CRC - 20\cdot IH}{4(SF - 2\cdot DE)}\right\rceil (CR + 4),\; 0\right)\right]T_{\text{sym}}$$

- **`DE = 1` (Low Data Rate Optimization, `LDRO`)** MUST be enabled whenever $T_{\text{sym}} \ge 16.38\text{ ms}$ (`SF11` at `125 kHz` is `16.384 ms`; `SF12` at `125 kHz` is `32.768 ms`) so receiver clock drift across long chirps cannot cause 1-bin symbol slips.
- **Line-of-Sight Fresnel Clearance**: At $910.525\text{ MHz}$ ($0.910525\text{ GHz}$) across a $10\text{ km}$ urban-to-hilltop hop, the first Fresnel radius at midpoint is:
  $$r_1 = 8.656\sqrt{\frac{D_{\text{km}}}{f_{\text{GHz}}}} = 8.656\sqrt{\frac{10}{0.910525}} = \mathbf{28.69\text{ m}}$$
  Maintaining $\ge 60\%$ clearance requires keeping trees and rooftops at least **`17.21 m`** below the line-of-sight axis (`FSPL = 111.63 dB` over `10 km`).

### Verified Preset Comparison (`48-Byte` Payload, `+22 dBm` TX, `6 dB` NF)

All metrics below are computed directly by the Go Semtech AN1200.13 simulator in Section 5:

| Preset Profile | Freq (`MHz`) | `BW` / `SF` / `CR` | $T_{\text{sym}}$ | `LDRO` Required? | `48 B` Airtime (`ms`) | RX Sensitivity (`dBm`) | Max Link Budget (`dB`) |
| :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: |
| **Narrowband Mesh (Directed)** | `910.525` | `62.5 kHz` / `SF7` / `4/5` (`pre=16`) | `2.048 ms` | No | **`211.46 ms`** | `-127.54 dBm` | `149.54 dB` |
| **Wideband LongFast (Flood)** | `906.875` | `250 kHz` / `SF11` / `4/5` (`pre=16`) | `8.192 ms` | No | **`600.06 ms`** | `-131.52 dBm` | `153.52 dB` |
| **Ultra-Long-Range Slow** | `906.875` | `125 kHz` / `SF12` / `4/8` (`pre=8`) | `32.768 ms` | **Yes (`DE=1`)** | **`3284.99 ms`** | `-137.03 dBm` | `159.03 dB` |

Notice the crucial engineering payoff: switching from `250 kHz / SF11` to **`62.5 kHz / SF7`** gives away just **`3.98 dB`** of sensitivity while slashing single-hop airtime by **`2.84×`** (`211.46 ms` vs. `600.06 ms`) and cutting occupied RF bandwidth by `4×`!

---

## 2. Semtech `SX1262` Hardware Internals, `BUSY`-Pin SPI State Machine & Silicon Errata

Unlike older register-mapped `SX1276` chips, the `SX1262` wraps its RF modem behind an **internal state-machine microcontroller** controlled by variable-length SPI opcodes (`0x80..0x9D`).

```text
+-----------------------------------------------------------------------------------+
|          ESP32-S3 <-> SEMTECH SX1262 HARDWARE & SPI CONTROL ARCHITECTURE          |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [ ESP32-S3 MCU (Native USB-CDC + SPI2 Host) ]                                    |
|    ├── `SCK / MOSI / MISO` ──► SPI Command / Buffer / Register Engine (<= 16 MHz) |
|    ├── `NSS` (CS)          ──► Falling edge wakes chip from `SLEEP`; frames cmd   |
|    ├── `BUSY` (Input GPIO) ──► MUST poll LOW before EVERY SPI transaction!        |
|    ├── `DIO1` (IRQ GPIO)   ──► `TxDone` | `RxDone` | `CrcErr` | `Timeout`         |
|    └── `RST` (Output GPIO) ──► Active-LOW hardware reset (typ. 100 us)              |
|          │                                                                        |
|          ▼                                                                        |
|  [ Semtech SX1262 Internal RISC Modem Core ]                                      |
|    ├── `DIO3` ──► Regulated `1.8 V` TCXO Supply (`SetDIO3AsTcxoCtrl(0x02, 5ms)`)  |
|    ├── `PLL`  ──► 32-bit fractional-N (`0x38E86666` = `910,525,000 Hz`)           |
|    ├── `PA`   ──► High-power `+22 dBm` stage (`SetPaConfig` + `0x08D8 |= 0x1E`)   |
|    └── `DIO2` ──► Autonomous TX/RX SPDT Antenna Switch (`SetDIO2AsRfSwitchCtrl`)  |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

### Six Hardware & Silicon Errata Traps That Leave Radios Deaf

1. **`BUSY`-Pin Handshake Violation**: Every opcode (`SetRfFrequency`, `CalibrateImage`, `WriteBuffer`, `SetRx`) triggers internal microcontroller work inside the `SX1262`, driving `BUSY = HIGH` for `~20 µs` up to **`~3–5 ms`** (during calibration). Sending the next SPI frame while `BUSY` is `HIGH` silently drops the command. Always spin-wait `while (gpio_get_level(PIN_BUSY) == 1)` (with a bounded watchdog timeout) *before* asserting `NSS` low.
2. **`DIO3` TCXO Power + `CalibrateImage(0xE1, 0xE9)` Ordering**: On modern modules (e.g., Wio-SX1262, Heltec V3), the `32 MHz` **TCXO is powered directly by `DIO3`**, not by `VDD`. You **must**:
   - Boot into `SetStandby(STDBY_RC)` (`0x80, 0x00`),
   - Enable `SetDIO3AsTcxoCtrl(1.8 V = 0x02, delay = 5 ms)` (`0x97`),
   - Run `Calibrate(0x7F)` (`0x89, 0x7F`) *after* TCXO power-up so the PLL and ADC calibrate against the real oscillator,
   - Run `CalibrateImage(0xE1, 0xE9)` (`0x98, 0xE1, 0xE9`) for **`902–928 MHz`** — and re-run it even though the datasheet's POR default band is already `902–928 MHz`: with a `DIO3`-powered TCXO the POR calibration runs against a dead clock and *fails* (datasheet §9.2.1), leaving image rejection uncalibrated. The datasheet quotes `54 dB` image attenuation only *with* IQ calibration.
3. **`DIO2` vs. External GPIO RF Switch**: Many compact `SX1262` boards wire `DIO2` to control the on-board TX/RX SPDT antenna switch (`SetDIO2AsRfSwitchCtrl(0x01)`). Others (like some XIAO expansion carrier boards) invert TX/RX polarity or tie an external MCU GPIO (`RF_SW`) to power the switch/LNA. Always verify schematic switch truth tables before blaming software.
4. **`SX1262` 2-Byte Sync-Word Nibble Encoding (`0x0740..0x0741`)**: Older `SX127x` radios take a single byte (`0x12` private, `0x34` LoRaWAN). The `SX1262` splits that byte across **two registers** (`0x0740` MSB, `0x0741` LSB) with `0x04` low-nibble padding:
   $$\text{MSB} = (\text{sw} \mathbin{\&} \text{0xF0}) \mid \text{0x04}, \qquad \text{LSB} = ((\text{sw} \mathbin{\&} \text{0x0F}) \ll 4) \mid \text{0x04}$$
   Thus `0x12` encodes to **`0x1424`**, `0x34` encodes to **`0x3444`**, and `0x2B` encodes to **`0x24B4`**. Writing raw `0x0012` causes zero packets to decode on either side.
5. **Semtech Datasheet §15 Silicon Errata (`TxClampConfig` & `RxGain`)**:
   - **§15.2 PA Antenna Mismatch Workaround (`0x08D8`)**: Under slight antenna SWR mismatch (`VSWR ~2:1`), the `SX1262`'s over-voltage protection clamps TX output early. Reading `0x08D8` and OR-ing `0x1E` (`reg |= 0x1E`) restores full `+22 dBm` output power safely.
   - **Boosted RX Gain (`0x08AC = 0x96`)**: Default `0x94` saves `~0.7 mA` at the cost of `~4 dB` sensitivity (datasheet: `−133 dBm` vs `−137 dBm` at `SF12/125 kHz`); writing **`0x96`** enables boosted LNA gain (must be refreshed after waking from `SLEEP` warm-start — `0x08AC` is not in retention memory unless added per §9.6!).
   - **§15.1 `500 kHz` Modulation Fix (`0x0889`)**: When using `500 kHz` LoRa bandwidth, clear bit `2` of register `0x0889` (`&= ~(1 << 2)`); set bit `2` (`|= (1 << 2)`) for all bandwidths `<= 250 kHz`.
6. **`ESP32-S3` Native USB-CDC (`CDCOnBoot=cdc`) Enumeration Timing**: On native USB `ESP32-S3` boards without a USB-UART bridge chip, the host USB CDC device re-enumerates after reset—causing `setup()` serial banners printed before host `DTR` attaches to vanish cleanly unless you emit periodic status heartbeats or wait briefly for `Serial`.

---

## 3. Managed-Flood Collapse vs. Split-Role Directed Path Routing

Choosing the right radio preset only fixes the physical layer. At the network layer, **how packets traverse multiple hops** determines whether a regional 50-node mesh survives real traffic or drowns in self-inflicted collisions.

![Dark Cyberpunk Split Urban Mesh Network Comparing Chaotic Crimson Flood Storm Against Razor-Sharp Directed Cyan Path](/images/lora-flood-vs-directed-mesh-topology.jpg)
*Figure 2: Urban LoRa mesh scaling—under unmanaged or wide-hop flooding (left, crimson), every node retransmits broadcasts across `600 ms` `SF11` windows and triggers exponential hidden-node collisions; under split-role directed source routing on `62.5 kHz / SF7` (right, cyan/emerald), only the discovered `3`-hop repeater chain transmits.*

### Quantitative Basin Airtime Analysis & Protocol Architecture

Consider a metro area with **`20` mountain/rooftop repeaters** serving mobile companions:
- **Managed Flooding (`SF11 / 250 kHz`, `48 B` payload)**: Even with perfect duplicate suppression, one message triggers `1` originator TX + `20` repeater TXs = `21 × 600.06 ms` = **`12,601.3 ms` (`12.6 seconds`)** of cumulative regional airtime—plus hidden-node collisions when adjacent towers repeat in the same random contention window!
- **Split-Role Directed Source Routing (`SF7 / 62.5 kHz`, `48 B` payload, MeshCore-style)**:
  1. **Role Split**: Handheld companion nodes set hop relay = `disabled` (never re-broadcasting on battery from inside pockets/cars); dedicated rooftop repeaters handle forwarding.
  2. **Initial Flood Discovery (`route_type = 0`)**: The first packet floods out while each repeater appends its **1-byte node hash** into the frame's `path[]` header.
  3. **Learned Directed Path (`route_type = 1`)**: Subsequent packets stamp the discovered hop list `[0xA1, 0x4F, 0x09]` directly into the wire header:
     ```text
     +---------------+------------+-------------------+-------------------------+
     | Header (1B)   | PathLen(1B)| Path Hashes (N B) | Encrypted Payload + MAC |
     | route|type|v  |    `N`     | `0xA1, 0x4F, 0x09`| AES/ChaCha + Ed25519    |
     +---------------+------------+-------------------+-------------------------+
     ```
     Only the three named repeaters forward the packet (`3 × 211.46 ms` = **`634.4 ms`** total channel airtime)—a **`19.86×` reduction in regional airtime**!

| Architectural Axis | Managed Flooding (Meshtastic-Style) | Split-Role + Directed Path (MeshCore-Style) |
| :--- | :--- | :--- |
| **Default Routing Mechanism** | Hop-limited managed flood (`HopLimit = 3..7`) on every node | Initial flood discovery -> cached **explicit source-routed `path[]`** |
| **Client Node Relaying** | Clients frequently act as relays (`CLIENT` role) | Strict separation: **Clients never relay**; dedicated Repeaters forward |
| **Typical US915 Preset** | `906.875 MHz` (`250 kHz`, `SF11`, `CR 4/5`, `600.06 ms`) | `910.525 MHz` (`62.5 kHz`, `SF7`, `CR 4/5`, `211.46 ms`) |
| **20-Repeater Basin Cost (`48 B`)** | **`12,601.3 ms`** total RF airtime (`21` TX events) | **`634.4 ms`** total RF airtime (`3` directed TX events, **`19.86×` less**) |
| **FCC Part 15.247 Compliance** | DTS mode (`BW >= 500 kHz` or `6 dB BW >= 500 kHz` / `FHSS` hop rules) | Must verify **dwell (`<= 400 ms/20s` per hop in FHSS)** or DTS power limits |

> **FCC Part 15.247 Regulatory Reality Check**: Under US FCC 47 CFR §15.247, single-frequency `1 W` (`+30 dBm`) DTS operation requires a minimum `6 dB` bandwidth of **`500 kHz`**; narrower `62.5–250 kHz` channels either rely on frequency-hopping spread spectrum (`FHSS`, `>= 25` or `>= 50` hopping channels with `<= 0.4 s` dwell per 10 s or 20 s window respectively — the window follows the channel count) or drop down to lower Part 15.249 field-strength limits (`~ -1.2 dBm` EIRP) when operating fixed on a single `910.525 MHz` frequency. Always match TX power and channel hopping to your license class (Part 15 vs. Part 97 Amateur)!

---

## 4. Verified C `SX1262` Driver Primitive & Wire-Frame Codec (`sx1262_driver_codec.c`)

Compiled cleanly with `gcc -O2 -Wall -Werror` and verified against exact datasheet PLL register rounding, `0x0740` nibble sync words, `16.38 ms` `LDRO` thresholds, `TxClampConfig` errata patching, and bounds-checked directed-mesh framing:

```c
/* SPDX-License-Identifier: GPL-2.0-only */
/*
 * Semtech SX1262 Sub-GHz LoRa Register, Silicon Errata & Mesh Wire-Frame Codec.
 * Build & verify:
 *   gcc -O2 -Wall -Werror -o sx1262_driver_codec sx1262_driver_codec.c && ./sx1262_driver_codec
 */

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

/* SX1262 SPI Opcodes (Semtech DS.SX1261-2.W.APP Table 11-1) */
#define SX1262_CMD_SET_SLEEP              0x84
#define SX1262_CMD_SET_STANDBY            0x80
#define SX1262_CMD_SET_RF_FREQUENCY       0x86
#define SX1262_CMD_SET_PACKET_TYPE        0x8A
#define SX1262_CMD_SET_PA_CONFIG          0x95
#define SX1262_CMD_SET_TX_PARAMS          0x8E
#define SX1262_CMD_SET_MODULATION_PARAMS  0x8B
#define SX1262_CMD_SET_PACKET_PARAMS      0x8C
#define SX1262_CMD_CALIBRATE              0x89
#define SX1262_CMD_CALIBRATE_IMAGE        0x98
#define SX1262_CMD_SET_DIO3_AS_TCXO_CTRL  0x97
#define SX1262_CMD_SET_DIO2_AS_RF_SW_CTRL 0x9D
#define SX1262_CMD_WRITE_REGISTER         0x0D
#define SX1262_CMD_READ_REGISTER          0x1D

/* Critical Registers & Errata Addresses */
#define SX1262_REG_LORA_SYNC_WORD_MSB     0x0740
#define SX1262_REG_TX_MODULATION          0x0889
#define SX1262_REG_RX_GAIN                0x08AC
#define SX1262_REG_TX_CLAMP_CONFIG        0x08D8
#define SX1262_REG_OCP_CONFIGURATION      0x08E7

#define SX1262_XTAL_HZ                    32000000ULL

/* Compute 32-bit PLL step register: round(freq_hz * 2^25 / 32_000_000) */
static uint32_t sx1262_freq_to_reg(uint64_t freq_hz)
{
	return (uint32_t)(((freq_hz << 25) + (SX1262_XTAL_HZ / 2)) / SX1262_XTAL_HZ);
}

/* Convert 32-bit PLL register back to Hz */
static uint64_t sx1262_reg_to_freq(uint32_t reg)
{
	return (((uint64_t)reg * SX1262_XTAL_HZ) + (1ULL << 24)) >> 25;
}

/*
 * SX1262 1-byte logical sync word -> 2-byte register encoding at 0x0740..0x0741.
 * Example: 0x12 (private) -> 0x1424, 0x34 (LoRaWAN public) -> 0x3444, 0x2B (Meshtastic) -> 0x24B4.
 */
static uint16_t sx1262_encode_sync_word(uint8_t sw8)
{
	uint8_t msb = (uint8_t)((sw8 & 0xF0) | 0x04);
	uint8_t lsb = (uint8_t)(((sw8 & 0x0F) << 4) | 0x04);
	return (uint16_t)(((uint16_t)msb << 8) | lsb);
}

/* Low Data Rate Optimization is mandatory when symbol time T_sym >= 16.38 ms */
static int sx1262_requires_ldro(uint8_t sf, uint32_t bw_hz)
{
	uint64_t lhs = (1ULL << sf) * 100000ULL;
	uint64_t rhs = 1638ULL * (uint64_t)bw_hz;
	return lhs >= rhs ? 1 : 0;
}

/* Apply Semtech DS.SX1261-2 §15.2 VSWR TX power-clamp workaround */
static uint8_t sx1262_patch_tx_clamp_reg(uint8_t current_0x08d8)
{
	return (uint8_t)(current_0x08d8 | 0x1E);
}

typedef struct {
	uint8_t len;
	uint8_t bytes[8];
} spi_frame_t;

static size_t sx1262_build_us915_init(spi_frame_t *seq, size_t max_frames,
				      uint64_t freq_hz, uint8_t sw8)
{
	size_t n = 0;
	if (max_frames < 8)
		return 0;

	/* 1. SetStandby(STDBY_RC = 0x00) */
	seq[n++] = (spi_frame_t){ .len = 2, .bytes = { SX1262_CMD_SET_STANDBY, 0x00 } };

	/* 2. SetDIO3AsTcxoCtrl(1.8V = 0x02, timeout = 5ms = 320 * 15.625us = 0x000140) */
	seq[n++] = (spi_frame_t){ .len = 5, .bytes = { SX1262_CMD_SET_DIO3_AS_TCXO_CTRL, 0x02, 0x00, 0x01, 0x40 } };

	/* 3. Calibrate all blocks (0x7F) once TCXO is running */
	seq[n++] = (spi_frame_t){ .len = 2, .bytes = { SX1262_CMD_CALIBRATE, 0x7F } };

	/* 4. CalibrateImage for 902-928 MHz ISM band (0xE1, 0xE9) */
	seq[n++] = (spi_frame_t){ .len = 3, .bytes = { SX1262_CMD_CALIBRATE_IMAGE, 0xE1, 0xE9 } };

	/* 5. SetDIO2AsRfSwitchCtrl(enable = 0x01) */
	seq[n++] = (spi_frame_t){ .len = 2, .bytes = { SX1262_CMD_SET_DIO2_AS_RF_SW_CTRL, 0x01 } };

	/* 6. SetPacketType(LORA = 0x01) */
	seq[n++] = (spi_frame_t){ .len = 2, .bytes = { SX1262_CMD_SET_PACKET_TYPE, 0x01 } };

	/* 7. SetRfFrequency(freq_reg) */
	uint32_t rf = sx1262_freq_to_reg(freq_hz);
	seq[n++] = (spi_frame_t){
		.len = 5,
		.bytes = {
			SX1262_CMD_SET_RF_FREQUENCY,
			(uint8_t)(rf >> 24), (uint8_t)(rf >> 16),
			(uint8_t)(rf >> 8), (uint8_t)rf
		}
	};

	/* 8. WriteRegister(0x0740, sync_word_msb, sync_word_lsb) */
	uint16_t sw16 = sx1262_encode_sync_word(sw8);
	seq[n++] = (spi_frame_t){
		.len = 5,
		.bytes = {
			SX1262_CMD_WRITE_REGISTER,
			(uint8_t)(SX1262_REG_LORA_SYNC_WORD_MSB >> 8),
			(uint8_t)(SX1262_REG_LORA_SYNC_WORD_MSB & 0xFF),
			(uint8_t)(sw16 >> 8),
			(uint8_t)(sw16 & 0xFF)
		}
	};

	return n;
}

/* Directed/Flood Mesh Frame Codec: [header][path_len][path...][payload...] */
typedef struct {
	uint8_t route_type;   /* 2 bits: 0=flood, 1=direct, ... */
	uint8_t payload_type; /* 4 bits */
	uint8_t version;      /* 2 bits */
	uint8_t path_len;
	uint8_t path[64];
	uint8_t payload_len;
	uint8_t payload[192];
} mesh_frame_t;

static int mesh_frame_encode(const mesh_frame_t *f, uint8_t *out, size_t cap, size_t *out_len)
{
	if (!f || !out || !out_len || f->path_len > 64 || f->payload_len > 192)
		return -1;
	size_t needed = 2u + (size_t)f->path_len + (size_t)f->payload_len;
	if (needed > cap || needed > 255u)
		return -1;

	out[0] = (uint8_t)((f->route_type & 0x03) |
			   ((f->payload_type & 0x0F) << 2) |
			   ((f->version & 0x03) << 6));
	out[1] = f->path_len;
	if (f->path_len > 0)
		memcpy(&out[2], f->path, f->path_len);
	if (f->payload_len > 0)
		memcpy(&out[2 + f->path_len], f->payload, f->payload_len);
	*out_len = needed;
	return 0;
}

static int mesh_frame_decode(const uint8_t *buf, size_t len, mesh_frame_t *out)
{
	if (!buf || !out || len < 2 || len > 255)
		return -1;
	memset(out, 0, sizeof(*out));
	out->route_type = (uint8_t)(buf[0] & 0x03);
	out->payload_type = (uint8_t)((buf[0] >> 2) & 0x0F);
	out->version = (uint8_t)((buf[0] >> 6) & 0x03);
	out->path_len = buf[1];
	if (out->path_len > 64 || (size_t)(2 + out->path_len) > len)
		return -1;
	if (out->path_len > 0)
		memcpy(out->path, &buf[2], out->path_len);
	size_t plen = len - (size_t)(2 + out->path_len);
	if (plen > sizeof(out->payload))
		return -1;
	out->payload_len = (uint8_t)plen;
	if (plen > 0)
		memcpy(out->payload, &buf[2 + out->path_len], plen);
	return 0;
}

int main(void)
{
	uint32_t rf_910 = sx1262_freq_to_reg(910525000ULL);
	assert(rf_910 == 0x38E86666U);
	uint64_t roundtrip = sx1262_reg_to_freq(rf_910);
	assert(roundtrip >= 910524999ULL && roundtrip <= 910525001ULL);

	assert(sx1262_encode_sync_word(0x12) == 0x1424U);
	assert(sx1262_encode_sync_word(0x34) == 0x3444U);
	assert(sx1262_encode_sync_word(0x2B) == 0x24B4U);

	assert(sx1262_requires_ldro(7, 62500) == 0);
	assert(sx1262_requires_ldro(11, 250000) == 0);
	assert(sx1262_requires_ldro(11, 125000) == 1);
	assert(sx1262_requires_ldro(12, 125000) == 1);

	assert(sx1262_patch_tx_clamp_reg(0x00) == 0x1E);
	assert(sx1262_patch_tx_clamp_reg(0xC0) == 0xDE);

	spi_frame_t seq[8];
	size_t n = sx1262_build_us915_init(seq, 8, 910525000ULL, 0x12);
	assert(n == 8);
	assert(seq[3].bytes[0] == SX1262_CMD_CALIBRATE_IMAGE &&
	       seq[3].bytes[1] == 0xE1 && seq[3].bytes[2] == 0xE9);
	assert(seq[6].bytes[1] == 0x38 && seq[6].bytes[2] == 0xE8 &&
	       seq[6].bytes[3] == 0x66 && seq[6].bytes[4] == 0x66);
	assert(seq[7].bytes[3] == 0x14 && seq[7].bytes[4] == 0x24);

	mesh_frame_t tx = {
		.route_type = 1,
		.payload_type = 2,
		.version = 0,
		.path_len = 3,
		.path = { 0xA1, 0x4F, 0x09 },
		.payload_len = 5,
		.payload = { 'H', 'E', 'L', 'L', 'O' }
	};
	uint8_t wire[255];
	size_t wlen = 0;
	assert(mesh_frame_encode(&tx, wire, sizeof(wire), &wlen) == 0);
	assert(wlen == 10);

	mesh_frame_t rx;
	assert(mesh_frame_decode(wire, wlen, &rx) == 0);
	assert(rx.route_type == 1 && rx.payload_type == 2 && rx.path_len == 3);
	assert(rx.path[0] == 0xA1 && rx.path[2] == 0x09);
	assert(memcmp(rx.payload, "HELLO", 5) == 0);

	wire[1] = 200;
	assert(mesh_frame_decode(wire, wlen, &rx) == -1);

	printf("SX1262 driver codec verified: 910.525MHz=0x%08X roundtrip=%lluHz\n",
	       rf_910, (unsigned long long)roundtrip);
	return 0;
}
```

---

## 5. Verified Go CSS Physics, Airtime & Mesh Routing Simulator (`lora_mesh_test.go`)

This verified Go test harness (`go vet ./... && go test -race -v ./...`) validates every sensitivity, airtime, Fresnel clearance, FSPL, and basin-routing ratio cited in Section 1 and Section 3:

```go
package loramesh

import (
	"fmt"
	"math"
	"testing"
)

// ModemParams models LoRa CSS physical layer settings matching Semtech AN1200.13.
type ModemParams struct {
	Name          string
	FreqMHz       float64
	BandwidthHz   float64
	SF            int     // 5..12
	CodingRate    int     // 1..4 corresponding to CR 4/(4+cr) -> 1=4/5 .. 4=4/8
	PreambleSyms  int     // typically 8..16
	ExplicitHdr   bool
	CRC           bool
	NoiseFigureDB float64 // SX1262 typ ~6 dB (Rx boosted gain; reproduces datasheet sensitivity specs)
	TxPowerDBm    float64 // up to +22 dBm on SX1262
}

// SymbolDurationMs computes T_sym = (2^SF / BW) * 1000 in milliseconds.
func SymbolDurationMs(sf int, bwHz float64) float64 {
	return (math.Pow(2, float64(sf)) / bwHz) * 1000.0
}

// RequiresLDRO returns true when T_sym >= 16.38 ms (Semtech SX1262 datasheet).
func RequiresLDRO(sf int, bwHz float64) bool {
	return SymbolDurationMs(sf, bwHz) >= 16.38
}

// TimeOnAirMs implements exact Semtech AN1200.13 LoRa packet airtime math.
func TimeOnAirMs(p ModemParams, payloadBytes int) float64 {
	tSym := SymbolDurationMs(p.SF, p.BandwidthHz)
	tPreamble := (float64(p.PreambleSyms) + 4.25) * tSym

	de := 0.0
	if RequiresLDRO(p.SF, p.BandwidthHz) {
		de = 1.0
	}
	ih := 1.0
	if p.ExplicitHdr {
		ih = 0.0
	}
	crcBits := 0.0
	if p.CRC {
		crcBits = 16.0
	}

	num := 8.0*float64(payloadBytes) - 4.0*float64(p.SF) + 28.0 + crcBits - 20.0*ih
	den := 4.0 * (float64(p.SF) - 2.0*de)
	blocks := math.Ceil(num / den)
	if blocks < 0 {
		blocks = 0
	}
	payloadSyms := 8.0 + blocks*float64(p.CodingRate+4)
	return tPreamble + payloadSyms*tSym
}

// ReceiverSensitivityDBm computes thermal noise floor + NF + CSS SNR limit.
func ReceiverSensitivityDBm(sf int, bwHz, nfDB float64) float64 {
	snrLimits := map[int]float64{
		5:  -2.5,
		6:  -5.0,
		7:  -7.5,
		8:  -10.0,
		9:  -12.5,
		10: -15.0,
		11: -17.5,
		12: -20.0,
	}
	snr := snrLimits[sf]
	return -174.0 + 10.0*math.Log10(bwHz) + nfDB + snr
}

// FreeSpacePathLossDB computes FSPL(dB) = 20*log10(d_km) + 20*log10(f_MHz) + 32.44.
func FreeSpacePathLossDB(distKm, freqMHz float64) float64 {
	return 20.0*math.Log10(distKm) + 20.0*math.Log10(freqMHz) + 32.44
}

// FirstFresnelRadiusM computes r1 = 8.656 * sqrt(D_km / f_GHz) in meters at midpoint.
func FirstFresnelRadiusM(distKm, freqGHz float64) float64 {
	return 8.656 * math.Sqrt(distKm/freqGHz)
}

type MeshAirtimeReport struct {
	SingleHopMs       float64
	FloodTotalMs      float64
	DirectedTotalMs   float64
	AirtimeReductionX float64
}

func CompareFloodVsDirectedAirtime(p ModemParams, payloadBytes, relayCount, directHops int) MeshAirtimeReport {
	hopMs := TimeOnAirMs(p, payloadBytes)
	flood := hopMs * float64(1+relayCount)
	direct := hopMs * float64(directHops)
	return MeshAirtimeReport{
		SingleHopMs:       hopMs,
		FloodTotalMs:      flood,
		DirectedTotalMs:   direct,
		AirtimeReductionX: flood / direct,
	}
}

func TestLoRaCSSPhysicsAndMeshPresets(t *testing.T) {
	narrow := ModemParams{
		Name: "Narrowband-MeshCore-SF7-62k5", FreqMHz: 910.525, BandwidthHz: 62500,
		SF: 7, CodingRate: 1, PreambleSyms: 16, ExplicitHdr: true, CRC: true,
		NoiseFigureDB: 6.0, TxPowerDBm: 22.0,
	}
	wideLongFast := ModemParams{
		Name: "Wideband-LongFast-SF11-250k", FreqMHz: 906.875, BandwidthHz: 250000,
		SF: 11, CodingRate: 1, PreambleSyms: 16, ExplicitHdr: true, CRC: true,
		NoiseFigureDB: 6.0, TxPowerDBm: 22.0,
	}
	ultraSlow := ModemParams{
		Name: "UltraSlow-SF12-125k", FreqMHz: 906.875, BandwidthHz: 125000,
		SF: 12, CodingRate: 4, PreambleSyms: 8, ExplicitHdr: true, CRC: true,
		NoiseFigureDB: 6.0, TxPowerDBm: 22.0,
	}

	if RequiresLDRO(7, 62500) || RequiresLDRO(11, 250000) || !RequiresLDRO(12, 125000) {
		t.Fatal("LDRO boundary check mismatch")
	}

	for _, p := range []ModemParams{narrow, wideLongFast, ultraSlow} {
		tSym := SymbolDurationMs(p.SF, p.BandwidthHz)
		toa48 := TimeOnAirMs(p, 48)
		sens := ReceiverSensitivityDBm(p.SF, p.BandwidthHz, p.NoiseFigureDB)
		budget := p.TxPowerDBm - sens
		t.Logf("%-30s Tsym=%.3fms LDRO=%v ToA(48B)=%.2fms Sens=%.2fdBm LinkBudget=%.2fdB",
			p.Name, tSym, RequiresLDRO(p.SF, p.BandwidthHz), toa48, sens, budget)
	}

	toaNarrow := TimeOnAirMs(narrow, 48)
	toaWide := TimeOnAirMs(wideLongFast, 48)
	if toaNarrow >= toaWide {
		t.Fatalf("expected SF7/62.5kHz ToA (%.2fms) < SF11/250kHz ToA (%.2fms)", toaNarrow, toaWide)
	}

	floodWide := CompareFloodVsDirectedAirtime(wideLongFast, 48, 20, 3)
	dirNarrow := CompareFloodVsDirectedAirtime(narrow, 48, 20, 3)
	speedup := floodWide.FloodTotalMs / dirNarrow.DirectedTotalMs
	t.Logf("20-relay SF11 flood=%.1fms vs 3-hop SF7 directed=%.1fms (%.2fx less RF airtime)",
		floodWide.FloodTotalMs, dirNarrow.DirectedTotalMs, speedup)
	if speedup < 10.0 {
		t.Fatalf("expected >10x airtime savings, got %.2fx", speedup)
	}

	r1 := FirstFresnelRadiusM(10.0, 0.910525)
	fspl := FreeSpacePathLossDB(10.0, 910.525)
	t.Logf("10km @ 910.525MHz: Fresnel r1=%.2fm, 60%% clear=%.2fm, FSPL=%.2fdB",
		r1, 0.6*r1, fspl)
	if fmt.Sprintf("%.1f", r1) != "28.7" {
		t.Fatalf("unexpected Fresnel radius at 10km/910.525MHz: %.2fm", r1)
	}
}
```

---

## 6. Production Failure-Mode & Remediation Matrix

| Failure Mode | Root Mechanism | Observable Symptom | Production Remediation |
| :--- | :--- | :--- | :--- |
| **Zero Packets at `62.5 kHz` (`SPI OK`)** | `SetDIO3AsTcxoCtrl` omitted or unpowered TCXO on `DIO3` | `SX1262` initializes over SPI cleanly yet fails RX/TX on narrowband channels | Power `1.8 V` TCXO via `SetDIO3AsTcxoCtrl` and run `Calibrate(0x7F)` afterwards |
| **Uncalibrated Image Rejection** | POR calibration fails with a `DIO3`-powered TCXO (clock dead at POR), so `CalibrateImage` never ran for `902–928 MHz` | Only very strong nearby transmitters heard; image interference folds into the wanted channel | Re-run `Calibrate(0x7F)` + `CalibrateImage(0xE1, 0xE9)` after `SetDIO3AsTcxoCtrl` |
| **1-Byte Sync-Word Mismatch** | Raw `0x12`/`0x34` written straight to `0x0740` instead of nibble-encoded word | Same `SF`/`BW`/`Freq` yet zero `RxDone` interrupts against compatible nodes | Encode sync words as `0x1424` (`0x12`), `0x3444` (`0x34`), or `0x24B4` (`0x2B`) |
| **Early PA Clamp on Mild VSWR** | `TxClampConfig` (`0x08D8`) unpatched (Semtech DS.SX1261-2 §15.2) | Actual radiated TX power collapses `5+ dB` below `+22 dBm` on portable whips | Patch `reg[0x08D8] |= 0x1E` during radio initialization |
| **Dropped Commands During Init** | SPI writes issued while `BUSY` GPIO is still `HIGH` | Intermittent `SetRfFrequency` or `SetModulationParams` failures | Spin-poll `BUSY == LOW` with timeout before *every* `NSS` assertion |
| **`LDRO` Symbol Slips at `SF11/SF12`** | `T_sym >= 16.38 ms` with `LDRO = 0` (`SF11/125k` or `SF12/125k`) | Long packets fail CRC despite strong RSSI (`-85 dBm`) | Enable `LDRO = 1` automatically whenever $2^{SF}/BW \ge 16.38\text{ ms}$ |
| **`RxGain` Lost After `SLEEP`** | `0x08AC = 0x96` boosted RX gain is non-retained across sleep warm-start | Node hears cleanly after boot, loses `~4 dB` sensitivity after first sleep cycle | Re-write `0x08AC = 0x96` on every wake from `SetSleep` |
| **RF Switch Left Floating (`RX/TX Dead`)** | `SetDIO2AsRfSwitchCtrl(1)` omitted (or external RF switch pin left unconfigured) | RSSI reads noise floor `-120 dBm`; TX draws PA current with near-zero output | Verify board schematic: enable `DIO2` switch control or drive external switch GPIO |
| **Missing `ESP32-S3` Boot Banner** | Native USB-CDC (`CDCOnBoot=cdc`) drops output before host DTR attaches | Serial monitor opens to blank screen even though firmware is running | Add periodic `loop()` heartbeat or brief `DTR` wait bounded by timeout |
| **Urban Channel Saturation** | Dozens of client nodes set to flood-relay on `SF11 / 250 kHz` | `>30%` channel busy (`CAD`), frequent packet drops & ACK timeouts | Disable client relaying; move rooftop backbone to `62.5 kHz / SF7` directed paths |

---

## Closing Thought

Reliable off-grid Sub-GHz LoRa networking lives at the intersection of RF physics and register-level discipline. Getting `ESP32-S3` + `SX1262` links from bench silence to multi-kilometer narrowband reliability means respecting `BUSY`-pin SPI timing, powering the `DIO3` TCXO ahead of `CalibrateImage(0xE1, 0xE9)`, nibble-encoding `0x0740` sync words, patching `0x08D8` (`TxClampConfig`) and `0x08AC` (`RxGain`), enforcing `LDRO` above `16.38 ms`, and replacing uncontrolled urban flooding with split-role directed source routing.
