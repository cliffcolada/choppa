import { createChordView } from './chords-view.js';

const SERVER = 'http://127.0.0.1:8765';
const $ = (id) => document.getElementById(id);

const ICON_PLAY = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M2.5 1.2v9.6L10.5 6z" fill="currentColor"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M2.5 1.5h2.6v9H2.5zM6.9 1.5h2.6v9H6.9z" fill="currentColor"/></svg>';

const STEM_ORDER = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other', 'instrumental', 'original'];

let state = null;
let tab = null;
let videoUrl = null;
let timerHandle = null;
let mode = 'full'; // 'full' = fetch whole track, 'record' = record a section

// ------------------------------------------------------------------ utils ---

function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ target: 'background', type, ...extra }).then((r) => {
    if (!r?.ok) throw new Error(r?.error || 'Unknown error');
    return r.result;
  });
}

function fmt(sec, decimals = false) {
  if (!isFinite(sec)) sec = 0;
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  const secStr = decimals ? rest.toFixed(1).padStart(4, '0') : String(Math.floor(rest)).padStart(2, '0');
  return `${m}:${secStr}`;
}

function cleanTitle(t) {
  return (t || '').replace(/^\(\d+\)\s*/, '').replace(/ - YouTube( Music)?$/, '');
}

// Canonical watch URL for a YouTube tab, or null if it isn't a video page.
function youtubeVideoUrl(url) {
  try {
    const u = new URL(url);
    let id = null;
    if (/(^|\.)youtube\.com$/.test(u.hostname)) {
      if (u.pathname === '/watch') id = u.searchParams.get('v');
      else if (u.pathname.startsWith('/shorts/')) id = u.pathname.split('/')[2];
    } else if (u.hostname === 'youtu.be') {
      id = u.pathname.slice(1);
    }
    return id && /^[\w-]{6,}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
  } catch {
    return null;
  }
}

async function checkServer() {
  const pill = $('server');
  try {
    const r = await fetch(`${SERVER}/health`);
    const h = await r.json();
    $('server-text').textContent = `server · ${h.device}`;
    pill.className = 'status ok';
    return true;
  } catch {
    $('server-text').textContent = 'server offline';
    pill.className = 'status bad';
    return false;
  }
}

function showError(e) {
  player.stop();
  state = { ...state, status: 'error', error: e.message || String(e) };
  render();
}

// ----------------------------------------------------------------- render ---

function show(view) {
  for (const v of ['idle', 'armed', 'recording', 'processing', 'done', 'error']) {
    $(`view-${v}`).hidden = v !== view;
  }
}

let renderedStatus = null;

function render() {
  clearInterval(timerHandle);
  const s = state;
  if (s.title && s.status !== 'idle') $('track').textContent = cleanTitle(s.title);

  switch (s.status) {
    case 'recording': {
      show('recording');
      const tick = () => ($('timer').textContent = fmt((Date.now() - s.startedAt) / 1000));
      tick();
      timerHandle = setInterval(tick, 250);
      break;
    }
    case 'uploading':
    case 'processing':
      show('processing');
      renderProgress();
      break;
    case 'done':
      show('done');
      if (renderedStatus !== 'done') {
        player.load(s);
        chordView.load(s.jobId);
        setTab(localStorage.getItem('doneTab') || 'stems');
      }
      renderMeta();
      break;
    case 'armed':
      show('armed');
      break;
    case 'error':
      show('error');
      $('error').textContent = s.error;
      $('btn-recheck').hidden = !s.jobId;
      break;
    default:
      show('idle');
  }
  renderedStatus = s.status;
}

