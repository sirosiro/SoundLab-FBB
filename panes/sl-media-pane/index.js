// @intent:responsibility SoundLab-FBB Media & Test Signal Deck DPPA pane (MP4/WebM/MOV/MP3/M4A/WAV loader, evaluation test signals Noise/Sweep/Impulse/Arp, audio_src ring monitor, Time-Travel Read-Only interlock)
export const minApiVersion = 1;

const SAMPLE_RATE = 48000;
const SRC_RING_FRAMES = 16384; // 64 KiB stereo S16_LE (audio_src)
const CHUNK_FRAMES = 4096;     // 16 KiB = 85.3 ms per HTTP POST (~12 req/s)
const HIGH_WATER_FRAMES = 14336; // ~298 ms lookahead inside 16,384-frame ring buffer
const FLAG_SRC_SELECT = 1 << 0;
const FLAG_EXT_PAUSE = 1 << 3;
const REG_SRC_RD_POS_OFF = 0x34;

async function readLiveRdPos(fallback = 0) {
  try {
    const res = await fetch(`/api/shm/read?deviceName=dsp_ctrl0&offset=${REG_SRC_RD_POS_OFF}&length=4`, {
      cache: 'no-store',
    });
    if (!res.ok) return fallback >>> 0;
    const buf = await res.arrayBuffer();
    if (buf.byteLength < 4) return fallback >>> 0;
    return new DataView(buf).getUint32(0, true) >>> 0;
  } catch {
    return fallback >>> 0;
  }
}

function readU32(regMap, name, fallback = 0) {
  const entry = regMap && regMap[name];
  if (!entry) return fallback;
  const raw = typeof entry.decimal === 'number' ? entry.decimal : parseInt(entry.value || '0', 16);
  if (Number.isNaN(raw)) return fallback;
  return raw >>> 0;
}

function sanitizeMediaState(raw) {
  const n = Number(raw?.avOffsetMs);
  if (!Number.isFinite(n)) return { avOffsetMs: 0 };
  const clamped = Math.max(-1000, Math.min(1000, Math.round(n)));
  return { avOffsetMs: clamped };
}

function uint8ToBase64(bytes) {
  let binary = '';
  const step = 0x4000;
  for (let i = 0; i < bytes.length; i += step) {
    const sub = bytes.subarray(i, Math.min(i + step, bytes.length));
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

async function writeShmBytes(deviceName, offset, uint8Arr) {
  const res = await fetch('/api/shm/write', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceName,
      offset,
      data: uint8ToBase64(uint8Arr),
    }),
  });
  if (!res.ok) {
    throw new Error(`/api/shm/write failed: HTTP ${res.status}`);
  }
}

function interleaveToS16(audioBuffer) {
  const total = audioBuffer.length;
  const lCh = audioBuffer.getChannelData(0);
  const rCh = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : lCh;
  const pcm = new Int16Array(total * 2);
  for (let i = 0; i < total; i++) {
    const l = Math.max(-1, Math.min(1, lCh[i]));
    const r = Math.max(-1, Math.min(1, rCh[i]));
    pcm[i * 2] = Math.round(l * 32767);
    pcm[i * 2 + 1] = Math.round(r * 32767);
  }
  return pcm;
}

function makeDemoArpPcm(seconds = 8) {
  const total = SAMPLE_RATE * seconds;
  const pcm = new Int16Array(total * 2);
  const notes = [220, 261.63, 329.63, 440, 392, 329.63, 261.63, 196];
  const stepFrames = SAMPLE_RATE / 4; // 120 BPM 8th notes
  let phL = 0;
  let phR = 0;
  for (let i = 0; i < total; i++) {
    const step = Math.floor(i / stepFrames);
    const local = i % stepFrames;
    const freq = notes[step % notes.length];
    const env = Math.exp(-local / (SAMPLE_RATE * 0.14));
    phL += freq / SAMPLE_RATE;
    phR += (freq * 1.004) / SAMPLE_RATE;
    const sawL = ((phL % 1) * 2 - 1) * 0.55;
    const sawR = ((phR % 1) * 2 - 1) * 0.55;
    const sub = Math.sin(2 * Math.PI * (freq * 0.5) * i / SAMPLE_RATE) * 0.35;
    pcm[i * 2] = Math.round((sawL + sub) * env * 22000);
    pcm[i * 2 + 1] = Math.round((sawR + sub) * env * 22000);
  }
  return pcm;
}

