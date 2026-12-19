# Rencana Pembuatan Headless `.exe` Estimator Panjang Layout (Integrasi AJT)

**Tanggal:** 17 Desember 2026  
**Target Aplikasi:** `Auto-Gang-Sheet-Agent.exe` (Background Service / Tanpa UI)

---

## 1. Latar Belakang & Tujuan

Saat ini aplikasi **Auto Gang Sheet Builder (`Auto-Gang-Sheet.exe`)** sudah berjalan lancar di PC Print dengan engine nesting `sparrow.exe` yang efisien dan konsisten. Namun, alur kerjanya masih **manual** (membuka browser, import JSON, lalu melihat panjang hasil layout).

**Kendala di lapangan:**
- Ketika **tim potong** meminta estimasi panjang / sample print, mereka harus menunggu operator membuka aplikasi lokal dan melakukan import manual.

**Solusi yang direncanakan:**
- Membuat **1 file `.exe` terpisah tanpa tampilan UI (*headless*)** yang memakai **"otak" perhitungan yang sama persis** dengan aplikasi utama (CorelDRAW QR parser + *auto-trim* + ekstraktor poligon + `sparrow.exe`).
- Terhubung langsung dengan **Backend (BE) AJT**: menerima payload JSON berisi daftar `linkDesign` dan `ukuran`, menghitung susunan layout optimal di background, lalu mengembalikan **panjang totalnya saja (cm)** ke sistem AJT.

---

## 2. Format Data (Kontrak Awal dengan BE AJT)

### Request JSON (dari AJT → Headless `.exe`)
Contoh input dasar:
```json
[
  {
    "linkDesign": "https://s3.alamjaya.tech/design-cdr/contoh-design-1.cdr",
    "ukuran": ["M", "L"]
  },
  {
    "linkDesign": "https://s3.alamjaya.tech/design-cdr/contoh-design-2.cdr",
    "ukuran": ["M"]
  }
]
```

*(Opsional jika nanti lebar roll/gap ingin dinamis per request:)*
```json
{
  "rollWidthCm": 180,
  "gapCm": 0,
  "designs": [
    {
      "linkDesign": "https://s3.alamjaya.tech/design-cdr/contoh-design-1.cdr",
      "ukuran": ["M", "L"]
    }
  ]
}
```

### Response JSON (dari Headless `.exe` → AJT)
```json
{
  "ok": true,
  "totalLengthCm": 225.4,
  "rollWidthCm": 180,
  "totalPieces": 18,
  "computeTimeMs": 16400
}
```

---

## 3. Arsitektur Headless `.exe`

```
[BE AJT] ──(JSON: linkDesign + ukuran)──► [Auto-Gang-Sheet-Agent.exe (Windows Background)]
                                                │
                                                ├─► 1. FIFO Queue (Antrian agar CorelDRAW aman)
                                                ├─► 2. Cek Cache Poligon (linkDesign + ukuran)
                                                ├─► 3. Download .cdr & Ekstrak via CorelDRAW QR (jika belum di-cache)
                                                ├─► 4. Auto-Trim & Kontur Poligon (Server-side Node.js)
                                                └─► 5. Nesting via sparrow.exe (x86-64 portable)
                                                │
[BE AJT] ◄──(JSON: totalLengthCm)───────────────┘
```

### Komponen yang Dibundel di dalam `.exe`
- `node.exe` (runtime standalone — PC target tidak perlu install Node.js).
- `sparrow.exe` versi portable `x86-64` (engine nesting 2D — PC target tidak perlu install Rust).
- `scripts/extract-cdr-qr.ps1` (skrip pembacaan objek & QR dari file `.cdr` via CorelDRAW lokal).
- Server HTTP/Worker ringan di Node.js (tanpa Next.js, tanpa React, tanpa browser).

