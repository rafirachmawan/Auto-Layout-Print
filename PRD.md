# Product Requirements Document (PRD): Sistem Otomatisasi Layouting DTF (Auto Gang Sheet Builder)

**Versi Dokumen:** 1.0  
**Status:** Siap Pengembangan (MVP)  
**Target Pengguna:** Operator Produksi DTF, Admin Vendor Sablon/Konveksi, Desainer Grafis Konveksi  
**Tujuan Utama:** Memangkas waktu penyusunan *gang sheet* DTF dari hitungan belasan menit (manual di CorelDRAW/Photoshop) menjadi di bawah 30 detik secara otomatis melalui browser, sekaligus meminimalkan pemborosan bahan PET film.

---

## 1. Latar Belakang & Masalah Pengguna
Operator produksi DTF sering menghadapi kendala operasional berikut saat menerima banyak file desain dari klien:
* **Proses Manual Lambat:** Membuka CorelDRAW/Photoshop, melakukan *crop* area transparan satu per satu, mengatur ukuran fisik (cm), dan menyusun puluhan logo/desain ke dalam kanvas roll 60 cm memakan waktu 10–25 menit per lembar.
* **Pemborosan Bahan PET Film:** Susunan manual yang kurang rapat menyisakan banyak ruang kosong (*wasted space*), meningkatkan biaya bahan baku per meter.
* **Human Error Ukuran & Jumlah:** Kesalahan *resize* proporsional, kelupaan *qty* pesanan, atau margin terlalu mepet sehingga desain terpotong saat digunting.
* **Ketergantungan Software Berat:** Operator di meja mesin cetak sering menggunakan PC spesifikasi standar yang berat jika harus membuka file vektor/raster berukuran puluhan *gigabyte*.

---

## 2. Sasaran Produk (*Success Metrics*)
* **Kecepatan Komputasi:** Proses *upload*, *auto-trim*, dan kalkulasi tata letak untuk hingga 50 item desain selesai dalam **< 3 detik** di browser.
* **Efisiensi Bahan:** Tingkat kepadatan area cetak (*material utilization*) mencapai minimal **75%–85%** pada kombinasi desain standar.
* **Akurasi Cetak 1:1:** File ekspor (PDF/PNG) memiliki dimensi fisik yang 100% presisi saat dibaca oleh software RIP (*Maintop, Photoprint, AcroRIP, CADlink*).

---

## 3. Alur Pengguna (*User Flow*)

```text
[1. Unggah File PNG] ──▶ [2. Auto-Trim & Deteksi Dimensi] ──▶ [3. Atur Lebar Jadi (cm) & Qty]
                                                                           │
[6. Ekspor PDF/PNG RIP] ◀── [5. Preview Kanvas & Estimasi Biaya] ◀── [4. Konfigurasi Roll & Packing]
```

1. Pengguna masuk ke halaman **Auto Gang Sheet Builder** (tanpa perlu instalasi software).
2. Pengguna memilih atau *drag-and-drop* banyak file PNG sekaligus (*batch upload*).
3. Sistem otomatis memotong margin transparan di sekeliling tiap gambar, menampilkan *thumbnail*, resolusi piksel bersih, dan ukuran fisik bawaan (300 DPI).
4. Pengguna mengisi **Lebar Desain Jadi (cm)** (tinggi menyesuaikan rasio secara otomatis) dan **Jumlah (Qty)** per desain.
5. Pengguna memilih preset **Lebar Roll** (misal: 60 cm atau 30 cm), **Margin Kanan-Kiri**, **Jarak Antar Desain**, serta opsi **Boleh Diputar 90°**.
6. Kanvas pratinjau (*live preview*) otomatis menyusun seluruh desain dan menampilkan total panjang film terpakai (cm & meter) beserta estimasi biaya.
7. Pengguna mengunduh file **PDF 1:1** atau **PNG 300 DPI** siap masuk mesin RIP, atau menyimpan data ke daftar Order/Invoice.

---

