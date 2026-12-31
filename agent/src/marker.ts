import { buildComplementCanvas } from "../../src/lib/complementPlanner";
import { planSteppedZonesTubular } from "../../src/lib/steppedZonePlanner";
import { type FoldPair } from "../../src/lib/tubularRowPacker";
import type {
  AlphaMask,
  ColorDemandRow,
  DesignItem,
  GangSheetConfig,
} from "../../src/types/gangsheet";
import { packWithSparrow } from "./sparrow";
import type {
  NormalizedPermintaanItem,
  PackConfig,
  PackItem,
  PackOutcome,
  SavedLayout,
  SavedLayoutItem,
  StokTambahanEntry,
  TargetStokEntry,
  TotalGelaranByColor,
} from "./types";

const MAX_PCS_PER_ROLL = 120;

function splitCountAcrossRolls(
  total: number,
  rollWeights: Array<{ kainKe: number; pcs: number }>,
): Array<{ kainKe: number; count: number }> {
  if (total <= 0) return [];
  if (rollWeights.length <= 1) {
    return [{ kainKe: rollWeights[0]?.kainKe ?? 1, count: total }];
  }
  const sumW = rollWeights.reduce((s, r) => s + Math.max(1, r.pcs), 0);
  const raw = rollWeights.map((r) => {
    const exact = (total * Math.max(1, r.pcs)) / Math.max(1, sumW);
    const floorVal = Math.floor(exact);
    return { kainKe: r.kainKe, floorVal, frac: exact - floorVal };
  });
  let allocated = raw.reduce((s, r) => s + r.floorVal, 0);
  const rem = total - allocated;
  const order = [...raw].sort((a, b) => b.frac - a.frac || a.kainKe - b.kainKe);
  for (let i = 0; i < rem; i++) {
    order[i % order.length].floorVal += 1;
    allocated += 1;
  }
  return raw
    .filter((r) => r.floorVal > 0)
    .map((r) => ({ kainKe: r.kainKe, count: r.floorVal }));
}

function annotateStepsWithRolls(
  rawSteps: string[],
  rollWeightsByColor: Map<string, Array<{ kainKe: number; pcs: number }>>,
): string[] {
  const expanded: string[] = [];
  for (const raw of rawSteps) {
    const cleaned = raw.replace(/^\d+\.\s*/, "").trim();
    const mBracket = cleaned.match(/^\[([^\]]+)\]\s*(.*)$/);
    if (!mBracket) {
      expanded.push(cleaned);
      continue;
    }
    const bracketLabel = mBracket[1].trim();
    const rest = mBracket[2].trim();
    const mParen = bracketLabel.match(/\(([^)]+)\)\s*$/);
    const plainWarna = (mParen ? mParen[1] : bracketLabel).trim().toUpperCase();
    const weights = rollWeightsByColor.get(plainWarna) ?? [{ kainKe: 1, pcs: 1 }];

    if (weights.length <= 1) {
      const k = weights[0]?.kainKe ?? 1;
      expanded.push(`[${bracketLabel} ke-${k}] ${rest}`);
      continue;
    }

    const mGlr = rest.match(/^(.*?(?:Gelar\s+|\+))(\d+)(\s+glr.*)$/i);
    if (!mGlr) {
      for (const w of weights) {
        expanded.push(`[${bracketLabel} ke-${w.kainKe}] ${rest}`);
      }
      continue;
    }
    const prefix = mGlr[1];
    const totalGlr = Number(mGlr[2]) || 0;
    const suffix = mGlr[3];
    const parts = splitCountAcrossRolls(totalGlr, weights);
    for (const part of parts) {
      expanded.push(
        `[${bracketLabel} ke-${part.kainKe}] ${prefix}${part.count}${suffix}`,
      );
    }
  }
  return expanded.map((step, idx) => `${idx + 1}. ${step}`);
}

interface ExtraBucket {
  warna: string;
  ukuran: string;
  kodeProduk: string;
  kategoriSlug: string;
  patternKey: string;
  qty: number;
}

function parseColorLabel(rawLabel: string): {
  kodeProduk: string;
  warna: string;
} {
  const m = rawLabel.trim().match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (m) {
    return {
      kodeProduk: m[1].trim().toUpperCase(),
      warna: m[2].trim().toUpperCase(),
    };
  }
  return { kodeProduk: "", warna: rawLabel.trim().toUpperCase() };
}

function addExtraBucket(
  map: Map<string, ExtraBucket>,
  bucket: ExtraBucket,
): void {
  if (bucket.qty <= 0) return;
  const key = `${bucket.warna}|${bucket.kodeProduk}|${bucket.patternKey}|${bucket.ukuran}`;
  const existing = map.get(key);
  if (existing) {
    existing.qty += bucket.qty;
    if (!existing.kategoriSlug && bucket.kategoriSlug) {
      existing.kategoriSlug = bucket.kategoriSlug;
    }
  } else {
    map.set(key, { ...bucket });
  }
}

