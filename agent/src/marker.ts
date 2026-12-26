import { type FoldPair, packTubularRowBlocks } from "../../src/lib/tubularRowPacker";
import type { AlphaMask, DesignItem, GangSheetConfig } from "../../src/types/gangsheet";
import { packWithSparrow } from "./sparrow";
import type {
  CadanganStokEntry,
  NormalizedPermintaanItem,
  PackConfig,
  PackItem,
  PackOutcome,
  SavedLayoutItem,
  TargetStokEntry,
  TotalGelaranByColor,
} from "./types";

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

function toPseudoDesignItem(item: PackItem): DesignItem {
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
  cadanganStok: CadanganStokEntry[];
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
  for (const p of permintaanList) {
    const w = p.warna || "DEFAULT";
    if (!colors.includes(w)) colors.push(w);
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

  // Gabungkan permintaan dengan (warna, idDesignPola, ukuran) yang sama (mis. LSP PUTIH XL 5 + 6 = 11)
  const demandByColorSlot = new Map<string, number>();
  for (const p of permintaanList) {
    const w = p.warna || "DEFAULT";
    const key = `${w}|${p.idDesignPola}|${p.ukuran}`;
    demandByColorSlot.set(key, (demandByColorSlot.get(key) ?? 0) + p.jumlah);
  }

  const totalGelaranByColor: TotalGelaranByColor[] = [];
  const cadanganAgg = new Map<string, CadanganStokEntry>();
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

    totalGelaranByColor.push({ warna, jumlahGelaran: gelaranForColor });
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
        const cKey = `${slot.kodePola}|${slot.kategoriSlug}|${slot.ukuran}|${warna}`;
        const prev = cadanganAgg.get(cKey);
        if (prev) {
          prev.jumlah += extra;
        } else {
          cadanganAgg.set(cKey, {
            kodePola: slot.kodePola,
            kategoriSlug: slot.kategoriSlug,
            ukuran: slot.ukuran,
            jumlah: extra,
            warna,
          });
        }
      }
    }
  }

  const targetStok: TargetStokEntry[] = permintaanList.map((p) => ({
    ...(p.idPermintaan ? { idPermintaan: p.idPermintaan } : {}),
    kodeProduk: p.kodeProduk,
    kategoriSlug: p.kategoriSlug,
    warna: p.warna,
    ukuran: p.ukuran,
    jumlah: p.jumlah,
  }));

  const colorSummaryLine = totalGelaranByColor
    .map((g) => `${g.warna}: ${g.jumlahGelaran} glr`)
    .join(" · ");

  return {
    totalGelaranByColor,
    cadanganStok: Array.from(cadanganAgg.values()),
    targetStok,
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
        // 1 unit rasio FPB > maxLengthCm: skalakan proporsional ke S gelaran agar <= maxLengthCm!
        const estS = Math.max(
          2,
          Math.ceil((unitArea * activeGcd) / Math.max(1, printableW * targetMidCm * 0.84)),
        );
        let bestScaled: { map: Map<string, number>; s: number; len: number } | null = null;
        for (const sTry of [estS, estS + 1, Math.max(2, estS - 1)]) {
          if (sTry > maxPatternDemand) continue;
          const sMap = buildScaledMapForStacks(items, patternDemandById, sTry);
          const trialItems = items.map((it) => ({ ...it, qty: sMap.get(it.id) ?? 1 }));
          const r = await packWithSparrow(trialItems, {
            ...packConfig,
            allowRotation: true,
            timeLimitSec: 5,
          });
          if (r.unplaced.length === 0 && r.totalLengthCm <= maxLengthCm) {
            if (!bestScaled || r.totalLengthCm > bestScaled.len) {
              bestScaled = { map: sMap, s: sTry, len: r.totalLengthCm };
            }
          }
        }
        if (bestScaled) {
          chosenMap = bestScaled.map;
          stacks = bestScaled.s;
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

    return {
      ...finalOut,
      computeTimeMs: Math.round(performance.now() - started),
      ...(colorInfo
        ? {
            totalGelaranByColor: colorInfo.totalGelaranByColor,
            cadanganStok: colorInfo.cadanganStok,
            targetStok: colorInfo.targetStok,
          }
        : {}),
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
        ...(colorInfo
          ? { totalGelaranPerWarna: colorInfo.totalGelaranByColor }
          : {}),
      },
    };
  }

  // =========================================================================
  // 2) KAIN TUBULAR (Sarung 2 lapis, Tegak 0°/180°, Auto Belah Tepi, Wajib 1 Batch)
  // Memakai engine packTubularRowBlocks yang PERSIS SAMA dengan .print!
  // =========================================================================
  const designItems: DesignItem[] = [];
  const itemById = new Map<string, PackItem>();
  const foldPairs = new Map<string, FoldPair>();

  for (const it of items) {
    itemById.set(it.id, it);
    const d = toPseudoDesignItem(it);
    designItems.push(d);
    if (it.wCm >= Math.max(14, printableW * 0.14)) {
      const fp = buildNodeFoldPair(it, d);
      if (fp) foldPairs.set(it.id, fp);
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

  const estK = Math.max(
    1,
    Math.min(
      activeGcd,
      Math.round((printableW * targetMidCm * 0.92) / Math.max(1, unitArea)),
    ),
  );
  const maxReasonableK = Math.max(
    1,
    Math.min(
      activeGcd,
      Math.ceil((printableW * maxLengthCm * 1.25) / Math.max(1, unitArea)),
    ),
  );

  const kCandidates = new Set<number>();
  for (let d = 1; d <= maxReasonableK; d++) {
    if (activeGcd % d === 0) kCandidates.add(d);
  }
  for (let delta = -2; delta <= 2; delta++) {
    const k = estK + delta;
    if (k >= 1 && k <= maxReasonableK) kCandidates.add(k);
  }
  kCandidates.add(1);

  const sortedKs = Array.from(kCandidates)
    .sort((a, b) => Math.abs(a - estK) - Math.abs(b - estK))
    .slice(0, 6);

  const probeCache = new Map<number, ReturnType<typeof packTubularRowBlocks>>();
  for (const k of sortedKs) {
    probeCache.set(
      k,
      packTubularRowBlocks(designItems, makeKMap(k), foldPairs, gsConfig, true),
    );
  }

  const valid = Array.from(probeCache.entries()).filter(
    ([, p]) => p.result.unplacedItemIds.length === 0,
  );
  const inRange = valid.filter(
    ([, p]) =>
      p.result.totalLengthCm >= minLengthCm &&
      p.result.totalLengthCm <= maxLengthCm,
  );

  let chosenMap = makeKMap(1);
  let stacks = Math.max(1, activeGcd);
  let bestPack =
    probeCache.get(1) ??
    packTubularRowBlocks(designItems, makeKMap(1), foldPairs, gsConfig, true);

  if (inRange.length > 0) {
    inRange.sort((a, b) => {
      const effDiff = b[1].result.efficiencyPercent - a[1].result.efficiencyPercent;
      if (Math.abs(effDiff) >= 1.5) return effDiff;
      const extraA = Math.ceil(activeGcd / a[0]) * a[0] - activeGcd;
      const extraB = Math.ceil(activeGcd / b[0]) * b[0] - activeGcd;
      return (
        extraA - extraB ||
        b[1].result.efficiencyPercent - a[1].result.efficiencyPercent
      );
    });
    const chosenK = inRange[0][0];
    chosenMap = makeKMap(chosenK);
    stacks = Math.max(1, Math.ceil(activeGcd / chosenK));
    bestPack = inRange[0][1];
  } else {
    const underMax = valid.filter(
      ([, p]) => p.result.totalLengthCm <= maxLengthCm,
    );
    if (underMax.length > 0) {
      underMax.sort((a, b) => b[1].result.totalLengthCm - a[1].result.totalLengthCm);
      const chosenK = underMax[0][0];
      chosenMap = makeKMap(chosenK);
      stacks = Math.max(1, Math.ceil(activeGcd / chosenK));
      bestPack = underMax[0][1];
    } else if (bestPack.result.totalLengthCm > maxLengthCm && maxPatternDemand >= 2) {
      // 1 unit rasio FPB > maxLengthCm (mis. XL: 5, L: 8 -> 677 cm): skalakan proporsional ke S gelaran agar <= maxLengthCm!
      const totalAllArea = items.reduce(
        (s, it) => s + (patternDemandById.get(it.id) ?? 1) * it.wCm * it.hCm,
        0,
      );
      const estS = Math.max(
        2,
        Math.ceil(totalAllArea / Math.max(1, printableW * targetMidCm * 0.92)),
      );
      const sCandidates = new Set<number>();
      for (let d = -1; d <= 3; d++) {
        const s = estS + d;
        if (s >= 2 && s <= maxPatternDemand) sCandidates.add(s);
      }
      sCandidates.add(2);

      let bestScaled: {
        map: Map<string, number>;
        s: number;
        pack: ReturnType<typeof packTubularRowBlocks>;
      } | null = null;

      for (const sTry of Array.from(sCandidates).sort((a, b) => a - b)) {
        const sMap = buildScaledMapForStacks(items, patternDemandById, sTry);
        const packed = packTubularRowBlocks(designItems, sMap, foldPairs, gsConfig, true);
        if (packed.result.unplacedItemIds.length > 0) continue;
        if (packed.result.totalLengthCm <= maxLengthCm) {
          if (
            !bestScaled ||
            (packed.result.totalLengthCm >= minLengthCm &&
              bestScaled.pack.result.totalLengthCm < minLengthCm) ||
            (packed.result.totalLengthCm >= minLengthCm ===
              bestScaled.pack.result.totalLengthCm >= minLengthCm &&
              packed.result.efficiencyPercent > bestScaled.pack.result.efficiencyPercent)
          ) {
            bestScaled = { map: sMap, s: sTry, pack: packed };
          }
        }
      }

      if (bestScaled) {
        chosenMap = bestScaled.map;
        stacks = bestScaled.s;
        bestPack = bestScaled.pack;
      }
    }
  }

  const placedItems: SavedLayoutItem[] = bestPack.result.placedItems.map((p) => {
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

  const colorInfo = computeColorBreakdown(
    items,
    chosenMap,
    permintaanList,
    true,
  );
  const finalStacks = colorInfo ? colorInfo.totalStacksAllColors : stacks;
  const fabricLayers = finalStacks * 2;
  const totalKainMeter = Number(
    ((bestPack.result.totalLengthCm * finalStacks) / 100).toFixed(2),
  );
  const prod = computeAccurateProduction(items, chosenMap, finalStacks, true);
  const finalHasil = colorInfo ? colorInfo.totalProducedPcs : prod.hasilSet;
  const finalCadangan = colorInfo ? colorInfo.totalExtraPcs : prod.cadanganSet;
  let totalPatternsOnTable = 0;
  for (const q of chosenMap.values()) totalPatternsOnTable += q;
  const finalBatchDetail = colorInfo
    ? `${totalPatternsOnTable} pola di meja (${colorInfo.colorSummaryLine}) · Total ${finalHasil} pcs (+${finalCadangan} cadangan)`
    : prod.batchDetail;

  return {
    totalLengthCm: bestPack.result.totalLengthCm,
    totalLengthMeter: bestPack.result.totalLengthMeter,
    totalItemsPlaced: placedItems.length,
    unplaced: [],
    computeTimeMs: Math.round(performance.now() - started),
    ...(colorInfo
      ? {
          totalGelaranByColor: colorInfo.totalGelaranByColor,
          cadanganStok: colorInfo.cadanganStok,
          targetStok: colorInfo.targetStok,
        }
      : {}),
    layout: {
      design: [],
      rollWidthCm: packConfig.rollWidthCm,
      sideMarginCm: packConfig.sideMarginCm,
      topBottomMarginCm: packConfig.topBottomMarginCm,
      gapCm: packConfig.gapCm,
      allowRotation: false,
      totalLengthCm: bestPack.result.totalLengthCm,
      totalItemsPlaced: placedItems.length,
      placedItems,
      isTurbular: true,
      efficiencyPercent: bestPack.result.efficiencyPercent,
      totalGelaran: finalStacks,
      totalLapis: fabricLayers,
      totalKainMeter,
      hasilSet: finalHasil,
      cadanganSet: finalCadangan,
      targetSummary,
      batchDetail: finalBatchDetail,
      ...(colorInfo
        ? { totalGelaranPerWarna: colorInfo.totalGelaranByColor }
        : {}),
    },
  };
}