## 4. Spesifikasi Fungsional (*Functional Requirements*)

### 4.1. Manajemen Unggah & Auto-Trim Gambar
| ID | Fitur | Deskripsi & Aturan Bisnis | Prioritas |
| :--- | :--- | :--- | :--- |
| **FR-01** | Batch Upload PNG | Mendukung unggah banyak file sekaligus (`multiple` input & *drag-and-drop*). Format utama: `.png` (mendukung kanal transparansi). Maksimal ukuran per file: 50 MB. | P0 (Wajib) |
| **FR-02** | Auto-Trim Transparansi | Sistem otomatis memindai piksel dengan nilai *alpha* > 10 untuk menentukan *bounding box* terluar (`minX, minY, maxX, maxY`), lalu memotong ruang kosong transparan di sekeliling gambar agar tidak memakan ruang saat disusun. | P0 (Wajib) |
| **FR-03** | Peringatan Resolusi Rendah | Jika rasio piksel bersih terhadap ukuran cetak fisik menghasilkan kepadatan di bawah **150 DPI**, tampilkan badge peringatan kuning (*"Resolusi rendah, berisiko pecah"*). | P1 |

### 4.2. Pengaturan Ukuran & Jumlah Item
| ID | Fitur | Deskripsi & Aturan Bisnis | Prioritas |
| :--- | :--- | :--- | :--- |
| **FR-04** | Input Lebar Jadi (cm) | Pengguna menginput lebar fisik yang diinginkan (misal: `9` cm untuk logo dada, `28` cm untuk punggung). Tinggi dihitung otomatis menggunakan kunci rasio aspek (*aspect ratio lock*): $\text{Tinggi} = \text{Lebar} \times (\text{PxTinggi} / \text{PxLebar})$. | P0 (Wajib) |
| **FR-05** | Default Ukuran Asli | Jika input lebar dikosongkan, sistem menghitung ukuran fisik otomatis berdasarkan standar **300 DPI**: $\text{cm} = (\text{Piksel} / 300) \times 2.54$. | P0 (Wajib) |
| **FR-06** | Pengaturan Qty & Duplikasi | Input angka kuantitas (`min: 1`, `max: 500` per item). Tersedia tombol hapus item dan tombol *"Reset Semua"*. | P0 (Wajib) |
| **FR-07** | Kunci Orientasi Per Item | Opsi per item untuk mengunci orientasi (*Jangan putar item ini*) meskipun opsi rotasi global aktif (berguna untuk desain bertekstur atau arah serat tertentu). | P2 |

### 4.3. Konfigurasi Media Roll & Algoritma Packing
| ID | Fitur | Deskripsi & Aturan Bisnis | Prioritas |
| :--- | :--- | :--- | :--- |
| **FR-08** | Preset & Custom Lebar Roll | Pilihan cepat: **Roll 60 cm** (area cetak efektif 58 cm), **Roll 30 cm** (area cetak efektif 28 cm), atau **Custom** (input bebas). | P0 (Wajib) |
| **FR-09** | Margin Samping & Jarak Desain | Input **Sisa Kanan-Kiri (cm)** (default: `1` cm per sisi) dan **Jarak Antar Desain / Gap (cm)** (default: `0.5` cm atau `1` cm) untuk ruang gunting operator. | P0 (Wajib) |
| **FR-10** | Opsi Rotasi 90° Global | Checkbox *"Boleh diputar 90° untuk menghemat film"*. Jika dicentang, algoritma mengevaluasi orientasi $(W, H)$ dan $(H, W)$ untuk mencari sisa ruang terkecil. Jika tidak dicentang, semua desain disusun tegak sesuai orientasi asli agar mudah digunting operator. | P0 (Wajib) |
| **FR-11** | Algoritma 2D Strip Packing | Menggunakan algoritma *MaxRects (Best Top-Left / Best Short Side Fit)* dengan pengurutan awal berdasarkan sisi terpanjang (*Longest Side First*). Hasil susunan diperbarui secara *real-time* (< 500 ms) setiap kali parameter berubah. | P0 (Wajib) |
| **FR-12** | Validasi Lebar Maksimal | Jika ada desain yang lebar maupun tingginya melebihi area cetak efektif roll, sistem menampilkan pesan error spesifik (*"Desain X melebihi lebar area cetak 58 cm"*) dan menandai item tersebut. | P0 (Wajib) |

