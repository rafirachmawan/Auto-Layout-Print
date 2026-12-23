import { splitDesignItemInHalf } from "@/lib/markerSplit";
import { extractSimplePolygonCm } from "@/lib/polygonContour";
import type {
  DesignItem,
  GangSheetConfig,
  MarkerBatch,
  MarkerPlan,
  PackingResult,
  PlacedItem,
} from "@/types/gangsheet";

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

function summarizeLayerQty(
  allItems: DesignItem[],
  qtyById: Map<string, number>,
  tubularMode: boolean,
): string {
  let totalParts = 0;
  for (const q of qtyById.values()) totalParts += q;
  const minItemQty = Math.min(
    ...allItems.map((it) => qtyById.get(it.id) ?? 0).filter((q) => q > 0),
  );
  const mult = tubularMode ? 2 : 1;
  const setLabel =
    Number.isFinite(minItemQty) &&
    minItemQty > 0 &&
    allItems.every((it) => (qtyById.get(it.id) ?? 0) === minItemQty)
      ? `${minItemQty * mult} set (${totalParts * mult} bagian)`
      : `${totalParts * mult} bagian`;

  return tubularMode ? `${totalParts} pola di meja → jadi ${setLabel}` : setLabel;
}

async function packByItemQty(
  allItems: DesignItem[],
  qtyById: Map<string, number>,
  config: GangSheetConfig,
  timeLimitSec: number,
  overrideRollWidthCm?: number,
): Promise<PackingResult> {
  const packPayloadItems: Array<{
    id: string;
    fileName: string;
    wCm: number;
    hCm: number;
    qty: number;
    lockOrientation: boolean;
    manualRotationDeg: number;
    polygon: Array<[number, number]>;
  }> = [];

  for (const it of allItems) {
    const qty = qtyById.get(it.id) ?? 0;
    if (qty <= 0) continue;
    const polygon = it.alphaMask
      ? extractSimplePolygonCm(it.alphaMask, it.targetCm.w, it.targetCm.h)
      : ([
          [-it.targetCm.w / 2, -it.targetCm.h / 2],
          [it.targetCm.w / 2, -it.targetCm.h / 2],
          [it.targetCm.w / 2, it.targetCm.h / 2],
          [-it.targetCm.w / 2, it.targetCm.h / 2],
          [-it.targetCm.w / 2, -it.targetCm.h / 2],
        ] as Array<[number, number]>);

    packPayloadItems.push({
      id: it.id,
      fileName: it.fileName,
      wCm: it.targetCm.w,
      hCm: it.targetCm.h,
      qty,
      lockOrientation: it.lockOrientation,
      manualRotationDeg: it.manualRotationDeg ?? 0,
      polygon,
    });
  }

  if (packPayloadItems.length === 0) {
    return {
      placedItems: [],
      sheets: [],
      unplacedItemIds: [],
      totalItemsPlaced: 0,
      totalLengthCm: 0,
      totalLengthMeter: 0,
      efficiencyPercent: 0,
      estimatedPrice: 0,
      computeTimeMs: 0,
    };
  }

  const markerConfig: GangSheetConfig = {
    ...config,
    rollWidthCm: overrideRollWidthCm ?? config.rollWidthCm,
    sideMarginCm: overrideRollWidthCm !== undefined ? 0 : config.sideMarginCm,
    maxSheetLengthCm: 0,
    allowRotation: true,
    sparrowRotationMode: "upright",
  };

  const res = await fetch("/api/pack-sparrow", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: packPayloadItems,
      config: markerConfig,
      timeLimitSec,
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(
      errBody.error || `Gagal menghitung marker (HTTP ${res.status}).`,
    );
  }

  const data = (await res.json()) as { result?: PackingResult };
  if (!data.result) {
    throw new Error("Respons /api/pack-sparrow kosong.");
  }
  return data.result;
}

interface FoldSplitCandidate {
  sourceId: string;
  fileName: string;
  leftHalf: DesignItem;
  rightHalf: DesignItem;
}

