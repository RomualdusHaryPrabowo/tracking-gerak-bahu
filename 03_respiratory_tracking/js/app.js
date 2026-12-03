// Skrip klasik (bukan type=module) supaya bisa dibuka lewat file:// maupun https://.
// MediaPipe dimuat dengan import() dinamis, yang diizinkan dari skrip klasik.
let PoseLandmarker, FaceDetector, FilesetResolver;

const WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const POSE_MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
const OPENCV_URL = 'https://docs.opencv.org/4.10.0/opencv.js';

const WINDOW_SEC = 30;     // lebar grafik & jendela analisis
const MIN_SEC = 15;        // data minimum sebelum BPM ditampilkan
const BUF_SEC = 65;        // buffer sampel
const PROC_W = 320;        // lebar frame untuk optical flow (kecil = cepat)
const MIN_FRAME_MS = 60;   // batasi ~15 fps proses

const $ = id => document.getElementById(id);
const view = $('view'), vctx = view.getContext('2d');
const graph = $('graph'), gctx = graph.getContext('2d');
const video = document.createElement('video');
video.playsInline = true; video.muted = true;

const T = { on: false, start: 0, res: null, rows: [] };
const S = {
  method: 'A', running: false, ts: [], ys: [], t0: 0,
  pose: null, face: null, cvReady: false,
  roi: null,                       // {x,y,w,h} dalam piksel video
  lastAnalysis: null, lastBpmAt: 0, frames: 0, fpsT: performance.now(), lastProc: 0, lastPoseTs: 0,
  A: null,                         // state optical flow
  drag: null, overlay: { pts: [] }, accY: 0,
};

/* ---------------- pemuatan pustaka ---------------- */
const loadMsg = m => $('loadStatus').textContent = m;
const state = { cv: 'memuat', pose: 'memuat', face: 'memuat' };
function refreshLoad() {
  const bad = Object.values(state).some(v => v === 'gagal');
  loadMsg(`OpenCV.js: ${state.cv} · Pose: ${state.pose} · Face (ROI otomatis): ${state.face}` + (bad ? ' — periksa koneksi internet lalu muat ulang.' : ''));
}
refreshLoad();

function loadOpenCV() {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = OPENCV_URL; s.async = true;
    s.onerror = () => reject(new Error('opencv.js gagal dimuat'));
    s.onload = () => {
      if (typeof cv === 'undefined') return reject(new Error('cv tidak ada'));
      if (typeof cv.then === 'function') cv.then(m => { window.cv = m; resolve(); });
      else if (cv.Mat) resolve();
      else cv.onRuntimeInitialized = () => resolve();
    };
    document.head.appendChild(s);
  });
}
loadOpenCV().then(() => { S.cvReady = true; state.cv = 'siap'; refreshLoad(); })
  .catch(e => { console.error(e); state.cv = 'gagal'; refreshLoad(); });

(async () => {
  try {
    ({ PoseLandmarker, FaceDetector, FilesetResolver } = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs'));
    const fs = await FilesetResolver.forVisionTasks(WASM);
    const mk = (delegate) => PoseLandmarker.createFromOptions(fs, {
      baseOptions: { modelAssetPath: POSE_MODEL, delegate }, runningMode: 'VIDEO', numPoses: 1,
    });
    try { S.pose = await mk('GPU'); } catch { S.pose = await mk('CPU'); }
    state.pose = 'siap'; refreshLoad();
    try {
      S.face = await FaceDetector.createFromOptions(fs, {
        baseOptions: { modelAssetPath: FACE_MODEL, delegate: 'CPU' }, runningMode: 'VIDEO',
      });
      state.face = 'siap';
    } catch (e) { console.error(e); state.face = 'gagal'; }
    refreshLoad();
  } catch (e) { console.error(e); state.pose = 'gagal'; state.face = 'gagal'; refreshLoad(); }
})();

/* ---------------- kamera ---------------- */
$('btnStart').onclick = async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false });
    video.srcObject = stream; await video.play();
    view.width = video.videoWidth; view.height = video.videoHeight;
    $('ph').style.display = 'none';
    $('btnStart').disabled = true; $('btnStart').textContent = 'Kamera aktif';
    S.running = true; resetSignal(); setDefaultRoi();
    loop();
  } catch (e) {
    setStatus('Kamera tidak bisa diakses: ' + (e.message || e.name) + '. Izinkan kamera lalu coba lagi.');
  }
};

