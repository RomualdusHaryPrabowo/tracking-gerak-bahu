# Tugas 3 — Respiratory Tracking dari Gerak Bahu

Mata kuliah STM IF25-40305. Ini aplikasi webcam live yang melacak gerak naik-turun bahu, mengubahnya jadi sinyal napas, lalu menghitung **napas per menit (BPM)**. Ada dua metode tracking yang dibandingkan: **A** (optical flow klasik) dan **B** (MediaPipe Pose).

- **URL aplikasi:** https://romualdusharyprabowo.github.io/tracking-gerak-bahu/03_respiratory_tracking/
- **Video demo:** https://drive.google.com/file/d/1wHWQjP1sFbhBjJpdLNFIJWZCciz5oOrN/view?usp=sharing

## Cara pakai
1. Buka URL di Chrome/Edge (HTTPS), klik **Mulai Kamera**, lalu izinkan akses webcam.
2. Duduk tegak 50–80 cm dari kamera, kedua bahu harus masuk frame, dan pakai baju yang kontras dengan latar.
3. Pilih **Metode A** atau **Metode B**. Tunggu ±15 detik ("mengumpulkan data…"), lalu angka BPM muncul dan diperbarui tiap 1 detik.
4. Metode A: kotak hijau = ROI bahu. ROI diset otomatis dari wajah, dan bisa dikoreksi dengan menyeret mouse di video.
5. Checkbox di sebelah kanan buat menyalakan/mematikan preprocessing supaya bisa dibandingkan. Tombol CSV/PNG menyimpan sinyal dan grafik.
6. Buat self-test, klik **Tes 60 detik**: ada beep di awal dan akhir, hitung napasmu selama itu, lalu masukkan hitungan manual dan klik **Simpan ke tabel**.

Jalankan lokal: `python -m http.server` di folder ini, lalu buka `http://localhost:8000` (kamera butuh `localhost` atau HTTPS).

## Rancangan Pipeline
Tujuan pipeline ini adalah mengubah gerak naik-turun bahu jadi laju napas. Satu napas itu satu gelombang di posisi vertikal bahu y(t). Masalahnya sinyal ini kecil dan campur aduk dengan gerakan badan, tremor, dan noise kamera. Jadi pipeline dibagi menjadi empat tahap: melacak bahu, membentuk sinyal, membersihkan sinyal, lalu menghitung laju napas.

**1. Melacak bahu.** Titik yang dilacak adalah bahu, bukan dada, karena bahu kelihatan jelas di webcam laptop, kontras dengan latar, dan naik waktu tarik napas. Ada dua cara yang dibandingkan:
- **Metode A (klasik):** frame dikecilkan ke lebar 320 px dan diubah ke grayscale biar cepat. Lalu dipakai CLAHE untuk menaikkan kontras tekstur baju dan dan blur 5×5 untuk meredam noise kamera, supaya titik fitur lebih stabil. Di dalam ROI bahu diambil maksimal 80 titik fitur (Shi-Tomasi) yang dilacak dengan optical flow Lucas-Kanade. ROI diisi otomatis dari kotak wajah (digeser ke bawah dagu), dan bisa dikoreksi manual dengan drag mouse.
- **Metode B (pose):** MediaPipe Pose Landmarker memberi titik bahu kiri (11) dan kanan (12). Posisi vertikal keduanya dirata-rata.

**2. Membentuk sinyal y(t).**
- Di Metode A, gerak vertikal tiap titik dihitung antar-frame. Titik yang geraknya jauh menyimpang dari kebanyakan titik (lebih dari 3 kali MAD dari median) dibuang, lalu diambil **median**-nya, karena satu titik yang salah lacak tidak boleh merusak sinyal. Gerak antar-frame itu lalu dijumlahkan (diakumulasi) jadi posisi.
- Di Metode B, posisi bahu dibagi **jarak bahu kiri-kanan**.
- Keduanya dinormalisasi (lebar ROI di A, lebar bahu di B) supaya amplitudo tidak berubah waktu orang maju atau mundur dari kamera. Tandanya dibalik supaya bahu naik = sinyal naik.

**3. Membersihkan sinyal (preprocessing).** FPS webcam tidak konstan, jadi tiap sampel disimpan bersama timestamp, lalu di-*resample* ke 10 Hz dengan interpolasi linear. Napas cuma 0.1–0.7 Hz, jadi 10 Hz sudah jauh di atas batas Nyquist. Urutannya:
1. **Detrend linier**, untuk membuang drift lambat (postur bergeser, error akumulasi optical flow) yang kalau dibiarkan menutupi gelombang napas.
2. **Band-pass Butterworth orde 2, 0.1–0.7 Hz**, dijalankan maju-mundur (filtfilt) supaya puncak tidak bergeser. Napas manusia sekitar 6–42 kali per menit, jadi yang di luar pita ini (tremor, getaran kamera, noise) dibuang.
3. **Moving average 0.5 detik**, untuk menghaluskan sisa riak supaya satu napas tidak kebaca jadi dua puncak.