/**
 * Menghitung jarak Y minimum bebas-tindih antara 2 potongan lipatan tepi yang ditumpuk
 * vertikal (0° atau 180°) berdasarkan profil piksel `alphaMask` sehingga lekukan bahu/leher
 * saling mengunci rapat tanpa bersinggungan.
 */
function computeVerticalInterlockStep(
  topItem: DesignItem,
  topRot: 0 | 180,
  botItem: DesignItem,
  botRot: 0 | 180,
  alignRight: boolean,
  gapCm: number,
): number {
  const fallback = topItem.targetCm.h + gapCm;
  const topMask = topItem.alphaMask;
  const botMask = botItem.alphaMask;
  if (!topMask || !botMask || topMask.width <= 0 || botMask.width <= 0) {
    return fallback;
  }

  const samples = 64;
  const maxW = Math.max(topItem.targetCm.w, botItem.targetCm.w);
  let maxRequiredStep = 0;

  for (let s = 0; s < samples; s++) {
    const xFromEdge = ((s + 0.5) / samples) * maxW;
    if (xFromEdge > topItem.targetCm.w || xFromEdge > botItem.targetCm.w) {
      continue;
    }

    const topNormX = alignRight
      ? 1 - xFromEdge / topItem.targetCm.w
      : xFromEdge / topItem.targetCm.w;
    const botNormX = alignRight
      ? 1 - xFromEdge / botItem.targetCm.w
      : xFromEdge / botItem.targetCm.w;

    const tx = Math.max(
      0,
      Math.min(
        topMask.width - 1,
        Math.floor((topRot === 180 ? 1 - topNormX : topNormX) * topMask.width),
      ),
    );
    const bx = Math.max(
      0,
      Math.min(
        botMask.width - 1,
        Math.floor((botRot === 180 ? 1 - botNormX : botNormX) * botMask.width),
      ),
    );

    let topBottomNorm = -1;
    if (topRot === 0) {
      for (let y = topMask.height - 1; y >= 0; y--) {
        if (topMask.data[y * topMask.width + tx] === 1) {
          topBottomNorm = (y + 1) / topMask.height;
          break;
        }
      }
    } else {
      for (let y = 0; y < topMask.height; y++) {
        if (topMask.data[y * topMask.width + tx] === 1) {
          topBottomNorm = (topMask.height - y) / topMask.height;
          break;
        }
      }
    }

    let botTopNorm = -1;
    if (botRot === 0) {
      for (let y = 0; y < botMask.height; y++) {
        if (botMask.data[y * botMask.width + bx] === 1) {
          botTopNorm = y / botMask.height;
          break;
        }
      }
    } else {
      for (let y = botMask.height - 1; y >= 0; y--) {
        if (botMask.data[y * botMask.width + bx] === 1) {
          botTopNorm = (botMask.height - 1 - y) / botMask.height;
          break;
        }
      }
    }

    if (topBottomNorm >= 0 && botTopNorm >= 0) {
      const step = topBottomNorm * topItem.targetCm.h - botTopNorm * botItem.targetCm.h;
      if (step > maxRequiredStep) maxRequiredStep = step;
    }
  }

  if (maxRequiredStep <= 0) return fallback;
  // Beri safety margin 0.25 cm agar visual & potong benar-benar bersih tanpa bersinggungan
  return Math.min(fallback, maxRequiredStep + gapCm + 0.25);
}

/**
 * Menyusun marker dengan strategi 2-zona yang bebas hilang bagian (0 unplaced):
 * - Zona 1 (Atas): `foldCopies` copy dari `foldCand` dibelah 2 menempel lipatan kiri & kanan,
 *   lalu koridor tengah diisi HANYA oleh bagian yang muat (`wCm <= corridorW`) yang lebarnya paling pas
 *   dengan `corridorW` (sehingga barisnya rapat seperti 27 + 54 + 27 = 108 cm).
 * - Zona 2 (Bawah): Semua sisa bagian (termasuk bagian yang lebih lebar dari `corridorW` dan sisa copy
 *   utuh dari `foldCand`) disusun memakai lebar penuh (`printableW`) lewat sparrow upright 0°/180°.
 */
