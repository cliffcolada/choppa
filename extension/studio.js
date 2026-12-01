import { DEFAULT_FX, buildFx, detectHits, fxTail, playVoice, sliceOneShot } from './lib/engine.js';
import { PATTERNS, ROWS, SCALES, degreeToSemis, generate } from './lib/patterns.js';
import { encodeMidi, encodeWav } from './lib/export.js';

const SERVER = 'http://127.0.0.1:8765';
const $ = (id) => document.getElementById(id);

const ICON_PLAY = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M2.5 1.2v9.6L10.5 6z" fill="currentColor"/></svg>';
const ICON_STOP = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M2 2h8v8H2z" fill="currentColor"/></svg>';
const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const PCS = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };

// ---------------------------------------------------------------- params ---

const hash = new URLSearchParams(location.hash.slice(1));
const JOB = hash.get('job');
const MUL = Number(hash.get('mul')) || 1;
const LOOP =
  hash.get('ls') != null && hash.get('le') != null
    ? { start: Number(hash.get('ls')), end: Number(hash.get('le')) }
    : null;

const STORE_KEY = `studio:${JOB}`;
const S = {
  stem: null,
  view: LOOP ? 'loop' : 'track',
  sel: null,
  reverse: false,
  mode: 'rhythm',
  pattern: 'basic',
  bars: 2,
  length: 'mixed',
  notes: [],
  swing: 0,
  humanize: 0,
  pitch: 0,
  level: 80,
  bpm: null,
  seed: 1,
  fx: structuredClone(DEFAULT_FX),
  ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}'),
};
S.fx = { ...structuredClone(DEFAULT_FX), ...S.fx };

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => localStorage.setItem(STORE_KEY, JSON.stringify(S)), 250);
}

// --------------------------------------------------------------- runtime ---

const R = {
  job: null,
  title: hash.get('title') || '',
  key: { pc: 0, minor: true, scale: SCALES.minor, name: '—', short: '' },
  ctx: null,
  fx: null,
  buffers: {},
  hits: {},
  oneShot: null,
  playing: false,
  timer: null,
  nextTime: 0,
  step: 0,
  startTime: 0,
  byStep: [],
  raf: 0,
};

const stepDur = () => 60 / S.bpm / 4;
const totalSteps = () => S.bars * 16;
const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`;
const stemLabel = (s) => (s === 'original' ? 'Full mix' : s);
const noteRate = (row) => Math.pow(2, (degreeToSemis(row, R.key.scale) + S.pitch) / 12);

function showError(msg) {
  $('error').textContent = msg;
  $('error').hidden = false;
}

function sanitize(name) {
  return (
    (name || 'sample')
      .replace(/^\(\d+\)\s*/, '')
      .replace(/ - YouTube( Music)?$/, '')
      .replace(/[\\/:*?"<>|]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'sample'
  );
}

async function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const folder = sanitize(R.title);
  try {
    await chrome.downloads.download({ url, filename: `Chrome Sampler/${folder}/${folder} - ${name}`, saveAs: false });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

// ------------------------------------------------------------------ init ---

async function init() {
  if (!JOB) return showError('No sample loaded. Open the Studio from the extension after splitting a track.');
  let job;
  try {
    const r = await fetch(`${SERVER}/jobs/${JOB}`);
    if (!r.ok) throw new Error(`Server returned ${r.status}`);
    job = await r.json();
  } catch (e) {
    return showError(`Couldn't load this sample from the server (${e.message}). Is it running? Start it with server/run.sh.`);
  }
  if (job.status !== 'done') return showError('This sample is still being split. Try again once it has finished.');
  R.job = job;
  R.title = R.title || job.title || 'Sample';
  document.title = `${sanitize(R.title)} · Studio`;
  $('title').textContent = sanitize(R.title);

  const a = job.analysis || {};
  if (a.key) {
    const [name, mode] = a.key.split(' ');
    const minor = mode === 'minor';
    R.key = { pc: PCS[name] ?? 0, minor, scale: minor ? SCALES.minor : SCALES.major, name: a.key, short: a.key_short || '' };
  }
  $('key').textContent = R.key.name;
  if (!S.bpm) S.bpm = a.bpm ? Math.round(a.bpm * MUL * 10) / 10 : 120;
  $('bpm').value = S.bpm;

  R.ctx = new AudioContext();
  R.fx = buildFx(R.ctx);
  R.fx.output.connect(R.ctx.destination);
  applyFx();

  buildStemChips();
  buildPatternChips();
  bindControls();
  syncControls();
  if (!S.notes.length) regenerate(false);
  rebuildIndex();
  drawRoll();
  updatePlay();
  new ResizeObserver(() => {
    drawWave();
    drawRoll();
  }).observe(document.body);

  const stems = [...job.stems, 'original'];
  if (!stems.includes(S.stem)) S.stem = stems.includes('drums') ? 'drums' : stems[0];
  await loadStem(S.stem, false);
}