function buildRollSplitPayload(params: {
  permintaanList: NormalizedPermintaanItem[];
  extraBuckets: Map<string, ExtraBucket>;
  rawGelaranUtama: Array<{ warna: string; jumlahGelaran: number }>;
  rawGelaranPelengkap: Array<{ warna: string; jumlahGelaran: number }>;
  rawStepsUtama: string[];
  rawStepsPelengkap: string[];
  metaByColor: Map<string, { kodeProduk: string; kategoriSlug: string }>;
}): {
  totalGelaranUtama: TotalGelaranByColor[];
  totalGelaranPelengkap: TotalGelaranByColor[];
  targetStok: TargetStokEntry[];
  stokTambahan: StokTambahanEntry[];
  spreadingStepsUtama: string[];
  spreadingStepsPelengkap: string[];
} {
  const {
    permintaanList,
    extraBuckets,
    rawGelaranUtama,
    rawGelaranPelengkap,
    rawStepsUtama,
    rawStepsPelengkap,
    metaByColor,
  } = params;

  const targetStok: TargetStokEntry[] = [];
  const stokTambahan: StokTambahanEntry[] = [];
  const rollWeightsByColor = new Map<
    string,
    Array<{ kainKe: number; pcs: number }>
  >();

  // Daftar warna unik sesuai urutan permintaan + warna dari gelaran
  const colorOrder: string[] = [];
  for (const p of permintaanList) {
    const w = p.warna.trim().toUpperCase();
    if (w && !colorOrder.includes(w)) colorOrder.push(w);
  }
  for (const g of [...rawGelaranUtama, ...rawGelaranPelengkap]) {
    const w = g.warna.trim().toUpperCase();
    if (w && !colorOrder.includes(w)) colorOrder.push(w);
  }

  const remainingExtra = new Map<string, ExtraBucket>();
  for (const [k, v] of extraBuckets.entries()) {
    remainingExtra.set(k, { ...v });
  }

  for (const warna of colorOrder) {
    let kainKe = 1;
    let rollUsed = 0;
    const pcsByRoll = new Map<number, number>();
    const addRollPcs = (r: number, pcs: number) => {
      if (pcs <= 0) return;
      pcsByRoll.set(r, (pcsByRoll.get(r) ?? 0) + pcs);
    };

    const colorPerms = permintaanList.filter(
      (p) => p.warna.trim().toUpperCase() === warna,
    );

    for (const p of colorPerms) {
      const sz = p.ukuran.trim().toUpperCase();
      const pKode = (p.kodeProduk || "").trim().toUpperCase();
      const pPk = (p.kodePola || p.idDesignPola || "").trim().toUpperCase();
      const pId = (p.idDesignPola || "").trim().toUpperCase();

      // Cocokkan ekstra secara presisi per (warna, kodeProduk/patternKey, ukuran)
      // agar 2 pola berbeda dengan warna & ukuran yang sama tidak saling bentrok.
      let remExtra = 0;
      for (const bucket of remainingExtra.values()) {
        if (bucket.qty <= 0) continue;
        if (bucket.warna !== warna || bucket.ukuran !== sz) continue;
        if (bucket.kodeProduk && pKode && bucket.kodeProduk !== pKode) continue;
        if (
          bucket.patternKey &&
          pPk &&
          bucket.patternKey !== pPk &&
          bucket.patternKey !== pId
        ) {
          continue;
        }
        remExtra += bucket.qty;
        bucket.qty = 0;
      }

      let remTarget = Math.max(0, p.jumlah);

      while (remTarget > 0 || remExtra > 0) {
        if (rollUsed >= MAX_PCS_PER_ROLL) {
          kainKe += 1;
          rollUsed = 0;
        }
        const cap = MAX_PCS_PER_ROLL - rollUsed;
        const takeTarget = Math.min(remTarget, cap);
        const takeExtra = Math.min(remExtra, cap - takeTarget);
        targetStok.push({
          ...(p.idPermintaan ? { idPermintaan: p.idPermintaan } : {}),
          kodeProduk: p.kodeProduk,
          kategoriSlug: p.kategoriSlug,
          warna,
          kainKe,
          ukuran: sz,
          jumlah: takeTarget,
          jumlahTambahan: takeExtra,
        });
        rollUsed += takeTarget + takeExtra;
        addRollPcs(kainKe, takeTarget + takeExtra);
        remTarget -= takeTarget;
        remExtra -= takeExtra;
      }
    }

    // Sisa ekstra untuk ukuran/pola yang tidak diminta oleh warna ini -> masuk stokTambahan
    const fallbackMeta = metaByColor.get(warna) ?? {
      kodeProduk: colorPerms[0]?.kodeProduk ?? "",
      kategoriSlug: colorPerms[0]?.kategoriSlug ?? "",
    };
    for (const bucket of remainingExtra.values()) {
      if (bucket.warna !== warna || bucket.qty <= 0) continue;
      let remExtra = bucket.qty;
      bucket.qty = 0;
      while (remExtra > 0) {
        if (rollUsed >= MAX_PCS_PER_ROLL) {
          kainKe += 1;
          rollUsed = 0;
        }
        const cap = MAX_PCS_PER_ROLL - rollUsed;
        const takeExtra = Math.min(remExtra, cap);
        stokTambahan.push({
          kodeProduk: bucket.kodeProduk || fallbackMeta.kodeProduk,
          kategoriSlug: bucket.kategoriSlug || fallbackMeta.kategoriSlug,
          warna,
          kainKe,
          ukuran: bucket.ukuran,
          jumlah: takeExtra,
          jumlahTambahan: 0,
        });
        rollUsed += takeExtra;
        addRollPcs(kainKe, takeExtra);
        remExtra -= takeExtra;
      }
    }

    const weights = Array.from(pcsByRoll.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([r, pcs]) => ({ kainKe: r, pcs }));
    rollWeightsByColor.set(
      warna,
      weights.length > 0 ? weights : [{ kainKe: 1, pcs: 1 }],
    );
  }

  const totalGelaranUtama: TotalGelaranByColor[] = [];
  for (const g of rawGelaranUtama) {
    const w = g.warna.trim().toUpperCase();
    const weights = rollWeightsByColor.get(w) ?? [{ kainKe: 1, pcs: 1 }];
    for (const part of splitCountAcrossRolls(g.jumlahGelaran, weights)) {
      totalGelaranUtama.push({
        warna: w,
        kainKe: part.kainKe,
        jumlahGelaran: part.count,
      });
    }
  }

  // Gelaran & langkah Pelengkap Sisa selalu mengikuti roll terakhir (kainKe tertinggi)
  // untuk warna tersebut, agar selaras dengan tambahan pcs yang masuk di roll terakhir.
  const lastRollWeightsByColor = new Map<
    string,
    Array<{ kainKe: number; pcs: number }>
  >();
  for (const [w, weights] of rollWeightsByColor.entries()) {
    const last = weights[weights.length - 1] ?? { kainKe: 1, pcs: 1 };
    lastRollWeightsByColor.set(w, [{ kainKe: last.kainKe, pcs: Math.max(1, last.pcs) }]);
  }

  const totalGelaranPelengkap: TotalGelaranByColor[] = [];
  for (const g of rawGelaranPelengkap) {
    const w = g.warna.trim().toUpperCase();
    const lastRoll = lastRollWeightsByColor.get(w)?.[0]?.kainKe ?? 1;
    if (g.jumlahGelaran > 0) {
      totalGelaranPelengkap.push({
        warna: w,
        kainKe: lastRoll,
        jumlahGelaran: g.jumlahGelaran,
      });
    }
  }

  const spreadingStepsUtama = annotateStepsWithRolls(
    rawStepsUtama,
    rollWeightsByColor,
  );
  const spreadingStepsPelengkap = annotateStepsWithRolls(
    rawStepsPelengkap,
    lastRollWeightsByColor,
  );

  return {
    totalGelaranUtama,
    totalGelaranPelengkap,
    targetStok,
    stokTambahan,
    spreadingStepsUtama,
    spreadingStepsPelengkap,
  };
}

function gcdTwo(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return Math.max(1, x);
}

function computeGcd(nums: number[]): number {
  if (nums.length === 0) return 1;
  return nums.reduce((acc, n) => gcdTwo(acc, n), nums[0]);
}

function sliceAlphaMaskHalf(
  mask: AlphaMask,
  side: "left" | "right",
): { mask: AlphaMask; wRatio: number; hRatio: number } {
  const fullW = mask.width;
  const fullH = mask.height;
  const midX = Math.floor(fullW / 2);
  const sx = side === "left" ? 0 : midX;
  const sw = side === "left" ? midX : fullW - midX;

  let minX = sw;
  let minY = fullH;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < fullH; y++) {
    const rowOff = y * fullW;
    for (let x = 0; x < sw; x++) {
      if (mask.data[rowOff + sx + x] === 1) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    minX = 0;
    minY = 0;
    maxX = Math.max(0, sw - 1);
    maxY = Math.max(0, fullH - 1);
  }

  const tw = Math.max(1, maxX - minX + 1);
  const th = Math.max(1, maxY - minY + 1);
  const out = new Uint8Array(tw * th);
  let solid = 0;
  for (let y = 0; y < th; y++) {
    const srcOff = (minY + y) * fullW + sx + minX;
    const dstOff = y * tw;
    for (let x = 0; x < tw; x++) {
      const v = mask.data[srcOff + x];
      out[dstOff + x] = v;
      if (v === 1) solid++;
    }
  }

  return {
    mask: {
      width: tw,
      height: th,
      data: out,
      fillRatio: solid / Math.max(1, tw * th),
    },
    wRatio: tw / Math.max(1, fullW),
    hRatio: th / Math.max(1, fullH),
  };
}

