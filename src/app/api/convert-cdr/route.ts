import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_CDR_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

interface NormalizedGroup {
  label: string;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
}

interface ScriptResult {
  ok: boolean;
  engine?: string;
  files?: Array<{
    fileName: string;
    path: string;
    widthCm?: number;
    heightCm?: number;
    exportDpi?: number;
    groups?: NormalizedGroup[];
  }>;
  error?: string;
}

export async function POST(request: NextRequest) {
  let tempDir: string | null = null;

  try {
    const formData = await request.formData();
    const file = formData.get('file');

    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: 'File .cdr tidak ditemukan dalam permintaan.' },
        { status: 400 }
      );
    }

    if (!file.name.toLowerCase().endsWith('.cdr')) {
      return NextResponse.json(
        { error: 'Format file harus .cdr (CorelDRAW).' },
        { status: 400 }
      );
    }

    if (file.size > MAX_CDR_SIZE_BYTES) {
      return NextResponse.json(
        { error: 'Ukuran file .cdr melebihi batas 50 MB.' },
        { status: 400 }
      );
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gangsheet-cdr-'));
    const baseName = path.basename(file.name, path.extname(file.name));
    const inputPath = path.join(tempDir, 'input.cdr');
    const outDir = path.join(tempDir, 'out');

    const arrayBuffer = await file.arrayBuffer();
    await fs.writeFile(inputPath, Buffer.from(arrayBuffer));

    const scriptPath = path.join(process.cwd(), 'scripts', 'convert-cdr.ps1');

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
          '-InputPath',
          inputPath,
          '-OutDir',
          outDir,
          '-BaseName',
          baseName,
          '-Dpi',
          '300',
        ],
        {
          timeout: 240_000,
          maxBuffer: 50 * 1024 * 1024,
        }
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err: unknown) {
      const execErr = err as { stdout?: string; stderr?: string; message?: string };
      stdout = execErr.stdout ?? '';
      stderr = execErr.stderr ?? execErr.message ?? '';
    }

    // Parse last JSON line from stdout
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
            'Gagal mengonversi file .cdr. Pastikan CorelDRAW atau Inkscape terinstall di PC ini.',
        },
        { status: 500 }
      );
    }

    const parsed = JSON.parse(jsonLine) as ScriptResult;
    if (!parsed.ok || !parsed.files || parsed.files.length === 0) {
      return NextResponse.json(
        { error: parsed.error || 'Gagal mengekspor halaman dari file .cdr.' },
        { status: 500 }
      );
    }

    const convertedFiles = await Promise.all(
      parsed.files.map(async (f) => {
        const pngBuf = await fs.readFile(f.path);
        return {
          fileName: f.fileName,
          base64: pngBuf.toString('base64'),
          widthCm: f.widthCm,
          exportDpi: f.exportDpi,
          groups: f.groups ?? [],
        };
      })
    );

    return NextResponse.json({
      engine: parsed.engine ?? 'CorelDRAW',
      files: convertedFiles,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Terjadi kesalahan saat memproses file .cdr.',
      },
      { status: 500 }
    );
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