// --------------------------------------------------------------- one-shot ---

function buildStemChips() {
  const box = $('stem-chips');
  box.innerHTML = '';
  for (const stem of [...R.job.stems, 'original']) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.dataset.stem = stem;
    b.textContent = stemLabel(stem);
    b.onclick = () => loadStem(stem, true);
    box.append(b);
  }
}

async function loadStem(stem, reselect) {
  S.stem = stem;
  document.querySelectorAll('#stem-chips .chip').forEach((c) => c.classList.toggle('on', c.dataset.stem === stem));
  $('os-loading').hidden = false;
  try {
    if (!R.buffers[stem]) {
      const r = await fetch(`${SERVER}/jobs/${JOB}/${stem}.wav`);
      if (!r.ok) throw new Error(`Server returned ${r.status}`);
      R.buffers[stem] = await R.ctx.decodeAudioData(await r.arrayBuffer());
      R.hits[stem] = detectHits(R.buffers[stem]);
    }
  } catch (e) {
    $('os-loading').textContent = `Couldn't load stem: ${e.message}`;
    return;
  }
  $('os-loading').hidden = true;
  R.peaks = null;
  const buf = R.buffers[stem];
  if (reselect || !S.sel || S.sel.end > buf.duration) autoSelect();
  makeOneShot();
  drawWave();
  save();
}

function viewRange() {
  const buf = R.buffers[S.stem];
  const dur = buf ? buf.duration : 1;
  if (S.view === 'loop' && LOOP) return [Math.max(0, LOOP.start), Math.min(dur, LOOP.end)];
  return [0, dur];
}

function maxShotLen() {
  return S.stem === 'drums' ? 0.5 : 1.2;
}

function hitsIn(a, b) {
  return (R.hits[S.stem] || []).filter((h) => h.t >= a && h.t < b);
}

function nextHitAfter(t) {
  return (R.hits[S.stem] || []).find((h) => h.t > t + 0.03);
}

function autoSelect() {
  const [a, b] = viewRange();
  const hits = hitsIn(a, b);
  if (!hits.length) {
    S.sel = { start: a, end: Math.min(b, a + maxShotLen()) };
    return;
  }
  const best = hits.reduce((m, h) => (h.s > m.s ? h : m), hits[0]);
  const next = nextHitAfter(best.t);
  S.sel = { start: best.t, end: Math.min(best.t + maxShotLen(), next ? next.t : best.t + maxShotLen()) };
}

function moveToHit(dir) {
  const hits = R.hits[S.stem] || [];
  if (!hits.length || !S.sel) return;
  const len = S.sel.end - S.sel.start;
  const cand = dir > 0 ? hits.find((h) => h.t > S.sel.start + 0.02) : [...hits].reverse().find((h) => h.t < S.sel.start - 0.02);
  if (!cand) return;
  const next = nextHitAfter(cand.t);
  S.sel = { start: cand.t, end: Math.min(cand.t + len, next ? next.t : cand.t + len) };
  if (S.sel.end - S.sel.start < 0.03) S.sel.end = cand.t + len;
  const [a, b] = viewRange();
  if (cand.t < a || cand.t > b) {
    S.view = 'track';
    syncControls();
    R.peaks = null;
  }
  makeOneShot();
  drawWave();
  previewShot();
  save();
}

