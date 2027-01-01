// @intent:responsibility SoundLab-FBB Automated Filter Characterization DPPA pane (live RTL Bode plot vs float ideal, multi-stage parameter sweep table, fixed-point SQNR/THD/DC metrics, Markdown export, automatic register restore, Time-Travel lock)
export const minApiVersion = 1;

const SAMPLE_RATE = 48000;
const FLAG_SRC_SELECT = 1 << 0;
const FLAG_BYPASS = 1 << 1;
const FLAG_WAVE_GATE = 1 << 2;
const FLAG_EXT_PAUSE = 1 << 3;

const BODE_FREQS = [50, 100, 200, 350, 500, 750, 1000, 1500, 2000, 3000, 4000, 6000, 8000, 12000];
const REG_NAMES = [
  'CTRL_FLAGS', 'OSC_WAVE', 'OSC_FREQ_HZ', 'DRIVE', 'LPF_ALPHA',
  'BITCRUSH_BITS', 'BITCRUSH_HOLD', 'DELAY_SAMPLES', 'DELAY_FEEDBACK',
  'DELAY_MIX', 'MASTER_GAIN', 'SOFT_CLIP',
];

function readU32(regMap, name, fallback = 0) {
  const entry = regMap && regMap[name];
  if (!entry) return fallback;
  const raw = typeof entry.decimal === 'number' ? entry.decimal : parseInt(entry.value || '0', 16);
  if (Number.isNaN(raw)) return fallback;
  return raw >>> 0;
}