### 4.4. Kanvas Pratinjau & Output Cetak
| ID | Fitur | Deskripsi & Aturan Bisnis | Prioritas |
| :--- | :--- | :--- | :--- |
| **FR-13** | Interactive Preview Canvas | Menampilkan visualisasi lembar roll lengkap dengan penggaris (*ruler*) dalam satuan cm di sisi atas dan kiri, garis batas margin cetak, serta kotak batas (*bounding box*) tiap desain. Mendukung fitur *Zoom In / Zoom Out* dan *Pan*. | P0 (Wajib) |
| **FR-14** | Ringkasan Metrik & Kalkulasi Harga | Menampilkan: Total Jumlah Desain (pcs), Total Panjang Film Terpakai (cm & meter), Persentase Efisiensi Ruang (%), dan Estimasi Tagihan (jika pengguna mengisi harga per meter/cm). | P0 (Wajib) |
| **FR-15** | Ekspor PDF Skala 1:1 | Menghasilkan dokumen PDF dengan ukuran halaman persis `Lebar Roll × (Panjang Terpakai + Margin Atas/Bawah)` dalam satuan *points* ($1\text{ cm} = 28.3465\text{ pt}$). Gambar disematkan pada resolusi piksel asli tanpa kompresi *lossy*. | P0 (Wajib) |
| **FR-16** | Ekspor PNG 300 DPI | Menghasilkan satu file gambar PNG beresolusi 300 DPI siap masuk software RIP (*Maintop/AcroRIP*). Jika panjang > 200 cm, pemrosesan dialihkan ke *backend worker* untuk mencegah *browser crash*. | P1 |
| **FR-17** | Garis Potong (*Cut Marks*) Opsional | Opsi menambahkan garis bantu tipis/putus-putus di sekeliling *bounding box* atau batas antar baris untuk memudahkan pemotongan manual dengan gunting/cutter. | P2 |

---

## 5. Spesifikasi Non-Fungsional (*Non-Functional Requirements*)
* **Performa & Memori Browser:**
  * Pemrosesan *auto-trim* dan *packing* harus berjalan di dalam **Web Worker** agar *thread* utama UI tetap responsif dan tidak membeku (*freeze*) saat memproses puluhan gambar beresolusi tinggi.
  * Gunakan `URL.createObjectURL()` dan `ImageBitmap` alih-alih menyimpan banyak string Base64 raksasa di state React/Vue untuk menghemat RAM browser.
* **Kompatibilitas Software RIP:**
  * File PDF yang dihasilkan wajib menggunakan ruang warna **RGB** (standar RIP DTF modern seperti *CADlink Digital Factory* dan *Maintop*) tanpa profil warna aneh yang menggeser saturasi tinta putih.
* **Isolasi & Keamanan File:**
  * File desain klien yang diproses di server (untuk ekspor PNG besar) harus dihapus otomatis dari penyimpanan sementara (*temporary storage*) maksimal **24 jam** setelah selesai diunduh.

---

## 6. Struktur Data & Arsitektur Sistem

### 6.1. Skema Data Utama (JSON / TypeScript)
```json
{
  "jobId": "gs_20261212_001",
  "clientName": "Vendor Baju - 8-3",
  "clientWhatsapp": "6281234567890",
  "config": {
    "rollWidthCm": 60,
    "sideMarginCm": 1,
    "topBottomMarginCm": 1,
    "gapCm": 1,
    "allowRotation": true,
    "pricePerMeter": 45000
  },
  "items": [
    {
      "id": "item_01",
      "fileName": "tes dtf 4.png",
      "originalPx": { "w": 3000, "h": 3000 },
      "trimmedPx": { "w": 2464, "h": 2721 },
      "targetCm": { "w": 25.0, "h": 27.61 },
      "qty": 3,
      "dpiWarning": false
    }
  ],
  "result": {
    "totalItemsPlaced": 19,
    "totalLengthCm": 142.5,
    "totalLengthMeter": 1.43,
    "efficiencyPercent": 81.4,
    "estimatedPrice": 64350
  }
}
```