function makeOneShot() {
  const buf = R.buffers[S.stem];
  if (!buf || !S.sel) return;
  R.oneShot = sliceOneShot(buf, S.sel.start, S.sel.end, S.reverse);
  const ms = Math.round((S.sel.end - S.sel.start) * 1000);
  $('os-info').textContent = `${stemLabel(S.stem)} · ${fmt(S.sel.start)} · ${ms} ms${S.reverse ? ' · reversed' : ''}`;
}

function previewShot() {
  if (!R.oneShot) return;
  R.ctx.resume();
  playVoice(R.ctx, R.fx.input, R.oneShot, { when: R.ctx.currentTime + 0.01, rate: Math.pow(2, S.pitch / 12), gain: 0.9 });
}

// Waveform with selection handles and hit markers.
function drawWave() {
  const canvas = $('os-wave');
  const buf = R.buffers[S.stem];
  const dpr = Math.min(2, devicePixelRatio || 1);
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    R.peaks = null;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  if (!buf) return;
  const [v0, v1] = viewRange();
  const cols = Math.floor(w / dpr / 2);
  const key = `${S.stem}|${v0}|${v1}|${cols}`;
  if (!R.peaks || R.peaks.key !== key) {
    const data = buf.getChannelData(0);
    const data2 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : data;
    const a = Math.floor(v0 * buf.sampleRate);
    const per = Math.max(1, Math.floor(((v1 - v0) * buf.sampleRate) / cols));
    const peaks = new Float32Array(cols);
    for (let c = 0; c < cols; c++) {
      let m = 0;
      const o = a + c * per;
      for (let i = 0; i < per; i += 4) {
        const v = Math.abs(data[o + i] || 0) + Math.abs(data2[o + i] || 0);
        if (v > m) m = v;
      }
      peaks[c] = m / 2;
    }
    let max = 0.05;
    for (const p of peaks) max = Math.max(max, p);
    R.peaks = { key, peaks, max };
  }
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue('--accent').trim();
  const wave = css.getPropertyValue('--wave').trim();
  const toX = (t) => ((t - v0) / (v1 - v0)) * w;
  const sx0 = S.sel ? toX(S.sel.start) : -1;
  const sx1 = S.sel ? toX(S.sel.end) : -1;

  if (S.sel) {
    ctx.fillStyle = 'rgba(212, 242, 90, 0.12)';
    ctx.fillRect(sx0, 0, sx1 - sx0, h);
  }
  const { peaks, max } = R.peaks;
  const bw = w / peaks.length;
  const mid = h / 2;
  for (let i = 0; i < peaks.length; i++) {
    const x = i * bw;
    const amp = Math.max(dpr, (peaks[i] / max) * (h / 2 - 6 * dpr));
    ctx.fillStyle = x >= sx0 && x <= sx1 ? accent : wave;
    ctx.fillRect(x, mid - amp, Math.max(1, bw - dpr), amp * 2);
  }
  // hit markers
  ctx.fillStyle = 'rgba(237, 237, 234, 0.35)';
  for (const hit of hitsIn(v0, v1)) ctx.fillRect(toX(hit.t), h - 6 * dpr, dpr, 6 * dpr);
  // loop region in track view
  if (LOOP && S.view === 'track') {
    ctx.fillStyle = 'rgba(212, 242, 90, 0.5)';
    ctx.fillRect(toX(LOOP.start), 0, toX(LOOP.end) - toX(LOOP.start), 2 * dpr);
  }
  if (S.sel) {
    ctx.fillStyle = accent;
    for (const x of [sx0, sx1]) {
      ctx.fillRect(x - dpr, 0, 2 * dpr, h);
      ctx.fillRect(x - 4 * dpr, 0, 8 * dpr, 6 * dpr);
      ctx.fillRect(x - 4 * dpr, h - 6 * dpr, 8 * dpr, 6 * dpr);
    }
  }
}