**4. Menghitung laju napas.** Puncak sinyal dicari dengan jarak minimum 1.43 detik (kebalikan dari 0.7 Hz) dan tinggi minimal 0.25 kali simpangan baku sinyal, supaya riak kecil tidak ikut terhitung. Laju napas = 60 dibagi **median** jarak antar puncak. Dipakai median, bukan rata-rata, supaya satu puncak yang terlewat atau kelebihan tidak bikin angkanya melompat. Analisis memakai jendela 30 detik terakhir, dan angka baru ditampilkan setelah data minimal 15 detik.

Peak counting dipilih karena mudah dijelaskan: satu puncak sama dengan satu napas. Kelemahannya sensitif terhadap noise, makanya preprocessing penting.

Diagramnya:

```
Webcam (frame + timestamp)
   │
   ├─ Metode A: grayscale → CLAHE → blur → Lucas-Kanade pada titik fitur di ROI
   │            → median dy semua titik → akumulasi → y(t)  (satuan: lebar ROI)
   └─ Metode B: MediaPipe Pose, landmark 11 & 12 → rata-rata y bahu
                → dibagi jarak bahu kiri-kanan → y(t)
   │
   ▼
Resample ke 10 Hz (interpolasi linear)  →  detrend linier
   →  band-pass Butterworth 0.1–0.7 Hz (filtfilt)  →  moving average 0.5 s
   →  deteksi puncak (jarak min 1/0.7 s, tinggi > 0.25·σ)  →  BPM = 60 / median(interval puncak)
```

| Langkah | Alasan | Kalau dihapus |
|---|---|---|
| Titik bahu (bukan dada) | Bahu terlihat jelas di webcam laptop, kontras dengan latar, dan naik saat inhalasi | Dada tertutup baju/tidak kontras, sinyal lemah |
| Median dy semua titik di ROI (A) | Satu titik bisa salah lacak; median kebal outlier | Titik salah lacak merusak sinyal |
| CLAHE + blur sebelum tracking (A) | Menaikkan kontras tekstur baju dan meredam noise kamera supaya titik fitur stabil | Titik fitur lebih sedikit/berisik pada cahaya redup |
| Normalisasi lebar ROI (A) / lebar bahu (B) | Amplitudo tidak bergantung jarak orang ke kamera | Amplitudo berubah saat orang maju/mundur |
| Timestamp + resample 10 Hz | FPS webcam tidak konstan; filter butuh sampel seragam | Filter dan hitung periode jadi bergeser |
| Detrend | Posisi bahu hanyut pelan (postur, akumulasi error optical flow) | Drift menutupi gelombang napas |
| Band-pass 0.1–0.7 Hz | Napas manusia ≈ 6–42 napas/menit; gerakan lain di luar pita itu (tremor ≥1 Hz) dibuang | Puncak palsu dari tremor dan noise |
| filtfilt (maju-mundur) | Fase nol, sehingga puncak tidak bergeser | Puncak bergeser, interval terdistorsi |
| Moving average 0.5 s | Menghaluskan sisa riak sebelum cari puncak | Puncak ganda kecil |
| Median interval puncak | Satu puncak terlewat/palsu tidak merusak rata-rata | BPM melompat |

**Parameter utama:** resample 10 Hz · jendela 30 s · minimal 15 s data sebelum BPM tampil · band-pass 0.1–0.7 Hz (orde 2, dua arah) · smoothing 0.5 s · jarak puncak minimum 1.43 s · ambang puncak 0.25·σ · Metode A: frame 320 px, maks 80 titik, jendela LK 21×21, 2 level piramida, re-seed titik tiap 6 s.

## Sebelum vs sesudah preprocessing
Pipeline diuji dulu dengan data sintetis (`tests/dsp.test.js`: napas + drift + tremor 1.2 Hz + noise + timestamp tidak seragam):

| BPM sebenarnya | Tanpa preprocessing | Dengan preprocessing |
|---|---|---|
| 8 | 36.4 | 8.0 |
| 12 | 35.3 | 12.0 |
| 16 | 27.9 | 16.7 |
| 20 | 24.0 | 20.0 |
| 25 | 24.5 | 25.0 |
| 30 | 33.3 | 30.0 |

Pipeline juga diuji di Chrome dengan video webcam sintetis (tekstur bergeser sinusoidal 15 napas/menit), dan Metode A membaca **15.0 BPM**.

Grafik dari webcam asli (hijau = sinyal yang dipakai untuk menghitung, titik kuning = napas terdeteksi):

| Metode A, preprocessing OFF | Metode A, preprocessing ON |
|---|---|
| ![A mentah](img/grafik_metodeA_mentah.png) | ![A preprocessing](img/grafik_metodeA_pre.png) |

| Metode B, preprocessing OFF |
|---|
| ![B mentah](img/grafik_metodeB_mentah.png) |

