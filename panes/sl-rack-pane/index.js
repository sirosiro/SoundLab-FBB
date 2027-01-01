// @intent:responsibility SoundLab-FBB Audio DSP Rack DPPA pane (SRC_SELECT, EXT_PAUSE, Bypass, Gate, Oscillator 20-4000Hz, raw register display, single-stage verification & color presets, Time-Travel Read-Only interlock)
export const minApiVersion = 1;

const FLAG_SRC_SELECT = 1 << 0;
const FLAG_BYPASS = 1 << 1;
const FLAG_WAVE_GATE = 1 << 2;
const FLAG_EXT_PAUSE = 1 << 3;

const WAVES = ['Saw', 'Square', 'Sine', 'Triangle'];
const TEST_FREQS = [
  { label: '100Hz', hz: 100 },
  { label: '220Hz', hz: 220 },
  { label: '440Hz', hz: 440 },
  { label: '1kHz', hz: 1000 },
  { label: '2kHz', hz: 2000 },
  { label: '4kHz', hz: 4000 },
];

const VERIFY_PRESETS = [
  {
    name: 'Clean',
    regs: { DRIVE: 256, LPF_ALPHA: 256, BITCRUSH_BITS: 16, BITCRUSH_HOLD: 1, DELAY_SAMPLES: 1024, DELAY_FEEDBACK: 0, DELAY_MIX: 0, MASTER_GAIN: 200, SOFT_CLIP: 1 },
  },
  {
    name: 'LPF Only',
    regs: { DRIVE: 256, LPF_ALPHA: 64, BITCRUSH_BITS: 16, BITCRUSH_HOLD: 1, DELAY_SAMPLES: 1024, DELAY_FEEDBACK: 0, DELAY_MIX: 0, MASTER_GAIN: 200, SOFT_CLIP: 1 },
  },
  {
    name: 'Hard Clip',
    regs: { DRIVE: 1024, LPF_ALPHA: 256, BITCRUSH_BITS: 16, BITCRUSH_HOLD: 1, DELAY_SAMPLES: 1024, DELAY_FEEDBACK: 0, DELAY_MIX: 0, MASTER_GAIN: 180, SOFT_CLIP: 0 },
  },
  {
    name: 'Soft Clip',
    regs: { DRIVE: 1024, LPF_ALPHA: 256, BITCRUSH_BITS: 16, BITCRUSH_HOLD: 1, DELAY_SAMPLES: 1024, DELAY_FEEDBACK: 0, DELAY_MIX: 0, MASTER_GAIN: 180, SOFT_CLIP: 1 },
  },
  {
    name: 'Bitcrush',
    regs: { DRIVE: 256, LPF_ALPHA: 256, BITCRUSH_BITS: 6, BITCRUSH_HOLD: 5, DELAY_SAMPLES: 1024, DELAY_FEEDBACK: 0, DELAY_MIX: 0, MASTER_GAIN: 200, SOFT_CLIP: 1 },
  },
  {
    name: 'Delay Only',
    regs: { DRIVE: 256, LPF_ALPHA: 256, BITCRUSH_BITS: 16, BITCRUSH_HOLD: 1, DELAY_SAMPLES: 8192, DELAY_FEEDBACK: 128, DELAY_MIX: 128, MASTER_GAIN: 190, SOFT_CLIP: 1 },
  },
];