function bindWave() {
  const canvas = $('os-wave');
  canvas.onpointerdown = (e) => {
    const buf = R.buffers[S.stem];
    if (!buf) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const [v0, v1] = viewRange();
    const rect = canvas.getBoundingClientRect();
    const toT = (ev) => v0 + Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) * (v1 - v0);
    const px = (t) => ((t - v0) / (v1 - v0)) * rect.width;
    const t = toT(e);
    const snap = (tt) => {
      if (e.altKey) return tt;
      const near = (R.hits[S.stem] || []).find((h) => Math.abs(h.t - tt) < 0.04);
      return near ? near.t : tt;
    };
    let mode;
    if (S.sel && Math.abs(px(S.sel.start) - px(t)) < 8) mode = 'start';
    else if (S.sel && Math.abs(px(S.sel.end) - px(t)) < 8) mode = 'end';
    else {
      mode = 'new';
      S.sel = { start: snap(t), end: snap(t) };
    }
    const move = (ev) => {
      const tt = toT(ev);
      if (mode === 'start') S.sel.start = Math.min(snap(tt), S.sel.end - 0.01);
      else S.sel.end = Math.max(tt, S.sel.start + 0.01);
      drawWave();
    };
    canvas.onpointermove = move;
    canvas.onpointerup = () => {
      canvas.onpointermove = canvas.onpointerup = null;
      if (mode === 'new' && S.sel.end - S.sel.start < 0.02) {
        const next = nextHitAfter(S.sel.start);
        S.sel.end = Math.min(S.sel.start + maxShotLen(), next ? next.t : S.sel.start + maxShotLen());
      }
      makeOneShot();
      drawWave();
      previewShot();
      save();
    };
  };
}

// -------------------------------------------------------------- sequencer ---

function buildPatternChips() {
  const box = $('pattern-chips');
  box.innerHTML = '';
  for (const p of PATTERNS) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.dataset.pattern = p.id;
    b.textContent = p.label;
    b.onclick = () => {
      S.pattern = p.id;
      regenerate(false);
    };
    box.append(b);
  }
}

function regenerate(newSeed = true) {
  if (newSeed) S.seed = Math.floor(Math.random() * 1e9);
  S.notes = generate({ mode: S.mode, patternId: S.pattern, bars: S.bars, length: S.length, minor: R.key.minor, seed: S.seed });
  rebuildIndex();
  syncControls();
  drawRoll();
  save();
}

function rebuildIndex() {
  R.byStep = Array.from({ length: totalSteps() }, () => []);
  S.notes = S.notes.filter((n) => n.step < totalSteps());
  for (const n of S.notes) R.byStep[n.step].push(n);
  updateStatus();
}

function updateStatus() {
  const label = PATTERNS.find((p) => p.id === S.pattern)?.label || '';
  $('seq-status').textContent = R.playing
    ? `playing · ${label}`
    : `${S.bars} bar${S.bars > 1 ? 's' : ''} · ${S.notes.length} notes`;
}

function swingOffset(step) {
  return step % 2 === 1 ? (S.swing / 100) * stepDur() * 0.33 : 0;
}

// Schedule every note of one step through `dest`.
function scheduleStep(ctx, dest, notes, t, step, live) {
  const hum = S.humanize / 100;
  for (const n of notes) {
    const dt = hum ? (Math.random() - 0.5) * 0.03 * hum : 0;
    const gv = n.vel * (1 + (hum ? (Math.random() - 0.5) * 0.4 * hum : 0));
    let when = t + swingOffset(step) + dt;
    if (live) when = Math.max(when, ctx.currentTime + 0.005);
    else when = Math.max(0, when);
    playVoice(ctx, dest, R.oneShot, { when, rate: noteRate(n.row), gain: gv * 0.9, dur: n.len * stepDur() * 0.98 });
  }
}

