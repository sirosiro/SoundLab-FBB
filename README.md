# SoundLab-FBB: RTL 固定小数点 Audio DSP フィルタ・FW 制御＆評価 プラグイン
(RTL Fixed-Point Audio DSP Filter Control & Verification Plugin for FPGA-BoardlessBench)

🌐 [English (Google Translate)](https://translate.google.com/translate?sl=ja&tl=en&u=https://github.com/sirosiro/SoundLab-FBB)

![SoundLab-FBB Dashboard Demo](assets/dashboard.gif)
*▲ 01_audio_dsp_studio: Verilator RTL（`vfpga_top.v`）の固定小数点フィルタ回路を、実機透過 FW（`main.c`）から MMIO / `u-dma-buf` / AXI DMA 経由で制御し、バッチ一致検査・テレメトリ・実音再生（`ALSA` → `AudioWorklet`）で評価*

---

Verilog RTL で記述された **48 kHz ステレオ固定小数点 Audio DSP フィルタ回路** を、**実機透過なファームウェア（FW）** から制御し、**定量評価（ビット一致検査・入出力テレメトリ）と聴感評価（リアルタイム音声再生）の両面で検証する** ための **FPGA-BoardlessBench (F-BB)** 独立プラグインです。

SL-FBB 固有のコードを F-BB 本体へ混入させることなく、`fbb plugin install`（ローカル開発時は `fbb plugin link`）・汎用境界（`u-dma-buf` / 最小 `ALSA`）・DPPA 動的ペイン機構の上でそのまま動作します。内蔵波形およびローカルの **MP4 / WebM / MOV / MP3 / M4A / WAV** は、いずれも RTL フィルタを評価するためのテスト入力ソースとして扱います。

---

## 実行環境と前提
- **Linux / Docker 必須**: FW（`main.c`）は `/dev/uio*`（`/sys/class/uio/*` 動的探索）・`/dev/udmabuf0` / `/dev/udmabuf1`・`/sys/class/u-dma-buf/*`・`/dev/snd/pcmC0D0p`（`<sound/asound.h>` 直接利用）・`/dev/ttyPS0` を使用するため（`/dev/mem` 不使用）、Linux 環境または **F-BB の Docker（Dev Container）内** で実行してください。
- **Level 1 / Level 2 境界 & `u-dma-buf` 同期**: PG021 AXI DMA レジスタ／IRQ 制御は F-BB の C++ 機能モデルで再現し、全段の固定小数点フィルタ演算（内蔵波形生成・非破壊 Bypass・`RESET_DSP` 含む）および AXI4-Stream ハンドシェイクは Verilator 上の Verilog RTL（`vfpga_top.v`）で実行します。入出力 DMA バッファ（`audio_src` / `audio_dst`）は非 `O_SYNC` の `u-dma-buf` 経由でマップし、`MM2S` 前に `sync_for_device`（`DMA_TO_DEVICE`）、`S2MM` 後に `sync_for_cpu`（`DMA_FROM_DEVICE`）を実行します。
- **`run.sh` のパス解決**: 環境変数 `FBB_ROOT` で F-BB ルートを指定できます（既定値: `/workspaces/FPGA-BoardlessBench`）。

## アーキテクチャ（制御・データ転送・評価の分離）

```mermaid
flowchart TB
    subgraph UI["評価・操作 UI（DPPA 動的ペイン / 再ビルド不要）"]
        RACK["sl-rack-pane\nレジスタ生値・単体検証/音色プリセット"]
        MEDIA["sl-media-pane\n評価信号 (Noise/Sweep/Impulse) / MP4"]
        SCOPE["sl-scope-pane\n1024-pt FFT・Hold Ref・二重バッファ監視"]
        AI["sl-ai-pane\nテレメトリ / トレース / Ollama 解析"]
        SWEEP["sl-sweep-pane\nボード線図 / スイープ / SQNR・THD"]
    end

    subgraph FW["実機透過ファームウェア (main.c / /dev/mem 不使用)"]
        CTRL["制御・DMA ループ\nUIO + u-dma-buf + PG021 DMA"]
        REF["C リファレンスモデル\n(--batch ビット一致検証)"]
        TLM["計測・テレメトリ出力\n/tmp/fbb_scenario_telemetry.json"]
    end

    subgraph RTL["評価対象 RTL (vfpga_top.v / Verilator)"]
        REG["dsp_ctrl0 レジスタ\n(0x40007000, 0x00〜0x44)"]
        DSP["固定小数点 DSP パイプライン\nAXI4-Stream 48kHz / S16_LE / 2ch"]
    end

    subgraph PLAY["リアルタイム聴感評価経路"]
        ALSA["最小 ALSA\n/dev/snd/pcmC0D0p"]
        WK["ブラウザ AudioWorklet\n(FbbPcmPlayer)"]
    end

    RACK -->|"MMIO 書込 (正本)"| REG
    MEDIA -->|"PCM (audio_src 64KiB)"| CTRL
    CTRL -->|"MM2S DMA (u-dma-buf)"| DSP
    REG --> DSP
    DSP -->|"S2MM DMA (audio_dst 16KiB)"| CTRL
    CTRL --> REF
    CTRL --> TLM
    TLM -->|"scenario:telemetry"| AI
    CTRL --> ALSA
    ALSA -->|"audio:pcm / audio:stats"| WK
    WK -->|"audioPlayerStats (UR/TR/BUF)"| AI
    ALSA -.-> SCOPE
```

- **Single Source of Truth**: UI スライダーの状態は `dsp_ctrl0`（UIO）の共有メモリレジスタを唯一の正とし、リロードや Time-Travel 再生時にも `effectiveRegisters` と同期します。
- **完全実機透過 FW**: `main.c` 内に `#ifdef` 分岐・`/dev/mem`・ハードコード物理アドレスを含まず、そのまま実機 Zynq 移行を想定した API 境界（UIO / `u-dma-buf` / `__sync_synchronize()` / `<sound/asound.h>`）で構成しています。
- **起動時バッファ自動クリア**: 前回実行時の音声残りを防ぐため、起動時に `main.c` が `audio_src`（`u-dma-buf` 64 KiB）をゼロ初期化＋`sync_for_device` し、F-BB 側（C-Shim の FIFO ドレイン・`server.js` の `appl_ptr` 巻き戻し検知・ブラウザ `AudioWorklet` の自動リセット）と連動してクリーンな状態から再生を開始します。

## FW から制御するレジスタマップ（`dsp_ctrl0 @ 0x40007000`）

| オフセット | 名称 | 主な役割 |
| :--- | :--- | :--- |
| `0x00` | `CTRL_FLAGS` | `bit0`: `SRC_SELECT`（0=内蔵波形, 1=外部 DMA） / `bit1`: `BYPASS` / `bit2`: `WAVE_GATE` / `bit3`: `EXT_PAUSE` |
| `0x04` | `OSC_WAVE` | 内蔵波形選択（0=Saw, 1=Square, 2=Sine, 3=Triangle） |
| `0x08` | `OSC_FREQ_HZ` | 内蔵オシレータ周波数（`Hz`） |
| `0x0C` | `DRIVE` | Drive / Saturation ゲイン（Q8.8, `256 = 1.0x`） |
| `0x10` | `LPF_ALPHA` | 1 次 IIR LPF 係数（`1〜256`, `256 = OPEN`） |
| `0x14` | `BITCRUSH_BITS` | 量子化ビット深度（`1〜16 bit`） |
| `0x18` | `BITCRUSH_HOLD` | ダウンサンプルホールド係数（`1〜32x`） |
| `0x1C` | `DELAY_SAMPLES` | ディレイ長（`1〜16,383` frame） |
| `0x20` | `DELAY_FEEDBACK` | フィードバック量（Q0.8, `0〜230`） |
| `0x24` | `DELAY_MIX` | Wet / Dry ミックス比（Q0.8, `0〜256`） |
| `0x28` | `MASTER_GAIN` | 最終出力ゲイン（Q8.8, `0〜512`） |
| `0x2C` | `SOFT_CLIP` | `0`: Hard Clip / `1`: Soft Knee |
| `0x30` | `SRC_WR_POS` | 外部入力リングバッファ書込位置（frame） |
| `0x34` | `SRC_RD_POS` | 外部入力リングバッファ読出位置（frame） |
| `0x38` | `FRAMES_OUT` | RTL 処理済み累積出力フレーム数 |
| `0x3C` | `XRUN_CNT` | C-Shim `ALSA` 側アンダーラン累積回数 |
| `0x40` | `PLAY_STATE` | 動作状態（0=停止, 1=内蔵波形, 2=外部 DMA） |
| `0x44` | `RESET_DSP` (`WO`) | 内部状態クリアストローブ（`dly_count` / `dly_wr_ptr` 等を 1 サイクルクリア） |

## 評価対象 RTL フィルター・パイプライン（`vfpga_top.v`）

テスト入力ソース（内蔵オシレータ・外部 DMA 共通）は、以下の直列固定小数点パイプラインを通過します。

```mermaid
flowchart LR
    SRC["入力選択 (SRC_SELECT)\n内蔵波形 / 外部 u-dma-buf"]
    DRV["1. Drive / Saturation\n歪み・飽和 (Soft/Hard)"]
    LPF["2. 1-pole IIR LPF\n高域カット"]
    BC["3. Bitcrusher\nビット深度・ホールド"]
    DLY["4. Delay / Echo\n16,384 frame BRAM 相当"]
    MG["5. Master Gain\n最終音量 (0〜200%)"]
    BYP["Bypass Mux\n非破壊スルー切替"]
    OUT["ALSA (/dev/snd/pcmC0D0p)\n→ AudioWorklet"]

    SRC --> DRV --> LPF --> BC --> DLY --> MG --> BYP --> OUT
    SRC -.->|"BYPASS=ON (原音そのまま)"| BYP
```

| フィルター / 段 | パラメータ（範囲 / 既定） | 処理内容・音への効果 | 評価指標（テレメトリ） |
| :--- | :--- | :--- | :--- |
| **入力ソース (`SRC_SELECT`)** | `Built-in Synth` / `External Media` | 内蔵オシレータ（`Saw` / `Square` / `Sine` / `Triangle`, `20〜4000 Hz`, `GATE ON/OFF`）と、`u-dma-buf` 経由の外部 PCM（評価信号 `Noise` / `Sweep` / `Impulse` / `Demo Arp` または MP4/MP3/WAV）を切り替えます。 | `src` / `est_freq_hz`（`GATE=OFF` で `peak_l = 0`） |
| **1. Drive / Saturation** | `Drive Gain`: `0.50x〜8.00x`（`128〜2048` Q8.8、既定 `1.00x`）<br>`Soft Knee` / `Hard Clip` | 入力振幅を増幅して飽和（歪み）させます。`Soft Knee` は `0.5` 以上を 2:1 で圧縮、`Hard Clip` は `±32,767` で鋭くクリップします。 | `rms_l_dbfs` / `peak_l` の上昇、`clipped_samples`（Hard の方が早期に増加） |
| **2. 1 次 IIR LPF** | `LPF Cutoff`: `alpha = 1〜256`（既定 `180`、`256 = OPEN`） | 高域成分を減衰させます（式: `y += alpha * (x - y) / 256`）。`alpha` を下げるほどこもった音色になります。 | L2 **`hf_energy_ratio`** と **`max_step_jump`** が `alpha` 低下に連れて単調減少（※Bitcrusher 併用時は量子化ノイズで `hf` 上昇） |
| **3. Bitcrusher** | `Bit Depth`: `1〜16 bit`（既定 `16` = 無効）<br>`Downsample Hold`: `1x〜32x`（既定 `1x`） | `Bit Depth` で振幅解像度を落とし、`Downsample Hold` で同一サンプルを `N` 回保持して階段波形・エイリアシングを発生させます。 | `Bit Depth` 低下 → **`unique_levels_l`** 減少・`hf` 上昇<br>`Hold` 増加 → **`repeated_adj_ratio`** が `(hold - 1) / hold` に収束 |
| **4. Delay / Echo** | `Delay Time`: `64〜16,383` frame（`1.3〜341.3 ms`、既定 `170.7 ms`）<br>`Feedback`: `0〜90%`（`0〜230`）<br>`Wet / Dry Mix`: `0〜100%`（`0〜256`） | 16K リングバッファ（BRAM 推論想定）に過去音を保持して反響させます。`Reset DSP` で残響と内部状態を即座にクリアします。 | `RESET_DSP` 後（無音・Wet 100%）で `peak_l = 0`、定常時に `max_step_jump` の突発スパイクなし |
| **5. Master Gain** | `0〜200%`（`0〜512` Q8.8、既定 `70%`） | エフェクト通過後の最終音量を線形スケールします。 | `peak_l` / `rms_l_dbfs` が設定倍率に線形比例（`0%` で無音） |
| **Bypass（非破壊）** | `Bypass: OFF / ON` | 全ノブ設定を保持したまま入力原音をそのまま出力します（A/B 比較用）。 | 外部入力時に **`bypass_max_abs_err = 0`**（ビット完全一致） |

### プリセット一覧（`SoundLab DSP Rack`）

各段を切り分けて確認する **単体検証プリセット (`Verify`)** と、複数段を組み合わせた **音色例プリセット (`Color`)** の 2 系統を備えています（全スライダーにレジスタ生値・Hex・Q8.8 を併記）。

| 区分 | プリセット | Drive / Clip | LPF (`alpha`) | Bitcrusher (Bits / Hold) | Delay (Time / FB / Mix) | Master Gain | 評価用途・特徴 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **Verify** | **Clean** | `1.00x` / Soft | `256` (OPEN) | `16 bit` / `1x` | `21.3 ms` / `0%` / `0%` | `78%` | 基準確認・`Hold Ref` / A/B 比較のベースライン |
| **Verify** | **LPF Only** | `1.00x` / Soft | `64` | `16 bit` / `1x` | `21.3 ms` / `0%` / `0%` | `78%` | 1 次 IIR LPF 単体の高域減衰確認 |
| **Verify** | **Hard Clip** | `4.00x` / Hard | `256` (OPEN) | `16 bit` / `1x` | `21.3 ms` / `0%` / `0%` | `70%` | ハードクリップ単体の頭打ち・倍音確認 |
| **Verify** | **Soft Clip** | `4.00x` / Soft | `256` (OPEN) | `16 bit` / `1x` | `21.3 ms` / `0%` / `0%` | `70%` | ソフトニー飽和単体の波形圧縮確認 |
| **Verify** | **Bitcrush** | `1.00x` / Soft | `256` (OPEN) | `6 bit` / `5x` | `21.3 ms` / `0%` / `0%` | `78%` | 量子化・ホールド単体の階段波形確認 |
| **Verify** | **Delay Only** | `1.00x` / Soft | `256` (OPEN) | `16 bit` / `1x` | `170.7 ms` / `50%` / `50%` | `74%` | ディレイ反響・`RESET_DSP` クリア単体確認 |
| **Color** | **Warm Tape** | `1.80x` / Soft | `132` | `16 bit` / `1x` | `125.0 ms` / `28%` / `20%` | `72%` | 軽いソフト飽和＋高域ロールオフ |
| **Color** | **Lo-Fi 8-bit** | `1.33x` / Hard | `110` | `6 bit` / `5x` | `187.5 ms` / `43%` / `31%` | `74%` | 量子化・ホールドによる階段波形 |
| **Color** | **Dub Echo** | `1.25x` / Soft | `96` | `14 bit` / `1x` | `300.0 ms` / `68%` / `57%` | `72%` | 深めの LPF ＋高フィードバック反響 |
| **Color** | **Acid Fuzz** | `5.47x` / Hard | `165` | `8 bit` / `2x` | `100.0 ms` / `38%` / `25%` | `57%` | 高ゲイン・ハードクリップによる強歪み |

### 各段フィルタの単体確認手順

各フィルタの効果を 1 段ずつ切り分けて確認する場合は、`SoundLab DSP Rack` の **`Verify`（単体検証）プリセット 6 種**を順に使用します（`Color` 4 種は複数段を組み合わせた音色例です）。

1. **聴感・波形 / FFT での確認（`SoundLab Media Deck` + `Scope & Spectrum`）**
   1. `SoundLab Media Deck` で **`Noise`** または **`Sweep`** を再生する（内蔵波形を使う場合は、倍音の多い **`Saw`** が変化を把握しやすい）。
   2. `Verify` の **`Clean`** を選び、`Scope & Spectrum` の **`Hold Ref`** を押して基準波形・スペクトラム（琥珀色の破線）を固定する。
   3. `Verify` の各ボタンを順に切り替え、基準破線との差分と聴感の変化を確認する（各選択中に **`Bypass`** を ON/OFF すると原音と即座に A/B 比較できます）。
      - **`LPF Only`**: 1 次 IIR LPF のみ（`alpha=64`、1024-pt FFT の高域減衰を確認）
      - **`Hard Clip` / `Soft Clip`**: Drive のみ（`4.00x`、頭打ちと倍音の違いを比較）
      - **`Bitcrush`**: Bitcrusher のみ（`6 bit` / `5x` ホールド、階段波形と折り返しノイズを確認）
      - **`Delay Only`**: Delay のみ（`170.7 ms` / FB `50%` / Mix `50%`、`Impulse` や `Demo Arp` で反響と **`Reset DSP`** による消去を確認）
2. **数値による一括定量確認（`SoundLab Sweep & Bode`）**
   - **`Filter Sweep` タブ**: ワンクリックで実 Verilator RTL の全段（Bypass / Drive / LPF / Bitcrusher / Delay / Master Gain）を自動駆動し、定量結果を一覧表示します（完了後に元のレジスタ値へ自動復元）。
   - **`Bode (LPF)` タブ**: LPF の `50 Hz〜12 kHz` 周波数特性を理論曲線（破線）と重ねて確認します。
   - **`SQNR / THD` タブ**: 量子化ノイズ・高調波歪み・DC オフセットを計測します。

## 検証・評価ワークフロー

### 1. バッチ定量検証（`fbb test` / `test_bin --batch`）
`main.c` 内の C リファレンスモデルと Verilator RTL 出力を 1 フレーム単位（`512` フレーム）で突き合わせ、ビット完全一致および `u-dma-buf` キャッシュ同期違反 0 件を自動検証します。

| テスト項目 | 検証内容 | 合格基準 |
| :--- | :--- | :--- |
| **Test 1: Bypass** | 全エフェクトを極端な設定にした状態で `BYPASS=1` | 入力原音とビット完全一致 |
| **Test 2: Drive / Saturation** | 高振幅入力で Hard Clip / Soft Knee の両モードを実行 | C リファレンスとビット完全一致 |
| **Test 3: 1-pole IIR LPF** | ステップ・高周波反転信号（`alpha=32`）を通過 | C リファレンスとビット完全一致 |
| **Test 4: Bitcrusher** | `6-bit` 量子化＋`hold=5` のダウンサンプルを実行 | C リファレンスとビット完全一致 |
| **Test 5: Delay + `RESET_DSP`** | 正負バイポーラ入力・フィードバック（`len=128, fb=160, mix=128`）およびリセット後の残響消去 | 処理中・リセット後ともビット完全一致 |
| **Test 6: 内蔵波形 + `ALSA` + DMA 検査** | 4 波形（Saw/Square/Sine/Triangle）で `ALSA` へ出力（計 `2,048` フレーム）しキャッシュ同期違反を確認 | ビット完全一致 ＋ `ZERO_VIOLATIONS` |

### 2. 対話型評価（`fbb lab` / 5 つの DPPA ペイン）
- **`sl-rack-pane` (SoundLab DSP Rack)**: `dsp_ctrl0` レジスタの操作（生値・Hex・Q8.8 併記、`EXT_PAUSE` 保持）、ソース切替、Bypass、Reset DSP、単体検証 `Verify` 6 種＋音色 `Color` 4 種プリセット（実レジスタ完全一致時のみアクティブ強調、手動調整で自動解除）、`20〜4000 Hz` 基準周波数、Time-Travel 中の Read-Only インターロック
- **`sl-media-pane` (SoundLab Media Deck)**: 評価用テスト信号（`Noise` / `Sweep` / `Impulse` / `Demo Arp`）およびローカル MP4 / WebM / MOV / MP3 / M4A / WAV（`decodeAudioData(48kHz)`、`ffmpeg` 不要）の `audio_src` 投入、リングバッファ水位表示（`SRC_WR_POS - SRC_RD_POS`）、再生 / 停止 / シーク / ループ、ミュート済み `<video>` 同期表示（`A/V Δ` 表示・`Video Offset ±1000 ms` スライダー・`-/+` `1 ms` 微調整ボタン・`0ms` リセット・`Save Layout` 永続化対応）、Time-Travel 中の Read-Only インターロック
- **`sl-scope-pane` (SoundLab Scope & Spectrum)**: ゼロクロストリガ波形、`1024-pt` Hann FFT（`46.9 Hz/bin`、dBFS / Hz 目盛、`0–12k` / `0–24k` 切替）、**`Sync:Audio`（`lastRenderedAudioRef` による `AudioWorklet` 実 DAC 出力同期＋`Auto:ON/OFF` レイテンシ補正＋手動 `Delay 0–1000 ms`（`10 ms` 刻み） / `0` リセット、`Save Layout` 永続化対応）/ `Sync:Live`（受信生 `audio:pcm`）切替**、`Hold Ref` による適用前後スペクトル＆波形比較、`IN→OUT` 数値サマリ、**`C-Shim ALSA` ＋ `Browser AudioWorklet` の二重バッファ・アンダーラン・実測 `DAC OUT`（`base` / `out` / `dT` / `eff`）レイテンシ表示**
- **`sl-ai-pane` (SoundLab AI Analyzer)**: `/tmp/fbb_scenario_telemetry.json` の監視（内蔵波形時の未計測 `in_*` は `null` 扱い）、3×4 メトリクスグリッド（`ALSA` / `BR` / `SRC` / `TR` 含む）、変更前後および `underrun`/`trim`/`drop` 発生時の自動トレース（最大 60 件、`br_base_lat_ms` / `br_out_lat_ms` / `br_ts_delta_ms` 後段レイテンシ指標添付）、`Copy MD` / `Copy JSON` / Markdown エクスポート、自由入力プロンプト（日本語 IME 対応）でのローカル Ollama 解析（内蔵 Sine の 64 エントリ 1/4 周期 LUT 仕様を考慮）
- **`sl-sweep-pane` (SoundLab Sweep & Bode)**: 実 Verilator RTL を自動駆動する特性評価ペイン（**Bode 線図 `50 Hz〜12 kHz`** 対 1 次 IIR 理想曲線 / **Filter Sweep** 一括定量チェック / **SQNR・THD・DC** 計測、`Copy MD` レポート出力、計測後のレジスタ自動復元、Time-Travel ロック）

### 3. RTL 異常と再生経路異常の切り分け
音に違和感や途切れがある場合は、以下の 3 層に分けて確認します。

| 層 | 主な指標 | 見方 |
| :--- | :--- | :--- |
| **RTL フィルタ出力** | `out_max_jmp` / `out_clips` / `out_hf` / `out_uniq` / `out_rep_adj` / `bypass_max_abs_err` | 波形そのものの歪み・オーバーフロー・符号／ビット幅バグ・フィルタ効き目を判定 |
| **C-Shim 仮想 ALSA** | `xrun`（`XRUN_CNT`） / `alsa_delay_f` | FW〜仮想 ALSA 間の供給不足・クロック異常を判定 |
| **ブラウザ `AudioWorklet`** | `br_underrun` / `br_trims` / `br_drops` / `br_buf_f` / `br_base_lat_ms` / `br_out_lat_ms` / `br_ts_delta_ms`（`BR` セル・`BrUR` 列・`DAC OUT`） | **RTL が正常かつ `xrun=0` でも**、ブラウザ側バッファの枯渇・トリムによる途切れノイズや後段出力レイテンシを検出 |

- **内蔵 Sine オシレータのスペクトル仕様**: `vfpga_top.v` の内蔵 Sine 波は 64 エントリ 1/4 周期 LUT（実効 256 エントリ・補間なし）を 32-bit 位相アキュムレータ（`48 kHz`）で参照しています。そのため、FFT 上で `k × 256 × f0 ± f0` の折り返し位置に位相打ち切りスプリアス（約 `-60〜-68 dBFS`、例: `100 Hz` 入力時は `3.1 / 3.3 kHz`、`6.3 / 6.5 kHz`、`9.5 / 9.7 kHz` 付近）が現れます。これは Delay の倍音ではなく、Bypass 中にも残存し `LPF_ALPHA` を下げると減衰する正常な RTL 特性です。

- **ブラウザ・電源状態による遅延の差異**: 使用するブラウザや電源状態によって、`AudioWorklet` 後段の出力バッファ量・タイマー間隔が異なり、波形や映像と実音の間に遅延が生じる場合があります（例: **Safari** は省電力寄りの挙動により遅延が大きめになりやすく、**Chrome** は遅延を抑えやすい一方でバッテリー消費が増える傾向があります）。また、バッテリー残量低下や省電力モード時は `XRUN` / `BR`（`UR` / `TR` / `DR`）が増えやすくなるため、聴感評価やタイミング調整は電源接続環境で行い、必要に応じて `sl-scope-pane` の `Delay`（`0〜1000 ms`）や `sl-media-pane` の `Video Offset`（`±1000 ms`、`-/+` `1 ms` 微調整）で補正してください。

## 導入と起動
```bash
# 1. GitHub からプラグインをインストール（./plugins/SoundLab-FBB へ展開）
fbb plugin install https://github.com/sirosiro/SoundLab-FBB

# 2. バッチ定量検証（Test 1〜6 ビット完全一致 + ZERO_VIOLATIONS）
fbb test ./plugins/SoundLab-FBB/scenario/01_audio_dsp_studio

# 3. 対話型ラボ起動（http://localhost:8080 で HDMI Output の Audio: ON を有効化）
fbb lab ./plugins/SoundLab-FBB/scenario/01_audio_dsp_studio
```

> ローカル開発時は `fbb plugin link <ローカルパス>` で登録し、シナリオパスには `fbb-plugin.json` の `name` に対応する `./plugins/soundlab-fbb/scenario/01_audio_dsp_studio` を指定してください。

> [!NOTE]
> 外部 MP4 読み込み時は、動画本体の音声をミュートした上で抽出 PCM を RTL DSP → `ALSA` → `AudioWorklet` 経由で再生します。映像プレビューは `SoundLab Media Deck` 内に **`SRC_RD_POS`（SHM 実測値）から後段バッファ遅延（`ALSA` + `AudioWorklet`）のみを差し引いた実再生位置基準**（二重計上なし、`playbackRate` 微調整＋`A/V Δ` 表示＋`Video Offset ±1000 ms`（`-/+` `1 ms` 微調整・`Save Layout` 永続化対応））で同期表示され、`HDMI Output` には RTL 処理後の波形プレビューが表示されます（F-BB コア隔離原則を維持するため）。

*※ 本プラグインは RTL 固定小数点 Audio DSP フィルタの制御・評価を目的としており、映像と音声の厳密な A/V 同期精度の評価を対象とするものではありません。*

## ライセンス
MIT License（[LICENSE](./LICENSE) 参照）