// Deterministic seeded LCG white noise (-16000..+16000) for reproducible LPF FFT evaluation
function makeWhiteNoisePcm(seconds = 4) {
  const total = SAMPLE_RATE * seconds;
  const pcm = new Int16Array(total * 2);
  let seedL = 0x12345678;
  let seedR = 0x9E3779B9;
  for (let i = 0; i < total; i++) {
    seedL = (Math.imul(seedL, 1664525) + 1013904223) >>> 0;
    seedR = (Math.imul(seedR, 1664525) + 1013904223) >>> 0;
    const l = ((seedL >>> 16) / 32768.0 - 1.0) * 14000;
    const r = ((seedR >>> 16) / 32768.0 - 1.0) * 14000;
    pcm[i * 2] = Math.round(l);
    pcm[i * 2 + 1] = Math.round(r);
  }
  return pcm;
}

// Logarithmic sine sweep 40 Hz -> 16 kHz for observing LPF cutoff & aliasing across spectrum
function makeLogSweepPcm(seconds = 4, f0 = 40, f1 = 16000) {
  const total = SAMPLE_RATE * seconds;
  const pcm = new Int16Array(total * 2);
  const k = Math.log(f1 / f0);
  let phase = 0;
  for (let i = 0; i < total; i++) {
    const t = i / total;
    const freq = f0 * Math.exp(k * t);
    phase += (2 * Math.PI * freq) / SAMPLE_RATE;
    const fade = Math.min(1, i / 240, (total - 1 - i) / 240);
    const v = Math.round(Math.sin(phase) * 18000 * fade);
    pcm[i * 2] = v;
    pcm[i * 2 + 1] = v;
  }
  return pcm;
}

// Periodic unit impulse (every 0.5 s) for Delay tail & LPF impulse-response inspection
function makeImpulseTrainPcm(seconds = 2) {
  const total = SAMPLE_RATE * seconds;
  const pcm = new Int16Array(total * 2);
  const period = Math.floor(SAMPLE_RATE * 0.5);
  for (let i = 0; i < total; i += period) {
    // 2-sample pulse makes it clearly visible in scope and audible without DC offset
    pcm[i * 2] = 24000;
    pcm[i * 2 + 1] = 24000;
    if (i + 1 < total) {
      pcm[(i + 1) * 2] = -24000;
      pcm[(i + 1) * 2 + 1] = -24000;
    }
  }
  return pcm;
}

