import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

if (process.platform !== 'win32') {
  console.log('Lewati pembuatan paket portabel Windows (bukan OS Windows).');
  process.exit(0);
}

const root = process.cwd();
const standaloneDir = path.join(root, '.next', 'standalone');
const staticDir = path.join(root, '.next', 'static');
const publicDir = path.join(root, 'public');
const scriptsDir = path.join(root, 'scripts');
const stageDir = path.join(root, '.next', 'portable-stage');
const distDir = path.join(root, 'dist');
const outExePath = path.join(distDir, 'Auto-Gang-Sheet.exe');

if (!fs.existsSync(standaloneDir)) {
  console.error(
    'Error: .next/standalone tidak ditemukan. Pastikan output: "standalone" aktif di next.config.ts.'
  );
  process.exit(1);
}

console.log('Menyiapkan staging portabel bersih...');

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

// 1. Copy .next/standalone -> staging (skip any accidental nested build folders)
const excludedDirs = new Set(['Auto-Gang-Sheet-Portable', 'out', 'dist']);
fs.cpSync(standaloneDir, stageDir, {
  recursive: true,
  filter: (src) => {
    const rel = path.relative(standaloneDir, src);
    if (!rel) return true;
    const firstSeg = rel.split(path.sep)[0];
    return !excludedDirs.has(firstSeg);
  },
});

// 2. Ensure Next.js Turbopack compiled runtime files exist in standalone node_modules
const srcNextServerDir = path.join(
  root,
  'node_modules',
  'next',
  'dist',
  'compiled',
  'next-server'
);
if (fs.existsSync(srcNextServerDir)) {
  const dstNextServerDir = path.join(
    stageDir,
    'node_modules',
    'next',
    'dist',
    'compiled',
    'next-server'
  );
  fs.mkdirSync(dstNextServerDir, { recursive: true });
  for (const entry of fs.readdirSync(srcNextServerDir)) {
    if (entry.endsWith('.runtime.prod.js')) {
      fs.copyFileSync(
        path.join(srcNextServerDir, entry),
        path.join(dstNextServerDir, entry)
      );
    }
  }
}

// 3. Copy .next/static -> staging/.next/static
if (fs.existsSync(staticDir)) {
  const targetStatic = path.join(stageDir, '.next', 'static');
  fs.mkdirSync(path.dirname(targetStatic), { recursive: true });
  fs.cpSync(staticDir, targetStatic, { recursive: true });
}

// 3. Copy public -> staging/public
if (fs.existsSync(publicDir)) {
  fs.cpSync(publicDir, path.join(stageDir, 'public'), { recursive: true });
}

// 4. Explicitly copy PowerShell CorelDRAW scripts (except build-portable.mjs itself)
if (fs.existsSync(scriptsDir)) {
  const targetScripts = path.join(stageDir, 'scripts');
  fs.mkdirSync(targetScripts, { recursive: true });
  for (const entry of fs.readdirSync(scriptsDir)) {
    if (entry.toLowerCase().endsWith('.ps1')) {
      fs.copyFileSync(
        path.join(scriptsDir, entry),
        path.join(targetScripts, entry)
      );
    }
  }
}

// 4b. Bundle portable native sparrow.exe (2D irregular nesting engine) so Print PC needs ZERO Rust installation
const sparrowExeSrc = path.join(
  root,
  'tools',
  'sparrow',
  'target',
  'release',
  'sparrow.exe'
);
if (fs.existsSync(sparrowExeSrc)) {
  const sparrowExeDst = path.join(
    stageDir,
    'tools',
    'sparrow',
    'target',
    'release',
    'sparrow.exe'
  );
  fs.mkdirSync(path.dirname(sparrowExeDst), { recursive: true });
  fs.copyFileSync(sparrowExeSrc, sparrowExeDst);
  console.log('Menyertakan sparrow.exe ke dalam paket portabel.');
} else {
  console.warn('Peringatan: sparrow.exe tidak ditemukan; Mode Ultra akan menggunakan fallback JS worker.');
}

// 5. Bundle node.exe so target PC needs ZERO Node.js installation
const nodeExeTarget = path.join(stageDir, 'node.exe');
fs.copyFileSync(process.execPath, nodeExeTarget);

// 6. Copy launcher scripts & application icon
for (const file of [
  'Jalankan-Auto-Gang-Sheet.bat',
  'Auto-Gang-Sheet.vbs',
  'start-gangsheet.ps1',
  'stop-gangsheet.bat',
]) {
  const src = path.join(root, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(stageDir, file));
  }
}

const faviconPath = path.join(root, 'src', 'app', 'favicon.ico');
if (fs.existsSync(faviconPath)) {
  fs.copyFileSync(faviconPath, path.join(stageDir, 'app.ico'));
}

// 7. Pack into a single self-extracting .exe using WinRAR (Default64.SFX / Default.SFX)
const winrarDirs = [
  'C:\\Program Files\\WinRAR',
  'C:\\Program Files (x86)\\WinRAR',
];

let rarExe = null;
let sfxPath = null;
for (const dir of winrarDirs) {
  const candidateRar = path.join(dir, 'Rar.exe');
  const sfx64 = path.join(dir, 'Default64.SFX');
  const sfx32 = path.join(dir, 'Default.SFX');
  if (fs.existsSync(candidateRar)) {
    rarExe = candidateRar;
    if (fs.existsSync(sfx64)) sfxPath = sfx64;
    else if (fs.existsSync(sfx32)) sfxPath = sfx32;
    break;
  }
}

fs.mkdirSync(distDir, { recursive: true });
fs.rmSync(outExePath, { force: true });

if (rarExe && sfxPath) {
  const sfxCommentPath = path.join(root, '.next', 'sfx-comment.txt');
  const preCleanCmd =
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'node.exe\'\\" | Where-Object { $_.ExecutablePath -like \'*AutoGangSheet*\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 300; Remove-Item -Recurse -Force (Join-Path $env:LOCALAPPDATA \'AutoGangSheet\\.next\') -ErrorAction SilentlyContinue"';
  const commentLines = [
    'Path=%LOCALAPPDATA%\\AutoGangSheet',
    'Overwrite=1',
    'Silent=2',
    'Title=Auto Gang Sheet Builder',
    `Presetup=${preCleanCmd}`,
    'Setup=Jalankan-Auto-Gang-Sheet.bat',
  ].join('\r\n');
  fs.writeFileSync(sfxCommentPath, commentLines, 'utf8');

  console.log(`Membungkus 1 file .exe via WinRAR SFX (${path.basename(sfxPath)})...`);
  execFileSync(
    rarExe,
    [
      'a',
      '-r',
      '-m3',
      '-s',
      `-sfx${sfxPath}`,
      '-scfc',
      `-z${sfxCommentPath}`,
      outExePath,
      '*',
    ],
    {
      cwd: stageDir,
      stdio: 'inherit',
    }
  );

  fs.rmSync(sfxCommentPath, { force: true });
  fs.rmSync(stageDir, { recursive: true, force: true });

  const sizeMb = (fs.statSync(outExePath).size / (1024 * 1024)).toFixed(1);
  console.log(`Selesai! 1 file siap kirim: ${outExePath} (${sizeMb} MB)`);
} else {
  const fallbackDir = path.join(distDir, 'Auto-Gang-Sheet-Portable');
  fs.rmSync(fallbackDir, { recursive: true, force: true });
  fs.renameSync(stageDir, fallbackDir);
  console.warn(
    `Peringatan: WinRAR (Rar.exe + Default64.SFX) tidak ditemukan. Hasil folder portabel disimpan di: ${fallbackDir}`
  );
}
