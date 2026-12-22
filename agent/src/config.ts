import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isPackaged =
  typeof (process as NodeJS.Process & { pkg?: unknown }).pkg !== "undefined";

function extractBundledAsset(relPath: string, tempFileName: string): string {
  const src = path.join(__dirname, relPath);
  if (!isPackaged) return src;

  const destDir = path.join(os.tmpdir(), "auto-gang-sheet-agent-assets");
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, tempFileName);
  const data = fs.readFileSync(src);

  let shouldWrite = true;
  if (fs.existsSync(dest)) {
    try {
      shouldWrite = !fs.readFileSync(dest).equals(data);
    } catch {
      shouldWrite = true;
    }
  }

  if (shouldWrite) {
    try {
      fs.writeFileSync(dest, data);
    } catch {
      const pidDest = path.join(destDir, `${process.pid}-${tempFileName}`);
      fs.writeFileSync(pidDest, data);
      return pidDest;
    }
  }
  return dest;
}

function parseEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function firstExisting(candidates: string[]): string {
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[candidates.length - 1];
}

function resolveHome(): string {
  if (process.env.AGENT_HOME) return path.resolve(process.env.AGENT_HOME);
  if (isPackaged) return path.dirname(process.execPath);
  const execDir = path.dirname(process.execPath);
  const cwd = process.cwd();
  const candidates = [execDir, cwd, path.join(cwd, "agent")];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, ".env"))) return dir;
  }
  return fs.existsSync(path.join(execDir, "agent.js")) ? execDir : cwd;
}

const home = resolveHome();
const envFile = path.join(home, ".env");
const fileEnv = fs.existsSync(envFile)
  ? parseEnv(fs.readFileSync(envFile, "utf8").replace(/^\uFEFF/, ""))
  : {};

function str(key: string, fallback: string): string {
  const v = process.env[key] ?? fileEnv[key];
  return v === undefined || v === "" ? fallback : v;
}

function num(key: string, fallback: number): number {
  const v = Number(str(key, String(fallback)));
  return Number.isFinite(v) ? v : fallback;
}

function bool(key: string, fallback: boolean): boolean {
  const v = str(key, fallback ? "true" : "false").toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "ya";
}

const cwd = process.cwd();

export const config = {
  home,
  beUrl: str("BE_URL", "http://localhost:3000").replace(/\/+$/, ""),
  agentToken: str("AGENT_TOKEN", ""),
  namespace: str("LAYOUT_NAMESPACE", "/layout-agent"),
  sideMarginCm: Math.max(0, num("SIDE_MARGIN_CM", 0)),
  topBottomMarginCm: Math.max(0, num("TOP_BOTTOM_MARGIN_CM", 0)),
  gapCm: Math.max(0, num("GAP_CM", 0.2)),
  allowRotation: bool("ALLOW_ROTATION", true),
  sparrowTimeSec: num("SPARROW_TIME_SEC", 0),
  sparrowSeed: num("SPARROW_SEED", 42),
  lengthSafetyCm: Math.max(0, num("LENGTH_SAFETY_CM", 0)),
  cacheDir: str("CACHE_DIR", path.join(home, "cache")),
  logDir: str("LOG_DIR", path.join(home, "logs")),
  sparrowBin: str(
    "SPARROW_BIN",
    isPackaged
      ? extractBundledAsset("sparrow.exe", "sparrow.exe")
      : firstExisting([
          path.join(home, "tools", "sparrow", "target", "release", "sparrow.exe"),
          path.join(cwd, "tools", "sparrow", "target", "release", "sparrow.exe"),
        ]),
  ),
  psScript: str(
    "PS_SCRIPT",
    isPackaged
      ? extractBundledAsset("scripts/extract-cdr-qr.ps1", "extract-cdr-qr.ps1")
      : firstExisting([
          path.join(home, "scripts", "extract-cdr-qr.ps1"),
          path.join(cwd, "agent", "scripts", "extract-cdr-qr.ps1"),
          path.join(cwd, "scripts", "extract-cdr-qr.ps1"),
        ]),
  ),
  corelTimeoutMs: num("COREL_TIMEOUT_SEC", 180) * 1000,
};