document.querySelectorAll('input[name=method]').forEach(r => r.onchange = () => {
  S.method = r.value; resetSignal();
  $('rowA').style.display = S.method === 'A' ? '' : 'none';
});
$('btnReset').onclick = resetSignal;
$('btnAuto').onclick = () => autoRoi(true);
['optPre', 'optRaw'].forEach(id => $(id).onchange = () => { S.lastBpmAt = 0; });
$('optClahe').onchange = resetSignal;

function resetSignal() {
  S.ts = []; S.ys = []; S.accY = 0; S.lastAnalysis = null; S.lastBpmAt = 0; T.on = false;
  freeA(); $('bpm').textContent = '--'; $('bpmRaw').textContent = '--'; $('nPk').textContent = '--';
  $('btnCsv').disabled = $('btnPng').disabled = true;
  setStatus(S.running ? 'Mengumpulkan data…' : 'Tekan “Mulai Kamera”.');
}
function setStatus(m) { $('status').textContent = m; }

/* ---------------- ROI (Metode A) ---------------- */
function setDefaultRoi() {
  const w = video.videoWidth, h = video.videoHeight;
  S.roi = { x: w * 0.12, y: h * 0.62, w: w * 0.76, h: h * 0.14 };
  freeA();
}
let faceTs = 0;
function autoRoi(manual) {
  if (!S.face || !S.running) { if (manual) setStatus('Detektor wajah belum siap, memakai ROI default.'); return; }
  faceTs = Math.max(faceTs + 1, Math.round(performance.now()));
  const r = S.face.detectForVideo(video, faceTs);
  const d = r.detections && r.detections[0];
  if (!d) { if (manual) setStatus('Wajah tidak terdeteksi. Geser ROI secara manual.'); return; }
  const b = d.boundingBox, vw = video.videoWidth, vh = video.videoHeight;
  const cx = b.originX + b.width / 2;
  const w = Math.min(vw, b.width * 3.2);
  const x = Math.max(0, Math.min(vw - w, cx - w / 2));
  const y = Math.min(vh - 10, b.originY + b.height * 1.15);   // tepat di bawah dagu = garis bahu
  S.roi = { x, y, w, h: Math.min(vh - y, b.height * 0.9) };
  freeA(); resetSeries();
  if (manual) setStatus('ROI diset dari wajah.');
}
function resetSeries() { S.ts = []; S.ys = []; S.accY = 0; S.lastAnalysis = null; }

view.addEventListener('pointerdown', e => {
  if (S.method !== 'A' || !S.running) return;
  const p = evPos(e); S.drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  view.setPointerCapture(e.pointerId);
});
view.addEventListener('pointermove', e => { if (S.drag) { const p = evPos(e); S.drag.x1 = p.x; S.drag.y1 = p.y; } });
view.addEventListener('pointerup', () => {
  if (!S.drag) return;
  const d = S.drag; S.drag = null;
  const x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1), w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
  if (w > 30 && h > 15) { S.roi = { x, y, w, h }; freeA(); resetSeries(); setStatus('ROI manual diset. Mengumpulkan data…'); }
});
function evPos(e) {
  const r = view.getBoundingClientRect();
  return { x: (e.clientX - r.left) * view.width / r.width, y: (e.clientY - r.top) * view.height / r.height };
}

/* ---------------- Metode A: Lucas-Kanade optical flow ---------------- */
const proc = document.createElement('canvas');
const pctx = proc.getContext('2d', { willReadFrequently: true });
let clahe = null;

function freeA() {
  if (S.A) { ['prev', 'p0'].forEach(k => S.A[k] && S.A[k].delete()); }
  S.A = null;
}

