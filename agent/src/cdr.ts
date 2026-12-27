import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import { config } from "./config";
import { AgentError } from "./errors";
import { log } from "./logger";
import type { ContainerInfo, ContainerPartInfo, RenderedPart, ShapeNode } from "./types";

const execFileAsync = promisify(execFile);

const SHAPE_GROUP = 7;
const SHAPE_BITMAP = 5;

function normalizeSize(value: string): string {
  return value.trim().toUpperCase();
}

export function linkHash(link: string): string {
  return crypto.createHash("sha1").update(link).digest("hex").slice(0, 16);
}

export async function ensureCdr(link: string, cacheDir: string): Promise<string> {
  await fsp.mkdir(cacheDir, { recursive: true });
  const cdrPath = path.join(cacheDir, `${linkHash(link)}.cdr`);

  if (fs.existsSync(cdrPath)) return cdrPath;

  if (/^https?:\/\//i.test(link)) {
    let res: Response;
    try {
      res = await fetch(link);
    } catch (err) {
      throw new AgentError(
        "DOWNLOAD_FAILED",
        `Gagal mengunduh CDR: ${link} (${err instanceof Error ? err.message : err})`,
      );
    }
    if (!res.ok) {
      throw new AgentError(
        "DOWNLOAD_FAILED",
        `Gagal mengunduh CDR: ${link} (HTTP ${res.status})`,
      );
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const tmpPath = `${cdrPath}.tmp`;
    await fsp.writeFile(tmpPath, buf);
    await fsp.rename(tmpPath, cdrPath);
    return cdrPath;
  }

  if (fs.existsSync(link)) {
    await fsp.copyFile(link, cdrPath);
    return cdrPath;
  }

  throw new AgentError("DOWNLOAD_FAILED", `File CDR tidak ditemukan: ${link}`);
}

interface PsResult {
  ok?: boolean;
  error?: string;
  nodes?: ShapeNode[];
  rendered?: Array<{
    PageIndex: number;
    TopStaticId: number;
    OutPng: string;
    WidthCm: number;
    HeightCm: number;
    ExportDpi: number;
  }>;
}

async function runPsOnce(args: string[]): Promise<PsResult> {
  const outDir = args[args.indexOf("-OutDir") + 1];
  await fsp.mkdir(outDir, { recursive: true });

  let stdout = "";
  let stderr = "";
  try {
    const res = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        config.psScript,
        ...args,
      ],
      {
        timeout: config.corelTimeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
    );
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
    if (execErr.killed) {
      throw new AgentError("TIMEOUT", "CorelDRAW melebihi batas waktu pemrosesan.");
    }
    stdout = execErr.stdout ?? "";
    stderr = execErr.stderr ?? execErr.message ?? "";
  }

  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const jsonLine = [...lines].reverse().find((l) => l.startsWith("{"));

  if (!jsonLine) {
    throw new AgentError(
      "COREL_ERROR",
      stderr.trim() || "Gagal menjalankan script CorelDRAW.",
    );
  }

  let parsed: PsResult;
  try {
    parsed = JSON.parse(jsonLine) as PsResult;
  } catch {
    throw new AgentError("COREL_ERROR", "Output script CorelDRAW bukan JSON yang valid.");
  }

  if (!parsed.ok) {
    const message = typeof parsed.error === "string" ? parsed.error : "CorelDRAW gagal memproses file.";
    const code = /tidak ditemukan|Failed to open document/i.test(message)
      ? "CDR_OPEN_FAILED"
      : "COREL_ERROR";
    throw new AgentError(code, message);
  }

  return parsed;
}

async function runPs(args: string[]): Promise<PsResult> {
  try {
    return await runPsOnce(args);
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (
      err instanceof AgentError &&
      (err.code === "TIMEOUT" ||
        message.includes("Failed to open document") ||
        message.includes("tidak ditemukan"))
    ) {
      throw err;
    }
    await new Promise((r) => setTimeout(r, 1500));
    return runPsOnce(args);
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(value), "utf8");
}

