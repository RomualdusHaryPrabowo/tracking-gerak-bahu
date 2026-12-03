/* dsp.js - pemrosesan sinyal napas (tanpa dependensi, jalan di browser & Node).
 *
 * Alur: sampel (t, y) tidak seragam -> resample 10 Hz -> detrend -> band-pass
 * 0.1-0.7 Hz (filtfilt) -> smoothing -> peak counting -> BPM.
 */
(function (root) {
  'use strict';

  const FS = 10; // Hz, frekuensi resample seragam (napas <0.7 Hz, jauh di atas Nyquist)

  // Resample sampel bertimestamp (detik) ke grid seragam FS Hz dengan interpolasi linear.
  function resample(ts, ys, fs) {
    fs = fs || FS;
    const n = ts.length;
    if (n < 2) return { t: [], y: [] };
    const t0 = ts[0], t1 = ts[n - 1];
    const out = { t: [], y: [] };
    let j = 0;
    for (let t = t0; t <= t1; t += 1 / fs) {
      while (j < n - 2 && ts[j + 1] < t) j++;
      const dt = ts[j + 1] - ts[j];
      const a = dt > 0 ? (t - ts[j]) / dt : 0;
      out.t.push(t);
      out.y.push(ys[j] + Math.min(Math.max(a, 0), 1) * (ys[j + 1] - ys[j]));
    }
    return out;
  }

  // Hilangkan tren linier (least squares) -> membuang drift lambat.
  function detrend(y) {
    const n = y.length;
    if (n < 2) return y.slice();
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) { sx += i; sy += y[i]; sxx += i * i; sxy += i * y[i]; }
    const den = n * sxx - sx * sx;
    const b = den ? (n * sxy - sx * sy) / den : 0;
    const a = (sy - b * sx) / n;
    return y.map((v, i) => v - (a + b * i));
  }

  function movingAverage(y, w) {
    w = Math.max(1, Math.round(w));
    if (w === 1) return y.slice();
    const n = y.length, out = new Array(n), h = Math.floor(w / 2);
    let sum = 0, cnt = 0, lo = 0, hi = -1;
    for (let i = 0; i < n; i++) {
      const L = Math.max(0, i - h), H = Math.min(n - 1, i + h);
      while (hi < H) { hi++; sum += y[hi]; cnt++; }
      while (lo < L) { sum -= y[lo]; lo++; cnt--; }
      out[i] = sum / cnt;
    }
    return out;
  }

  // Biquad Butterworth orde-2 (RBJ cookbook). type: 'lp' | 'hp'
  function biquad(type, fc, fs) {
    const w0 = 2 * Math.PI * fc / fs, cosw = Math.cos(w0), sinw = Math.sin(w0);
    const alpha = sinw / (2 * Math.SQRT1_2);
    let b0, b1, b2;
    if (type === 'lp') { b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = b0; }
    else { b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = b0; }
    const a0 = 1 + alpha;
    return { b: [b0 / a0, b1 / a0, b2 / a0], a: [1, -2 * cosw / a0, (1 - alpha) / a0] };
  }

  function lfilter(f, x) {
    const y = new Array(x.length).fill(0);
    let x1 = x[0], x2 = x[0], y1 = x[0] * 0, y2 = 0;
    // inisialisasi state dengan nilai pertama agar transien kecil
    y1 = x[0]; y2 = x[0];
    for (let i = 0; i < x.length; i++) {
      const v = f.b[0] * x[i] + f.b[1] * x1 + f.b[2] * x2 - f.a[1] * y1 - f.a[2] * y2;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
    }
    return y;
  }

  // filtfilt: maju-mundur -> fase nol (puncak tidak bergeser), dengan padding refleksi.
  function filtfilt(f, x) {
    const n = x.length, pad = Math.min(n - 1, 30);
    const ext = [];
    for (let i = pad; i >= 1; i--) ext.push(2 * x[0] - x[i]);
    for (let i = 0; i < n; i++) ext.push(x[i]);
    for (let i = 1; i <= pad; i++) ext.push(2 * x[n - 1] - x[n - 1 - i]);
    let y = lfilter(f, ext);
    y.reverse(); y = lfilter(f, y); y.reverse();
    return y.slice(pad, pad + n);
  }

  function bandpass(y, lo, hi, fs) {
    fs = fs || FS;
    if (y.length < 8) return y.slice();
    let out = filtfilt(biquad('hp', lo, fs), y);
    out = filtfilt(biquad('lp', hi, fs), out);
    return out;
  }

  function std(y) {
    const n = y.length; if (!n) return 0;
    const m = y.reduce((a, b) => a + b, 0) / n;
    return Math.sqrt(y.reduce((a, b) => a + (b - m) * (b - m), 0) / n);
  }

  // Cari puncak lokal: tinggi > thr, dan jarak antar puncak >= minDist sampel.
  function findPeaks(y, minDist, thr) {
    const cand = [];
    for (let i = 1; i < y.length - 1; i++)
      if (y[i] > thr && y[i] >= y[i - 1] && y[i] > y[i + 1]) cand.push(i);
    // greedy: pertahankan puncak tertinggi dulu
    cand.sort((a, b) => y[b] - y[a]);
    const kept = [];
    for (const c of cand) if (kept.every(k => Math.abs(k - c) >= minDist)) kept.push(c);
    return kept.sort((a, b) => a - b);
  }

  function median(a) {
    const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // BPM dari interval puncak (median interval -> kebal 1 puncak palsu).
  function bpmFromPeaks(peaks, fs) {
    fs = fs || FS;
    if (peaks.length < 3) return null;
    const iv = [];
    for (let i = 1; i < peaks.length; i++) iv.push((peaks[i] - peaks[i - 1]) / fs);
    return { bpm: 60 / median(iv), peaks: peaks.length };
  }

  /* Pipeline lengkap.
   * ts, ys : sampel mentah (detik, posisi vertikal ternormalisasi)
   * opt    : { preprocess:true, lo:0.1, hi:0.7, smoothSec:0.5, windowSec:30 }
   * return : { t, raw, sig, peaks, bpm }  (t,raw,sig di grid FS Hz)
   */
  function analyze(ts, ys, opt) {
    opt = Object.assign({ preprocess: true, lo: 0.1, hi: 0.7, smoothSec: 0.5, windowSec: 30 }, opt || {});
    const r = resample(ts, ys, FS);
    if (r.y.length < 20) return { t: r.t, raw: r.y, sig: r.y, peaks: [], bpm: null };
    const raw = r.y;
    let sig;
    if (opt.preprocess) {
      sig = detrend(raw);
      sig = bandpass(sig, opt.lo, opt.hi, FS);
      sig = movingAverage(sig, opt.smoothSec * FS);
    } else {
      sig = raw.map(v => v - raw.reduce((a, b) => a + b, 0) / raw.length); // hanya dibuat nol-mean
    }
    const sd = std(sig);
    const minDist = Math.round(FS / opt.hi);        // 1/0.7 Hz ~ 1.43 s antar napas
    const peaks = findPeaks(sig, minDist, 0.25 * sd);
    const res = bpmFromPeaks(peaks, FS);
    return { t: r.t, raw, sig, peaks, bpm: res ? res.bpm : null, nPeaks: peaks.length };
  }

  const api = { FS, resample, detrend, movingAverage, bandpass, findPeaks, bpmFromPeaks, analyze, std, median };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DSP = api;
})(typeof self !== 'undefined' ? self : this);