function grayFrame() {
  const sc = PROC_W / video.videoWidth;
  proc.width = PROC_W; proc.height = Math.round(video.videoHeight * sc);
  pctx.drawImage(video, 0, 0, proc.width, proc.height);
  const rgba = cv.matFromImageData(pctx.getImageData(0, 0, proc.width, proc.height));
  const gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY); rgba.delete();
  if ($('optClahe').checked) {
    if (!clahe) clahe = new cv.CLAHE(2.0, new cv.Size(8, 8));
    const eq = new cv.Mat(); clahe.apply(gray, eq); gray.delete();
    const bl = new cv.Mat(); cv.GaussianBlur(eq, bl, new cv.Size(5, 5), 0); eq.delete();
    return { gray: bl, sc };
  }
  return { gray, sc };
}

function seedPoints(gray, sc) {
  const r = S.roi;
  const x0 = Math.round(r.x * sc), y0 = Math.round(r.y * sc), x1 = Math.round((r.x + r.w) * sc), y1 = Math.round((r.y + r.h) * sc);
  const mask = cv.Mat.zeros(gray.rows, gray.cols, cv.CV_8UC1);
  cv.rectangle(mask, new cv.Point(x0, y0), new cv.Point(x1, y1), new cv.Scalar(255), -1);
  const corners = new cv.Mat();
  cv.goodFeaturesToTrack(gray, corners, 80, 0.01, 4, mask, 3, false, 0.04);
  mask.delete();
  return corners;
}

function stepA(t) {
  if (!S.cvReady) { setStatus('Menunggu OpenCV.js dimuat…'); return; }
  const { gray, sc } = grayFrame();
  const r = S.roi, W = r.w * sc;           // lebar ROI (px kecil) = satuan normalisasi
  if (!S.A) {
    const p0 = seedPoints(gray, sc);
    S.A = { prev: gray.clone(), p0, seededAt: t };
    S.overlay.pts = ptsOf(p0, sc); gray.delete(); return;
  }
  const A = S.A;
  const n = A.p0.rows;
  if (n < 4) { S.overlay.pts = []; setStatus('ROI kurang tekstur / tidak ada titik. Geser ROI ke garis bahu.'); A.p0.delete(); A.p0 = seedPoints(gray, sc); A.prev.delete(); A.prev = gray; return; }
  const p1 = new cv.Mat(), st = new cv.Mat(), er = new cv.Mat();
  const crit = new cv.TermCriteria(cv.TermCriteria_EPS | cv.TermCriteria_COUNT, 10, 0.03);
  cv.calcOpticalFlowPyrLK(A.prev, gray, A.p0, p1, st, er, new cv.Size(21, 21), 2, crit);
  const keep = [], dys = [];
  const x0 = r.x * sc - 10, x1 = (r.x + r.w) * sc + 10, y0 = r.y * sc - 10, y1 = (r.y + r.h) * sc + 10;
  for (let i = 0; i < n; i++) {
    if (!st.data[i]) continue;
    const px = p1.data32F[2 * i], py = p1.data32F[2 * i + 1];
    if (px < x0 || px > x1 || py < y0 || py > y1) continue;
    keep.push(px, py); dys.push(py - A.p0.data32F[2 * i + 1]);
  }
  p1.delete(); st.delete(); er.delete();
  if (dys.length >= 4) {
    // buang outlier (median ± 3 MAD) lalu ambil median gerak vertikal semua titik
    const m = DSP.median(dys), mad = DSP.median(dys.map(v => Math.abs(v - m))) || 1e-3;
    const good = dys.filter(v => Math.abs(v - m) <= 3 * mad + 0.05);
    const dy = good.length ? DSP.median(good) : m;
    S.accY += dy / W;                                  // posisi relatif (satuan: lebar ROI)
    push(t, -S.accY);                                  // minus: bahu naik (y piksel turun) = sinyal naik
  }
  const reseed = dys.length < 20 || (t - A.seededAt) > 6;   // cari titik baru berkala
  A.prev.delete(); A.prev = gray; A.p0.delete();
  if (reseed) { A.p0 = seedPoints(gray, sc); A.seededAt = t; S.overlay.pts = ptsOf(A.p0, sc); }
  else { A.p0 = cv.matFromArray(keep.length / 2, 1, cv.CV_32FC2, keep); S.overlay.pts = ptsOf(A.p0, sc); }
}
const ptsOf = (m, sc) => { const o = []; for (let i = 0; i < m.rows; i++) o.push([m.data32F[2 * i] / sc, m.data32F[2 * i + 1] / sc]); return o; };

