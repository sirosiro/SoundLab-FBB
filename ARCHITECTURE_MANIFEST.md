# ARCHITECTURE_MANIFEST: SoundLab-FBB

本マニフェストは、F-BB 外部プラグイン **`SoundLab-FBB`** の設計原則・ハードウェア境界・実機透過性方針を定義します。

## 1. 設計原則
- **プラグイン完全隔離（Zero Core Modification）**: F-BB コア（`dashboard/server.js`, `src/controller/`, `libfpgashim.c.template` 等）に `SoundLab-FBB` 固有の識別子を一切持ち込みません。通信は F-BB 標準契約（`mmio:write`、`GET/POST /api/shm/*`、WebSocket `audio:pcm` / `audio:stats` / `scenario:telemetry`、`/api/file?path=/tmp/fbb_scenario_telemetry.json` フォールバック、`GET /api/ai/status`、`POST /api/ai/chat`、`GET /api/trace-history`、`updatePluginPaneState` / `_fbb_pane_state`）のみを使用します。
- **実機透過性 100%（`/dev/mem` 不使用）**: `main.c` は `#ifdef` 分岐・`/dev/mem`・ハードコード物理アドレスを一切含みません。`/sys/class/uio/*` 動的探索・`__sync_synchronize()`・非 `O_SYNC` `u-dma-buf`（`sync_for_device` / `sync_for_cpu`）・`S2MM` 前 `memset` 禁止・実サイズ `munmap()`・`<sound/asound.h>` 直接利用の最小 `ALSA`（`/dev/snd/pcmC0D0p`）を標準採用しています。
- **単一データパス（Unified AXI4-Stream DSP）**: 内蔵波形ジェネレータ（`SRC_SELECT=0`）と外部メディア入力（`SRC_SELECT=1`）は、同一の Verilator 固定小数点パイプライン（`Drive/Saturation → LPF → Bitcrusher → Delay → Master Gain → Bypass Mux`）を通過します。
- **Single Source of Truth & Time-Travel 安全性**: UI スライダー状態は `dsp_ctrl0`（UIO）の共有メモリレジスタを唯一の正とし、ページリロードや Time-Travel 再生時にも `useRegisters().effectiveRegisters` と同期します。`isTimeTravelActive` 中は `sl-rack-pane` および `sl-media-pane` の書込操作（`mmio:write` / `audio_src` 転送）を Read-Only でロックし、`sl-rack-pane` は `CTRL_FLAGS` の `FLAG_EXT_PAUSE`（bit3）を明示的に保持します。
- **評価用テスト信号 & Day-1 外部メディア読込（`ffmpeg` 不要）**: `sl-media-pane` は再現性のある評価用信号（シード固定 White Noise、Log Sweep `40 Hz → 16 kHz`、周期 Impulse、Demo Arp）に加え、ブラウザ標準の `AudioContext({ sampleRate: 48000 }).decodeAudioData()` で MP4 / WebM / MOV / MP3 / M4A / WAV から `48 kHz / S16_LE / 2ch` PCM を抽出し、`audio_src`（`64 KiB` SPSC リングバッファ、UI に残量表示）へ転送します。また `Video Offset ±1000 ms`（`-/+` `1 ms` 微調整ボタン・`0ms` リセット）を `_fbb_pane_state.panes['sl-media-pane'].avOffsetMs` として `Save Layout` で永続化します。
- **可視化 & DSP テレメトリ / ローカル AI 解析**: `sl-scope-pane` は `Sync:Audio`（`Audio: ON` 時に F-BB 汎用の `lastRenderedAudioRef` 実 DAC 出力スナップショットを `~30 Hz` で参照し、短時間 FIFO により `AudioContext` 後段レイテンシの自動補正 `Auto` および手動 `Delay 0–1000 ms`（`10 ms` 刻み、`_fbb_pane_state.panes['sl-scope-pane'].manualDelayMs` で `Save Layout` 永続化）に対応）および `Sync:Live`（受信生 `audio:pcm`）を切り替え、波形・`1024-pt` Hann FFT（Hz/dBFS 目盛、`Hold Ref` 比較曲線）・`C-Shim ALSA` / `Browser AudioWorklet` 二重バッファ状態・実測 `DAC OUT` レイテンシ（`base`/`out`/`dT`/`eff`）を表示します。`sl-sweep-pane` は実 RTL を `dsp_ctrl0` 経由で自動スイープし、Bode 線図（対 float 理想応答）・多段フィルタ定量チェック・SQNR/THD/DC 計測と Markdown レポート出力を行います（計測後に元レジスタを自動復元）。`main.c` が入出力比較メトリクスを `/tmp/fbb_scenario_telemetry.json`（`soundlab-dsp-telemetry/v1`）へ原子的に出力し、`sl-ai-pane` が `useScenarioTelemetry()` および `useDashboard().audioPlayerStats` を統合してトレース記録（最大 60 件、内蔵波形時の未計測 `in_*` は `null`、`underrun`/`trim`/`drop` 自動イベント記録、後段レイテンシ指標 `br_base_lat_ms` / `br_out_lat_ms` / `br_ts_delta_ms` 添付）およびローカル Ollama 解析（内蔵 Sine の 64 エントリ 1/4 周期 LUT 位相打ち切りスプリアス仕様を含むシステムプロンプト）・Markdown エクスポートを行います。