export async function readTree(cdrPath: string, workDir: string): Promise<ShapeNode[]> {
  const cachePath = path.join(workDir, "tree.json");
  const cached = await readJson<ShapeNode[]>(cachePath);
  if (Array.isArray(cached) && cached.length > 0) return cached;

  const res = await runPs([
    "-Mode",
    "tree",
    "-InputPath",
    cdrPath,
    "-OutDir",
    path.join(workDir, "tree-out"),
  ]);

  const nodes = Array.isArray(res.nodes) ? res.nodes : [];
  if (nodes.length === 0) {
    throw new AgentError(
      "PART_EMPTY",
      "Struktur file CDR kosong atau tidak terbaca oleh CorelDRAW.",
    );
  }
  await writeJson(cachePath, nodes);
  return nodes;
}

function decodeQrFromPng(file: string): string | null {
  try {
    const parsed = PNG.sync.read(fs.readFileSync(file));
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

    const result = jsQR(padded, pw, ph, { inversionAttempts: "attemptBoth" });
    return result?.data ? result.data.trim() : null;
  } catch {
    return null;
  }
}

function buildChildrenIndex(nodes: ShapeNode[]): Map<number, ShapeNode[]> {
  const index = new Map<number, ShapeNode[]>();
  for (const node of nodes) {
    const list = index.get(node.ParentStaticId) ?? [];
    list.push(node);
    index.set(node.ParentStaticId, list);
  }
  return index;
}

function findTopLevelAncestor(node: ShapeNode, byId: Map<number, ShapeNode>): ShapeNode | null {
  let current = node;
  let guard = 0;
  while (current.ParentStaticId !== 0 && guard < 12) {
    const parent = byId.get(current.ParentStaticId);
    if (!parent) return null;
    current = parent;
    guard++;
  }
  return current.ParentStaticId === 0 ? current : null;
}

function directChildUnderAncestor(
  node: ShapeNode,
  ancestorId: number,
  byId: Map<number, ShapeNode>,
): ShapeNode | null {
  let current: ShapeNode | undefined = node;
  let guard = 0;
  while (current && guard < 12) {
    if (current.ParentStaticId === ancestorId) return current;
    current = byId.get(current.ParentStaticId);
    guard++;
  }
  return null;
}

function isQrLike(node: ShapeNode): boolean {
  if (node.Type !== SHAPE_BITMAP) return false;
  const w = node.WidthCm;
  const h = node.HeightCm;
  if (w < 2 || h < 2) return false;
  if (w > 200 || h > 200) return false;
  const ratio = w / Math.max(0.001, h);
  return ratio >= 0.75 && ratio <= 1.35;
}

interface QrCacheFile {
  version: number;
  texts: Record<string, string>;
}

function qrKey(pageIndex: number, staticId: number): string {
  return `p${pageIndex}:s${staticId}`;
}