/* ---------------- Metode B: MediaPipe Pose (landmark 11 & 12) ---------------- */
function stepB(t) {
  if (!S.pose) { setStatus('Menunggu model Pose dimuat…'); return; }
  S.lastPoseTs = Math.max(S.lastPoseTs + 1, Math.round(performance.now()));
  const res = S.pose.detectForVideo(video, S.lastPoseTs);
  const lm = res.landmarks && res.landmarks[0];
  S.overlay.pts = [];
  if (!lm) { setStatus('Tubuh tidak terdeteksi. Pastikan kedua bahu terlihat.'); return; }
  const L = lm[11], R = lm[12], vw = video.videoWidth, vh = video.videoHeight;
  if ((L.visibility ?? 1) < 0.5 || (R.visibility ?? 1) < 0.5) { setStatus('Bahu kurang terlihat. Mundur sedikit / perbaiki cahaya.'); }
  const width = Math.hypot((L.x - R.x) * vw, (L.y - R.y) * vh);   // lebar bahu (px) = normalisasi
  if (width < 20) return;
  const ymean = ((L.y + R.y) / 2) * vh;
  push(t, -ymean / width);                                         // bahu naik -> sinyal naik, tak bergantung jarak ke kamera
  S.overlay.pts = [[L.x * vw, L.y * vh], [R.x * vw, R.y * vh]];
}

/* ---------------- buffer, analisis, tampilan ---------------- */
function push(t, y) {
  S.ts.push(t); S.ys.push(y);
  while (S.ts.length && t - S.ts[0] > BUF_SEC) { S.ts.shift(); S.ys.shift(); }
}

function analyzeNow() {
  const n = S.ts.length;
  if (n < 10) return;
  const tEnd = S.ts[n - 1];
  let i0 = 0; while (i0 < n && tEnd - S.ts[i0] > WINDOW_SEC) i0++;
  const ts = S.ts.slice(i0), ys = S.ys.slice(i0);
  const span = ts[ts.length - 1] - ts[0];
  const pre = DSP.analyze(ts, ys, { preprocess: true });
  const raw = DSP.analyze(ts, ys, { preprocess: false });
  S.lastAnalysis = { pre, raw, span, usePre: $('optPre').checked };
  const a = S.lastAnalysis.usePre ? pre : raw;
  $('nPk').textContent = a.peaks ? a.peaks.length : '--';
  $('btnCsv').disabled = $('btnPng').disabled = false;
  if (span < MIN_SEC) {
    $('bpm').textContent = '--'; $('bpmRaw').textContent = '--';
    setStatus(`Mengumpulkan data… ${Math.floor(span)}/${MIN_SEC} detik`);
    return;
  }
  $('bpmRaw').textContent = raw.bpm ? raw.bpm.toFixed(1) : '--';
  if (a.bpm) {
    $('bpm').textContent = a.bpm.toFixed(1);
    setStatus(a.bpm < 6 || a.bpm > 40 ? 'Nilai di luar kisaran wajar, cek ROI/posisi dan kurangi gerakan.' : '');
  } else { $('bpm').textContent = '--'; setStatus('Sinyal napas belum jelas. Duduk tenang dan pastikan bahu terlihat.'); }
}

