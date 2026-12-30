import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import crypto from 'crypto';
import { existsSync, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const EXPORT_CACHE_DIR = path.join(os.tmpdir(), 'gangsheet-cdr-exports');

// Precomputed CRC32 table for instant pure-Node Store-mode ZIP (zero PowerShell spawn!)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a standard PKZIP (Store / method 0) archive buffer in pure Node.js.
 * Since .cdr files are already ZIP-compressed internally, Store mode is ~100x faster
 * than spawning PowerShell Compress-Archive and produces virtually identical file size.
 */
function buildStoreZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const checksum = crc32(data);
    const size = data.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8); // Compression method 0 (Store)
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(0, 10); // Store
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += 30 + nameBuf.length + size;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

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

    try {
      const zipEntries: Array<{ name: string; data: Buffer }> = [];
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const srcPath = path.join(EXPORT_CACHE_DIR, `${part.token}.cdr`);
        if (!existsSync(/*turbopackIgnore: true*/ srcPath)) {
          return NextResponse.json(
            { error: `File CDR Part ${i + 1} tidak ditemukan atau sudah kedaluwarsa.` },
            { status: 404 }
          );
        }
        const safePartName = (part.fileName || `part_${i + 1}.cdr`).replace(/[^a-zA-Z0-9 ._-]+/g, '_').trim();
        const data = await fs.readFile(srcPath);
        zipEntries.push({ name: safePartName, data });
      }

      const zipBuf = buildStoreZip(zipEntries);
      const downloadName = rawName.replace(/[^a-zA-Z0-9 ._-]+/g, '_').trim();
      return new NextResponse(new Uint8Array(zipBuf), {
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': String(zipBuf.length),
          'Content-Disposition': `attachment; filename="${downloadName}"`,
        },
      });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : 'Gagal membuat arsip ZIP CDR.' },
        { status: 500 }
      );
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
  const fileBuf = await fs.readFile(filePath);
  const downloadName = rawName.replace(/[^a-zA-Z0-9 ._-]+/g, '_').trim();
  return new NextResponse(new Uint8Array(fileBuf), {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(fileBuf.length),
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
  origWCm?: number;
  origHCm?: number;
  centerOffsetXCm?: number;
  centerOffsetYCm?: number;
  trimOffsetXNorm?: number;
  trimOffsetYNorm?: number;
  allowResize?: boolean;
  cdrSource?: {
    token: string;
    pageIndex: number;
    shapeStaticId: number;
    removeSubStaticId?: number;
    clipHalf?: 'left' | 'right';
    resetMasterRotation?: boolean;
  };
}

interface ClientManifest {
  rollWidthCm: number;
  totalLengthCm: number;
  showCutMarks: boolean;
  mirrorExport: boolean;
  drawPageBorder?: boolean;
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
        origWCm: p.origWCm ?? 0,
        origHCm: p.origHCm ?? 0,
        hasCenterOffset:
          typeof p.centerOffsetXCm === 'number' &&
          typeof p.centerOffsetYCm === 'number',
        centerOffsetXCm: p.centerOffsetXCm ?? 0,
        centerOffsetYCm: p.centerOffsetYCm ?? 0,
        trimOffsetXNorm: p.trimOffsetXNorm ?? 0,
        trimOffsetYNorm: p.trimOffsetYNorm ?? 0,
        allowResize: Boolean(p.allowResize),
        cdrPath,
        pageIndex: p.cdrSource?.pageIndex ?? 1,
        shapeStaticId: p.cdrSource?.shapeStaticId ?? 0,
        removeSubStaticId: p.cdrSource?.removeSubStaticId ?? 0,
        clipHalf: p.cdrSource?.clipHalf ?? '',
        resetMasterRotation: Boolean(p.cdrSource?.resetMasterRotation),
        fallbackPngPath: fallbackPngPaths.get(p.itemId) ?? '',
      };
    });

    const scriptManifest = {
      rollWidthCm: clientManifest.rollWidthCm,
      totalLengthCm: clientManifest.totalLengthCm,
      showCutMarks: clientManifest.showCutMarks,
      mirrorExport: clientManifest.mirrorExport,
      drawPageBorder: Boolean(clientManifest.drawPageBorder),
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
      .replace(/[^a-zA-Z0-9 ._-]+/g, '_')
      .trim();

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
