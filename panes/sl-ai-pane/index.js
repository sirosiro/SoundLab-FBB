// @intent:responsibility SoundLab-FBB AI Analyzer & Trace DPPA pane (live DSP telemetry, before/after trace capture, clipboard copy MD/JSON, Export MD, safe React Markdown renderer, free-form local Ollama chat)
export const minApiVersion = 1;

const MAX_TRACE = 60;
const MAX_MESSAGES = 40;
const WAVES = ['Saw', 'Square', 'Sine', 'Triangle'];

function fmt(val, digits = 2, fallback = '-') {
  return typeof val === 'number' && Number.isFinite(val) ? val.toFixed(digits) : fallback;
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
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function cfgSignature(tlm) {
  const r = tlm?.regs;
  if (!r) return '';
  return [
    r.src_select, r.bypass, r.wave_gate, r.ext_pause,
    r.osc_wave, r.osc_freq_hz, r.drive_q8, r.lpf_alpha,
    r.bitcrush_bits, r.bitcrush_hold, r.delay_samples,
    r.delay_feedback, r.delay_mix, r.master_gain_q8, r.soft_clip,
  ].join(':');
}

function compactSnapshot(tlm, tag = 'auto', brAudio = null) {
  const r = tlm.regs || {};
  const o = tlm.out || {};
  const i = tlm.in || {};
  const d = tlm.diff || {};
  const hasExt = Boolean(tlm.has_ext_input);
  const ctrlFlags =
    (r.src_select ? 1 : 0) |
    (r.bypass ? 2 : 0) |
    (r.wave_gate ? 4 : 0) |
    (r.ext_pause ? 8 : 0);
  return {
    ts: new Date().toISOString().slice(11, 23),
    tag,
    play_state: tlm.play_state,
    src: r.src_select ? 'EXT' : `SYNTH(${WAVES[r.osc_wave & 3] || '?'} ${r.osc_freq_hz}Hz)`,
    ctrl_flags_hex: `0x${ctrlFlags.toString(16).toUpperCase().padStart(2, '0')}`,
    ext_pause: Boolean(r.ext_pause),
    bypass: Boolean(r.bypass),
    drive_x: Number(((r.drive_q8 || 0) / 256).toFixed(2)),
    soft_clip: Boolean(r.soft_clip),
    lpf_alpha: r.lpf_alpha,
    bc_bits: r.bitcrush_bits,
    bc_hold: r.bitcrush_hold,
    dly_ms: Number(((r.delay_samples || 0) / 48).toFixed(1)),
    dly_fb_pct: Math.round(((r.delay_feedback || 0) / 256) * 100),
    dly_mix_pct: Math.round(((r.delay_mix || 0) / 256) * 100),
    mgain_pct: Math.round(((r.master_gain_q8 || 0) / 256) * 100),
    xrun: tlm.xrun_cnt || 0,
    alsa_delay_f: tlm.alsa_delay_frames || 0,
    br_buf_f: brAudio ? (brAudio.avail ?? 0) : null,
    br_primed: brAudio ? Boolean(brAudio.primed) : null,
    br_underrun: brAudio ? (brAudio.underruns ?? 0) : null,
    br_trims: brAudio ? (brAudio.trims ?? 0) : null,
    br_drops: brAudio ? (brAudio.drops ?? 0) : null,
    br_base_lat_ms: brAudio ? (brAudio.baseLatencyMs ?? null) : null,
    br_out_lat_ms: brAudio ? (brAudio.outputLatencyMs ?? null) : null,
    br_ts_delta_ms: brAudio ? (brAudio.timestampDeltaMs ?? null) : null,
    src_buf_f: tlm.src_buffered_frames || 0,
    has_ext: hasExt,
    out_peak_l: o.peak_l,
    out_rms_db: o.rms_l_dbfs,
    out_dc_l: o.dc_offset_l,
    out_hf: o.hf_energy_ratio,
    out_max_jmp: o.max_step_jump,
    out_rep_adj: o.repeated_adj_ratio,
    out_est_hz: o.est_freq_hz,
    out_clips: o.clipped_samples,
    out_uniq: o.unique_levels_l,
    // Set input metrics to null when not measured (Built-in Synth mode) to avoid false AI readings
    in_rms_db: hasExt ? i.rms_l_dbfs : null,
    in_hf: hasExt ? i.hf_energy_ratio : null,
    in_uniq: hasExt ? i.unique_levels_l : null,
    bypass_max_err: (hasExt && r.bypass) ? d.bypass_max_abs_err : null,
    gain_ratio: hasExt ? d.gain_ratio_rms : null,
    hf_change: hasExt ? d.hf_ratio_change : null,
  };
}

function evaluateSanityChecks(tlm, brAudio = null) {
  if (!tlm || !tlm.regs || !tlm.out) return [];
  const r = tlm.regs;
  const o = tlm.out;
  const d = tlm.diff || {};
  const checks = [];

  if (r.bypass && tlm.has_ext_input && tlm.play_state === 2) {
    const err = Number(d.bypass_max_abs_err ?? -1);
    checks.push({
      key: 'BYPASS',
      level: err === 0 ? 'pass' : 'fail',
      text: err === 0 ? 'BYPASS: 0 err' : `BYPASS: err=${err}`,
    });
  }
  if (r.lpf_alpha < 180 && !r.bypass && tlm.has_ext_input && tlm.play_state === 2 && Number(d.hf_ratio_change) > 0) {
    const pureLpf = (r.bitcrush_bits >= 12) && (r.bitcrush_hold === 1) && (r.drive_q8 <= 300);
    if (pureLpf) {
      const ok = d.hf_ratio_change < 0.98;
      checks.push({ key: 'LPF', level: ok ? 'pass' : 'warn', text: `LPF HFx${fmt(d.hf_ratio_change, 2)}` });
    } else {
      checks.push({ key: 'LPF', level: 'info', text: `LPF+FX HFx${fmt(d.hf_ratio_change, 2)}` });
    }
  }
  if (r.bitcrush_hold > 1 && !r.bypass && tlm.play_state !== 0) {
    const ok = o.repeated_adj_ratio >= 0.2;
    checks.push({ key: 'CRUSH', level: ok ? 'pass' : 'warn', text: `HOLD ${Math.round((o.repeated_adj_ratio || 0) * 100)}%` });
  }
  if ((o.clipped_samples || 0) > 0) {
    checks.push({ key: 'CLIP', level: 'warn', text: `CLIP: ${o.clipped_samples}` });
  } else if (tlm.play_state !== 0) {
    checks.push({ key: 'CLIP', level: 'pass', text: 'NO CLIP' });
  }
  if (tlm.play_state !== 0 && Number(o.rms_l_dbfs) < -65 && (r.src_select || r.wave_gate)) {
    checks.push({ key: 'LEVEL', level: 'warn', text: 'LOW/SILENT' });
  }
  checks.push({
    key: 'XRUN',
    level: (tlm.xrun_cnt || 0) === 0 ? 'pass' : 'warn',
    text: `XRUN: ${tlm.xrun_cnt || 0}`,
  });
  if (brAudio && (brAudio.primed || brAudio.underruns > 0 || brAudio.trims > 0 || brAudio.drops > 0)) {
    const hasIssue = (brAudio.underruns || 0) > 0 || (brAudio.trims || 0) > 0 || (brAudio.drops || 0) > 0;
    checks.push({
      key: 'BR_AUDIO',
      level: hasIssue ? 'warn' : 'pass',
      text: hasIssue
        ? `BR UR:${brAudio.underruns || 0}/TR:${brAudio.trims || 0}`
        : `BR OK (${brAudio.avail || 0}f)`,
    });
  }
  return checks;
}

function buildMarkdownBundle(tlm, trace, regHistCount, brAudio = null) {
  const lines = [
    '# SoundLab-FBB Audio DSP Telemetry & Trace Bundle',
    '',
    `- Captured: ${new Date().toISOString()}`,
    `- Trace snapshots: ${trace.length}`,
    `- F-BB register history entries: ${regHistCount}`,
    '',
    '## Latest Snapshot',
    '```json',
    JSON.stringify(tlm ? compactSnapshot(tlm, 'latest', brAudio) : null, null, 2),
    '```',
    '',
    '## Parameter & Signal Trace',
    '| Time | Tag | Src | Byp | Drive | LPF | Bits/Hold | Dly(ms/fb/mix) | RMS(dB) | HF(L2) | MaxJmp | RepAdj | Clips | BypassErr | XRUN | BrUR |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of trace.slice(-25)) {
    lines.push(
      `| ${s.ts} | ${s.tag} | ${s.src} | ${s.bypass ? 'ON' : 'OFF'} | ${s.drive_x}x | ${s.lpf_alpha} | ${s.bc_bits}b/${s.bc_hold}x | ${s.dly_ms}/${s.dly_fb_pct}%/${s.dly_mix_pct}% | ${fmt(s.out_rms_db, 1)} | ${s.has_ext ? fmt(s.hf_change, 2) : fmt(s.out_hf, 3)} | ${fmt(s.out_max_jmp, 3)} | ${Math.round((s.out_rep_adj || 0) * 100)}% | ${s.out_clips ?? 0} | ${s.has_ext && s.bypass ? (s.bypass_max_err ?? '-') : '-'} | ${s.xrun} | ${s.br_underrun ?? '-'} |`
    );
  }
  return lines.join('\n');
}

// ============================================================================
// Lightweight, XSS-safe Markdown -> React elements renderer (no innerHTML)
// ============================================================================
function renderInlineMd(React, text, keyPrefix) {
  const parts = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  let last = 0;
  let match;
  let idx = 0;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const tok = match[0];
    if (tok.startsWith('`')) {
      parts.push(React.createElement('code', {
        key: `${keyPrefix}_c${idx++}`,
        style: {
          background: '#0f172a', color: '#7dd3fc', border: '1px solid #334155',
          borderRadius: '3px', padding: '0 3px', fontFamily: 'monospace', fontSize: '10px',
        },
      }, tok.slice(1, -1)));
    } else if (tok.startsWith('**')) {
      parts.push(React.createElement('strong', {
        key: `${keyPrefix}_b${idx++}`,
        style: { color: '#f8fafc', fontWeight: 700 },
      }, tok.slice(2, -2)));
    } else if (tok.startsWith('*')) {
      parts.push(React.createElement('em', {
        key: `${keyPrefix}_i${idx++}`,
        style: { color: '#cbd5e1', fontStyle: 'italic' },
      }, tok.slice(1, -1)));
    }
    last = match.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function renderMarkdown(React, md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  let bk = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim();
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      blocks.push(React.createElement('pre', {
        key: `cb_${bk++}`,
        style: {
          background: '#020617', border: '1px solid #334155', borderRadius: '4px',
          padding: '5px 7px', overflowX: 'auto', margin: '4px 0',
          fontSize: '10px', fontFamily: 'monospace', color: '#bae6fd', lineHeight: 1.4,
        },
      }, lang ? React.createElement('div', { style: { fontSize: '8px', color: '#64748b', marginBottom: '2px' } }, lang) : null,
        codeLines.join('\n')));
      continue;
    }

    // Markdown table
    if (line.trim().startsWith('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const parseRow = (s) => s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = parseRow(line);
      i += 2; // skip separator
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      blocks.push(React.createElement('div', { key: `tb_${bk++}`, style: { overflowX: 'auto', margin: '4px 0' } },
        React.createElement('table', {
          style: { borderCollapse: 'collapse', width: '100%', fontSize: '10px', border: '1px solid #334155' },
        },
          React.createElement('thead', null,
            React.createElement('tr', { style: { background: '#0f172a' } },
              headers.map((h, hi) => React.createElement('th', {
                key: hi,
                style: { border: '1px solid #334155', padding: '2px 5px', textAlign: 'left', color: '#7dd3fc', fontWeight: 600 },
              }, renderInlineMd(React, h, `th_${bk}_${hi}`)))
            )
          ),
          React.createElement('tbody', null,
            rows.map((row, ri) => React.createElement('tr', { key: ri, style: { background: ri % 2 ? '#172033' : 'transparent' } },
              row.map((cell, ci) => React.createElement('td', {
                key: ci,
                style: { border: '1px solid #334155', padding: '2px 5px', color: '#e2e8f0' },
              }, renderInlineMd(React, cell, `td_${bk}_${ri}_${ci}`)))
            ))
          )
        )
      ));
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Headings
    const hm = /^(#{1,4})\s+(.*)$/.exec(line);
    if (hm) {
      const lvl = hm[1].length;
      const color = lvl === 1 ? '#38bdf8' : lvl === 2 ? '#34d399' : '#fbbf24';
      blocks.push(React.createElement('div', {
        key: `hd_${bk++}`,
        style: {
          fontWeight: 700, fontSize: lvl <= 2 ? '12px' : '11px', color,
          margin: '5px 0 2px', borderBottom: lvl <= 2 ? '1px solid #334155' : 'none', paddingBottom: lvl <= 2 ? '1px' : 0,
        },
      }, renderInlineMd(React, hm[2], `h_${bk}`)));
      i++;
      continue;
    }

    // Blockquote
    if (line.trim().startsWith('> ')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        qLines.push(lines[i].trim().slice(2));
        i++;
      }
      blocks.push(React.createElement('div', {
        key: `bq_${bk++}`,
        style: { borderLeft: '3px solid #38bdf8', paddingLeft: '7px', color: '#cbd5e1', margin: '3px 0', background: '#0f172a88' },
      }, renderInlineMd(React, qLines.join(' '), `q_${bk}`)));
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const indent = (lines[i].match(/^\s*/)?.[0]?.length || 0) >= 2;
        const txt = lines[i].replace(/^\s*[-*]\s+/, '');
        items.push(React.createElement('li', {
          key: items.length,
          style: { marginLeft: indent ? '14px' : '0', marginBottom: '2px' },
        }, renderInlineMd(React, txt, `ul_${bk}_${items.length}`)));
        i++;
      }
      blocks.push(React.createElement('ul', {
        key: `ul_${bk++}`,
        style: { margin: '2px 0', paddingLeft: '16px', listStyleType: 'disc' },
      }, items));
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const txt = lines[i].replace(/^\s*\d+\.\s+/, '');
        items.push(React.createElement('li', {
          key: items.length,
          style: { marginBottom: '2px' },
        }, renderInlineMd(React, txt, `ol_${bk}_${items.length}`)));
        i++;
      }
      blocks.push(React.createElement('ol', {
        key: `ol_${bk++}`,
        style: { margin: '2px 0', paddingLeft: '18px' },
      }, items));
      continue;
    }

    // Horizontal rule
    if (/^\s*---+\s*$/.test(line)) {
      blocks.push(React.createElement('hr', { key: `hr_${bk++}`, style: { border: 'none', borderTop: '1px solid #334155', margin: '4px 0' } }));
      i++;
      continue;
    }

    // Paragraph
    blocks.push(React.createElement('div', {
      key: `p_${bk++}`,
      style: { margin: '2px 0' },
    }, renderInlineMd(React, line, `p_${bk}`)));
    i++;
  }
  return blocks;
}