function fmt(v, d = 2, fb = '-') {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : fb;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function copyTextSafe(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

// Analytical magnitude response (dB) of 1-pole IIR: y[n] = y[n-1] + a*(x[n] - y[n-1])
function idealOnePoleLpfDb(freqHz, alphaReg) {
  const a = Math.max(1, Math.min(256, alphaReg)) / 256;
  const w = (2 * Math.PI * freqHz) / SAMPLE_RATE;
  const c = 1 - a;
  const re = 1 - c * Math.cos(w);
  const im = c * Math.sin(w);
  const mag = a / Math.sqrt(re * re + im * im);
  return 20 * Math.log10(Math.max(1e-6, mag));
}

function idealOnePoleCutoffHz(alphaReg) {
  const a = Math.max(1, Math.min(256, alphaReg)) / 256;
  if (a >= 0.999) return SAMPLE_RATE / 2;
  return (-Math.log(1 - a) / (2 * Math.PI)) * SAMPLE_RATE;
}

// Pure signal metrics from Float32Array samples [-1..1]
function analyzeBuffer(samples) {
  const n = samples.length;
  if (n < 2) {
    return { rms: 0, rmsDb: -96, peak: 0, dc: 0, crestDb: 0, clips: 0, uniq: 0, repAdj: 0, hfL2: 0, maxJmp: 0 };
  }
  let sum = 0;
  let sumSq = 0;
  let peak = 0;
  let clips = 0;
  let diffSq = 0;
  let rep = 0;
  let maxJmp = 0;
  const seen = new Set();
  for (let i = 0; i < n; i++) {
    const v = samples[i];
    const av = Math.abs(v);
    sum += v;
    sumSq += v * v;
    if (av > peak) peak = av;
    if (av >= 0.999) clips++;
    seen.add(Math.round(v * 32768));
    if (i > 0) {
      const d = v - samples[i - 1];
      const ad = Math.abs(d);
      diffSq += d * d;
      if (ad > maxJmp) maxJmp = ad;
      if (Math.round(v * 32768) === Math.round(samples[i - 1] * 32768)) rep++;
    }
  }
  const dc = sum / n;
  const rms = Math.sqrt(sumSq / n);
  const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -96;
  const crestDb = rms > 1e-6 && peak > 1e-6 ? 20 * Math.log10(peak / rms) : 0;
  const hfL2 = sumSq > 1e-12 ? Math.sqrt((diffSq / Math.max(1, n - 1)) / (sumSq / n)) : 0;
  return {
    rms,
    rmsDb,
    peak,
    dc,
    crestDb,
    clips,
    uniq: seen.size,
    repAdj: rep / Math.max(1, n - 1),
    hfL2,
    maxJmp,
  };
}

// Compute SQNR & THD via 1024-pt Hann-windowed DFT (radix-2 FFT)
function analyzeToneQuality(samples) {
  const N = 1024;
  if (!samples || samples.length < N) return null;
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  const start = samples.length - N;
  for (let i = 0; i < N; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
    re[i] = samples[start + i] * w;
  }
  let j = 0;
  for (let i = 1; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wR = Math.cos(ang);
    const wI = Math.sin(ang);
    for (let i = 0; i < N; i += len) {
      let cr = 1;
      let ci = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const uR = re[i + k];
        const uI = im[i + k];
        const vR = re[i + k + half] * cr - im[i + k + half] * ci;
        const vI = re[i + k + half] * ci + im[i + k + half] * cr;
        re[i + k] = uR + vR;
        im[i + k] = uI + vI;
        re[i + k + half] = uR - vR;
        im[i + k + half] = uI - vI;
        const ncr = cr * wR - ci * wI;
        ci = cr * wI + ci * wR;
        cr = ncr;
      }
    }
  }
  const bins = N >> 1;
  const pwr = new Float64Array(bins);
  let peakBin = 2;
  for (let i = 2; i < bins - 2; i++) {
    pwr[i] = re[i] * re[i] + im[i] * im[i];
    if (pwr[i] > pwr[peakBin]) peakBin = i;
  }
  // Integrate Hann mainlobe (±lobe bins around fundamental, avoiding DC/overlap at <= 100 Hz)
  const lobe = Math.min(2, Math.max(1, Math.floor(peakBin / 2)));
  const visited = new Uint8Array(bins);
  let fundPwr = 0;
  let totalPwr = 0;
  for (let i = 2; i < bins; i++) {
    totalPwr += pwr[i];
    if (Math.abs(i - peakBin) <= lobe) {
      fundPwr += pwr[i];
      visited[i] = 1;
    }
  }
  let harmPwr = 0;
  for (let h = 2; h <= 8; h++) {
    const center = peakBin * h;
    if (center >= bins - 2) break;
    for (let k = -lobe; k <= lobe; k++) {
      const idx = center + k;
      if (idx >= 2 && idx < bins && !visited[idx]) {
        harmPwr += pwr[idx];
        visited[idx] = 1;
      }
    }
  }
  const noiseDistPwr = Math.max(1e-18, totalPwr - fundPwr);
  const sinadDb = fundPwr > 1e-18 ? 10 * Math.log10(fundPwr / noiseDistPwr) : 0;
  const thdRatio = fundPwr > 1e-18 ? Math.sqrt(Math.max(0, harmPwr) / fundPwr) : 0;
  const thdDb = thdRatio > 1e-6 ? 20 * Math.log10(thdRatio) : -120;
  return {
    fundHz: (peakBin * SAMPLE_RATE) / N,
    sinadDb,
    thdPct: thdRatio * 100,
    thdDb,
  };
}

export default function SoundLabSweepPane() {
  const React = window.React || window.FBB?.React;
  const { useState, useEffect, useRef, useCallback } = window.FBB?.hooks || React;
  const dashboard = window.FBB?.useDashboard ? window.FBB.useDashboard() : null;
  const socket = dashboard?.socket;
  const isTimeTravel = Boolean(dashboard?.isTimeTravelActive);
  const lastPcmRef = dashboard?.lastAudioPcmRef;
  const audioPcmCount = dashboard?.audioPcmCount || 0;
  const regsCtx = window.FBB?.useRegisters ? window.FBB.useRegisters() : null;
  const rawRegs = regsCtx?.effectiveRegisters || regsCtx?.registers || dashboard?.registers || [];

  const dsp = {};
  if (Array.isArray(rawRegs)) {
    for (const r of rawRegs) {
      if (r && r.deviceName === 'dsp_ctrl0' && r.name) dsp[r.name] = r;
    }
  } else if (rawRegs && typeof rawRegs === 'object' && rawRegs.dsp_ctrl0) {
    Object.assign(dsp, rawRegs.dsp_ctrl0);
  }

  const [tab, setTab] = useState('bode'); // 'bode' | 'sweep' | 'sqnr'
  const [bodeAlphaMode, setBodeAlphaMode] = useState('current'); // 'current' | '180' | '96' | '48' | '16'
  const [running, setRunning] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [statusLevel, setStatusLevel] = useState('ok'); // 'ok' | 'warn'
  const [bodeResult, setBodeResult] = useState(null);
  const [sweepResult, setSweepResult] = useState(null);
  const [sqnrResult, setSqnrResult] = useState(null);
  const [resizeTick, setResizeTick] = useState(0);

  const dspRef = useRef(dsp);
  const timeTravelRef = useRef(isTimeTravel);
  const runningRef = useRef(false);
  const abortRef = useRef(false);
  const captureRef = useRef(null);
  const bodeWrapRef = useRef(null);
  const bodeCanvasRef = useRef(null);

  useEffect(() => { dspRef.current = dsp; });
  useEffect(() => {
    timeTravelRef.current = isTimeTravel;
    if (isTimeTravel) abortRef.current = true;
  }, [isTimeTravel]);

  // Capture live PCM samples from socket stream (independent of Audio: ON/OFF)
  useEffect(() => {
    const cap = captureRef.current;
    if (!cap || !cap.active) return;
    const pkt = lastPcmRef && lastPcmRef.current;
    if (!pkt || !pkt.left || pkt.left.length === 0) return;
    const L = pkt.left;
    let idx = 0;
    if (cap.skip > 0) {
      const take = Math.min(cap.skip, L.length);
      cap.skip -= take;
      idx += take;
    }
    while (idx < L.length && cap.buf.length < cap.target) {
      cap.buf.push(L[idx++]);
    }
    if (cap.buf.length >= cap.target) {
      cap.active = false;
      const done = cap.resolve;
      const arr = new Float32Array(cap.buf);
      captureRef.current = null;
      done(arr);
    }
  }, [audioPcmCount, lastPcmRef]);

  useEffect(() => {
    return () => {
      abortRef.current = true;
      if (captureRef.current) {
        const res = captureRef.current.resolve;
        captureRef.current = null;
        res(null);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    if (bodeWrapRef.current) ro.observe(bodeWrapRef.current);
    return () => ro.disconnect();
  }, [tab]);

  const snapshotRegs = () => {
    const cur = dspRef.current || {};
    const snap = {};
    for (const name of REG_NAMES) {
      if (cur && cur[name] != null) {
        snap[name] = readU32(cur, name, 0);
      }
    }
    return snap;
  };

  const writeRegs = (obj) => {
    if (!socket || !socket.emit || timeTravelRef.current || !obj || Object.keys(obj).length === 0) return;
    socket.emit('mmio:write', { deviceName: 'dsp_ctrl0', registers: obj });
  };

  const captureWindow = (skipFrames = 10240, collectFrames = 2048, timeoutMs = 1500) => {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (captureRef.current) {
          const buf = captureRef.current.buf;
          captureRef.current = null;
          resolve(buf.length >= 256 ? new Float32Array(buf) : null);
        }
      }, timeoutMs);
      captureRef.current = {
        active: true,
        skip: skipFrames,
        target: collectFrames,
        buf: [],
        resolve: (arr) => {
          clearTimeout(timer);
          resolve(arr);
        },
      };
    });
  };

  const ensureStream = () => {
    if (!socket || !socket.emit) {
      setStatusLevel('warn');
      setStatusMsg('WebSocket disconnected');
      return false;
    }
    if (timeTravelRef.current) {
      setStatusLevel('warn');
      setStatusMsg('Unavailable during Time-Travel');
      return false;
    }
    return true;
  };

  // Mode 1: Bode Plot (LPF frequency response vs exact float 1-pole IIR ideal)
  const runBodeSweep = async () => {
    if (runningRef.current || !ensureStream()) return;
    runningRef.current = true;
    abortRef.current = false;
    setRunning(true);
    setStatusMsg('');
    const saved = snapshotRegs();
    const savedFlags = saved.CTRL_FLAGS ?? FLAG_WAVE_GATE;
    const targetAlpha = bodeAlphaMode === 'current'
      ? Math.max(1, Math.min(256, saved.LPF_ALPHA || 180))
      : Number(bodeAlphaMode);

    try {
      const baseCfg = {
        CTRL_FLAGS: (savedFlags & ~(FLAG_SRC_SELECT | FLAG_BYPASS)) | FLAG_WAVE_GATE,
        OSC_WAVE: 2, // Sine
        DRIVE: 256,
        SOFT_CLIP: 1,
        LPF_ALPHA: targetAlpha,
        BITCRUSH_BITS: 16,
        BITCRUSH_HOLD: 1,
        DELAY_SAMPLES: 1024,
        DELAY_FEEDBACK: 0,
        DELAY_MIX: 0,
        MASTER_GAIN: 256,
        RESET_DSP: 1,
      };
      writeRegs(baseCfg);
      await sleep(80);

      const points = [];
      let refRmsDb = null;
      for (let i = 0; i < BODE_FREQS.length; i++) {
        if (abortRef.current) break;
        const f = BODE_FREQS[i];
        setProgressText(`Bode ${i + 1}/${BODE_FREQS.length} (${f} Hz)`);
        writeRegs({ OSC_FREQ_HZ: f });
        const samples = await captureWindow(11000, 2048, 1600);
        if (!samples) {
          setStatusLevel('warn');
          setStatusMsg('No PCM stream received (check test_bin)');
          break;
        }
        const m = analyzeBuffer(samples);
        const idealDb = idealOnePoleLpfDb(f, targetAlpha);
        if (refRmsDb === null && f <= 100) refRmsDb = m.rmsDb;
        points.push({ f, rawDb: m.rmsDb, idealDb, peak: m.peak });
      }

      if (points.length >= 4) {
        // Normalize measured curve to ideal at the lowest reference point (eliminates constant oscillator amplitude factor)
        const base = points[0];
        const normOffset = base.rawDb - base.idealDb;
        let maxErr = 0;
        let sqSum = 0;
        let estFc = null;
        for (let i = 0; i < points.length; i++) {
          const p = points[i];
          p.measDb = p.rawDb - normOffset;
          p.errDb = p.measDb - p.idealDb;
          const ae = Math.abs(p.errDb);
          if (ae > maxErr) maxErr = ae;
          sqSum += p.errDb * p.errDb;
          if (estFc === null && i > 0 && p.measDb <= -3 && points[i - 1].measDb > -3) {
            const p0 = points[i - 1];
            const ratio = (-3 - p0.measDb) / (p.measDb - p0.measDb);
            estFc = Math.round(p0.f * Math.pow(p.f / p0.f, Math.max(0, Math.min(1, ratio))));
          }
        }
        const rmsErr = Math.sqrt(sqSum / points.length);
        const idealFc = Math.round(idealOnePoleCutoffHz(targetAlpha));
        setBodeResult({
          alpha: targetAlpha,
          points,
          maxErrDb: maxErr,
          rmsErrDb: rmsErr,
          idealFc,
          estFc,
          pass: maxErr <= 1.5,
          ts: new Date().toISOString().slice(11, 19),
        });
        setStatusLevel(maxErr <= 1.5 ? 'ok' : 'warn');
        setStatusMsg(maxErr <= 1.5 ? 'Bode sweep done: matches ideal curve' : `Bode sweep done: max err ${fmt(maxErr, 2)} dB`);
      }
    } finally {
      const restore = { ...saved };
      if (((saved.CTRL_FLAGS ?? 0) & FLAG_EXT_PAUSE) !== 0) restore.RESET_DSP = 1;
      if (Object.keys(restore).length > 0) writeRegs(restore);
      runningRef.current = false;
      setProgressText('');
      setRunning(false);
    }
  };

  // Mode 2: Multi-stage Filter Parameter Sweep Table
  const runFilterSweep = async () => {
    if (runningRef.current || !ensureStream()) return;
    runningRef.current = true;
    abortRef.current = false;
    setRunning(true);
    setStatusMsg('');
    const saved = snapshotRegs();
    const savedFlags = saved.CTRL_FLAGS ?? FLAG_WAVE_GATE;
    const rows = [];

    try {
      const cleanBase = {
        CTRL_FLAGS: (savedFlags & ~(FLAG_SRC_SELECT | FLAG_BYPASS)) | FLAG_WAVE_GATE,
        OSC_WAVE: 2,
        OSC_FREQ_HZ: 220,
        DRIVE: 256,
        SOFT_CLIP: 1,
        LPF_ALPHA: 256,
        BITCRUSH_BITS: 16,
        BITCRUSH_HOLD: 1,
        DELAY_SAMPLES: 1024,
        DELAY_FEEDBACK: 0,
        DELAY_MIX: 0,
        MASTER_GAIN: 220,
        RESET_DSP: 1,
      };

      const tests = [
        { group: 'LPF (Saw)', label: 'alpha=256', patch: { ...cleanBase, OSC_WAVE: 0, LPF_ALPHA: 256 } },
        { group: 'LPF (Saw)', label: 'alpha=128', patch: { ...cleanBase, OSC_WAVE: 0, LPF_ALPHA: 128 } },
        { group: 'LPF (Saw)', label: 'alpha=64',  patch: { ...cleanBase, OSC_WAVE: 0, LPF_ALPHA: 64 } },
        { group: 'LPF (Saw)', label: 'alpha=16',  patch: { ...cleanBase, OSC_WAVE: 0, LPF_ALPHA: 16 } },
        { group: 'Crush Bits', label: '16-bit', patch: { ...cleanBase, BITCRUSH_BITS: 16 } },
        { group: 'Crush Bits', label: '8-bit',  patch: { ...cleanBase, BITCRUSH_BITS: 8 } },
        { group: 'Crush Bits', label: '4-bit',  patch: { ...cleanBase, BITCRUSH_BITS: 4 } },
        { group: 'Crush Hold', label: 'hold=1', patch: { ...cleanBase, BITCRUSH_HOLD: 1 } },
        { group: 'Crush Hold', label: 'hold=4', patch: { ...cleanBase, BITCRUSH_HOLD: 4 } },
        { group: 'Crush Hold', label: 'hold=8', patch: { ...cleanBase, BITCRUSH_HOLD: 8 } },
        { group: 'Drive', label: '1x Soft', patch: { ...cleanBase, DRIVE: 256, SOFT_CLIP: 1 } },
        { group: 'Drive', label: '4x Soft', patch: { ...cleanBase, DRIVE: 1024, SOFT_CLIP: 1 } },
        { group: 'Drive', label: '4x Hard', patch: { ...cleanBase, DRIVE: 1024, SOFT_CLIP: 0 } },
        { group: 'Delay Reset', label: 'Tail Clr', patch: { ...cleanBase, CTRL_FLAGS: cleanBase.CTRL_FLAGS & ~FLAG_WAVE_GATE, DELAY_SAMPLES: 8192, DELAY_FEEDBACK: 200, DELAY_MIX: 256, RESET_DSP: 1 } },
      ];

      for (let i = 0; i < tests.length; i++) {
        if (abortRef.current) break;
        const t = tests[i];
        setProgressText(`Sweep ${i + 1}/${tests.length} (${t.group}: ${t.label})`);
        writeRegs(t.patch);
        const samples = await captureWindow(11000, 2048, 1600);
        if (!samples) {
          setStatusLevel('warn');
          setStatusMsg('No PCM stream received');
          break;
        }
        const m = analyzeBuffer(samples);
        const q = t.group === 'Drive' ? analyzeToneQuality(samples) : null;
        rows.push({
          group: t.group,
          label: t.label,
          rmsDb: m.rmsDb,
          hfL2: m.hfL2,
          uniq: m.uniq,
          repAdj: m.repAdj,
          clips: m.clips,
          thdPct: q ? q.thdPct : null,
          maxJmp: m.maxJmp,
          status: 'OK',
        });
      }

      // Evaluate monotonic / expected assertions
      const byGroup = (g) => rows.filter((r) => r.group === g);
      const lpf = byGroup('LPF (Saw)');
      for (let i = 1; i < lpf.length; i++) {
        lpf[i].status = lpf[i].hfL2 < lpf[i - 1].hfL2 ? 'PASS' : 'WARN';
      }
      if (lpf[0]) lpf[0].status = 'REF';

      const bits = byGroup('Crush Bits');
      for (let i = 1; i < bits.length; i++) {
        bits[i].status = bits[i].uniq < bits[i - 1].uniq ? 'PASS' : 'WARN';
      }
      if (bits[0]) bits[0].status = 'REF';

      const holds = byGroup('Crush Hold');
      holds.forEach((h) => {
        const hv = Number(h.label.split('=')[1]);
        const exp = (hv - 1) / hv;
        h.status = Math.abs(h.repAdj - exp) <= 0.08 ? 'PASS' : 'WARN';
      });

      const drv = byGroup('Drive');
      if (drv.length === 3) {
        drv[0].status = 'REF';
        drv[1].status = drv[1].rmsDb > drv[0].rmsDb ? 'PASS' : 'WARN';
        drv[2].status = drv[2].rmsDb >= drv[1].rmsDb - 0.5 ? 'PASS' : 'WARN';
      }

      const dly = byGroup('Delay Reset');
      dly.forEach((r) => { r.status = r.rmsDb < -70 ? 'PASS' : 'WARN'; });

      const fails = rows.filter((r) => r.status === 'WARN').length;
      setSweepResult({ rows, fails, ts: new Date().toISOString().slice(11, 19) });
      setStatusLevel(fails === 0 ? 'ok' : 'warn');
      setStatusMsg(fails === 0 ? 'All sweep checks PASS' : `${fails} warning(s)`);
    } finally {
      const restore = { ...saved };
      if (((saved.CTRL_FLAGS ?? 0) & FLAG_EXT_PAUSE) !== 0) restore.RESET_DSP = 1;
      if (Object.keys(restore).length > 0) writeRegs(restore);
      runningRef.current = false;
      setProgressText('');
      setRunning(false);
    }
  };

  // Mode 3: Fixed-Point SQNR / THD / DC Snapshot at current register settings
  const runSqnrMeasure = async () => {
    if (runningRef.current || !ensureStream()) return;
    runningRef.current = true;
    abortRef.current = false;
    setRunning(true);
    setStatusMsg('');
    try {
      setProgressText('Measuring 2048 frames...');
      const samples = await captureWindow(2048, 2048, 1600);
      if (!samples) {
        setStatusLevel('warn');
        setStatusMsg('No PCM stream received');
        return;
      }
      const m = analyzeBuffer(samples);
      const q = analyzeToneQuality(samples);
      const snap = snapshotRegs();
      const lpfAlpha = snap.LPF_ALPHA || 256;
      const freq = snap.OSC_FREQ_HZ || 220;
      const drive = (snap.DRIVE || 256) / 256;
      const mgain = (snap.MASTER_GAIN || 256) / 256;
      const idealTonePeak = (16000 / 32768) * drive * mgain * Math.pow(10, idealOnePoleLpfDb(freq, lpfAlpha) / 20);
      const peakErrDb = (m.peak > 1e-6 && idealTonePeak > 1e-6)
        ? 20 * Math.log10(m.peak / Math.min(1, idealTonePeak))
        : null;
      setSqnrResult({
        ts: new Date().toISOString().slice(11, 19),
        metrics: m,
        tone: q,
        regs: snap,
        idealPeak: Math.min(1, idealTonePeak),
        peakErrDb,
      });
      setStatusLevel('ok');
      setStatusMsg('SQNR / THD measurement done');
    } finally {
      runningRef.current = false;
      setProgressText('');
      setRunning(false);
    }
  };

  // Draw Bode Plot canvas (log-X 50Hz..12kHz, Y 0..-36 dB)
  const drawBode = useCallback(() => {
    const c = bodeCanvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = c.getBoundingClientRect();
    const tw = Math.max(10, Math.round(rect.width * dpr));
    const th = Math.max(10, Math.round(rect.height * dpr));
    if (c.width !== tw || c.height !== th) { c.width = tw; c.height = th; }
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, tw, th);

    const padL = 34 * dpr;
    const padR = 14 * dpr;
    const padT = 8 * dpr;
    const padB = 18 * dpr;
    const pw = Math.max(10, tw - padL - padR);
    const ph = Math.max(10, th - padT - padB);
    const fMin = 50;
    const fMax = 12000;
    const dbMax = 3;
    const dbMin = -36;
    const xOf = (f) => padL + (Math.log10(f / fMin) / Math.log10(fMax / fMin)) * pw;
    const yOf = (db) => padT + ((dbMax - Math.max(dbMin, Math.min(dbMax, db))) / (dbMax - dbMin)) * ph;

    ctx.font = `${Math.round(8.5 * dpr)}px monospace`;
    // Y grid (dB)
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const d of [0, -3, -6, -12, -24, -36]) {
      const y = yOf(d);
      ctx.strokeStyle = d === -3 ? '#f59e0b55' : '#1e293b';
      ctx.lineWidth = Math.max(1, dpr);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + pw, y); ctx.stroke();
      ctx.fillStyle = d === -3 ? '#fbbf24' : '#64748b';
      ctx.fillText(`${d}`, padL - 4 * dpr, y);
    }

    // X grid (log Hz)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const x = xOf(f);
      ctx.strokeStyle = '#1e293b';
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
      ctx.fillStyle = '#64748b';
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x, padT + ph + 3 * dpr);
    }

    if (!bodeResult) {
      ctx.fillStyle = '#475569';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `${Math.round(11 * dpr)}px sans-serif`;
      ctx.fillText('Click "Run Bode" to sweep real RTL (50 Hz – 12 kHz)', padL + pw / 2, padT + ph / 2);
      return;
    }

    // Smooth amber dashed ideal float curve
    ctx.save();
    ctx.setLineDash([4 * dpr, 3 * dpr]);
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.6 * dpr;
    ctx.beginPath();
    for (let s = 0; s <= 120; s++) {
      const f = fMin * Math.pow(fMax / fMin, s / 120);
      const y = yOf(idealOnePoleLpfDb(f, bodeResult.alpha));
      const x = xOf(f);
      if (s === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();

    // Live measured RTL curve (solid cyan + dots)
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2 * dpr;
    ctx.beginPath();
    bodeResult.points.forEach((p, i) => {
      const x = xOf(p.f);
      const y = yOf(p.measDb);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    ctx.fillStyle = '#22d3ee';
    bodeResult.points.forEach((p) => {
      ctx.beginPath();
      ctx.arc(xOf(p.f), yOf(p.measDb), 2.8 * dpr, 0, Math.PI * 2);
      ctx.fill();
    });
  }, [bodeResult]);

  useEffect(() => {
    if (tab === 'bode') drawBode();
  }, [tab, bodeResult, resizeTick, drawBode]);

  const handleCopyReport = async () => {
    const lines = ['# SoundLab-FBB Filter Characterization Report', ''];
    if (bodeResult) {
      lines.push(`## Bode Plot (LPF alpha=${bodeResult.alpha}, ${bodeResult.ts})`);
      lines.push(`- Ideal -3dB fc: ~${bodeResult.idealFc} Hz | Measured -3dB fc: ${bodeResult.estFc ? `~${bodeResult.estFc} Hz` : '-'}`);
      lines.push(`- Max |Err|: ${fmt(bodeResult.maxErrDb, 2)} dB | RMS Err: ${fmt(bodeResult.rmsErrDb, 2)} dB | ${bodeResult.pass ? 'PASS' : 'WARN'}`);
      lines.push('| Freq(Hz) | RTL(dB) | Ideal(dB) | Err(dB) |');
      lines.push('|---|---|---|---|');
      bodeResult.points.forEach((p) => lines.push(`| ${p.f} | ${fmt(p.measDb, 2)} | ${fmt(p.idealDb, 2)} | ${fmt(p.errDb, 2)} |`));
      lines.push('');
    }
    if (sweepResult) {
      lines.push(`## Filter Parameter Sweep (${sweepResult.ts}, warns=${sweepResult.fails})`);
      lines.push('| Group | Case | RMS(dB) | HF(L2) | Uniq | RepAdj | Clips | Status |');
      lines.push('|---|---|---|---|---|---|---|---|');
      sweepResult.rows.forEach((r) => lines.push(`| ${r.group} | ${r.label} | ${fmt(r.rmsDb, 1)} | ${fmt(r.hfL2, 3)} | ${r.uniq} | ${Math.round(r.repAdj * 100)}% | ${r.clips} | ${r.status} |`));
      lines.push('');
    }
    if (sqnrResult) {
      lines.push(`## Tone Quality / SQNR (${sqnrResult.ts})`);
      lines.push(`- SINAD/SQNR: ${fmt(sqnrResult.tone?.sinadDb, 2)} dB | THD: ${fmt(sqnrResult.tone?.thdPct, 2)}% (${fmt(sqnrResult.tone?.thdDb, 1)} dB) | Fund: ${fmt(sqnrResult.tone?.fundHz, 1)} Hz`);
      lines.push(`- RMS: ${fmt(sqnrResult.metrics.rmsDb, 2)} dBFS | Peak: ${fmt(sqnrResult.metrics.peak, 4)} | DC: ${fmt(sqnrResult.metrics.dc, 4)} | Clips: ${sqnrResult.metrics.clips}`);
    }
    const ok = await copyTextSafe(lines.join('\n'));
    setStatusLevel(ok ? 'ok' : 'warn');
    setStatusMsg(ok ? 'Report copied' : 'Copy failed');
  };

  const btn = (active, color = '#22d3ee', disabled = false) => ({
    padding: '3px 7px', fontSize: '10px', fontWeight: 600, borderRadius: '4px',
    border: `1px solid ${active ? color : '#334155'}`,
    background: active ? `${color}26` : '#1e293b',
    color: disabled ? '#475569' : (active ? color : '#e2e8f0'),
    cursor: disabled ? 'not-allowed' : 'pointer',
    whiteSpace: 'nowrap',
  });

  const kpi = (k, v, col = '#e2e8f0') =>
    React.createElement('div', { style: { background: '#1e293b', border: '1px solid #334155', borderRadius: '4px', padding: '3px 6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
      React.createElement('span', { style: { fontSize: '9px', color: '#64748b' } }, k),
      React.createElement('span', { style: { fontSize: '10px', fontFamily: 'monospace', color: col } }, v)
    );

  return React.createElement('div', {
    style: {
      height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', gap: '5px', padding: '8px 10px',
      background: '#0f172a', color: '#e2e8f0', fontFamily: 'Inter, system-ui, sans-serif', fontSize: '11px', overflow: 'hidden',
    }
  },
    isTimeTravel && React.createElement('div', {
      style: { padding: '3px 6px', borderRadius: '4px', background: '#0c4a6e55', border: '1px solid #38bdf8', color: '#7dd3fc', fontSize: '9px', fontFamily: 'monospace', textAlign: 'center' }
    }, 'TIME-TRAVEL (READ-ONLY) — Sweep locked'),

    // Header
    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '4px', flexWrap: 'wrap', flexShrink: 0 } },
      React.createElement('span', { style: { fontWeight: 700, fontSize: '12px', color: '#f59e0b' } }, 'SoundLab Sweep & Bode'),
      React.createElement('div', { style: { display: 'flex', gap: '3px', alignItems: 'center', flexWrap: 'wrap' } },
        React.createElement('button', { style: btn(tab === 'bode', '#22d3ee'), onClick: () => setTab('bode') }, 'Bode (LPF)'),
        React.createElement('button', { style: btn(tab === 'sweep', '#10b981'), onClick: () => setTab('sweep') }, 'Filter Sweep'),
        React.createElement('button', { style: btn(tab === 'sqnr', '#a78bfa'), onClick: () => setTab('sqnr') }, 'SQNR / THD'),
        React.createElement('button', { style: btn(false, '#38bdf8', !bodeResult && !sweepResult && !sqnrResult), disabled: !bodeResult && !sweepResult && !sqnrResult, onClick: handleCopyReport }, 'Copy MD')
      )
    ),

    // Control bar
    React.createElement('div', { style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap', flexShrink: 0 } },
      tab === 'bode' && React.createElement('select', {
        value: bodeAlphaMode,
        disabled: running,
        onChange: (e) => setBodeAlphaMode(e.target.value),
        style: { background: '#1e293b', color: '#e2e8f0', border: '1px solid #334155', borderRadius: '4px', fontSize: '10px', padding: '2px 4px' },
      },
        React.createElement('option', { value: 'current' }, 'LPF: Current'),
        React.createElement('option', { value: '180' }, 'alpha=180'),
        React.createElement('option', { value: '96' }, 'alpha=96'),
        React.createElement('option', { value: '48' }, 'alpha=48'),
        React.createElement('option', { value: '16' }, 'alpha=16')
      ),
      running
        ? React.createElement('button', { style: btn(true, '#ef4444'), onClick: () => { abortRef.current = true; } }, `Abort (${progressText})`)
        : React.createElement('button', {
            style: btn(true, tab === 'bode' ? '#22d3ee' : tab === 'sweep' ? '#10b981' : '#a78bfa', isTimeTravel),
            disabled: isTimeTravel,
            onClick: () => { if (tab === 'bode') runBodeSweep(); else if (tab === 'sweep') runFilterSweep(); else runSqnrMeasure(); },
          }, tab === 'bode' ? 'Run Bode' : tab === 'sweep' ? 'Run All Sweeps' : 'Measure SQNR'),
      statusMsg && React.createElement('span', { style: { fontSize: '10px', color: statusLevel === 'warn' ? '#fbbf24' : '#34d399', fontFamily: 'monospace' } }, statusMsg)
    ),

    // Tab 1: Bode Plot
    tab === 'bode' && React.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '4px' } },
      React.createElement('div', { ref: bodeWrapRef, style: { flex: 1, minHeight: '110px', position: 'relative', overflow: 'hidden', borderRadius: '5px', border: '1px solid #334155', background: '#020617' } },
        React.createElement('canvas', { ref: bodeCanvasRef, style: { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' } })
      ),
      React.createElement('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))', gap: '3px', flexShrink: 0 } },
        kpi('α / fc(id)', bodeResult ? `${bodeResult.alpha}/${bodeResult.idealFc}` : '-'),
        kpi('fc(-3dB)', bodeResult ? (bodeResult.estFc ? `~${bodeResult.estFc}Hz` : 'N/A') : '-'),
        kpi('Max |Err|', bodeResult ? `${fmt(bodeResult.maxErrDb, 2)}dB` : '-', bodeResult ? (bodeResult.pass ? '#34d399' : '#fbbf24') : '#e2e8f0'),
        kpi('RMS Err', bodeResult ? `${fmt(bodeResult.rmsErrDb, 2)}dB` : '-')
      ),
      React.createElement('div', { style: { fontSize: '9px', color: '#64748b', display: 'flex', justifyContent: 'space-between', flexShrink: 0 } },
        React.createElement('span', null, 'Cyan: Measured Verilator RTL  |  Amber dashed: Ideal Float 1-pole IIR'),
        React.createElement('span', null, 'Restores rack regs automatically')
      )
    ),

    // Tab 2: Multi-stage Filter Parameter Sweep Table
    tab === 'sweep' && React.createElement('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', border: '1px solid #334155', borderRadius: '5px', background: '#020617' } },
      !sweepResult
        ? React.createElement('div', { style: { padding: '20px', textAlign: 'center', color: '#475569', fontSize: '11px' } }, 'Click "Run All Sweeps" to verify LPF / Bitcrusher / Drive / Delay RESET_DSP on real RTL.')
        : React.createElement('table', { style: { width: '100%', borderCollapse: 'collapse', fontFamily: 'monospace', fontSize: '9px' } },
            React.createElement('thead', null,
              React.createElement('tr', { style: { background: '#1e293b', color: '#94a3b8', position: 'sticky', top: 0 } },
                ['Group', 'Case', 'RMS', 'HF', 'Uniq', 'Rep', 'Clp', 'St'].map((h) =>
                  React.createElement('th', { key: h, style: { padding: '3px 4px', textAlign: 'left', borderBottom: '1px solid #334155', whiteSpace: 'nowrap' } }, h)
                )
              )
            ),
            React.createElement('tbody', null,
              sweepResult.rows.map((r, i) =>
                React.createElement('tr', { key: i, style: { borderBottom: '1px solid #1e293b' } },
                  React.createElement('td', { style: { padding: '2px 4px', color: '#94a3b8', whiteSpace: 'nowrap' } }, r.group),
                  React.createElement('td', { style: { padding: '2px 4px', color: '#e2e8f0', whiteSpace: 'nowrap' } }, r.label),
                  React.createElement('td', { style: { padding: '2px 4px' } }, fmt(r.rmsDb, 1)),
                  React.createElement('td', { style: { padding: '2px 4px' } }, fmt(r.hfL2, 3)),
                  React.createElement('td', { style: { padding: '2px 4px' } }, r.uniq),
                  React.createElement('td', { style: { padding: '2px 4px' } }, `${Math.round(r.repAdj * 100)}%`),
                  React.createElement('td', { style: { padding: '2px 4px' } }, r.clips),
                  React.createElement('td', { style: { padding: '2px 4px', fontWeight: 700, color: r.status === 'PASS' ? '#34d399' : r.status === 'WARN' ? '#fbbf24' : '#38bdf8' } }, r.status)
                )
              )
            )
          )
    ),

    // Tab 3: Fixed-Point SQNR / THD / DC
    tab === 'sqnr' && React.createElement('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' } },
      !sqnrResult
        ? React.createElement('div', { style: { padding: '20px', textAlign: 'center', color: '#475569', fontSize: '11px', border: '1px solid #334155', borderRadius: '5px', background: '#020617' } }, 'Click "Measure SQNR" to capture 2048 steady-state frames from RTL and compute SINAD/SQNR, THD, DC, and gain error.')
        : React.createElement(React.Fragment, null,
            React.createElement('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))', gap: '3px' } },
              kpi('SINAD/SQNR', `${fmt(sqnrResult.tone?.sinadDb, 2)}dB`, (sqnrResult.tone?.sinadDb || 0) >= 40 ? '#34d399' : '#fbbf24'),
              kpi('THD', `${fmt(sqnrResult.tone?.thdPct, 2)}% (${fmt(sqnrResult.tone?.thdDb, 1)}dB)`),
              kpi('Fund', `${fmt(sqnrResult.tone?.fundHz, 1)}Hz`),
              kpi('RMS', `${fmt(sqnrResult.metrics.rmsDb, 2)}dBFS`),
              kpi('Peak/Id*', `${fmt(sqnrResult.metrics.peak, 3)}/${fmt(sqnrResult.idealPeak, 3)}`),
              kpi('PeakErr*', sqnrResult.peakErrDb !== null ? `${fmt(sqnrResult.peakErrDb, 2)}dB` : '-'),
              kpi('DC', fmt(sqnrResult.metrics.dc, 4), Math.abs(sqnrResult.metrics.dc) < 0.02 ? '#34d399' : '#fbbf24'),
              kpi('Crest', `${fmt(sqnrResult.metrics.crestDb, 2)}dB`),
              kpi('Clip/Uniq', `${sqnrResult.metrics.clips}/${sqnrResult.metrics.uniq}`)
            ),
            React.createElement('div', { style: { fontSize: '9px', color: '#64748b' } }, '* Ideal peak assumes dry single-tone path (Delay Mix=0%).')
          )
    )
  );
}
