// @intent:responsibility SoundLab-FBB Scope & Spectrum DPPA pane (on-demand rendering, 1024-pt Hann FFT with Hz/dB axes, Hold Ref comparison curve, IN/OUT telemetry strip, dual C-Shim ALSA + Browser AudioWorklet buffer/underrun bars)
export const minApiVersion = 1;

const SAMPLE_RATE = 48000;
const FFT_N = 1024; // 46.875 Hz/bin resolution @ 48 kHz
const DB_FLOOR = -72;

// Precompute Hann window once (zero alloc in draw path)
const HANN = new Float32Array(FFT_N);
for (let i = 0; i < FFT_N; i++) {
  HANN[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_N - 1)));
}
const HANN_SUM = FFT_N * 0.5;

// Pure-JS radix-2 Cooley-Tukey FFT returning magnitude in dBFS [DB_FLOOR..0]
function computeFftDb(samples) {
  const re = new Float32Array(FFT_N);
  const im = new Float32Array(FFT_N);
  for (let i = 0; i < FFT_N; i++) {
    re[i] = (samples[i] || 0) * HANN[i];
  }
  let j = 0;
  for (let i = 1; i < FFT_N; i++) {
    let bit = FFT_N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= FFT_N; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wLenR = Math.cos(ang);
    const wLenI = Math.sin(ang);
    for (let i = 0; i < FFT_N; i += len) {
      let wr = 1;
      let wi = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const uR = re[i + k];
        const uI = im[i + k];
        const vR = re[i + k + half] * wr - im[i + k + half] * wi;
        const vI = re[i + k + half] * wi + im[i + k + half] * wr;
        re[i + k] = uR + vR;
        im[i + k] = uI + vI;
        re[i + k + half] = uR - vR;
        im[i + k + half] = uI - vI;
        const nwr = wr * wLenR - wi * wLenI;
        wi = wr * wLenI + wi * wLenR;
        wr = nwr;
      }
    }
  }
  const bins = FFT_N >> 1;
  const db = new Float32Array(bins);
  for (let i = 0; i < bins; i++) {
    const scale = i === 0 ? 1 : 2;
    const mag = (Math.sqrt(re[i] * re[i] + im[i] * im[i]) * scale) / HANN_SUM;
    const val = mag > 1e-6 ? 20 * Math.log10(mag) : DB_FLOOR;
    db[i] = Math.max(DB_FLOOR, Math.min(0, val));
  }
  return db;
}

function fmt(v, d = 1) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '-';
}

function sanitizeScopeState(raw) {
  const n = Number(raw?.manualDelayMs);
  if (!Number.isFinite(n)) return { manualDelayMs: 0 };
  const clamped = Math.max(0, Math.min(1000, Math.round(n / 10) * 10));
  return { manualDelayMs: clamped };
}

