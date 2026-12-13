import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const standaloneDir = path.join(root, '.next', 'standalone');
const staticDir = path.join(root, '.next', 'static');
const publicDir = path.join(root, 'public');
const outPortableDir = path.join(root, 'Auto-Gang-Sheet-Portable');

if (!fs.existsSync(standaloneDir)) {
  console.error('Error: .next/standalone tidak ditemukan. Pastikan output: "standalone" aktif di next.config.ts.');
  process.exit(1);
}

console.log('Menyiapkan folder portabel Auto-Gang-Sheet-Portable...');

fs.rmSync(outPortableDir, { recursive: true, force: true });
fs.mkdirSync(outPortableDir, { recursive: true });

// 1. Copy .next/standalone -> Auto-Gang-Sheet-Portable/
fs.cpSync(standaloneDir, outPortableDir, { recursive: true });

// 2. Copy .next/static -> Auto-Gang-Sheet-Portable/.next/static
if (fs.existsSync(staticDir)) {
  const targetStatic = path.join(outPortableDir, '.next', 'static');
  fs.mkdirSync(path.dirname(targetStatic), { recursive: true });
  fs.cpSync(staticDir, targetStatic, { recursive: true });
}

// 3. Copy public -> Auto-Gang-Sheet-Portable/public
if (fs.existsSync(publicDir)) {
  fs.cpSync(publicDir, path.join(outPortableDir, 'public'), { recursive: true });
}

// 4. Bundle node.exe so target PC needs ZERO Node.js installation
const nodeExeTarget = path.join(outPortableDir, 'node.exe');
fs.copyFileSync(process.execPath, nodeExeTarget);

// 5. Copy launcher scripts
for (const file of ['Jalankan-Auto-Gang-Sheet.bat', 'Auto-Gang-Sheet.vbs', 'start-gangsheet.ps1', 'stop-gangsheet.bat']) {
  const src = path.join(root, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(outPortableDir, file));
  }
}

console.log(`Selesai! Folder siap pindah: ${outPortableDir}`);
