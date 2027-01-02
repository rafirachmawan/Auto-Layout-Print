import { buildComplementCanvas } from "@/lib/complementPlanner";
import { splitDesignItemInHalf } from "@/lib/markerSplit";
import { extractSimplePolygonCm } from "@/lib/polygonContour";
import { planSteppedZonesTubular } from "@/lib/steppedZonePlanner";
import { compactTubularTrueShape } from "@/lib/tubularCompactor";
import { type FoldPair, packTubularRowBlocks } from "@/lib/tubularRowPacker";
import type {
  ColorDemandRow,
  DesignItem,
  GangSheetConfig,
  MarkerBatch,
  MarkerPlan,
  PackingResult,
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

  return tubularMode
    ? `${totalParts} pola di meja → jadi ${setLabel}`
    : setLabel;
}

/**
 * Fallback sparrow.exe upright (0°/180°) — hanya dipanggil 1x jika Row-Block Tiling
 * menghasilkan efisiensi < 88% (mis. bentuk non-kaos yang sangat tidak beraturan).
 */
async function packByItemQty(
  allItems: DesignItem[],
  qtyById: Map<string, number>,
  config: GangSheetConfig,
  timeLimitSec: number,
  overrideRollWidthCm?: number,
  rotationMode: "upright" | "free" = "upright",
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
      ? extractSimplePolygonCm(it.alphaMask, it.targetCm.w, it.targetCm.h, {
          mode: "pattern",
        })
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
    sparrowRotationMode: rotationMode,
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

export type MarkerBatchStrategy =
  | "single_batch"
  | "stepped_zones"
  | "free_part_mix"
  | "exact_sets";

export interface PlanMarkerOptions {
  minLengthCm: number;
  maxLengthCm: number;
  allowSplit2: boolean;
  tubularMode?: boolean;
  /** Strategi batch: Wajib 1 Batch (5–6 m), Opsi 4 Bebas per Bagian, atau Set Utuh 0 Sisa */
  batchStrategy?: MarkerBatchStrategy;
  /** @deprecated gunakan batchStrategy: "free_part_mix" */
  freePartMix?: boolean;
  /** Daftar permintaan per warna (opsional, untuk Gelar Bertingkat multi-warna) */
  colorDemands?: ColorDemandRow[];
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
    batchStrategy,
    freePartMix = false,
    colorDemands,
    onProgress,
  } = options;
  const resolvedStrategy: MarkerBatchStrategy =
    batchStrategy ?? (freePartMix ? "free_part_mix" : "exact_sets");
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

  const yieldToUi = () =>
    new Promise<void>((resolve) => setTimeout(resolve, 0));

  // Siapkan belah-2 secara ringan & bertahap agar UI browser tidak pernah freeze
  const foldPairs = new Map<string, FoldPair>();
  if (allowSplit2 && tubularMode) {
    onProgress?.("Menyiapkan profil lipatan tepi (badan & lengan)...");
    const eligible = enabledItems.filter(
      (it) => it.targetCm.w >= Math.max(14, printableW * 0.14),
    );
    for (let i = 0; i < eligible.length; i++) {
      const it = eligible[i];
      try {
        const [leftHalf, rightHalf] = await splitDesignItemInHalf(it);
        foldPairs.set(it.id, {
          sourceId: it.id,
          fileName: it.fileName,
          leftHalf,
          rightHalf,
        });
      } catch {
        // skip jika terlalu sempit
      }
      if (i % 2 === 1) await yieldToUi();
    }
  }

  const allLookupItemsById = new Map<string, DesignItem>();
  for (const it of enabledItems) allLookupItemsById.set(it.id, it);
  for (const pair of foldPairs.values()) {
    allLookupItemsById.set(pair.leftHalf.id, pair.leftHalf);
    allLookupItemsById.set(pair.rightHalf.id, pair.rightHalf);
  }

  const packFast = (qtyById: Map<string, number>) =>
    packTubularRowBlocks(
      enabledItems,
      qtyById,
      foldPairs,
      config,
      allowSplit2 && tubularMode,
      false,
    );

  const refineIfLowEfficiency = async (
    qtyById: Map<string, number>,
    fastPack: { result: PackingResult; usedFoldIds: Set<string> },
  ): Promise<{ result: PackingResult; usedFoldIds: Set<string> }> => {
    let best = fastPack;

    // Tahap 2A: Optimasi urutan baris (Simulated Annealing) pada batch final
    try {
      const deepPack = packTubularRowBlocks(
        enabledItems,
        qtyById,
        foldPairs,
        config,
        allowSplit2 && tubularMode,
        true,
      );
      if (
        deepPack.result.unplacedItemIds.length === 0 &&
        deepPack.result.totalLengthCm > 0 &&
        deepPack.result.totalLengthCm < best.result.totalLengthCm - 0.02
      ) {
        best = deepPack;
      }
    } catch {
      // tetap pakai fastPack
    }

    // Tahap 2B: Global True-Shape Compactor (0.25 cm bitset, pocket-jump dari y=0, flip 0°↔180°)
    try {
      const compacted = compactTubularTrueShape(
        best.result,
        allLookupItemsById,
        config,
        foldPairs,
      );
      if (
        compacted.totalLengthCm > 0 &&
        compacted.totalLengthCm < best.result.totalLengthCm - 0.02
      ) {
        best = { result: compacted, usedFoldIds: best.usedFoldIds };
      }
    } catch {
      // tetap pakai best sebelumnya
    }

    if (best.result.efficiencyPercent >= 80) return best;
    try {
      onProgress?.("Mengoptimalkan sisa ruang dengan True-Shape fallback...");
      const sp = await packByItemQty(enabledItems, qtyById, config, 8);
      if (
        sp.unplacedItemIds.length === 0 &&
        sp.totalLengthCm <= maxLengthCm &&
        sp.totalLengthCm < best.result.totalLengthCm - 5
      ) {
        return { result: sp, usedFoldIds: new Set() };
      }
    } catch {
      // tetap pakai hasil Row-Block
    }
    return best;
  };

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

  // =========================================================================
  // JALUR KHUSUS KAIN FINISH (Terbuka / 1 lapis per gelaran, rotasi BEBAS seperti DTF,
  // tanpa belah-2 tepi, tetap cari 5–6 meter + Wajib 1 Batch + hitung tumpukan lapis!)
  // =========================================================================
  if (!tubularMode) {
    const estK = Math.max(
      1,
      Math.min(
        activeGcd,
        Math.round((printableW * targetMidCm * 0.84) / Math.max(1, unitArea)),
      ),
    );
    const finishProbeCache = new Map<number, PackingResult>();
    const probeFinish = async (k: number): Promise<PackingResult> => {
      const clamped = Math.max(1, Math.min(activeGcd, k));
      const hit = finishProbeCache.get(clamped);
      if (hit) return hit;
      onProgress?.(
        `Kain Finish: menguji ${clamped} set/lapis (rotasi bebas, lebar ${config.rollWidthCm} cm)...`,
      );
      const res = await packByItemQty(
        enabledItems,
        makeKMap(clamped),
        config,
        5,
        undefined,
        "free",
      );
      finishProbeCache.set(clamped, res);
      return res;
    };

    // Cari k yang tepat masuk [minLengthCm, maxLengthCm] (maks 4 probe cepat 5 detik)
    let curK = estK;
    for (let step = 0; step < 4; step++) {
      const res = await probeFinish(curK);
      if (
        res.unplacedItemIds.length === 0 &&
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
        if (finishProbeCache.has(nextK)) break;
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
        if (finishProbeCache.has(nextK)) break;
        curK = nextK;
      }
    }

    const validFinish = Array.from(finishProbeCache.entries()).filter(
      ([, r]) => r.unplacedItemIds.length === 0,
    );
    const inRangeFinish = validFinish.filter(
      ([, r]) =>
        r.totalLengthCm >= minLengthCm && r.totalLengthCm <= maxLengthCm,
    );

    let chosenFinishK = 1;
    let finalFinishMap = makeKMap(1);
    let stacks = Math.max(1, activeGcd);

    if (inRangeFinish.length > 0) {
      inRangeFinish.sort((a, b) => {
        const extraA = Math.ceil(activeGcd / a[0]) * a[0] - activeGcd;
        const extraB = Math.ceil(activeGcd / b[0]) * b[0] - activeGcd;
        return (
          b[1].efficiencyPercent - a[1].efficiencyPercent ||
          extraA - extraB ||
          b[0] - a[0]
        );
      });
      chosenFinishK = inRangeFinish[0][0];
      finalFinishMap = makeKMap(chosenFinishK);
      stacks = Math.max(1, Math.ceil(activeGcd / chosenFinishK));
    } else {
      const underMax = validFinish.filter(
        ([, r]) => r.totalLengthCm <= maxLengthCm,
      );
      if (underMax.length > 0) {
        underMax.sort((a, b) => b[1].totalLengthCm - a[1].totalLengthCm);
        chosenFinishK = underMax[0][0];
        finalFinishMap = makeKMap(chosenFinishK);
        stacks = Math.max(1, Math.ceil(activeGcd / chosenFinishK));
      } else {
        // 1 unit rasio FPB > maxLengthCm: skalakan proporsional per ukuran agar masuk 500–600 cm lalu tumpuk ke atas
        const sizeGroups = new Map<
          string,
          { itemIds: string[]; demand: number; areaPerSet: number }
        >();
        for (const it of enabledItems) {
          const gKey = `${it.patternKey || ""}|${(it.sizeGroup || it.fileName.match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1] || it.id).trim().toUpperCase()}`;
          const dem = patternDemandById.get(it.id) ?? 1;
          const existing = sizeGroups.get(gKey);
          if (existing) {
            existing.itemIds.push(it.id);
            existing.demand = Math.max(existing.demand, dem);
            existing.areaPerSet += it.targetCm.w * it.targetCm.h;
          } else {
            sizeGroups.set(gKey, {
              itemIds: [it.id],
              demand: dem,
              areaPerSet: it.targetCm.w * it.targetCm.h,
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
        let bestInRange: { map: Map<string, number>; s: number; len: number } | null = null;
        let bestUnder: { map: Map<string, number>; s: number; len: number } | null = null;
        let bestAny: { map: Map<string, number>; s: number; len: number } | null = null;

        let curSets = estSets;
        for (let step = 0; step < 5; step++) {
          const clampedSets = Math.max(minTotalSets, Math.min(maxTotalSets, curSets));
          if (scaledTried.has(clampedSets)) break;
          scaledTried.add(clampedSets);
          onProgress?.(
            `Kain Finish: menyesuaikan ${clampedSets} set/lapis agar pas ${Math.round(minLengthCm)}–${Math.round(maxLengthCm)} cm...`,
          );
          const cand = buildProportionalMap(clampedSets);
          const r = await packByItemQty(
            enabledItems,
            cand.map,
            config,
            5,
            undefined,
            "free",
          );
          if (r.unplacedItemIds.length === 0 && r.totalLengthCm > 0) {
            const rec = { map: cand.map, s: cand.s, len: r.totalLengthCm };
            if (!bestAny || rec.len < bestAny.len) bestAny = rec;
            if (rec.len >= minLengthCm && rec.len <= maxLengthCm) {
              bestInRange = rec;
              break;
            }
            if (rec.len <= maxLengthCm) {
              if (!bestUnder || rec.len > bestUnder.len) bestUnder = rec;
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

        const picked = bestInRange ?? bestUnder ?? bestAny;
        if (picked) {
          finalFinishMap = picked.map;
          stacks = picked.s;
          chosenFinishK = Array.from(picked.map.values()).reduce((a, b) => Math.min(a, b), 1);
        }
      }
    }

    onProgress?.(
      `Kain Finish: menyusun final optimal (${stacks} lapis, rotasi bebas)...`,
    );
    const finalFinishRes = await packByItemQty(
      enabledItems,
      finalFinishMap,
      config,
      12,
      undefined,
      "free",
    );

    const producedSets = stacks * chosenFinishK;
    const extraSets = Math.max(0, producedSets - activeGcd);
    const extraNote =
      extraSets > 0
        ? ` · Total ${producedSets} set (+${extraSets} cadangan)`
        : " · 0 lebih (pas)";

    const totalOrderPartsFinish = enabledItems.reduce((s, it) => s + it.qty, 0);
    const targetSetGcdFinish = computeGcd(enabledItems.map((it) => it.qty));
    const allEqualQtyFinish = enabledItems.every(
      (it) => it.qty === targetSetGcdFinish,
    );
    const finishBaseSummary = allEqualQtyFinish
      ? `${targetSetGcdFinish} set (${totalOrderPartsFinish} bagian)`
      : `${totalOrderPartsFinish} bagian total`;

    const finishLenStr = finalFinishRes.totalLengthCm.toFixed(1);
    const finishBatch: MarkerBatch = {
      batchIndex: 0,
      stacks,
      fabricLayers: stacks,
      setsPerLayer: chosenFinishK,
      lengthCm: finalFinishRes.totalLengthCm,
      totalFabricCm: Number(
        (finalFinishRes.totalLengthCm * stacks).toFixed(2),
      ),
      summaryText: `${summarizeLayerQty(enabledItems, finalFinishMap, false)}${extraNote}`,
      splitItems: [],
      spreadingSteps: [
        `1. Gelar ${stacks} glr × ${finishLenStr} cm (0.0–${finishLenStr} cm · Full)`,
      ],
      result: finalFinishRes,
    };

    return {
      plan: {
        batches: [finishBatch],
        totalStacks: stacks,
        totalFabricLayers: stacks,
        tubularMode: false,
        totalFabricCm: finishBatch.totalFabricCm,
        baseSummaryText: finishBaseSummary,
        splitSourceIds: [],
      },
      virtualItems: Array.from(virtualMap.values()),
    };
  }

  // =========================================================================
  // JALUR KHUSUS GELAR BERTINGKAT / ZONA (Stepped-Lay Tubular 5–6 m)
  // Zona diurutkan dari gelaran TERBANYAK -> TERKECIL, 100% terpisah dari mode lain!
  // =========================================================================
  if (resolvedStrategy === "stepped_zones" && tubularMode) {
    const { plan, usedFoldIds } = await planSteppedZonesTubular(
      enabledItems,
      foldPairs,
      allLookupItemsById,
      config,
      {
        minLengthCm,
        maxLengthCm,
        allowSplit2,
        tubularMode,
        colorDemands,
        onProgress,
      },
    );

    // Jika Kanvas Utama menyisakan bagian lepas, otomatis buat Kanvas 2 (Pelengkap Sisa) terpisah
    if (plan.batches.length > 0) {
      const complement = buildComplementCanvas(
        plan.batches[0],
        enabledItems,
        foldPairs,
        allLookupItemsById,
        config,
        {
          tubularMode,
          allowSplit2,
          colorDemands,
        },
      );
      if (complement) {
        plan.batches[0] = {
          ...plan.batches[0],
          batchKind: "primary",
          batchTitle: "Utama",
        };
        plan.batches.push(complement.batch);
        plan.totalFabricCm = Number(
          (plan.totalFabricCm + complement.batch.totalFabricCm).toFixed(2),
        );
        for (const fid of complement.usedFoldIds) {
          usedFoldIds.add(fid);
          if (!plan.splitSourceIds.includes(fid)) {
            plan.splitSourceIds.push(fid);
          }
        }
      }
    }

    for (const [sourceId, pair] of foldPairs.entries()) {
      if (usedFoldIds.has(sourceId)) {
        virtualMap.set(pair.leftHalf.id, pair.leftHalf);
        virtualMap.set(pair.rightHalf.id, pair.rightHalf);
      } else {
        URL.revokeObjectURL(pair.leftHalf.objectUrl);
        URL.revokeObjectURL(pair.rightHalf.objectUrl);
      }
    }
    return {
      plan,
      virtualItems: Array.from(virtualMap.values()),
    };
  }

  // Tahap 1: Cari k (set per gelaran) yang masuk 500-600 cm secara instan (< 0.5 detik!)
  onProgress?.(
    "Menyusun Blok Baris (Lengan + Badan) & mencari panjang 5–6 m...",
  );
  const estK = Math.max(
    1,
    Math.min(
      activeGcd,
      Math.round((printableW * targetMidCm * 0.92) / Math.max(1, unitArea)),
    ),
  );

  const probeCache = new Map<
    number,
    { result: PackingResult; usedFoldIds: Set<string> }
  >();
  const probeK = (k: number) => {
    const clamped = Math.max(1, Math.min(activeGcd, k));
    const hit = probeCache.get(clamped);
    if (hit) return hit;
    const packed = packFast(makeKMap(clamped));
    probeCache.set(clamped, packed);
    return packed;
  };

  // Batasi kandidat k HANYA di kisaran yang masuk akal terhadap maxLengthCm
  // (jangan pernah menguji k = activeGcd = 30 set / 60 meter yang bikin browser freeze!)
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

  for (const k of sortedKs) {
    probeK(k);
    await yieldToUi();
  }

  // Jika ada kandidat k yang hanya sedikit melewati batas maxLengthCm (mis. 601–635 cm di probing cepat),
  // coba rapatkan dulu dengan deepOptimize + 0.25 cm true-shape compactor agar tidak jatuh ke k lebih kecil!
  for (const [k, packed] of Array.from(probeCache.entries())) {
    if (
      packed.result.unplacedItemIds.length === 0 &&
      packed.result.totalLengthCm > maxLengthCm &&
      packed.result.totalLengthCm <= maxLengthCm + 35
    ) {
      const refined = await refineIfLowEfficiency(makeKMap(k), packed);
      if (refined.result.totalLengthCm < packed.result.totalLengthCm - 0.02) {
        probeCache.set(k, refined);
      }
      await yieldToUi();
    }
  }

  const validEntries = Array.from(probeCache.entries()).filter(
    ([, p]) => p.result.unplacedItemIds.length === 0,
  );
  const inRangeEntries = validEntries.filter(
    ([, p]) =>
      p.result.totalLengthCm >= minLengthCm &&
      p.result.totalLengthCm <= maxLengthCm,
  );

  let bestK = 1;
  if (inRangeEntries.length > 0) {
    const exactInRange = inRangeEntries.filter(([k]) => activeGcd % k === 0);
    const pool = exactInRange.length > 0 ? exactInRange : inRangeEntries;
    pool.sort(
      (a, b) =>
        b[1].result.efficiencyPercent - a[1].result.efficiencyPercent ||
        b[0] - a[0],
    );
    bestK = pool[0][0];
  } else {
    const underMax = validEntries.filter(
      ([, p]) => p.result.totalLengthCm <= maxLengthCm,
    );
    if (underMax.length > 0) {
      underMax.sort(
        (a, b) => b[1].result.totalLengthCm - a[1].result.totalLengthCm,
      );
      bestK = underMax[0][0];
    } else if (validEntries.length > 0) {
      validEntries.sort(
        (a, b) => a[1].result.totalLengthCm - b[1].result.totalLengthCm,
      );
      bestK = validEntries[0][0];
    }
  }

  const chosenMap = makeKMap(bestK);
  let bestPack = probeK(bestK);

  const totalOrderParts = enabledItems.reduce((s, it) => s + it.qty, 0);
  const sizeGroupItems = new Map<string, DesignItem[]>();
  const sizeGroupQty = new Map<string, number>();
  for (const it of enabledItems) {
    const sg =
      it.sizeGroup?.trim().toUpperCase() ||
      it.fileName.match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]?.toUpperCase();
    if (sg) {
      const list = sizeGroupItems.get(sg) ?? [];
      list.push(it);
      sizeGroupItems.set(sg, list);
      sizeGroupQty.set(sg, Math.max(sizeGroupQty.get(sg) ?? 0, it.qty));
    }
  }
  const targetSetGcd = computeGcd(enabledItems.map((it) => it.qty));
  const allEqualQty = enabledItems.every((it) => it.qty === targetSetGcd);
  const baseSummaryText =
    sizeGroupQty.size > 0
      ? `${Array.from(sizeGroupQty.entries())
          .map(([k, v]) => `${k}: ${v}`)
          .join(" · ")} (${totalOrderParts} bagian)`
      : allEqualQty
        ? `${targetSetGcd} set (${totalOrderParts} bagian)`
        : `${totalOrderParts} bagian total`;

  const exactSingleStacks = Math.floor(activeGcd / bestK);
  const remainderSets = activeGcd % bestK;
  const singleInRange =
    bestPack.result.totalLengthCm >= minLengthCm &&
    bestPack.result.totalLengthCm <= maxLengthCm;
  const isSmallOrderFast =
    remainderSets === 0 &&
    exactSingleStacks <= 6 &&
    bestPack.result.efficiencyPercent >= 93;

  const batches: MarkerBatch[] = [];
  const allUsedFoldIds = new Set<string>();

  const formatFoldNames = (ids: Set<string>): string[] =>
    Array.from(ids)
      .map((id) => foldPairs.get(id)?.fileName)
      .filter((n): n is string => Boolean(n));

  // Mode Wajib 1 Batch: selalu 1 layout tunggal dengan efisiensi maksimal & panjang 5–6 m (bulatkan gelaran ke atas jika perlu)
  if (resolvedStrategy === "single_batch") {
    let singleK = bestK;
    if (inRangeEntries.length > 0) {
      const scored = [...inRangeEntries].sort((a, b) => {
        const effDiff = b[1].result.efficiencyPercent - a[1].result.efficiencyPercent;
        if (Math.abs(effDiff) >= 1.5) return effDiff;
        const extraA = Math.ceil(activeGcd / a[0]) * a[0] - activeGcd;
        const extraB = Math.ceil(activeGcd / b[0]) * b[0] - activeGcd;
        return extraA - extraB || b[1].result.efficiencyPercent - a[1].result.efficiencyPercent;
      });
      singleK = scored[0][0];
    }

    const singleMap = makeKMap(singleK);
    const singlePack = await refineIfLowEfficiency(singleMap, probeK(singleK));
    for (const id of singlePack.usedFoldIds) allUsedFoldIds.add(id);

    const stacks = Math.max(1, Math.ceil(activeGcd / singleK));
    const layers = tubularMode ? stacks * 2 : stacks;
    const mult = tubularMode ? 2 : 1;
    const producedSets = stacks * singleK * mult;
    const targetSets = activeGcd * mult;
    const extraSets = Math.max(0, producedSets - targetSets);
    const extraNote =
      extraSets > 0
        ? ` · Total ${producedSets} set (+${extraSets} cadangan)`
        : " · 0 lebih (pas)";

    batches.push({
      batchIndex: 0,
      stacks,
      fabricLayers: layers,
      setsPerLayer: singleK,
      lengthCm: singlePack.result.totalLengthCm,
      totalFabricCm: Number((singlePack.result.totalLengthCm * stacks).toFixed(2)),
      summaryText: `${summarizeLayerQty(enabledItems, singleMap, tubularMode)}${extraNote}`,
      splitItems: formatFoldNames(singlePack.usedFoldIds),
      result: singlePack.result,
    });
  } else if (resolvedStrategy === "free_part_mix") {
    onProgress?.("Menyusun Opsi 4 (bebas per bagian, target 5–6 m & efisiensi maks)...");
    const remDemand = new Map<string, number>(patternDemandById);
    const isBodyItem = (it: DesignItem) =>
      it.targetCm.h >= 45 || it.targetCm.h >= it.targetCm.w * 1.05;
    const bodyItems = enabledItems.filter(isBodyItem);
    const sleeveItems = enabledItems.filter((it) => !isBodyItem(it));
    const itemById = new Map(enabledItems.map((it) => [it.id, it]));
    const gap = Math.max(0, config.gapCm);

    const buildFreeBatchForStacks = (S: number) => {
      const cap = new Map<string, number>();
      let availArea = 0;
      for (const it of enabledItems) {
        const c = Math.floor((remDemand.get(it.id) ?? 0) / S);
        if (c > 0) {
          cap.set(it.id, c);
          availArea += c * it.targetCm.w * it.targetCm.h;
        }
      }
      if (availArea <= 0) return null;
      const maxEstCm = availArea / Math.max(1, printableW * 0.92);
      if (S > 1 && maxEstCm < minLengthCm * 0.65) return null;

      // Jika seluruh stok pada S ini sudah muat <= maxLengthCm, langsung pakai semua!
      if (maxEstCm <= maxLengthCm * 1.05) {
        const allPack = packFast(cap);
        if (
          allPack.result.unplacedItemIds.length === 0 &&
          allPack.result.totalLengthCm <= maxLengthCm
        ) {
          return { S, batchMap: cap, pack: allPack };
        }
      }

      const batchMap = new Map<string, number>();
      let curPack = packFast(batchMap);

      const canAdd = (bundle: Array<[string, number]>): boolean => {
        const needed = new Map<string, number>();
        for (const [id, q] of bundle) {
          needed.set(id, (needed.get(id) ?? 0) + q);
        }
        for (const [id, q] of needed.entries()) {
          if ((batchMap.get(id) ?? 0) + q > (cap.get(id) ?? 0)) return false;
        }
        return true;
      };

      const tryAdd = (bundle: Array<[string, number]>): boolean => {
        if (!canAdd(bundle)) return false;
        const trial = new Map(batchMap);
        for (const [id, q] of bundle) {
          trial.set(id, (trial.get(id) ?? 0) + q);
        }
        const packed = packFast(trial);
        if (
          packed.result.unplacedItemIds.length === 0 &&
          packed.result.totalLengthCm <= maxLengthCm
        ) {
          for (const [id, q] of bundle) {
            batchMap.set(id, (batchMap.get(id) ?? 0) + q);
          }
          curPack = packed;
          return true;
        }
        return false;
      };

      // Bangun daftar paket efisien (pasangan badan 100% lebar, badan lebar + 3 lengan, blok lengan, satuan)
      const bundles: Array<{ items: Array<[string, number]>; priority: number }> = [];

      // 1) Pasangan badan yang lebarnya pas <= printableW (mis. 57 + 51 = 108 cm, 51 + 51 = 102 cm)
      for (let i = 0; i < bodyItems.length; i++) {
        const a = bodyItems[i];
        if (a.targetCm.w * 2 + gap <= printableW + 0.08) {
          const fill = (a.targetCm.w * 2 + gap) / printableW;
          bundles.push({ items: [[a.id, 2]], priority: 100 + fill * 20 });
        }
        for (let j = i + 1; j < bodyItems.length; j++) {
          const b = bodyItems[j];
          if (a.targetCm.w + b.targetCm.w + gap <= printableW + 0.08) {
            const fill = (a.targetCm.w + b.targetCm.w + gap) / printableW;
            bundles.push({
              items: [
                [a.id, 1],
                [b.id, 1],
              ],
              priority: 102 + fill * 20,
            });
          }
        }
      }

      // 2) Badan lebar yatim (> W/2, mis. 58 cm) + 2 atau 3 lengan sekaligus agar selalu rapat 95%+
      for (const b of bodyItems) {
        const canPairBody = bodyItems.some(
          (o) => b.targetCm.w + o.targetCm.w + gap <= printableW + 0.08,
        );
        if (!canPairBody && sleeveItems.length > 0) {
          for (const s of sleeveItems) {
            bundles.push({
              items: [
                [b.id, 1],
                [s.id, 3],
              ],
              priority: 112,
            });
            bundles.push({
              items: [
                [b.id, 1],
                [s.id, 2],
              ],
              priority: 108,
            });
          }
          if (sleeveItems.length >= 2) {
            bundles.push({
              items: [
                [b.id, 1],
                [sleeveItems[0].id, 1],
                [sleeveItems[1].id, 1],
              ],
              priority: 106,
            });
          }
        }
      }

      // 3) Paket lengan 2-3 pcs (belah tepi 1 sisi / baris lengan)
      for (let i = 0; i < sleeveItems.length; i++) {
        bundles.push({ items: [[sleeveItems[i].id, 3]], priority: 85 });
        bundles.push({ items: [[sleeveItems[i].id, 2]], priority: 82 });
        for (let j = i + 1; j < sleeveItems.length; j++) {
          bundles.push({
            items: [
              [sleeveItems[i].id, 1],
              [sleeveItems[j].id, 1],
            ],
            priority: 84,
          });
        }
      }

      // 4) Satuan untuk penutup akhir mendekati 550-600 cm
      for (const it of enabledItems) {
        bundles.push({
          items: [[it.id, 1]],
          priority: isBodyItem(it) ? 40 : 55,
        });
      }

      bundles.sort((a, b) => b.priority - a.priority);

      let guard = 0;
      while (guard++ < 80) {
        let progressed = false;
        // Urutkan ulang sedikit berdasarkan sisa demand terbanyak agar semua bagian terpakai seimbang
        const ranked = [...bundles].sort((a, b) => {
          const remA = a.items.reduce(
            (s, [id]) => s + ((cap.get(id) ?? 0) - (batchMap.get(id) ?? 0)),
            0,
          );
          const remB = b.items.reduce(
            (s, [id]) => s + ((cap.get(id) ?? 0) - (batchMap.get(id) ?? 0)),
            0,
          );
          return b.priority + Math.min(10, remB) - (a.priority + Math.min(10, remA));
        });

        for (const b of ranked) {
          if (curPack.result.totalLengthCm >= minLengthCm && b.priority < 60) {
            // Jika sudah masuk 5-6 m, hanya tambahkan item satuan bila menaikkan efisiensi
            if (!canAdd(b.items)) continue;
            const trial = new Map(batchMap);
            for (const [id, q] of b.items) {
              trial.set(id, (trial.get(id) ?? 0) + q);
            }
            const packed = packFast(trial);
            if (
              packed.result.unplacedItemIds.length === 0 &&
              packed.result.totalLengthCm <= maxLengthCm &&
              packed.result.efficiencyPercent >= curPack.result.efficiencyPercent + 0.3
            ) {
              for (const [id, q] of b.items) {
                batchMap.set(id, (batchMap.get(id) ?? 0) + q);
              }
              curPack = packed;
              progressed = true;
              break;
            }
            continue;
          }

          if (tryAdd(b.items)) {
            progressed = true;
            break;
          }
        }
        if (!progressed) break;
      }

      if (curPack.result.totalItemsPlaced === 0) return null;
      return { S, batchMap, pack: curPack };
    };

    for (let bIdx = 0; bIdx < 8; bIdx++) {
      const nonZeroRem = Array.from(remDemand.values()).filter((q) => q > 0);
      if (nonZeroRem.length === 0) break;

      let totalRemArea = 0;
      let maxRem = 0;
      for (const it of enabledItems) {
        const r = remDemand.get(it.id) ?? 0;
        if (r > 0) {
          totalRemArea += r * it.targetCm.w * it.targetCm.h;
          if (r > maxRem) maxRem = r;
        }
      }
      const estRemCm = totalRemArea / Math.max(1, printableW * 0.94);
      const estStacks = Math.max(1, Math.round(estRemCm / targetMidCm));

      const sCandSet = new Set<number>();
      if (estRemCm <= maxLengthCm * 1.05) {
        sCandSet.add(1);
      } else {
        const remGcd = computeGcd(nonZeroRem);
        for (let d = 1; d <= Math.min(remGcd, estStacks + 2); d++) {
          if (remGcd % d === 0) sCandSet.add(d);
        }
        sCandSet.add(estStacks);
        sCandSet.add(Math.max(1, Math.floor(estStacks / 2)));
        sCandSet.add(Math.max(1, Math.ceil(estStacks / 2)));
        sCandSet.add(Math.max(1, Math.floor(estStacks / 3)));
        sCandSet.add(1);
      }

      const sList = Array.from(sCandSet)
        .filter((s) => s >= 1 && s <= maxRem)
        .sort((a, b) => b - a)
        .slice(0, 7);

      let bestCand: {
        S: number;
        batchMap: Map<string, number>;
        pack: { result: PackingResult; usedFoldIds: Set<string> };
        score: number;
      } | null = null;

      for (const S of sList) {
        const cand = buildFreeBatchForStacks(S);
        if (!cand) continue;
        const len = cand.pack.result.totalLengthCm;
        const inRange = len >= minLengthCm && len <= maxLengthCm;

        // Hitung sisa area setelah batch ini untuk menghindari sisa cebol (< 5 m)
        let remAreaAfter = 0;
        for (const it of enabledItems) {
          const left =
            (remDemand.get(it.id) ?? 0) - (cand.batchMap.get(it.id) ?? 0) * S;
          if (left > 0) remAreaAfter += left * it.targetCm.w * it.targetCm.h;
        }
        const remCmAfter = remAreaAfter / Math.max(1, printableW * 0.94);
        const finishesClean = remAreaAfter <= 0.01;
        const nextCanBeInRange = remCmAfter >= minLengthCm * 0.92;

        const score =
          (inRange ? 1000 : 0) +
          (finishesClean ? 300 : nextCanBeInRange ? 120 : 0) +
          cand.pack.result.efficiencyPercent * 4 +
          Math.min(80, S * 8);

        if (!bestCand || score > bestCand.score) {
          bestCand = { ...cand, score };
        }
      }

      if (!bestCand) break;

      const finalPack = await refineIfLowEfficiency(
        bestCand.batchMap,
        bestCand.pack,
      );
      for (const id of finalPack.usedFoldIds) allUsedFoldIds.add(id);

      let totalOnTable = 0;
      const partSummaryPieces: string[] = [];
      for (const [id, q] of bestCand.batchMap.entries()) {
        if (q <= 0) continue;
        totalOnTable += q;
        remDemand.set(id, Math.max(0, (remDemand.get(id) ?? 0) - q * bestCand.S));
        const it = itemById.get(id);
        if (it) {
          const shortName = it.fileName
            .replace(/\.png$/i, "")
            .replace(/^.*_(grup\d+|bagian\d+)$/i, "$1");
          partSummaryPieces.push(`${q}×${shortName}`);
        }
      }

      const mult = tubularMode ? 2 : 1;
      const summaryText = tubularMode
        ? `${totalOnTable} pola di meja → jadi ${totalOnTable * mult} bagian (${partSummaryPieces.slice(0, 4).join(", ")}${partSummaryPieces.length > 4 ? "…" : ""})`
        : `${totalOnTable} bagian (${partSummaryPieces.slice(0, 4).join(", ")})`;

      batches.push({
        batchIndex: batches.length,
        stacks: bestCand.S,
        fabricLayers: tubularMode ? bestCand.S * 2 : bestCand.S,
        setsPerLayer: totalOnTable,
        lengthCm: finalPack.result.totalLengthCm,
        totalFabricCm: Number(
          (finalPack.result.totalLengthCm * bestCand.S).toFixed(2),
        ),
        summaryText,
        splitItems: formatFoldNames(finalPack.usedFoldIds),
        result: finalPack.result,
      });
    }
  } else if ((remainderSets === 0 && singleInRange) || isSmallOrderFast) {
    bestPack = await refineIfLowEfficiency(chosenMap, bestPack);
    for (const id of bestPack.usedFoldIds) allUsedFoldIds.add(id);
    const stacks = Math.max(1, exactSingleStacks);
    const layers = tubularMode ? stacks * 2 : stacks;
    batches.push({
      batchIndex: 0,
      stacks,
      fabricLayers: layers,
      setsPerLayer: bestK,
      lengthCm: bestPack.result.totalLengthCm,
      totalFabricCm: Number(
        (bestPack.result.totalLengthCm * stacks).toFixed(2),
      ),
      summaryText: summarizeLayerQty(enabledItems, chosenMap, tubularMode),
      splitItems: formatFoldNames(bestPack.usedFoldIds),
      result: bestPack.result,
    });
  } else if (
    sizeGroupItems.size >= 2 &&
    Array.from(sizeGroupItems.values()).reduce((s, l) => s + l.length, 0) ===
      enabledItems.length
  ) {
    // 2) Multi-ukuran (mis. M + XXL): Cut Order Planning 5-6 m dengan 0 pcs sisa (instan!)
    const sgList = Array.from(sizeGroupItems.entries()).map(([label, list]) => {
      const targetGelaran = computeGcd(
        list.map((it) => patternDemandById.get(it.id) ?? 1),
      );
      const perUnit = new Map<string, number>();
      let area = 0;
      for (const it of list) {
        const u = Math.max(
          1,
          Math.round((patternDemandById.get(it.id) ?? 1) / targetGelaran),
        );
        perUnit.set(it.id, u);
        area += u * it.targetCm.w * it.targetCm.h;
      }
      return { label, items: list, rem: targetGelaran, perUnit, area };
    });

    const buildMapFromCounts = (counts: number[]): Map<string, number> => {
      const m = new Map<string, number>();
      for (let i = 0; i < sgList.length; i++) {
        if (counts[i] <= 0) continue;
        for (const it of sgList[i].items) {
          m.set(it.id, (sgList[i].perUnit.get(it.id) ?? 1) * counts[i]);
        }
      }
      return m;
    };

    for (let bGuard = 0; bGuard < 4; bGuard++) {
      const activeIdx = sgList
        .map((g, idx) => (g.rem > 0 ? idx : -1))
        .filter((i) => i >= 0);
      if (activeIdx.length === 0) break;

      const counts: number[] = sgList.map((g) => (g.rem > 0 ? 1 : 0));
      let curPack = packFast(buildMapFromCounts(counts));

      for (let step = 0; step < 16; step++) {
        if (curPack.result.totalLengthCm >= minLengthCm) break;
        const order = activeIdx
          .filter((idx) => counts[idx] < sgList[idx].rem)
          .sort(
            (a, b) =>
              sgList[b].rem - sgList[a].rem || sgList[a].area - sgList[b].area,
          );
        if (order.length === 0) break;

        // Evaluasi semua kandidat ukuran & pilih yang menghasilkan efisiensi lebar kain TERTINGGI
        // (mis. M 50 cm + XXL 58 cm = 108 cm penuh, daripada XXL + XXL yang sisa lebar)
        const maxRem = Math.max(1, ...order.map((idx) => sgList[idx].rem));
        let bestStep: {
          idx: number;
          pack: { result: PackingResult; usedFoldIds: Set<string> };
          score: number;
        } | null = null;

        for (const idx of order) {
          const trial = [...counts];
          trial[idx] += 1;
          const trialPack = packFast(buildMapFromCounts(trial));
          if (
            trialPack.result.unplacedItemIds.length === 0 &&
            trialPack.result.totalLengthCm <= maxLengthCm
          ) {
            const effScore = trialPack.result.efficiencyPercent * 3.0;
            const remScore = (sgList[idx].rem / maxRem) * 4.0;
            const score = effScore + remScore;
            if (!bestStep || score > bestStep.score) {
              bestStep = { idx, pack: trialPack, score };
            }
          }
        }

        if (!bestStep) break;
        counts[bestStep.idx] += 1;
        curPack = bestStep.pack;
      }

      let bStacks = Infinity;
      for (let i = 0; i < sgList.length; i++) {
        if (counts[i] > 0) {
          bStacks = Math.min(bStacks, Math.floor(sgList[i].rem / counts[i]));
        }
      }
      if (!Number.isFinite(bStacks) || bStacks <= 0) bStacks = 1;

      const finalBatchPack = await refineIfLowEfficiency(
        buildMapFromCounts(counts),
        curPack,
      );
      for (const id of finalBatchPack.usedFoldIds) allUsedFoldIds.add(id);

      for (let i = 0; i < sgList.length; i++) {
        sgList[i].rem = Math.max(0, sgList[i].rem - counts[i] * bStacks);
      }

      const mult = tubularMode ? 2 : 1;
      const compText = sgList
        .map((g, i) => (counts[i] > 0 ? `${counts[i] * mult} ${g.label}` : ""))
        .filter(Boolean)
        .join(" + ");

      batches.push({
        batchIndex: batches.length,
        stacks: bStacks,
        fabricLayers: tubularMode ? bStacks * 2 : bStacks,
        setsPerLayer: counts.reduce((s, c) => s + c, 0),
        lengthCm: finalBatchPack.result.totalLengthCm,
        totalFabricCm: Number(
          (finalBatchPack.result.totalLengthCm * bStacks).toFixed(2),
        ),
        summaryText: tubularMode
          ? `${counts.reduce((s, c) => s + c, 0)} set di meja → jadi ${compText}`
          : compText,
        splitItems: formatFoldNames(finalBatchPack.usedFoldIds),
        result: finalBatchPack.result,
      });
    }
  } else {
    // 3) Grup tunggal tapi ada sisa (activeGcd % bestK !== 0): pisahkan tepat agar 0 pcs lebih!
    if (exactSingleStacks > 0) {
      bestPack = await refineIfLowEfficiency(chosenMap, bestPack);
      for (const id of bestPack.usedFoldIds) allUsedFoldIds.add(id);
      batches.push({
        batchIndex: 0,
        stacks: exactSingleStacks,
        fabricLayers: tubularMode ? exactSingleStacks * 2 : exactSingleStacks,
        setsPerLayer: bestK,
        lengthCm: bestPack.result.totalLengthCm,
        totalFabricCm: Number(
          (bestPack.result.totalLengthCm * exactSingleStacks).toFixed(2),
        ),
        summaryText: summarizeLayerQty(enabledItems, chosenMap, tubularMode),
        splitItems: formatFoldNames(bestPack.usedFoldIds),
        result: bestPack.result,
      });
    }
    if (remainderSets > 0) {
      const remMap = makeKMap(remainderSets);
      onProgress?.(
        `Menyusun Batch 2 (sisa pas ${remainderSets} set, 0 lebih)...`,
      );
      const remPack = await refineIfLowEfficiency(remMap, packFast(remMap));
      for (const id of remPack.usedFoldIds) allUsedFoldIds.add(id);
      batches.push({
        batchIndex: batches.length,
        stacks: 1,
        fabricLayers: tubularMode ? 2 : 1,
        setsPerLayer: remainderSets,
        lengthCm: remPack.result.totalLengthCm,
        totalFabricCm: remPack.result.totalLengthCm,
        summaryText: summarizeLayerQty(enabledItems, remMap, tubularMode),
        splitItems: formatFoldNames(remPack.usedFoldIds),
        result: remPack.result,
      });
    }
  }

  // Daftarkan hanya virtual items (separuh kiri/kanan) yang benar-benar dipakai; bersihkan sisanya
  for (const [sourceId, pair] of foldPairs.entries()) {
    if (allUsedFoldIds.has(sourceId)) {
      virtualMap.set(pair.leftHalf.id, pair.leftHalf);
      virtualMap.set(pair.rightHalf.id, pair.rightHalf);
    } else {
      URL.revokeObjectURL(pair.leftHalf.objectUrl);
      URL.revokeObjectURL(pair.rightHalf.objectUrl);
    }
  }

  const totalStacks = batches.reduce((s, b) => s + b.stacks, 0);
  const totalFabricLayers = batches.reduce(
    (s, b) => s + (b.fabricLayers ?? b.stacks),
    0,
  );
  const totalFabricCm = Number(
    batches.reduce((s, b) => s + b.totalFabricCm, 0).toFixed(2),
  );

  return {
    plan: {
      batches,
      totalStacks,
      totalFabricLayers,
      tubularMode,
      totalFabricCm,
      baseSummaryText,
      splitSourceIds: Array.from(allUsedFoldIds),
    },
    virtualItems: Array.from(virtualMap.values()),
  };
}
