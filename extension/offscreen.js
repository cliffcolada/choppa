// Offscreen document: captures tab audio, keeps it audible, records PCM,
// encodes WAV and uploads it to the local separation server.

const SAMPLE_RATE = 44100; // Demucs' native rate – avoids resampling.

let ctx = null;
let stream = null;
let worklet = null;
let chunksL = [];
let chunksR = [];

async function start(streamId) {
  await teardown();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId },
    },
    video: false,
  });

  ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  await ctx.audioWorklet.addModule('recorder-worklet.js');
  const source = ctx.createMediaStreamSource(stream);

  // Tab capture mutes the tab, so route it back to the speakers.
  source.connect(ctx.destination);

  worklet = new AudioWorkletNode(ctx, 'recorder', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2,
    channelCountMode: 'explicit',
  });
  chunksL = [];
  chunksR = [];
  worklet.port.onmessage = (e) => {
    chunksL.push(e.data[0]);
    chunksR.push(e.data[1]);
  };
  // Keep the worklet in the render graph without making it audible.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(worklet).connect(mute).connect(ctx.destination);
}

async function flushWorklet() {
  if (!worklet) return;
  const before = chunksL.length;
  worklet.port.postMessage('flush');
  // Wait briefly for the final block to arrive.
  for (let i = 0; i < 20 && chunksL.length === before; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function teardown() {
  stream?.getTracks().forEach((t) => t.stop());
  if (ctx && ctx.state !== 'closed') await ctx.close();
  stream = ctx = worklet = null;
}

function concat(chunks) {
  const len = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Float32Array(len);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function encodeWav(left, right, sampleRate) {
  const frames = left.length;
  const bytesPerSample = 2;
  const blockAlign = 2 * bytesPerSample;
  const dataSize = frames * blockAlign;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));

  str(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 2, true); // stereo
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataSize, true);

  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (const ch of [left, right]) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

async function stopAndUpload(server, model, title) {
  await flushWorklet();
  const sampleRate = ctx?.sampleRate || SAMPLE_RATE;
  await teardown();

  const left = concat(chunksL);
  const right = concat(chunksR);
  chunksL = [];
  chunksR = [];
  if (left.length < sampleRate * 0.5) throw new Error('Recording too short – play the track while recording.');

  const wav = encodeWav(left, right, sampleRate);
  const form = new FormData();
  form.append('file', wav, 'original.wav');
  form.append('model', model);
  form.append('title', title || '');

  let res;
  try {
    res = await fetch(`${server}/separate`, { method: 'POST', body: form });
  } catch {
    throw new Error('Could not reach the separation server. Is it running (server/run.sh)?');
  }
  if (!res.ok) throw new Error(`Server error ${res.status}: ${await res.text()}`);
  const job = await res.json();
  return { jobId: job.id, duration: left.length / sampleRate };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return;
  let p;
  if (msg.type === 'start') p = start(msg.streamId).then(() => ({}));
  else if (msg.type === 'stop') p = stopAndUpload(msg.server, msg.model, msg.title);
  else if (msg.type === 'cancel') p = teardown().then(() => ({}));
  else return;
  p.then((r) => sendResponse({ ok: true, ...r })).catch((e) =>
    sendResponse({ ok: false, error: e.message })
  );
  return true;
});
