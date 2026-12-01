// Pattern generator for the sequencer. Notes are {step, row, len, vel}:
// step = 16th-note index, row = scale degree (0 = root), len in steps.

export const PATTERNS = [
  { id: 'basic', label: 'Basic', steps: [0, 4, 8, 12] },
  { id: 'offbeat', label: 'Offbeat', steps: [2, 6, 10, 14] },
  { id: 'chop', label: 'Chop', steps: [0, 2, 3, 6, 8, 10, 11, 14] },
  { id: 'gallop', label: 'Gallop', steps: [0, 2, 3, 4, 6, 7, 8, 10, 11, 12, 14, 15] },
  { id: '332', label: '3-3-2', steps: [0, 3, 6, 8, 11, 14] },
  { id: 'sparse', label: 'Sparse', steps: null },
];

export const ROWS = 15; // two octaves of scale degrees + the top root

export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
};

export function degreeToSemis(deg, scale) {
  const oct = Math.floor(deg / 7);
  return scale[((deg % 7) + 7) % 7] + 12 * oct;
}

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (r, arr) => arr[Math.floor(r() * arr.length)];

function barSteps(pattern, r, bar) {
  if (pattern.id === 'sparse') {
    const pool = [0, 3, 6, 7, 10, 12, 13];
    const n = 2 + Math.floor(r() * 2);
    const set = new Set([0]);
    while (set.size < n) set.add(pick(r, pool));
    return [...set].sort((a, b) => a - b);
  }
  const steps = pattern.steps.slice();
  // Vary later bars a little so longer patterns don't feel copy-pasted.
  if (bar > 0 && r() < 0.5) {
    if (r() < 0.5 && steps.length > 3) {
      steps.splice(1 + Math.floor(r() * (steps.length - 1)), 1);
    } else {
      const free = [...Array(16).keys()].filter((s) => !steps.includes(s));
      if (free.length) steps.push(pick(r, free));
    }
  }
  return steps.sort((a, b) => a - b);
}

export function generate({ mode, patternId, bars, length, minor, seed }) {
  const r = rng(seed);
  const pattern = PATTERNS.find((p) => p.id === patternId) || PATTERNS[0];
  const progression = minor ? [0, 5, 2, 6] : [0, 4, 5, 3]; // i–VI–III–VII / I–V–vi–IV
  const notes = [];
  let deg = minor ? 0 : 0;

  for (let bar = 0; bar < bars; bar++) {
    const steps = barSteps(pattern, r, bar);
    const chordRoot = progression[bar % progression.length];
    steps.forEach((s, k) => {
      const start = bar * 16 + s;
      const next = k + 1 < steps.length ? bar * 16 + steps[k + 1] : (bar + 1) * 16;
      const gap = Math.max(1, next - start);
      const len =
        length === 'short' ? 1 : length === 'long' ? gap : r() < 0.5 ? 1 : Math.max(1, Math.min(gap, 2 + Math.floor(r() * gap)));
      let vel = s % 4 === 0 ? 0.92 : 0.7;
      vel = Math.min(1, Math.max(0.3, vel + (r() - 0.5) * 0.14));

      if (mode === 'rhythm') {
        notes.push({ step: start, row: 0, len, vel });
      } else if (mode === 'melody') {
        if (k === 0) {
          // Land on a chord tone at the start of each bar.
          deg = chordRoot + pick(r, [0, 2, 4, 7]);
        } else {
          deg += pick(r, [-2, -1, -1, 0, 1, 1, 2, 3, -3]);
        }
        deg = Math.max(0, Math.min(ROWS - 3, deg));
        notes.push({ step: start, row: deg, len, vel });
      } else {
        for (const iv of [0, 2, 4]) notes.push({ step: start, row: chordRoot + iv, len, vel: vel * 0.85 });
      }
    });
  }
  return notes;
}