async function packWithSelectiveFoldBand(
  allItems: DesignItem[],
  qtyById: Map<string, number>,
  foldCand: FoldSplitCandidate,
  foldCopies: number,
  config: GangSheetConfig,
  timeLimitSec: number,
): Promise<PackingResult | null> {
  const availFold = qtyById.get(foldCand.sourceId) ?? 0;
  const actualFold = Math.max(0, Math.min(availFold, foldCopies));
  if (actualFold <= 0) return null;

  const gap = Math.max(0, config.gapCm);
  const topY = config.topBottomMarginCm;
  const leftEdgeX = config.sideMarginCm;
  const rightEdgeX = config.rollWidthCm - config.sideMarginCm;

  const foldPlacements: PlacedItem[] = [];
  let leftY = topY;
  let rightY = topY;
  let prevLeftItem: DesignItem | null = null;
  let prevLeftRot: 0 | 180 = 0;
  let prevRightItem: DesignItem | null = null;
  let prevRightRot: 0 | 180 = 0;
  let leftBottom = topY;
  let rightBottom = topY;
  const halfLeftW = Math.max(foldCand.leftHalf.targetCm.w, foldCand.rightHalf.targetCm.w);
  const halfRightW = halfLeftW;

  for (let i = 0; i < actualFold; i++) {
    const alt = i % 2 === 1;
    const lItem = alt ? foldCand.leftHalf : foldCand.rightHalf;
    const lRot: 0 | 180 = alt ? 180 : 0;
    if (prevLeftItem) {
      leftY += computeVerticalInterlockStep(
        prevLeftItem,
        prevLeftRot,
        lItem,
        lRot,
        false,
        gap,
      );
    }
    foldPlacements.push({
      instanceId: `${lItem.id}_foldL_${i + 1}`,
      itemId: lItem.id,
      fileName: lItem.fileName,
      sheetIndex: 0,
      xCm: Number(leftEdgeX.toFixed(3)),
      yCm: Number(leftY.toFixed(3)),
      wCm: lItem.targetCm.w,
      hCm: lItem.targetCm.h,
      rotated: false,
      rotationDeg: lRot,
    });
    prevLeftItem = lItem;
    prevLeftRot = lRot;
    leftBottom = Math.max(leftBottom, leftY + lItem.targetCm.h);

    const rItem = alt ? foldCand.rightHalf : foldCand.leftHalf;
    const rRot: 0 | 180 = alt ? 180 : 0;
    if (prevRightItem) {
      rightY += computeVerticalInterlockStep(
        prevRightItem,
        prevRightRot,
        rItem,
        rRot,
        true,
        gap,
      );
    }
    foldPlacements.push({
      instanceId: `${rItem.id}_foldR_${i + 1}`,
      itemId: rItem.id,
      fileName: rItem.fileName,
      sheetIndex: 0,
      xCm: Number((rightEdgeX - rItem.targetCm.w).toFixed(3)),
      yCm: Number(rightY.toFixed(3)),
      wCm: rItem.targetCm.w,
      hCm: rItem.targetCm.h,
      rotated: false,
      rotationDeg: rRot,
    });
    prevRightItem = rItem;
    prevRightRot = rRot;
    rightBottom = Math.max(rightBottom, rightY + rItem.targetCm.h);
  }

  const foldBottomY = Math.max(leftBottom, rightBottom);
  const corridorW = rightEdgeX - leftEdgeX - halfLeftW - halfRightW - 2 * gap;
  if (corridorW < 5) return null;

  // Sisa qty semua item setelah dikurangi actualFold yang sudah ditaruh di lipatan tepi
  const remainingQty = new Map<string, number>();
  for (const it of allItems) {
    const q = (qtyById.get(it.id) ?? 0) - (it.id === foldCand.sourceId ? actualFold : 0);
    if (q > 0) remainingQty.set(it.id, q);
  }

  // Pilih item yang muat di koridor tengah (beri toleransi 0.15 cm agar sparrow.exe tidak gagal floating-point)
  const fittingItems = allItems
    .filter((it) => (remainingQty.get(it.id) ?? 0) > 0 && it.targetCm.w <= corridorW - 0.15)
    .sort((a, b) => {
      // Skor kedekatan pengisian lebar koridor (1 item atau 2 item berjejer)
      const fillA = Math.max(
        a.targetCm.w / corridorW,
        Math.floor(corridorW / (a.targetCm.w + gap)) * (a.targetCm.w / corridorW),
      );
      const fillB = Math.max(
        b.targetCm.w / corridorW,
        Math.floor(corridorW / (b.targetCm.w + gap)) * (b.targetCm.w / corridorW),
      );
      return fillB - fillA;
    });

  const corridorQty = new Map<string, number>();
  const targetCorridorArea = corridorW * Math.max(10, foldBottomY - topY) * 0.92;
  let accArea = 0;

  for (const it of fittingItems) {
    const avail = remainingQty.get(it.id) ?? 0;
    const area = it.targetCm.w * it.targetCm.h;
    for (let c = 0; c < avail; c++) {
      if (accArea + area <= targetCorridorArea * 1.15 || accArea < targetCorridorArea * 0.6) {
        corridorQty.set(it.id, (corridorQty.get(it.id) ?? 0) + 1);
        remainingQty.set(it.id, (remainingQty.get(it.id) ?? 0) - 1);
        accArea += area;
      } else {
        break;
      }
    }
  }

  const offsetX = leftEdgeX + halfLeftW + gap;
  let upperPlaced: PlacedItem[] = [];
  let computeMs = 0;

  if (corridorQty.size > 0) {
    const midRes = await packByItemQty(
      allItems,
      corridorQty,
      config,
      Math.max(5, Math.round(timeLimitSec * 0.45)),
      corridorW,
    );
    computeMs += midRes.computeTimeMs;
    if (midRes.unplacedItemIds.length > 0) return null;

    // Jika ada item di koridor yang meluber jauh di bawah foldBottomY, pindahkan ke Zona 2 lebar penuh
    const keptUpper: PlacedItem[] = [];
    for (const p of midRes.placedItems) {
      if (p.yCm + p.hCm <= foldBottomY + 12) {
        keptUpper.push({
          ...p,
          xCm: Number((p.xCm + offsetX).toFixed(3)),
        });
      } else {
        remainingQty.set(p.itemId, (remainingQty.get(p.itemId) ?? 0) + 1);
      }
    }
    upperPlaced = keptUpper;
  }

  let zone1BottomY = foldBottomY;
  for (const p of upperPlaced) {
    if (p.yCm + p.hCm > zone1BottomY) zone1BottomY = p.yCm + p.hCm;
  }

  // Zona 2 (Bawah): Susun seluruh sisa item memakai lebar penuh (printableW)
  let lowerPlaced: PlacedItem[] = [];
  const hasLower = Array.from(remainingQty.values()).some((q) => q > 0);
  if (hasLower) {
    const lowerRes = await packByItemQty(
      allItems,
      remainingQty,
      config,
      Math.max(6, Math.round(timeLimitSec * 0.65)),
    );
    computeMs += lowerRes.computeTimeMs;
    if (lowerRes.unplacedItemIds.length > 0) return null;

    const startLowerY = zone1BottomY + gap - config.topBottomMarginCm;
    lowerPlaced = lowerRes.placedItems.map((p) => ({
      ...p,
      yCm: Number((p.yCm + startLowerY).toFixed(3)),
    }));
  }

  const allPlaced = [...foldPlacements, ...upperPlaced, ...lowerPlaced];

  // Validasi ketat: tidak boleh ada 1 bagian pun yang hilang!
  const expectedCount =
    Array.from(qtyById.values()).reduce((s, q) => s + q, 0) + actualFold;
  if (allPlaced.length !== expectedCount) return null;

  let maxBottomY = 0;
  let totalArtworkArea = 0;
  for (const p of allPlaced) {
    const b = p.yCm - config.topBottomMarginCm + p.hCm;
    if (b > maxBottomY) maxBottomY = b;
    totalArtworkArea += p.wCm * p.hCm;
  }

  const totalLengthCm =
    allPlaced.length > 0
      ? Number((config.topBottomMarginCm * 2 + maxBottomY).toFixed(2))
      : 0;
  const totalFilmArea = config.rollWidthCm * totalLengthCm;
  const efficiencyPercent =
    totalFilmArea > 0
      ? Number(Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1))
      : 0;

  return {
    placedItems: allPlaced,
    sheets:
      totalLengthCm > 0
        ? [{ sheetIndex: 0, lengthCm: totalLengthCm, itemsCount: allPlaced.length }]
        : [],
    unplacedItemIds: [],
    totalItemsPlaced: allPlaced.length,
    totalLengthCm,
    totalLengthMeter: Number((totalLengthCm / 100).toFixed(2)),
    efficiencyPercent,
    estimatedPrice: 0,
    computeTimeMs: computeMs,
  };
}