### Fitur Wajib untuk Stabilitas Produksi
1. **FIFO Job Queue (Antrian)**  
   CorelDRAW COM di Windows hanya stabil jika diakses **1 proses dalam 1 waktu**. Antrian memastikan jika ada beberapa request bersamaan dari tim potong, semuanya diproses berurutan tanpa tabrakan/crash.
2. **Cache Poligon per `(linkDesign, ukuran)`**  
   Jika `linkDesign` yang sama diminta lagi, hasil kontur poligon langsung diambil dari cache lokal tanpa perlu membuka CorelDRAW ulang — waktu hitung turun drastis menjadi ~5–15 detik.
3. **Auto-Start & Logging**  
   Bisa dijalankan otomatis di background saat Windows menyala, disertai log sederhana untuk monitoring error/durasi.

---

## 4. Mekanisme Koneksi & Konfigurasi (Socket.IO)

Koneksi antara **BE AJT** dan **`Auto-Gang-Sheet-Agent.exe`** menggunakan **Socket.IO** (mengikuti pola `printagent` yang sudah berjalan di AJT), sehingga tidak memerlukan *port forwarding* / Cloudflare Tunnel dan aman dari HTTP timeout.

### 1. Kontrak Event Socket.IO
- **Namespace:** `/layout-agent` *(terpisah dari `/agent` milik printer label `gudang` agar tidak saling memutus koneksi).*
- **Autentikasi:** `socket.handshake.auth.token === process.env.AGENT_TOKEN`.
- **BE AJT → Agent (`job:new`):**  
  Mengirim `{ jobId, designs, rollWidthCm?, gapCm? }`. Agent langsung membalas ACK `{ accepted: true }` dalam `< 5 detik` lalu memasukkan job ke antrian FIFO.
- **Agent → BE AJT (`job:status`):**
  - Saat mulai: `{ jobId, status: "processing" }`
  - Saat selesai: `{ jobId, status: "done", totalLengthCm, rollWidthCm, totalPieces, computeTimeMs }`
  - Jika gagal: `{ jobId, status: "failed", message: "..." }`

### 2. Format `.env` Agent (di samping `.exe`)
```env
# ===== Koneksi ke BE =====
BE_URL=https://api-dev.alamjaya.tech
AGENT_TOKEN=10b7a951835d8700a945ad07407f387dc3efe3749ce02ff73ad6e20cb6da1ca0

# ===== Konfigurasi Default Layout =====
ROLL_WIDTH_CM=180
GAP_CM=0
SPARROW_TIME_SEC=15
```

### 3. Poin yang Masih Perlu Dikonfirmasi dengan Tim BE AJT
1. **Parameter Lebar Roll & Jarak:**  
   Apakah lebar roll selalu tetap (`180 cm` / `60 cm` dari `.env`), atau ikut dikirim dari AJT di setiap payload `job:new` (`rollWidthCm`, `gapCm`)?
2. **Aturan Pencocokan `"ukuran"` di Dalam File `.cdr`:**
   - Apakah semua objek pola di `.cdr` selalu memiliki QR code yang mengandung kode ukuran (mis. `-M-`, `-L-`, `-XL-`, `-XXL-`) seperti format *Import JSON AJT* saat ini?
   - Jika ukuran yang sama muncul lebih dari sekali (misal `["M", "M", "L"]`), apakah dihitung sebagai `qty = 2` untuk `M` dan `qty = 1` untuk `L`?
   - Bagaimana jika satu `linkDesign` memiliki beberapa bagian untuk 1 ukuran (misal badan depan, belakang, lengan, kupluk ukuran `M`): apakah semuanya otomatis ikut masuk ketika `"M"` diminta?

---

## 5. Catatan Tambahan
- Aplikasi utama (`Auto-Gang-Sheet.exe`) tetap berjalan terpisah dan tidak terganggu logikanya.
- Syarat PC yang menjalankan headless `.exe`: Windows 64-bit dengan **CorelDRAW** terpasang (untuk membaca file `.cdr` asli dari `linkDesign`).
