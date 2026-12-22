# Panduan Menjalankan & Tes `Auto-Gang-Sheet-Agent.exe`

Panduan singkat untuk memasang, mengetes, dan menjalankan **Auto Gang Sheet Agent** di PC target (Windows 64-bit).

---

## 1. Syarat PC Target
- **Windows 64-bit**
- **CorelDRAW** sudah terpasang
- **Tidak perlu** install Node.js maupun Rust (sudah dibundel di dalam `.exe`)
- Jangan jalankan agent bersamaan dengan proses impor CorelDRAW di aplikasi print pada PC yang sama.

---

## 2. Pasang & Isi Konfigurasi (`.env`)
1. Copy file **`Auto-Gang-Sheet-Agent.exe`** ke PC target.
2. **Double-click** `Auto-Gang-Sheet-Agent.exe` → otomatis mengekstrak ke folder:
   ```
   %LOCALAPPDATA%\AutoGangSheetAgent
   ```
3. Buka File Explorer, ketik `%LOCALAPPDATA%\AutoGangSheetAgent` di address bar, lalu tekan **Enter**.
4. Buka file **`.env`** dengan Notepad, lalu isi sesuai data dari tim BE AJT:
   ```env
   BE_URL=https://api-dev.alamjaya.tech
   AGENT_TOKEN=isi-token-dari-tim-be-ajt
   LAYOUT_NAMESPACE=/layout-agent
   ```
5. Simpan (`Ctrl + S`).

---

## 3. Cara Tes Lokal (Cek CorelDRAW + `sparrow.exe` Jalan)

Untuk mengetes tanpa koneksi Socket.IO / BE AJT, buka **PowerShell** di folder `%LOCALAPPDATA%\AutoGangSheetAgent`, lalu jalankan:

```powershell
.\node.exe agent-cli.js "C:\path\ke\payload.json"
```

Contoh isi `payload.json`:
```json
{
  "idPermintaanPola": "tes-lokal-001",
  "lebar": 180,
  "marginX": 0,
  "marginY": 0,
  "pola": [
    {
      "linkDesign": "https://s3.alamjaya.tech/design-cdr/contoh-design.cdr",
      "ukuran": ["M"]
    }
  ]
}
```

Jika berhasil, terminal akan menampilkan JSON hasil seperti:
```json
{
  "ok": true,
  "idPermintaanPola": "tes-lokal-001",
  "totalLengthCm": 109.5,
  "totalLengthExactCm": 109.46,
  "rollWidthCm": 180,
  "totalPieces": 11,
  "computeTimeMs": 17054
}
```

---

## 4. Cara Menjalankan Agent (Terhubung ke BE AJT)

- **Dengan jendela terminal (untuk cek log & koneksi):**  
  Double-click **`Jalankan-Agent.bat`**. Jika berhasil terhubung akan muncul log `Terhubung ke AJT`.
- **Di background (tanpa jendela hitam):**  
  Double-click **`Auto-Gang-Sheet-Agent.vbs`**.
- **Otomatis hidup setiap PC menyala (Autostart):**  
  Klik kanan **`Pasang-Autostart.ps1`** → **Run with PowerShell**.  
  *(Jika antivirus seperti 360 Total Security memunculkan peringatan "modifying startup directory", klik **Allow**.)*

---

## 5. Kontrak Socket.IO (Ringkasan untuk Tim BE)
- **Namespace:** `{BE_URL}/layout-agent`
- **Auth:** `socket.handshake.auth.token === AGENT_TOKEN`
- **BE → Agent (`job:new`):** mengirim `{ idPermintaanPola, lebar, marginX, marginY, gapCm?, pola }`. Agent langsung membalas ACK `{ accepted: true, idPermintaanPola }`.
- **Agent → BE (`job:status`):**
  - Mulai: `{ idPermintaanPola, status: "processing" }`
  - Selesai: `{ idPermintaanPola, panjang }` *(cm, float)*
  - Gagal: `{ idPermintaanPola, error }`

---

## 6. Troubleshooting Singkat
- **`Jalankan-Agent.bat` langsung tertutup setelah muncul sebentar:**  
  Cek log terbaru di folder `logs\`. Penyebab paling umum: `AGENT_TOKEN` di `.env` masih kosong, atau agent lain sudah berjalan (`agent.lock`).
- **Hasil desain lama tidak berubah setelah file `.cdr` di S3 diganti:**  
  Hapus folder `cache\` di dalam `%LOCALAPPDATA%\AutoGangSheetAgent` agar agent mengunduh ulang file `.cdr` terbaru.
- **Rebuild `.exe` dari source project (khusus PC developer):**  
  ```powershell
  npm run agent:package
  ```
  Output: `dist\Auto-Gang-Sheet-Agent.exe`