function toPseudoDesignItem(item: PackItem, patternKey?: string): DesignItem {
  const qty = Math.max(1, item.qty ?? 1);
  return {
    id: item.id,
    fileName: item.fileName,
    fileSize: 0,
    originalPx: { w: item.alphaMask?.width ?? 100, h: item.alphaMask?.height ?? 100 },
    trimmedPx: { w: item.alphaMask?.width ?? 100, h: item.alphaMask?.height ?? 100 },
    trimBox: {
      minX: 0,
      minY: 0,
      maxX: Math.max(0, (item.alphaMask?.width ?? 100) - 1),
      maxY: Math.max(0, (item.alphaMask?.height ?? 100) - 1),
    },
    targetCm: { w: item.wCm, h: item.hCm },
    qty,
    lockOrientation: false,
    manualRotationDeg: 0,
    dpi: 300,
    dpiWarning: false,
    trimmedBlob: new Blob(),
    objectUrl: "",
    alphaMask: item.alphaMask ?? {
      width: 1,
      height: 1,
      data: new Uint8Array([1]),
      fillRatio: 1,
    },
    sizeGroup: item.size,
    ...(item.partLabel ? { partLabel: item.partLabel } : {}),
    ...(patternKey ? { patternKey } : {}),
  };
}

function buildNodeFoldPair(item: PackItem, baseDesign: DesignItem): FoldPair | null {
  const mask = item.alphaMask;
  if (!mask || mask.width < 8 || mask.height < 4) return null;

  const leftSlice = sliceAlphaMaskHalf(mask, "left");
  const rightSlice = sliceAlphaMaskHalf(mask, "right");
  const leftW = Math.max(0.5, Number((item.wCm * leftSlice.wRatio).toFixed(3)));
  const leftH = Math.max(0.5, Number((item.hCm * leftSlice.hRatio).toFixed(3)));
  const rightW = Math.max(0.5, Number((item.wCm * rightSlice.wRatio).toFixed(3)));
  const rightH = Math.max(0.5, Number((item.hCm * rightSlice.hRatio).toFixed(3)));
  const baseName = item.fileName.replace(/\.png$/i, "");

  const leftHalf: DesignItem = {
    ...baseDesign,
    id: `${item.id}__L`,
    fileName: `${baseName}_(Kiri).png`,
    targetCm: { w: leftW, h: leftH },
    alphaMask: leftSlice.mask,
  };
  const rightHalf: DesignItem = {
    ...baseDesign,
    id: `${item.id}__R`,
    fileName: `${baseName}_(Kanan).png`,
    targetCm: { w: rightW, h: rightH },
    alphaMask: rightSlice.mask,
  };

  return {
    sourceId: item.id,
    fileName: item.fileName,
    leftHalf,
    rightHalf,
  };
}

/**
 * Menghitung hasil produksi & cadangan secara akurat per ukuran (termasuk saat
 * jumlah antar ukuran berbeda atau ganjil seperti XL: 5, L: 8!).
 */
function computeAccurateProduction(
  items: PackItem[],
  tableQtyById: Map<string, number>,
  stacks: number,
  isTurbular: boolean,
): {
  hasilSet: number;
  cadanganSet: number;
  batchDetail: string;
} {
  const mult = isTurbular ? 2 : 1;
  const targetBySize = new Map<string, number>();
  const tableBySize = new Map<string, number>();
  let totalPatternsOnTable = 0;

  for (const it of items) {
    const sz = it.size.trim().toUpperCase() || "ALL";
    const tq = Math.max(1, it.qty ?? 1);
    const mq = tableQtyById.get(it.id) ?? 0;
    totalPatternsOnTable += mq;
    if (!targetBySize.has(sz)) targetBySize.set(sz, tq);
    if (!tableBySize.has(sz)) tableBySize.set(sz, mq);
  }

  let totalProducedPcs = 0;
  let totalExtraPcs = 0;
  const extraParts: string[] = [];

  for (const [sz, targetPcs] of targetBySize.entries()) {
    const onTable = tableBySize.get(sz) ?? 0;
    const producedPcs = onTable * mult * stacks;
    const extraPcs = Math.max(0, producedPcs - targetPcs);
    totalProducedPcs += producedPcs;
    totalExtraPcs += extraPcs;
    if (extraPcs > 0) {
      extraParts.push(`${sz} +${extraPcs}`);
    }
  }

  const extraNote =
    totalExtraPcs > 0
      ? ` · Total ${totalProducedPcs} pcs (+${totalExtraPcs} cadangan${extraParts.length > 0 ? `: ${extraParts.join(", ")}` : ""})`
      : ` · Total ${totalProducedPcs} pcs (0 lebih)`;

  const batchDetail = isTurbular
    ? `${totalPatternsOnTable} pola di meja → jadi ${totalPatternsOnTable * 2} bagian${extraNote}`
    : `${totalPatternsOnTable} bagian${extraNote}`;

  return {
    hasilSet: totalProducedPcs,
    cadanganSet: totalExtraPcs,
    batchDetail,
  };
}

/**
 * Jika 1 unit rasio FPB melebihi maxLengthCm (mis. XL: 5, L: 8 -> FPB(3,4)=1 -> 677 cm > 600 cm),
 * buat peta qty proporsional untuk `S` gelaran agar panjang tetap <= maxLengthCm!
 */
function buildScaledMapForStacks(
  items: PackItem[],
  patternDemandById: Map<string, number>,
  stacks: number,
): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) {
    const dem = patternDemandById.get(it.id) ?? 1;
    m.set(it.id, Math.max(1, Math.ceil(dem / Math.max(1, stacks))));
  }
  return m;
}

/**
 * Menghitung totalGelaran per warna, cadanganStok per (kodePola, kategoriSlug, warna),
 * dan targetStok sesuai kontrak BE AJT saat payload membawa field `warna`.
 */
