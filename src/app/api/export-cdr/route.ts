import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import crypto from 'crypto';
import { createReadStream, existsSync, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const EXPORT_CACHE_DIR = path.join(os.tmpdir(), 'gangsheet-cdr-exports');

async function cleanupOldExports() {
  try {
    if (!existsSync(EXPORT_CACHE_DIR)) return;
    const entries = await fs.readdir(EXPORT_CACHE_DIR);
    const cutoff = Date.now() - 30 * 60 * 1000;
    await Promise.all(
      entries.map(async (name) => {
        const full = path.join(EXPORT_CACHE_DIR, name);
        const st = await fs.stat(full).catch(() => null);
        if (st && st.mtimeMs < cutoff) {
          await fs.unlink(full).catch(() => {});
        }
      })
    );
  } catch {
    // ignore cleanup errors
  }
}

export async function GET(request: NextRequest) {
  const zipPartsRaw = request.nextUrl.searchParams.get('zipParts');
  const rawName = request.nextUrl.searchParams.get('name') ?? 'gangsheet_cmyk.cdr';

  if (zipPartsRaw) {
    let parts: Array<{ token: string; fileName: string }> = [];
    try {
      const parsed = JSON.parse(zipPartsRaw) as unknown;
      if (Array.isArray(parsed)) {
        parts = parsed.filter(
          (p): p is { token: string; fileName: string } =>
            Boolean(
              p &&
                typeof p === 'object' &&
                typeof (p as { token?: unknown }).token === 'string' &&
                /^[a-zA-Z0-9_-]+$/.test((p as { token: string }).token)
            )
        );
      }
    } catch {
      return NextResponse.json({ error: 'Parameter ZIP tidak valid.' }, { status: 400 });
    }

    if (parts.length === 0) {
      return NextResponse.json({ error: 'Daftar file ZIP kosong.' }, { status: 400 });
    }

    let zipWorkDir: string | null = null;
    try {
      zipWorkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gangsheet-zip-'));
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const srcPath = path.join(EXPORT_CACHE_DIR, `${part.token}.cdr`);
        if (!existsSync(/*turbopackIgnore: true*/ srcPath)) {
          return NextResponse.json(
            { error: `File CDR Part ${i + 1} tidak ditemukan atau sudah kedaluwarsa.` },
            { status: 404 }
          );
        }
        const safePartName = (part.fileName || `part_${i + 1}.cdr`).replace(/[^a-zA-Z0-9._-]+/g, '_');
        await fs.copyFile(srcPath, path.join(zipWorkDir, safePartName));
      }

      await fs.mkdir(EXPORT_CACHE_DIR, { recursive: true });
      const zipToken = `zip_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
      const zipPath = path.join(EXPORT_CACHE_DIR, `${zipToken}.zip`);

      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `Compress-Archive -Path "${zipWorkDir.replace(/"/g, '`"')}\\*" -DestinationPath "${zipPath.replace(/"/g, '`"')}" -CompressionLevel Optimal -Force`,
        ],
        { timeout: 120_000, windowsHide: true }
      );

      const stat = await fs.stat(zipPath);
      const downloadName = rawName.replace(/[^a-zA-Z0-9._-]+/g, '_');
      const webStream = Readable.toWeb(createReadStream(zipPath)) as ReadableStream;
      return new NextResponse(webStream, {
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': String(stat.size),
          'Content-Disposition': `attachment; filename="${downloadName}"`,
        },
      });
    } finally {
      if (zipWorkDir) {
        await fs.rm(zipWorkDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  const token = request.nextUrl.searchParams.get('token') ?? '';
  if (!/^[a-zA-Z0-9_-]+$/.test(token)) {
    return NextResponse.json({ error: 'Token download tidak valid.' }, { status: 400 });
  }
  const filePath = path.join(EXPORT_CACHE_DIR, `${token}.cdr`);
  if (!existsSync(/*turbopackIgnore: true*/ filePath)) {
    return NextResponse.json({ error: 'File CDR tidak ditemukan atau sudah kedaluwarsa.' }, { status: 404 });
  }
  const stat = await fs.stat(filePath);
  const downloadName = rawName.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const webStream = Readable.toWeb(createReadStream(filePath)) as ReadableStream;
  return new NextResponse(webStream, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(stat.size),
      'Content-Disposition': `attachment; filename="${downloadName}"`,
    },
  });
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ClientPlacement {
  itemId: string;
  xCm: number;
  yCm: number;
  wCm: number;
  hCm: number;
  rotationDeg: number;
  allowResize?: boolean;
  cdrSource?: {
    token: string;
    pageIndex: number;
    shapeStaticId: number;
    removeSubStaticId?: number;
  };
}

interface ClientManifest {
  rollWidthCm: number;
  totalLengthCm: number;
  showCutMarks: boolean;
  mirrorExport: boolean;
  fileName: string;
  placements: ClientPlacement[];
}

export async function POST(request: NextRequest) {
  let tempDir: string | null = null;

  try {
    if (process.platform !== 'win32') {
      return NextResponse.json(
        {
          error:
            'Export CDR CMYK Native hanya tersedia di server Windows yang terinstall CorelDRAW.',
        },
        { status: 400 }
      );
    }

    const formData = await request.formData();
    const manifestRaw = formData.get('manifest');
    if (typeof manifestRaw !== 'string') {
      return NextResponse.json(
        { error: 'Manifest export CDR tidak ditemukan.' },
        { status: 400 }
      );
    }

    const clientManifest = JSON.parse(manifestRaw) as ClientManifest;
    if (
      !clientManifest.placements ||
      clientManifest.placements.length === 0
    ) {
      return NextResponse.json(
        { error: 'Tidak ada desain untuk diekspor ke CDR.' },
        { status: 400 }
      );
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gangsheet-export-cdr-'));
    const cdrCacheDir = path.join(os.tmpdir(), 'gangsheet-cdr-cache');

    // Save any fallback PNG blobs for non-CDR items
    const fallbackPngPaths = new Map<string, string>();
    for (const [key, val] of formData.entries()) {
      if (!key.startsWith('png_') || !(val instanceof File)) continue;
      const itemId = key.slice(4);
      const safeId = itemId.replace(/[^a-zA-Z0-9_-]+/g, '_');
      const pngPath = path.join(tempDir, `${safeId}.png`);
      const buf = Buffer.from(await val.arrayBuffer());
      await fs.writeFile(pngPath, buf);
      fallbackPngPaths.set(itemId, pngPath);
    }

    const resolvedPlacements = clientManifest.placements.map((p) => {
      let cdrPath = '';
      if (p.cdrSource && /^[a-zA-Z0-9_-]+$/.test(p.cdrSource.token)) {
        const candidate = path.join(cdrCacheDir, `${p.cdrSource.token}.cdr`);
        if (existsSync(/*turbopackIgnore: true*/ candidate)) {
          cdrPath = candidate;
        }
      }
      return {
        xCm: p.xCm,
        yCm: p.yCm,
        wCm: p.wCm,
        hCm: p.hCm,
        rotationDeg: p.rotationDeg,
        allowResize: Boolean(p.allowResize),
        cdrPath,
        pageIndex: p.cdrSource?.pageIndex ?? 1,
        shapeStaticId: p.cdrSource?.shapeStaticId ?? 0,
        removeSubStaticId: p.cdrSource?.removeSubStaticId ?? 0,
        fallbackPngPath: fallbackPngPaths.get(p.itemId) ?? '',
      };
    });

    const scriptManifest = {
      rollWidthCm: clientManifest.rollWidthCm,
      totalLengthCm: clientManifest.totalLengthCm,
      showCutMarks: clientManifest.showCutMarks,
      mirrorExport: clientManifest.mirrorExport,
      placements: resolvedPlacements,
    };

    const manifestPath = path.join(tempDir, 'manifest.json');
    const outputCdrPath = path.join(tempDir, 'output.cdr');
    await fs.writeFile(manifestPath, JSON.stringify(scriptManifest), 'utf8');

    const scriptPath = path.join(
      process.cwd(),
      'scripts',
      'export-cdr-native.ps1'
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
          '-ManifestPath',
          manifestPath,
          '-OutputPath',
          outputCdrPath,
        ],
        {
          timeout: 240_000,
          maxBuffer: 20 * 1024 * 1024,
          windowsHide: true,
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
            'Gagal mengekspor CDR CMYK via CorelDRAW.',
        },
        { status: 500 }
      );
    }

    const parsed = JSON.parse(jsonLine) as {
      ok: boolean;
      error?: string;
    };
    if (!parsed.ok) {
      return NextResponse.json(
        { error: parsed.error || 'CorelDRAW gagal membuat file .cdr.' },
        { status: 500 }
      );
    }

    await fs.mkdir(EXPORT_CACHE_DIR, { recursive: true });
    void cleanupOldExports();
    const token = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const cachedCdrPath = path.join(EXPORT_CACHE_DIR, `${token}.cdr`);
    await fs.copyFile(outputCdrPath, cachedCdrPath);

    const downloadName = (clientManifest.fileName || 'gangsheet_cmyk.cdr')
      .replace(/[^a-zA-Z0-9._-]+/g, '_');

    return NextResponse.json({
      ok: true,
      token,
      downloadUrl: `/api/export-cdr?token=${token}&name=${encodeURIComponent(downloadName)}`,
      fileName: downloadName,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Terjadi kesalahan saat mengekspor CDR CMYK.',
      },
      { status: 500 }
    );
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
