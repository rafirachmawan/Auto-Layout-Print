import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { existsSync, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { decodeQrFromPngBuffer, runQrScript } from '@/lib/cdrQrScript';
import {
  importAjtPola,
  importAjtSavedParts,
  type AjtPolaEntry,
  type AjtSavedPartEntry,
} from '@/lib/ajtContainerImport';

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

/**
 * Mengekstrak daftar partId langsung dari JSON hasil `.agent` (layoutUtama +
 * layoutPelengkap, atau layout legacy) agar `.print` bisa melewati scan QR
 * seluruh ukuran dan langsung merender / membaca cache partId yang dibutuhkan.
 */
function collectSavedPartEntries(rawBody: unknown): AjtSavedPartEntry[] {
  const out: AjtSavedPartEntry[] = [];

  const extractFromLayoutObj = (layoutObj: Record<string, unknown>) => {
    const designs = Array.isArray(layoutObj.design) ? layoutObj.design : [];
    const placed = Array.isArray(layoutObj.placedItems) ? layoutObj.placedItems : [];
    if (designs.length === 0 || placed.length === 0) return;

    const designById = new Map<string, { link: string; kodeDesign: string }>();
    for (const d of designs) {
      if (!d || typeof d !== 'object') continue;
      const rec = d as Record<string, unknown>;
      const id = typeof rec.idDesignPola === 'string' ? rec.idDesignPola.trim() : '';
      const link = typeof rec.linkDesign === 'string' ? rec.linkDesign.trim() : '';
      const kodeDesign =
        typeof rec.kodePola === 'string'
          ? rec.kodePola.trim()
          : typeof rec.kodeDesign === 'string'
            ? rec.kodeDesign.trim()
            : '';
      if (id && link) designById.set(id, { link, kodeDesign });
    }
    if (designById.size === 0) return;

    for (const item of placed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const partId = Number(rec.partId);
      if (!Number.isFinite(partId) || partId <= 0) continue;
      const id = typeof rec.idDesignPola === 'string' ? rec.idDesignPola.trim() : '';
      const directLink = typeof rec.linkDesign === 'string' ? rec.linkDesign.trim() : '';
      const ref = designById.get(id);
      const linkDesign = directLink || ref?.link || '';
      if (!linkDesign) continue;

      const fileName =
        typeof rec.fileName === 'string' && rec.fileName.trim()
          ? rec.fileName.trim()
          : `part_${partId}.png`;
      const partLabel =
        typeof rec.partLabel === 'string' && rec.partLabel.trim()
          ? rec.partLabel.trim()
          : undefined;
      const removeSubStaticId =
        rec.removeSubStaticId !== undefined && Number.isFinite(Number(rec.removeSubStaticId))
          ? Number(rec.removeSubStaticId)
          : undefined;

      out.push({
        linkDesign,
        kodeDesign: ref?.kodeDesign ?? '',
        partId,
        fileName,
        ...(partLabel ? { partLabel } : {}),
        ...(removeSubStaticId !== undefined ? { removeSubStaticId } : {}),
      });
    }
  };

  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const el of value) visit(el);
      return;
    }
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.design) && Array.isArray(obj.placedItems)) {
      extractFromLayoutObj(obj);
      return;
    }
    if (obj.layout && typeof obj.layout === 'object') {
      const layObj = obj.layout as Record<string, unknown>;
      if (layObj.layoutUtama && typeof layObj.layoutUtama === 'object') {
        extractFromLayoutObj(layObj.layoutUtama as Record<string, unknown>);
      } else {
        extractFromLayoutObj(layObj);
      }
      if (layObj.layoutPelengkap && typeof layObj.layoutPelengkap === 'object') {
        extractFromLayoutObj(layObj.layoutPelengkap as Record<string, unknown>);
      }
      if (out.length > 0) return;
    }
    if (obj.layoutUtama && typeof obj.layoutUtama === 'object') {
      extractFromLayoutObj(obj.layoutUtama as Record<string, unknown>);
    }
    if (obj.layoutPelengkap && typeof obj.layoutPelengkap === 'object') {
      extractFromLayoutObj(obj.layoutPelengkap as Record<string, unknown>);
    }
    if (out.length > 0) return;
    if (Array.isArray(obj.orders)) {
      for (const order of obj.orders) visit(order);
    }
  };

  visit(rawBody);
  return out;
}

/**
 * Mengumpulkan entry `pola` dari berbagai bentuk payload:
 * - `{ pola: [...] }`
 * - `[{ pola: [...] }]` (file JSON dibungkus array)
 * - `{ orders: [{ pola: [...] }] }` (pembungkus dari halaman print)
 */
