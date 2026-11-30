const SERVER = 'http://127.0.0.1:8765';
const $ = (id) => document.getElementById(id);

const ICON_PLAY = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M2.5 1.2v9.6L10.5 6z" fill="currentColor"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M2.5 1.5h2.6v9H2.5zM6.9 1.5h2.6v9H6.9z" fill="currentColor"/></svg>';

const STEM_ORDER = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other', 'instrumental', 'original'];

let state = null;
let tab = null;
let timerHandle = null;
let rangeMode = 'full';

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

// "83", "1:23", "1:23.5", "1:02:03" → seconds (null when empty/invalid)
function parseTime(text) {
  const t = (text || '').trim();
  if (!t) return null;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return NaN;
  return t.split(':').reduce((acc, part) => acc * 60 + parseFloat(part), 0);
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

async function videoCurrentTime() {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const v = document.querySelector('video');
      return v ? v.currentTime : null;
    },
  });
  if (res?.result == null) throw new Error('No video found on this page');
  return res.result;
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
  for (const v of ['idle', 'recording', 'processing', 'done', 'error']) {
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
      if (renderedStatus !== 'done') player.load(s);
      renderMeta();
      break;
    case 'error':
      show('error');
      $('error').textContent = s.error;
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
  else if (s.jobStatus === 'analysing') text = 'Detecting BPM and key…';
  else if (s.jobStatus === 'separating') {
    const len = s.duration ? ` ${fmt(s.duration)} of audio` : '';
    text = `Splitting${len} into stems… ${pct}%`;
    determinate = true;
  } else text = 'Queued…';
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
      dl.onclick = () => send('download', { stem }).catch(showError);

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
      if (!this.duration) this.duration = data.duration;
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
    const wasPlaying = this.playing;
    this.dragging = { wasPlaying };
    const toTime = (ev) => {
      const r = canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
      return x * (this.duration || 0);
    };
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

// ------------------------------------------------------------------- init ---

function setRange(mode) {
  rangeMode = mode;
  document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.range === mode));
  $('section-fields').hidden = mode !== 'section';
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const videoUrl = youtubeVideoUrl(tab?.url || '');
  state = await send('getState');

  $('track').textContent = cleanTitle(state.status === 'idle' ? tab?.title : state.title) || 'No tab';
  if (!videoUrl) {
    $('btn-grab').disabled = true;
    $('btn-grab').textContent = 'Split stems (open a YouTube video)';
    $('range-section').disabled = true;
    $('idle-hint').textContent =
      'Not a YouTube video page – you can still record whatever this tab is playing.';
  } else {
    $('idle-hint').textContent = 'Grabs the audio straight from YouTube – no need to play it through.';
  }
  render();
  checkServer();

  // --- idle ---
  document.querySelectorAll('.seg-btn').forEach((b) => (b.onclick = () => setRange(b.dataset.range)));
  const setNow = (input) => async () => {
    try {
      input.value = fmt(await videoCurrentTime(), true);
    } catch (e) {
      $('idle-hint').textContent = e.message;
    }
  };
  $('set-start').onclick = setNow($('start'));
  $('set-end').onclick = setNow($('end'));

  $('btn-grab').onclick = async () => {
    let start = null;
    let end = null;
    if (rangeMode === 'section') {
      start = parseTime($('start').value);
      end = parseTime($('end').value);
      if (Number.isNaN(start) || Number.isNaN(end)) {
        $('idle-hint').textContent = 'Times look like 1:23 or 1:23.5';
        return;
      }
      if (start != null && end != null && end <= start) {
        $('idle-hint').textContent = 'End needs to be after start.';
        return;
      }
    }
    if (!(await checkServer())) {
      return showError(new Error('Start the separation server first:  server/run.sh'));
    }
    try {
      state = await send('grab', {
        url: videoUrl,
        title: tab.title,
        model: $('model').value,
        start,
        end,
      });
      render();
    } catch (e) {
      showError(e);
    }
  };

  $('btn-record').onclick = async () => {
    if (!(await checkServer())) {
      return showError(new Error('Start the separation server first:  server/run.sh'));
    }
    try {
      state = await send('start', { tabId: tab.id, title: tab.title, model: $('model').value });
      render();
    } catch (e) {
      showError(e);
    }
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
  };
  $('bpm-half').onclick = () => setMul(0.5);
  $('bpm-double').onclick = () => setMul(2);
  $('tp-play').onclick = () => player.toggle();
  $('tp-back').onclick = () => player.nudge(-5);
  $('tp-fwd').onclick = () => player.nudge(5);
  $('btn-all').onclick = async () => {
    for (const stem of state.stems) await send('download', { stem }).catch(showError);
  };
  const reset = async () => {
    player.stop();
    state = await send('reset');
    $('track').textContent = cleanTitle(tab?.title);
    render();
  };
  $('btn-new').onclick = reset;
  $('btn-retry').onclick = reset;

  document.addEventListener('keydown', (e) => {
    if (state.status !== 'done' || e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') {
      e.preventDefault();
      player.toggle();
    } else if (e.key === 'ArrowLeft') player.nudge(e.shiftKey ? -1 : -5);
    else if (e.key === 'ArrowRight') player.nudge(e.shiftKey ? 1 : 5);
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
