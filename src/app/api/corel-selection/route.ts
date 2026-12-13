import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface SelectionScriptResult {
  ok: boolean;
  engine?: string;
  docName?: string;
  files?: Array<{
    fileName: string;
    path: string;
    svgPath?: string | null;
    widthCm?: number;
    heightCm?: number;
    exportDpi?: number;
  }>;
  error?: string;
}

async function readSvgFileSmart(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  let text: string;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    text = buf.toString('utf16le').replace(/^\uFEFF/, '');
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    text = swapped.toString('utf16le');
  } else {
    text = buf.toString('utf8').replace(/^\uFEFF/, '');
  }
  return text.replace(/<\?xml[\s\S]*?\?>\s*/i, '');
}

export async function POST(request: NextRequest) {
  let tempDir: string | null = null;

  try {
    if (process.platform !== 'win32') {
      return NextResponse.json(
        {
          error:
            'Fitur Ambil Seleksi CorelDRAW hanya tersedia saat aplikasi berjalan lokal di Windows dengan CorelDRAW terbuka.',
        },
        { status: 400 }
      );
    }

    let mode: 'merged' | 'separate' = 'merged';
    try {
      const body = (await request.json()) as { mode?: string };
      if (body?.mode === 'separate') {
        mode = 'separate';
      }
    } catch {
      // Empty body defaults to 'merged'
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gangsheet-corel-sel-'));
    const outDir = path.join(tempDir, 'out');
    const scriptPath = path.join(
      process.cwd(),
      'scripts',
      'export-corel-selection.ps1'
    );

    let stdout = '';
    let stderr = '';
    try {
      const res = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-OutDir',
          outDir,
          '-Mode',
          mode,
          '-Dpi',
          '300',
        ],
        {
          timeout: 60_000,
          maxBuffer: 10 * 1024 * 1024,
        }
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err: unknown) {
      const execErr = err as {
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      stdout = execErr.stdout ?? '';
      stderr = execErr.stderr ?? execErr.message ?? '';
    }

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const jsonLine = [...lines].reverse().find((l) => l.startsWith('{'));

    if (!jsonLine) {
      return NextResponse.json(
        {
          error:
            stderr.trim() ||
            'Gagal mengambil seleksi dari CorelDRAW. Pastikan CorelDRAW sedang terbuka.',
        },
        { status: 500 }
      );
    }

    const parsed = JSON.parse(jsonLine) as SelectionScriptResult;
    if (!parsed.ok || !parsed.files || parsed.files.length === 0) {
      return NextResponse.json(
        {
          error:
            parsed.error ||
            'Belum ada objek yang dipilih di CorelDRAW.',
        },
        { status: 400 }
      );
    }

    const convertedFiles = await Promise.all(
      parsed.files.map(async (f) => {
        const pngBuf = await fs.readFile(f.path);
        let svgText: string | undefined;
        if (f.svgPath) {
          try {
            svgText = await readSvgFileSmart(f.svgPath);
          } catch {
            svgText = undefined;
          }
        }
        return {
          fileName: f.fileName,
          base64: pngBuf.toString('base64'),
          svgText,
          widthCm: f.widthCm,
          exportDpi: f.exportDpi,
        };
      })
    );

    return NextResponse.json({
      engine: parsed.engine ?? 'CorelDRAW',
      docName: parsed.docName,
      files: convertedFiles,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Terjadi kesalahan saat mengambil seleksi CorelDRAW.',
      },
      { status: 500 }
    );
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
