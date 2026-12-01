// Chords tab: live chord + piano, the main progression, a bar-by-bar chart,
// transpose and MIDI export. Data comes from the server's /jobs/{id}/chords.

import { encodeMidiTracks } from './lib/export.js';

const FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const TONES = {
  maj: [0, 4, 7], min: [0, 3, 7], 7: [0, 4, 7, 10], maj7: [0, 4, 7, 11], m7: [0, 3, 7, 10],
  dim: [0, 3, 6], sus4: [0, 5, 7], sus2: [0, 2, 7],
};
const SUFFIX = { maj: '', min: 'm', 7: '7', maj7: 'maj7', m7: 'm7', dim: 'dim', sus4: 'sus4', sus2: 'sus2' };
const SIMPLE = { maj: 'maj', min: 'min', 7: 'maj', maj7: 'maj', m7: 'min', dim: 'dim', sus4: 'sus4', sus2: 'sus2' };
const ROMAN_MAJOR = ['I', '♭II', 'II', '♭III', 'III', 'IV', '♯IV', 'V', '♭VI', 'VI', '♭VII', 'VII'];
const ROMAN_MINOR = ['I', '♭II', 'II', 'III', '♯III', 'IV', '♯IV', 'V', 'VI', '♯VI', 'VII', '♯VII'];

const pc = (n) => ((n % 12) + 12) % 12;

function usesFlats(tonic, mode) {
  const majorTonic = mode === 'major' ? tonic : pc(tonic + 3);
  return ![7, 2, 9, 4, 11, 6].includes(majorTonic);
}

// Close-position voicing that moves as little as possible from the last one.
function voice(pcs, prev) {
  const cands = [];
  for (let low = 52; low <= 64; low++) {
    if (!pcs.includes(pc(low))) continue;
    const notes = [low];
    for (const p of pcs) {
      if (p === pc(low)) continue;
      let n = low + pc(p - low);
      notes.push(n);
    }
    notes.sort((a, b) => a - b);
    cands.push(notes);
  }
  if (!cands.length) return [];
  const cost = (v) => {
    if (!prev?.length) return Math.abs(v[0] - (pcs[0] === pc(v[0]) ? 57 : 50)) + (pcs[0] === pc(v[0]) ? 0 : 6);
    let c = 0;
    for (const n of v) c += Math.min(...prev.map((p) => Math.abs(p - n)));
    return c + Math.abs(v.reduce((a, b) => a + b) / v.length - 62) * 0.3;
  };
  return cands.reduce((best, v) => (cost(v) < cost(best) ? v : best));
}