Pada Metode B tanpa preprocessing, sinyal bergerigi (jitter landmark) dan muncul puncak ganda yang berdekatan (dua titik kuning di awal grafik). Pada Metode A dengan preprocessing, gelombang halus dan satu puncak per napas.

## Self-test
Napas dihitung manual sendiri selama 60 detik, dilakukan bersamaan dengan fitur **Tes 60 detik** di aplikasi (beep awal dan akhir). BPM aplikasi diambil dari median interval puncak pada data 60 detik itu.

| # | Metode | Preprocessing | Hitung manual (napas/60 s) | BPM aplikasi | Error |
|---|---|---|---|---|---|
| 1 | A | ON | 10 | 10.3 | 0.3 |
| 2 | A | ON | 16 | 11.9 | 4.1 |
| 3 | A | ON | 23 | 16.2 | 6.8 |
| 4 | B | ON | 13 | 12.8 | 0.2 |
| 5 | B | ON | 13 | 12.8 | 0.2 |
| 6 | B | ON | 11 | 20.0 | 9.0 |
| 7 | B | ON | 16 | 15.8 | 0.2 |
| 8 | B | OFF | 17 | 16.0 | 1.0 |

Ringkasan (preprocessing ON): rata-rata error Metode A = **3.7** napas/menit (3 tes); Metode B = **2.4** (4 tes), median **0.2**. Tanpa tes #6, rata-rata error Metode B = 0.2.

## Kesimpulan
- **Metode terbaik: B (MediaPipe Pose)** pada pengujian ini. Tiga dari empat tes berada dalam 0.2 napas/menit dari hitungan manual, dan akurasinya tidak turun saat napas lebih cepat (16 napas: 15.8). Dugaan penyebabnya: landmark bahu langsung memberi posisi bahu, dan dinormalisasi lebar bahu.
- **Metode A akurat pada napas lambat** (10 → 10.3), tetapi **mengecil terlalu rendah saat napas makin cepat** (16 → 11.9, 23 → 16.2). Dugaannya, gerakan bahu pada napas cepat lebih kecil/dangkal sehingga optical flow dan filter menghasilkan puncak yang terlewat. Hal ini belum diverifikasi lebih jauh.
- **Metode B punya satu kegagalan besar** (tes #6: manual 11, aplikasi 20.0). Penyebab pastinya belum diselidiki. Kemungkinan jitter landmark atau gerakan badan yang terhitung sebagai napas. Jadi B lebih akurat rata-rata tetapi tidak sepenuhnya stabil.
- **Efek preprocessing:** pada sintetis sangat jelas (tabel di atas: tanpa preprocessing error sampai 28 napas/menit, dengan preprocessing hampir 0). Pada webcam asli, satu tes OFF (Metode B) hanya selisih kecil (error 1.0 vs 0.2 pada tes ON dengan kecepatan hampir sama), jadi bukti dari data asli **lemah**. Bukti visualnya terlihat di grafik: tanpa preprocessing sinyal B bergerigi dengan puncak ganda, dengan preprocessing sinyal A halus. Preprocessing OFF belum diuji untuk Metode A di banyak kecepatan.
- Pengujian hanya dilakukan satu orang, satu sesi, satu kamera, sehingga kesimpulan bersifat indikatif.

## Keterbatasan
- Gerakan badan besar (menunduk, bicara, menoleh) mengacaukan sinyal; band-pass tidak bisa membedakannya dari napas yang lambat.
- Metode A bergantung pada tekstur baju di ROI dan cahaya; baju polos/redup membuat sedikit titik fitur.
- Metode B butuh kedua bahu terlihat penuh; MediaPipe bisa "melompat" pada pencahayaan buruk.
- Perlu ≥15 detik data, jadi respons terhadap perubahan laju napas lambat. Estimasi kurang akurat di bawah ±6 atau di atas ±40 napas/menit.
- Bukan alat medis.

## Privasi
Semua pemrosesan berjalan di browser pengguna. Video tidak disimpan maupun dikirim ke server. Pustaka dan model (OpenCV.js, MediaPipe) diunduh dari CDN saat halaman dibuka.

## Teknologi
OpenCV.js 4.10 (`calcOpticalFlowPyrLK`, `goodFeaturesToTrack`, CLAHE), MediaPipe Tasks Vision 0.10.14 (Pose Landmarker lite, Face Detector hanya untuk menaruh ROI awal), JavaScript murni, GitHub Pages.

## Bagian yang dibantu AI
Kode (antarmuka, akses kamera, grafik, integrasi OpenCV.js dan MediaPipe, implementasi filter, serta tes) ditulis dengan bantuan Claude (Anthropic). Draf penjelasan pipeline di atas juga dibantu AI. Pilihan desainnya diputuskan sendiri oleh penulis lewat diskusi dengan AI: Lucas-Kanade untuk Metode A, ROI otomatis dari wajah plus koreksi manual, peak counting untuk menghitung BPM, dan deploy di GitHub Pages. Pengujian di webcam dan penghitungan napas manual dilakukan sendiri oleh penulis.