## 2. ハードウェア構成（DTS / GTR）
- `gpio0` (`/dev/uio1`, `0x40004000`): 汎用 GPIO
- `axi_dma0` (`/dev/uio0`, `0x40005000`): PG021 Simple-Mode AXI DMA
- `uart0` (`/dev/ttyPS0`, `0x40006000`): 対話コンソール
- `dsp_ctrl0` (`/dev/uio4`, `0x40007000`): DSP 制御・テレメトリレジスタ（`RESET_DSP @ 0x44 : WO` ストローブ含む）
- `audio_src` (`/dev/udmabuf0`, `0x40010000`, `64 KiB`): 入力 PCM リングバッファ（`16,384` stereo frames）
- `audio_dst` (`/dev/udmabuf1`, `0x40020000`, `16 KiB`): 出力 PCM バッファ（`4,096` stereo frames）
- `audio_out` (`/dev/snd/pcmC0D0p`): 最小 `ALSA` PCM 再生デバイス（`48 kHz / S16_LE / 2ch / period 512`）

## 3. 実機（Zynq）移行時の留意点
- `vfpga_top.v` の `delay_mem [0:16383]`（`32-bit × 16K = 64 KiB`）は `(* ram_style = "block" *)` 指定かつ非同期リセット無しの同期リード／ライト専用ブロックとして記述しており、Vivado Block RAM（SDP BRAM 36Kb × 16 相当）に推論されます。DSP データパスは Stage 1（Drive / LPF / Bitcrusher / BRAM リードアドレス）と Stage 2（RAW フォワーディング付き Delay ミックス / Master Gain / Bypass）の 2 段パイプライン構成とし、タイミング収束性を確保しています。`RESET_DSP` は `dly_count` / `dly_wr_ptr` / パイプライン有効フラグの 1 サイクル優先クリア（同時に `s_axis_tready=0`）で実現しているため、実機合成時もクリア FSM 不要です。
- 内蔵 Sine オシレータは 64 エントリ 1/4 周期 LUT（実効 256 エントリ・補間なし）を 32-bit 位相アキュムレータで駆動しているため、`k × 256 × f0 ± f0` の折り返し位置に位相打ち切りスプリアス（約 `-60〜-68 dBFS`）が生じます。
- 映像プレビューについて、外部 MP4 の `<video>` 再生は `sl-media-pane` 内で音声ミュートとし、`SRC_RD_POS`（SHM 実測値）から後段バッファ遅延（`ALSA` + `AudioWorklet`）のみを差し引いた実再生位置に `avOffsetMs`（`±1000 ms`）を加えた基準で同期表示します。`HDMI Output` は `main.c` が出力するリアルタイム処理後波形（`/tmp/hdmi_output.bmp`）を表示します（F-BB コアへの独自画像アップロード API 追加を避け、隔離原則を維持）。
