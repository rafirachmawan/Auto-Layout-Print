import crypto from 'crypto';
import { existsSync, promises as fs } from 'fs';
import path from 'path';
import { decodeQrFromPngBuffer, runQrScript } from './cdrQrScript';

/** Node dari `-Mode tree` pada scripts/extract-cdr-qr.ps1 */
interface TreeNode {
  PageIndex: number;
  ParentStaticId: number;
  StaticId: number;
  Type: number;
  Name: string;
  WidthCm: number;
  HeightCm: number;
  ChildCount: number;
  Depth: number;
}

interface RenderedTarget {
  PageIndex: number;
  TopStaticId: number;
  OutPng: string;
  WidthCm: number;
  HeightCm: number;
  ExportDpi: number;
}

export interface AjtImportedItem {
  kodeDesign: string;
  kodeBagian: string;
  /** Optional label bagian hasil baca QR sub-grup (mis. "DEPAN", "BELAKANG", "LENGAN KIRI", "LENGAN KANAN") */
  partLabel?: string;
  linkDesign?: string;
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
}

export interface AjtPolaEntry {
  linkDesign: string;
  ukuran: string[];
  kodeDesign?: string;
}

const SHAPE_GROUP = 7;
const SHAPE_BITMAP = 5;

function normalizeSize(value: string): string {
  return value.trim().toUpperCase();
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  try {
    await fs.writeFile(file, JSON.stringify(value), 'utf8');
  } catch {
    // cache bersifat opsional
  }
}

function buildChildrenIndex(nodes: TreeNode[]): Map<number, TreeNode[]> {
  const index = new Map<number, TreeNode[]>();
  for (const node of nodes) {
    const list = index.get(node.ParentStaticId) ?? [];
    list.push(node);
    index.set(node.ParentStaticId, list);
  }
  return index;
}

function findTopLevelAncestor(
  node: TreeNode,
  byId: Map<number, TreeNode>
): TreeNode | null {
  let current = node;
  let guard = 0;
  while (current.ParentStaticId !== 0 && guard < 20) {
    const parent = byId.get(current.ParentStaticId);
    if (!parent) return null;
    current = parent;
    guard++;
  }
  return current.ParentStaticId === 0 ? current : null;
}

function directChildUnderAncestor(
  node: TreeNode,
  ancestorId: number,
  byId: Map<number, TreeNode>
): TreeNode | null {
  let current: TreeNode | undefined = node;
  let guard = 0;
  while (current && guard < 20) {
    if (current.ParentStaticId === ancestorId) return current;
    current = byId.get(current.ParentStaticId);
    guard++;
  }
  return null;
}

function isQrLikeBitmap(node: TreeNode): boolean {
  if (node.Type !== SHAPE_BITMAP) return false;
  const w = node.WidthCm;
  const h = node.HeightCm;
  if (w < 2 || h < 2) return false;
  if (w > 200 || h > 200) return false;
  const ratio = w / Math.max(0.001, h);
  return ratio >= 0.75 && ratio <= 1.35;
}

async function readTree(
  cdrPath: string,
  workDir: string,
  cachePath: string
): Promise<TreeNode[]> {
  const cached = await readJson<TreeNode[]>(cachePath);
  if (Array.isArray(cached) && cached.length > 0) return cached;

  const res = await runQrScript([
    '-Mode',
    'tree',
    '-InputPath',
    cdrPath,
    '-OutDir',
    path.join(workDir, 'tree-out'),
  ]);

  const nodes = Array.isArray(res.nodes) ? (res.nodes as TreeNode[]) : [];
  if (nodes.length === 0) {
    throw new Error('Struktur file CDR kosong atau tidak terbaca oleh CorelDRAW.');
  }
  await writeJson(cachePath, nodes);
  return nodes;
}

interface ContainerPartInfo {
  partId: number;
  qrId?: number;
  partLabel?: string;
}

interface ContainerInfo {
  size: string;
  pageIndex: number;
  containerId: number;
  qrId: number;
  partIds: number[];
  parts: ContainerPartInfo[];
}

