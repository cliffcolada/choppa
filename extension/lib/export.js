// File encoders: 24-bit WAV and Standard MIDI File (format 0).

export function encodeWav(buffer) {
  const ch = buffer.numberOfChannels;
  const n = buffer.length;
  const sr = buffer.sampleRate;
  const bps = 3;
  const dataSize = n * ch * bps;
  const out = new DataView(new ArrayBuffer(44 + dataSize));
  const str = (o, s) => [...s].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  out.setUint32(4, 36 + dataSize, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, ch, true);
  out.setUint32(24, sr, true);
  out.setUint32(28, sr * ch * bps, true);
  out.setUint16(32, ch * bps, true);
  out.setUint16(34, 24, true);
  str(36, 'data');
  out.setUint32(40, dataSize, true);
  const chans = [...Array(ch).keys()].map((c) => buffer.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, chans[c][i]));
      const v = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff);
      out.setUint8(o, v & 0xff);
      out.setUint8(o + 1, (v >> 8) & 0xff);
      out.setUint8(o + 2, (v >> 16) & 0xff);
      o += 3;
    }
  }
  return new Blob([out.buffer], { type: 'audio/wav' });
}

function vlq(n) {
  const bytes = [n & 0x7f];
  while ((n >>= 7)) bytes.unshift((n & 0x7f) | 0x80);
  return bytes;
}

// notes: [{tick, dur, pitch, vel}] (vel 1–127)
export function encodeMidi(notes, { bpm, ppq = 96, name = 'Chrome Sampler' }) {
  const events = [];
  for (const n of notes) {
    events.push({ t: n.tick, d: [0x90, n.pitch, n.vel] });
    events.push({ t: n.tick + Math.max(1, n.dur), d: [0x80, n.pitch, 0] });
  }
  // note-offs before note-ons at the same tick
  events.sort((a, b) => a.t - b.t || (a.d[0] === 0x80 ? -1 : 1));

  const track = [];
  const usPerQ = Math.round(60000000 / bpm);
  const title = [...new TextEncoder().encode(name)];
  track.push(0, 0xff, 0x03, ...vlq(title.length), ...title);
  track.push(0, 0xff, 0x51, 0x03, (usPerQ >> 16) & 0xff, (usPerQ >> 8) & 0xff, usPerQ & 0xff);
  track.push(0, 0xff, 0x58, 0x04, 4, 2, 24, 8);
  let last = 0;
  for (const e of events) {
    track.push(...vlq(e.t - last), ...e.d);
    last = e.t;
  }
  track.push(0, 0xff, 0x2f, 0x00);

  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, (ppq >> 8) & 0xff, ppq & 0xff];
  const len = track.length;
  const trk = [0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff];
  return new Blob([new Uint8Array([...header, ...trk, ...track])], { type: 'audio/midi' });
}