async function resolveQrTexts(
  cdrPath: string,
  nodes: ShapeNode[],
  workDir: string,
  qrDir: string,
): Promise<Map<number, string>> {
  const cachePath = path.join(workDir, "qr-cache.json");
  const cached = await readJson<QrCacheFile>(cachePath);
  const texts: Record<string, string> =
    cached && cached.version === 2 && cached.texts ? { ...cached.texts } : {};

  const candidates = nodes.filter(isQrLike);
  const missing = candidates.filter(
    (c) => texts[qrKey(c.PageIndex, c.StaticId)] === undefined,
  );

  if (missing.length > 0) {
    const targets = missing.map((c) => ({
      pageIndex: c.PageIndex,
      topStaticId: c.StaticId,
      outPng: `qr_${c.PageIndex}_${c.StaticId}.png`,
    }));
    const targetsPath = path.join(workDir, "qr-targets.json");
    await writeJson(targetsPath, targets);

    await runPs([
      "-Mode",
      "render",
      "-InputPath",
      cdrPath,
      "-OutDir",
      qrDir,
      "-TargetsPath",
      targetsPath,
    ]);

    for (const candidate of missing) {
      const pngPath = path.join(qrDir, `qr_${candidate.PageIndex}_${candidate.StaticId}.png`);
      const decoded = fs.existsSync(pngPath) ? decodeQrFromPng(pngPath) : null;
      texts[qrKey(candidate.PageIndex, candidate.StaticId)] = decoded ?? "";
    }

    await writeJson(cachePath, { version: 2, texts } satisfies QrCacheFile);
  }

  const byStaticId = new Map<number, string>();
  for (const candidate of candidates) {
    const text = texts[qrKey(candidate.PageIndex, candidate.StaticId)];
    if (text) byStaticId.set(candidate.StaticId, normalizeSize(text));
  }
  return byStaticId;
}

const KNOWN_PART_KEYWORDS = [
  "DEPAN",
  "BELAKANG",
  "BADAN",
  "LENGAN",
  "KUPLUK",
  "HOOD",
  "SAKU",
  "MANSET",
  "KERAH",
  "RIB",
  "KANTONG",
  "TANGAN",
  "FRONT",
  "BACK",
  "SLEEVE",
  "POCKET",
];

function isLikelyPartLabel(text: string): boolean {
  const upper = text.trim().toUpperCase();
  if (!upper) return false;
  return KNOWN_PART_KEYWORDS.some((kw) => upper.includes(kw));
}

function normalizePartLabel(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, " ");
}

export async function resolveContainers(
  cdrPath: string,
  nodes: ShapeNode[],
  workDir: string,
  requestedSizes: string[],
): Promise<Map<string, ContainerInfo>> {
  const qrDir = path.join(workDir, "qr");
  const qrTextByStaticId = await resolveQrTexts(cdrPath, nodes, workDir, qrDir);

  const byId = new Map<number, ShapeNode>();
  for (const node of nodes) byId.set(node.StaticId, node);
  const childrenIndex = buildChildrenIndex(nodes);

  // Kumpulkan semua QR per grup induk teratas untuk memisahkan QR Ukuran (luar) vs QR Bagian (sub-grup)
  const qrsByContainer = new Map<
    number,
    { ancestor: ShapeNode; qrs: Array<{ node: ShapeNode; branch: ShapeNode; text: string }> }
  >();

  for (const node of nodes) {
    const raw = qrTextByStaticId.get(node.StaticId);
    if (!raw) continue;
    const text = normalizePartLabel(raw);

    const ancestor = findTopLevelAncestor(node, byId);
    if (!ancestor || ancestor.Type !== SHAPE_GROUP) {
      log.warn("QR ditemukan di luar grup container, dilewati", {
        qrId: node.StaticId,
        text,
      });
      continue;
    }

    const branch = directChildUnderAncestor(node, ancestor.StaticId, byId);
    if (!branch) continue;

    const bucket = qrsByContainer.get(ancestor.StaticId) ?? { ancestor, qrs: [] };
    bucket.qrs.push({ node, branch, text });
    qrsByContainer.set(ancestor.StaticId, bucket);
  }

  const containers = new Map<string, ContainerInfo>();

  for (const { ancestor, qrs } of qrsByContainer.values()) {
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
      (child) => child.StaticId !== sizeQr.branch.StaticId,
    );

    if (partChildren.length === 0) {
      throw new AgentError(
        "EMPTY_PARTS",
        `Grup QR '${sizeText}' tidak memiliki bagian yang bisa di-layout.`,
      );
    }

    if (containers.has(sizeText)) {
      log.warn("Kode ukuran muncul lebih dari sekali, memakai kemunculan pertama", {
        size: sizeText,
        keptContainer: containers.get(sizeText)?.containerId,
        ignoredContainer: ancestor.StaticId,
      });
      continue;
    }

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

  const available = [...containers.keys()].sort((a, b) => a.localeCompare(b));
  const missing = requestedSizes.filter((size) => !containers.has(size));
  if (missing.length > 0) {
    throw new AgentError(
      "SIZE_NOT_FOUND",
      `Ukuran ${missing.join(", ")} tidak ditemukan di file CDR. QR yang tersedia: ${
        available.length > 0 ? available.join(", ") : "tidak ada"
      }.`,
    );
  }

  return containers;
}

