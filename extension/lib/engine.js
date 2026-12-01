// Audio engine for the Studio: one-shot voices, the FX chain and helpers
// shared by live playback (AudioContext) and export (OfflineAudioContext).

export const STEPS_PER_BAR = 16;

const DELAY_BEATS = { '1/16': 0.25, '1/8': 0.5, '3/16': 0.75, '1/4': 1 };

export const DEFAULT_FX = {
  filter: { on: false, cutoff: 70, res: 20 },
  drive: { on: false, amount: 35 },
  crush: { on: false, amount: 40 },
  delay: { on: false, time: '1/8', feedback: 40, mix: 30 },
  reverb: { on: false, size: 45, mix: 25 },
};

function tanhCurve(k) {
  const n = 2048;
  const c = new Float32Array(n);
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.tanh(k * x) / norm;
  }
  return c;
}

function stairCurve(bits) {
  const n = 4096;
  const c = new Float32Array(n);
  const steps = Math.pow(2, bits) / 2;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.round(x * steps) / steps;
  }
  return c;
}

export function makeImpulse(ctx, seconds, seed = 1) {
  const sr = ctx.sampleRate;
  const len = Math.max(1, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(2, len, sr);
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = rand() * Math.pow(1 - i / len, 2.5);
  }
  return buf;
}

// Input → filter → drive → crush → (dry + delay + reverb) → level → output
export function buildFx(ctx) {
  const input = ctx.createGain();
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  const drive = ctx.createWaveShaper();
  drive.oversample = '2x';
  const crush = ctx.createWaveShaper();
  const post = ctx.createGain();
  const dry = ctx.createGain();
  const delay = ctx.createDelay(4);
  const feedback = ctx.createGain();
  const delayWet = ctx.createGain();
  const conv = ctx.createConvolver();
  const revWet = ctx.createGain();
  const level = ctx.createGain();

  input.connect(filter).connect(drive).connect(crush).connect(post);
  post.connect(dry).connect(level);
  post.connect(delay);
  delay.connect(feedback).connect(delay);
  delay.connect(delayWet).connect(level);
  post.connect(conv).connect(revWet).connect(level);

  let lastSize = null;
  let lastDrive = null;
  let lastCrush = null;

  function set(fx, bpm, lvl) {
    const nyq = ctx.sampleRate / 2 - 100;
    const f = fx.filter;
    filter.frequency.value = f.on ? Math.min(nyq, 60 * Math.pow(300, f.cutoff / 100)) : nyq;
    filter.Q.value = f.on ? 0.7 + (f.res / 100) * 16 : 0.0001;

    const dk = fx.drive.on && fx.drive.amount > 0 ? fx.drive.amount : 0;
    if (dk !== lastDrive) {
      drive.curve = dk ? tanhCurve(1 + (dk / 100) * 24) : null;
      lastDrive = dk;
    }
    const ck = fx.crush.on ? Math.round(12 - (fx.crush.amount / 100) * 10) : 0;
    if (ck !== lastCrush) {
      crush.curve = ck ? stairCurve(ck) : null;
      lastCrush = ck;
    }

    const d = fx.delay;
    delay.delayTime.value = Math.min(4, (DELAY_BEATS[d.time] || 0.5) * (60 / bpm));
    feedback.gain.value = d.on ? (d.feedback / 100) * 0.85 : 0;
    delayWet.gain.value = d.on ? d.mix / 100 : 0;

    const r = fx.reverb;
    if (r.on && r.size !== lastSize) {
      conv.buffer = makeImpulse(ctx, 0.4 + (r.size / 100) * 3.6);
      lastSize = r.size;
    }
    revWet.gain.value = r.on ? (r.mix / 100) * 1.2 : 0;
    dry.gain.value = 1;
    level.gain.value = Math.pow(lvl / 100, 1.5) * 1.2;
  }

  return { input, output: level, set };
}

// Longest tail the FX can add, for rendering one-shots.
export function fxTail(fx, bpm) {
  let t = 0.05;
  if (fx.delay.on) t = Math.max(t, (DELAY_BEATS[fx.delay.time] || 0.5) * (60 / bpm) * 6);
  if (fx.reverb.on) t = Math.max(t, 0.4 + (fx.reverb.size / 100) * 3.6);
  return Math.min(t, 6);
}

export function playVoice(ctx, dest, buffer, { when, rate = 1, gain = 1, dur = Infinity }) {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.playbackRate.value = rate;
  const g = ctx.createGain();
  src.connect(g).connect(dest);
  const d = Math.max(0.01, Math.min(dur, buffer.duration / rate));
  const rel = Math.min(0.015, d * 0.3);
  g.gain.setValueAtTime(gain, when);
  g.gain.setValueAtTime(gain, when + d - rel);
  g.gain.linearRampToValueAtTime(0, when + d);
  src.start(when);
  src.stop(when + d + 0.02);
  return src;
}

// Cut a one-shot out of a stem with short fades (and optionally reversed).
export function sliceOneShot(source, start, end, reverse = false) {
  const sr = source.sampleRate;
  const a = Math.max(0, Math.floor(start * sr));
  const b = Math.min(source.length, Math.max(a + 32, Math.floor(end * sr)));
  const len = b - a;
  const out = new AudioBuffer({ numberOfChannels: source.numberOfChannels, length: len, sampleRate: sr });
  const fadeIn = Math.min(len >> 2, Math.floor(sr * 0.002));
  const fadeOut = Math.min(len >> 2, Math.floor(sr * 0.008));
  for (let ch = 0; ch < source.numberOfChannels; ch++) {
    const src = source.getChannelData(ch).subarray(a, b);
    const dst = out.getChannelData(ch);
    dst.set(src);
    if (reverse) dst.reverse();
    for (let i = 0; i < fadeIn; i++) dst[i] *= i / fadeIn;
    for (let i = 0; i < fadeOut; i++) dst[len - 1 - i] *= i / fadeOut;
  }
  return out;
}

// Simple onset detector: energy flux peaks. Returns [{t, s}] (time, strength).
export function detectHits(buffer) {
  const sr = buffer.sampleRate;
  const hop = 256;
  const win = 1024;
  const chans = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) chans.push(buffer.getChannelData(c));
  const frames = Math.max(0, Math.floor((buffer.length - win) / hop));
  const energy = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = 0;
    const o = f * hop;
    for (let i = 0; i < win; i += 2) {
      let v = 0;
      for (const ch of chans) v += ch[o + i];
      e += v * v;
    }
    energy[f] = Math.log1p(1000 * (e / (win / 2)));
  }
  const flux = new Float32Array(frames);
  for (let f = 1; f < frames; f++) flux[f] = Math.max(0, energy[f] - energy[f - 1]);
  let mean = 0;
  for (const v of flux) mean += v;
  mean /= Math.max(1, frames);
  let sd = 0;
  for (const v of flux) sd += (v - mean) ** 2;
  sd = Math.sqrt(sd / Math.max(1, frames));
  const thresh = mean + 1.2 * sd;
  const minGap = Math.floor((0.06 * sr) / hop);
  const hits = [];
  let last = -minGap;
  for (let f = 2; f < frames - 2; f++) {
    const v = flux[f];
    if (v > thresh && v >= flux[f - 1] && v >= flux[f + 1] && v >= flux[f - 2] && v >= flux[f + 2] && f - last >= minGap) {
      // Onset sits a little before the energy peak.
      hits.push({ t: Math.max(0, (f * hop + win / 4) / sr - 0.005), s: v });
      last = f;
    }
  }
  return hits;
}
