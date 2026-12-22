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

const sparrowSrc = path.join(root, "tools", "sparrow", "target", "release", "sparrow.exe");
if (!fs.existsSync(sparrowSrc)) {
  console.error("Error: tools/sparrow/target/release/sparrow.exe tidak ditemukan.");
  process.exit(1);
}

const psScriptSrc = path.join(agentDir, "scripts", "extract-cdr-qr.ps1");
if (!fs.existsSync(psScriptSrc)) {
  console.error("Error: agent/scripts/extract-cdr-qr.ps1 tidak ditemukan.");
  process.exit(1);
}

const pkgBin = path.join(root, "node_modules", "@yao-pkg", "pkg", "lib-es5", "bin.js");
if (!fs.existsSync(pkgBin)) {
  console.error("Error: @yao-pkg/pkg belum terpasang. Jalankan: npm install -D @yao-pkg/pkg");
  process.exit(1);
}

const stageDir = path.join(agentDir, ".pkg-stage");
const distDir = path.join(root, "dist");
const outExePath = path.join(distDir, "Auto-Gang-Sheet-Agent.exe");

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, "scripts"), { recursive: true });
fs.mkdirSync(distDir, { recursive: true });

// 1. Salin bundle agent.js + aset eksternal yang dibutuhkan saat runtime
fs.copyFileSync(distJs, path.join(stageDir, "agent.js"));
fs.copyFileSync(psScriptSrc, path.join(stageDir, "scripts", "extract-cdr-qr.ps1"));
fs.copyFileSync(sparrowSrc, path.join(stageDir, "sparrow.exe"));

// 2. package.json khusus stage agar root package.json (.print) tidak ikut berubah
const stagePkg = {
  name: "auto-gang-sheet-agent",
  version: "0.1.0",
  private: true,
  main: "agent.js",
  bin: "agent.js",
  pkg: {
    assets: [
      "scripts/extract-cdr-qr.ps1",
      "sparrow.exe",
    ],
    targets: ["node22-win-x64"],
  },
};
fs.writeFileSync(
  path.join(stageDir, "package.json"),
  JSON.stringify(stagePkg, null, 2),
  "utf8",
);

// 3. Build single-binary executable dengan @yao-pkg/pkg (sesuai BUILD-EXE.MD)
fs.rmSync(outExePath, { force: true });
console.log("Membungkus Auto-Gang-Sheet-Agent.exe via @yao-pkg/pkg (node22-win-x64)...");
execFileSync(
  process.execPath,
  [pkgBin, stageDir, "--targets", "node22-win-x64", "--output", outExePath],
  { cwd: root, stdio: "inherit" },
);

// 4. Salin .env.example di samping .exe bila ada (jangan pernah timpa .env yang sudah ada)
const envExampleSrc = path.join(agentDir, ".env.example");
if (fs.existsSync(envExampleSrc)) {
  fs.copyFileSync(envExampleSrc, path.join(distDir, ".env.example"));
}

fs.rmSync(stageDir, { recursive: true, force: true });

const sizeMb = (fs.statSync(outExePath).size / (1024 * 1024)).toFixed(1);
console.log(`Selesai: ${outExePath} (${sizeMb} MB)`);