function drawGraph() {
  const W = graph.width, H = graph.height; gctx.clearRect(0, 0, W, H);
  gctx.strokeStyle = '#1f2d3b'; gctx.lineWidth = 1;
  for (let i = 1; i < 6; i++) { const x = i * W / 6; gctx.beginPath(); gctx.moveTo(x, 0); gctx.lineTo(x, H); gctx.stroke(); }
  gctx.beginPath(); gctx.moveTo(0, H / 2); gctx.lineTo(W, H / 2); gctx.stroke();
  const A = S.lastAnalysis; if (!A) return;
  const a = A.pre, tEnd = a.t[a.t.length - 1], tStart = tEnd - WINDOW_SEC;
  const X = t => (t - tStart) / WINDOW_SEC * W;
  const line = (ys, color, wd) => {
    const sd = DSP.std(ys) || 1, sc = (H * 0.38) / (2.5 * sd);
    gctx.strokeStyle = color; gctx.lineWidth = wd; gctx.beginPath();
    let started = false;
    ys.forEach((v, i) => { const x = X(a.t[i]), y = H / 2 - v * sc; if (x < 0) return; started ? gctx.lineTo(x, y) : (gctx.moveTo(x, y), started = true); });
    gctx.stroke();
  };
  if ($('optRaw').checked) line(A.raw.sig, '#64748b', 1);
  const cur = A.usePre ? a : A.raw;
  line(cur.sig, '#2dd4bf', 2);
  const sd = DSP.std(cur.sig) || 1, sc = (H * 0.38) / (2.5 * sd);
  gctx.fillStyle = '#fbbf24';
  (cur.peaks || []).forEach(p => { gctx.beginPath(); gctx.arc(X(cur.t[p]), H / 2 - cur.sig[p] * sc, 4, 0, 7); gctx.fill(); });
}

function drawOverlay() {
  vctx.drawImage(video, 0, 0, view.width, view.height);
  vctx.lineWidth = 2;
  if (S.method === 'A' && S.roi) {
    const r = S.drag ? { x: Math.min(S.drag.x0, S.drag.x1), y: Math.min(S.drag.y0, S.drag.y1), w: Math.abs(S.drag.x1 - S.drag.x0), h: Math.abs(S.drag.y1 - S.drag.y0) } : S.roi;
    vctx.strokeStyle = '#22c55e'; vctx.strokeRect(r.x, r.y, r.w, r.h);
    vctx.fillStyle = '#22c55e'; S.overlay.pts.forEach(([x, y]) => vctx.fillRect(x - 2, y - 2, 4, 4));
  } else if (S.method === 'B' && S.overlay.pts.length === 2) {
    const [[lx, ly], [rx, ry]] = S.overlay.pts;
    vctx.strokeStyle = '#fbbf24'; vctx.beginPath(); vctx.moveTo(lx, ly); vctx.lineTo(rx, ry); vctx.stroke();
    vctx.fillStyle = '#ef4444';
    [[lx, ly], [rx, ry]].forEach(([x, y]) => { vctx.beginPath(); vctx.arc(x, y, 7, 0, 7); vctx.fill(); });
  }
}

/* ---------------- loop utama ---------------- */
let faceTried = false;
function loop() {
  if (!S.running) return;
  const now = performance.now();
  if (now - S.lastProc >= MIN_FRAME_MS && video.readyState >= 2) {
    S.lastProc = now;
    const t = now / 1000;
    try {
      if (S.method === 'A') {
        if (!faceTried && S.face) { faceTried = true; autoRoi(false); }
        stepA(t);
      } else stepB(t);
    } catch (e) { console.error(e); }
    if (now - S.lastBpmAt > 1000) { S.lastBpmAt = now; analyzeNow(); }
    tickTest(now);
    S.frames++;
    if (now - S.fpsT > 1000) { $('fps').textContent = (S.frames * 1000 / (now - S.fpsT)).toFixed(0); S.frames = 0; S.fpsT = now; }
  }
  drawOverlay(); drawGraph();
  requestAnimationFrame(loop);
}

