// Uji DSP dengan sinyal sintetis: napas + drift + tremor + noise, timestamp tidak seragam.
const D = require('../js/dsp.js');
let seed = 1; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
let fail = 0;
for (const bpm of [8, 12, 16, 20, 25, 30]) {
  const ts = [], ys = [];
  let t = 0;
  while (t < 30) {
    t += 0.07 + 0.06 * (rnd() + 0.5); // ~10 fps, tidak seragam
    ys.push(Math.sin(2 * Math.PI * bpm / 60 * t) * 1.0 + 0.15 * t + 0.4 * Math.sin(2 * Math.PI * 1.2 * t) + 0.5 * rnd());
    ts.push(t);
  }
  const p = D.analyze(ts, ys, { preprocess: true });
  const r = D.analyze(ts, ys, { preprocess: false });
  const err = p.bpm == null ? 99 : Math.abs(p.bpm - bpm);
  console.log(`true=${bpm} proc=${p.bpm && p.bpm.toFixed(1)} raw=${r.bpm && r.bpm.toFixed(1)} err=${err.toFixed(1)}`);
  if (err > 2) fail++;
}
if (fail) { console.log('GAGAL', fail); process.exit(1); } else console.log('OK');
