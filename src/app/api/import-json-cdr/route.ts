import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import crypto from 'crypto';
import { existsSync, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

const execFileAsync = promisify(execFile);

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface AjtPart {
  kodeBagian: string;
  jumlah: number;
}

interface AjtOrder {
  kodeDesign?: string;
  linkDesign: string;
  bagian: AjtPart[];
}

interface ScanCandidate {
  PageIndex: number;
  TopStaticId: number;
  SubStaticId: number;
  TopName: string;
  QrPng: string;
}

interface RenderedTarget {
  PageIndex: number;
  TopStaticId: number;
  OutPng: string;
  WidthCm: number;
  HeightCm: number;
  ExportDpi: number;
}

function decodeQrFromPngBuffer(pngBuf: Buffer): string | null {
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

async function runQrScriptOnce(args: string[]): Promise<Record<string, unknown>> {
  const scriptPath = path.join(process.cwd(), 'scripts', 'extract-cdr-qr.ps1');
  let stdout = '';
  let stderr = '';
  try {
    const res = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      {
        timeout: 180_000,
        maxBuffer: 20 * 1024 * 1024,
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

async function runQrScript(args: string[]): Promise<Record<string, unknown>> {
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

export async function POST(request: NextRequest) {
  let tempDir: string | null = null;
  try {
    if (process.platform !== 'win32') {
      return NextResponse.json(
        {
          error:
            'Import JSON + CDR otomatis hanya tersedia di server Windows yang terinstall CorelDRAW.',
        },
        { status: 400 }
      );
    }

    const body = (await request.json()) as { orders?: AjtOrder[] };
    const orders = Array.isArray(body?.orders) ? body.orders : [];
    if (orders.length === 0) {
      return NextResponse.json(
        { error: 'Data JSON kosong atau format tidak sesuai.' },
        { status: 400 }
      );
    }

    const cdrCacheDir = path.join(os.tmpdir(), 'gangsheet-cdr-cache');
    await fs.mkdir(cdrCacheDir, { recursive: true });
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gangsheet-json-cdr-'));

    // Group requested parts by linkDesign URL so each .cdr is downloaded & scanned once
    const byLink = new Map<
      string,
      Array<{ kodeDesign: string; kodeBagian: string; jumlah: number }>
    >();

    for (const order of orders) {
      const link = typeof order.linkDesign === 'string' ? order.linkDesign.trim() : '';
      if (!link || !Array.isArray(order.bagian)) continue;
      const kodeDesign = typeof order.kodeDesign === 'string' ? order.kodeDesign.trim() : '';
      const list = byLink.get(link) ?? [];
      for (const part of order.bagian) {
        const kodeBagian = typeof part.kodeBagian === 'string' ? part.kodeBagian.trim() : '';
        const jumlah = Math.max(1, Math.round(Number(part.jumlah) || 1));
        if (kodeBagian) {
          list.push({ kodeDesign, kodeBagian, jumlah });
        }
      }
      if (list.length > 0) {
        byLink.set(link, list);
      }
    }

    if (byLink.size === 0) {
      return NextResponse.json(
        { error: 'Tidak ada linkDesign dan bagian yang valid di dalam JSON.' },
        { status: 400 }
      );
    }

    const importedItems: Array<{
      kodeDesign: string;
      kodeBagian: string;
      qty: number;
      fileName: string;
      pngBase64: string;
      widthCm: number;
      heightCm: number;
      dpi: number;
      cdrSource: {
        token: string;
        pageIndex: number;
        shapeStaticId: number;
        removeSubStaticId?: number;
      };
    }> = [];
    const unmatched: string[] = [];

    // Download all unique .cdr files in parallel before CorelDRAW processing
    const linkEntries = Array.from(byLink.entries()).map(([linkUrl, parts], i) => {
      const urlHash = crypto.createHash('sha1').update(linkUrl).digest('hex').slice(0, 16);
      const token = `ajt_${urlHash}`;
      const cdrPath = path.join(cdrCacheDir, `${token}.cdr`);
      return { linkUrl, parts, token, cdrPath, idx: i + 1 };
    });

    await Promise.all(
      linkEntries.map(async ({ linkUrl, cdrPath }) => {
        if (existsSync(/*turbopackIgnore: true*/ cdrPath)) return;
        if (/^https?:\/\//i.test(linkUrl)) {
          const dlRes = await fetch(linkUrl);
          if (!dlRes.ok) {
            throw new Error(`Gagal mengunduh CDR dari ${linkUrl} (HTTP ${dlRes.status}).`);
          }
          const arrBuf = await dlRes.arrayBuffer();
          await fs.writeFile(cdrPath, Buffer.from(arrBuf));
        } else if (existsSync(/*turbopackIgnore: true*/ linkUrl)) {
          await fs.copyFile(linkUrl, cdrPath);
        } else {
          throw new Error(`File CDR tidak ditemukan: ${linkUrl}`);
        }
      })
    );

    for (const { parts, token, cdrPath, idx: linkIdx } of linkEntries) {
      if (linkIdx > 1) {
        // Allow CorelDRAW COM to finish shutting down between consecutive CDR files
        await new Promise((r) => setTimeout(r, 800));
      }

      const workSubDir = path.join(tempDir, `cdr_${linkIdx}`);
      await fs.mkdir(workSubDir, { recursive: true });

      const qrCachePath = path.join(cdrCacheDir, `${token}.qr.json`);
      let qrMatchesByCode = new Map<
        string,
        { pageIndex: number; topStaticId: number; qrStaticId: number }
      >();

      let loadedFromCache = false;
      if (existsSync(/*turbopackIgnore: true*/ qrCachePath)) {
        try {
          const cachedRaw = await fs.readFile(qrCachePath, 'utf8');
          const cachedEntries = JSON.parse(cachedRaw) as Array<
            [string, { pageIndex: number; topStaticId: number; qrStaticId: number }]
          >;
          if (Array.isArray(cachedEntries) && cachedEntries.length > 0) {
            qrMatchesByCode = new Map(cachedEntries);
            loadedFromCache = true;
          }
        } catch {
          // ignore corrupt cache
        }
      }

      if (!loadedFromCache) {
        const scanRes = await runQrScript([
          '-Mode',
          'scan',
          '-InputPath',
          cdrPath,
          '-OutDir',
          workSubDir,
        ]);

        const candidates = Array.isArray(scanRes.candidates)
          ? (scanRes.candidates as ScanCandidate[])
          : [];

        for (const cand of candidates) {
          const qrPath = path.join(workSubDir, cand.QrPng);
          if (!existsSync(/*turbopackIgnore: true*/ qrPath)) continue;
          const buf = await fs.readFile(qrPath);
          const decoded = decodeQrFromPngBuffer(buf);
          if (!decoded) continue;

          const key = decoded.toUpperCase();
          if (!qrMatchesByCode.has(key)) {
            qrMatchesByCode.set(key, {
              pageIndex: cand.PageIndex,
              topStaticId: cand.TopStaticId,
              qrStaticId: cand.SubStaticId,
            });
          }
        }

        if (qrMatchesByCode.size > 0) {
          await fs
            .writeFile(
              qrCachePath,
              JSON.stringify(Array.from(qrMatchesByCode.entries())),
              'utf8'
            )
            .catch(() => {});
        }
      }

      const renderTargets: Array<{
        pageIndex: number;
        topStaticId: number;
        qrStaticId: number;
        outPng: string;
        part: { kodeDesign: string; kodeBagian: string; jumlah: number };
      }> = [];

      parts.forEach((part, idx) => {
        const match = qrMatchesByCode.get(part.kodeBagian.toUpperCase());
        if (!match) {
          unmatched.push(part.kodeBagian);
          return;
        }
        renderTargets.push({
          pageIndex: match.pageIndex,
          topStaticId: match.topStaticId,
          qrStaticId: match.qrStaticId,
          outPng: `clean_${idx}.png`,
          part,
        });
      });

      if (renderTargets.length === 0) continue;

      const targetsPayload = renderTargets.map((t) => ({
        pageIndex: t.pageIndex,
        topStaticId: t.topStaticId,
        qrStaticId: t.qrStaticId,
        outPng: t.outPng,
      }));

      const targetsPath = path.join(workSubDir, 'targets.json');
      await fs.writeFile(targetsPath, JSON.stringify(targetsPayload), 'utf8');

      if (!loadedFromCache) {
        // Allow CorelDRAW COM to finish closing from scan before starting render
        await new Promise((r) => setTimeout(r, 600));
      }

      const renderRes = await runQrScript([
        '-Mode',
        'render',
        '-InputPath',
        cdrPath,
        '-OutDir',
        workSubDir,
        '-TargetsPath',
        targetsPath,
      ]);

      const renderedList = Array.isArray(renderRes.rendered)
        ? (renderRes.rendered as RenderedTarget[])
        : [];
      const renderedByFile = new Map(renderedList.map((r) => [r.OutPng, r]));

      for (const t of renderTargets) {
        const info = renderedByFile.get(t.outPng);
        if (!info) {
          unmatched.push(t.part.kodeBagian);
          continue;
        }
        const cleanPngPath = path.join(workSubDir, info.OutPng);
        const cleanBuf = await fs.readFile(cleanPngPath);
        importedItems.push({
          kodeDesign: t.part.kodeDesign,
          kodeBagian: t.part.kodeBagian,
          qty: t.part.jumlah,
          fileName: `${t.part.kodeBagian}.png`,
          pngBase64: `data:image/png;base64,${cleanBuf.toString('base64')}`,
          widthCm: info.WidthCm,
          heightCm: info.HeightCm,
          dpi: info.ExportDpi,
          cdrSource: {
            token,
            pageIndex: t.pageIndex,
            shapeStaticId: t.topStaticId,
            removeSubStaticId: t.qrStaticId,
          },
        });
      }
    }

    return NextResponse.json({
      ok: true,
      items: importedItems,
      unmatched,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Terjadi kesalahan saat memproses JSON & CDR.',
      },
      { status: 500 }
    );
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
