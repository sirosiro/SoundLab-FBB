// @intent:responsibility SoundLab-FBB Scope & Spectrum DPPA pane (real-time waveform with zero-crossing trigger, 256-pt radix-2 FFT spectrum, ALSA buffer/XRUN readout)
export const minApiVersion = 1;

const FFT_N = 256;

// Pure-JS radix-2 Cooley-Tukey FFT (zero external deps)
function computeFftMag(samples) {
  const re = new Float32Array(FFT_N);
  const im = new Float32Array(FFT_N);
  for (let i = 0; i < FFT_N; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_N - 1)));
    re[i] = (samples[i] || 0) * w;
  }
  // Bit reversal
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
  const mag = new Float32Array(bins);
  for (let i = 0; i < bins; i++) {
    const m = Math.sqrt(re[i] * re[i] + im[i] * im[i]) / (FFT_N * 0.25);
    mag[i] = Math.max(0, Math.min(1, Math.log10(1 + m * 9)));
  }
  return mag;
}

export default function SoundLabScopePane() {
  const React = window.React || window.FBB?.React;
  const { useEffect, useRef } = window.FBB?.hooks || React;
  const dashboard = window.FBB?.useDashboard ? window.FBB.useDashboard() : null;
  const lastPcmRef = dashboard?.lastAudioPcmRef;
  const audioStats = dashboard?.audioStats || null;
  const audioPcmCount = dashboard?.audioPcmCount || 0;
  const hdmiAudioEnabled = Boolean(dashboard?.hdmiAudioEnabled);
  const hasAlsa = Boolean(dashboard?.hasAlsa);

  const waveCanvasRef = useRef(null);
  const fftCanvasRef = useRef(null);

  useEffect(() => {
    let rafId = 0;
    const draw = () => {
      const pkt = lastPcmRef && lastPcmRef.current;
      // Time-domain oscilloscope
      const wc = waveCanvasRef.current;
      if (wc) {
        const dpr = window.devicePixelRatio || 1;
        const rect = wc.getBoundingClientRect();
        const tw = Math.max(10, Math.round(rect.width * dpr));
        const th = Math.max(10, Math.round(rect.height * dpr));
        if (wc.width !== tw || wc.height !== th) { wc.width = tw; wc.height = th; }
        const ctx = wc.getContext('2d');
        ctx.fillStyle = '#020617';
        ctx.fillRect(0, 0, tw, th);
        // Subtle graticule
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
        if (pkt && pkt.left && pkt.left.length > 32) {
          const L = pkt.left;
          const R = pkt.right || L;
          // Rising zero-crossing trigger
          let start = 0;
          const limit = Math.min(L.length - 128, Math.floor(L.length / 2));
          for (let i = 1; i < limit; i++) {
            if (L[i - 1] <= 0 && L[i] > 0) { start = i; break; }
          }
          const span = Math.min(256, L.length - start);
          const midY = th / 2;
          const amp = th * 0.42;

          ctx.strokeStyle = '#22d3ee';
          ctx.lineWidth = 1.6 * dpr;
          ctx.beginPath();
          for (let i = 0; i < span; i++) {
            const x = (i / (span - 1)) * tw;
            const y = midY - L[start + i] * amp;
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();

          ctx.strokeStyle = '#f59e0b99';
          ctx.lineWidth = 1.2 * dpr;
          ctx.beginPath();
          for (let i = 0; i < span; i++) {
            const x = (i / (span - 1)) * tw;
            const y = midY - R[start + i] * amp;
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      }

      // FFT Spectrum
      const fc = fftCanvasRef.current;
      if (fc) {
        const dpr = window.devicePixelRatio || 1;
        const rect = fc.getBoundingClientRect();
        const tw = Math.max(10, Math.round(rect.width * dpr));
        const th = Math.max(10, Math.round(rect.height * dpr));
        if (fc.width !== tw || fc.height !== th) { fc.width = tw; fc.height = th; }
        const ctx = fc.getContext('2d');
        ctx.fillStyle = '#020617';
        ctx.fillRect(0, 0, tw, th);
        if (pkt && pkt.left && pkt.left.length >= FFT_N) {
          const mag = computeFftMag(pkt.left);
          const showBins = 64; // 0..12 kHz focus
          const bw = tw / showBins;
          const grad = ctx.createLinearGradient(0, th, 0, 0);
          grad.addColorStop(0, '#0ea5e9');
          grad.addColorStop(0.55, '#10b981');
          grad.addColorStop(1, '#f59e0b');
          ctx.fillStyle = grad;
          for (let i = 0; i < showBins; i++) {
            const h = mag[i] * th * 0.92;
            ctx.fillRect(i * bw + dpr, th - h, Math.max(1, bw - dpr * 2), h);
          }
        }
      }

      rafId = requestAnimationFrame(draw);
    };
    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [lastPcmRef]);

  const buffered = Number(audioStats?.buffered_frames ?? audioStats?.queued_frames ?? 0);
  const xruns = Number(audioStats?.xrun ?? audioStats?.xruns ?? 0);
  const bufPct = Math.max(0, Math.min(100, (buffered / 4096) * 100));

  return React.createElement('div', {
    style: {
      height: '100%', display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px',
      background: '#0f172a', color: '#e2e8f0', fontFamily: 'Inter, system-ui, sans-serif', fontSize: '12px',
    }
  },
    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' } },
      React.createElement('span', { style: { fontWeight: 700, fontSize: '13px', color: '#22d3ee' } }, 'SoundLab Scope & Spectrum'),
      React.createElement('div', { style: { display: 'flex', gap: '5px', fontSize: '10px', fontFamily: 'monospace' } },
        React.createElement('span', {
          style: {
            padding: '2px 6px', borderRadius: '4px',
            border: `1px solid ${hdmiAudioEnabled ? '#10b981' : '#475569'}`,
            background: hdmiAudioEnabled ? '#10b98122' : '#1e293b',
            color: hdmiAudioEnabled ? '#34d399' : '#94a3b8',
          }
        }, hdmiAudioEnabled ? 'AUDIO: ON' : 'AUDIO: OFF'),
        React.createElement('span', {
          style: {
            padding: '2px 6px', borderRadius: '4px',
            border: `1px solid ${xruns ? '#ef4444' : '#10b981'}`,
            background: xruns ? '#ef444422' : '#10b98122',
            color: xruns ? '#f87171' : '#34d399',
          }
        }, `XRUN: ${xruns}`),
        React.createElement('span', { style: { padding: '2px 6px', borderRadius: '4px', border: '1px solid #334155', background: '#1e293b', color: '#cbd5e1' } }, `PKT: ${audioPcmCount}`)
      )
    ),

    // Oscilloscope
    React.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
      React.createElement('div', { style: { fontSize: '10px', color: '#94a3b8', display: 'flex', justifyContent: 'space-between', flexShrink: 0 } },
        React.createElement('span', null, 'WAVEFORM (L: Cyan / R: Amber, Zero-Cross Trigger)'),
        React.createElement('span', { style: { fontFamily: 'monospace' } }, hasAlsa ? 'ALSA 48kHz / S16_LE / 2ch' : 'No ALSA')
      ),
      React.createElement('div', { style: { flex: 1, minHeight: '60px', position: 'relative', overflow: 'hidden', borderRadius: '5px', border: '1px solid #334155', background: '#020617' } },
        React.createElement('canvas', { ref: waveCanvasRef, style: { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' } })
      )
    ),

    // FFT Spectrum
    React.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
      React.createElement('div', { style: { fontSize: '10px', color: '#94a3b8', flexShrink: 0 } }, 'SPECTRUM (256-pt Hann FFT, 0–12 kHz)'),
      React.createElement('div', { style: { flex: 1, minHeight: '60px', position: 'relative', overflow: 'hidden', borderRadius: '5px', border: '1px solid #334155', background: '#020617' } },
        React.createElement('canvas', { ref: fftCanvasRef, style: { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' } })
      )
    ),

    // Buffer fill bar
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
      React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '10px', fontFamily: 'monospace', color: '#94a3b8' } },
        React.createElement('span', null, 'ALSA Playback Buffer'),
        React.createElement('span', null, `${buffered} frames (${(buffered / 48).toFixed(1)} ms)`)
      ),
      React.createElement('div', { style: { height: '7px', background: '#1e293b', borderRadius: '4px', overflow: 'hidden', border: '1px solid #334155' } },
        React.createElement('div', { style: { width: `${bufPct}%`, height: '100%', background: xruns ? '#ef4444' : '#22d3ee', transition: 'width 120ms linear' } })
      )
    )
  );
}