export default function SoundLabAiPane() {
  const React = window.React || window.FBB?.React;
  const { useState, useEffect, useRef } = window.FBB?.hooks || React;
  const wsTelemetry = window.FBB?.useScenarioTelemetry ? window.FBB.useScenarioTelemetry() : null;
  const dashboard = window.FBB?.useDashboard ? window.FBB.useDashboard() : null;
  const brAudio = dashboard?.audioPlayerStats || null;

  const [fallbackTlm, setFallbackTlm] = useState(null);
  const tlm = (wsTelemetry && wsTelemetry.schema === 'soundlab-dsp-telemetry/v1') ? wsTelemetry : fallbackTlm;

  const [trace, setTrace] = useState([]);
  const [showMetrics, setShowMetrics] = useState(true);
  const [attachTrace, setAttachTrace] = useState(true);
  const [mdPreview, setMdPreview] = useState(true);
  const [ollama, setOllama] = useState({ checked: false, available: false, models: [], host: '' });
  const [model, setModel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [messages, setMessages] = useState([]);
  const [streaming, setStreaming] = useState(false);
  const [copiedId, setCopiedId] = useState(null);
  const [copyStatus, setCopyStatus] = useState('');

  const tlmRef = useRef(null);
  const brAudioRef = useRef(null);
  const prevBrCountsRef = useRef(null);
  const lastSigRef = useRef('');
  const lastAutoTsRef = useRef(0);
  const abortRef = useRef(null);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef(null);
  const copiedTimerRef = useRef(null);
  const chatEndRef = useRef(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Cross-browser Japanese IME composition guard (Chrome/Firefox/Edge + macOS Safari WebKit)
  const imeCompositionProps = {
    onCompositionStart: () => { isComposingRef.current = true; },
    onCompositionEnd: () => {
      isComposingRef.current = false;
      lastCompositionEndRef.current = Date.now();
    },
  };
  const isImeComposing = (e) => {
    if (e.nativeEvent?.isComposing || e.isComposing) return true;
    if (e.keyCode === 229 || e.which === 229 || e.nativeEvent?.keyCode === 229) return true;
    if (isComposingRef.current) return true;
    // macOS Safari WebKit fires compositionend immediately before the confirming Enter keydown
    if (Date.now() - lastCompositionEndRef.current < 80) return true;
    return false;
  };

  useEffect(() => { tlmRef.current = tlm; }, [tlm]);
  useEffect(() => {
    brAudioRef.current = brAudio;
    if (!brAudio) return;
    const ur = Number(brAudio.underruns || 0);
    const tr = Number(brAudio.trims || 0);
    const dr = Number(brAudio.drops || 0);
    const prev = prevBrCountsRef.current;
    if (!prev) {
      prevBrCountsRef.current = { ur, tr, dr };
      return;
    }
    let evtTag = '';
    if (ur > prev.ur) evtTag = 'underrun';
    else if (tr > prev.tr) evtTag = 'trim';
    else if (dr > prev.dr) evtTag = 'drop';
    prevBrCountsRef.current = { ur, tr, dr };
    if (evtTag && tlmRef.current && tlmRef.current.regs && tlmRef.current.out) {
      const snap = compactSnapshot(tlmRef.current, evtTag, brAudio);
      setTrace((list) => {
        const next = list.concat(snap);
        return next.length > MAX_TRACE ? next.slice(next.length - MAX_TRACE) : next;
      });
    }
  }, [brAudio]);

  useEffect(() => {
    let active = true;
    fetch('/api/file?path=/tmp/fbb_scenario_telemetry.json', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (active && d && d.schema === 'soundlab-dsp-telemetry/v1') setFallbackTlm(d);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const checkOllama = async () => {
    try {
      const res = await fetch(`/api/ai/status?_t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const models = Array.isArray(data.models) ? data.models : [];
      setOllama({ checked: true, available: Boolean(data.available && models.length > 0), models, host: data.host || '' });
      setModel((prev) => (prev && models.includes(prev) ? prev : (models[0] || '')));
    } catch {
      setOllama({ checked: true, available: false, models: [], host: '' });
    }
  };
  useEffect(() => { checkOllama(); }, []);

  useEffect(() => {
    if (!tlm || !tlm.regs || !tlm.out) return;
    const sig = cfgSignature(tlm);
    const now = Date.now();
    const changed = lastSigRef.current && sig !== lastSigRef.current;
    const periodic = tlm.play_state !== 0 && (now - lastAutoTsRef.current >= 1500);
    if (changed || periodic || !lastSigRef.current) {
      lastSigRef.current = sig;
      lastAutoTsRef.current = now;
      const snap = compactSnapshot(tlm, changed ? 'param' : (tlm.play_state ? 'auto' : 'idle'), brAudioRef.current);
      setTrace((prev) => {
        const next = prev.concat(snap);
        return next.length > MAX_TRACE ? next.slice(next.length - MAX_TRACE) : next;
      });
    }
  }, [tlm]);

  useEffect(() => {
    if (chatEndRef.current) chatEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streaming]);

  const fetchRegHistoryCount = async () => {
    try {
      const r = await fetch(`/api/trace-history?_t=${Date.now()}`, { cache: 'no-store' });
      if (r.ok) {
        const h = await r.json();
        return Array.isArray(h) ? h.length : (Array.isArray(h?.history) ? h.history.length : 0);
      }
    } catch {}
    return 0;
  };

  const flashCopyStatus = (label) => {
    if (!mountedRef.current) return;
    setCopyStatus(label);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) setCopyStatus('');
    }, 1600);
  };

  const handleSnapshotNow = () => {
    if (!tlmRef.current) return;
    const snap = compactSnapshot(tlmRef.current, 'manual', brAudioRef.current);
    setTrace((prev) => prev.concat(snap).slice(-MAX_TRACE));
    flashCopyStatus('Snapped');
  };

  const handleCopyMd = async () => {
    const regCount = await fetchRegHistoryCount();
    const md = buildMarkdownBundle(tlmRef.current, trace, regCount, brAudioRef.current);
    const ok = await copyTextSafe(md);
    flashCopyStatus(ok ? 'Copied MD!' : 'Copy Failed');
  };

  const handleCopyJson = async () => {
    const payload = {
      captured_at: new Date().toISOString(),
      latest: tlmRef.current ? compactSnapshot(tlmRef.current, 'latest', brAudioRef.current) : null,
      trace,
    };
    const ok = await copyTextSafe(JSON.stringify(payload, null, 2));
    flashCopyStatus(ok ? 'Copied JSON!' : 'Copy Failed');
  };

  const handleExportMd = async () => {
    const regCount = await fetchRegHistoryCount();
    const md = buildMarkdownBundle(tlmRef.current, trace, regCount, brAudioRef.current);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `soundlab_dsp_trace_${Date.now()}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    flashCopyStatus('Exported');
  };

  const runOllamaQuery = async (userText, modeLabel = 'custom') => {
    if (streaming || !ollama.available || !model) return;
    const trimmed = (userText || '').trim();
    if (!trimmed) return;

    const latest = tlmRef.current;
    const sysMsg = {
      role: 'system',
      content: [
        'You are an expert FPGA fixed-point Audio DSP verification engineer analyzing SoundLab-FBB (48kHz / S16_LE / stereo).',
        'Pipeline order: [Built-in Synth OR External u-dma-buf] -> Drive/Saturation (Q8.8) -> 1-pole IIR LPF (alpha 1..256, lower=darker) -> Bitcrusher (bits 1..16, hold 1..32) -> Delay (16384-frame ring) -> Master Gain -> Non-destructive BYPASS mux.',
        'Strict diagnostic rules:',
        '- ONLY check bypass_max_err when bypass==true (when bypass==false, bypass_max_err is null and effects MUST differ from input).',
        '- LPF check: ONLY expect hf_change < 1.0 when bypass==false AND bc_bits>=12 AND bc_hold==1 AND drive_x<=1.2. When Bitcrusher is active (bc_bits<12 or bc_hold>1), stair-step aliasing intentionally raises hf_change above 1.0 even with LPF lowered.',
        '- Bitcrusher hold check: out_rep_adj is controlled by bc_hold (expected ~(bc_hold-1)/bc_hold, e.g., hold=5 -> ~0.80). It is NOT controlled by drive_x.',
        '- Bitcrusher bit-depth check: compare out_uniq vs in_uniq (lower bc_bits reduces unique quantization levels).',
        '- Spike/glitch check: out_max_jmp is max(|s[i]-s[i-1]|)/32768. Smooth Sine 220Hz should have out_max_jmp < 0.04; unexpected jumps indicate overflow/sign bugs unless Saw/Square/Bitcrusher is active.',
        '- Drive check: drive_x > 1.0 raises RMS/harmonics and can cause clipping (out_clips > 0) especially when soft_clip==false.',
        '- When has_ext==false (Built-in Synth mode), in_rms_db/in_hf/in_uniq/gain_ratio/hf_change are null because input is generated inside RTL (NOT silent/static input!). Never interpret null in_* metrics as a static sine wave or error.',
        '- LPF parameter direction: lpf_alpha==256 means OPEN (full bandwidth, no filtering). Lowering lpf_alpha lowers the cutoff frequency and cuts high frequencies (never the opposite).',
        '- Delay physics: Delay is a linear (LTI) filter and NEVER generates new harmonics from a pure sine wave. When dly_mix_pct==0, Delay is completely disabled regardless of dly_ms.',
        '- Built-in Sine oscillator spec: quarter-wave 64-entry LUT (effective 256-entry / 8-bit phase index, no linear interpolation) on a 32-bit phase accumulator at Fs=48kHz. Phase-truncation spurs normally appear as sideband pairs around aliased k*256*f0 +/- f0 at ~ -60..-68 dBFS (e.g., 100Hz -> ~3.1/3.3kHz, 6.3/6.5kHz, 9.5/9.7kHz). These persist under Bypass and are attenuated by lowering lpf_alpha; they are NOT Delay harmonics.',
        '- When telemetry lacks direct evidence (e.g., raw FFT bin arrays are not attached), state what cannot be confirmed instead of guessing or fabricating a cause.',
        '- Check BOTH C-Shim xrun AND browser AudioWorklet br_underrun==0 / br_trims==0 / br_drops==0. Even when out_max_jmp is smooth and xrun==0, br_underrun>0 or br_trims>0 means audible periodic dropouts/clicks at the browser playback buffer (e.g., clock drift or CPU stall). br_base_lat_ms/br_out_lat_ms/br_ts_delta_ms reflect post-Worklet browser output latency.',
        '- Respond concisely in Japanese using clean Markdown (### 判定, ### 根拠, ### 次の操作).',
      ].join('\n'),
    };

    const ctxBlock = attachTrace
      ? '\n\n---\n### Telemetry Context\n' +
        'Latest snapshot:\n```json\n' + JSON.stringify(latest ? compactSnapshot(latest, 'latest', brAudioRef.current) : null) + '\n```\n' +
        (trace.length > 0 ? 'Recent trace (oldest→newest, last 10):\n```json\n' + JSON.stringify(trace.slice(-10)) + '\n```\n' : '')
      : '';

    const userMsgId = `u_${Date.now()}`;
    const asstId = `a_${Date.now() + 1}`;
    const usedModel = model;
    setMessages((prev) => prev.concat(
      { id: userMsgId, role: 'user', content: modeLabel === 'custom' ? trimmed : `[${modeLabel}] ${trimmed}` },
      { id: asstId, role: 'assistant', model: usedModel, content: '' }
    ).slice(-MAX_MESSAGES));
    setPrompt('');
    setStreaming(true);

    const apiMessages = [
      sysMsg,
      ...messages.slice(-6).map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: trimmed + ctxBlock },
    ];

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: usedModel,
          messages: apiMessages,
          stream: true,
          think: false,
          options: { num_ctx: 8192, temperature: 0.2, num_predict: 1200 },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const reader = res.body?.getReader();
      if (!reader) {
        const data = await res.json();
        const text = data.message?.content || data.response || '(Empty response)';
        if (mountedRef.current) {
          setMessages((prev) => prev.map((m) => (m.id === asstId ? { ...m, content: text } : m)));
        }
      } else {
        const decoder = new TextDecoder();
        let buffer = '';
        let acc = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            const s = line.trim();
            if (!s) continue;
            try {
              const chunk = JSON.parse(s);
              if (chunk.error) throw new Error(chunk.error);
              const delta = chunk.message?.content || '';
              if (delta) {
                acc += delta;
                if (mountedRef.current) {
                  setMessages((prev) => prev.map((m) => (m.id === asstId ? { ...m, content: acc } : m)));
                }
              }
            } catch (pe) {
              if (pe.message && !pe.message.includes('JSON')) throw pe;
            }
          }
        }
        if (!acc.trim() && mountedRef.current) {
          setMessages((prev) => prev.map((m) => (m.id === asstId ? { ...m, content: '(Empty response)' } : m)));
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        const msg = err.name === 'AbortError' ? '（中断しました）' : `エラー: ${err.message || err}`;
        setMessages((prev) => prev.map((m) => (m.id === asstId ? { ...m, content: (m.content ? m.content + '\n\n' : '') + msg } : m)));
      }
    } finally {
      abortRef.current = null;
      if (mountedRef.current) setStreaming(false);
    }
  };

  const checks = evaluateSanityChecks(tlm, brAudio);
  const o = tlm?.out || {};
  const d = tlm?.diff || {};
  const badgeStyle = (level) => {
    const col = level === 'pass' ? '#10b981' : level === 'fail' ? '#ef4444' : level === 'info' ? '#38bdf8' : '#f59e0b';
    const txtCol = level === 'pass' ? '#34d399' : level === 'fail' ? '#f87171' : level === 'info' ? '#7dd3fc' : '#fbbf24';
    return {
      padding: '1px 5px', fontSize: '9px', fontFamily: 'monospace', borderRadius: '4px',
      border: `1px solid ${col}`, background: `${col}22`, color: txtCol,
    };
  };
  const btn = (active, color = '#38bdf8', disabled = false) => ({
    padding: '2px 6px', fontSize: '10px', fontWeight: 600, borderRadius: '4px',
    border: `1px solid ${active ? color : '#334155'}`,
    background: active ? `${color}26` : '#1e293b',
    color: disabled ? '#475569' : (active ? color : '#e2e8f0'),
    cursor: disabled ? 'not-allowed' : 'pointer',
    whiteSpace: 'nowrap',
  });

  const metricCell = (k, v) =>
    React.createElement('div', { style: { background: '#1e293b', border: '1px solid #334155', borderRadius: '3px', padding: '2px 4px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '3px' } },
      React.createElement('span', { style: { fontSize: '8px', color: '#64748b' } }, k),
      React.createElement('span', { style: { fontSize: '10px', fontFamily: 'monospace', color: '#e2e8f0' } }, v)
    );

  return React.createElement('div', {
    style: {
      height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 8px',
      background: '#0f172a', color: '#e2e8f0', fontFamily: 'Inter, system-ui, sans-serif', fontSize: '11px', overflow: 'hidden',
    }
  },
    // Header
    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '4px', flexWrap: 'wrap', flexShrink: 0 } },
      React.createElement('span', { style: { fontWeight: 700, fontSize: '12px', color: '#34d399' } }, 'SoundLab AI Analyzer'),
      React.createElement('div', { style: { display: 'flex', gap: '3px', alignItems: 'center', flexWrap: 'wrap' } },
        copyStatus && React.createElement('span', { style: badgeStyle('pass') }, copyStatus),
        React.createElement('button', { style: btn(mdPreview, '#a78bfa'), onClick: () => setMdPreview((v) => !v), title: 'Toggle Markdown Preview / Raw' }, mdPreview ? 'MD' : 'Raw'),
        React.createElement('button', { style: btn(showMetrics, '#38bdf8'), onClick: () => setShowMetrics((v) => !v), title: 'Toggle telemetry grid' }, showMetrics ? 'Metrics▾' : 'Metrics▸'),
        React.createElement('span', { style: badgeStyle(ollama.available ? 'pass' : 'warn') }, ollama.available ? 'OLLAMA ON' : 'OFF'),
        ollama.available && React.createElement('select', {
          value: model,
          onChange: (e) => setModel(e.target.value),
          style: { background: '#1e293b', color: '#e2e8f0', border: '1px solid #334155', borderRadius: '4px', fontSize: '10px', padding: '1px 4px', maxWidth: '115px' },
        }, ollama.models.map((m) => React.createElement('option', { key: m, value: m }, m))),
        React.createElement('button', { style: btn(false), onClick: checkOllama, title: 'Refresh Ollama status' }, '↻')
      )
    ),

    // Collapsible sanity badges + compact telemetry strip
    showMetrics && React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', flexShrink: 0 } },
      React.createElement('div', { style: { display: 'flex', gap: '3px', flexWrap: 'wrap' } },
        checks.length > 0
          ? checks.map((c) => React.createElement('span', { key: c.key, style: badgeStyle(c.level) }, c.text))
          : React.createElement('span', { style: { fontSize: '10px', color: '#64748b' } }, 'Waiting for /tmp/fbb_scenario_telemetry.json...')
      ),
      React.createElement('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '3px' } },
        metricCell('RMS', tlm ? `${fmt(o.rms_l_dbfs, 1)}dB` : '-'),
        metricCell('PK', tlm ? fmt(o.peak_l, 2) : '-'),
        metricCell('HF', tlm ? (tlm.has_ext_input ? `x${fmt(d.hf_ratio_change, 2)}` : fmt(o.hf_energy_ratio, 3)) : '-'),
        metricCell('JMP', tlm ? fmt(o.max_step_jump, 3) : '-'),
        metricCell('HOLD', tlm ? `${Math.round((o.repeated_adj_ratio || 0) * 100)}%` : '-'),
        metricCell('HZ', tlm ? `${fmt(o.est_freq_hz, 0)}` : '-'),
        metricCell('UNIQ', tlm ? String(o.unique_levels_l ?? '-') : '-'),
        metricCell('BYP', tlm && tlm.has_ext_input && tlm.regs?.bypass ? String(d.bypass_max_abs_err ?? '-') : 'N/A'),
        metricCell('ALSA', tlm ? `${tlm.alsa_delay_frames || 0}f` : '-'),
        metricCell('BR', brAudio ? `UR${brAudio.underruns || 0}/${brAudio.avail || 0}f` : '-'),
        metricCell('SRC', tlm ? (tlm.has_ext_input ? `${tlm.src_buffered_frames || 0}f` : 'SYNTH') : '-'),
        metricCell('TR', `${trace.length}/${MAX_TRACE}`)
      )
    ),

    // Action toolbar (including clipboard Copy MD & Copy JSON!)
    React.createElement('div', { style: { display: 'flex', gap: '3px', flexWrap: 'wrap', flexShrink: 0 } },
      React.createElement('button', {
        style: btn(false, '#34d399', !ollama.available || streaming),
        disabled: !ollama.available || streaming,
        onClick: () => runOllamaQuery('現在のDSPテレメトリから、有効な各フィルター（Drive / LPF / Bitcrusher / Delay / Bypass）が期待どおり動作しているか検証してください。', 'Analyze DSP'),
      }, 'Analyze DSP'),
      React.createElement('button', {
        style: btn(false, '#a78bfa', !ollama.available || streaming || trace.length < 2),
        disabled: !ollama.available || streaming || trace.length < 2,
        onClick: () => runOllamaQuery('直近のパラメータ変更トレースを比較し、各変更前後の数値変化がDSP理論どおりか診断してください。', 'Compare Trace'),
      }, 'Compare Trace'),
      React.createElement('button', { style: btn(false, '#38bdf8'), onClick: handleCopyMd, title: 'Copy telemetry & trace as Markdown to clipboard' }, 'Copy MD'),
      React.createElement('button', { style: btn(false, '#38bdf8'), onClick: handleCopyJson, title: 'Copy telemetry & trace as JSON to clipboard' }, 'Copy JSON'),
      React.createElement('button', { style: btn(false, '#fbbf24'), onClick: handleExportMd, title: 'Download Markdown file' }, 'Export'),
      React.createElement('button', { style: btn(false, '#94a3b8'), onClick: handleSnapshotNow }, 'Snap'),
      React.createElement('button', { style: btn(attachTrace, '#22d3ee'), onClick: () => setAttachTrace((v) => !v) }, attachTrace ? 'Trace:ON' : 'Trace:OFF'),
      React.createElement('button', { style: btn(false, '#64748b'), onClick: () => setTrace([]) }, 'ClrTr')
    ),

    // Chat transcript (flexible scroll region)
    React.createElement('div', {
      style: {
        flex: 1, minHeight: 0, overflowY: 'auto', background: '#020617',
        border: '1px solid #334155', borderRadius: '5px', padding: '6px 8px',
        display: 'flex', flexDirection: 'column', gap: '6px',
      }
    },
      messages.length === 0
        ? React.createElement('div', { style: { color: '#64748b', fontSize: '10px', lineHeight: 1.5 } },
            '下の入力欄から自由な質問を送信できます（Trace:ON 時は最新テレメトリと変更履歴を自動添付）。定型チェックは「Analyze DSP」「Compare Trace」、外部AIへの貼り付けは「Copy MD / Copy JSON」を使ってください。',
            !ollama.available && React.createElement('div', { style: { color: '#fbbf24', marginTop: '3px' } }, '※ Ollama 未接続（/api/ai/status 確認）')
          )
        : messages.map((m) =>
            React.createElement('div', {
              key: m.id,
              style: {
                alignSelf: m.role === 'user' ? 'flex-end' : 'stretch',
                background: m.role === 'user' ? '#1e3a5f' : '#1e293b',
                border: `1px solid ${m.role === 'user' ? '#38bdf855' : '#334155'}`,
                borderRadius: '5px', padding: '5px 8px', lineHeight: 1.45, fontSize: '11px',
                maxWidth: m.role === 'user' ? '92%' : '100%',
              }
            },
              React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: '2px', fontSize: '9px', color: '#94a3b8' } },
                React.createElement('span', null, m.role === 'user' ? 'YOU' : `OLLAMA (${m.model || model})`),
                m.role === 'assistant' && m.content && React.createElement('button', {
                  style: { background: 'transparent', border: 'none', color: '#38bdf8', fontSize: '9px', cursor: 'pointer', padding: 0 },
                  onClick: async () => {
                    const ok = await copyTextSafe(m.content);
                    if (ok && mountedRef.current) {
                      setCopiedId(m.id);
                      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
                      copiedTimerRef.current = setTimeout(() => {
                        copiedTimerRef.current = null;
                        if (mountedRef.current) setCopiedId(null);
                      }, 1200);
                    }
                  },
                }, copiedId === m.id ? 'Copied!' : 'Copy')
              ),
              m.role === 'assistant'
                ? (m.content
                    ? (mdPreview
                        ? React.createElement('div', { style: { display: 'flex', flexDirection: 'column' } }, renderMarkdown(React, m.content))
                        : React.createElement('div', { style: { whiteSpace: 'pre-wrap', fontFamily: 'monospace', fontSize: '10px' } }, m.content))
                    : (streaming ? React.createElement('span', { style: { color: '#94a3b8' } }, '思考中...') : ''))
                : React.createElement('div', { style: { whiteSpace: 'pre-wrap' } }, m.content)
            )
          ),
      React.createElement('div', { ref: chatEndRef })
    ),

    // Always-visible free-form prompt bar (pinned at bottom)
    React.createElement('div', { style: { display: 'flex', gap: '4px', alignItems: 'flex-end', flexShrink: 0, paddingTop: '2px' } },
      React.createElement('textarea', {
        rows: 2,
        value: prompt,
        placeholder: ollama.available ? '自由に質問を入力（Enter送信 / Shift+Enter改行）例: LPFを下げたとき高域が落ちているか確認して' : 'Ollama 未接続',
        disabled: !ollama.available,
        onChange: (e) => setPrompt(e.target.value),
        ...imeCompositionProps,
        onKeyDown: (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            if (isImeComposing(e)) return;
            e.preventDefault();
            if (!streaming && prompt.trim()) runOllamaQuery(prompt);
          }
        },
        style: {
          flex: 1, resize: 'none', background: '#1e293b', color: '#e2e8f0', border: '1px solid #475569',
          borderRadius: '4px', padding: '4px 7px', fontSize: '11px', lineHeight: 1.35, fontFamily: 'inherit',
        },
      }),
      React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
        streaming
          ? React.createElement('button', { style: btn(true, '#ef4444'), onClick: () => abortRef.current?.abort() }, 'Stop')
          : React.createElement('button', {
              style: { ...btn(true, '#34d399', !ollama.available || !prompt.trim()), padding: '4px 10px' },
              disabled: !ollama.available || !prompt.trim(),
              onClick: () => runOllamaQuery(prompt),
            }, 'Send'),
        React.createElement('button', { style: btn(false, '#64748b'), onClick: () => setMessages([]) }, 'Clr')
      )
    )
  );
}
