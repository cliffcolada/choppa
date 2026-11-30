// Collects raw stereo PCM from the tab and posts it in ~4096-frame blocks.
class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 4096;
    this.left = new Float32Array(this.size);
    this.right = new Float32Array(this.size);
    this.pos = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') this.flush();
    };
  }

  flush() {
    if (this.pos === 0) return;
    const l = this.left.slice(0, this.pos);
    const r = this.right.slice(0, this.pos);
    this.port.postMessage([l, r], [l.buffer, r.buffer]);
    this.pos = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length) {
      const l = input[0];
      const r = input[1] || input[0];
      for (let i = 0; i < l.length; i++) {
        this.left[this.pos] = l[i];
        this.right[this.pos] = r[i];
        if (++this.pos === this.size) this.flush();
      }
    }
    return true;
  }
}

registerProcessor('recorder', RecorderProcessor);
