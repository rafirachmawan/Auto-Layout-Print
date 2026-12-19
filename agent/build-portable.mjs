import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

if (process.platform !== "win32") {
  console.log("Packaging agent hanya untuk Windows.");
  process.exit(0);
}

const root = process.cwd();
const agentDir = path.join(root, "agent");
const distJs = path.join(agentDir, "dist", "agent.js");

if (!fs.existsSync(distJs)) {
  console.error("Error: agent/dist/agent.js belum ada. Jalankan dulu: node agent/build.mjs");
  process.exit(1);
}

const stageDir = path.join(agentDir, ".stage");
const distDir = path.join(root, "dist");
const outExePath = path.join(distDir, "Auto-Gang-Sheet-Agent.exe");

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

// 1. Bundle agent runtime
fs.copyFileSync(distJs, path.join(stageDir, "agent.js"));
const cliJs = path.join(agentDir, "dist", "agent-cli.js");
if (fs.existsSync(cliJs)) fs.copyFileSync(cliJs, path.join(stageDir, "agent-cli.js"));

// 2. PowerShell CorelDRAW script (versi agent)
const targetScripts = path.join(stageDir, "scripts");
fs.mkdirSync(targetScripts, { recursive: true });
fs.copyFileSync(
  path.join(agentDir, "scripts", "extract-cdr-qr.ps1"),
  path.join(targetScripts, "extract-cdr-qr.ps1"),
);

// 3. sparrow portable
const sparrowSrc = path.join(root, "tools", "sparrow", "target", "release", "sparrow.exe");
if (!fs.existsSync(sparrowSrc)) {
  console.error("Error: tools/sparrow/target/release/sparrow.exe tidak ditemukan.");
  process.exit(1);
}
const sparrowDst = path.join(stageDir, "tools", "sparrow", "target", "release", "sparrow.exe");
fs.mkdirSync(path.dirname(sparrowDst), { recursive: true });
fs.copyFileSync(sparrowSrc, sparrowDst);

// 4. node.exe portable
fs.copyFileSync(process.execPath, path.join(stageDir, "node.exe"));

// 5. Konfigurasi (.env langsung siap edit + .env.example sebagai backup)
const envExampleSrc = path.join(agentDir, ".env.example");
const envSrc = path.join(agentDir, ".env");
fs.copyFileSync(envExampleSrc, path.join(stageDir, ".env.example"));
fs.copyFileSync(
  fs.existsSync(envSrc) ? envSrc : envExampleSrc,
  path.join(stageDir, ".env"),
);

// 6. Launcher & autostart
fs.writeFileSync(
  path.join(stageDir, "Jalankan-Agent.bat"),
  [
    "@echo off",
    'cd /d "%~dp0"',
    "node.exe agent.js",
  ].join("\r\n"),
  "utf8",
);

fs.writeFileSync(
  path.join(stageDir, "Auto-Gang-Sheet-Agent.vbs"),
  [
    'Set shell = CreateObject("WScript.Shell")',
    'shell.CurrentDirectory = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)',
    'shell.Run "node.exe agent.js", 0, False',
  ].join("\r\n"),
  "utf8",
);

fs.writeFileSync(
  path.join(stageDir, "Pasang-Autostart.ps1"),
  [
    "$startup = [Environment]::GetFolderPath('Startup')",
    "$here = Split-Path -Parent $MyInvocation.MyCommand.Path",
    "$env = Join-Path $here '.env'",
    "if (-not (Test-Path $env)) { Write-Host 'PERINGATAN: .env belum ada. Salin .env.example menjadi .env lalu isi BE_URL dan AGENT_TOKEN.' }",
    "$vbs = Join-Path $here 'Auto-Gang-Sheet-Agent.vbs'",
    "$lnk = Join-Path $startup 'Auto-Gang-Sheet-Agent.lnk'",
    "$ws = New-Object -ComObject WScript.Shell",
    "$sc = $ws.CreateShortcut($lnk)",
    "$sc.TargetPath = 'wscript.exe'",
    "$sc.Arguments = '\"' + $vbs + '\"'",
    "$sc.WorkingDirectory = $here",
    "$sc.Save()",
    "Write-Host 'Autostart dipasang:' $lnk",
  ].join("\r\n"),
  "utf8",
);

fs.writeFileSync(
  path.join(stageDir, "BACA-INI.txt"),
  [
    "AUTO GANG SHEET AGENT",
    "",
    "1. Salin file '.env.example' menjadi '.env' (rename).",
    "2. Buka '.env', isi BE_URL dan AGENT_TOKEN sesuai yang diberikan tim AJT.",
    "3. Jalankan 'Pasang-Autostart.ps1' sekali (klik kanan > Run with PowerShell)",
    "   agar agent otomatis hidup setiap Windows menyala.",
    "4. Cek log di folder 'logs' bila ada masalah.",
    "",
    "Syarat: Windows 64-bit dan CorelDRAW terpasang.",
    "Jangan jalankan agent bersamaan dengan impor CorelDRAW di aplikasi print",
    "pada PC yang sama.",
  ].join("\r\n"),
  "utf8",
);

// 7. SFX (opsional) memakai WinRAR bila tersedia
const winrarDirs = ["C:\\Program Files\\WinRAR", "C:\\Program Files (x86)\\WinRAR"];
let rarExe = null;
let sfxPath = null;
for (const dir of winrarDirs) {
  const candidate = path.join(dir, "Rar.exe");
  const sfx64 = path.join(dir, "Default64.SFX");
  const sfx32 = path.join(dir, "Default.SFX");
  if (fs.existsSync(candidate)) {
    rarExe = candidate;
    if (fs.existsSync(sfx64)) sfxPath = sfx64;
    else if (fs.existsSync(sfx32)) sfxPath = sfx32;
    break;
  }
}

fs.mkdirSync(distDir, { recursive: true });

if (rarExe && sfxPath) {
  const sfxCommentPath = path.join(agentDir, ".stage-sfx.txt");
  const commentLines = [
    "Path=%LOCALAPPDATA%\\AutoGangSheetAgent",
    "Overwrite=1",
    "Silent=2",
    "Title=Auto Gang Sheet Agent",
  ].join("\r\n");
  fs.writeFileSync(sfxCommentPath, commentLines, "utf8");

  fs.rmSync(outExePath, { force: true });
  console.log("Membungkus Auto-Gang-Sheet-Agent.exe via WinRAR SFX...");
  execFileSync(
    rarExe,
    ["a", "-r", "-m3", "-s", `-sfx${sfxPath}`, "-scfc", `-z${sfxCommentPath}`, outExePath, "*"],
    { cwd: stageDir, stdio: "inherit" },
  );
  fs.rmSync(sfxCommentPath, { force: true });
  fs.rmSync(stageDir, { recursive: true, force: true });

  const sizeMb = (fs.statSync(outExePath).size / (1024 * 1024)).toFixed(1);
  console.log(`Selesai: ${outExePath} (${sizeMb} MB)`);
} else {
  const fallback = path.join(distDir, "Auto-Gang-Sheet-Agent");
  fs.rmSync(fallback, { recursive: true, force: true });
  fs.renameSync(stageDir, fallback);
  console.log(`Folder agent siap: ${fallback} (WinRAR tidak ditemukan, SFX dilewati)`);
}