const KNOWN_PART_KEYWORDS = [
  'DEPAN',
  'BELAKANG',
  'BADAN',
  'LENGAN',
  'KUPLUK',
  'HOOD',
  'SAKU',
  'MANSET',
  'KERAH',
  'RIB',
  'KANTONG',
  'TANGAN',
  'FRONT',
  'BACK',
  'SLEEVE',
  'POCKET',
];

function isLikelyPartLabel(text: string): boolean {
  const upper = text.trim().toUpperCase();
  if (!upper) return false;
  return KNOWN_PART_KEYWORDS.some((kw) => upper.includes(kw));
}

function normalizePartLabel(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, ' ');
}

/**
 * Container = grup teratas yang berisi QR Ukuran (`M`, `L`, `XL`, `XXL`, ...).
 * Jika sub-grup bagian di dalamnya juga memiliki QR Bagian (`DEPAN`, `BELAKANG`,
 * `LENGAN KIRI`, `LENGAN KANAN`, `KUPLUK KIRI`, ...), QR tersebut otomatis dibaca
 * sebagai `partLabel` dan dijadwalkan untuk dihapus saat render PNG & export CDR.
 */
async function resolveContainers(
  cdrPath: string,
  nodes: TreeNode[],
  workDir: string,
  qrCachePath: string,
  requestedSizes: string[]
): Promise<Map<string, ContainerInfo>> {
  const byId = new Map<number, TreeNode>();
  for (const node of nodes) byId.set(node.StaticId, node);
  const childrenIndex = buildChildrenIndex(nodes);

  const qrCandidates = nodes.filter((node) => {
    if (!isQrLikeBitmap(node)) return false;
    const ancestor = findTopLevelAncestor(node, byId);
    return ancestor?.Type === SHAPE_GROUP;
  });

  const cached = await readJson<Record<string, string>>(qrCachePath);
  const texts: Record<string, string> = cached ? { ...cached } : {};

  const keyOf = (node: TreeNode) => `p${node.PageIndex}:s${node.StaticId}`;
  const missing = qrCandidates.filter((node) => texts[keyOf(node)] === undefined);

  if (missing.length > 0) {
    const qrDir = path.join(workDir, 'qr');
    await fs.mkdir(qrDir, { recursive: true });

    const targets = missing.map((node) => ({
      pageIndex: node.PageIndex,
      topStaticId: node.StaticId,
      outPng: `qr_${node.PageIndex}_${node.StaticId}.png`,
    }));
    const targetsPath = path.join(workDir, 'qr-targets.json');
    await writeJson(targetsPath, targets);

    await runQrScript([
      '-Mode',
      'render',
      '-InputPath',
      cdrPath,
      '-OutDir',
      qrDir,
      '-TargetsPath',
      targetsPath,
    ]);

    for (const node of missing) {
      const pngPath = path.join(qrDir, `qr_${node.PageIndex}_${node.StaticId}.png`);
      const decoded = existsSync(pngPath)
        ? decodeQrFromPngBuffer(await fs.readFile(pngPath))
        : null;
      texts[keyOf(node)] = decoded ?? '';
    }
    await writeJson(qrCachePath, texts);
  }

  // Kumpulkan semua QR per grup induk teratas untuk memisahkan QR Ukuran (luar) vs QR Bagian (sub-grup)
  const qrsByContainer = new Map<
    number,
    { ancestor: TreeNode; qrs: Array<{ node: TreeNode; branch: TreeNode; text: string }> }
  >();
  for (const node of qrCandidates) {
    const raw = texts[keyOf(node)];
    if (!raw) continue;
    const text = normalizePartLabel(raw);
    const ancestor = findTopLevelAncestor(node, byId);
    if (!ancestor || ancestor.Type !== SHAPE_GROUP) continue;
    const branch = directChildUnderAncestor(node, ancestor.StaticId, byId);
    if (!branch) continue;

    const bucket = qrsByContainer.get(ancestor.StaticId) ?? { ancestor, qrs: [] };
    bucket.qrs.push({ node, branch, text });
    qrsByContainer.set(ancestor.StaticId, bucket);
  }

  const containers = new Map<string, ContainerInfo>();

  for (const { ancestor, qrs } of qrsByContainer.values()) {
    // Prioritas QR Ukuran luar:
    // 1) QR yang teksnya BUKAN kata kunci bagian & berada langsung di grup teratas (`branch === node`)
    // 2) QR mana pun yang teksnya BUKAN kata kunci bagian
    const sizeQr =
      qrs.find((q) => !isLikelyPartLabel(q.text) && q.branch.StaticId === q.node.StaticId) ??
      qrs.find((q) => !isLikelyPartLabel(q.text));
    if (!sizeQr) continue;

    const sizeText = normalizeSize(sizeQr.text);
    const partQrByBranch = new Map<number, { qrId: number; partLabel: string }>();
    for (const q of qrs) {
      if (q.node.StaticId === sizeQr.node.StaticId) continue;
      if (q.branch.StaticId === sizeQr.branch.StaticId) continue;
      if (!partQrByBranch.has(q.branch.StaticId)) {
        partQrByBranch.set(q.branch.StaticId, {
          qrId: q.node.StaticId,
          partLabel: q.text,
        });
      }
    }

    const children = childrenIndex.get(ancestor.StaticId) ?? [];
    const partChildren = children.filter(
      (child) => child.StaticId !== sizeQr.branch.StaticId
    );
    if (partChildren.length === 0) {
      throw new Error(`Grup QR '${sizeText}' tidak memiliki bagian yang bisa di-layout.`);
    }
    if (containers.has(sizeText)) continue;

    const parts: ContainerPartInfo[] = partChildren.map((child) => {
      const partQr = partQrByBranch.get(child.StaticId);
      return {
        partId: child.StaticId,
        ...(partQr ? { qrId: partQr.qrId, partLabel: partQr.partLabel } : {}),
      };
    });

    containers.set(sizeText, {
      size: sizeText,
      pageIndex: sizeQr.node.PageIndex,
      containerId: ancestor.StaticId,
      qrId: sizeQr.node.StaticId,
      partIds: parts.map((p) => p.partId),
      parts,
    });
  }

  const missingSizes = requestedSizes.filter((size) => !containers.has(size));
  if (missingSizes.length > 0) {
    const available = [...containers.keys()].sort((a, b) => a.localeCompare(b));
    throw new Error(
      `Ukuran ${missingSizes.join(', ')} tidak ditemukan di file CDR. QR yang tersedia: ${
        available.length > 0 ? available.join(', ') : 'tidak ada'
      }.`
    );
  }

  return containers;
}

