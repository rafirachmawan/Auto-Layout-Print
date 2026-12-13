import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { existsSync, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ClientPlacement {
  itemId: string;
  xCm: number;
  yCm: number;
  wCm: number;
  hCm: number;
  rotationDeg: number;
  cdrSource?: {
    token: string;
    pageIndex: number;
    shapeStaticId: number;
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
        cdrPath,
        pageIndex: p.cdrSource?.pageIndex ?? 1,
        shapeStaticId: p.cdrSource?.shapeStaticId ?? 0,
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

    const cdrBytes = await fs.readFile(outputCdrPath);
    const downloadName = (clientManifest.fileName || 'gangsheet_cmyk.cdr')
      .replace(/[^a-zA-Z0-9._-]+/g, '_');

    return new NextResponse(new Uint8Array(cdrBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${downloadName}"`,
      },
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
