# Rencana Implementasi — Payload Baru `.agent` → BE AJT & Aturan Roll 120 pcs (`kainKe`)

> Tanggal: 30 Desember 2026  
> Status: **Siap diimplementasikan** (belum diubah di kode — semua fitur sebelumnya sudah ter-build di `dist/Auto-Gang-Sheet.exe` & `dist/Auto-Gang-Sheet-Agent.exe`).

---

## 1. Aturan Bisnis Utama

1. **Kapasitas 1 Roll Kain = Maksimal `120 pcs` utuh per warna** (untuk kaos = 4 bagian × 120 pcs = 480 bagian per roll).
   - Total produksi per warna (gabungan seluruh ukuran + tambahan) `≤ 120 pcs` → semua masuk **`kainKe: 1`**.
   - Begitu melewati `120 pcs` → otomatis pecah ke roll berikutnya:
     - `1–120 pcs` → `kainKe: 1`
     - `121–240 pcs` → `kainKe: 2`
     - `241–360 pcs` → `kainKe: 3`, dst.
   - Jumlah gelaran pada warna yang memakai > 1 roll dibagi proporsional ke `kainKe: 1`, `kainKe: 2`, dst.
   - Label warna pada `spreadingSteps` menyertakan nomor roll, misal: `[KB (BIRU) ke-1]`, `[KB (BIRU) ke-2]`, `[KP (PUTIH) ke-1]`.

2. **`targetStok` vs `stokTambahan`:**
   - **`targetStok`** (punya `idPermintaan`):
     - Field: `idPermintaan`, `kodeProduk`, `kategoriSlug`, `warna`, **`kainKe`**, `ukuran`, `jumlah` (target order di roll tersebut), **`jumlahTambahan`** (kelebihan pcs utuh dari ukuran yang diminta pada roll tersebut, `0` jika pas).
     - Jika 1 permintaan order melewati kapasitas sisa roll `kainKe: 1` (120 pcs), `targetStok` otomatis dipecah menjadi baris `kainKe: 1` dan `kainKe: 2` (masing-masing membawa `idPermintaan` yang sama + `kainKe` masing-masing).
   - **`stokTambahan`** (menggantikan `cadanganStok` lama, tanpa `idPermintaan`):
     - Menampung stok tambahan/cadangan pcs utuh (mis. ukuran yang tidak ada di permintaan awal warna tersebut atau stok tambahan roll berikutnya).
     - Field: `kodeProduk`, `kategoriSlug`, `warna`, **`kainKe`**, `ukuran`, `jumlah`, `jumlahTambahan`.

3. **Struktur Payload Selalu Konsisten (Dikirim Meskipun Kosong):**
   - Jika Kanvas Utama sudah 0 sisa (tidak perlu pelengkap):
     - `panjangPelengkap`: `0`
     - `totalGelaran.totalGelaranPelengkap`: `[]`
     - `spreadingSteps.spreadingStepsPelengkap`: `[]`
     - `layout.layoutPelengkap`: `null`
     - `stokTambahan`: `[]` (jika tidak ada stok tambahan)

---

## 2. Kontrak Payload Resmi `.agent` → BE AJT (`job:status`)

```json
{
  "idPermintaanPola": "e5c0d4fd-de91-4cf5-a3ce-4feb7ec795d2",
  "panjang": 541.3,
  "panjangPelengkap": 96.8,
  "totalGelaran": {
    "totalGelaranUtama": [
      { "warna": "PUTIH", "kainKe": 1, "jumlahGelaran": 10 },
      { "warna": "BIRU", "kainKe": 1, "jumlahGelaran": 8 },
      { "warna": "BIRU", "kainKe": 2, "jumlahGelaran": 8 }
    ],
    "totalGelaranPelengkap": [
      { "warna": "PUTIH", "kainKe": 1, "jumlahGelaran": 2 },
      { "warna": "BIRU", "kainKe": 1, "jumlahGelaran": 1 }
    ]
  },
  "targetStok": [
    {
      "idPermintaan": "33333333-1096-44b2-ab4b-6f4a1319c103",
      "kodeProduk": "KP",
      "kategoriSlug": "kaos",
      "warna": "PUTIH",
      "kainKe": 1,
      "ukuran": "XL",
      "jumlah": 100,
      "jumlahTambahan": 20
    },
    {
      "idPermintaan": "44444444-1096-44b2-ab4b-6f4a1319c104",
      "kodeProduk": "KB",
      "kategoriSlug": "kaos",
      "warna": "BIRU",
      "kainKe": 1,
      "ukuran": "XL",
      "jumlah": 80,
      "jumlahTambahan": 10
    }
  ],
  "stokTambahan": [
    {
      "kodeProduk": "KB",
      "kategoriSlug": "kaos",
      "warna": "BIRU",
      "kainKe": 2,
      "ukuran": "XL",
      "jumlah": 80,
      "jumlahTambahan": 10
    }
  ],
  "spreadingSteps": {
    "spreadingStepsUtama": [
      "1. [KB (BIRU) ke-1] Bawah: Gelar 7 glr × 541.3 cm (0.0–541.3 cm · Zona 1–2)",
      "2. [KP (PUTIH) ke-1] Bawah: Gelar 9 glr × 541.3 cm (0.0–541.3 cm · Zona 1–2)",
      "3. [KB (BIRU) ke-1] Atas: +1 glr × 96.7 cm (0.0–96.7 cm · Zona 1)",
      "4. [KP (PUTIH) ke-1] Atas: +1 glr × 96.7 cm (0.0–96.7 cm · Zona 1)"
    ],
    "spreadingStepsPelengkap": [
      "1. [KB (BIRU) ke-2] Bawah: Gelar 1 glr × 96.8 cm (0.0–96.8 cm · Zona 1)",
      "2. [KP (PUTIH) ke-1] Bawah: Gelar 2 glr × 96.8 cm (0.0–96.8 cm · Zona 1)"
    ]
  },
  "layout": {
    "layoutUtama": {
      "design": [
        {
          "idDesignPola": "5be2d83d-9f1e-4c22-b653-1fcedf25b4f8",
          "kodePola": "POLA-KAOS",
          "linkDesign": "https://s3.alamjaya.tech/design-cdr/a7ce20b1-0c0e-4985-8f09-5a42724f9240-POLA_KAOS_JADI_FIX_1.cdr"
        }
      ],
      "rollWidthCm": 114,
      "sideMarginCm": 0,
      "topBottomMarginCm": 0,
      "gapCm": 0,
      "allowRotation": false,
      "isTurbular": true,
      "totalLengthCm": 541.26,
      "totalItemsPlaced": 27,
      "totalGelaran": 18,
      "totalLapis": 36,
      "totalKainMeter": 88.54,
      "zones": [],
      "spreadingSteps": [],
      "placedItems": []
    },
    "layoutPelengkap": {
      "design": [],
      "rollWidthCm": 114,
      "sideMarginCm": 0,
      "topBottomMarginCm": 0,
      "gapCm": 0,
      "allowRotation": false,
      "isTurbular": true,
      "totalLengthCm": 96.8,
      "totalItemsPlaced": 6,
      "totalGelaran": 3,
      "totalLapis": 6,
      "totalKainMeter": 2.9,
      "totalGelaranPerWarna": [],
      "zones": [],
      "spreadingSteps": [],
      "placedItems": []
    }
  }
}
```