function renderProgress() {
  const s = state;
  const pct = Math.round((s.progress || 0) * 100);
  const fill = $('bar-fill');
  let text;
  let determinate = false;
  if (s.status === 'uploading') text = 'Uploading recording…';
  else if (s.jobStatus === 'downloading') {
    text = `Fetching audio from YouTube… ${pct}%`;
    determinate = true;
  } else if (s.jobStatus === 'loading_model') text = 'Loading model (first run downloads ~80 MB)…';
  else if (s.jobStatus === 'analysing') text = 'Detecting BPM, key and chords…';
  else if (s.jobStatus === 'separating') {
    const len = s.duration ? ` ${fmt(s.duration)} of audio` : '';
    text = `Splitting${len} into stems… ${pct}%`;
    determinate = true;
  } else if (s.jobAhead > 0) {
    text = `Waiting for ${s.jobAhead} other split${s.jobAhead > 1 ? 's' : ''} to finish…`;
  } else text = 'Starting…';
  $('processing-text').textContent = text;
  fill.classList.toggle('indeterminate', !determinate);
  fill.style.width = determinate ? `${pct}%` : '';
}

// ------------------------------------------------------------- bpm / key ---

function shownBpm() {
  const bpm = state.analysis?.bpm;
  if (!bpm) return null;
  const v = bpm * (state.bpmMul || 1);
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function renderMeta() {
  const a = state.analysis;
  $('meta').hidden = !a || (!a.bpm && !a.key);
  if (!a) return;
  $('m-bpm').textContent = shownBpm() ?? '—';
  $('m-key').textContent = a.key ?? '—';
  $('m-cam').textContent = a.camelot ?? '—';
  const mul = state.bpmMul || 1;
  $('bpm-half').disabled = !a.bpm || (a.bpm * mul) / 2 < 40;
  $('bpm-double').disabled = !a.bpm || a.bpm * mul * 2 > 300;
  $('m-key').title = a.alternative ? `Click to copy · could also be ${a.alternative}` : 'Click to copy';
}

async function copyValue(btn) {
  const text = btn.textContent;
  if (!text || text === '—') return;
  try {
    await navigator.clipboard.writeText(text);
    btn.classList.add('copied');
    setTimeout(() => btn.classList.remove('copied'), 900);
  } catch {
    /* clipboard can be blocked; ignore */
  }
}

// ----------------------------------------------------------------- player ---

const player = {
  job: null,
  stems: [],
  audios: {},
  peaks: {},
  canvases: {},
  active: null,
  pos: 0,
  duration: 0,
  raf: 0,
  dragging: null,

  load(s) {
    this.stop();
    this.job = s.jobId;
    this.stems = [...s.stems, 'original'].sort((a, b) => STEM_ORDER.indexOf(a) - STEM_ORDER.indexOf(b));
    this.audios = {};
    this.peaks = {};
    this.canvases = {};
    this.pos = 0;
    this.duration = s.duration || 0;
    this.buildRows();
    this.select(this.stems.includes('vocals') ? 'vocals' : this.stems[0], false);
    this.updateButton();
    for (const stem of this.stems) this.fetchPeaks(stem);
    looper.reset();
  },

  url(stem) {
    return `${SERVER}/jobs/${this.job}/${stem}.wav`;
  },

  label(stem) {
    return stem === 'original' ? 'Full mix' : stem;
  },

  buildRows() {
    const ul = $('stems');
    ul.innerHTML = '';
    this.stems.forEach((stem, i) => {
      const li = document.createElement('li');
      li.dataset.stem = stem;

      const name = document.createElement('span');
      name.className = 'name';
      name.innerHTML = `<kbd>${String(i + 1).padStart(2, '0')}</kbd>`;
      name.append(this.label(stem));
      name.title = 'Play this stem';
      name.onclick = () => this.select(stem, true);

      const canvas = document.createElement('canvas');
      canvas.onpointerdown = (e) => this.startDrag(stem, canvas, e);
      this.canvases[stem] = canvas;

      const dl = document.createElement('button');
      dl.textContent = 'WAV';
      dl.className = 'dl';
      dl.title = `Download ${this.label(stem)}`;
      dl.onclick = () => send('download', { stem, loop: looper.payload() }).catch(showError);

      li.append(name, canvas, dl);
      ul.append(li);
    });
  },

  async fetchPeaks(stem) {
    try {
      const canvas = this.canvases[stem];
      const n = Math.round((canvas.clientWidth || 260) * Math.min(2, devicePixelRatio) / 3);
      const r = await fetch(`${SERVER}/jobs/${this.job}/${stem}/peaks?n=${n}`);
      if (!r.ok) return;
      const data = await r.json();
      this.peaks[stem] = data.peaks;
      if (!this.duration) {
        this.duration = data.duration;
        looper.rebuild();
      }
      this.draw(stem);
      this.updateTime();
    } catch {
      /* waveform is optional */
    }
  },

  audioFor(stem) {
    if (!this.audios[stem]) {
      const a = new Audio(this.url(stem));
      a.preload = 'auto';
      a.onended = () => {
        this.pos = 0;
        this.updateButton();
        this.drawAll();
      };
      a.onplay = a.onpause = () => this.updateButton();
      a.onloadedmetadata = () => {
        if (!this.duration) this.duration = a.duration;
      };
      this.audios[stem] = a;
    }
    return this.audios[stem];
  },

  get current() {
    return this.active ? this.audioFor(this.active) : null;
  },

  get playing() {
    const a = this.current;
    return !!a && !a.paused;
  },

  // Switch to a stem, keeping the playhead where it is.
  select(stem, play) {
    const wasPlaying = this.playing;
    if (this.current) {
      this.pos = this.current.currentTime || this.pos;
      this.current.pause();
    }
    this.active = stem;
    const a = this.audioFor(stem);
    this.seekAudio(a, this.pos);
    document.querySelectorAll('#stems li').forEach((li) =>
      li.classList.toggle('active', li.dataset.stem === stem)
    );
    $('tp-stem').textContent = this.label(stem);
    if (play ?? wasPlaying) this.play();
    this.updateButton();
    this.drawAll();
  },

  seekAudio(a, t) {
    const apply = () => {
      a.currentTime = Math.max(0, Math.min(t, (a.duration || t) - 0.01));
    };
    if (a.readyState >= 1) apply();
    else a.addEventListener('loadedmetadata', apply, { once: true });
  },

  seek(t) {
    this.pos = Math.max(0, Math.min(t, this.duration || t));
    if (this.current) this.seekAudio(this.current, this.pos);
    this.drawAll();
    this.updateTime();
  },

  nudge(delta) {
    this.seek((this.current?.currentTime ?? this.pos) + delta);
  },

  play() {
    const a = this.current;
    if (!a) return;
    if (looper.active && !looper.contains(this.pos)) this.seek(looper.start);
    a.play().catch((e) => console.warn(e));
    this.loop();
  },

  toggle() {
    if (this.playing) this.current.pause();
    else this.play();
  },

  stop() {
    cancelAnimationFrame(this.raf);
    for (const a of Object.values(this.audios)) {
      a.pause();
      a.src = '';
    }
    this.audios = {};
    this.active = null;
  },

  loop() {
    cancelAnimationFrame(this.raf);
    const step = () => {
      if (this.current && !this.dragging) this.pos = this.current.currentTime;
      if (looper.active && this.playing && !this.dragging && this.pos >= looper.end - 0.005) {
        this.seekAudio(this.current, looper.start);
        this.pos = looper.start;
      }
      this.drawAll();
      this.updateTime();
      if (this.playing || this.dragging) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  },

  startDrag(stem, canvas, e) {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    if (stem !== this.active) this.select(stem);
    const toTime = (ev) => {
      const r = canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
      return x * (this.duration || 0);
    };
    // With a loop on, clicking outside it moves the loop to that bar.
    if (looper.active && !looper.contains(toTime(e))) {
      looper.placeAt(toTime(e));
      this.seek(looper.start);
      if (this.playing) this.loop();
      return;
    }
    const wasPlaying = this.playing;
    this.dragging = { wasPlaying };
    this.seek(toTime(e));
    canvas.onpointermove = (ev) => this.seek(toTime(ev));
    canvas.onpointerup = canvas.onpointercancel = (ev) => {
      canvas.onpointermove = canvas.onpointerup = canvas.onpointercancel = null;
      this.seek(toTime(ev));
      this.dragging = null;
      if (this.playing) this.loop();
    };
  },

  updateButton() {
    $('tp-play').innerHTML = this.playing ? ICON_PAUSE : ICON_PLAY;
  },

  updateTime() {
    $('tp-time').textContent = `${fmt(this.pos, true)} / ${fmt(this.duration)}`;
    chordView.update(this.pos);
  },

  drawAll() {
    for (const stem of this.stems) this.draw(stem);
  },

  draw(stem) {
    const canvas = this.canvases[stem];
    if (!canvas) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(canvas.clientWidth * dpr);
    const h = Math.round(canvas.clientHeight * dpr);
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);

    const css = getComputedStyle(document.documentElement);
    const accent = css.getPropertyValue('--accent').trim();
    const wave = css.getPropertyValue('--wave').trim();
    const played = stem === this.active ? accent : css.getPropertyValue('--wave-played').trim();
    const frac = this.duration ? this.pos / this.duration : 0;
    const playX = frac * w;

    const peaks = this.peaks[stem];
    const mid = h / 2;
    if (looper.active && this.duration) {
      const x0 = (looper.start / this.duration) * w;
      const x1 = (looper.end / this.duration) * w;
      ctx.fillStyle = 'rgba(212, 242, 90, 0.10)';
      ctx.fillRect(x0, 0, x1 - x0, h);
      ctx.fillStyle = 'rgba(212, 242, 90, 0.55)';
      for (const t of looper.barLinesInside()) {
        ctx.fillRect((t / this.duration) * w, 0, dpr, h * 0.18);
        ctx.fillRect((t / this.duration) * w, h * 0.82, dpr, h * 0.18);
      }
      ctx.fillStyle = accent;
      ctx.fillRect(x0, 0, dpr, h);
      ctx.fillRect(Math.max(0, x1 - dpr), 0, dpr, h);
    }
    if (peaks?.length) {
      const bw = w / peaks.length;
      const max = Math.max(0.05, ...peaks);
      for (let i = 0; i < peaks.length; i++) {
        const x = i * bw;
        const amp = Math.max(1 * dpr, (peaks[i] / max) * (h / 2 - dpr));
        ctx.fillStyle = x < playX ? played : wave;
        ctx.fillRect(x, mid - amp, Math.max(1, bw - dpr), amp * 2);
      }
    } else {
      ctx.fillStyle = wave;
      ctx.fillRect(0, mid - dpr / 2, w, dpr);
    }
    if (stem === this.active) {
      ctx.fillStyle = css.getPropertyValue('--ink').trim();
      ctx.fillRect(Math.min(playX, w - dpr), 0, dpr * 1.5, h);
    }
  },
};

// ------------------------------------------------------------------- loop ---

// Beat grid for the current track, in seconds, with the bar phase.
// Follows the user's ½× / 2× correction and is extended to cover the whole track.
function buildGrid(analysis, duration, mul) {
  let beats = (analysis?.beats || []).slice();
  let d = analysis?.downbeat || 0;
  if (beats.length < 2) {
    if (!analysis?.bpm || !duration) return null;
    const sp = 60 / analysis.bpm;
    beats = [];
    for (let t = 0; t < duration; t += sp) beats.push(t);
    d = 0;
  }
  let m = mul || 1;
  while (m < 0.999 && beats.length > 4) {
    const p = d % 2;
    beats = beats.filter((_, i) => i % 2 === p);
    d = (d - p) / 2;
    m *= 2;
  }
  while (m > 1.001) {
    const nb = [];
    beats.forEach((b, i) => {
      nb.push(b);
      if (i + 1 < beats.length) nb.push((b + beats[i + 1]) / 2);
    });
    beats = nb;
    d *= 2;
    m /= 2;
  }
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const diffs = beats.slice(1).map((b, i) => b - beats[i]);
  const spStart = avg(diffs.slice(0, 8));
  const spEnd = avg(diffs.slice(-8));
  while (beats[0] - spStart > -0.001) {
    beats.unshift(beats[0] - spStart);
    d += 1;
  }
  while (beats[beats.length - 1] < duration) beats.push(beats[beats.length - 1] + spEnd);
  return { beats, downbeat: d % 4 };
}

const looper = {
  bars: Number(localStorage.getItem('loopBars') || 0),
  grid: null,
  shift: 0, // user's beat nudge
  startIdx: null,

  get active() {
    return this.bars > 0 && !!this.grid && this.startIdx != null;
  },
  get start() {
    return Math.max(0, this.grid.beats[this.startIdx]);
  },
  get end() {
    const i = this.startIdx + 4 * this.bars;
    const b = this.grid.beats;
    return Math.min(player.duration || Infinity, i < b.length ? b[i] : b[b.length - 1]);
  },
  contains(t) {
    return this.active && t >= this.start - 0.001 && t < this.end;
  },
  isBarLine(i) {
    return (((i - this.grid.downbeat - this.shift) % 4) + 4) % 4 === 0;
  },
  barLinesInside() {
    if (!this.active) return [];
    const out = [];
    for (let i = this.startIdx + 4; i < this.startIdx + 4 * this.bars; i += 4) out.push(this.grid.beats[i]);
    return out;
  },

  reset() {
    this.shift = 0;
    this.startIdx = null;
    this.rebuild();
  },

  rebuild() {
    const keepTime = this.active ? this.start : player.pos;
    this.grid = buildGrid(state.analysis, player.duration, state.bpmMul || 1);
    $('loopbar').hidden = !this.grid;
    if (this.grid && this.bars > 0) this.placeAt(keepTime);
    this.render();
  },

  placeAt(t) {
    if (!this.grid) return;
    const b = this.grid.beats;
    let idx = null;
    for (let i = 0; i < b.length; i++) {
      if (!this.isBarLine(i)) continue;
      if (b[i] <= t + 0.02) idx = i;
      else {
        if (idx == null) idx = i;
        break;
      }
    }
    if (idx == null) return;
    // Keep the whole loop inside the track if possible.
    while (idx + 4 * this.bars >= b.length && idx - 4 >= 0) idx -= 4;
    this.startIdx = idx;
    this.render();
  },

  setBars(n) {
    this.bars = n;
    localStorage.setItem('loopBars', String(n));
    if (n > 0) {
      if (!this.grid) this.grid = buildGrid(state.analysis, player.duration, state.bpmMul || 1);
      if (!this.grid) return this.render();
      this.placeAt(this.startIdx != null ? this.grid.beats[this.startIdx] : player.pos);
      if (!this.contains(player.pos)) player.seek(this.start);
    }
    this.render();
  },

  // n beats: ±1 nudges the bar grid, ±4 moves the loop a whole bar.
  shiftBeats(n) {
    if (!this.active) return;
    const next = this.startIdx + n;
    if (next < 0 || next >= this.grid.beats.length - 1) return;
    if (Math.abs(n) % 4 !== 0) this.shift += n;
    this.startIdx = next;
    if (!this.contains(player.pos)) player.seek(this.start);
    this.render();
  },

  payload() {
    if (!this.active) return null;
    return { start: +this.start.toFixed(4), end: +this.end.toFixed(4), bars: this.bars };
  },

  render() {
    document.querySelectorAll('#loop-seg .seg-btn').forEach((btn) =>
      btn.classList.toggle('on', Number(btn.dataset.bars) === (this.grid ? this.bars : 0))
    );
    $('loop-detail').hidden = !this.active;
    $('btn-all').textContent = this.active ? 'Download loops' : 'Download all';
    document.querySelectorAll('#stems button.dl').forEach((b) => (b.textContent = this.active ? 'LOOP' : 'WAV'));
    if (this.active) {
      const first = ((this.grid.downbeat + this.shift) % 4 + 4) % 4;
      const barNo = Math.floor((this.startIdx - first) / 4) + 1;
      const len = this.end - this.start;
      $('loop-info').textContent = `Bar ${barNo} · ${fmt(this.start, true)} → ${fmt(this.end, true)} · ${len.toFixed(2)}s`;
    }
    player.drawAll();
  },
};

// Loop an exact range of bars that starts at `t` (from the Chords tab).
// `bars` is in the player's grid, which already follows the ½× / 2× fix.
function loopFrom(t, bars, play = true) {
  const mul = state.bpmMul || 1;
  if (!looper.grid) looper.grid = buildGrid(state.analysis, player.duration, mul);
  if (!looper.grid) return;
  const b = looper.grid.beats;
  let idx = 0;
  for (let i = 0; i < b.length; i++) if (Math.abs(b[i] - t) < Math.abs(b[idx] - t)) idx = i;
  looper.bars = Math.max(1, Math.round(bars));
  localStorage.setItem('loopBars', String(looper.bars));
  // Make that beat a bar line, so the loop starts where the progression does.
  looper.shift = (((idx - looper.grid.downbeat) % 4) + 4) % 4;
  looper.startIdx = idx;
  looper.render();
  player.seek(looper.start);
  if (play && !player.playing) player.play();
}

function sanitize(name) {
  return (
    cleanTitle(name)
      .replace(/[\\/:*?"<>|]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'sample'
  );
}

async function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const folder = sanitize(state.title);
  try {
    await chrome.downloads.download({ url, filename: `Choppa/${folder}/${folder} - ${name}`, saveAs: false });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

const chordView = createChordView({
  server: SERVER,
  el: $('tab-chords'),
  // With a loop on, jumping to a bar moves the loop there (like the waveforms).
  seek: (t) => {
    if (looper.active && !looper.contains(t)) loopFrom(t, looper.bars, false);
    else player.seek(t);
  },
  isPlaying: () => player.playing,
  onLoop: (loop) => loopFrom(loop.start, loop.bars),
  // The chord-based key is the better guess: show it up top and use it in file names.
  onLoaded: (d) => {
    const k = d.key;
    const a = state.analysis;
    if (!k || !a || a.key === k.name) return;
    const patch = { key: k.name, key_short: k.short, camelot: k.camelot };
    state = { ...state, analysis: { ...a, ...patch } };
    renderMeta();
    send('patchAnalysis', { patch }).catch(() => {});
  },
  download: (blob, name) => saveBlob(blob, name).catch(showError),
  context: {
    pos: () => player.pos,
    bpmMul: () => state.bpmMul || 1,
    bpm: () => (state.analysis?.bpm ? state.analysis.bpm * (state.bpmMul || 1) : null),
  },
});

function setTab(name) {
  if (!['stems', 'chords'].includes(name)) name = 'stems';
  localStorage.setItem('doneTab', name);
  document.querySelectorAll('#done-tabs .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $('tab-stems').hidden = name !== 'stems';
  $('tab-chords').hidden = name !== 'chords';
  if (name === 'chords') chordView.refresh();
  else player.drawAll();
}

// ------------------------------------------------------------------- init ---

const MODE_HINTS = {
  full: 'Grabs the whole track straight from YouTube. No need to play it.',
  record: 'Hit start, then play the part you want on the page. Stop when you have it.',
};

function setMode(next, videoUrl) {
  mode = videoUrl ? next : 'record';
  localStorage.setItem('mode', mode);
  document.querySelectorAll('#view-idle .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  $('btn-go').textContent = mode === 'full' ? 'Split stems' : 'Start recording';
  $('mode-hint').textContent = videoUrl
    ? MODE_HINTS[mode]
    : `Not a YouTube video page, so only recording works here. ${MODE_HINTS.record}`;
}

// The side panel stays open while you browse, so keep up with the active tab.
async function refreshTab() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  videoUrl = youtubeVideoUrl(tab?.url || '');
  if (!state || state.status === 'idle') {
    $('track').textContent = cleanTitle(tab?.title) || 'This tab';
  }
  $('mode-full').disabled = !videoUrl;
  setMode(localStorage.getItem('mode') || 'full', videoUrl);
}

function isPermissionError(e) {
  return /invoked|activeTab|permission|cannot be captured/i.test(e?.message || '');
}

async function init() {
  state = await send('getState');
  await refreshTab();
  if (state.status !== 'idle') $('track').textContent = cleanTitle(state.title);
  render();
  checkServer();
  setInterval(checkServer, 10000);

  const { id: windowId } = await chrome.windows.getCurrent();
  chrome.tabs.onActivated.addListener((info) => {
    if (info.windowId === windowId) refreshTab();
  });
  chrome.tabs.onUpdated.addListener((_id, info, t) => {
    if (t.active && t.windowId === windowId && (info.url || info.title || info.status === 'complete')) refreshTab();
  });
  new ResizeObserver(() => {
    player.drawAll();
    chordView.redraw();
  }).observe(document.body);

  // --- idle ---
  document.querySelectorAll('#view-idle .seg-btn').forEach((b) => (b.onclick = () => setMode(b.dataset.mode, videoUrl)));

  $('btn-go').onclick = async () => {
    if (!(await checkServer())) {
      return showError(new Error('Start the separation server first:  server/run.sh'));
    }
    const model = $('model').value;
    try {
      state =
        mode === 'full'
          ? await send('grab', { url: videoUrl, title: tab.title, model })
          : await send('start', { tabId: tab.id, title: tab.title, model });
      render();
    } catch (e) {
      if (mode === 'record' && isPermissionError(e)) {
        // Wait for the toolbar icon click, which Chrome accepts as permission.
        state = await send('arm', { tabId: tab.id, title: tab.title, model });
        render();
      } else {
        showError(e);
      }
    }
  };

  $('btn-recheck').onclick = async () => {
    state = await send('recheck');
    render();
  };
  $('btn-disarm').onclick = async () => {
    state = await send('cancel');
    render();
  };

  // --- recording / processing ---
  $('btn-stop').onclick = async () => {
    state = { ...state, status: 'uploading' };
    render();
    try {
      state = await send('stop');
      render();
    } catch (e) {
      showError(e);
    }
  };
  $('btn-cancel').onclick = $('btn-abort').onclick = async () => {
    state = await send('cancel');
    render();
  };

  // --- done ---
  for (const id of ['m-bpm', 'm-key', 'm-cam']) $(id).onclick = () => copyValue($(id));
  const setMul = async (f) => {
    state = await send('setBpmMul', { mul: (state.bpmMul || 1) * f });
    renderMeta();
    looper.rebuild();
    chordView.load(state.jobId); // re-read bars at the corrected bar length
  };
  document.querySelectorAll('#loop-seg .seg-btn').forEach((b) => (b.onclick = () => looper.setBars(Number(b.dataset.bars))));
  $('nudge-l').onclick = () => looper.shiftBeats(-1);
  $('nudge-r').onclick = () => looper.shiftBeats(1);
  $('bpm-half').onclick = () => setMul(0.5);
  $('bpm-double').onclick = () => setMul(2);
  $('tp-play').onclick = () => player.toggle();
  $('tp-back').onclick = () => player.nudge(-5);
  $('tp-fwd').onclick = () => player.nudge(5);
  $('btn-all').onclick = async () => {
    const loop = looper.payload();
    for (const stem of state.stems) await send('download', { stem, loop }).catch(showError);
  };
  document.querySelectorAll('#done-tabs .seg-btn').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
  const reset = async () => {
    player.stop();
    chordView.reset();
    state = await send('reset');
    $('track').textContent = cleanTitle(tab?.title);
    render();
  };
  $('btn-new').onclick = reset;
  $('btn-studio').onclick = () => {
    const h = new URLSearchParams({ job: state.jobId, mul: String(state.bpmMul || 1), title: state.title || '' });
    const loop = looper.payload();
    if (loop) {
      h.set('ls', String(loop.start));
      h.set('le', String(loop.end));
    }
    player.stop();
    location.href = `studio.html#${h}`;
  };
  $('btn-retry').onclick = reset;

  document.addEventListener('keydown', (e) => {
    if (state.status !== 'done' || e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') {
      e.preventDefault();
      player.toggle();
    } else if (e.key === 'ArrowLeft') player.nudge(e.shiftKey ? -1 : -5);
    else if (e.key === 'ArrowRight') player.nudge(e.shiftKey ? 1 : 5);
    else if (e.key === '[' && looper.active) looper.shiftBeats(-4);
    else if (e.key === ']' && looper.active) looper.shiftBeats(4);
    else if (/^[1-9]$/.test(e.key)) {
      const stem = player.stems[Number(e.key) - 1];
      if (stem) player.select(stem);
    }
  });

  // Live updates while the popup is open (job progress from the worker).
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.state) {
      state = { ...state, ...changes.state.newValue };
      render();
    }
  });
}

init();