function tick() {
  const ctx = R.ctx;
  while (R.nextTime < ctx.currentTime + 0.12) {
    const notes = R.byStep[R.step] || [];
    if (R.oneShot && notes.length) scheduleStep(ctx, R.fx.input, notes, R.nextTime, R.step, true);
    R.nextTime += stepDur();
    R.step = (R.step + 1) % totalSteps();
    if (R.step === 0) R.startTime = R.nextTime;
  }
}

function start() {
  if (!R.oneShot) return;
  R.ctx.resume();
  R.playing = true;
  R.step = 0;
  R.nextTime = R.ctx.currentTime + 0.06;
  R.startTime = R.nextTime;
  R.timer = setInterval(tick, 25);
  tick();
  const anim = () => {
    drawRoll();
    if (R.playing) R.raf = requestAnimationFrame(anim);
  };
  R.raf = requestAnimationFrame(anim);
  updatePlay();
}

function stop() {
  R.playing = false;
  clearInterval(R.timer);
  cancelAnimationFrame(R.raf);
  updatePlay();
  drawRoll();
}

function updatePlay() {
  $('play').innerHTML = R.playing ? ICON_STOP : ICON_PLAY;
  $('play').classList.toggle('on', R.playing);
  updateStatus();
}

function playheadStep() {
  if (!R.playing) return null;
  const el = (R.ctx.currentTime - R.startTime) / stepDur();
  if (el < 0) return totalSteps() - 1 + el;
  return el % totalSteps();
}

// Piano roll geometry
const G = { gutter: 46, rowH: 16, velH: 58, gap: 10 };

function rollGeom(canvas) {
  const w = canvas.clientWidth;
  const rollH = ROWS * G.rowH;
  const velTop = rollH + G.gap;
  return { w, rollH, velTop, h: velTop + G.velH + 6, cellW: (w - G.gutter) / totalSteps() };
}

function rowName(row) {
  const semis = R.key.pc + degreeToSemis(row, R.key.scale);
  return `${NOTE_NAMES[semis % 12]}${3 + Math.floor(semis / 12)}`;
}

function drawRoll() {
  const canvas = $('roll');
  const g = rollGeom(canvas);
  const dpr = Math.min(2, devicePixelRatio || 1);
  if (canvas.style.height !== `${g.h}px`) canvas.style.height = `${g.h}px`;
  const W = Math.round(g.w * dpr);
  const H = Math.round(g.h * dpr);
  if (!W) return;
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, g.w, g.h);
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue('--accent').trim();
  const steps = totalSteps();

  // rows
  for (let row = 0; row < ROWS; row++) {
    const y = (ROWS - 1 - row) * G.rowH;
    if (row % 7 === 0) {
      ctx.fillStyle = 'rgba(212, 242, 90, 0.05)';
      ctx.fillRect(G.gutter, y, g.w - G.gutter, G.rowH);
    }
    ctx.fillStyle = row % 7 === 0 ? '#c9c9c4' : '#6d6d72';
    ctx.font = '500 9px "Plex Mono", monospace';
    ctx.textBaseline = 'middle';
    ctx.fillText(rowName(row), 8, y + G.rowH / 2);
    ctx.fillStyle = '#1d1d20';
    ctx.fillRect(G.gutter, y + G.rowH - 1, g.w - G.gutter, 1);
  }
  // columns
  for (let s = 0; s <= steps; s++) {
    const x = G.gutter + s * g.cellW;
    ctx.fillStyle = s % 16 === 0 ? '#4a4a50' : s % 4 === 0 ? '#2c2c31' : '#1b1b1e';
    ctx.fillRect(Math.round(x), 0, 1, g.rollH);
    ctx.fillRect(Math.round(x), g.velTop, 1, G.velH);
  }
  ctx.fillStyle = '#2c2c31';
  ctx.fillRect(G.gutter, g.velTop + G.velH, g.w - G.gutter, 1);
  ctx.fillStyle = '#6d6d72';
  ctx.font = '400 8px Unbounded, sans-serif';
  ctx.fillText('VEL', 8, g.velTop + G.velH / 2);

  // notes
  const seen = new Set();
  for (const n of S.notes) {
    const x = G.gutter + n.step * g.cellW;
    const y = (ROWS - 1 - n.row) * G.rowH;
    ctx.globalAlpha = 0.45 + 0.55 * n.vel;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.roundRect(x + 1.5, y + 2, Math.max(4, n.len * g.cellW - 3), G.rowH - 4, 3);
    ctx.fill();
    ctx.globalAlpha = 1;
    if (!seen.has(n.step)) {
      seen.add(n.step);
      const vx = x + Math.min(g.cellW / 2, 8);
      const vy = g.velTop + G.velH - n.vel * (G.velH - 8);
      ctx.fillStyle = '#8e8e95';
      ctx.fillRect(vx - 0.5, vy, 1, g.velTop + G.velH - vy);
      ctx.beginPath();
      ctx.arc(vx, vy, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = accent;
      ctx.fill();
    }
  }

  // playhead
  const ph = playheadStep();
  if (ph != null) {
    const x = G.gutter + ph * g.cellW;
    ctx.fillStyle = '#ededea';
    ctx.fillRect(x, 0, 1.5, g.velTop + G.velH);
  }
}