---

## 3. Daftar File yang Perlu Diubah (Tanpa Merusak Logika Lain)

### A. `.agent` (Backend Agent)
1. **`agent/src/types.ts`**
   - Update `TotalGelaranByColor` → tambah `kainKe: number`.
   - Tambah interface `TotalGelaranPayload`: `{ totalGelaranUtama: TotalGelaranByColor[]; totalGelaranPelengkap: TotalGelaranByColor[] }`.
   - Update `TargetStokEntry` → tambah `kainKe: number` & `jumlahTambahan: number`.
   - Tambah interface `StokTambahanEntry`: `{ kodeProduk: string; kategoriSlug: string; warna: string; kainKe: number; ukuran: string; jumlah: number; jumlahTambahan: number }`.
   - Tambah interface `SpreadingStepsPayload`: `{ spreadingStepsUtama: string[]; spreadingStepsPelengkap: string[] }`.
   - Tambah interface `LayoutPairPayload`: `{ layoutUtama: SavedLayout; layoutPelengkap: SavedLayout | null }`.

2. **`agent/src/marker.ts`**
   - Tambah helper pembagi roll per warna (`MAX_PCS_PER_ROLL = 120`):
     - Input: hasil produksi `primaryBatch` + `complement` + `permintaanList`.
     - Menghitung total pcs per warna → memecah `kainKe = 1, 2, ...` setiap melewati kelipatan `120 pcs`.
     - Menghasilkan `totalGelaranUtama`, `totalGelaranPelengkap`, `targetStok` (dengan `kainKe` & `jumlahTambahan`), `stokTambahan`, serta menandai `ke-1` / `ke-2` pada `spreadingStepsUtama` & `spreadingStepsPelengkap`.
   - **Jangan ubah** logika `planSteppedZonesTubular` maupun `buildComplementCanvas` — hanya membungkus & memetakan hasilnya ke struktur roll 120 pcs.

3. **`agent/src/job.ts` & `agent/src/main.ts`**
   - Update `JobSuccess` & `emitStatus("job:status", ...)` agar selalu mengirim:
     - `panjang` & `panjangPelengkap` (`0` jika tidak ada)
     - `totalGelaran: { totalGelaranUtama, totalGelaranPelengkap }`
     - `targetStok` & `stokTambahan` (`[]` jika kosong)
     - `spreadingSteps: { spreadingStepsUtama, spreadingStepsPelengkap }`
     - `layout: { layoutUtama, layoutPelengkap }` (`null` jika tidak ada)

### B. `.print` (Web App — Import JSON AJT)
4. **`src/app/api/import-json-cdr/route.ts`**
   - Update `collectPolaEntries` agar bisa membaca `obj.layout.layoutUtama` (format baru) **sekaligus** tetap mendukung `obj.layout` (format lama).

5. **`src/app/page.tsx`**
   - Update `extractSavedLayout` agar mendeteksi `obj.layout.layoutUtama` (format baru) maupun `obj.layout` (format lama).
   - Update `extractSavedComplementLayout` agar mendeteksi `obj.layout.layoutPelengkap` (format baru) maupun `obj.layoutPelengkap` (format lama).
   - Pastikan pembacaan `totalGelaran.totalGelaranUtama` & `totalGelaran.totalGelaranPelengkap` berjalan mulus saat import JSON di `.print`.

---

## 4. Verifikasi & Build Setelah Implementasi di Rumah

```powershell
# 1. Cek TypeScript
npx tsc --noEmit

# 2. Build & uji CLI dengan kasus > 120 pcs (mis. 30-12-2026-optimal.json, BIRU = 120 pcs, atau ubah ke 160 pcs untuk uji kainKe: 2)
npm run agent:build
npm run agent:cli -- 30-12-2026-optimal.json

# 3. Upload output JSON ke .print (Import JSON AJT) -> pastikan Layout 1 · Utama & Layout 2 · Pelengkap Sisa tampil normal

# 4. Build ulang semua .exe bila sudah lolos tes
npm run build; if ($LASTEXITCODE -eq 0) { npm run agent:package }
```