const COLOR_PRESETS = [
  {
    name: 'Warm Tape',
    regs: { DRIVE: 460, LPF_ALPHA: 132, BITCRUSH_BITS: 16, BITCRUSH_HOLD: 1, DELAY_SAMPLES: 6000, DELAY_FEEDBACK: 72, DELAY_MIX: 52, MASTER_GAIN: 185, SOFT_CLIP: 1 },
  },
  {
    name: 'Lo-Fi 8-bit',
    regs: { DRIVE: 340, LPF_ALPHA: 110, BITCRUSH_BITS: 6, BITCRUSH_HOLD: 5, DELAY_SAMPLES: 9000, DELAY_FEEDBACK: 110, DELAY_MIX: 80, MASTER_GAIN: 190, SOFT_CLIP: 0 },
  },
  {
    name: 'Dub Echo',
    regs: { DRIVE: 320, LPF_ALPHA: 96, BITCRUSH_BITS: 14, BITCRUSH_HOLD: 1, DELAY_SAMPLES: 14400, DELAY_FEEDBACK: 175, DELAY_MIX: 145, MASTER_GAIN: 185, SOFT_CLIP: 1 },
  },
  {
    name: 'Acid Fuzz',
    regs: { DRIVE: 1400, LPF_ALPHA: 165, BITCRUSH_BITS: 8, BITCRUSH_HOLD: 2, DELAY_SAMPLES: 4800, DELAY_FEEDBACK: 96, DELAY_MIX: 64, MASTER_GAIN: 145, SOFT_CLIP: 0 },
  },
];

function readU32(regMap, name, fallback = 0) {
  const entry = regMap && regMap[name];
  if (!entry) return fallback;
  const raw = typeof entry.decimal === 'number' ? entry.decimal : parseInt(entry.value || '0', 16);
  if (Number.isNaN(raw)) return fallback;
  return raw >>> 0;
}

function hex(v, width = 2) {
  return `0x${((v | 0) >>> 0).toString(16).toUpperCase().padStart(width, '0')}`;
}

function matchesPreset(preset, cur) {
  const r = preset.regs;
  return (
    cur.DRIVE === r.DRIVE &&
    cur.LPF_ALPHA === r.LPF_ALPHA &&
    cur.BITCRUSH_BITS === r.BITCRUSH_BITS &&
    cur.BITCRUSH_HOLD === r.BITCRUSH_HOLD &&
    cur.DELAY_SAMPLES === r.DELAY_SAMPLES &&
    cur.DELAY_FEEDBACK === r.DELAY_FEEDBACK &&
    cur.DELAY_MIX === r.DELAY_MIX &&
    cur.MASTER_GAIN === r.MASTER_GAIN &&
    cur.SOFT_CLIP === r.SOFT_CLIP
  );
}