export default function SoundLabMediaPane() {
  const React = window.React || window.FBB?.React;
  const { useState, useEffect, useRef } = window.FBB?.hooks || React;
  const dashboard = window.FBB?.useDashboard ? window.FBB.useDashboard() : null;
  const socket = dashboard?.socket;
  const isTimeTravel = Boolean(dashboard?.isTimeTravelActive);
  const audioStats = dashboard?.audioStats || null;
  const brAudio = dashboard?.audioPlayerStats || null;
  const hdmiAudioEnabled = Boolean(dashboard?.hdmiAudioEnabled);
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

  const initialMediaState = sanitizeMediaState(dashboard?.pluginPaneStates?.['sl-media-pane']);
  const [mediaName, setMediaName] = useState('No media / signal loaded');
  const [mediaType, setMediaType] = useState('none'); // 'none' | 'video' | 'audio' | 'signal'
  const [mediaUrl, setMediaUrl] = useState(null);
  const [durationSec, setDurationSec] = useState(0);
  const [cursorSec, setCursorSec] = useState(0);
  const [ringBuffered, setRingBuffered] = useState(0);
  const [avOffsetMs, setAvOffsetMs] = useState(initialMediaState.avOffsetMs);
  const [avSyncInfo, setAvSyncInfo] = useState({ driftMs: 0, latencyMs: 0, priming: false });
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState('');
  const [error, setError] = useState('');

  const pcmRef = useRef(null);
  const totalFramesRef = useRef(0);
  const srcFrameRef = useRef(0);
  const startFrameRef = useRef(0);
  const baseRdPosRef = useRef(0);
  const avOffsetMsRef = useRef(0);
  const lastLiveRdPollRef = useRef(0);
  const liveRdInflightRef = useRef(false);
  const wrPosRef = useRef(0);
  const rdPosRef = useRef(0);
  const flagsRef = useRef(0);
  const playingRef = useRef(false);
  const loopRef = useRef(true);
  const eofPendingRef = useRef(false);
  const eofDrainStartRef = useRef(0);
  const mountedRef = useRef(true);
  const timeTravelRef = useRef(isTimeTravel);
  const audioStatsRef = useRef(audioStats);
  const brAudioRef = useRef(brAudio);
  const audioEnabledRef = useRef(hdmiAudioEnabled);
  const feedingRef = useRef(false);
  const genRef = useRef(0);
  const videoRef = useRef(null);
  const fileInputRef = useRef(null);
  const prevUrlRef = useRef(null);

  useEffect(() => {
    const rd = readU32(dsp, 'SRC_RD_POS', rdPosRef.current);
    const wr = readU32(dsp, 'SRC_WR_POS', wrPosRef.current);
    rdPosRef.current = rd;
    flagsRef.current = readU32(dsp, 'CTRL_FLAGS', flagsRef.current);
    const avail = (wr - rd) | 0;
    setRingBuffered(avail > 0 ? Math.min(SRC_RING_FRAMES, avail) : 0);
  }, [dsp.SRC_RD_POS?.decimal, dsp.SRC_WR_POS?.decimal, dsp.CTRL_FLAGS?.decimal]);

  useEffect(() => { playingRef.current = playing; }, [playing]);
  useEffect(() => {
    loopRef.current = loop;
    if (loop) {
      eofPendingRef.current = false;
      eofDrainStartRef.current = 0;
    }
  }, [loop]);
  useEffect(() => { timeTravelRef.current = isTimeTravel; }, [isTimeTravel]);
  useEffect(() => { audioStatsRef.current = audioStats; }, [audioStats]);
  useEffect(() => { brAudioRef.current = brAudio; }, [brAudio]);
  useEffect(() => { audioEnabledRef.current = hdmiAudioEnabled; }, [hdmiAudioEnabled]);
  useEffect(() => {
    avOffsetMsRef.current = avOffsetMs;
    const v = videoRef.current;
    if (!playingRef.current && v && mediaType === 'video' && totalFramesRef.current > 0) {
      const vDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : totalFramesRef.current / SAMPLE_RATE;
      const targetT = Math.max(0, Math.min(vDur, (srcFrameRef.current / SAMPLE_RATE) + (avOffsetMs / 1000)));
      v.currentTime = targetT;
    }
  }, [avOffsetMs, mediaType]);

  const lastPaneStateRevRef = useRef(dashboard?.paneStateRevision ?? 0);
  const suppressOffsetPublishRef = useRef(false);
  const isOffsetFirstMountRef = useRef(true);

  // Restore avOffsetMs when a saved layout loads or Reset Layout runs
  useEffect(() => {
    const rev = dashboard?.paneStateRevision ?? 0;
    if (rev === lastPaneStateRevRef.current) return;
    lastPaneStateRevRef.current = rev;
    const restored = sanitizeMediaState(dashboard?.pluginPaneStates?.['sl-media-pane']);
    if (restored.avOffsetMs !== avOffsetMsRef.current) {
      suppressOffsetPublishRef.current = true;
      setAvOffsetMs(restored.avOffsetMs);
    }
  }, [dashboard?.paneStateRevision, dashboard?.pluginPaneStates]);

  // Publish avOffsetMs to F-BB generic DPPA layout state (debounced, persisted by Save Layout)
  useEffect(() => {
    if (isOffsetFirstMountRef.current) {
      isOffsetFirstMountRef.current = false;
      return undefined;
    }
    if (suppressOffsetPublishRef.current) {
      suppressOffsetPublishRef.current = false;
      return undefined;
    }
    const updater = dashboard?.updatePluginPaneState;
    if (typeof updater !== 'function') return undefined;
    const timer = setTimeout(() => {
      updater('sl-media-pane', { avOffsetMs });
    }, 80);
    return () => clearTimeout(timer);
  }, [avOffsetMs, dashboard?.updatePluginPaneState]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
      if (prevUrlRef.current) {
        URL.revokeObjectURL(prevUrlRef.current);
        prevUrlRef.current = null;
      }
    };
  }, []);

  const writeRegs = (regObj) => {
    if (timeTravelRef.current) return;
    if (socket && socket.emit) {
      socket.emit('mmio:write', { deviceName: 'dsp_ctrl0', registers: regObj });
    }
  };

  const resetRingAndSeek = async (frameOffset, opts = {}) => {
    if (timeTravelRef.current) return;
    const { pauseExt = false, resetDsp = false } = opts;
    eofPendingRef.current = false;
    eofDrainStartRef.current = 0;
    genRef.current += 1;
    const myGen = genRef.current;
    const clampedFrame = Math.max(0, Math.min(totalFramesRef.current, frameOffset | 0));
    srcFrameRef.current = clampedFrame;
    startFrameRef.current = clampedFrame;
    setCursorSec(clampedFrame / SAMPLE_RATE);
    if (videoRef.current && mediaType === 'video') {
      videoRef.current.playbackRate = 1.0;
      videoRef.current.currentTime = clampedFrame / SAMPLE_RATE;
    }
    setAvSyncInfo({ driftMs: 0, latencyMs: 0, priming: false });
    const patch = {};
    if (pauseExt) {
      const nextFlags = (flagsRef.current | FLAG_EXT_PAUSE) >>> 0;
      flagsRef.current = nextFlags;
      patch.CTRL_FLAGS = nextFlags;
    }
    if (resetDsp) {
      patch.RESET_DSP = 1;
    }
    if (Object.keys(patch).length > 0) writeRegs(patch);

    const liveRd = await readLiveRdPos(rdPosRef.current);
    if (myGen !== genRef.current || timeTravelRef.current) return;
    rdPosRef.current = liveRd;
    baseRdPosRef.current = liveRd;
    wrPosRef.current = liveRd;
    setRingBuffered(0);
    writeRegs({ SRC_WR_POS: liveRd >>> 0 });
  };

  const pauseExternalPlayback = (resetDsp = false) => {
    eofPendingRef.current = false;
    eofDrainStartRef.current = 0;
    playingRef.current = false;
    setPlaying(false);
    genRef.current += 1;
    if (videoRef.current && mediaType === 'video') {
      videoRef.current.playbackRate = 1.0;
      videoRef.current.pause();
    }
    setAvSyncInfo((prev) => ({ ...prev, priming: false }));
    if (timeTravelRef.current) return;
    const nextFlags = (flagsRef.current | FLAG_EXT_PAUSE) >>> 0;
    flagsRef.current = nextFlags;
    const patch = { CTRL_FLAGS: nextFlags };
    if (resetDsp) patch.RESET_DSP = 1;
    writeRegs(patch);
  };

  // Anchor directly on live SRC_RD_POS (read via /api/shm/read) and subtract ONLY
  // downstream buffers AFTER SRC_RD_POS (C-Shim ALSA + Browser AudioWorklet) -> ZERO double-counting.
  const syncVideoToHeardAudio = (liveRd) => {
    const total = totalFramesRef.current;
    if (total <= 0) return;
    const pulled = (liveRd - baseRdPosRef.current) | 0;
    const alsaDelay = Math.max(0, Number(audioStatsRef.current?.buffered_frames ?? audioStatsRef.current?.queued_frames ?? 0));
    const brAvail = audioEnabledRef.current ? Math.max(0, Number(brAudioRef.current?.avail ?? 0)) : 0;
    const downstreamLat = alsaDelay + brAvail;
    const offsetFrames = Math.round((avOffsetMsRef.current / 1000) * SAMPLE_RATE);
    const rawHeard = (pulled >= 0 ? pulled : 0) - downstreamLat + offsetFrames;
    const isPriming = rawHeard < 0;
    let heardFrame;
    if (isPriming) {
      heardFrame = startFrameRef.current;
    } else if (loopRef.current) {
      heardFrame = (startFrameRef.current + rawHeard) % total;
    } else {
      heardFrame = Math.min(total, startFrameRef.current + rawHeard);
    }
    setCursorSec(heardFrame / SAMPLE_RATE);

    const v = videoRef.current;
    if (!v || mediaType !== 'video') {
      return;
    }
    v.muted = true;
    const vDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : total / SAMPLE_RATE;
    const targetT = Math.max(0, Math.min(vDur, heardFrame / SAMPLE_RATE));

    if (isPriming) {
      if (!v.paused) v.pause();
      v.playbackRate = 1.0;
      if (Math.abs(v.currentTime - targetT) > 0.02) {
        v.currentTime = targetT;
      }
      setAvSyncInfo({ driftMs: 0, latencyMs: Math.round(downstreamLat / 48), priming: true });
      return;
    }

    if (v.paused && playingRef.current) {
      v.play().catch(() => { });
    }
    let drift = targetT - v.currentTime;
    if (loopRef.current && vDur > 1) {
      if (drift > vDur / 2) drift -= vDur;
      else if (drift < -vDur / 2) drift += vDur;
    }
    const absDrift = Math.abs(drift);
    if (absDrift > 0.25) {
      v.currentTime = targetT;
      v.playbackRate = 1.0;
    } else if (absDrift > 0.03) {
      // Smooth catch-up avoids keyframe stutter from repeated hard seeks
      v.playbackRate = Math.max(0.85, Math.min(1.15, 1.0 + drift * 1.5));
    } else {
      v.playbackRate = 1.0;
    }
    setAvSyncInfo({
      driftMs: Math.round(drift * 1000),
      latencyMs: Math.round(downstreamLat / 48),
      priming: false,
    });
  };

  // Ring-buffer feeder loop (keeps up to 14,336 frames ahead of main.c SRC_RD_POS)
  useEffect(() => {
    const timer = setInterval(async () => {
      if (!playingRef.current || timeTravelRef.current) return;
      const pcm = pcmRef.current;
      const total = totalFramesRef.current;
      if (!pcm || total === 0) return;

      // Poll exact SRC_RD_POS from SHM (~11 Hz) to avoid 5 Hz stale register double-counting
      const nowMs = Date.now();
      if (!liveRdInflightRef.current && nowMs - lastLiveRdPollRef.current >= 85) {
        const pollGen = genRef.current;
        liveRdInflightRef.current = true;
        lastLiveRdPollRef.current = nowMs;
        readLiveRdPos(rdPosRef.current)
          .then((freshRd) => {
            if (pollGen !== genRef.current || !playingRef.current || timeTravelRef.current) return;
            rdPosRef.current = freshRd;
            syncVideoToHeardAudio(freshRd);
          })
          .finally(() => {
            liveRdInflightRef.current = false;
          });
      }

      const rd = rdPosRef.current >>> 0;
      const buffered = (wrPosRef.current - rd) | 0;
      const clampedBuf = buffered > 0 ? Math.min(SRC_RING_FRAMES, buffered) : 0;
      setRingBuffered(clampedBuf);

      // Drain remaining ring & downstream buffers on Loop: OFF EOF before pausing
      if (eofPendingRef.current) {
        const alsaDelay = Math.max(0, Number(audioStatsRef.current?.buffered_frames ?? audioStatsRef.current?.queued_frames ?? 0));
        const brAvail = audioEnabledRef.current ? Math.max(0, Number(brAudioRef.current?.avail ?? 0)) : 0;
        const timedOut = eofDrainStartRef.current > 0 && (Date.now() - eofDrainStartRef.current) >= 2000;
        if ((buffered < 512 && (alsaDelay + brAvail) <= 256) || timedOut) {
          pauseExternalPlayback(false);
        }
        return;
      }

      if (feedingRef.current || buffered >= HIGH_WATER_FRAMES) {
        return;
      }

      const myGen = genRef.current;
      feedingRef.current = true;
      try {
        const framesToSend = Math.min(CHUNK_FRAMES, HIGH_WATER_FRAMES - Math.max(0, buffered));
        const chunk = new Int16Array(framesToSend * 2);
        let srcPos = srcFrameRef.current;
        let filledFrames = 0;
        let hitEnd = false;
        for (let i = 0; i < framesToSend; i++) {
          if (srcPos >= total) {
            if (loopRef.current) {
              srcPos = 0;
            } else {
              hitEnd = true;
              break;
            }
          }
          chunk[i * 2] = pcm[srcPos * 2];
          chunk[i * 2 + 1] = pcm[srcPos * 2 + 1];
          srcPos++;
          filledFrames++;
        }
        if (timeTravelRef.current || myGen !== genRef.current || !playingRef.current) return;
        const sendFrames = hitEnd
          ? (filledFrames > 0 ? Math.ceil(filledFrames / 512) * 512 : 0)
          : framesToSend;
        if (sendFrames > 0) {
          const bytes = new Uint8Array(chunk.buffer, 0, sendFrames * 4);
          const ringIdx = (wrPosRef.current >>> 0) % SRC_RING_FRAMES;
          const firstFrames = Math.min(sendFrames, SRC_RING_FRAMES - ringIdx);
          const firstBytes = firstFrames * 4;
          await writeShmBytes('audio_src', ringIdx * 4, bytes.subarray(0, firstBytes));
          if (timeTravelRef.current || myGen !== genRef.current || !playingRef.current) return;
          if (firstFrames < sendFrames) {
            await writeShmBytes('audio_src', 0, bytes.subarray(firstBytes));
            if (timeTravelRef.current || myGen !== genRef.current || !playingRef.current) return;
          }
          wrPosRef.current = (wrPosRef.current + sendFrames) >>> 0;
          srcFrameRef.current = srcPos;
          writeRegs({ SRC_WR_POS: wrPosRef.current });
          const nextBuf = (wrPosRef.current - rdPosRef.current) | 0;
          setRingBuffered(nextBuf > 0 ? Math.min(SRC_RING_FRAMES, nextBuf) : 0);
        }
        if (hitEnd) {
          eofPendingRef.current = true;
          eofDrainStartRef.current = Date.now();
        }
      } catch (err) {
        if (myGen === genRef.current) {
          setError(String(err.message || err));
          pauseExternalPlayback(false);
        }
      } finally {
        feedingRef.current = false;
      }
    }, 22);
    return () => clearInterval(timer);
  }, [mediaType]);

  const loadGeneratedSignal = (label, pcm) => {
    if (isTimeTravel) return;
    setError('');
    setWarn('');
    pauseExternalPlayback(true);
    pcmRef.current = pcm;
    totalFramesRef.current = pcm.length / 2;
    if (prevUrlRef.current) { URL.revokeObjectURL(prevUrlRef.current); prevUrlRef.current = null; }
    setMediaUrl(null);
    setMediaType('signal');
    setMediaName(label);
    setDurationSec((pcm.length / 2) / SAMPLE_RATE);
    resetRingAndSeek(0, { pauseExt: true, resetDsp: true });
  };

  const handleFileChange = async (e) => {
    if (isTimeTravel) return;
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setError('');
    setWarn(file.size > 50 * 1024 * 1024 ? `Large file (${(file.size / 1048576).toFixed(1)} MB) — decodeAudioData may use significant RAM.` : '');
    pauseExternalPlayback(true);
    setBusy(true);
    try {
      const arrayBuf = await file.arrayBuffer();
      if (!mountedRef.current) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx({ sampleRate: SAMPLE_RATE });
      let decoded;
      try {
        decoded = await ctx.decodeAudioData(arrayBuf);
      } finally {
        await ctx.close().catch(() => {});
      }
      if (!mountedRef.current) return;
      const pcm = interleaveToS16(decoded);
      pcmRef.current = pcm;
      totalFramesRef.current = decoded.length;
      if (prevUrlRef.current) URL.revokeObjectURL(prevUrlRef.current);
      const isVideo = (file.type && file.type.startsWith('video/')) || /\.(mp4|webm|mov)$/i.test(file.name);
      const objUrl = isVideo ? URL.createObjectURL(file) : null;
      prevUrlRef.current = objUrl;
      setMediaUrl(objUrl);
      setMediaType(isVideo ? 'video' : 'audio');
      setMediaName(`${file.name} (${decoded.duration.toFixed(1)}s, ${decoded.numberOfChannels}ch→2ch @ 48kHz)`);
      setDurationSec(decoded.duration);
      await resetRingAndSeek(0, { pauseExt: true, resetDsp: true });
    } catch (err) {
      if (mountedRef.current) {
        setError(`Decode failed: ${err.message || err}`);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
      e.target.value = '';
    }
  };

  const handlePlayToggle = async () => {
    if (isTimeTravel || !pcmRef.current || totalFramesRef.current === 0) return;
    if (!playingRef.current) {
      eofPendingRef.current = false;
      eofDrainStartRef.current = 0;
      if (srcFrameRef.current >= totalFramesRef.current) {
        srcFrameRef.current = 0;
      }
      genRef.current += 1;
      const myGen = genRef.current;
      const liveRd = await readLiveRdPos(rdPosRef.current);
      if (myGen !== genRef.current || timeTravelRef.current) return;
      rdPosRef.current = liveRd;
      baseRdPosRef.current = liveRd;
      wrPosRef.current = liveRd;
      startFrameRef.current = srcFrameRef.current;
      const nextFlags = ((flagsRef.current | FLAG_SRC_SELECT) & ~FLAG_EXT_PAUSE) >>> 0;
      flagsRef.current = nextFlags;
      writeRegs({ SRC_WR_POS: liveRd >>> 0, CTRL_FLAGS: nextFlags });
      playingRef.current = true;
      setPlaying(true);
      if (videoRef.current && mediaType === 'video') {
        // Keep video paused at startFrame until audio fills downstream buffers (avoids leading video!)
        videoRef.current.muted = true;
        videoRef.current.playbackRate = 1.0;
        videoRef.current.pause();
        videoRef.current.currentTime = srcFrameRef.current / SAMPLE_RATE;
      }
    } else {
      pauseExternalPlayback(false);
    }
  };

  const btnStyle = (active, color = '#a78bfa', disabled = false) => ({
    padding: '4px 8px',
    fontSize: '10px',
    fontWeight: 600,
    borderRadius: '5px',
    border: `1px solid ${active ? color : '#334155'}`,
    background: active ? `${color}28` : '#1e293b',
    color: disabled ? '#475569' : (active ? color : '#e2e8f0'),
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.65 : 1,
  });

  const fmtTime = (s) => {
    const m = Math.floor(s / 60);
    const rem = Math.floor(s % 60);
    return `${m}:${String(rem).padStart(2, '0')}`;
  };

  const ringPct = Math.max(0, Math.min(100, (ringBuffered / SRC_RING_FRAMES) * 100));
  const ringLow = playing && ringBuffered < 2048;

  return React.createElement('div', {
    style: {
      height: '100%', display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px 10px',
      background: '#0f172a', color: '#e2e8f0', fontFamily: 'Inter, system-ui, sans-serif', fontSize: '11px', overflowY: 'auto',
    }
  },
    isTimeTravel && React.createElement('div', {
      style: {
        padding: '4px 8px', borderRadius: '5px',
        background: '#0c4a6e55', border: '1px solid #38bdf8', color: '#7dd3fc',
        fontSize: '10px', fontWeight: 700, fontFamily: 'monospace', textAlign: 'center',
      }
    }, 'TIME-TRAVEL (READ-ONLY) — DMA feed locked'),

    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
      React.createElement('span', { style: { fontWeight: 700, fontSize: '12px', color: '#a78bfa' } }, 'SoundLab Media & Test Signals'),
      React.createElement('span', { style: { fontSize: '9px', color: '#64748b', fontFamily: 'monospace' } }, '48kHz S16_LE → u-dma-buf')
    ),

    // External file + evaluation test signals
    React.createElement('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
      React.createElement('input', {
        ref: fileInputRef,
        type: 'file',
        accept: '.mp4,.webm,.mov,.mp3,.m4a,.wav,video/*,audio/*',
        onChange: handleFileChange,
        style: { display: 'none' },
      }),
      React.createElement('button', {
        style: btnStyle(false, '#38bdf8', busy || isTimeTravel),
        disabled: busy || isTimeTravel,
        onClick: () => fileInputRef.current && fileInputRef.current.click(),
      }, busy ? 'Decoding...' : 'Load Media (MP4/MP3/WAV)'),
      React.createElement('button', {
        style: btnStyle(false, '#10b981', isTimeTravel),
        disabled: isTimeTravel,
        onClick: () => loadGeneratedSignal('Eval Signal: White Noise (4.0s, seeded LCG, 48kHz)', makeWhiteNoisePcm(4)),
      }, 'Noise'),
      React.createElement('button', {
        style: btnStyle(false, '#22d3ee', isTimeTravel),
        disabled: isTimeTravel,
        onClick: () => loadGeneratedSignal('Eval Signal: Log Sweep 40Hz→16kHz (4.0s, 48kHz)', makeLogSweepPcm(4)),
      }, 'Sweep'),
      React.createElement('button', {
        style: btnStyle(false, '#f59e0b', isTimeTravel),
        disabled: isTimeTravel,
        onClick: () => loadGeneratedSignal('Eval Signal: Impulse Train 0.5s interval (2.0s, 48kHz)', makeImpulseTrainPcm(2)),
      }, 'Impulse'),
      React.createElement('button', {
        style: btnStyle(false, '#94a3b8', isTimeTravel),
        disabled: isTimeTravel,
        onClick: () => loadGeneratedSignal('Built-in Demo Arp Loop (8.0s, 48kHz Stereo)', makeDemoArpPcm(8)),
      }, 'Demo Arp')
    ),

    // Media info + warnings
    React.createElement('div', { style: { fontSize: '10px', color: '#cbd5e1', background: '#1e293b', border: '1px solid #334155', borderRadius: '5px', padding: '5px 7px', wordBreak: 'break-all' } }, mediaName),
    warn && React.createElement('div', { style: { fontSize: '10px', color: '#fbbf24', background: '#451a0322', border: '1px solid #d97706', borderRadius: '4px', padding: '4px 6px' } }, warn),
    error && React.createElement('div', { style: { fontSize: '10px', color: '#f87171', background: '#7f1d1d33', border: '1px solid #ef4444', borderRadius: '4px', padding: '4px 6px' } }, error),

    // Video preview or test-signal placeholder
    React.createElement('div', {
      style: {
        flex: 1, minHeight: '95px', background: '#020617', border: '1px solid #334155',
        borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', position: 'relative',
      }
    },
      mediaType === 'video' && mediaUrl
        ? React.createElement('video', {
          ref: videoRef,
          src: mediaUrl,
          muted: true,
          playsInline: true,
          style: { width: '100%', height: '100%', objectFit: 'contain' },
        })
        : React.createElement('div', { style: { textAlign: 'center', color: '#475569', padding: '10px' } },
          React.createElement('div', { style: { fontSize: '20px', marginBottom: '3px' } }, mediaType === 'none' ? '🧪' : '📡'),
          React.createElement('div', { style: { fontSize: '10px' } }, mediaType === 'none' ? 'Load test signal (Noise / Sweep / Impulse) or MP4/MP3/WAV' : 'Audio test stream → u-dma-buf → RTL DSP → ALSA'),
          React.createElement('div', { style: { fontSize: '9px', color: '#334155', marginTop: '2px' } }, 'Video audio is muted; output plays via AudioWorklet')
        )
    ),

    // audio_src u-dma-buf ring buffer monitor
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
      React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '9px', fontFamily: 'monospace', color: ringLow ? '#fbbf24' : '#94a3b8' } },
        React.createElement('span', null, 'audio_src Ring Buffer (u-dma-buf 64KiB)'),
        React.createElement('span', null, `${ringBuffered} / ${SRC_RING_FRAMES}f (${(ringBuffered / 48).toFixed(0)} ms)`)
      ),
      React.createElement('div', { style: { height: '6px', background: '#1e293b', borderRadius: '3px', overflow: 'hidden', border: '1px solid #334155' } },
        React.createElement('div', { style: { width: `${ringPct}%`, height: '100%', background: ringLow ? '#f59e0b' : '#a78bfa', transition: 'width 120ms linear' } })
      )
    ),

    // Transport bar
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', background: '#1e293b', border: '1px solid #334155', borderRadius: '6px', padding: '6px 8px' } },
      React.createElement('input', {
        type: 'range',
        min: 0,
        max: Math.max(0.1, durationSec),
        step: 0.05,
        value: Math.min(cursorSec, durationSec),
        disabled: isTimeTravel || totalFramesRef.current === 0,
        onChange: (e) => resetRingAndSeek(Number(e.target.value) * SAMPLE_RATE),
        style: { width: '100%', accentColor: '#a78bfa', cursor: (isTimeTravel || totalFramesRef.current === 0) ? 'not-allowed' : 'pointer', margin: 0 },
      }),
      React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' } },
        React.createElement('div', { style: { display: 'flex', gap: '4px' } },
          React.createElement('button', {
            style: btnStyle(playing, '#10b981', isTimeTravel || totalFramesRef.current === 0),
            disabled: isTimeTravel || totalFramesRef.current === 0,
            onClick: handlePlayToggle,
          }, playing ? 'Pause' : 'Play'),
          React.createElement('button', {
            style: btnStyle(false, '#64748b', isTimeTravel || totalFramesRef.current === 0),
            disabled: isTimeTravel || totalFramesRef.current === 0,
            onClick: () => {
              pauseExternalPlayback(true);
              resetRingAndSeek(0, { pauseExt: true, resetDsp: true });
            },
          }, 'Stop'),
          React.createElement('button', {
            style: btnStyle(loop, '#38bdf8'),
            onClick: () => setLoop(!loop),
          }, loop ? 'Loop: ON' : 'Loop: OFF')
        ),
        React.createElement('span', { style: { fontFamily: 'monospace', fontSize: '10px', color: '#cbd5e1', display: 'flex', alignItems: 'center', gap: '6px' } },
          mediaType === 'video' && React.createElement('span', {
            style: {
              fontSize: '9px',
              padding: '1px 4px',
              borderRadius: '3px',
              background: avSyncInfo.priming ? '#f59e0b22' : (Math.abs(avSyncInfo.driftMs) > 80 ? '#ef444422' : '#10b98122'),
              border: `1px solid ${avSyncInfo.priming ? '#f59e0b' : (Math.abs(avSyncInfo.driftMs) > 80 ? '#ef4444' : '#10b981')}`,
              color: avSyncInfo.priming ? '#fbbf24' : (Math.abs(avSyncInfo.driftMs) > 80 ? '#f87171' : '#34d399'),
            }
          }, avSyncInfo.priming ? `A/V PRIMING (${avSyncInfo.latencyMs}ms)` : `A/V Δ:${avSyncInfo.driftMs >= 0 ? '+' : ''}${avSyncInfo.driftMs}ms (lat ${avSyncInfo.latencyMs}ms)`),
          `${fmtTime(cursorSec)} / ${fmtTime(durationSec)}`
        )
      ),
      mediaType === 'video' && React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', fontSize: '9px', fontFamily: 'monospace', color: '#94a3b8' } },
        React.createElement('span', { style: { whiteSpace: 'nowrap', minWidth: '112px' }, title: 'Fine-tune video timing relative to audio (+ms advances video, -ms delays video)' }, `Video Offset: ${avOffsetMs >= 0 ? '+' : ''}${avOffsetMs}ms`),
        React.createElement('button', {
          type: 'button',
          'aria-label': 'Decrease video offset by 1ms',
          title: 'Decrease video offset by 1 ms',
          disabled: avOffsetMs <= -1000,
          style: { ...btnStyle(false, '#64748b', avOffsetMs <= -1000), padding: '1px 6px', fontSize: '10px', lineHeight: '1.1' },
          onClick: () => setAvOffsetMs((v) => Math.max(-1000, v - 1)),
        }, '-'),
        React.createElement('input', {
          type: 'range',
          min: -1000,
          max: 1000,
          step: 1,
          value: avOffsetMs,
          onChange: (e) => setAvOffsetMs(Math.max(-1000, Math.min(1000, Math.round(Number(e.target.value) || 0)))),
          style: { flex: 1, minWidth: '60px', accentColor: '#22d3ee', cursor: 'pointer', margin: 0, height: '12px' },
        }),
        React.createElement('button', {
          type: 'button',
          'aria-label': 'Increase video offset by 1ms',
          title: 'Increase video offset by 1 ms',
          disabled: avOffsetMs >= 1000,
          style: { ...btnStyle(false, '#64748b', avOffsetMs >= 1000), padding: '1px 6px', fontSize: '10px', lineHeight: '1.1' },
          onClick: () => setAvOffsetMs((v) => Math.min(1000, v + 1)),
        }, '+'),
        React.createElement('button', {
          type: 'button',
          style: { ...btnStyle(false, '#64748b'), padding: '1px 5px', fontSize: '9px' },
          onClick: () => setAvOffsetMs(0),
        }, '0ms')
      )
    )
  );
}