function bindRoll() {
  const canvas = $('roll');
  canvas.onpointerdown = (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const g = rollGeom(canvas);
    const rect = canvas.getBoundingClientRect();
    const pos = (ev) => ({ x: ev.clientX - rect.left, y: ev.clientY - rect.top });
    const p = pos(e);
    if (p.x < G.gutter) return;
    const stepAt = (x) => Math.max(0, Math.min(totalSteps() - 1, Math.floor((x - G.gutter) / g.cellW)));

    // velocity lane
    if (p.y >= g.velTop - 4) {
      const setVel = (pp) => {
        const s = stepAt(pp.x);
        const v = Math.max(0.05, Math.min(1, 1 - (pp.y - g.velTop - 4) / (G.velH - 8)));
        for (const n of R.byStep[s] || []) n.vel = v;
        drawRoll();
      };
      setVel(p);
      canvas.onpointermove = (ev) => setVel(pos(ev));
      canvas.onpointerup = () => {
        canvas.onpointermove = canvas.onpointerup = null;
        save();
      };
      return;
    }

    const step = stepAt(p.x);
    const row = ROWS - 1 - Math.floor(p.y / G.rowH);
    const hit = S.notes.find((n) => n.row === row && step >= n.step && step < n.step + n.len);
    let target = null;
    if (hit) {
      const endX = G.gutter + (hit.step + hit.len) * g.cellW;
      if (endX - p.x < Math.max(6, g.cellW * 0.35)) target = hit; // resize from the right edge
      else {
        S.notes = S.notes.filter((n) => n !== hit);
        rebuildIndex();
        drawRoll();
        save();
        return;
      }
    } else {
      target = { step, row, len: 1, vel: 0.8 };
      S.notes.push(target);
      rebuildIndex();
      if (R.oneShot) {
        R.ctx.resume();
        playVoice(R.ctx, R.fx.input, R.oneShot, { when: R.ctx.currentTime + 0.01, rate: noteRate(row), gain: 0.7, dur: stepDur() * 2 });
      }
      drawRoll();
    }
    canvas.onpointermove = (ev) => {
      const s = stepAt(pos(ev).x);
      target.len = Math.max(1, Math.min(totalSteps() - target.step, s - target.step + 1));
      drawRoll();
    };
    canvas.onpointerup = () => {
      canvas.onpointermove = canvas.onpointerup = null;
      save();
    };
  };
}

// ---------------------------------------------------------------- controls ---

function applyFx() {
  R.fx?.set(S.fx, S.bpm, S.level);
}

function setSeg(id, attr, value) {
  document.querySelectorAll(`#${id} .seg-btn`).forEach((b) => b.classList.toggle('on', b.dataset[attr] === String(value)));
}

