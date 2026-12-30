# SoundLab-FBB: 48 kHz ステレオ固定小数点 Audio DSP & シンセサイザー・スタジオ プラグイン
(48 kHz Stereo Fixed-Point Audio DSP & Synth Studio Plugin for FPGA-BoardlessBench)

🌐 [English (Google Translate)](https://translate.google.com/translate?sl=ja&tl=en&u=https://github.com/sirosiro/SoundLab-FBB)

![SoundLab-FBB Dashboard Demo](assets/dashboard.gif)
*▲ 01_audio_dsp_studio: 内蔵オシレータ／外部 MP4・MP3・WAV 入力・Drive / Saturation・1 次 IIR LPF・Bitcrusher・Delay（`16,384` フレーム）・Master Gain・非破壊バイパスの Verilator RTL 実行（`u-dma-buf` + `ALSA` → ブラウザ `AudioWorklet`）*

---

内蔵波形オシレータおよびローカルの **MP4 / WebM / MOV / MP3 / M4A / WAV** ファイルを処理する **48 kHz ステレオ固定小数点 Audio DSP & シンセサイザー・スタジオ** を、**FPGA-BoardlessBench (F-BB)** の独立プラグインとして実装したリポジトリです。

F-BB 本体を改変することなく、`fbb plugin link` と DPPA 動的ペイン機構でそのまま接続でき、`u-dma-buf` + `AXI DMA` 経由で Verilator RTL（Verilog）の直列エフェクト回路を通した音声を最小 Linux `ALSA`（`/dev/snd/pcmC0D0p`）→ ブラウザ `AudioWorklet` でリアルタイム再生・可視化します。

---

## 主な特徴
- **固定小数点 RTL DSP パイプライン (`vfpga_top.v`)**
  - `SRC_SELECT`: 内蔵波形（Saw / Square / Sine / Triangle）⇄ 外部入力（`u-dma-buf` + AXI4-Stream）
  - **Drive / Saturation**（Soft Knee / Hard Clip 切替）
  - **1 次 IIR ローパスフィルタ (LPF)**
  - **Bitcrusher**（ビット深度 `1〜16 bit` + ダウンサンプルホールド `1〜32x`）
  - **Delay / Echo**（`16,384` フレーム BRAM 相当リングバッファ、`RESET_DSP` 1 サイクルクリア対応）
  - **非破壊 Bypass**（全ノブ設定を保持したまま原音スルー）
- **完全実機透過ファームウェア (`main.c`)**
  - `/dev/mem` 不使用、`/sys/class/uio/*` 動的探索、`__sync_synchronize()`、非 `O_SYNC` `u-dma-buf`（キャッシュ同期違反 **0 件**）、`<sound/asound.h>` 直接利用の最小 `ALSA` 再生
- **4 つの DPPA 動的ペイン（再ビルド不要）**
  - **`sl-rack-pane` (SoundLab DSP Rack)**: 全ノブ、ソース切替、Bypass、Reset DSP、5 種プリセット（Clean / Warm Tape / Lo-Fi 8-bit / Dub Echo / Acid Fuzz）
  - **`sl-media-pane` (SoundLab Media Deck)**: Day-1 外部 MP4 / MP3 / WAV 読込（`decodeAudioData(48kHz)`、`ffmpeg` 不要）、内蔵 Demo Arp 生成、再生 / 停止 / シーク / ループ、音声ミュート済み `<video>` 同期プレビュー
  - **`sl-scope-pane` (SoundLab Scope & Spectrum)**: ゼロクロストリガ波形表示、256-pt Hann FFT スペクトラム、ALSA バッファ水位バー & `XRUN` カウンタ
  - **`sl-ai-pane` (SoundLab AI Analyzer)**: `/tmp/fbb_scenario_telemetry.json`（入出力 RMS / Peak / L2 HF 比 / `max_step_jump` / `repeated_adj_ratio` / `unique_levels_l` / `bypass_max_abs_err`）のリアルタイム監視、変更前後トレース（最大 60 件）記録・`Copy MD` / `Copy JSON` / Markdown エクスポート、自由入力プロンプト対応のローカル Ollama 解析（Markdown 整形表示）

## 使用できるフィルター・エフェクト一覧

音声は `vfpga_top.v` 内部の以下の直列パイプラインを通過します（内蔵音源・外部メディア共通）。

```mermaid
flowchart LR
    SRC["入力ソース切替 (SRC_SELECT)\n内蔵波形 (Saw/Square/Sine/Triangle)\nまたは 外部 DMA (MP4/MP3/WAV)"]
    DRV["1. Drive / Saturation\n歪み・音量飽和 (Soft/Hard)"]
    LPF["2. 1-pole IIR LPF\n高域カット (ローパス)"]
    BC["3. Bitcrusher\nビット深度 & ホールド間引き"]
    DLY["4. Delay / Echo\n16,384 frame リングバッファ"]
    MG["5. Master Gain\n最終音量 (0〜200%)"]
    BYP["Bypass Mux\n非破壊スルー切替"]
    OUT["ALSA (/dev/snd/pcmC0D0p)\n→ AudioWorklet"]

    SRC --> DRV --> LPF --> BC --> DLY --> MG --> BYP --> OUT
    SRC -.->|"BYPASS=ON (原音そのまま)"| BYP
```

| フィルター / 段 | パラメータ（範囲 / 既定） | 音への効果と仕組み | AI テレメトリでの確認指標 |
| :--- | :--- | :--- | :--- |
| **入力ソース (`SRC_SELECT`)** | `Built-in Synth` / `External Media` | 内蔵オシレータ（`Saw` / `Square` / `Sine` / `Triangle`, `40〜2000 Hz`, `GATE ON/OFF`）と、`u-dma-buf` 経由の外部 MP4/MP3/WAV を切り替えます。 | `src` / `est_freq_hz`（`GATE=OFF` で `peak_l = 0`） |
| **1. Drive / Saturation** | `Drive Gain`: `0.50x〜8.00x`（レジスタ `128〜2048` Q8.8、既定 `1.00x`）<br>`Soft Knee` / `Hard Clip` | 入力振幅を増幅して飽和（歪み）させます。**`Soft Knee`** は `0.5` 以上を 2:1 で滑らかに圧縮し温かみのある歪みに、**`Hard Clip`** は `±32,767` で鋭く切り詰め強い倍音・歪みを作ります。 | `rms_l_dbfs` / `peak_l` の上昇、`clipped_samples`（Hard の方が早期に増加） |
| **2. 1 次 IIR LPF（ローパス）** | `LPF Cutoff`: `alpha = 1〜256`（既定 `180`、表示目安 `~5.3 kHz`、`256 = OPEN`） | 高域成分を滑らかに削り、丸く落ち着いた音色にします。値を小さくするほどカットオフ周波数が下がり、こもった音になります（式: `y += alpha * (x - y) / 256`）。 | L2 **`hf_energy_ratio`** と **`max_step_jump`** が `alpha` 低下に連れて単調減少（※Bitcrusher 併用時は量子化ノイズで `hf` が上昇） |
| **3. Bitcrusher** | `Bit Depth`: `1〜16 bit`（既定 `16` = 無効）<br>`Downsample Hold`: `1x〜32x`（既定 `1x` = `48 kHz`） | レトロゲーム機風のローファイ質感を作ります。**`Bit Depth`** で振幅の段階数を粗くし、**`Downsample Hold`** で同じサンプル値を `N` 回繰り返して擬似的な低サンプリングレート（エイリアシング）を再現します。 | `Bit Depth` 低下 → **`unique_levels_l`** が単調減少、`hf` 上昇<br>`Hold` 増加 → **`repeated_adj_ratio`** が `(hold - 1) / hold` に収束 |
| **4. Delay / Echo** | `Delay Time`: `64〜16,383` frame（`1.3〜341.3 ms`、既定 `170.7 ms`）<br>`Feedback`: `0〜90%`（`0〜230`）<br>`Wet / Dry Mix`: `0〜100%`（`0〜256`） | 内部 BRAM 相当リングバッファに過去音を保持し、やまびこ状の反響を重ねます。**`Reset DSP`** を押すと `dly_count` と `dly_wr_ptr` を 1 クロックでクリアし、残響と内部状態を即座に消去します。 | `DELAY` + `RESET_DSP`（無音・Wet 100%）で `peak_l = 0`、安定時は `max_step_jump` の突発スパイクなし |
| **5. Master Gain** | `0〜200%`（`0〜512` Q8.8、既定 `70%`） | エフェクト通過後の最終音量を線形に調整します。歪みやディレイで大きくなった音量を抑える用途にも使えます。 | `peak_l` / `rms_l_dbfs` が設定倍率に線形比例（`0%` で無音） |
| **Bypass（非破壊）** | `Bypass: OFF / ON` | 全ノブ設定を保持したまま入力原音をそのまま出力します。エフェクト適用前後を瞬時に聴き比べる（A/B 比較）のに便利です。 | 外部入力時に **`bypass_max_abs_err = 0`**（ビット完全一致） |

### プリセット一覧（`SoundLab DSP Rack`）

| プリセット | Drive / Clip | LPF (`alpha`) | Bitcrusher (Bits / Hold) | Delay (Time / FB / Mix) | Master Gain | 特徴 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **Clean** | `1.00x` / Soft | `256` (OPEN) | `16 bit` / `1x` | `21.3 ms` / `0%` / `0%` | `78%` | 素の音色（A/B 比較の基準） |
| **Warm Tape** | `1.80x` / Soft | `132` | `16 bit` / `1x` | `125.0 ms` / `28%` / `20%` | `72%` | 軽いソフト歪み＋高域ロールオフのテープ風 |
| **Lo-Fi 8-bit** | `1.33x` / Hard | `110` | `6 bit` / `5x` | `187.5 ms` / `43%` / `31%` | `74%` | 階段波形のレトロ・ローファイ音 |
| **Dub Echo** | `1.25x` / Soft | `96` | `14 bit` / `1x` | `300.0 ms` / `68%` / `57%` | `72%` | 暗めのトーンに深い反響が続くダブ風 |
| **Acid Fuzz** | `5.47x` / Hard | `165` | `8 bit` / `2x` | `100.0 ms` / `38%` / `25%` | `57%` | 強いハードクリップ＋粗い倍音の過激な歪み |

> [!TIP]
> **LPF の効き方を分かりやすく試すコツ**: `Sine`（正弦波）は元々高域成分を含まないため変化が小さくなります。高域の豊富な **`Saw`（ノコギリ波）** や外部楽曲／`Demo Arp` を選び、`Bitcrusher` を `16 bit / 1x` にした状態で `LPF Cutoff` を動かすと、音色・FFT スペクトラム・`hf_energy_ratio` の変化がはっきり確認できます。

## 導入と起動
```bash
# F-BB へリンク登録
/workspaces/FPGA-BoardlessBench/bin/fbb plugin link /workspaces/SoundLab-FBB

# バッチ検証（全 6 項目ビット完全一致 + u-dma-buf 違反 0 件）
/workspaces/FPGA-BoardlessBench/bin/fbb test /workspaces/SoundLab-FBB/scenario/01_audio_dsp_studio

# 対話型 Web ラボ起動（http://localhost:8080 で HDMI Output の Audio: ON を有効化）
/workspaces/FPGA-BoardlessBench/bin/fbb lab /workspaces/SoundLab-FBB/scenario/01_audio_dsp_studio
```

> [!NOTE]
> 外部 MP4 読み込み時は、動画本体の音声をミュートした上で抽出 PCM を RTL DSP → `ALSA` → `AudioWorklet` 経由で再生します。映像プレビューは `SoundLab Media Deck` 内に `SRC_RD_POS` 基準で同期表示され、`HDMI Output` には RTL 処理後の波形プレビューが表示されます（F-BB コア隔離原則を維持するため）。

## ライセンス
MIT License（[LICENSE](./LICENSE) 参照）
