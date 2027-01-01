# 01_audio_dsp_studio

`SoundLab-FBB` のメインシナリオです。48 kHz / S16_LE / ステレオ 2ch の音声ストリームを PG021 AXI DMA + `u-dma-buf` 経由で `vfpga_top.v` の固定小数点 DSP 回路へ投入し、最小 `ALSA`（`/dev/snd/pcmC0D0p`）経由で再生・検証します。

## バッチ検証項目（6 項目・ビット完全一致）
1. `Non-destructive BYPASS`: 全エフェクト最大設定でも原音とビット完全一致
2. `Drive / Saturation`: Hard Clip / Soft Knee 飽和特性のビット完全一致
3. `1-pole fixed-point LPF`: ステップ／インパルス応答のビット完全一致
4. `Bitcrusher`: `6-bit` 量子化 + `hold=5` ダウンサンプルのビット完全一致
5. `Delay + RESET_DSP`: `len=128, fb=160, mix=128` 応答と 1 サイクルクリア確認
6. `Built-in Synth (4 waves) + ALSA + ZERO_VIOLATIONS`: 4 波形生成・`ALSA` 送出・`[UDMABUF_CACHE_VIOLATION]` 0 件確認

## 実行方法
```bash
# バッチ実行
./run.sh

# 対話ラボ起動
fbb lab ./plugins/SoundLab-FBB/scenario/01_audio_dsp_studio
```

### 対話ラボの使い方
1. ブラウザで `http://localhost:8080` を開きます。
2. `HDMI Output Preview` の **`Audio: OFF`** をクリックして **`Audio: ON`** にします。
3. **`SoundLab DSP Rack`** で波形・周波数・プリセット（`Verify` 6 種 / `Color` 4 種）・エフェクトノブを操作して音と変化を確認します。
4. **`SoundLab Media Deck`** で **`Load Media (MP4/MP3/WAV)`** または評価用テスト信号（**`Noise`** / **`Sweep`** / **`Impulse`** / **`Demo Arp`**）を読み込み、**`Play`** で外部入力 DMA モードへ自動切替します。
5. **`SoundLab Scope & Spectrum`** で **`Hold Ref`** による適用前後の波形・FFT 比較や **`Sync:Audio` / `Sync:Live`** 切替・二重バッファ監視を確認します。
6. **`SoundLab Sweep & Bode`** で **`Bode (LPF)`**・**`Filter Sweep`**・**`SQNR / THD`** の自動定量計測を実行します（計測後は元レジスタへ自動復元）。
7. **`SoundLab AI Analyzer`** でテレメトリ・トレース確認、`Copy MD` / `Copy JSON`、およびローカル Ollama による自由入力解析を行います。
