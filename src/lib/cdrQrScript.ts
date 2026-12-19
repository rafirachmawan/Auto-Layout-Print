import { execFile } from 'child_process';
import { existsSync } from 'fs';
import path from 'path';
import { promisify } from 'util';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.join(process.cwd(), 'scripts', 'extract-cdr-qr.ps1');

async function runQrScriptOnce(args: string[]): Promise<Record<string, unknown>> {
  let stdout = '';
  let stderr = '';
  try {
    const res = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_PATH, ...args],
      {
        timeout: 180_000,
        maxBuffer: 50 * 1024 * 1024,
        windowsHide: true,
      }
    );
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    stdout = execErr.stdout ?? '';
    stderr = execErr.stderr ?? execErr.message ?? '';
  }

  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const jsonLine = [...lines].reverse().find((l) => l.startsWith('{'));
  if (!jsonLine) {
    throw new Error(stderr.trim() || 'Gagal menjalankan script CorelDRAW QR.');
  }
  const parsed = JSON.parse(jsonLine) as Record<string, unknown>;
  if (!parsed.ok) {
    throw new Error(
      typeof parsed.error === 'string'
        ? parsed.error
        : 'CorelDRAW gagal memproses file .cdr.'
    );
  }
  return parsed;
}

export async function runQrScript(args: string[]): Promise<Record<string, unknown>> {
  try {
    return await runQrScriptOnce(args);
  } catch (firstErr) {
    const msg = firstErr instanceof Error ? firstErr.message : '';
    // Do not retry deterministic document-open errors (e.g. version mismatch)
    if (msg.includes('Failed to open document') || msg.includes('tidak ditemukan')) {
      throw firstErr;
    }
    await new Promise((r) => setTimeout(r, 1500));
    return runQrScriptOnce(args);
  }
}

export function decodeQrFromPngBuffer(pngBuf: Buffer): string | null {
  try {
    const parsed = PNG.sync.read(pngBuf);
    const w = parsed.width;
    const h = parsed.height;
    const pad = 20;
    const pw = w + pad * 2;
    const ph = h + pad * 2;
    const padded = new Uint8ClampedArray(pw * ph * 4);
    padded.fill(255);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const srcIdx = (y * w + x) * 4;
        const dstIdx = ((y + pad) * pw + (x + pad)) * 4;
        const a = parsed.data[srcIdx + 3] / 255;
        padded[dstIdx] = Math.round(parsed.data[srcIdx] * a + 255 * (1 - a));
        padded[dstIdx + 1] = Math.round(parsed.data[srcIdx + 1] * a + 255 * (1 - a));
        padded[dstIdx + 2] = Math.round(parsed.data[srcIdx + 2] * a + 255 * (1 - a));
        padded[dstIdx + 3] = 255;
      }
    }

    const res = jsQR(padded, pw, ph, { inversionAttempts: 'attemptBoth' });
    return res?.data ? res.data.trim() : null;
  } catch {
    return null;
  }
}

export function existsNoThrow(target: string): boolean {
  try {
    return existsSync(target);
  } catch {
    return false;
  }
}
