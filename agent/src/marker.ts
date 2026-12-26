import { type FoldPair, packTubularRowBlocks } from "../../src/lib/tubularRowPacker";
import type { AlphaMask, DesignItem, GangSheetConfig } from "../../src/types/gangsheet";
import { packWithSparrow } from "./sparrow";
import type { PackConfig, PackItem, PackOutcome, SavedLayoutItem } from "./types";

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

export interface AgentMarkerOptions {
  isTurbular: boolean;
  minLengthCm: number;
  maxLengthCm: number;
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
  const { isTurbular, minLengthCm, maxLengthCm } = options;
  const printableW = packConfig.rollWidthCm - 2 * packConfig.sideMarginCm;
  const targetMidCm = (minLengthCm + maxLengthCm) * 0.5;

  const patternDemandById = new Map<string, number>();
  for (const it of items) {
    const rawQty = Math.max(1, it.qty ?? 1);
    patternDemandById.set(
      it.id,
      isTurbular ? Math.max(1, Math.ceil(rawQty / 2)) : rawQty,
    );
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

  // Ringkasan target order per ukuran (mis. "M: 10 · XL: 15 · L: 20 (300 bagian)")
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

    let chosenK = 1;
    if (inRange.length > 0) {
      inRange.sort((a, b) => {
        const extraA = Math.ceil(activeGcd / a[0]) * a[0] - activeGcd;
        const extraB = Math.ceil(activeGcd / b[0]) * b[0] - activeGcd;
        return extraA - extraB || b[0] - a[0];
      });
      chosenK = inRange[0][0];
    } else {
      const underMax = valid.filter(([, r]) => r.totalLengthCm <= maxLengthCm);
      if (underMax.length > 0) {
        underMax.sort((a, b) => b[1].totalLengthCm - a[1].totalLengthCm);
        chosenK = underMax[0][0];
      } else if (valid.length > 0) {
        valid.sort((a, b) => a[1].totalLengthCm - b[1].totalLengthCm);
        chosenK = valid[0][0];
      }
    }

    const finalMap = makeKMap(chosenK);
    const finalItems = items.map((it) => ({
      ...it,
      qty: finalMap.get(it.id) ?? 1,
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

    const stacks = Math.max(1, Math.ceil(activeGcd / chosenK));
    const producedSets = stacks * chosenK;
    const extraSets = Math.max(0, producedSets - activeGcd);
    const totalKainMeter = Number(
      ((finalOut.totalLengthCm * stacks) / 100).toFixed(2),
    );
    const totalOnTable = finalOut.totalItemsPlaced;
    const extraNote =
      extraSets > 0
        ? ` · Total ${producedSets} set (+${extraSets} cadangan)`
        : " · 0 lebih (pas)";
    const batchDetail = `${totalOnTable} bagian${extraNote}`;

    return {
      ...finalOut,
      computeTimeMs: Math.round(performance.now() - started),
      layout: {
        ...finalOut.layout,
        isTurbular: false,
        efficiencyPercent,
        totalGelaran: stacks,
        totalLapis: stacks,
        totalKainMeter,
        hasilSet: producedSets,
        cadanganSet: extraSets,
        targetSummary,
        batchDetail,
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

  let chosenK = 1;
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
    chosenK = inRange[0][0];
  } else {
    const underMax = valid.filter(
      ([, p]) => p.result.totalLengthCm <= maxLengthCm,
    );
    if (underMax.length > 0) {
      underMax.sort((a, b) => b[1].result.totalLengthCm - a[1].result.totalLengthCm);
      chosenK = underMax[0][0];
    } else if (valid.length > 0) {
      valid.sort((a, b) => a[1].result.totalLengthCm - b[1].result.totalLengthCm);
      chosenK = valid[0][0];
    }
  }

  const bestPack =
    probeCache.get(chosenK) ??
    packTubularRowBlocks(designItems, makeKMap(chosenK), foldPairs, gsConfig, true);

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

  const stacks = Math.max(1, Math.ceil(activeGcd / chosenK));
  const fabricLayers = stacks * 2;
  const producedSets = stacks * chosenK * 2;
  const targetSets = activeGcd * 2;
  const extraSets = Math.max(0, producedSets - targetSets);
  const totalKainMeter = Number(
    ((bestPack.result.totalLengthCm * stacks) / 100).toFixed(2),
  );
  const kMap = makeKMap(chosenK);
  let totalPatternsOnTable = 0;
  for (const q of kMap.values()) totalPatternsOnTable += q;
  const extraNote =
    extraSets > 0
      ? ` · Total ${producedSets} set (+${extraSets} cadangan)`
      : " · 0 lebih (pas)";
  const batchDetail = `${totalPatternsOnTable} pola di meja → jadi ${totalPatternsOnTable * 2} bagian${extraNote}`;

  return {
    totalLengthCm: bestPack.result.totalLengthCm,
    totalLengthMeter: bestPack.result.totalLengthMeter,
    totalItemsPlaced: placedItems.length,
    unplaced: [],
    computeTimeMs: Math.round(performance.now() - started),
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
      totalGelaran: stacks,
      totalLapis: fabricLayers,
      totalKainMeter,
      hasilSet: producedSets,
      cadanganSet: extraSets,
      targetSummary,
      batchDetail,
    },
  };
}