function syncControls() {
  setSeg('view-seg', 'view', S.view);
  document.querySelector('#view-seg [data-view="loop"]').disabled = !LOOP;
  setSeg('mode-seg', 'mode', S.mode);
  setSeg('bars-seg', 'bars', S.bars);
  setSeg('len-seg', 'len', S.length);
  document.querySelectorAll('#pattern-chips .chip').forEach((c) => c.classList.toggle('on', c.dataset.pattern === S.pattern));
  $('reverse').checked = S.reverse;
  for (const id of ['swing', 'humanize', 'level']) {
    $(id).value = S[id];
    $(id).nextElementSibling.textContent = `${S[id]}%`;
  }
  $('pitch-out').textContent = S.pitch > 0 ? `+${S.pitch}` : String(S.pitch);
  document.querySelectorAll('.fx').forEach((box) => {
    const fx = S.fx[box.dataset.fx];
    box.classList.toggle('on', fx.on);
    box.querySelector('.fx-h input').checked = fx.on;
    box.querySelectorAll('input[type=range]').forEach((r) => {
      r.value = fx[r.dataset.p];
      r.nextElementSibling.textContent = `${fx[r.dataset.p]}%`;
    });
    box.querySelectorAll('.seg[data-p] .seg-btn').forEach((b) =>
      b.classList.toggle('on', b.dataset.v === fx[b.parentElement.dataset.p])
    );
  });
}

function bindControls() {
  bindWave();
  bindRoll();

  document.querySelectorAll('#view-seg .seg-btn').forEach((b) => {
    b.onclick = () => {
      S.view = b.dataset.view;
      R.peaks = null;
      syncControls();
      drawWave();
      save();
    };
  });
  $('hit-prev').onclick = () => moveToHit(-1);
  $('hit-next').onclick = () => moveToHit(1);
  $('reverse').onchange = () => {
    S.reverse = $('reverse').checked;
    makeOneShot();
    previewShot();
    save();
  };
  $('os-play').innerHTML = ICON_PLAY;
  $('os-play').onclick = previewShot;

  document.querySelectorAll('#mode-seg .seg-btn').forEach((b) => {
    b.onclick = () => {
      S.mode = b.dataset.mode;
      regenerate(false);
    };
  });
  document.querySelectorAll('#bars-seg .seg-btn').forEach((b) => {
    b.onclick = () => {
      S.bars = Number(b.dataset.bars);
      if (R.playing) R.step %= totalSteps();
      regenerate(false);
    };
  });
  document.querySelectorAll('#len-seg .seg-btn').forEach((b) => {
    b.onclick = () => {
      S.length = b.dataset.len;
      regenerate(false);
    };
  });
  $('generate').onclick = () => regenerate(true);
  $('clear').onclick = () => {
    S.notes = [];
    rebuildIndex();
    drawRoll();
    save();
  };

  for (const id of ['swing', 'humanize', 'level']) {
    $(id).oninput = () => {
      S[id] = Number($(id).value);
      $(id).nextElementSibling.textContent = `${S[id]}%`;
      if (id === 'level') applyFx();
      save();
    };
  }
  const setPitch = (d) => {
    S.pitch = Math.max(-12, Math.min(12, S.pitch + d));
    syncControls();
    previewShot();
    save();
  };
  $('pitch-down').onclick = () => setPitch(-1);
  $('pitch-up').onclick = () => setPitch(1);

  $('bpm').onchange = () => {
    const v = Number($('bpm').value);
    if (v >= 40 && v <= 300) {
      S.bpm = v;
      applyFx();
      save();
    } else $('bpm').value = S.bpm;
  };
  $('play').onclick = () => (R.playing ? stop() : start());
  $('back').onclick = () => {
    stop();
    location.href = 'popup.html';
  };

  document.querySelectorAll('.fx').forEach((box) => {
    const fx = S.fx[box.dataset.fx];
    box.querySelector('.fx-h input').onchange = (e) => {
      fx.on = e.target.checked;
      box.classList.toggle('on', fx.on);
      applyFx();
      save();
    };
    box.querySelectorAll('input[type=range]').forEach((r) => {
      r.oninput = () => {
        fx[r.dataset.p] = Number(r.value);
        r.nextElementSibling.textContent = `${r.value}%`;
        applyFx();
        save();
      };
    });
    box.querySelectorAll('.seg[data-p] .seg-btn').forEach((b) => {
      b.onclick = () => {
        fx[b.parentElement.dataset.p] = b.dataset.v;
        syncControls();
        applyFx();
        save();
      };
    });
  });

  $('exp-wav').onclick = () => exportLoop().catch((e) => showError(e.message));
  $('exp-midi').onclick = () => exportMidi().catch((e) => showError(e.message));
  $('exp-shot').onclick = () => exportShot().catch((e) => showError(e.message));

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
    if (e.code === 'Space') {
      e.preventDefault();
      R.playing ? stop() : start();
    } else if (e.key === 'p' || e.key === 'P') previewShot();
  });
}

