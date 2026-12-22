# Panduan Build & Run Aplikasi Node.js sebagai `.exe` (Windows)

Gunakan pola berikut untuk membungkus aplikasi Node.js menjadi satu file Windows executable (`.exe`) tanpa memerlukan instalasi Node.js di PC target.

## 1. Tooling & Konfigurasi `package.json`

- **Bundler:** `@yao-pkg/pkg` (pasang di `devDependencies`)
- **Target runtime:** `node22-win-x64`
- **Entry point:** tentukan lewat field `"bin"`
- **Aset tambahan:** masukkan file non-JS yang dibutuhkan saat runtime (mis. skrip `.ps1`, template, dsb.) ke `"pkg.assets"`

Contoh konfigurasi di `package.json`:

```json
{
  "name": "nama-project",
  "main": "src/index.js",
  "bin": "src/index.js",
  "engines": {
    "node": ">=18"
  },
  "scripts": {
    "start": "node src/index.js",
    "build:exe": "pkg . --output dist/nama-app.exe"
  },
  "pkg": {
    "assets": ["raw-print.ps1"],
    "targets": ["node22-win-x64"],
    "outputPath": "dist"
  },
  "devDependencies": {
    "@yao-pkg/pkg": "^6.26.3"
  }
}
```

> Sesuaikan `"assets"` dengan file non-JS yang ikut dipanggil aplikasi, dan ganti `nama-app.exe` sesuai nama aplikasi Anda.

## 2. Pola Wajib di Kode Agar Jalan di `.exe`

Saat dibungkus dengan `pkg`, `__dirname` menunjuk ke snapshot virtual di dalam `.exe`, bukan folder fisik di disk. Terapkan 3 pola ini:

### a. Pisahkan `APP_DIR` untuk file eksternal (`src/paths.js`)

Gunakan `process.pkg` untuk membedakan mode dev vs `.exe`. File yang harus berada di samping `.exe` (seperti `.env`, folder output `out/`, log) wajib memakai `APP_DIR`.

```js
const path = require("path");

const isPackaged = typeof process.pkg !== "undefined";
const APP_DIR = isPackaged
  ? path.dirname(process.execPath)
  : path.join(__dirname, "..");

module.exports = { isPackaged, APP_DIR };
```

### b. Load `.env` dari folder tempat `.exe` berada (`src/config.js`)

```js
const path = require("path");
const { APP_DIR } = require("./paths");
require("dotenv").config({ path: path.join(APP_DIR, ".env"), quiet: true });
```

Lakukan validasi konfigurasi saat startup. Jika ada env yang kurang/salah, tampilkan pesan error yang jelas lalu hentikan proses dengan `process.exit(1)`.

### c. Ekstrak aset yang dieksekusi proses eksternal ke `os.tmpdir()`

Proses luar (seperti `powershell.exe`) tidak bisa membaca file langsung dari snapshot virtual di dalam `.exe`. Jika ada file aset yang dipanggil lewat `execFile`/`spawn`, salin dulu ke folder temp saat `isPackaged === true`:

```js
const fs = require("fs");
const os = require("os");
const path = require("path");
const { isPackaged } = require("./paths");

let cachedPath;
function getAssetPath() {
  if (cachedPath) return cachedPath;
  const src = path.join(__dirname, "..", "raw-print.ps1");
  if (!isPackaged) return (cachedPath = src);
  const dest = path.join(os.tmpdir(), "nama-app-raw-print.ps1");
  fs.writeFileSync(dest, fs.readFileSync(src));
  return (cachedPath = dest);
}
```

## 3. Cara Build

Persyaratan: Node.js 18+ dan koneksi internet pada build pertama (untuk mengunduh base binary Node dari `pkg`).

```powershell
npm install
npm run build:exe
```

Hasil build akan tersimpan di `dist\nama-app.exe`.

> Setiap ada perubahan kode atau aset yang di-bundle, jalankan `npm run build:exe` ulang.

## 4. Cara Menjalankan & Deploy di PC Target (Tanpa Node.js)

1. Salin `dist\nama-app.exe` dan file `.env.example` ke satu folder di PC target (mis. `C:\nama-app\`).
2. Rename `.env.example` menjadi `.env` lalu isi konfigurasi yang dibutuhkan.
3. Uji manual lewat PowerShell dari folder tersebut:
   ```powershell
   .\nama-app.exe
   ```
   Pastikan aplikasi berjalan normal. Hentikan dengan `Ctrl+C`.
4. _(Opsional)_ Jalankan otomatis sebagai Windows Service menggunakan **NSSM** (PowerShell Administrator):
   ```powershell
   nssm install NamaService "C:\nama-app\nama-app.exe"
   nssm set NamaService AppDirectory C:\nama-app
   nssm set NamaService AppStdout C:\nama-app\app.log
   nssm set NamaService AppStderr C:\nama-app\app.log
   nssm set NamaService Start SERVICE_AUTO_START
   nssm start NamaService
   ```

   - **Setelah ubah `.env`:** `nssm restart NamaService`
   - **Setelah update `.exe`:** `nssm stop NamaService` → ganti file `.exe` → `nssm start NamaService`

## 5. Catatan

- `.exe` hasil build bersifat **unsigned**, sehingga Windows SmartScreen atau antivirus mungkin memunculkan peringatan (_More info → Run anyway_).
- Sediakan mode uji (mis. `PRINT_MODE=dry`) yang menulis output ke `path.join(APP_DIR, 'out')` agar hasil layout bisa diperiksa tanpa koneksi backend atau printer fisik.