export interface PlanMarkerOptions {
  minLengthCm: number;
  maxLengthCm: number;
  allowSplit2: boolean;
  tubularMode?: boolean;
  onProgress?: (message: string) => void;
}

export async function planMarkerLayers(
  sourceItems: DesignItem[],
  config: GangSheetConfig,
  options: PlanMarkerOptions,
): Promise<{ plan: MarkerPlan; virtualItems: DesignItem[] }> {
  const {
    minLengthCm,
    maxLengthCm,
    allowSplit2,
    tubularMode = true,
    onProgress,
  } = options;
  const enabledItems = sourceItems.filter(
    (it) => it.enabled !== false && it.qty > 0,
  );
  if (enabledItems.length === 0) {
    throw new Error("Tidak ada desain aktif untuk dihitung.");
  }

  const printableW = config.rollWidthCm - 2 * config.sideMarginCm;
  if (printableW <= 1) {
    throw new Error("Lebar area cetak harus lebih dari 1 cm.");
  }

  const targetMidCm = (minLengthCm + maxLengthCm) * 0.5;
  const virtualMap = new Map<string, DesignItem>();
  for (const it of sourceItems) virtualMap.set(it.id, it);

  // Dalam mode Kain Sarung (2 lapis sekaligus), setiap 1 pola utuh di marker = 2 pcs jadi per gelaran
  const patternDemandById = new Map<string, number>();
  for (const it of enabledItems) {
    patternDemandById.set(
      it.id,
      tubularMode ? Math.max(1, Math.ceil(it.qty / 2)) : it.qty,
    );
  }

  const activeGcd = computeGcd(
    enabledItems.map((it) => patternDemandById.get(it.id) ?? 1),
  );
  const baseUnitById = new Map<string, number>();
  let unitArea = 0;
  for (const it of enabledItems) {
    const bq = Math.max(
      1,
      Math.round((patternDemandById.get(it.id) ?? 1) / activeGcd),
    );
    baseUnitById.set(it.id, bq);
    unitArea += bq * it.targetCm.w * it.targetCm.h;
  }

  const makeKMap = (k: number) => {
    const m = new Map<string, number>();
    for (const it of enabledItems) {
      m.set(it.id, (baseUnitById.get(it.id) ?? 1) * k);
    }
    return m;
  };

  // Tahap 1: Cari k (set per gelaran) yang masuk 500-600 cm (utamakan pembagi habis activeGcd, lalu integer lain 1..activeGcd)
  const estK = Math.max(
    1,
    Math.min(
      activeGcd,
      Math.round((printableW * targetMidCm * 0.88) / Math.max(1, unitArea)),
    ),
  );

  const exactDivisors: number[] = [];
  for (let d = 1; d <= activeGcd; d++) {
    if (activeGcd % d === 0) exactDivisors.push(d);
  }
  const nearDivisors = [...exactDivisors]
    .sort((a, b) => Math.abs(a - estK) - Math.abs(b - estK))
    .slice(0, 5);

  const probeCache = new Map<number, PackingResult>();
  const probeFull = async (k: number): Promise<PackingResult> => {
    const clamped = Math.max(1, Math.min(activeGcd, k));
    const hit = probeCache.get(clamped);
    if (hit) return hit;
    onProgress?.(`Menguji ${clamped} set/gelaran (lebar penuh ${config.rollWidthCm} cm)...`);
    const res = await packByItemQty(enabledItems, makeKMap(clamped), config, 8);
    probeCache.set(clamped, res);
    return res;
  };

  for (const d of nearDivisors) {
    const res = await probeFull(d);
    if (
      res.unplacedItemIds.length === 0 &&
      res.totalLengthCm >= minLengthCm &&
      res.totalLengthCm <= maxLengthCm
    ) {
      break;
    }
  }

  // Jika belum ada pembagi habis di [500, 600] cm, cari integer k di sekitar estK agar WAJIB masuk 5-6 m
  const hasInRange = Array.from(probeCache.values()).some(
    (r) =>
      r.unplacedItemIds.length === 0 &&
      r.totalLengthCm >= minLengthCm &&
      r.totalLengthCm <= maxLengthCm,
  );
  if (!hasInRange && activeGcd > 1) {
    let curK = estK;
    for (let step = 0; step < 5; step++) {
      const res = await probeFull(curK);
      if (res.totalLengthCm >= minLengthCm && res.totalLengthCm <= maxLengthCm) {
        break;
      }
      if (res.totalLengthCm < minLengthCm) {
        if (curK >= activeGcd) break;
        curK = Math.min(
          activeGcd,
          Math.max(curK + 1, Math.round((targetMidCm / Math.max(1, res.totalLengthCm)) * curK)),
        );
      } else {
        if (curK <= 1) break;
        curK = Math.max(
          1,
          Math.min(curK - 1, Math.floor((maxLengthCm / Math.max(1, res.totalLengthCm)) * curK)),
        );
      }
    }
  }

  const validEntries = Array.from(probeCache.entries()).filter(
    ([, r]) => r.unplacedItemIds.length === 0,
  );
  const inRangeEntries = validEntries.filter(
    ([, r]) => r.totalLengthCm >= minLengthCm && r.totalLengthCm <= maxLengthCm,
  );
  let bestK = 1;
  if (inRangeEntries.length > 0) {
    const exactInRange = inRangeEntries.filter(([k]) => activeGcd % k === 0);
    const pool = exactInRange.length > 0 ? exactInRange : inRangeEntries;
    pool.sort((a, b) => b[1].efficiencyPercent - a[1].efficiencyPercent || b[0] - a[0]);
    bestK = pool[0][0];
  } else {
    const underMax = validEntries.filter(([, r]) => r.totalLengthCm <= maxLengthCm);
    if (underMax.length > 0) {
      underMax.sort((a, b) => b[1].totalLengthCm - a[1].totalLengthCm);
      bestK = underMax[0][0];
    } else if (validEntries.length > 0) {
      validEntries.sort((a, b) => a[1].totalLengthCm - b[1].totalLengthCm);
      bestK = validEntries[0][0];
    }
  }

  let chosenMap = makeKMap(bestK);

  // Tahap 2: Susun final lebar penuh (baseline 0 belah)
  onProgress?.(`Menyusun layout optimal 1 Batch (${bestK} set/gelaran)...`);
  let bestFinalRes = await packByItemQty(enabledItems, chosenMap, config, 15);
  let chosenFoldName: string | null = null;
  let chosenFoldSourceId: string | null = null;

  // Tahap 3: Jika allowSplit2 aktif, uji belah-2 selektif (depan, belakang, maupun lengan)
  // termasuk mencoba bestK + 1 bila bestK masih < 500 cm agar bisa masuk 5–6 meter!
  if (allowSplit2 && enabledItems.length >= 2) {
    const splitCandidates = [...enabledItems]
      .filter((it) => it.targetCm.w >= Math.max(18, printableW * 0.18))
      .sort((a, b) => {
        const score = (x: DesignItem) => {
          const corW = printableW - x.targetCm.w;
          let bestFit = 0;
          for (const other of enabledItems) {
            if (other.targetCm.w <= corW + 0.1) {
              bestFit = Math.max(bestFit, other.targetCm.w / Math.max(1, corW));
            }
          }
          return bestFit;
        };
        return score(b) - score(a);
      })
      .slice(0, 3);

    const candidateKs =
      bestFinalRes.totalLengthCm < minLengthCm && bestK < activeGcd
        ? [bestK, bestK + 1]
        : [bestK];

    for (const cand of splitCandidates) {
      onProgress?.(`Menguji lipatan tepi selektif: ${cand.fileName}...`);
      let halves: [DesignItem, DesignItem];
      try {
        halves = await splitDesignItemInHalf(cand);
      } catch {
        continue;
      }

      const foldCand: FoldSplitCandidate = {
        sourceId: cand.id,
        fileName: cand.fileName,
        leftHalf: halves[0],
        rightHalf: halves[1],
      };

      let keptCand = false;
      for (const trialK of candidateKs) {
        const trialMap = makeKMap(trialK);
        const avail = trialMap.get(cand.id) ?? 1;
        const testFoldCounts =
          avail >= 2 ? [Math.max(1, Math.floor(avail / 2)), avail] : [1];

        for (const fc of [...new Set(testFoldCounts)]) {
          let foldRes: PackingResult | null = null;
          try {
            foldRes = await packWithSelectiveFoldBand(
              enabledItems,
              trialMap,
              foldCand,
              fc,
              config,
              12,
            );
          } catch {
            foldRes = null;
          }
          if (!foldRes || foldRes.unplacedItemIds.length > 0) continue;
          if (foldRes.totalLengthCm > maxLengthCm) continue;

          const curInRange =
            bestFinalRes.totalLengthCm >= minLengthCm &&
            bestFinalRes.totalLengthCm <= maxLengthCm;
          const newInRange =
            foldRes.totalLengthCm >= minLengthCm &&
            foldRes.totalLengthCm <= maxLengthCm;
          const curPerSet = bestFinalRes.totalLengthCm / Math.max(1, bestK);
          const newPerSet = foldRes.totalLengthCm / Math.max(1, trialK);

          const isBetter =
            (newInRange && !curInRange) ||
            (newInRange === curInRange && newPerSet < curPerSet - 0.15);

          if (isBetter) {
            bestK = trialK;
            chosenMap = trialMap;
            bestFinalRes = foldRes;
            chosenFoldName = `${cand.fileName} (${fc} dari ${avail} dibelah tepi)`;
            chosenFoldSourceId = cand.id;
            virtualMap.set(halves[0].id, halves[0]);
            virtualMap.set(halves[1].id, halves[1]);
            keptCand = true;
          }
        }
      }

      if (!keptCand) {
        URL.revokeObjectURL(halves[0].objectUrl);
        URL.revokeObjectURL(halves[1].objectUrl);
      }
    }
  }

  const stacks = Math.max(1, Math.ceil(activeGcd / bestK));
  const totalFabricLayers = tubularMode ? stacks * 2 : stacks;
  const totalFabricCm = Number((bestFinalRes.totalLengthCm * stacks).toFixed(2));

  const totalOrderParts = enabledItems.reduce((s, it) => s + it.qty, 0);
  const targetSetGcd = computeGcd(enabledItems.map((it) => it.qty));
  const allEqualQty = enabledItems.every((it) => it.qty === targetSetGcd);
  const baseSummaryText = allEqualQty
    ? `${targetSetGcd} set (${totalOrderParts} bagian)`
    : `${totalOrderParts} bagian total`;

  const batch: MarkerBatch = {
    batchIndex: 0,
    stacks,
    fabricLayers: totalFabricLayers,
    setsPerLayer: bestK,
    lengthCm: bestFinalRes.totalLengthCm,
    totalFabricCm,
    summaryText: summarizeLayerQty(enabledItems, chosenMap, tubularMode),
    splitItems: chosenFoldName ? [chosenFoldName] : [],
    result: bestFinalRes,
  };

  return {
    plan: {
      batches: [batch],
      totalStacks: stacks,
      totalFabricLayers,
      tubularMode,
      totalFabricCm,
      baseSummaryText,
      splitSourceIds: chosenFoldSourceId ? [chosenFoldSourceId] : [],
    },
    virtualItems: Array.from(virtualMap.values()),
  };
}