export default function SoundLabRackPane() {
  const React = window.React || window.FBB?.React;
  const { useState, useEffect, useRef } = window.FBB?.hooks || React;
  const dashboard = window.FBB?.useDashboard ? window.FBB.useDashboard() : null;
  const socket = dashboard?.socket;
  const isTimeTravel = Boolean(dashboard?.isTimeTravelActive);
  const regsCtx = window.FBB?.useRegisters ? window.FBB.useRegisters() : null;
  const rawRegs = regsCtx?.effectiveRegisters || regsCtx?.registers || dashboard?.registers || [];

  const dsp = {};
  if (Array.isArray(rawRegs)) {
    for (const r of rawRegs) {
      if (r && r.deviceName === 'dsp_ctrl0' && r.name) {
        dsp[r.name] = r;
      }
    }
  } else if (rawRegs && typeof rawRegs === 'object' && rawRegs.dsp_ctrl0) {
    Object.assign(dsp, rawRegs.dsp_ctrl0);
  }

  const [flags, setFlags] = useState(FLAG_WAVE_GATE);
  const flagsRef = useRef(FLAG_WAVE_GATE);
  const [wave, setWave] = useState(2);
  const [freq, setFreq] = useState(220);
  const [drive, setDrive] = useState(256);
  const [softClip, setSoftClip] = useState(1);
  const [lpf, setLpf] = useState(180);
  const [bcBits, setBcBits] = useState(16);
  const [bcHold, setBcHold] = useState(1);
  const [dlySamples, setDlySamples] = useState(8192);
  const [dlyFb, setDlyFb] = useState(96);
  const [dlyMix, setDlyMix] = useState(64);
  const [masterGain, setMasterGain] = useState(180);

  useEffect(() => { flagsRef.current = flags; }, [flags]);

  const dspSyncKey = [
    'CTRL_FLAGS', 'OSC_WAVE', 'OSC_FREQ_HZ', 'DRIVE', 'SOFT_CLIP', 'LPF_ALPHA',
    'BITCRUSH_BITS', 'BITCRUSH_HOLD', 'DELAY_SAMPLES', 'DELAY_FEEDBACK', 'DELAY_MIX', 'MASTER_GAIN',
  ].map((k) => `${dsp[k]?.decimal ?? ''}:${dsp[k]?.value ?? ''}`).join('|');

  useEffect(() => {
    if (!dsp || Object.keys(dsp).length === 0) return;
    const nextFlags = readU32(dsp, 'CTRL_FLAGS', FLAG_WAVE_GATE);
    flagsRef.current = nextFlags;
    setFlags(nextFlags);
    setWave(readU32(dsp, 'OSC_WAVE', 2) & 3);
    setFreq(readU32(dsp, 'OSC_FREQ_HZ', 220));
    setDrive(readU32(dsp, 'DRIVE', 256));
    setSoftClip(readU32(dsp, 'SOFT_CLIP', 1) & 1);
    setLpf(readU32(dsp, 'LPF_ALPHA', 180));
    setBcBits(readU32(dsp, 'BITCRUSH_BITS', 16));
    setBcHold(readU32(dsp, 'BITCRUSH_HOLD', 1));
    setDlySamples(readU32(dsp, 'DELAY_SAMPLES', 8192));
    setDlyFb(readU32(dsp, 'DELAY_FEEDBACK', 96));
    setDlyMix(readU32(dsp, 'DELAY_MIX', 64));
    setMasterGain(readU32(dsp, 'MASTER_GAIN', 180));
  }, [dspSyncKey]);

  const writeRegs = (regObj) => {
    if (isTimeTravel) return;
    if (!socket || !socket.emit) return;
    socket.emit('mmio:write', { deviceName: 'dsp_ctrl0', registers: regObj });
  };
  const writeReg = (name, val) => writeRegs({ [name]: (val | 0) >>> 0 });

  const isExtSrc = (flags & FLAG_SRC_SELECT) !== 0;
  const isBypass = (flags & FLAG_BYPASS) !== 0;
  const isGate = (flags & FLAG_WAVE_GATE) !== 0;
  const isExtPaused = (flags & FLAG_EXT_PAUSE) !== 0;
  const framesOut = readU32(dsp, 'FRAMES_OUT', 0);
  const xrunCnt = readU32(dsp, 'XRUN_CNT', 0);
  const playState = readU32(dsp, 'PLAY_STATE', 0);

  const toggleFlag = (mask) => {
    if (isTimeTravel) return;
    // Always preserve unrelated bits (e.g. FLAG_EXT_PAUSE)
    const next = (flagsRef.current ^ mask) >>> 0;
    flagsRef.current = next;
    setFlags(next);
    writeReg('CTRL_FLAGS', next);
  };

  const applyPreset = (preset) => {
    if (isTimeTravel) return;
    const r = preset.regs;
    setDrive(r.DRIVE); setSoftClip(r.SOFT_CLIP); setLpf(r.LPF_ALPHA);
    setBcBits(r.BITCRUSH_BITS); setBcHold(r.BITCRUSH_HOLD);
    setDlySamples(r.DELAY_SAMPLES); setDlyFb(r.DELAY_FEEDBACK); setDlyMix(r.DELAY_MIX);
    setMasterGain(r.MASTER_GAIN);
    writeRegs(r);
  };

  const btn = (active, color = '#22d3ee', disabled = false) => ({
    padding: '3px 7px',
    fontSize: '10px',
    fontWeight: 600,
    borderRadius: '5px',
    border: `1px solid ${active ? color : '#334155'}`,
    background: active ? `${color}26` : '#0f172a',
    color: disabled ? '#475569' : (active ? color : '#94a3b8'),
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.65 : 1,
  });

  const sliderRow = (label, value, min, max, step, display, onChange) =>
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px', marginBottom: '4px' } },
      React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: '#cbd5e1', gap: '6px' } },
        React.createElement('span', null, label),
        React.createElement('span', { style: { fontFamily: 'monospace', color: '#38bdf8', whiteSpace: 'nowrap' } }, display)
      ),
      React.createElement('input', {
        type: 'range',
        min, max, step, value,
        disabled: isTimeTravel,
        onChange: (e) => { if (!isTimeTravel) onChange(Number(e.target.value)); },
        style: { width: '100%', accentColor: '#22d3ee', cursor: isTimeTravel ? 'not-allowed' : 'pointer', margin: 0, height: '14px' }
      })
    );

  const cardStyle = {
    background: '#1e293b',
    border: '1px solid #334155',
    borderRadius: '6px',
    padding: '6px 8px',
    marginBottom: '5px',
  };

  // Approximate -3 dB cutoff of 1-pole IIR y += (alpha/256)*(x-y): fc ≈ (-ln(1 - a)/2pi) * Fs
  const alphaNorm = Math.min(0.996, Math.max(1, lpf) / 256);
  const lpfFcHz = Math.round((-Math.log(1 - alphaNorm) / (2 * Math.PI)) * 48000);
  const dlyMs = (dlySamples / 48).toFixed(1);
  const stateLabel = playState === 2 ? 'EXT MEDIA' : playState === 1 ? 'SYNTH ON' : 'IDLE';
  const stateColor = playState === 2 ? '#a78bfa' : playState === 1 ? '#10b981' : '#64748b';
  const curPresetRegs = {
    DRIVE: drive,
    LPF_ALPHA: lpf,
    BITCRUSH_BITS: bcBits,
    BITCRUSH_HOLD: bcHold,
    DELAY_SAMPLES: dlySamples,
    DELAY_FEEDBACK: dlyFb,
    DELAY_MIX: dlyMix,
    MASTER_GAIN: masterGain,
    SOFT_CLIP: softClip,
  };

  return React.createElement('div', {
    style: {
      height: '100%', overflowY: 'auto', padding: '8px 10px',
      background: '#0f172a', color: '#e2e8f0', fontFamily: 'Inter, system-ui, sans-serif', fontSize: '11px',
    }
  },
    // Time-Travel Read-Only safety interlock banner
    isTimeTravel && React.createElement('div', {
      style: {
        marginBottom: '6px', padding: '4px 8px', borderRadius: '5px',
        background: '#0c4a6e55', border: '1px solid #38bdf8', color: '#7dd3fc',
        fontSize: '10px', fontWeight: 700, fontFamily: 'monospace', textAlign: 'center',
      }
    }, 'TIME-TRAVEL (READ-ONLY) — Register writes locked'),

    // Header & status pills
    React.createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px', gap: '4px', flexWrap: 'wrap' } },
      React.createElement('div', { style: { fontWeight: 700, fontSize: '12px', color: '#38bdf8' } }, 'SoundLab DSP Rack'),
      React.createElement('div', { style: { display: 'flex', gap: '4px', fontSize: '9px', fontFamily: 'monospace', flexWrap: 'wrap' } },
        React.createElement('span', { style: { padding: '1px 5px', borderRadius: '4px', background: `${stateColor}22`, border: `1px solid ${stateColor}`, color: stateColor } }, stateLabel),
        React.createElement('span', { style: { padding: '1px 5px', borderRadius: '4px', background: '#1e293b', border: '1px solid #334155', color: '#94a3b8' }, title: 'CTRL_FLAGS @ 0x00' }, `FLG:${hex(flags)}`),
        isExtSrc && isExtPaused && React.createElement('span', { style: { padding: '1px 5px', borderRadius: '4px', background: '#f59e0b22', border: '1px solid #f59e0b', color: '#fbbf24' } }, 'EXT_PAUSE'),
        React.createElement('span', { style: { padding: '1px 5px', borderRadius: '4px', background: '#1e293b', border: '1px solid #334155', color: '#cbd5e1' } }, `F:${framesOut}`),
        React.createElement('span', { style: { padding: '1px 5px', borderRadius: '4px', background: xrunCnt ? '#ef444422' : '#10b98122', border: `1px solid ${xrunCnt ? '#ef4444' : '#10b981'}`, color: xrunCnt ? '#f87171' : '#34d399' } }, `XRUN:${xrunCnt}`)
      )
    ),

    // Source / Bypass / Reset bar
    React.createElement('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap', marginBottom: '6px' } },
      React.createElement('button', {
        disabled: isTimeTravel,
        style: btn(!isExtSrc, '#10b981', isTimeTravel),
        onClick: () => {
          const n = (flagsRef.current & ~FLAG_SRC_SELECT) >>> 0; // preserve EXT_PAUSE bit
          flagsRef.current = n;
          setFlags(n); writeReg('CTRL_FLAGS', n);
        }
      }, 'Built-in Synth'),
      React.createElement('button', {
        disabled: isTimeTravel,
        style: btn(isExtSrc, '#a78bfa', isTimeTravel),
        onClick: () => {
          const n = (flagsRef.current | FLAG_SRC_SELECT) >>> 0; // preserve EXT_PAUSE bit
          flagsRef.current = n;
          setFlags(n); writeReg('CTRL_FLAGS', n);
        }
      }, 'External Media'),
      React.createElement('button', {
        disabled: isTimeTravel,
        style: btn(isBypass, '#f59e0b', isTimeTravel),
        onClick: () => toggleFlag(FLAG_BYPASS)
      }, isBypass ? 'BYPASS: ON' : 'Bypass'),
      React.createElement('button', {
        disabled: isTimeTravel,
        style: btn(false, '#ef4444', isTimeTravel),
        onClick: () => writeReg('RESET_DSP', 1)
      }, 'Reset DSP')
    ),

    // Presets split into Verify (single-stage) and Color; highlight reflects exact register match
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', marginBottom: '6px' } },
      React.createElement('div', { style: { display: 'flex', gap: '3px', flexWrap: 'wrap', alignItems: 'center' } },
        React.createElement('span', { style: { fontSize: '9px', color: '#64748b', width: '36px' } }, 'Verify'),
        VERIFY_PRESETS.map((p) => {
          const isActive = matchesPreset(p, curPresetRegs);
          return React.createElement('button', {
            key: p.name,
            disabled: isTimeTravel,
            'aria-pressed': isActive,
            style: { ...btn(isActive, '#38bdf8', isTimeTravel), padding: '2px 6px', fontSize: '9px' },
            onClick: () => applyPreset(p)
          }, p.name);
        })
      ),
      React.createElement('div', { style: { display: 'flex', gap: '3px', flexWrap: 'wrap', alignItems: 'center' } },
        React.createElement('span', { style: { fontSize: '9px', color: '#64748b', width: '36px' } }, 'Color'),
        COLOR_PRESETS.map((p) => {
          const isActive = matchesPreset(p, curPresetRegs);
          return React.createElement('button', {
            key: p.name,
            disabled: isTimeTravel,
            'aria-pressed': isActive,
            style: { ...btn(isActive, '#a78bfa', isTimeTravel), padding: '2px 6px', fontSize: '9px' },
            onClick: () => applyPreset(p)
          }, p.name);
        })
      )
    ),

    // Oscillator card (20..4000 Hz matching vfpga_top.v)
    React.createElement('div', { style: { ...cardStyle, opacity: isExtSrc ? 0.55 : 1 } },
      React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' } },
        React.createElement('span', { style: { fontWeight: 600, fontSize: '10px', color: '#94a3b8' } }, 'OSCILLATOR (RTL, 0x04/0x08)'),
        React.createElement('button', { disabled: isTimeTravel, style: btn(isGate, '#10b981', isTimeTravel), onClick: () => toggleFlag(FLAG_WAVE_GATE) }, isGate ? 'GATE: ON' : 'GATE: OFF')
      ),
      React.createElement('div', { style: { display: 'flex', gap: '3px', marginBottom: '5px' } },
        WAVES.map((w, idx) => React.createElement('button', {
          key: w,
          disabled: isTimeTravel,
          style: { ...btn(wave === idx, '#38bdf8', isTimeTravel), flex: 1 },
          onClick: () => { setWave(idx); writeReg('OSC_WAVE', idx); }
        }, w))
      ),
      sliderRow('Frequency', freq, 20, 4000, 1, `${freq} Hz (${hex(freq, 4)})`, (v) => { setFreq(v); writeReg('OSC_FREQ_HZ', v); }),
      React.createElement('div', { style: { display: 'flex', gap: '3px', flexWrap: 'wrap' } },
        TEST_FREQS.map((n) => React.createElement('button', {
          key: n.label,
          disabled: isTimeTravel,
          style: { ...btn(freq === n.hz, '#10b981', isTimeTravel), padding: '1px 5px', fontSize: '9px' },
          onClick: () => { setFreq(n.hz); writeReg('OSC_FREQ_HZ', n.hz); }
        }, n.label))
      )
    ),

    // Drive & LPF
    React.createElement('div', { style: cardStyle },
      React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' } },
        React.createElement('span', { style: { fontWeight: 600, fontSize: '10px', color: '#94a3b8' } }, 'DRIVE & LPF (0x0C / 0x10 / 0x2C)'),
        React.createElement('button', {
          disabled: isTimeTravel,
          style: { ...btn(softClip === 1, '#f59e0b', isTimeTravel), padding: '1px 5px', fontSize: '9px' },
          onClick: () => { const n = softClip ? 0 : 1; setSoftClip(n); writeReg('SOFT_CLIP', n); }
        }, softClip ? 'Soft Knee (1)' : 'Hard Clip (0)')
      ),
      sliderRow('Drive Gain', drive, 128, 2048, 8, `${(drive / 256).toFixed(2)}x (Q8:${drive})`, (v) => { setDrive(v); writeReg('DRIVE', v); }),
      sliderRow('LPF Alpha (1-pole IIR)', lpf, 1, 256, 1, lpf === 256 ? `OPEN (256 / ${hex(256)})` : `α=${lpf} (${hex(lpf)}, ~${lpfFcHz}Hz)`, (v) => { setLpf(v); writeReg('LPF_ALPHA', v); })
    ),

    // Bitcrusher
    React.createElement('div', { style: cardStyle },
      React.createElement('div', { style: { fontWeight: 600, fontSize: '10px', color: '#94a3b8', marginBottom: '4px' } }, 'BITCRUSHER (0x14 / 0x18)'),
      sliderRow('Bit Depth', bcBits, 1, 16, 1, `${bcBits} bit (reg=${bcBits})`, (v) => { setBcBits(v); writeReg('BITCRUSH_BITS', v); }),
      sliderRow('Downsample Hold', bcHold, 1, 32, 1, `${bcHold}x (${Math.round(48000 / bcHold)} Hz, reg=${bcHold})`, (v) => { setBcHold(v); writeReg('BITCRUSH_HOLD', v); })
    ),

    // Delay
    React.createElement('div', { style: cardStyle },
      React.createElement('div', { style: { fontWeight: 600, fontSize: '10px', color: '#94a3b8', marginBottom: '4px' } }, 'DELAY / ECHO (0x1C–0x24, 16K BRAM)'),
      sliderRow('Delay Time', dlySamples, 64, 16383, 64, `${dlyMs} ms (${dlySamples}f)`, (v) => { setDlySamples(v); writeReg('DELAY_SAMPLES', v); }),
      sliderRow('Feedback', dlyFb, 0, 230, 2, `${Math.round((dlyFb / 256) * 100)}% (${dlyFb}/256)`, (v) => { setDlyFb(v); writeReg('DELAY_FEEDBACK', v); }),
      sliderRow('Wet / Dry Mix', dlyMix, 0, 256, 2, `${Math.round((dlyMix / 256) * 100)}% (${dlyMix}/256)`, (v) => { setDlyMix(v); writeReg('DELAY_MIX', v); })
    ),

    // Output
    React.createElement('div', { style: { ...cardStyle, marginBottom: 0 } },
      React.createElement('div', { style: { fontWeight: 600, fontSize: '10px', color: '#94a3b8', marginBottom: '4px' } }, 'MASTER OUTPUT (0x28)'),
      sliderRow('Master Gain', masterGain, 0, 512, 4, `${Math.round((masterGain / 256) * 100)}% (Q8:${masterGain})`, (v) => { setMasterGain(v); writeReg('MASTER_GAIN', v); })
    )
  );
}