export function createChordView(opts) {
  const { server, el, seek, isPlaying, onLoop, onLoaded, download, context } = opts;
  const $ = (sel) => el.querySelector(sel);

  let data = null; // server result
  let jobId = null;
  let loading = null;
  let transpose = Number(localStorage.getItem('chordTranspose') || 0);
  let simple = localStorage.getItem('chordSimple') === '1';
  let curIdx = -1;
  let curBar = -1;
  let audio = null;
  const voicings = new Map();

  // ------------------------------------------------------------- naming ---

  function key() {
    if (!data?.key) return null;
    return { tonic: pc(data.key.tonic + transpose), mode: data.key.mode };
  }
  function flats() {
    const k = key();
    return k ? usesFlats(k.tonic, k.mode) : true;
  }
  function quality(seg) {
    return simple ? SIMPLE[seg.quality] : seg.quality;
  }
  function name(seg) {
    if (seg.root == null || seg.quality === 'N') return 'N.C.';
    const names = flats() ? FLAT : SHARP;
    let s = names[pc(seg.root + transpose)] + SUFFIX[quality(seg)];
    if (!simple && seg.bass != null && seg.bass !== seg.root) s += '/' + names[pc(seg.bass + transpose)];
    return s;
  }
  function roman(seg) {
    const k = key();
    if (!k || seg.root == null || seg.quality === 'N') return '';
    const deg = pc(seg.root + transpose - k.tonic);
    let r = (k.mode === 'major' ? ROMAN_MAJOR : ROMAN_MINOR)[deg];
    const q = quality(seg);
    if (['min', 'm7', 'dim'].includes(q)) r = r.toLowerCase();
    if (q === 'dim') r += '°';
    else if (q === '7' || q === 'm7') r += '7';
    else if (q === 'maj7') r += 'maj7';
    else if (q.startsWith('sus')) r += q;
    return r;
  }
  function keyName() {
    const k = key();
    if (!k) return '';
    return `${(usesFlats(k.tonic, k.mode) ? FLAT : SHARP)[k.tonic]} ${k.mode}`;
  }
  function tonesOf(seg) {
    if (seg.root == null || seg.quality === 'N') return [];
    return TONES[quality(seg)].map((iv) => pc(seg.root + transpose + iv));
  }
  function notesOf(i) {
    // Voicings follow from the previous chord, so build them in order once.
    const k = `${i}|${transpose}|${simple}`;
    if (voicings.has(k)) return voicings.get(k);
    let prev = null;
    for (let j = 0; j <= i; j++) {
      const kk = `${j}|${transpose}|${simple}`;
      if (!voicings.has(kk)) {
        const seg = data.segments[j];
        const pcs = tonesOf(seg);
        const chord = pcs.length ? voice(pcs, prev) : [];
        const b = seg.bass != null && !simple ? seg.bass : seg.root;
        voicings.set(kk, { chord, bass: seg.root == null ? null : 36 + pc(b + transpose) });
      }
      const v = voicings.get(kk);
      if (v.chord.length) prev = v.chord;
    }
    return voicings.get(k);
  }

  // -------------------------------------------------------------- sound ---

  function playChord(i) {
    const v = notesOf(i);
    if (!v.chord.length) return;
    audio ??= new AudioContext();
    const now = audio.currentTime + 0.01;
    const out = audio.createGain();
    out.gain.value = 0.16;
    const lp = audio.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2600;
    out.connect(lp).connect(audio.destination);
    const notes = [...v.chord, ...(v.bass != null ? [v.bass] : [])];
    notes.forEach((m, k) => {
      const f = 440 * 2 ** ((m - 69) / 12);
      const t = now + k * 0.012; // a touch of strum
      for (const [type, mul, amp] of [['triangle', 1, 0.7], ['sine', 2, 0.25], ['sine', 3, 0.08]]) {
        const o = audio.createOscillator();
        const g = audio.createGain();
        o.type = type;
        o.frequency.value = f * mul;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(amp, t + 0.006);
        g.gain.exponentialRampToValueAtTime(0.0008, t + 1.6 / mul);
        o.connect(g).connect(out);
        o.start(t);
        o.stop(t + 1.7);
      }
    });
  }

  // ------------------------------------------------------------- render ---

  function segAt(t) {
    const s = data.segments;
    let lo = 0;
    let hi = s.length - 1;
    if (!s.length || t < s[0].start) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s[mid].start <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  // Bar lines come from the server, worked out at the right bar length for
  // the user's ½× / 2× tempo fix.
  function bars() {
    const starts = data.bar_starts || [];
    const beats = data.beats;
    const P = data.beats_per_bar || 4;
    return starts.map((b0, i) => ({
      b0,
      b1: i + 1 < starts.length ? starts[i + 1] : Math.min(beats.length, b0 + P),
      start: beats[b0],
    }));
  }

  let barList = [];

  function renderAll() {
    voicings.clear();
    curIdx = -1;
    curBar = -1;
    $('#ch-key').textContent = keyName() || '—';
    $('#ch-tr').textContent = transpose > 0 ? `+${transpose}` : String(transpose);
    el.querySelectorAll('#ch-mode .seg-btn').forEach((b) => b.classList.toggle('on', (b.dataset.v === 'simple') === simple));
    renderLoop();
    renderGrid();
    update(context.pos(), true);
  }

  function renderLoop() {
    const loop = data.loop;
    const box = $('#ch-prog');
    box.hidden = !loop;
    if (!loop) return;
    $('#ch-prog-meta').textContent = `${loop.bars} bar${loop.bars !== 1 ? 's' : ''} · plays ${loop.count}×`;
    const chips = $('#ch-prog-chips');
    chips.innerHTML = '';
    const segs = progSegments();
    for (const s of segs) {
      const chip = document.createElement('button');
      chip.className = 'ch-chip';
      chip.style.flexGrow = String(s.b1 - s.b0);
      chip.innerHTML = `<b></b><i></i>`;
      chip.querySelector('b').textContent = name(s);
      chip.querySelector('i').textContent = roman(s);
      chip.title = `${s.b1 - s.b0} beats · click to hear`;
      chip.onclick = () => playChord(data.segments.indexOf(s.src));
      chips.append(chip);
    }
  }

  // The progression's segments, clipped to one cycle.
  function progSegments() {
    const loop = data.loop;
    if (!loop) return [];
    const end = loop.b0 + (data.beats_per_bar || 4) * loop.bars;
    return data.segments
      .filter((s) => s.b1 > loop.b0 && s.b0 < end && s.quality !== 'N')
      .map((s) => ({ ...s, b0: Math.max(s.b0, loop.b0), b1: Math.min(s.b1, end), src: s }));
  }

  function renderGrid() {
    barList = bars();
    const grid = $('#ch-grid');
    grid.innerHTML = '';
    let lastName = null;
    barList.forEach((bar, i) => {
      const cell = document.createElement('button');
      cell.className = 'ch-bar';
      cell.dataset.i = String(i);
      const num = document.createElement('span');
      num.className = 'n';
      num.textContent = String(i + 1);
      cell.append(num);
      const inside = data.segments.filter((s) => s.b1 > bar.b0 && s.b0 < bar.b1);
      for (const s of inside) {
        const label = document.createElement('span');
        label.className = 'c';
        const nm = name(s);
        label.textContent = nm;
        if (s.b0 < bar.b0 && nm === lastName) label.classList.add('held');
        label.dataset.seg = String(data.segments.indexOf(s));
        cell.append(label);
        lastName = nm;
      }
      cell.onclick = () => {
        seek(bar.start);
        if (!isPlaying()) playChord(segAt(bar.start + 0.01));
      };
      grid.append(cell);
    });
  }

  function update(t, force = false) {
    if (!data || el.hidden) return;
    const i = segAt(t);
    if (i !== curIdx || force) {
      curIdx = i;
      const seg = data.segments[i];
      const next = data.segments.slice(i + 1).find((s) => s.quality !== 'N');
      $('#ch-cur').textContent = seg ? name(seg) : 'Intro';
      $('#ch-cur').classList.toggle('dim', !seg || seg.quality === 'N');
      $('#ch-roman').textContent = seg ? roman(seg) : '';
      $('#ch-next').textContent = next ? name(next) : '—';
      $('#ch-notes').textContent = seg ? tonesOf(seg).map((p) => (flats() ? FLAT : SHARP)[p]).join(' · ') : '';
      drawPiano(i >= 0 ? notesOf(i) : { chord: [], bass: null });
      el.querySelectorAll('#ch-grid .c.on').forEach((c) => c.classList.remove('on'));
      el.querySelectorAll(`#ch-grid .c[data-seg="${i}"]`).forEach((c) => c.classList.add('on'));
    }
    // current bar
    let b = -1;
    for (let k = 0; k < barList.length && barList[k].start <= t + 0.01; k++) b = k;
    if (b !== curBar || force) {
      curBar = b;
      const grid = $('#ch-grid');
      grid.querySelector('.ch-bar.on')?.classList.remove('on');
      const cell = grid.querySelector(`.ch-bar[data-i="${b}"]`);
      if (cell) {
        cell.classList.add('on');
        if (isPlaying()) {
          const top = cell.offsetTop - grid.offsetTop;
          if (top < grid.scrollTop || top + cell.offsetHeight > grid.scrollTop + grid.clientHeight) {
            grid.scrollTo({ top: top - grid.clientHeight / 3, behavior: 'smooth' });
          }
        }
      }
    }
  }

  function drawPiano({ chord, bass }) {
    const canvas = $('#ch-piano');
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(canvas.clientWidth * dpr);
    const h = Math.round(canvas.clientHeight * dpr);
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    const css = getComputedStyle(document.documentElement);
    const accent = css.getPropertyValue('--accent').trim();
    const LO = 36;
    const HI = 84; // C2 … C6
    const whites = [];
    for (let m = LO; m <= HI; m++) if (![1, 3, 6, 8, 10].includes(m % 12)) whites.push(m);
    const ww = w / whites.length;
    ctx.clearRect(0, 0, w, h);
    const on = new Set(chord);
    const r = 3 * dpr;
    whites.forEach((m, i) => {
      const x = i * ww;
      ctx.fillStyle = on.has(m) ? accent : m === bass ? '#8fa33a' : '#d9d9d4';
      ctx.beginPath();
      ctx.roundRect(x + dpr * 0.5, 0, ww - dpr, h, [0, 0, r, r]);
      ctx.fill();
      if (m % 12 === 0) {
        ctx.fillStyle = '#85858a';
        ctx.font = `${8 * dpr}px Unbounded, sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText(`C${m / 12 - 1}`, x + ww / 2, h - 5 * dpr);
      }
    });
    const bw = ww * 0.6;
    const bh = h * 0.6;
    whites.forEach((m, i) => {
      const black = m + 1;
      if ([1, 3, 6, 8, 10].includes(black % 12) && black <= HI) {
        const x = (i + 1) * ww - bw / 2;
        ctx.fillStyle = on.has(black) ? accent : black === bass ? '#8fa33a' : '#18181a';
        ctx.beginPath();
        ctx.roundRect(x, 0, bw, bh, [0, 0, r * 0.7, r * 0.7]);
        ctx.fill();
      }
    });
  }

  // --------------------------------------------------------------- MIDI ---

  function midiFor(fromBeat, toBeat) {
    const ppq = 96;
    const mul = context.bpmMul();
    const notesC = [];
    const notesB = [];
    data.segments.forEach((s, i) => {
      if (s.quality === 'N' || s.b1 <= fromBeat || s.b0 >= toBeat) return;
      const a = Math.max(s.b0, fromBeat);
      const b = Math.min(s.b1, toBeat);
      const tick = Math.round((a - fromBeat) * ppq * mul);
      const dur = Math.round((b - a) * ppq * mul) - 2;
      const v = notesOf(i);
      for (const p of v.chord) notesC.push({ tick, dur, pitch: p, vel: 88 });
      if (v.bass != null) notesB.push({ tick, dur, pitch: v.bass, vel: 100 });
    });
    return encodeMidiTracks(
      [
        { name: 'Chords', notes: notesC, channel: 0 },
        { name: 'Bass', notes: notesB, channel: 1 },
      ],
      { bpm: context.bpm() || 120, ppq },
    );
  }

  function tags() {
    const t = [];
    const bpm = context.bpm();
    if (bpm) t.push(`${+bpm.toFixed(1)}bpm`);
    const k = key();
    if (k) t.push(`${(usesFlats(k.tonic, k.mode) ? FLAT : SHARP)[k.tonic]}${k.mode === 'minor' ? 'm' : ''}`);
    return t.join(' ');
  }

  function progressionText() {
    const segs = progSegments();
    if (!segs.length) return '';
    const names = segs.map(name).join(' – ');
    const romans = segs.map(roman).join(' – ');
    const bpm = context.bpm();
    return `${names}  (${romans})  ·  ${keyName()}${bpm ? `  ·  ${Math.round(bpm)} BPM` : ''}`;
  }

  // --------------------------------------------------------------- wire ---

  $('#ch-down').onclick = () => setTranspose(transpose - 1);
  $('#ch-up').onclick = () => setTranspose(transpose + 1);
  $('#ch-tr').onclick = () => setTranspose(0);
  el.querySelectorAll('#ch-mode .seg-btn').forEach(
    (b) =>
      (b.onclick = () => {
        simple = b.dataset.v === 'simple';
        localStorage.setItem('chordSimple', simple ? '1' : '0');
        renderAll();
      }),
  );
  $('#ch-cur').onclick = () => curIdx >= 0 && playChord(curIdx);
  $('#ch-loop').onclick = () => data?.loop && onLoop(data.loop);
  $('#ch-copy').onclick = async (e) => {
    const text = progressionText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const btn = e.currentTarget;
      btn.textContent = 'Copied';
      setTimeout(() => (btn.textContent = 'Copy'), 1000);
    } catch {
      /* clipboard blocked */
    }
  };
  $('#ch-midi').onclick = () => {
    // Start on a bar line (whole bars before the first one, for any pickup)
    // so the chords sit on the DAW's grid.
    const P = data.beats_per_bar || 4;
    const first = data.bar_starts?.[0] ?? 0;
    const from = first - P * Math.ceil(first / P);
    download(midiFor(from, data.beats.length), `chords - full song - ${tags()}.mid`);
  };
  $('#ch-midi-loop').onclick = () => {
    const loop = data.loop;
    if (!loop) return;
    const P = data.beats_per_bar || 4;
    download(midiFor(loop.b0, loop.b0 + P * loop.bars), `chords - ${loop.bars} bar progression - ${tags()}.mid`);
  };

  function setTranspose(n) {
    transpose = Math.max(-11, Math.min(11, n));
    localStorage.setItem('chordTranspose', String(transpose));
    renderAll();
  }

  // Detected beats per bar for the current tempo fix (½× → 8, 2× → 2).
  const bpbFor = (mul) => (mul < 0.75 ? 8 : mul > 1.5 ? 2 : 4);
  let bpb = 4;

  async function load(id) {
    const want = bpbFor(context.bpmMul());
    if (id === jobId && want === bpb && (data || loading)) return loading;
    const sameJob = id === jobId;
    jobId = id;
    bpb = want;
    if (!sameJob) {
      data = null;
      $('#ch-body').hidden = true;
      $('#ch-status').hidden = false;
      $('#ch-status').textContent = 'Reading the chords…';
    }
    loading = (async () => {
      try {
        const r = await fetch(`${server}/jobs/${id}/chords${bpb === 4 ? '' : `?bpb=${bpb}`}`);
        if (!r.ok) throw new Error(r.status === 404 ? 'No stems to read chords from.' : `Server error ${r.status}`);
        const d = await r.json();
        if (id !== jobId || want !== bpb) return null;
        data = d;
        $('#ch-status').hidden = true;
        $('#ch-body').hidden = false;
        renderAll();
        onLoaded?.(d);
        return d;
      } catch (e) {
        if (id === jobId) $('#ch-status').textContent = `Couldn't read the chords: ${e.message}`;
        return null;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  return {
    load,
    update: (t) => update(t),
    refresh: () => data && renderAll(),
    redraw: () => data && update(context.pos(), true),
    reset() {
      jobId = null;
      data = null;
    },
    get data() {
      return data;
    },
  };
}