function derivePolaFromLayout(layoutObj: Record<string, unknown>): AjtPolaEntry[] {
  const designs = Array.isArray(layoutObj.design) ? layoutObj.design : [];
  const placed = Array.isArray(layoutObj.placedItems) ? layoutObj.placedItems : [];
  if (designs.length === 0 || placed.length === 0) return [];

  const linkByDesignId = new Map<string, string>();
  for (const d of designs) {
    if (!d || typeof d !== 'object') continue;
    const rec = d as Record<string, unknown>;
    const id = typeof rec.idDesignPola === 'string' ? rec.idDesignPola.trim() : '';
    const link = typeof rec.linkDesign === 'string' ? rec.linkDesign.trim() : '';
    if (id && link) linkByDesignId.set(id, link);
  }
  if (linkByDesignId.size === 0) return [];

  const sizesByLink = new Map<string, Set<string>>();
  for (const item of placed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.idDesignPola === 'string' ? rec.idDesignPola.trim() : '';
    const directLink = typeof rec.linkDesign === 'string' ? rec.linkDesign.trim() : '';
    const link = directLink || linkByDesignId.get(id) || '';
    if (!link) continue;

    let size = typeof rec.ukuran === 'string' ? rec.ukuran.trim() : '';
    if (!size && typeof rec.fileName === 'string') {
      const m = rec.fileName.match(/^(.+?)_bagian\d+/i);
      if (m) size = m[1].trim();
    }
    if (!size) continue;

    const set = sizesByLink.get(link) ?? new Set<string>();
    set.add(size.toUpperCase());
    sizesByLink.set(link, set);
  }

  return Array.from(sizesByLink.entries()).map(([linkDesign, sizes]) => ({
    linkDesign,
    ukuran: Array.from(sizes),
  }));
}

function collectPolaEntries(rawBody: unknown): AjtPolaEntry[] {
  const out: AjtPolaEntry[] = [];

  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;

    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }

    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.pola)) {
      for (const entry of obj.pola) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        if (typeof e.linkDesign !== 'string' || !e.linkDesign.trim()) continue;
        const directSizes = Array.isArray(e.ukuran)
          ? e.ukuran.map((s) => String(s))
          : [];
        const permintaanSizes = Array.isArray(e.permintaan)
          ? e.permintaan
              .map((p) =>
                p && typeof p === 'object' && 'ukuran' in p
                  ? String((p as { ukuran?: unknown }).ukuran ?? '').trim()
                  : ''
              )
              .filter(Boolean)
          : [];
        out.push({
          linkDesign: e.linkDesign,
          ukuran: directSizes.length > 0 ? directSizes : permintaanSizes,
          kodeDesign: typeof e.kodeDesign === 'string' ? e.kodeDesign : '',
        });
      }
      return;
    }
    if (Array.isArray(obj.design) && Array.isArray(obj.placedItems)) {
      out.push(...derivePolaFromLayout(obj));
      return;
    }
    if (obj.layout && typeof obj.layout === 'object') {
      const layObj = obj.layout as Record<string, unknown>;
      if (layObj.layoutUtama && typeof layObj.layoutUtama === 'object') {
        out.push(
          ...derivePolaFromLayout(layObj.layoutUtama as Record<string, unknown>)
        );
      } else {
        out.push(...derivePolaFromLayout(layObj));
      }
      if (out.length > 0) return;
    }
    if (obj.layoutUtama && typeof obj.layoutUtama === 'object') {
      out.push(
        ...derivePolaFromLayout(obj.layoutUtama as Record<string, unknown>)
      );
      if (out.length > 0) return;
    }
    if (Array.isArray(obj.orders)) {
      for (const order of obj.orders) visit(order);
    }
  };

  visit(rawBody);
  return out;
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

    const body = (await request.json()) as {
      orders?: AjtOrder[];
      pola?: unknown;
    };

    const cdrCacheDir = path.join(os.tmpdir(), 'gangsheet-cdr-cache');
    await fs.mkdir(cdrCacheDir, { recursive: true });
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gangsheet-json-cdr-'));

    // Jalur cepat: JSON hasil `.agent` yang sudah menyertakan `partId` pada placedItems
    // (skip scan 60+ QR di CorelDRAW, langsung render / baca cache partId yang dibutuhkan)
    const savedPartEntries = collectSavedPartEntries(body);
    if (savedPartEntries.length > 0) {
      try {
        const { items, unmatched } = await importAjtSavedParts({
          entries: savedPartEntries,
          cdrCacheDir,
          tempDir,
        });
        if (items.length > 0) {
          return NextResponse.json({ ok: true, items, unmatched });
        }
      } catch (savedErr) {
        const message =
          savedErr instanceof Error ? savedErr.message : 'Gagal merender bagian pola AJT.';
        return NextResponse.json({ error: message }, { status: 500 });
      }
    }

    // Jalur baru: JSON AJT (`pola` + `ukuran`) pada master bergrup-QR
    const polaEntries = collectPolaEntries(body);
    if (polaEntries.length > 0) {
      try {
        const { items, unmatched } = await importAjtPola({
          entries: polaEntries,
          cdrCacheDir,
          tempDir,
        });
        return NextResponse.json({ ok: true, items, unmatched });
      } catch (polarErr) {
        const message =
          polarErr instanceof Error ? polarErr.message : 'Gagal memproses pola AJT.';
        const isUserError =
          message.includes('tidak ditemukan') ||
          message.includes('tidak memiliki bagian') ||
          message.includes('Tidak ada pola');
        return NextResponse.json(
          { error: message },
          { status: isUserError ? 400 : 500 }
        );
      }
    }

    const orders = Array.isArray(body?.orders) ? body.orders : [];
    if (orders.length === 0) {
      return NextResponse.json(
        { error: 'Data JSON kosong atau format tidak sesuai.' },
        { status: 400 }
      );
    }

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