### 6.2. Rekomendasi Tech Stack
* **Frontend:** Next.js / React + TypeScript + Tailwind CSS.
* **Canvas & Pemrosesan Client:** HTML5 Canvas API + Web Workers (untuk *auto-trim* & kalkulasi algoritma *MaxRects*).
* **Generator PDF Client/Server:** `pdf-lib` (untuk merakit PDF 1:1 secara instan langsung di browser tanpa membebani server).
* **Backend (Opsional untuk Penyimpanan Riwayat & Render PNG Besar):** Node.js + `sharp` (untuk *compositing* gambar PNG 300 DPI berkecepatan tinggi) + PostgreSQL/SQLite.

---

## 7. Antarmuka Pengguna (*Wireframe* Tata Letak Layar)
Layar dibagi menjadi **2 Kolom Utama** (*Split View* di desktop, bertumpuk di mobile):

1. **Panel Kiri — Kontrol & Daftar Desain (Lebar ~40%):**
   * **Bagian 1: Upload & Daftar Desain:** Tombol *Choose Files / Drop PNG*, diikuti daftar kartu item berisi: *Thumbnail*, Nama File + Dimensi Piksel Bersih, Input `Lebar Jadi (cm)`, Input `Jumlah (Qty)`, dan tombol Hapus (`X`).
   * **Bagian 2: Pengaturan Film / Roll:** Dropdown `Lebar Roll` (`60 cm (area cetak 58)` / `30 cm (area cetak 28)`), Input `Sisa Kanan-Kiri (cm)`, Input `Jarak Antar Desain (cm)`, dan Checkbox `Boleh diputar untuk menghemat film`.
   * **Bagian 3: Info Klien & Harga (Opsional):** Input `Nama Klien`, `No. WhatsApp`, dan `Harga per Meter` untuk membuat rincian tagihan otomatis.
2. **Panel Kanan — Kanvas Pratinjau & Aksi Ekspor (Lebar ~60%):**
   * **Header Statistik:** Menampilkan `Total Panjang: 142,5 cm (1,43 m)`, `Total Desain: 19 pcs`, `Efisiensi Area: 81,4%`, serta tombol `Zoom +/-`.
   * **Area Kanvas Utama:** Latar belakang papan catur (*checkerboard*) transparan dengan garis penggaris cm di atas dan samping, menampilkan susunan desain secara visual.
   * **Footer Aksi:** Tombol utama **`Download PDF Siap Cetak (1:1)`**, tombol sekunder **`Download PNG 300 DPI`**, dan tombol **`Salin Rincian ke WhatsApp`**.

---

## 8. Rencana Pengembangan Bertahap (*Roadmap*)
* **Fase 1 — MVP (Minggu 1–2):** *Batch upload* PNG, *auto-trim* piksel transparan, algoritma *MaxRects packing* dengan opsi rotasi 90°, *live preview* kanvas, dan ekspor PDF 1:1 via browser (`pdf-lib`).
* **Fase 2 — Optimasi Produksi (Minggu 3):** *Web Worker* untuk pemrosesan massal tanpa *lag*, indikator peringatan DPI rendah, *cut marks* opsional, dan generator pesan rincian tagihan ke WhatsApp.
* **Fase 3 — Fitur Lanjutan (Minggu 4+):** Modul **Raster DTF (Halftone)** untuk penghapusan warna hitam otomatis pada kaos gelap, riwayat penyimpanan order ke database, serta integrasi papan status produksi (*Masuk → Cetak → Press → Kirim*).