function computeColorBreakdown(
  items: PackItem[],
  tableQtyById: Map<string, number>,
  permintaanList: NormalizedPermintaanItem[],
  isTurbular: boolean,
): {
  totalGelaranByColor: TotalGelaranByColor[];
  stokTambahan: StokTambahanEntry[];
  targetStok: TargetStokEntry[];
  totalStacksAllColors: number;
  totalProducedPcs: number;
  totalExtraPcs: number;
  colorSummaryLine: string;
} | null {
  const hasColor = permintaanList.some((p) => p.warna.length > 0);
  if (!hasColor || permintaanList.length === 0) return null;

  const mult = isTurbular ? 2 : 1;

  // Kumpulkan daftar warna unik sesuai urutan masuk
  const colors: string[] = [];
  const metaByColor = new Map<
    string,
    { kodeProduk: string; kategoriSlug: string }
  >();
  for (const p of permintaanList) {
    const w = (p.warna || "DEFAULT").trim().toUpperCase();
    if (!colors.includes(w)) colors.push(w);
    if (!metaByColor.has(w)) {
      metaByColor.set(w, {
        kodeProduk: p.kodeProduk,
        kategoriSlug: p.kategoriSlug,
      });
    }
  }

  // Kumpulkan setiap kombinasi unik (idDesignPola, ukuran) yang ada di meja
  const slotMap = new Map<
    string,
    {
      idDesignPola: string;
      kodePola: string;
      kategoriSlug: string;
      ukuran: string;
      onTable: number;
    }
  >();
  for (const it of items) {
    const dp = it.idDesignPola || "";
    const sz = it.size.trim().toUpperCase();
    const key = `${dp}|${sz}`;
    if (!slotMap.has(key)) {
      slotMap.set(key, {
        idDesignPola: dp,
        kodePola: it.kodePola || dp,
        kategoriSlug: it.kategoriSlug || "",
        ukuran: sz,
        onTable: tableQtyById.get(it.id) ?? 0,
      });
    }
  }

  const demandByColorSlot = new Map<string, number>();
  for (const p of permintaanList) {
    const w = (p.warna || "DEFAULT").trim().toUpperCase();
    const key = `${w}|${p.idDesignPola}|${p.ukuran}`;
    demandByColorSlot.set(key, (demandByColorSlot.get(key) ?? 0) + p.jumlah);
  }

  const rawGelaranUtama: Array<{ warna: string; jumlahGelaran: number }> = [];
  const extraBuckets = new Map<string, ExtraBucket>();
  const metaByColorAndDesign = new Map<
    string,
    { kodeProduk: string; kategoriSlug: string }
  >();
  for (const p of permintaanList) {
    const w = (p.warna || "DEFAULT").trim().toUpperCase();
    const dpKey = `${w}|${p.idDesignPola}`;
    if (!metaByColorAndDesign.has(dpKey)) {
      metaByColorAndDesign.set(dpKey, {
        kodeProduk: p.kodeProduk,
        kategoriSlug: p.kategoriSlug,
      });
    }
  }
  let totalStacksAllColors = 0;
  let totalProducedPcs = 0;
  let totalExtraPcs = 0;

  for (const warna of colors) {
    let gelaranForColor = 1;
    for (const slot of slotMap.values()) {
      const need =
        demandByColorSlot.get(`${warna}|${slot.idDesignPola}|${slot.ukuran}`) ?? 0;
      if (need > 0 && slot.onTable > 0) {
        const g = Math.ceil(need / (slot.onTable * mult));
        if (g > gelaranForColor) gelaranForColor = g;
      }
    }

    rawGelaranUtama.push({ warna, jumlahGelaran: gelaranForColor });
    totalStacksAllColors += gelaranForColor;

    for (const slot of slotMap.values()) {
      if (slot.onTable <= 0) continue;
      const produced = slot.onTable * mult * gelaranForColor;
      const need =
        demandByColorSlot.get(`${warna}|${slot.idDesignPola}|${slot.ukuran}`) ?? 0;
      const extra = Math.max(0, produced - need);
      totalProducedPcs += produced;
      totalExtraPcs += extra;

      if (extra > 0) {
        const slotMeta = metaByColorAndDesign.get(
          `${warna}|${slot.idDesignPola}`,
        );
        addExtraBucket(extraBuckets, {
          warna,
          ukuran: slot.ukuran,
          kodeProduk: (slotMeta?.kodeProduk ?? "").trim().toUpperCase(),
          kategoriSlug: slotMeta?.kategoriSlug || slot.kategoriSlug,
          patternKey: (slot.kodePola || slot.idDesignPola).trim().toUpperCase(),
          qty: extra,
        });
      }
    }
  }

  const split = buildRollSplitPayload({
    permintaanList,
    extraBuckets,
    rawGelaranUtama,
    rawGelaranPelengkap: [],
    rawStepsUtama: [],
    rawStepsPelengkap: [],
    metaByColor,
  });

  const colorSummaryLine = split.totalGelaranUtama
    .map((g) => `${g.warna} ke-${g.kainKe}: ${g.jumlahGelaran} glr`)
    .join(" · ");

  return {
    totalGelaranByColor: split.totalGelaranUtama,
    stokTambahan: split.stokTambahan,
    targetStok: split.targetStok,
    totalStacksAllColors,
    totalProducedPcs,
    totalExtraPcs,
    colorSummaryLine,
  };
}

export interface AgentMarkerOptions {
  isTurbular: boolean;
  minLengthCm: number;
  maxLengthCm: number;
  permintaanList?: NormalizedPermintaanItem[];
}

/**
 * Engine Pola Potong untuk .agent (identik 1:1 dengan .print):
 * - isTurbular = true  -> Kain Tubular (Sarung 2 lapis, Tegak 0°/180°, Auto Belah Tepi, Wajib 1 Batch 5–6 m)
 * - isTurbular = false -> Kain Finish (Terbuka 1 lapis, Rotasi Bebas DTF, Tanpa Belah Tepi, Wajib 1 Batch 5–6 m)
 */