/* ---------------- mode tes 60 detik (untuk self-test) ---------------- */
function beep(f) {
  try { const a = new (window.AudioContext || window.webkitAudioContext)(), o = a.createOscillator();
    o.frequency.value = f; o.connect(a.destination); o.start(); o.stop(a.currentTime + 0.25); } catch {}
}
$('btnTest').onclick = () => {
  if (!S.running) { $('testBox').innerHTML = '<span style="color:#fbbf24">Klik "Mulai Kamera" dulu (dan izinkan kamera), baru tekan tombol ini.</span>'; return; }
  resetSeries(); T.on = true; T.start = performance.now(); T.res = null;
  $('testBox').innerHTML = 'Tes dimulai. Hitung napasmu sekarang…'; beep(880);
};
function tickTest(now) {
  if (!T.on) return;
  const el = (now - T.start) / 1000;
  if (el < 60) { $('testBox').innerHTML = `<b>Hitung napasmu sekarang!</b> Sisa ${Math.ceil(60 - el)} detik (Metode ${S.method})`; return; }
  T.on = false; beep(440);
  const a = DSP.analyze(S.ts, S.ys, { preprocess: $('optPre').checked });
  const span = S.ts.length ? S.ts[S.ts.length - 1] - S.ts[0] : 0;
  T.res = { method: S.method, pre: $('optPre').checked, n: a.peaks ? a.peaks.length : 0, bpm: a.bpm, span };
  const warn = span < 50 ? ' <span style="color:#fbbf24">(data kurang dari 50 detik, tracking sempat putus. Ulangi tes.)</span>' : '';
  $('testBox').innerHTML = `<b>Selesai.</b> Napas terdeteksi app: <b>${T.res.n}</b> kali, BPM app: <b>${a.bpm ? a.bpm.toFixed(1) : 'tidak terdeteksi'}</b>${warn}<br>` +
    `Hitungan manualmu (napas dalam 60 detik): <input id="manualIn" type="number" min="0" step="0.5" style="width:70px"> <button id="btnSaveRow" class="sec">Simpan ke tabel</button>`;
  $('btnSaveRow').onclick = () => {
    const m = parseFloat($('manualIn').value); if (isNaN(m) || !T.res.bpm) return;
    T.rows.push({ ...T.res, manual: m, err: Math.abs(T.res.bpm - m) }); renderRows(); $('testBox').textContent = 'Tersimpan. Ganti kecepatan napas/metode lalu tes lagi.';
  };
}
function renderRows() {
  $('rows').innerHTML = '<tr><th>#</th><th>Metode</th><th>Preproc.</th><th>Manual</th><th>BPM app</th><th>Error</th></tr>' +
    T.rows.map((r, i) => `<tr><td>${i + 1}</td><td>${r.method}</td><td>${r.pre ? 'ON' : 'OFF'}</td><td>${r.manual}</td><td>${r.bpm.toFixed(1)}</td><td>${r.err.toFixed(1)}</td></tr>`).join('');
  $('btnCopy').disabled = !T.rows.length;
}
$('btnCopy').onclick = () => {
  const md = '| # | Metode | Preprocessing | Hitung manual | BPM aplikasi | Error |\n|---|---|---|---|---|---|\n' +
    T.rows.map((r, i) => `| ${i + 1} | ${r.method} | ${r.pre ? 'ON' : 'OFF'} | ${r.manual} | ${r.bpm.toFixed(1)} | ${r.err.toFixed(1)} |`).join('\n');
  navigator.clipboard.writeText(md).then(() => $('btnCopy').textContent = 'Tersalin!', () => prompt('Salin manual:', md));
};

/* ---------------- ekspor untuk README ---------------- */
$('btnCsv').onclick = () => {
  const A = S.lastAnalysis; if (!A) return;
  let csv = 't_detik,mentah,hasil_preprocessing\n';
  A.pre.t.forEach((t, i) => csv += `${(t - A.pre.t[0]).toFixed(2)},${A.pre.raw[i].toFixed(5)},${A.pre.sig[i].toFixed(5)}\n`);
  dl(new Blob([csv], { type: 'text/csv' }), `sinyal_metode${S.method}.csv`);
};
$('btnPng').onclick = () => graph.toBlob(b => dl(b, `grafik_metode${S.method}_${$('optPre').checked ? 'pre' : 'mentah'}.png`));
function dl(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