// ----------------------------------------------------------------- export ---

function tags() {
  return [`${+S.bpm.toFixed(1)}bpm`, R.key.short].filter(Boolean).join(' ');
}

async function exportLoop() {
  if (!R.oneShot) return;
  const btn = $('exp-wav');
  btn.disabled = true;
  btn.textContent = 'Rendering…';
  try {
    const sr = 44100;
    const len = totalSteps() * stepDur();
    const frames = Math.ceil(len * sr);
    // Render two passes and keep the second, so delay/reverb tails from the
    // end of the loop carry into its start – the file then loops seamlessly.
    const off = new OfflineAudioContext(2, frames * 2, sr);
    const fx = buildFx(off);
    fx.output.connect(off.destination);
    fx.set(S.fx, S.bpm, S.level);
    for (let pass = 0; pass < 2; pass++) {
      for (let s = 0; s < totalSteps(); s++) {
        const notes = R.byStep[s];
        if (notes?.length) scheduleStep(off, fx.input, notes, pass * len + s * stepDur(), s, false);
      }
    }
    const rendered = await off.startRendering();
    const out = new AudioBuffer({ numberOfChannels: 2, length: frames, sampleRate: sr });
    for (let c = 0; c < 2; c++) out.copyToChannel(rendered.getChannelData(c).subarray(frames, frames * 2), c);
    await download(encodeWav(out), `${stemLabel(S.stem)} ${S.mode} ${S.bars}bar - ${tags()}.wav`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Loop WAV';
  }
}

async function exportMidi() {
  const ppq = 96;
  const perStep = ppq / 4;
  const base = 48 + R.key.pc + S.pitch;
  const swingTicks = Math.round((S.swing / 100) * perStep * 0.33);
  const notes = S.notes.map((n) => ({
    tick: n.step * perStep + (n.step % 2 === 1 ? swingTicks : 0),
    dur: Math.max(1, n.len * perStep - 2),
    pitch: Math.max(0, Math.min(127, base + degreeToSemis(n.row, R.key.scale))),
    vel: Math.max(1, Math.min(127, Math.round(n.vel * 127))),
  }));
  await download(encodeMidi(notes, { bpm: S.bpm, ppq, name: sanitize(R.title) }), `${S.mode} ${S.bars}bar - ${tags()}.mid`);
}

async function exportShot() {
  if (!R.oneShot) return;
  const sr = 44100;
  const rate = Math.pow(2, S.pitch / 12);
  const dur = R.oneShot.duration / rate + fxTail(S.fx, S.bpm);
  const off = new OfflineAudioContext(2, Math.ceil(dur * sr), sr);
  const fx = buildFx(off);
  fx.output.connect(off.destination);
  fx.set(S.fx, S.bpm, S.level);
  playVoice(off, fx.input, R.oneShot, { when: 0, rate, gain: 0.9 });
  const out = await off.startRendering();
  await download(encodeWav(out), `${stemLabel(S.stem)} one-shot - ${R.key.short || 'shot'}.wav`);
}

init();