async function ensureCdr(link: string, cacheDir: string): Promise<{ token: string; cdrPath: string }> {
  const token = `ajt_${crypto.createHash('sha1').update(link).digest('hex').slice(0, 16)}`;
  const cdrPath = path.join(cacheDir, `${token}.cdr`);

  if (existsSync(cdrPath)) return { token, cdrPath };

  if (/^https?:\/\//i.test(link)) {
    const res = await fetch(link);
    if (!res.ok) {
      throw new Error(`Gagal mengunduh CDR dari ${link} (HTTP ${res.status}).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const tmpPath = `${cdrPath}.tmp`;
    await fs.writeFile(tmpPath, buf);
    await fs.rename(tmpPath, cdrPath);
    return { token, cdrPath };
  }

  if (existsSync(link)) {
    await fs.copyFile(link, cdrPath);
    return { token, cdrPath };
  }

  throw new Error(`File CDR tidak ditemukan: ${link}`);
}

/**
 * Jalur impor JSON AJT: `pola[].ukuran[]` + master bergrup-QR.
 * Satu ukuran = satu grup container; tiap anak langsung grup menjadi 1 item.
 */
export async function importAjtPola(params: {
  entries: AjtPolaEntry[];
  cdrCacheDir: string;
  tempDir: string;
}): Promise<{ items: AjtImportedItem[]; unmatched: string[] }> {
  const { entries, cdrCacheDir, tempDir } = params;
  await fs.mkdir(cdrCacheDir, { recursive: true });

  const byLink = new Map<string, { kodeDesign: string; sizes: string[] }>();
  for (const entry of entries) {
    const link = typeof entry.linkDesign === 'string' ? entry.linkDesign.trim() : '';
    if (!link) continue;
    const kodeDesign =
      typeof entry.kodeDesign === 'string' ? entry.kodeDesign.trim() : '';
    const sizes = Array.isArray(entry.ukuran)
      ? entry.ukuran
          .map((size) => normalizeSize(String(size)))
          .filter((size) => size.length > 0)
      : [];
    if (sizes.length === 0) continue;

    const existing = byLink.get(link);
    if (existing) {
      for (const size of sizes) {
        if (!existing.sizes.includes(size)) existing.sizes.push(size);
      }
    } else {
      byLink.set(link, { kodeDesign, sizes: [...new Set(sizes)] });
    }
  }

  if (byLink.size === 0) {
    throw new Error('Tidak ada pola dengan linkDesign dan ukuran yang valid.');
  }

  const items: AjtImportedItem[] = [];
  const unmatched: string[] = [];
  let linkIdx = 0;

  for (const [link, { kodeDesign, sizes }] of byLink) {
    linkIdx++;
    if (linkIdx > 1) {
      await new Promise((r) => setTimeout(r, 800));
    }

    const { token, cdrPath } = await ensureCdr(link, cdrCacheDir);
    const workDir = path.join(tempDir, `cdr_${linkIdx}`);
    await fs.mkdir(workDir, { recursive: true });

    const nodes = await readTree(
      cdrPath,
      workDir,
      path.join(cdrCacheDir, `${token}.tree.json`)
    );
    const containers = await resolveContainers(
      cdrPath,
      nodes,
      workDir,
      path.join(cdrCacheDir, `${token}.qr-container.json`),
      sizes
    );

    const wanted: Array<{
      size: string;
      pageIndex: number;
      partId: number;
      partQrId?: number;
      partLabel?: string;
    }> = [];
    for (const size of sizes) {
      const container = containers.get(size);
      if (!container) continue;
      for (const part of container.parts) {
        wanted.push({
          size,
          pageIndex: container.pageIndex,
          partId: part.partId,
          ...(part.qrId ? { partQrId: part.qrId } : {}),
          ...(part.partLabel ? { partLabel: part.partLabel } : {}),
        });
      }
    }

    const partsDir = path.join(workDir, 'parts');
    await fs.mkdir(partsDir, { recursive: true });

    const targets = wanted.map((w) => ({
      pageIndex: w.pageIndex,
      topStaticId: w.partId,
      qrStaticId: w.partQrId ?? 0,
      outPng: `part_${w.pageIndex}_${w.partId}.png`,
    }));
    const targetsPath = path.join(workDir, 'part-targets.json');
    await writeJson(targetsPath, targets);

    const renderRes = await runQrScript([
      '-Mode',
      'render',
      '-InputPath',
      cdrPath,
      '-OutDir',
      partsDir,
      '-TargetsPath',
      targetsPath,
    ]);

    const rendered = Array.isArray(renderRes.rendered)
      ? (renderRes.rendered as RenderedTarget[])
      : [];
    const renderedByFile = new Map(rendered.map((r) => [r.OutPng, r]));

    const counterBySize = new Map<string, number>();

    for (const w of wanted) {
      const outPng = `part_${w.pageIndex}_${w.partId}.png`;
      const info = renderedByFile.get(outPng);
      if (!info) {
        unmatched.push(`${w.size} (bagian ${w.partId})`);
        continue;
      }

      const pngPath = path.join(partsDir, outPng);
      if (!existsSync(pngPath)) {
        unmatched.push(`${w.size} (bagian ${w.partId})`);
        continue;
      }
      const buf = await fs.readFile(pngPath);

      const next = (counterBySize.get(w.size) ?? 0) + 1;
      counterBySize.set(w.size, next);
      const label = `${w.size}_bagian${next}`;

      items.push({
        kodeDesign,
        kodeBagian: label,
        ...(w.partLabel ? { partLabel: w.partLabel } : {}),
        linkDesign: link,
        qty: 1,
        fileName: `${label}.png`,
        pngBase64: `data:image/png;base64,${buf.toString('base64')}`,
        widthCm: info.WidthCm,
        heightCm: info.HeightCm,
        dpi: info.ExportDpi,
        cdrSource: {
          token,
          pageIndex: w.pageIndex,
          shapeStaticId: w.partId,
          ...(w.partQrId ? { removeSubStaticId: w.partQrId } : {}),
        },
      });
    }
  }

  return { items, unmatched };
}