interface PartsCacheFile {
  version: number;
  parts: Record<
    string,
    { outPng: string; widthCm: number; heightCm: number }
  >;
}

export async function renderParts(
  cdrPath: string,
  workDir: string,
  containers: ContainerInfo[],
): Promise<RenderedPart[]> {
  const partsDir = path.join(workDir, "parts");
  const cachePath = path.join(workDir, "parts-cache.json");
  const cached = await readJson<PartsCacheFile>(cachePath);
  const cache: Record<string, { outPng: string; widthCm: number; heightCm: number }> =
    cached && cached.version === 3 && cached.parts ? { ...cached.parts } : {};

  const wanted: Array<{
    size: string;
    pageIndex: number;
    partId: number;
    partQrId?: number;
    partLabel?: string;
  }> = [];
  const seen = new Set<string>();
  for (const container of containers) {
    for (const part of container.parts) {
      const key = `${container.pageIndex}:${part.partId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      wanted.push({
        size: container.size,
        pageIndex: container.pageIndex,
        partId: part.partId,
        ...(part.qrId ? { partQrId: part.qrId } : {}),
        ...(part.partLabel ? { partLabel: part.partLabel } : {}),
      });
    }
  }

  const missing = wanted.filter((w) => {
    const entry = cache[`${w.pageIndex}:${w.partId}`];
    return !entry || !fs.existsSync(path.join(partsDir, entry.outPng));
  });

  if (missing.length > 0) {
    const targets = missing.map((w) => ({
      pageIndex: w.pageIndex,
      topStaticId: w.partId,
      qrStaticId: w.partQrId ?? 0,
      outPng: `part_${w.pageIndex}_${w.partId}.png`,
    }));
    const targetsPath = path.join(workDir, "part-targets.json");
    await writeJson(targetsPath, targets);

    const res = await runPs([
      "-Mode",
      "render",
      "-InputPath",
      cdrPath,
      "-OutDir",
      partsDir,
      "-TargetsPath",
      targetsPath,
    ]);

    const rendered = Array.isArray(res.rendered) ? res.rendered : [];
    for (const item of rendered) {
      cache[`${item.PageIndex}:${item.TopStaticId}`] = {
        outPng: item.OutPng,
        widthCm: item.WidthCm,
        heightCm: item.HeightCm,
      };
    }
    await writeJson(cachePath, { version: 3, parts: cache } satisfies PartsCacheFile);
  }

  const result: RenderedPart[] = [];
  for (const w of wanted) {
    const entry = cache[`${w.pageIndex}:${w.partId}`];
    if (!entry) {
      throw new AgentError(
        "COREL_ERROR",
        `Bagian ${w.partId} gagal dirender oleh CorelDRAW.`,
      );
    }
    const pngPath = path.join(partsDir, entry.outPng);
    if (!fs.existsSync(pngPath)) {
      throw new AgentError(
        "COREL_ERROR",
        `Hasil render bagian ${w.partId} tidak ditemukan.`,
      );
    }
    result.push({
      size: w.size,
      pageIndex: w.pageIndex,
      partId: w.partId,
      ...(w.partQrId ? { partQrId: w.partQrId } : {}),
      ...(w.partLabel ? { partLabel: w.partLabel } : {}),
      pngPath,
      widthCm: entry.widthCm,
      heightCm: entry.heightCm,
    });
  }

  return result;
}