export default function SoundLabScopePane() {
  const React = window.React || window.FBB?.React;
  const { useState, useEffect, useRef, useCallback } = window.FBB?.hooks || React;
  const dashboard = window.FBB?.useDashboard ? window.FBB.useDashboard() : null;
  const wsTelemetry = window.FBB?.useScenarioTelemetry ? window.FBB.useScenarioTelemetry() : null;
  const tlm = (wsTelemetry && wsTelemetry.schema === 'soundlab-dsp-telemetry/v1') ? wsTelemetry : null;

  const lastPcmRef = dashboard?.lastAudioPcmRef;
  const lastRenderedRef = dashboard?.lastRenderedAudioRef;
  const audioStats = dashboard?.audioStats || null;
  const brAudio = dashboard?.audioPlayerStats || null;
  const audioPcmCount = dashboard?.audioPcmCount || 0;
  const hdmiAudioEnabled = Boolean(dashboard?.hdmiAudioEnabled);
  const hasAlsa = Boolean(dashboard?.hasAlsa);

  const initialScopeState = sanitizeScopeState(dashboard?.pluginPaneStates?.['sl-scope-pane']);
  const [maxFreqKhz, setMaxFreqKhz] = useState(12); // 12 kHz or 24 kHz
  const [syncMode, setSyncMode] = useState('audio'); // 'audio' (DAC tap) | 'live' (raw audio:pcm)
  const [autoDelay, setAutoDelay] = useState(true); // auto-compensate AudioContext outputLatency/getOutputTimestamp
  const [manualDelayMs, setManualDelayMs] = useState(initialScopeState.manualDelayMs); // extra manual visual delay [0..1000 ms]
  const [hasRef, setHasRef] = useState(false);
  const [resizeTick, setResizeTick] = useState(0);

  const lastPaneStateRevRef = useRef(dashboard?.paneStateRevision ?? 0);
  const suppressDelayPublishRef = useRef(false);
  const isDelayFirstMountRef = useRef(true);

  // Restore manualDelayMs when a saved layout loads or Reset Layout runs
  useEffect(() => {
    const rev = dashboard?.paneStateRevision ?? 0;
    if (rev === lastPaneStateRevRef.current) return;
    lastPaneStateRevRef.current = rev;
    const restored = sanitizeScopeState(dashboard?.pluginPaneStates?.['sl-scope-pane']);
    if (restored.manualDelayMs !== manualDelayMsRef.current) {
      suppressDelayPublishRef.current = true;
      setManualDelayMs(restored.manualDelayMs);
    }
  }, [dashboard?.paneStateRevision, dashboard?.pluginPaneStates]);

  // Publish manualDelayMs to F-BB generic DPPA layout state (debounced, persisted by Save Layout)
  useEffect(() => {
    if (isDelayFirstMountRef.current) {
      isDelayFirstMountRef.current = false;
      return undefined;
    }
    if (suppressDelayPublishRef.current) {
      suppressDelayPublishRef.current = false;
      return undefined;
    }
    const updater = dashboard?.updatePluginPaneState;
    if (typeof updater !== 'function') return undefined;
    const timer = setTimeout(() => {
      updater('sl-scope-pane', { manualDelayMs });
    }, 80);
    return () => clearTimeout(timer);
  }, [manualDelayMs, dashboard?.updatePluginPaneState]);

  const useRendered = syncMode === 'audio' && hdmiAudioEnabled && Boolean(lastRenderedRef);

  const waveWrapRef = useRef(null);
  const fftWrapRef = useRef(null);
  const waveCanvasRef = useRef(null);
  const fftCanvasRef = useRef(null);
  const ringLRef = useRef(new Float32Array(FFT_N));
  const ringRRef = useRef(new Float32Array(FFT_N));
  const ringValidRef = useRef(0);
  const tapQueueRef = useRef([]); // bounded FIFO (~2.1s @ ~30Hz) for speaker output-latency compensation
  const lastEnqueuedSeqRef = useRef(0);
  const lastDrawnTapSeqRef = useRef(0);
  const activeTapRef = useRef(null);
  const autoDelayRef = useRef(true);
  const manualDelayMsRef = useRef(0);
  autoDelayRef.current = autoDelay;
  manualDelayMsRef.current = manualDelayMs;
  const lastDbRef = useRef(null);
  const refDbRef = useRef(null);
  const refWaveRef = useRef(null);

  // Append newest PCM chunk into rolling 1024-sample window
  useEffect(() => {
    const pkt = lastPcmRef && lastPcmRef.current;
    if (!pkt || !pkt.left || pkt.left.length === 0) return;
    const L = pkt.left;
    const R = pkt.right || L;
    const n = L.length;
    const rL = ringLRef.current;
    const rR = ringRRef.current;
    if (n >= FFT_N) {
      rL.set(L.subarray(n - FFT_N));
      rR.set(R.subarray(n - FFT_N));
      ringValidRef.current = FFT_N;
    } else {
      rL.copyWithin(0, n);
      rR.copyWithin(0, n);
      rL.set(L, FFT_N - n);
      rR.set(R, FFT_N - n);
      ringValidRef.current = Math.min(FFT_N, ringValidRef.current + n);
    }
  }, [audioPcmCount, lastPcmRef]);

  // Trigger redraw only on container resize (no idle 60 FPS busy-loop)
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    if (waveWrapRef.current) ro.observe(waveWrapRef.current);
    if (fftWrapRef.current) ro.observe(fftWrapRef.current);
    return () => ro.disconnect();
  }, []);

  const drawAll = useCallback(() => {
    const pkt = useRendered ? (activeTapRef.current || (lastRenderedRef && lastRenderedRef.current)) : (lastPcmRef && lastPcmRef.current);
    const dpr = window.devicePixelRatio || 1;

    // 1. Time-domain oscilloscope
    const wc = waveCanvasRef.current;
    if (wc) {
      const rect = wc.getBoundingClientRect();
      const tw = Math.max(10, Math.round(rect.width * dpr));
      const th = Math.max(10, Math.round(rect.height * dpr));
      if (wc.width !== tw || wc.height !== th) { wc.width = tw; wc.height = th; }
      const ctx = wc.getContext('2d');
      ctx.fillStyle = '#020617';
      ctx.fillRect(0, 0, tw, th);
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = Math.max(1, dpr);
      for (let gx = 1; gx < 8; gx++) {
        const x = (tw * gx) / 8;
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, th); ctx.stroke();
      }
      for (let gy = 1; gy < 4; gy++) {
        const y = (th * gy) / 4;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(tw, y); ctx.stroke();
      }
      // Midline label
      ctx.fillStyle = '#475569';
      ctx.font = `${Math.round(9 * dpr)}px monospace`;
      ctx.fillText('0', 4 * dpr, th / 2 - 3 * dpr);
      ctx.fillText('+1.0', 4 * dpr, 11 * dpr);
      ctx.fillText('-1.0', 4 * dpr, th - 4 * dpr);

      const midY = th / 2;
      const amp = th * 0.44;
      // Optional held reference waveform (dashed amber)
      if (refWaveRef.current) {
        const rw = refWaveRef.current;
        ctx.save();
        ctx.setLineDash([4 * dpr, 3 * dpr]);
        ctx.strokeStyle = '#f59e0b88';
        ctx.lineWidth = 1.1 * dpr;
        ctx.beginPath();
        for (let i = 0; i < rw.length; i++) {
          const x = (i / (rw.length - 1)) * tw;
          const y = midY - rw[i] * amp;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }

      if (pkt && pkt.left && pkt.left.length > 32) {
        const L = pkt.left;
        const R = pkt.right || L;
        let start = 0;
        const limit = Math.min(L.length - 128, Math.floor(L.length / 2));
        for (let i = 1; i < limit; i++) {
          if (L[i - 1] <= 0 && L[i] > 0) { start = i; break; }
        }
        const span = Math.min(256, L.length - start);

        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 1.6 * dpr;
        ctx.beginPath();
        for (let i = 0; i < span; i++) {
          const x = (i / (span - 1)) * tw;
          const y = midY - L[start + i] * amp;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();

        ctx.strokeStyle = '#a78bfa99';
        ctx.lineWidth = 1.1 * dpr;
        ctx.beginPath();
        for (let i = 0; i < span; i++) {
          const x = (i / (span - 1)) * tw;
          const y = midY - R[start + i] * amp;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }

    // 2. 1024-pt FFT Spectrum with Hz & dB scale axes
    const fc = fftCanvasRef.current;
    if (fc) {
      const rect = fc.getBoundingClientRect();
      const tw = Math.max(10, Math.round(rect.width * dpr));
      const th = Math.max(10, Math.round(rect.height * dpr));
      if (fc.width !== tw || fc.height !== th) { fc.width = tw; fc.height = th; }
      const ctx = fc.getContext('2d');
      ctx.fillStyle = '#020617';
      ctx.fillRect(0, 0, tw, th);

      const padL = 32 * dpr;
      const padB = 14 * dpr;
      const padT = 5 * dpr;
      const padR = 14 * dpr;
      const pw = Math.max(10, tw - padL - padR);
      const ph = Math.max(10, th - padT - padB);
      const showBins = Math.min(FFT_N >> 1, Math.round((maxFreqKhz * 1000) / (SAMPLE_RATE / FFT_N)));

      // dB horizontal gridlines
      ctx.font = `${Math.round(8.5 * dpr)}px monospace`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (const dbMark of [0, -24, -48, -72]) {
        const y = padT + ((0 - dbMark) / (0 - DB_FLOOR)) * ph;
        ctx.strokeStyle = '#1e293b';
        ctx.lineWidth = Math.max(1, dpr);
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + pw, y); ctx.stroke();
        ctx.fillStyle = '#64748b';
        ctx.fillText(`${dbMark}`, padL - 4 * dpr, y);
      }

      // Hz vertical gridlines
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const ticks = maxFreqKhz === 12 ? [0, 2, 4, 6, 8, 10, 12] : [0, 4, 8, 12, 16, 20, 24];
      for (const khz of ticks) {
        const x = padL + (khz / maxFreqKhz) * pw;
        ctx.strokeStyle = '#1e293b';
        ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
        ctx.fillStyle = '#64748b';
        ctx.fillText(khz === 0 ? '0' : `${khz}k`, x, padT + ph + 2 * dpr);
      }

      // Live FFT curve & bars (DAC tap provides exact 1024-sample window; Live uses rolling ring)
      const fftSrc = useRendered
        ? (pkt && pkt.left && pkt.left.length >= 128 ? pkt.left : null)
        : (ringValidRef.current >= 128 ? ringLRef.current : null);
      if (fftSrc) {
        const db = computeFftDb(fftSrc);
        lastDbRef.current = db;
        const grad = ctx.createLinearGradient(0, padT + ph, 0, padT);
        grad.addColorStop(0, '#0ea5e966');
        grad.addColorStop(0.55, '#10b98188');
        grad.addColorStop(1, '#f59e0baa');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(padL, padT + ph);
        for (let i = 0; i <= showBins && i < db.length; i++) {
          const x = padL + (i / showBins) * pw;
          const y = padT + ((0 - db[i]) / (0 - DB_FLOOR)) * ph;
          ctx.lineTo(x, y);
        }
        ctx.lineTo(padL + pw, padT + ph);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 1.4 * dpr;
        ctx.beginPath();
        for (let i = 0; i <= showBins && i < db.length; i++) {
          const x = padL + (i / showBins) * pw;
          const y = padT + ((0 - db[i]) / (0 - DB_FLOOR)) * ph;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }

      // Held reference spectrum (dashed amber overlay for before/after filter comparison)
      if (refDbRef.current) {
        const rdb = refDbRef.current;
        ctx.save();
        ctx.setLineDash([4 * dpr, 3 * dpr]);
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.4 * dpr;
        ctx.beginPath();
        for (let i = 0; i <= showBins && i < rdb.length; i++) {
          const x = padL + (i / showBins) * pw;
          const y = padT + ((0 - rdb[i]) / (0 - DB_FLOOR)) * ph;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }
    }
  }, [lastPcmRef, lastRenderedRef, useRendered, maxFreqKhz]);

  useEffect(() => {
    if (!useRendered) drawAll();
  }, [audioPcmCount, useRendered, drawAll]);

  useEffect(() => {
    drawAll();
  }, [maxFreqKhz, hasRef, resizeTick, hdmiAudioEnabled, useRendered, autoDelay, manualDelayMs, drawAll]);

  // Poll ref-only AudioWorklet DAC tap (~30 Hz) with bounded delay queue matching speaker output time
  useEffect(() => {
    if (!useRendered) {
      tapQueueRef.current = [];
      lastEnqueuedSeqRef.current = 0;
      lastDrawnTapSeqRef.current = 0;
      activeTapRef.current = null;
      return undefined;
    }
    const MAX_TAP_QUEUE = 64; // ~2.1 s at ~30 Hz tap cadence (covers 0–1000 ms manual delay + output latency)
    const timer = setInterval(() => {
      const q = tapQueueRef.current;
      const incoming = lastRenderedRef && lastRenderedRef.current;
      if (!incoming) {
        if (q.length > 0 || activeTapRef.current) {
          tapQueueRef.current = [];
          lastEnqueuedSeqRef.current = 0;
          lastDrawnTapSeqRef.current = 0;
          activeTapRef.current = null;
          drawAll();
        }
        return;
      }
      if (incoming.seq !== lastEnqueuedSeqRef.current) {
        const last = q.length > 0 ? q[q.length - 1] : null;
        if (last && (incoming.seq < last.seq || (incoming.renderTime > 0 && last.renderTime > 0 && incoming.renderTime < last.renderTime))) {
          q.length = 0;
          lastDrawnTapSeqRef.current = 0;
          activeTapRef.current = null;
        }
        q.push(incoming);
        lastEnqueuedSeqRef.current = incoming.seq;
        if (q.length > MAX_TAP_QUEUE) {
          q.splice(0, q.length - MAX_TAP_QUEUE);
        }
      }
      if (q.length === 0) return;

      const newest = q[q.length - 1];
      const elapsedSec = Math.max(0, Math.min(2.0, (Date.now() - (newest.ts || Date.now())) / 1000));
      const reportedMs = (typeof newest.timestampDeltaMs === 'number' && newest.timestampDeltaMs > 0)
        ? newest.timestampDeltaMs
        : ((newest.baseLatencyMs || 0) + (newest.outputLatencyMs || 0));
      const estNowCtx = (newest.renderTime || 0) + elapsedSec;
      const hasOts = typeof newest.outputContextTime === 'number' && newest.outputContextTime > 0;
      const autoSec = autoDelayRef.current ? (reportedMs / 1000) : 0;
      const manualSec = manualDelayMsRef.current / 1000;
      const targetTime = (autoDelayRef.current && hasOts)
        ? (newest.outputContextTime + elapsedSec - manualSec)
        : (estNowCtx - autoSec - manualSec);

      let chosen = q[0];
      for (let i = q.length - 1; i >= 0; i--) {
        if ((q[i].renderTime || 0) <= targetTime) {
          chosen = q[i];
          break;
        }
      }
      if (chosen && chosen.seq !== lastDrawnTapSeqRef.current) {
        lastDrawnTapSeqRef.current = chosen.seq;
        activeTapRef.current = chosen;
        drawAll();
      }
    }, 30);
    return () => clearInterval(timer);
  }, [useRendered, lastRenderedRef, drawAll]);

  const handleHoldRef = () => {
    if (lastDbRef.current) {
      refDbRef.current = lastDbRef.current.slice();
    }
    const pkt = useRendered ? (activeTapRef.current || (lastRenderedRef && lastRenderedRef.current)) : (lastPcmRef && lastPcmRef.current);
    if (pkt && pkt.left && pkt.left.length > 32) {
      const L = pkt.left;
      let start = 0;
      const limit = Math.min(L.length - 128, Math.floor(L.length / 2));
      for (let i = 1; i < limit; i++) {
        if (L[i - 1] <= 0 && L[i] > 0) { start = i; break; }
      }
      const span = Math.min(256, L.length - start);
      refWaveRef.current = L.slice(start, start + span);
    }
    setHasRef(Boolean(refDbRef.current));
  };

  const handleClearRef = () => {
    refDbRef.current = null;
    refWaveRef.current = null;
    setHasRef(false);
  };

  const alsaBuf = Number(audioStats?.buffered_frames ?? audioStats?.queued_frames ?? 0);
  const alsaXruns = Number(audioStats?.xrun ?? audioStats?.xruns ?? 0);
  const alsaPct = Math.max(0, Math.min(100, (alsaBuf / 4096) * 100));

  const brAvail = Number(brAudio?.avail ?? 0);
  const brUr = Number(brAudio?.underruns ?? 0);
  const brTrim = Number(brAudio?.trims ?? 0);
  const brDrop = Number(brAudio?.drops ?? 0);
  const brHasIssue = brUr > 0 || brTrim > 0 || brDrop > 0;
  const brPct = Math.max(0, Math.min(100, (brAvail / 16384) * 100));

  const baseLatMs = typeof brAudio?.baseLatencyMs === 'number' ? brAudio.baseLatencyMs : null;
  const outLatMs = typeof brAudio?.outputLatencyMs === 'number' ? brAudio.outputLatencyMs : null;
  const deltaLatMs = typeof brAudio?.timestampDeltaMs === 'number' ? brAudio.timestampDeltaMs : null;
  const autoReportedMs = (deltaLatMs !== null && deltaLatMs > 0)
    ? deltaLatMs
    : ((baseLatMs || 0) + (outLatMs || 0));
  const effDelayMs = (autoDelay ? autoReportedMs : 0) + manualDelayMs;

  const pill = (ok, label, warnCol = '#ef4444') =>
    React.createElement('span', {
      style: {
        padding: '1px 5px', borderRadius: '4px', fontSize: '9px', fontFamily: 'monospace',
        border: `1px solid ${ok ? '#10b981' : warnCol}`,
        background: ok ? '#10b98122' : `${warnCol}22`,
        color: ok ? '#34d399' : (warnCol === '#f59e0b' ? '#fbbf24' : '#f87171'),
      }
    }, label);

  const btn = (active, color = '#38bdf8') => ({
    padding: '1px 6px', fontSize: '9px', fontWeight: 600, borderRadius: '4px',
    border: `1px solid ${active ? color : '#334155'}`,
    background: active ? `${color}26` : '#1e293b',
    color: active ? color : '#cbd5e1',
    cursor: 'pointer',
  });

  const inOutText = tlm
    ? (tlm.has_ext_input
      ? `IN→OUT RMS:${fmt(tlm.in?.rms_l_dbfs, 1)}→${fmt(tlm.out?.rms_l_dbfs, 1)}dB  HFx${fmt(tlm.diff?.hf_ratio_change, 2)}  BYP:${tlm.regs?.bypass ? (tlm.diff?.bypass_max_abs_err ?? '-') : 'OFF'}`
      : `OUT RMS:${fmt(tlm.out?.rms_l_dbfs, 1)}dB  PK:${fmt(tlm.out?.peak_l, 2)}  HF:${fmt(tlm.out?.hf_energy_ratio, 3)}  JMP:${fmt(tlm.out?.max_step_jump, 3)}`)
    : 'Telemetry: waiting...';

  return React.createElement('div', {
    style: {
      height: '100%', display: 'flex', flexDirection: 'column', gap: '5px', padding: '8px 10px',
      background: '#0f172a', color: '#e2e8f0', fontFamily: 'Inter, system-ui, sans-serif', fontSize: '11px',
    }
  },
    // Header
    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '4px' } },
      React.createElement('span', { style: { fontWeight: 700, fontSize: '12px', color: '#22d3ee' } }, 'SoundLab Scope & Spectrum'),
      React.createElement('div', { style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' } },
        React.createElement('button', { style: btn(hasRef, '#f59e0b'), onClick: handleHoldRef, title: 'Capture current spectrum & waveform as amber dashed reference' }, hasRef ? 'Update Ref' : 'Hold Ref'),
        hasRef && React.createElement('button', { style: btn(false, '#64748b'), onClick: handleClearRef }, 'Clr Ref'),
        React.createElement('button', {
          style: btn(useRendered, useRendered ? '#10b981' : '#38bdf8'),
          onClick: () => setSyncMode((m) => (m === 'audio' ? 'live' : 'audio')),
          title: 'Audio: exact AudioWorklet DAC output (when Audio: ON) / Live: raw incoming audio:pcm',
        }, useRendered ? 'Sync:Audio' : 'Sync:Live'),
        React.createElement('button', { style: btn(maxFreqKhz === 12), onClick: () => setMaxFreqKhz((k) => (k === 12 ? 24 : 12)) }, `0–${maxFreqKhz}k`),
        pill(hdmiAudioEnabled, hdmiAudioEnabled ? 'AUDIO:ON' : 'AUDIO:OFF', '#475569'),
        pill(alsaXruns === 0, `XRUN:${alsaXruns}`),
        brAudio && pill(!brHasIssue, `BR:${brUr}/${brTrim}`, '#f59e0b'),
        React.createElement('span', { style: { padding: '1px 5px', borderRadius: '4px', fontSize: '9px', fontFamily: 'monospace', border: '1px solid #334155', background: '#1e293b', color: '#cbd5e1' } }, `PKT:${audioPcmCount}`)
      )
    ),

    // Compact IN->OUT / OUT summary bar
    React.createElement('div', {
      style: {
        fontSize: '9px', fontFamily: 'monospace', color: '#94a3b8',
        background: '#1e293b', border: '1px solid #334155', borderRadius: '4px',
        padding: '2px 6px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      }
    }, inOutText),

    // Oscilloscope
    React.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
      React.createElement('div', { style: { fontSize: '9px', color: '#94a3b8', display: 'flex', justifyContent: 'space-between', flexShrink: 0 } },
        React.createElement('span', null, 'WAVEFORM (L: Cyan / R: Purple / Ref: Amber dashed)'),
        React.createElement('span', { style: { fontFamily: 'monospace' } }, hasAlsa ? '48kHz / S16_LE / 2ch' : 'No ALSA')
      ),
      React.createElement('div', { ref: waveWrapRef, style: { flex: 1, minHeight: '56px', position: 'relative', overflow: 'hidden', borderRadius: '5px', border: '1px solid #334155', background: '#020617' } },
        React.createElement('canvas', { ref: waveCanvasRef, style: { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' } })
      )
    ),

    // 1024-pt FFT Spectrum
    React.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
      React.createElement('div', { style: { fontSize: '9px', color: '#94a3b8', display: 'flex', justifyContent: 'space-between', flexShrink: 0 } },
        React.createElement('span', null, `SPECTRUM (1024-pt Hann FFT, 46.9 Hz/bin, 0–${maxFreqKhz} kHz, dBFS)`),
        hasRef && React.createElement('span', { style: { color: '#fbbf24', fontFamily: 'monospace' } }, '--- REF')
      ),
      React.createElement('div', { ref: fftWrapRef, style: { flex: 1, minHeight: '64px', position: 'relative', overflow: 'hidden', borderRadius: '5px', border: '1px solid #334155', background: '#020617' } },
        React.createElement('canvas', { ref: fftCanvasRef, style: { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' } })
      )
    ),

    // Dual buffer health bars (C-Shim ALSA vs Browser AudioWorklet)
    React.createElement('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', flexShrink: 0 } },
      React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '9px', fontFamily: 'monospace', color: alsaXruns ? '#f87171' : '#94a3b8' } },
          React.createElement('span', null, 'C-Shim ALSA'),
          React.createElement('span', null, `${alsaBuf}f (${(alsaBuf / 48).toFixed(1)}ms)`)
        ),
        React.createElement('div', { style: { height: '6px', background: '#1e293b', borderRadius: '3px', overflow: 'hidden', border: '1px solid #334155' } },
          React.createElement('div', { style: { width: `${alsaPct}%`, height: '100%', background: alsaXruns ? '#ef4444' : '#22d3ee', transition: 'width 120ms linear' } })
        )
      ),
      React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '9px', fontFamily: 'monospace', color: brHasIssue ? '#fbbf24' : '#94a3b8' } },
          React.createElement('span', null, `Browser WK (UR:${brUr} TR:${brTrim} DR:${brDrop})`),
          React.createElement('span', null, `${brAvail}f (${(brAvail / 48).toFixed(1)}ms)`)
        ),
        React.createElement('div', { style: { height: '6px', background: '#1e293b', borderRadius: '3px', overflow: 'hidden', border: '1px solid #334155' } },
          React.createElement('div', { style: { width: `${brPct}%`, height: '100%', background: brHasIssue ? '#f59e0b' : '#10b981', transition: 'width 120ms linear' } })
        )
      )
    ),

    // Measured AudioContext post-Worklet output latency & visual delay compensation
    React.createElement('div', {
      style: {
        display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px',
        fontSize: '9px', fontFamily: 'monospace', color: '#94a3b8',
        background: '#1e293b', border: '1px solid #334155', borderRadius: '4px', padding: '2px 6px', flexShrink: 0,
      }
    },
      React.createElement('span', { style: { color: hdmiAudioEnabled ? '#cbd5e1' : '#64748b' } },
        hdmiAudioEnabled
          ? `DAC OUT: base ${fmt(baseLatMs, 1)}ms | out ${fmt(outLatMs, 1)}ms | dT ${fmt(deltaLatMs, 1)}ms | eff ${fmt(effDelayMs, 0)}ms`
          : 'DAC OUT: - (enable AUDIO:ON to measure)'
      ),
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '5px', opacity: useRendered ? 1 : 0.45 } },
        React.createElement('button', {
          style: btn(autoDelay, '#10b981'),
          disabled: !useRendered,
          onClick: () => setAutoDelay((v) => !v),
          title: 'Auto-delay scope using AudioContext.getOutputTimestamp() / baseLatency + outputLatency',
        }, autoDelay ? 'Auto:ON' : 'Auto:OFF'),
        React.createElement('span', null, 'Delay:'),
        React.createElement('input', {
          type: 'range', min: 0, max: 1000, step: 10, value: manualDelayMs,
          disabled: !useRendered,
          onChange: (e) => setManualDelayMs(Number(e.target.value) || 0),
          style: { width: '96px', height: '10px', accentColor: '#10b981', cursor: useRendered ? 'pointer' : 'default' },
          title: 'Additional manual visual delay (0–1000 ms) for unreported OS/speaker latency',
        }),
        React.createElement('span', { style: { minWidth: '42px', textAlign: 'right', color: '#e2e8f0' } }, `+${manualDelayMs}ms`),
        manualDelayMs !== 0 && React.createElement('button', {
          style: btn(false, '#64748b'),
          disabled: !useRendered,
          onClick: () => setManualDelayMs(0),
          title: 'Reset manual visual delay to 0 ms',
        }, '0')
      )
    )
  );
}
