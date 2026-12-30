// @intent:responsibility SoundLab-FBB Media Deck DPPA pane (Day-1 MP4/WebM/MOV/MP3/M4A/WAV loader via decodeAudioData(48kHz), ring buffer feeder to audio_src u-dma-buf, synced video preview)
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
    phR += (freq * 1.004) / SAMPLE_RATE; // gentle stereo chorus
    const sawL = ((phL % 1) * 2 - 1) * 0.55;
    const sawR = ((phR % 1) * 2 - 1) * 0.55;
    const sub = Math.sin(2 * Math.PI * (freq * 0.5) * i / SAMPLE_RATE) * 0.35;
    pcm[i * 2] = Math.round((sawL + sub) * env * 22000);
    pcm[i * 2 + 1] = Math.round((sawR + sub) * env * 22000);
  }
  return pcm;
}

export default function SoundLabMediaPane() {
  const React = window.React || window.FBB?.React;
  const { useState, useEffect, useRef } = window.FBB?.hooks || React;
  const dashboard = window.FBB?.useDashboard ? window.FBB.useDashboard() : null;
  const socket = dashboard?.socket;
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

  const [mediaName, setMediaName] = useState('No media loaded');
  const [mediaType, setMediaType] = useState('none'); // 'none' | 'video' | 'audio' | 'demo'
  const [mediaUrl, setMediaUrl] = useState(null);
  const [durationSec, setDurationSec] = useState(0);
  const [cursorSec, setCursorSec] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState('');
  const [error, setError] = useState('');

  const pcmRef = useRef(null);
  const totalFramesRef = useRef(0);
  const srcFrameRef = useRef(0);
  const wrPosRef = useRef(0);
  const rdPosRef = useRef(0);
  const flagsRef = useRef(0);
  const playingRef = useRef(false);
  const loopRef = useRef(true);
  const feedingRef = useRef(false);
  const genRef = useRef(0);
  const videoRef = useRef(null);
  const fileInputRef = useRef(null);
  const prevUrlRef = useRef(null);

  useEffect(() => {
    rdPosRef.current = readU32(dsp, 'SRC_RD_POS', rdPosRef.current);
    flagsRef.current = readU32(dsp, 'CTRL_FLAGS', flagsRef.current);
  }, [dsp.SRC_RD_POS?.decimal, dsp.CTRL_FLAGS?.decimal]);

  useEffect(() => { playingRef.current = playing; }, [playing]);
  useEffect(() => { loopRef.current = loop; }, [loop]);

  useEffect(() => {
    return () => {
      if (prevUrlRef.current) URL.revokeObjectURL(prevUrlRef.current);
    };
  }, []);

  const writeRegs = (regObj) => {
    if (socket && socket.emit) {
      socket.emit('mmio:write', { deviceName: 'dsp_ctrl0', registers: regObj });
    }
  };

  const resetRingAndSeek = async (frameOffset, opts = {}) => {
    const { pauseExt = false, resetDsp = false } = opts;
    genRef.current += 1;
    const myGen = genRef.current;
    const clampedFrame = Math.max(0, Math.min(totalFramesRef.current, frameOffset | 0));
    srcFrameRef.current = clampedFrame;
    setCursorSec(clampedFrame / SAMPLE_RATE);
    if (videoRef.current && mediaType === 'video') {
      videoRef.current.currentTime = clampedFrame / SAMPLE_RATE;
    }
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
    if (myGen !== genRef.current) return;
    rdPosRef.current = liveRd;
    wrPosRef.current = liveRd;
    writeRegs({ SRC_WR_POS: liveRd >>> 0 });
  };

  const pauseExternalPlayback = (resetDsp = false) => {
    playingRef.current = false;
    setPlaying(false);
    genRef.current += 1;
    if (videoRef.current && mediaType === 'video') videoRef.current.pause();
    const nextFlags = (flagsRef.current | FLAG_EXT_PAUSE) >>> 0;
    flagsRef.current = nextFlags;
    const patch = { CTRL_FLAGS: nextFlags };
    if (resetDsp) patch.RESET_DSP = 1;
    writeRegs(patch);
  };

  // Ring-buffer feeder loop (keeps up to 14,336 frames ahead of main.c SRC_RD_POS)
  useEffect(() => {
    const timer = setInterval(async () => {
      if (!playingRef.current || feedingRef.current) return;
      const pcm = pcmRef.current;
      const total = totalFramesRef.current;
      if (!pcm || total === 0) return;

      const myGen = genRef.current;
      const rd = rdPosRef.current >>> 0;
      const buffered = (wrPosRef.current - rd) | 0;
      if (buffered >= HIGH_WATER_FRAMES) {
        if (videoRef.current && mediaType === 'video') {
          const targetT = Math.max(0, (srcFrameRef.current - buffered) / SAMPLE_RATE);
          if (Math.abs(videoRef.current.currentTime - targetT) > 0.12) {
            videoRef.current.currentTime = targetT;
          }
        }
        return;
      }

      feedingRef.current = true;
      try {
        const framesToSend = Math.min(CHUNK_FRAMES, HIGH_WATER_FRAMES - Math.max(0, buffered));
        const chunk = new Int16Array(framesToSend * 2);
        let srcPos = srcFrameRef.current;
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
        }
        const bytes = new Uint8Array(chunk.buffer);
        const ringIdx = (wrPosRef.current >>> 0) % SRC_RING_FRAMES;
        const firstFrames = Math.min(framesToSend, SRC_RING_FRAMES - ringIdx);
        const firstBytes = firstFrames * 4;
        await writeShmBytes('audio_src', ringIdx * 4, bytes.subarray(0, firstBytes));
        if (myGen !== genRef.current || !playingRef.current) return;
        if (firstFrames < framesToSend) {
          await writeShmBytes('audio_src', 0, bytes.subarray(firstBytes));
          if (myGen !== genRef.current || !playingRef.current) return;
        }
        wrPosRef.current = (wrPosRef.current + framesToSend) >>> 0;
        srcFrameRef.current = srcPos;
        writeRegs({ SRC_WR_POS: wrPosRef.current });
        setCursorSec(srcPos / SAMPLE_RATE);
        if (hitEnd) {
          pauseExternalPlayback(false);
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

  const handleFileChange = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setError('');
    setWarn(file.size > 50 * 1024 * 1024 ? `Large file (${(file.size / 1048576).toFixed(1)} MB) — decodeAudioData may use significant RAM.` : '');
    pauseExternalPlayback(true);
    setBusy(true);
    try {
      const arrayBuf = await file.arrayBuffer();
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx({ sampleRate: SAMPLE_RATE });
      const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
      await ctx.close();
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
      setError(`Decode failed: ${err.message || err}`);
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const handleLoadDemo = () => {
    setError('');
    setWarn('');
    pauseExternalPlayback(true);
    const pcm = makeDemoArpPcm(8);
    pcmRef.current = pcm;
    totalFramesRef.current = pcm.length / 2;
    if (prevUrlRef.current) { URL.revokeObjectURL(prevUrlRef.current); prevUrlRef.current = null; }
    setMediaUrl(null);
    setMediaType('demo');
    setMediaName('Built-in Demo Arp Loop (8.0s, 48kHz Stereo)');
    setDurationSec(8.0);
    resetRingAndSeek(0, { pauseExt: true, resetDsp: true });
  };

  const handlePlayToggle = async () => {
    if (!pcmRef.current || totalFramesRef.current === 0) return;
    if (!playingRef.current) {
      genRef.current += 1;
      const myGen = genRef.current;
      const liveRd = await readLiveRdPos(rdPosRef.current);
      if (myGen !== genRef.current) return;
      rdPosRef.current = liveRd;
      wrPosRef.current = liveRd;
      const nextFlags = ((flagsRef.current | FLAG_SRC_SELECT) & ~FLAG_EXT_PAUSE) >>> 0;
      flagsRef.current = nextFlags;
      writeRegs({ SRC_WR_POS: liveRd >>> 0, CTRL_FLAGS: nextFlags });
      playingRef.current = true;
      setPlaying(true);
      if (videoRef.current && mediaType === 'video') {
        videoRef.current.muted = true; // Audio comes exclusively through FPGA RTL DSP -> ALSA!
        videoRef.current.currentTime = srcFrameRef.current / SAMPLE_RATE;
        videoRef.current.play().catch(() => { });
      }
    } else {
      pauseExternalPlayback(false);
    }
  };

  const btnStyle = (active, color = '#a78bfa') => ({
    padding: '5px 10px',
    fontSize: '11px',
    fontWeight: 600,
    borderRadius: '5px',
    border: `1px solid ${active ? color : '#334155'}`,
    background: active ? `${color}28` : '#1e293b',
    color: active ? color : '#e2e8f0',
    cursor: 'pointer',
  });

  const fmtTime = (s) => {
    const m = Math.floor(s / 60);
    const rem = Math.floor(s % 60);
    return `${m}:${String(rem).padStart(2, '0')}`;
  };

  return React.createElement('div', {
    style: {
      height: '100%', display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px',
      background: '#0f172a', color: '#e2e8f0', fontFamily: 'Inter, system-ui, sans-serif', fontSize: '12px', overflowY: 'auto',
    }
  },
    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
      React.createElement('span', { style: { fontWeight: 700, fontSize: '13px', color: '#a78bfa' } }, 'SoundLab Media Deck'),
      React.createElement('span', { style: { fontSize: '10px', color: '#64748b', fontFamily: 'monospace' } }, '48kHz S16_LE → u-dma-buf')
    ),

    // File controls
    React.createElement('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
      React.createElement('input', {
        ref: fileInputRef,
        type: 'file',
        accept: '.mp4,.webm,.mov,.mp3,.m4a,.wav,video/*,audio/*',
        onChange: handleFileChange,
        style: { display: 'none' },
      }),
      React.createElement('button', {
        style: btnStyle(false, '#38bdf8'),
        disabled: busy,
        onClick: () => fileInputRef.current && fileInputRef.current.click(),
      }, busy ? 'Decoding...' : 'Load Media (MP4/MP3/WAV)'),
      React.createElement('button', {
        style: btnStyle(false, '#10b981'),
        onClick: handleLoadDemo,
      }, 'Load Demo Arp')
    ),

    // Media info + warnings
    React.createElement('div', { style: { fontSize: '11px', color: '#cbd5e1', background: '#1e293b', border: '1px solid #334155', borderRadius: '5px', padding: '6px 8px', wordBreak: 'break-all' } }, mediaName),
    warn && React.createElement('div', { style: { fontSize: '10px', color: '#fbbf24', background: '#451a0322', border: '1px solid #d97706', borderRadius: '4px', padding: '4px 6px' } }, warn),
    error && React.createElement('div', { style: { fontSize: '10px', color: '#f87171', background: '#7f1d1d33', border: '1px solid #ef4444', borderRadius: '4px', padding: '4px 6px' } }, error),

    // Video preview or artwork placeholder
    React.createElement('div', {
      style: {
        flex: 1, minHeight: '130px', background: '#020617', border: '1px solid #334155',
        borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', position: 'relative',
      }
    },
      mediaType === 'video' && mediaUrl
        ? React.createElement('video', {
          ref: videoRef,
          src: mediaUrl,
          muted: true,
          loop,
          playsInline: true,
          style: { width: '100%', height: '100%', objectFit: 'contain' },
        })
        : React.createElement('div', { style: { textAlign: 'center', color: '#475569', padding: '12px' } },
          React.createElement('div', { style: { fontSize: '26px', marginBottom: '4px' } }, mediaType === 'none' ? '🎵' : '🎧'),
          React.createElement('div', { style: { fontSize: '11px' } }, mediaType === 'none' ? 'Load MP4/MP3/WAV or click Load Demo Arp' : 'Audio-only stream active → FPGA RTL DSP → ALSA'),
          React.createElement('div', { style: { fontSize: '10px', color: '#334155', marginTop: '3px' } }, 'Video audio is muted; output plays via AudioWorklet')
        )
    ),

    // Transport bar
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', background: '#1e293b', border: '1px solid #334155', borderRadius: '6px', padding: '8px' } },
      React.createElement('input', {
        type: 'range',
        min: 0,
        max: Math.max(0.1, durationSec),
        step: 0.05,
        value: Math.min(cursorSec, durationSec),
        disabled: totalFramesRef.current === 0,
        onChange: (e) => resetRingAndSeek(Number(e.target.value) * SAMPLE_RATE),
        style: { width: '100%', accentColor: '#a78bfa', cursor: 'pointer', margin: 0 },
      }),
      React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' } },
        React.createElement('div', { style: { display: 'flex', gap: '6px' } },
          React.createElement('button', {
            style: btnStyle(playing, '#10b981'),
            disabled: totalFramesRef.current === 0,
            onClick: handlePlayToggle,
          }, playing ? 'Pause' : 'Play'),
          React.createElement('button', {
            style: btnStyle(false, '#64748b'),
            disabled: totalFramesRef.current === 0,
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
        React.createElement('span', { style: { fontFamily: 'monospace', fontSize: '11px', color: '#cbd5e1' } }, `${fmtTime(cursorSec)} / ${fmtTime(durationSec)}`)
      )
    )
  );
}