export async function packAgentMarker(
  items: PackItem[],
  packConfig: PackConfig,
  options: AgentMarkerOptions,
): Promise<PackOutcome> {
  const started = performance.now();
  const {
    isTurbular,
    minLengthCm,
    maxLengthCm,
    permintaanList = [],
  } = options;
  const printableW = packConfig.rollWidthCm - 2 * packConfig.sideMarginCm;
  const targetMidCm = (minLengthCm + maxLengthCm) * 0.5;

  const patternDemandById = new Map<string, number>();
  let maxPatternDemand = 1;
  for (const it of items) {
    const rawQty = Math.max(1, it.qty ?? 1);
    const dem = isTurbular ? Math.max(1, Math.ceil(rawQty / 2)) : rawQty;
    patternDemandById.set(it.id, dem);
    if (dem > maxPatternDemand) maxPatternDemand = dem;
  }

  const activeGcd = computeGcd(
    items.map((it) => patternDemandById.get(it.id) ?? 1),
  );
  const baseUnitById = new Map<string, number>();
  let unitArea = 0;
  for (const it of items) {
    const bq = Math.max(
      1,
      Math.round((patternDemandById.get(it.id) ?? 1) / activeGcd),
    );
    baseUnitById.set(it.id, bq);
    unitArea += bq * it.wCm * it.hCm;
  }

  const makeKMap = (k: number) => {
    const m = new Map<string, number>();
    for (const it of items) {
      m.set(it.id, (baseUnitById.get(it.id) ?? 1) * k);
    }
    return m;
  };

  // Ringkasan target order per ukuran (mis. "XL: 5 · L: 8 (52 bagian)")
  const qtyBySize = new Map<string, number>();
  let totalOrderParts = 0;
  for (const it of items) {
    const q = Math.max(1, it.qty ?? 1);
    totalOrderParts += q;
    const sz = it.size.trim().toUpperCase();
    if (sz && !qtyBySize.has(sz)) qtyBySize.set(sz, q);
  }
  const targetSummary =
    qtyBySize.size > 0
      ? `${Array.from(qtyBySize.entries())
          .map(([sz, q]) => `${sz}: ${q}`)
          .join(" · ")} (${totalOrderParts} bagian)`
      : `${totalOrderParts} bagian`;

  // =========================================================================
  // 1) KAIN FINISH (Terbuka / 1 lapis, rotasi bebas DTF, tanpa belah tepi)
  // =========================================================================
  if (!isTurbular) {
    const estK = Math.max(
      1,
      Math.min(
        activeGcd,
        Math.round((printableW * targetMidCm * 0.84) / Math.max(1, unitArea)),
      ),
    );
    const probeCache = new Map<number, PackOutcome>();
    const probeFinish = async (k: number): Promise<PackOutcome> => {
      const clamped = Math.max(1, Math.min(activeGcd, k));
      const hit = probeCache.get(clamped);
      if (hit) return hit;
      const kMap = makeKMap(clamped);
      const trialItems = items.map((it) => ({
        ...it,
        qty: kMap.get(it.id) ?? 1,
      }));
      const res = await packWithSparrow(trialItems, {
        ...packConfig,
        allowRotation: true,
        timeLimitSec: 5,
      });
      probeCache.set(clamped, res);
      return res;
    };

    let curK = estK;
    for (let step = 0; step < 4; step++) {
      const res = await probeFinish(curK);
      if (
        res.unplaced.length === 0 &&
        res.totalLengthCm >= minLengthCm &&
        res.totalLengthCm <= maxLengthCm
      ) {
        break;
      }
      if (res.totalLengthCm < minLengthCm) {
        if (curK >= activeGcd) break;
        const nextK = Math.min(
          activeGcd,
          Math.max(
            curK + 1,
            Math.round((targetMidCm / Math.max(1, res.totalLengthCm)) * curK),
          ),
        );
        if (probeCache.has(nextK)) break;
        curK = nextK;
      } else {
        if (curK <= 1) break;
        const nextK = Math.max(
          1,
          Math.min(
            curK - 1,
            Math.floor((maxLengthCm / Math.max(1, res.totalLengthCm)) * curK),
          ),
        );
        if (probeCache.has(nextK)) break;
        curK = nextK;
      }
    }

    const valid = Array.from(probeCache.entries()).filter(
      ([, r]) => r.unplaced.length === 0,
    );
    const inRange = valid.filter(
      ([, r]) =>
        r.totalLengthCm >= minLengthCm && r.totalLengthCm <= maxLengthCm,
    );

    let chosenMap = makeKMap(1);
    let stacks = Math.max(1, activeGcd);

    if (inRange.length > 0) {
      inRange.sort((a, b) => {
        const extraA = Math.ceil(activeGcd / a[0]) * a[0] - activeGcd;
        const extraB = Math.ceil(activeGcd / b[0]) * b[0] - activeGcd;
        return extraA - extraB || b[0] - a[0];
      });
      const chosenK = inRange[0][0];
      chosenMap = makeKMap(chosenK);
      stacks = Math.max(1, Math.ceil(activeGcd / chosenK));
    } else {
      const underMax = valid.filter(([, r]) => r.totalLengthCm <= maxLengthCm);
      if (underMax.length > 0) {
        underMax.sort((a, b) => b[1].totalLengthCm - a[1].totalLengthCm);
        const chosenK = underMax[0][0];
        chosenMap = makeKMap(chosenK);
        stacks = Math.max(1, Math.ceil(activeGcd / chosenK));
      } else {
        // 1 unit rasio FPB > maxLengthCm: bangun peta proporsional per grup (pola, ukuran)
        // agar panjang marker benar-benar masuk [minLengthCm, maxLengthCm] (500–600 cm)
        // lalu sisanya ditumpuk ke atas!
        const sizeGroups = new Map<
          string,
          { itemIds: string[]; demand: number; areaPerSet: number }
        >();
        for (const it of items) {
          const gKey = `${it.idDesignPola || ""}|${it.size.trim().toUpperCase() || it.id}`;
          const dem = patternDemandById.get(it.id) ?? 1;
          const existing = sizeGroups.get(gKey);
          if (existing) {
            existing.itemIds.push(it.id);
            existing.demand = Math.max(existing.demand, dem);
            existing.areaPerSet += it.wCm * it.hCm;
          } else {
            sizeGroups.set(gKey, {
              itemIds: [it.id],
              demand: dem,
              areaPerSet: it.wCm * it.hCm,
            });
          }
        }
        const groups = Array.from(sizeGroups.values());
        const minTotalSets = groups.length;
        const maxTotalSets = groups.reduce((s, g) => s + g.demand, 0);
        const avgSetArea =
          groups.reduce((s, g) => s + g.areaPerSet, 0) / Math.max(1, groups.length);
        const estSets = Math.max(
          minTotalSets,
          Math.min(
            maxTotalSets,
            Math.round((printableW * targetMidCm * 0.9) / Math.max(1, avgSetArea)),
          ),
        );

        const buildProportionalMap = (totalSets: number) => {
          const qByGroup = groups.map(() => 1);
          let rem = Math.max(0, totalSets - groups.length);
          while (rem > 0) {
            let bestIdx = -1;
            let bestScore = -1;
            for (let i = 0; i < groups.length; i++) {
              if (qByGroup[i] >= groups[i].demand) continue;
              const score = groups[i].demand / qByGroup[i];
              if (score > bestScore) {
                bestScore = score;
                bestIdx = i;
              }
            }
            if (bestIdx < 0) break;
            qByGroup[bestIdx] += 1;
            rem -= 1;
          }
          const m = new Map<string, number>();
          let sReq = 1;
          for (let i = 0; i < groups.length; i++) {
            const q = qByGroup[i];
            sReq = Math.max(sReq, Math.ceil(groups[i].demand / q));
            for (const id of groups[i].itemIds) m.set(id, q);
          }
          return { map: m, s: sReq };
        };

        const scaledTried = new Set<number>();
        let bestScaledInRange: { map: Map<string, number>; s: number; len: number } | null = null;
        let bestScaledUnder: { map: Map<string, number>; s: number; len: number } | null = null;
        let bestScaledAny: { map: Map<string, number>; s: number; len: number } | null = null;

        let curSets = estSets;
        for (let step = 0; step < 5; step++) {
          const clampedSets = Math.max(minTotalSets, Math.min(maxTotalSets, curSets));
          if (scaledTried.has(clampedSets)) break;
          scaledTried.add(clampedSets);

          const cand = buildProportionalMap(clampedSets);
          const trialItems = items.map((it) => ({ ...it, qty: cand.map.get(it.id) ?? 1 }));
          const r = await packWithSparrow(trialItems, {
            ...packConfig,
            allowRotation: true,
            timeLimitSec: 5,
          });
          if (r.unplaced.length === 0 && r.totalLengthCm > 0) {
            const rec = { map: cand.map, s: cand.s, len: r.totalLengthCm };
            if (!bestScaledAny || rec.len < bestScaledAny.len) bestScaledAny = rec;
            if (rec.len >= minLengthCm && rec.len <= maxLengthCm) {
              bestScaledInRange = rec;
              break;
            }
            if (rec.len <= maxLengthCm) {
              if (!bestScaledUnder || rec.len > bestScaledUnder.len) {
                bestScaledUnder = rec;
              }
              if (clampedSets >= maxTotalSets) break;
              curSets = clampedSets + 1;
            } else {
              if (clampedSets <= minTotalSets) break;
              curSets = Math.max(
                minTotalSets,
                Math.min(
                  clampedSets - 1,
                  Math.floor((maxLengthCm / rec.len) * clampedSets),
                ),
              );
            }
          } else {
            if (clampedSets <= minTotalSets) break;
            curSets = clampedSets - 1;
          }
        }

        const picked = bestScaledInRange ?? bestScaledUnder ?? bestScaledAny;
        if (picked) {
          chosenMap = picked.map;
          stacks = picked.s;
        }
      }
    }

    const finalItems = items.map((it) => ({
      ...it,
      qty: chosenMap.get(it.id) ?? 1,
    }));
    const finalOut = await packWithSparrow(finalItems, {
      ...packConfig,
      allowRotation: true,
      timeLimitSec: 12,
    });

    const totalArtworkArea = finalOut.layout.placedItems.reduce(
      (s, p) => s + (p.origWCm ?? p.wCm) * (p.origHCm ?? p.hCm),
      0,
    );
    const filmArea = packConfig.rollWidthCm * finalOut.totalLengthCm;
    const efficiencyPercent =
      filmArea > 0
        ? Number(Math.min(100, (totalArtworkArea / filmArea) * 100).toFixed(1))
        : 0;

    const colorInfo = computeColorBreakdown(
      items,
      chosenMap,
      permintaanList,
      false,
    );
    const finalStacks = colorInfo ? colorInfo.totalStacksAllColors : stacks;
    const totalKainMeter = Number(
      ((finalOut.totalLengthCm * finalStacks) / 100).toFixed(2),
    );
    const prod = computeAccurateProduction(items, chosenMap, finalStacks, false);
    const finalHasil = colorInfo ? colorInfo.totalProducedPcs : prod.hasilSet;
    const finalCadangan = colorInfo ? colorInfo.totalExtraPcs : prod.cadanganSet;
    const finalBatchDetail = colorInfo
      ? `${finalOut.totalItemsPlaced} bagian (${colorInfo.colorSummaryLine}) · Total ${finalHasil} pcs (+${finalCadangan} cadangan)`
      : prod.batchDetail;

    const kodeByWarna = new Map<string, string>();
    for (const p of permintaanList) {
      const w = (p.warna || "").trim().toUpperCase();
      if (w && p.kodeProduk && !kodeByWarna.has(w)) {
        kodeByWarna.set(w, p.kodeProduk.trim().toUpperCase());
      }
    }
    const lenLabel = finalOut.totalLengthCm.toFixed(1);
    const finishSpreadingSteps = colorInfo
      ? colorInfo.totalGelaranByColor.map((g, idx) => {
          const kp = kodeByWarna.get(g.warna);
          const lbl = kp ? `${kp} (${g.warna})` : g.warna;
          return `${idx + 1}. [${lbl} ke-${g.kainKe}] Gelar ${g.jumlahGelaran} glr × ${lenLabel} cm (0.0–${lenLabel} cm · Full)`;
        })
      : [
          `1. Gelar ${finalStacks} glr × ${lenLabel} cm (0.0–${lenLabel} cm · Full)`,
        ];

    return {
      ...finalOut,
      computeTimeMs: Math.round(performance.now() - started),
      ...(colorInfo
        ? {
            totalGelaranByColor: colorInfo.totalGelaranByColor,
            stokTambahan: colorInfo.stokTambahan,
            targetStok: colorInfo.targetStok,
          }
        : {}),
      spreadingStepsUtama: finishSpreadingSteps,
      spreadingStepsPelengkap: [],
      layout: {
        ...finalOut.layout,
        isTurbular: false,
        efficiencyPercent,
        totalGelaran: finalStacks,
        totalLapis: finalStacks,
        totalKainMeter,
        hasilSet: finalHasil,
        cadanganSet: finalCadangan,
        targetSummary,
        batchDetail: finalBatchDetail,
        spreadingSteps: finishSpreadingSteps,
        ...(colorInfo
          ? { totalGelaranPerWarna: colorInfo.totalGelaranByColor }
          : {}),
      },
    };
  }

  // =========================================================================
  // 2) KAIN TUBULAR (Sarung 2 lapis, Tegak 0°/180°, Auto Belah Tepi, Gelar Bertingkat / Stepped Zones)
  // Memakai engine planSteppedZonesTubular yang PERSIS SAMA dengan .print!
  // Tumpukan Seragam dimatikan untuk isTurbular: true sesuai keputusan produk.
  // =========================================================================
  const designItems: DesignItem[] = [];
  const itemById = new Map<string, PackItem>();
  const allLookupItemsById = new Map<string, DesignItem>();
  const foldPairs = new Map<string, FoldPair>();

  // Deteksi apakah job mencampur >= 2 pola berbeda (mis. POLA-KAOS + POLA-LONGSLEEVE).
  // Jika hanya 1 pola, patternKey dibiarkan kosong agar perilaku 100% identik seperti sebelumnya.
  const distinctPatterns = new Set(
    items.map((it) => (it.kodePola || it.idDesignPola || "").trim().toUpperCase()).filter(Boolean),
  );
  const isMultiPattern = distinctPatterns.size >= 2;
  const getItemPatternKey = (it: { kodePola?: string; idDesignPola?: string }) =>
    isMultiPattern
      ? (it.kodePola || it.idDesignPola || "").trim().toUpperCase() || undefined
      : undefined;

  for (const it of items) {
    itemById.set(it.id, it);
    const d = toPseudoDesignItem(it, getItemPatternKey(it));
    designItems.push(d);
    allLookupItemsById.set(d.id, d);
    if (it.wCm >= Math.max(14, printableW * 0.14)) {
      const fp = buildNodeFoldPair(it, d);
      if (fp) {
        foldPairs.set(it.id, fp);
        allLookupItemsById.set(fp.leftHalf.id, fp.leftHalf);
        allLookupItemsById.set(fp.rightHalf.id, fp.rightHalf);
      }
    }
  }

  const gsConfig: GangSheetConfig = {
    rollPreset: "custom",
    rollWidthCm: packConfig.rollWidthCm,
    maxSheetLengthCm: 0,
    sideMarginCm: packConfig.sideMarginCm,
    topBottomMarginCm: packConfig.topBottomMarginCm,
    gapCm: packConfig.gapCm,
    packingMode: "ultra",
    allowRotation: true,
    sparrowRotationMode: "upright",
    showCutMarks: false,
    mirrorExport: false,
    pricePerMeter: 0,
    clientName: "",
    clientWhatsapp: "",
  };

  // Susun colorDemands dari permintaanList (menggabungkan baris kodeProduk + warna [+ patternKey] yang sama)
  const colorDemandMap = new Map<string, ColorDemandRow>();
  for (const p of permintaanList) {
    const rawKode = (p.kodeProduk || "").trim().toUpperCase();
    const rawWarna = (p.warna || "").trim().toUpperCase();
    if (!rawWarna && !rawKode) continue;
    const pk = getItemPatternKey(p);
    const key = pk ? `${rawKode}|${rawWarna}|${pk}` : `${rawKode}|${rawWarna}`;
    const existing = colorDemandMap.get(key) ?? {
      id: `clr_${key}`,
      kodeProduk: rawKode,
      warna: rawWarna,
      ...(pk ? { patternKey: pk } : {}),
      qtyBySize: {},
    };
    const sz = p.ukuran.trim().toUpperCase();
    existing.qtyBySize[sz] = (existing.qtyBySize[sz] ?? 0) + Math.max(0, p.jumlah);
    colorDemandMap.set(key, existing);
  }
  const colorDemands = Array.from(colorDemandMap.values());

  const { plan: steppedPlan } = await planSteppedZonesTubular(
    designItems,
    foldPairs,
    allLookupItemsById,
    gsConfig,
    {
      minLengthCm,
      maxLengthCm,
      allowSplit2: true,
      tubularMode: true,
      ...(colorDemands.length > 0 ? { colorDemands } : {}),
    },
  );

  const primaryBatch = steppedPlan.batches[0];
  if (!primaryBatch) {
    throw new Error("Gagal menyusun layout Gelar Bertingkat untuk kain Tubular.");
  }

  const placedItems: SavedLayoutItem[] = primaryBatch.result.placedItems.map((p) => {
    let sourceId = p.itemId;
    let clipHalf: "left" | "right" | undefined;
    if (sourceId.endsWith("__L")) {
      sourceId = sourceId.slice(0, -3);
      clipHalf = "left";
    } else if (sourceId.endsWith("__R")) {
      sourceId = sourceId.slice(0, -3);
      clipHalf = "right";
    }
    const src = itemById.get(sourceId);
    return {
      fileName: src?.fileName ?? p.fileName,
      ...(src?.idDesignPola ? { idDesignPola: src.idDesignPola } : {}),
      ...(src?.partId !== undefined ? { partId: src.partId } : {}),
      ...(src?.partLabel ? { partLabel: src.partLabel } : {}),
      ...(src?.removeSubStaticId !== undefined
        ? { removeSubStaticId: src.removeSubStaticId }
        : {}),
      sheetIndex: 0,
      xCm: p.xCm,
      yCm: p.yCm,
      wCm: p.wCm,
      hCm: p.hCm,
      rotated: Boolean(p.rotated),
      rotationDeg: p.rotationDeg ?? 0,
      ...(clipHalf ? { clipHalf } : {}),
    };
  });

  // Bangun Kanvas Pelengkap Sisa (terpisah dari Kanvas Utama) jika ada sisa bagian lepas
  const complement = buildComplementCanvas(
    primaryBatch,
    designItems,
    foldPairs,
    allLookupItemsById,
    gsConfig,
    {
      tubularMode: true,
      allowSplit2: true,
      ...(colorDemands.length > 0 ? { colorDemands } : {}),
    },
  );

  // Kumpulkan gelaran mentah Utama & Pelengkap serta semua ekstra pcs utuh per (warna, kodeProduk/pola, ukuran)
  const hasColor = permintaanList.some((p) => p.warna.length > 0);
  const rawGelaranUtama: Array<{ warna: string; jumlahGelaran: number }> = [];
  const extraBuckets = new Map<string, ExtraBucket>();
  const metaByColor = new Map<
    string,
    { kodeProduk: string; kategoriSlug: string }
  >();
  const metaByColorAndKode = new Map<
    string,
    { kodeProduk: string; kategoriSlug: string }
  >();
  const metaByColorAndPk = new Map<
    string,
    { kodeProduk: string; kategoriSlug: string }
  >();
  const groupInfoMap = new Map<
    string,
    { ukuran: string; patternKey: string }
  >();
  for (const p of permintaanList) {
    const w = p.warna.trim().toUpperCase();
    const sz = p.ukuran.trim().toUpperCase();
    const kp = (p.kodeProduk || "").trim().toUpperCase();
    const pk = getItemPatternKey(p) ?? "";
    if (w && !metaByColor.has(w)) {
      metaByColor.set(w, {
        kodeProduk: p.kodeProduk,
        kategoriSlug: p.kategoriSlug,
      });
    }
    if (w && kp && !metaByColorAndKode.has(`${w}|${kp}`)) {
      metaByColorAndKode.set(`${w}|${kp}`, {
        kodeProduk: p.kodeProduk,
        kategoriSlug: p.kategoriSlug,
      });
    }
    if (w && pk && !metaByColorAndPk.has(`${w}|${pk}`)) {
      metaByColorAndPk.set(`${w}|${pk}`, {
        kodeProduk: p.kodeProduk,
        kategoriSlug: p.kategoriSlug,
      });
    }
    if (pk) {
      groupInfoMap.set(`${pk} ${sz}`, { ukuran: sz, patternKey: pk });
    }
    if (!groupInfoMap.has(sz)) {
      groupInfoMap.set(sz, { ukuran: sz, patternKey: "" });
    }
  }

  if (hasColor && primaryBatch.productionReport?.byColor) {
    const gelaranByWarna = new Map<string, number>();
    for (const c of primaryBatch.productionReport.byColor) {
      const { kodeProduk: labelKode, warna: plainWarna } = parseColorLabel(
        c.warna,
      );
      gelaranByWarna.set(
        plainWarna,
        (gelaranByWarna.get(plainWarna) ?? 0) + c.totalGelaran,
      );

      for (const cp of c.cadanganPcsDetail) {
        const mCad = cp.match(/^(.+?)\s*:\s*\+(\d+)/i);
        if (!mCad) continue;
        const grp = mCad[1].trim().toUpperCase();
        const jml = Number(mCad[2]) || 0;
        if (jml <= 0) continue;
        const gInfo = groupInfoMap.get(grp) ?? { ukuran: grp, patternKey: "" };
        const meta =
          (labelKode
            ? metaByColorAndKode.get(`${plainWarna}|${labelKode}`)
            : undefined) ??
          (gInfo.patternKey
            ? metaByColorAndPk.get(`${plainWarna}|${gInfo.patternKey}`)
            : undefined) ??
          metaByColor.get(plainWarna);
        addExtraBucket(extraBuckets, {
          warna: plainWarna,
          ukuran: gInfo.ukuran,
          kodeProduk: labelKode || (meta?.kodeProduk ?? "").trim().toUpperCase(),
          kategoriSlug: meta?.kategoriSlug ?? "",
          patternKey: gInfo.patternKey,
          qty: jml,
        });
      }
    }
    for (const [warna, jumlahGelaran] of gelaranByWarna.entries()) {
      rawGelaranUtama.push({ warna, jumlahGelaran });
    }
  }

  const rawGelaranPelengkap: Array<{ warna: string; jumlahGelaran: number }> =
    complement?.totalGelaranPelengkapByColor ?? [];

  if (hasColor && complement && complement.addedWholePcsByColor.length > 0) {
    for (const added of complement.addedWholePcsByColor) {
      if (added.pcs <= 0) continue;
      const { kodeProduk: labelKode, warna: plainWarna } = parseColorLabel(
        added.warna,
      );
      const grpUpper = added.groupLabel.trim().toUpperCase();
      const gInfo = groupInfoMap.get(grpUpper) ?? {
        ukuran: grpUpper,
        patternKey: "",
      };
      const meta =
        (labelKode
          ? metaByColorAndKode.get(`${plainWarna}|${labelKode}`)
          : undefined) ??
        (gInfo.patternKey
          ? metaByColorAndPk.get(`${plainWarna}|${gInfo.patternKey}`)
          : undefined) ??
        metaByColor.get(plainWarna);
      addExtraBucket(extraBuckets, {
        warna: plainWarna,
        ukuran: gInfo.ukuran,
        kodeProduk: labelKode || (meta?.kodeProduk ?? "").trim().toUpperCase(),
        kategoriSlug: meta?.kategoriSlug ?? "",
        patternKey: gInfo.patternKey,
        qty: added.pcs,
      });
    }
  }

  const rollSplit = buildRollSplitPayload({
    permintaanList,
    extraBuckets,
    rawGelaranUtama,
    rawGelaranPelengkap,
    rawStepsUtama: primaryBatch.spreadingSteps ?? [],
    rawStepsPelengkap: complement?.batch.spreadingSteps ?? [],
    metaByColor,
  });

  let layoutPelengkap: SavedLayout | null = null;
  let totalLengthPelengkapCm = 0;

  if (complement) {
    const compBatch = complement.batch;
    const compPlacedItems: SavedLayoutItem[] = compBatch.result.placedItems.map(
      (p) => {
        let sourceId = p.itemId;
        let clipHalf: "left" | "right" | undefined;
        if (sourceId.endsWith("__L")) {
          sourceId = sourceId.slice(0, -3);
          clipHalf = "left";
        } else if (sourceId.endsWith("__R")) {
          sourceId = sourceId.slice(0, -3);
          clipHalf = "right";
        }
        const src = itemById.get(sourceId);
        return {
          fileName: src?.fileName ?? p.fileName,
          ...(src?.idDesignPola ? { idDesignPola: src.idDesignPola } : {}),
          ...(src?.partId !== undefined ? { partId: src.partId } : {}),
          ...(src?.partLabel ? { partLabel: src.partLabel } : {}),
          ...(src?.removeSubStaticId !== undefined
            ? { removeSubStaticId: src.removeSubStaticId }
            : {}),
          sheetIndex: 0,
          xCm: p.xCm,
          yCm: p.yCm,
          wCm: p.wCm,
          hCm: p.hCm,
          rotated: Boolean(p.rotated),
          rotationDeg: p.rotationDeg ?? 0,
          ...(clipHalf ? { clipHalf } : {}),
        };
      },
    );

    totalLengthPelengkapCm = compBatch.result.totalLengthCm;
    const compTotalKainMeter = Number(
      (compBatch.totalFabricCm / 100).toFixed(2),
    );
    layoutPelengkap = {
      design: [],
      rollWidthCm: packConfig.rollWidthCm,
      sideMarginCm: packConfig.sideMarginCm,
      topBottomMarginCm: packConfig.topBottomMarginCm,
      gapCm: packConfig.gapCm,
      allowRotation: false,
      totalLengthCm: compBatch.result.totalLengthCm,
      totalItemsPlaced: compPlacedItems.length,
      placedItems: compPlacedItems,
      isTurbular: true,
      efficiencyPercent: compBatch.result.efficiencyPercent,
      totalGelaran: compBatch.stacks,
      totalLapis: compBatch.fabricLayers ?? compBatch.stacks * 2,
      totalKainMeter: compTotalKainMeter,
      hasilSet: compBatch.setsPerLayer,
      cadanganSet: compBatch.productionReport?.sisaBagian ?? 0,
      targetSummary: `Pelengkap Sisa (+${compBatch.setsPerLayer} pcs utuh)`,
      batchDetail: compBatch.summaryText,
      ...(rollSplit.totalGelaranPelengkap.length > 0
        ? { totalGelaranPerWarna: rollSplit.totalGelaranPelengkap }
        : {}),
      ...(compBatch.zones ? { zones: compBatch.zones } : {}),
      ...(rollSplit.spreadingStepsPelengkap.length > 0
        ? { spreadingSteps: rollSplit.spreadingStepsPelengkap }
        : {}),
      ...(compBatch.productionReport
        ? { productionReport: compBatch.productionReport }
        : {}),
    };
  }

  const finalStacks = steppedPlan.totalStacks;
  const fabricLayers = steppedPlan.totalFabricLayers ?? finalStacks * 2;
  const totalKainMeter = Number((steppedPlan.totalFabricCm / 100).toFixed(2));
  const prodRep = primaryBatch.productionReport;
  const finalHasil = prodRep?.pcsJadi ?? primaryBatch.setsPerLayer;
  const finalCadangan = prodRep?.sisaBagian ?? 0;

  return {
    totalLengthCm: primaryBatch.result.totalLengthCm,
    totalLengthMeter: primaryBatch.result.totalLengthMeter,
    totalItemsPlaced: placedItems.length,
    unplaced: [],
    computeTimeMs: Math.round(performance.now() - started),
    totalGelaranByColor: rollSplit.totalGelaranUtama,
    totalGelaranPelengkapByColor: rollSplit.totalGelaranPelengkap,
    targetStok: rollSplit.targetStok,
    stokTambahan: rollSplit.stokTambahan,
    spreadingStepsUtama: rollSplit.spreadingStepsUtama,
    spreadingStepsPelengkap: rollSplit.spreadingStepsPelengkap,
    totalLengthPelengkapCm,
    layoutPelengkap,
    ...(primaryBatch.efficiencySuggestion
      ? { efficiencySuggestion: primaryBatch.efficiencySuggestion }
      : {}),
    layout: {
      design: [],
      rollWidthCm: packConfig.rollWidthCm,
      sideMarginCm: packConfig.sideMarginCm,
      topBottomMarginCm: packConfig.topBottomMarginCm,
      gapCm: packConfig.gapCm,
      allowRotation: false,
      totalLengthCm: primaryBatch.result.totalLengthCm,
      totalItemsPlaced: placedItems.length,
      placedItems,
      isTurbular: true,
      efficiencyPercent: primaryBatch.result.efficiencyPercent,
      totalGelaran: finalStacks,
      totalLapis: fabricLayers,
      totalKainMeter,
      hasilSet: finalHasil,
      cadanganSet: finalCadangan,
      targetSummary: steppedPlan.baseSummaryText,
      batchDetail: primaryBatch.summaryText,
      ...(rollSplit.totalGelaranUtama.length > 0
        ? { totalGelaranPerWarna: rollSplit.totalGelaranUtama }
        : {}),
      ...(primaryBatch.zones ? { zones: primaryBatch.zones } : {}),
      ...(rollSplit.spreadingStepsUtama.length > 0
        ? { spreadingSteps: rollSplit.spreadingStepsUtama }
        : {}),
      ...(prodRep ? { productionReport: prodRep } : {}),
      ...(primaryBatch.efficiencySuggestion
        ? { efficiencySuggestion: primaryBatch.efficiencySuggestion }
        : {}),
    },
  };
}
