# Auto-Gang-Sheet-Agent (headless)

Agent background tanpa UI untuk BE AJT. Menerima JSON, mengolah pola `.cdr`
yang dikirim, lalu mengembalikan panjang layout (cm).

Logika packing **identik** dengan aplikasi print:
- render tiap bagian lewat CorelDRAW,
- auto-trim + alpha mask (threshold 10 / 24, `maxDim` 256),
- polygon → `sparrow.exe`,
- `totalLengthCm = (2 x marginY) + tinggi konten`, dibulatkan 2 desimal.

Aplikasi print tidak diubah dan tidak terhubung ke AJT.

## Alur

```
BE AJT --(socket job:new)--> agent --> queue FIFO
                                      -> download .cdr + cache
                                      -> scan tree CorelDRAW
                                      -> deteksi QR container (1 grup = 1 ukuran)
                                      -> render semua bagian (QR tidak ikut)
                                      -> polygon + sparrow
         <--(job:status)--            -> totalLengthCm
```

Aturan pembacaan `.cdr`:
- Container = grup yang berisi QR. Isi QR = kode ukuran (`M`, `XXL`, ...).
- Semua anak langsung grup container = bagian (dihitung 1 pcs masing-masing).
- QR tidak pernah menjadi bagian.
- Grup tanpa QR diabaikan (judul, dekorasi, dll).
- Ukuran yang diminta tapi tidak ada → job gagal dengan pesan yang menyebut ukuran tersedia.

## Kontrak JSON

```json
{
  "idPermintaanPola": "uuid",
  "lebar": 180,
  "marginX": 0,
  "marginY": 0,
  "pola": [
    { "linkDesign": "https://.../file.cdr", "ukuran": ["M"] }
  ]
}
```

`lebar` (cm) dibaca per request. `gapCm` opsional; bila kosong memakai `GAP_CM` di `.env`.

## Determinisme hasil

`sparrow.exe` punya opsi seed (`-s`). Agent selalu mengirim `SPARROW_SEED` (default `42`),
sehingga JSON yang sama selalu menghasilkan `totalLengthCm` yang sama persis.
Tanpa seed, satu input bisa bergeser ±0,5 cm antar run.

Catatan: aplikasi print memanggil sparrow tanpa seed, jadi angkanya tetap bisa berbeda
≤1 cm dari agent. Angka agent konsisten terhadap dirinya sendiri, bukan terhadap print.

## Angka untuk perencanaan kain

`totalLengthExactCm` adalah nilai presisi hasil layout (contoh `109.46`).
`totalLengthCm` dibulatkan ke 1 desimal supaya sama dengan tampilan print:

```
totalLengthCm = round(totalLengthExactCm + LENGTH_SAFETY_CM, 1)
```

`LENGTH_SAFETY_CM` default `0`. Contoh: `109.46` → `109.5`, sama seperti print.
Potongan kain akhir tetap mengikuti layout print.

Respons sukses:

```json
{
  "ok": true,
  "idPermintaanPola": "uuid",
  "totalLengthCm": 109.5,
  "totalLengthExactCm": 109.46,
  "rollWidthCm": 180,
  "totalPieces": 11,
  "computeTimeMs": 17054
}
```

Respons gagal memakai `code`: `INVALID_PAYLOAD`, `SIZE_NOT_FOUND`, `EMPTY_PARTS`,
`DOWNLOAD_FAILED`, `CDR_OPEN_FAILED`, `COREL_ERROR`, `PART_EMPTY`, `PART_TOO_WIDE`,
`SPARROW_FAILED`, `TIMEOUT`.

## Socket.IO

- Namespace: `/layout-agent` (bisa diubah lewat `LAYOUT_NAMESPACE`).
- Auth: `auth.token === AGENT_TOKEN`.
- BE → agent: `job:new` dengan payload JSON di atas; ACK `{ accepted: true, idPermintaanPola }` langsung.
- Agent → BE: `job:status`
  - `{ idPermintaanPola, status: "processing" }`
  - sukses: `{ idPermintaanPola, panjang }` (`panjang` = cm, float, 1 desimal)
  - gagal: `{ idPermintaanPola, error }`

Contoh sukses:

```json
{ "idPermintaanPola": "tes-manual-003", "panjang": 109.5 }
```

Contoh gagal:

```json
{
  "idPermintaanPola": "tes-manual-003",
  "error": "Ukuran L tidak ditemukan di file CDR. QR yang tersedia: M, XXL."
}
```

`jobId`, `totalLengthExactCm`, `rollWidthCm`, `totalPieces`, dan `computeTimeMs`
tetap dicatat di log lokal, tidak dikirim ke BE.

## Build & jalankan

```bash
npm run agent:build          # bundel ke agent/dist
npm run agent:run            # jalankan sebagai service (butuh agent/.env)
npm run agent:cli -- payload.json   # uji satu payload tanpa socket
```

Untuk uji lokal tanpa socket, salin `agent/.env.example` menjadi `agent/.env`,
lalu:

```bash
node agent/dist/agent-cli.js payload.json
```

## Packaging

```bash
npm run agent:package
```

Menghasilkan `dist/Auto-Gang-Sheet-Agent.exe` (WinRAR SFX) atau folder
`dist/Auto-Gang-Sheet-Agent/` bila WinRAR tidak ada. Isi paket:
`node.exe`, `agent.js`, `sparrow.exe`, `scripts/extract-cdr-qr.ps1`, `.env.example`,
`Jalankan-Agent.bat`, `Auto-Gang-Sheet-Agent.vbs`, `Pasang-Autostart.ps1`.

Setelah diekstrak:
1. Salin `.env.example` menjadi `.env`, isi `BE_URL` dan `AGENT_TOKEN`.
2. Jalankan `Pasang-Autostart.ps1` sekali agar agent hidup saat Windows menyala.

## Catatan operasional

- PC wajib Windows 64-bit + CorelDRAW terpasang.
- CorelDRAW hanya boleh diakses satu proses pada satu waktu. Jangan jalankan agent
  bersamaan dengan impor CorelDRAW di aplikasi print pada PC yang sama.
- Cache di `cache/`: `.cdr`, `tree.json`, `qr-cache.json`, `parts-cache.json`.
  Hapus folder `cache/` bila file desain di S3 diganti dengan isi berbeda.
- `sparrow` memakai batas waktu, jadi hasil bisa bergeser beberapa milimeter
  antar run untuk input yang sama (perilaku sama dengan aplikasi print).
