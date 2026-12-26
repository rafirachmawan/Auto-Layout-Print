import { compactTubularTrueShape } from "@/lib/tubularCompactor";
import { type FoldPair, packTubularRowBlocks } from "@/lib/tubularRowPacker";
import type {
  DesignItem,
  GangSheetConfig,
  MarkerBatch,
  MarkerPlan,
  MarkerProductionReport,
  MarkerZone,
  PackingResult,
  PlacedItem,
} from "@/types/gangsheet";

function classifyPart(item: DesignItem): "body" | "sleeve" {
  return item.targetCm.h >= 45 || item.targetCm.h >= item.targetCm.w * 1.05
    ? "body"
    : "sleeve";
}

function getGroupLabel(item: DesignItem): string {
  const explicit =
    item.sizeGroup?.trim().toUpperCase() ||
    item.fileName.match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]?.toUpperCase();
  if (explicit) return explicit;
  // Kelompokkan lebar per 2 cm agar Depan & Belakang ukuran sama masuk grup yang sama
  const bucketW = Math.round(item.targetCm.w / 2) * 2;
  return `${bucketW}cm`;
}

interface PartGroup {
  key: string;
  label: string;
  category: "body" | "sleeve";
  items: DesignItem[];
  maxW: number;
  demand: number;
}

interface ZoneDraft {
  label: string;
  category: "body" | "sleeve" | "mixed";
  items: DesignItem[];
  /** Jumlah pola per 1 unit dasar zona ini (di meja) */
  unitQtyById: Map<string, number>;
  /** Total demand (dalam unit dasar zona ini di meja) */
  totalDemand: number;
  /** Berapa unit dasar yang ditaruh di meja untuk zona ini */
  kOnTable: number;
  /** Jumlah gelaran = ceil(totalDemand / kOnTable) */
  stacks: number;
  /** Tambahan cadangan lengan di meja (1-3 pcs) untuk menggenapkan blok 2.5 lengan kelipatan 5 -> 100% */
  extraPaddedSleeves?: number;
  /** Hasil packing zona terisolasi (y mulai dari 0) */
  pack: { result: PackingResult; usedFoldIds: Set<string> };
}

function buildSpreadingSteps(zones: MarkerZone[]): string[] {
  if (zones.length === 0) return [];
  const steps: string[] = [];
  let cumStacks = 0;

  // Zona sudah diurutkan dari stacks TERBANYAK (atas, y=0) ke TERKECIL (bawah).
  // Berjalan dari zona paling bawah ke atas menghasilkan langkah gelar tangga tanpa bolong tengah!
  for (let i = zones.length - 1; i >= 0; i--) {
    const z = zones[i];
    if (z.stacks <= cumStacks) continue;
    const addStacks = z.stacks - cumStacks;
    const prefix = cumStacks === 0 ? "Gelar" : "Tambah";
    const sign = cumStacks === 0 ? "" : "+";
    const rangeLabel = i === 0 ? "Zona 1" : `Zona 1–${i + 1}`;
    steps.push(
      `${prefix} ${sign}${addStacks} gelaran sepanjang ${z.yEndCm.toFixed(1)} cm (${rangeLabel})`,
    );
    cumStacks = z.stacks;
  }
  return steps;
}

export interface SteppedZoneOptions {
  minLengthCm: number;
  maxLengthCm: number;
  allowSplit2: boolean;
  tubularMode: boolean;
  onProgress?: (message: string) => void;
}

export async function planSteppedZonesTubular(
  enabledItems: DesignItem[],
  foldPairs: Map<string, FoldPair>,
  allLookupItemsById: Map<string, DesignItem>,
  config: GangSheetConfig,
  options: SteppedZoneOptions,
): Promise<{ plan: MarkerPlan; usedFoldIds: Set<string> }> {
  const {
    minLengthCm,
    maxLengthCm,
    allowSplit2,
    tubularMode,
    onProgress,
  } = options;
  const printableW = config.rollWidthCm - 2 * config.sideMarginCm;
  const gap = Math.max(0, config.gapCm);
  const mult = tubularMode ? 2 : 1;

  onProgress?.("Membagi pola menjadi Zona Bertingkat (Badan & Lengan)...");

  // 1) Kelompokkan item berdasarkan (kategori, label ukuran/lebar)
  const groupMap = new Map<string, PartGroup>();
  for (const it of enabledItems) {
    const category = classifyPart(it);
    const label = getGroupLabel(it);
    const demand = tubularMode
      ? Math.max(1, Math.ceil(it.qty / 2))
      : Math.max(1, it.qty);
    const key = `${category}|${label}`;
    const existing = groupMap.get(key);
    if (existing) {
      existing.items.push(it);
      existing.maxW = Math.max(existing.maxW, it.targetCm.w);
      existing.demand = Math.max(existing.demand, demand);
    } else {
      groupMap.set(key, {
        key,
        label,
        category,
        items: [it],
        maxW: it.targetCm.w,
        demand,
      });
    }
  }

  const bodyGroups = Array.from(groupMap.values())
    .filter((g) => g.category === "body")
    .sort((a, b) => b.maxW - a.maxW || b.demand - a.demand);
  const sleeveGroups = Array.from(groupMap.values())
    .filter((g) => g.category === "sleeve")
    .sort((a, b) => b.demand - a.demand || b.maxW - a.maxW);

  const rawZones: Array<{
    label: string;
    category: "body" | "sleeve" | "mixed";
    items: DesignItem[];
    unitQtyById: Map<string, number>;
    totalDemand: number;
  }> = [];

  // 2) Pasangkan grup Badan yang lebarnya paling pas dengan lebar kain (mis. M + XXL = 108-109 cm)
  const bodyRem = new Map<string, number>(
    bodyGroups.map((g) => [g.key, g.demand]),
  );

  for (let i = 0; i < bodyGroups.length; i++) {
    const a = bodyGroups[i];
    let guard = 0;
    while ((bodyRem.get(a.key) ?? 0) > 0 && guard++ < 10) {
      const remA = bodyRem.get(a.key) ?? 0;
      let bestPartner: PartGroup | null = null;
      let bestFill = -1;

      for (let j = i + 1; j < bodyGroups.length; j++) {
        const b = bodyGroups[j];
        if ((bodyRem.get(b.key) ?? 0) <= 0) continue;
        const sumW = a.maxW + b.maxW + gap;
        if (sumW <= printableW + 0.15) {
          const fill = sumW / printableW;
          if (fill > bestFill) {
            bestFill = fill;
            bestPartner = b;
          }
        }
      }

      if (bestPartner) {
        const shared = Math.min(remA, bodyRem.get(bestPartner.key) ?? 0);
        const unitQtyById = new Map<string, number>();
        for (const it of a.items) unitQtyById.set(it.id, 1);
        for (const it of bestPartner.items) unitQtyById.set(it.id, 1);
        rawZones.push({
          label: `Badan ${a.label} + ${bestPartner.label}`,
          category: "body",
          items: [...a.items, ...bestPartner.items],
          unitQtyById,
          totalDemand: shared,
        });
        bodyRem.set(a.key, remA - shared);
        bodyRem.set(
          bestPartner.key,
          (bodyRem.get(bestPartner.key) ?? 0) - shared,
        );
      } else {
        // Tidak ada pasangan ukuran lain yang cocok: buat zona badan sendiri
        const unitQtyById = new Map<string, number>();
        for (const it of a.items) unitQtyById.set(it.id, 1);
        rawZones.push({
          label: `Badan ${a.label}`,
          category: "body",
          items: [...a.items],
          unitQtyById,
          totalDemand: remA,
        });
        bodyRem.set(a.key, 0);
      }
    }
  }

  // 3) Kelompokkan grup Lengan secara bertingkat agar 0 lebih & interlock kubah maksimal
  const sleeveRem = new Map<string, number>(
    sleeveGroups.map((g) => [g.key, g.demand]),
  );
  let sleeveGuard = 0;
  while (sleeveGuard++ < 10) {
    const activeSleeves = sleeveGroups.filter(
      (g) => (sleeveRem.get(g.key) ?? 0) > 0,
    );
    if (activeSleeves.length === 0) break;

    const minDemand = Math.min(
      ...activeSleeves.map((g) => sleeveRem.get(g.key) ?? 0),
    );
    const unitQtyById = new Map<string, number>();
    const combinedItems: DesignItem[] = [];
    for (const g of activeSleeves) {
      for (const it of g.items) {
        unitQtyById.set(it.id, 1);
        combinedItems.push(it);
      }
      sleeveRem.set(g.key, (sleeveRem.get(g.key) ?? 0) - minDemand);
    }

    const labelList = activeSleeves.map((g) => g.label);
    const sleeveLabel =
      labelList.length === 1
        ? `Lengan ${labelList[0]}`
        : `Lengan (${labelList.join(" + ")})`;

    rawZones.push({
      label: sleeveLabel,
      category: "sleeve",
      items: combinedItems,
      unitQtyById,
      totalDemand: minDemand,
    });
  }

  // Gabungkan zona bertipe sama (terutama Lengan) yang punya `stacks` sama
  // agar jumlah pola cukup banyak untuk membentuk baris 2.5 lengan (lebar 96-100%, bukan 77%!)
  const mergeRawZonesBySameDemand = () => {
    const merged: typeof rawZones = [];
    const byKey = new Map<string, (typeof rawZones)[number]>();

    for (const rz of rawZones) {
      const key = `${rz.category}|${rz.totalDemand}`;
      const existing = byKey.get(key);
      if (!existing) {
        const clone = {
          ...rz,
          items: [...rz.items],
          unitQtyById: new Map(rz.unitQtyById),
        };
        byKey.set(key, clone);
        merged.push(clone);
      } else {
        const existingIds = new Set(existing.items.map((it) => it.id));
        for (const it of rz.items) {
          if (!existingIds.has(it.id)) {
            existing.items.push(it);
            existingIds.add(it.id);
          }
        }
        for (const [id, q] of rz.unitQtyById.entries()) {
          existing.unitQtyById.set(id, (existing.unitQtyById.get(id) ?? 0) + q);
        }
        // Perbarui label gabungan yang rapi tanpa duplikasi ukuran
        const labels = Array.from(
          new Set(existing.items.map((it) => getGroupLabel(it))),
        );
        existing.label =
          existing.category === "sleeve"
            ? labels.length === 1
              ? `Lengan ${labels[0]}`
              : `Lengan (${labels.join(" + ")})`
            : labels.length === 1
              ? `Badan ${labels[0]}`
              : `Badan (${labels.join(" + ")})`;
      }
    }
    rawZones.length = 0;
    rawZones.push(...merged);
  };

  mergeRawZonesBySameDemand();

  // Helper pack 1 zona terisolasi (topBottomMarginCm = 0 di dalam zona; margin diterapkan di level batch)
  const zoneConfig: GangSheetConfig = {
    ...config,
    topBottomMarginCm: 0,
  };

  const packSingleZone = (
    items: DesignItem[],
    unitQtyById: Map<string, number>,
    kOnTable: number,
    deep: boolean,
  ): { result: PackingResult; usedFoldIds: Set<string> } => {
    const qMap = new Map<string, number>();
    for (const [id, uq] of unitQtyById.entries()) {
      qMap.set(id, uq * kOnTable);
    }
    const base = packTubularRowBlocks(
      items,
      qMap,
      foldPairs,
      zoneConfig,
      allowSplit2 && tubularMode,
      deep,
    );
    const compacted = compactTubularTrueShape(
      base.result,
      allLookupItemsById,
      zoneConfig,
      foldPairs,
    );
    const finalRes =
      compacted.totalLengthCm > 0 &&
      compacted.totalLengthCm < base.result.totalLengthCm - 0.02
        ? compacted
        : base.result;
    return { result: finalRes, usedFoldIds: base.usedFoldIds };
  };

  const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

  // 4) Pack awal tiap zona pada kOnTable = 1
  const drafts: ZoneDraft[] = [];
  for (let i = 0; i < rawZones.length; i++) {
    const rz = rawZones[i];
    onProgress?.(`Menyusun zona ${i + 1}/${rawZones.length}: ${rz.label}...`);
    const pack = packSingleZone(rz.items, rz.unitQtyById, 1, false);
    drafts.push({
      ...rz,
      kOnTable: 1,
      stacks: rz.totalDemand,
      pack,
    });
    await yieldToUi();
  }

  // 5) Skala naik kOnTable pada zona dengan tumpukan terbesar agar total panjang mendekati 500–600 cm
  const usableMaxCm = Math.max(100, maxLengthCm - 2 * config.topBottomMarginCm);
  const usableMinCm = Math.max(50, minLengthCm - 2 * config.topBottomMarginCm);

  for (let step = 0; step < 12; step++) {
    const curTotalLen = drafts.reduce(
      (s, d) => s + d.pack.result.totalLengthCm,
      0,
    );
    if (curTotalLen >= usableMinCm) break;

    const growable = drafts
      .map((d, idx) => ({ d, idx }))
      .filter(({ d }) => d.stacks > 1 && d.kOnTable < d.totalDemand)
      .sort(
        (a, b) =>
          b.d.stacks - a.d.stacks ||
          b.d.pack.result.totalLengthCm - a.d.pack.result.totalLengthCm,
      );

    if (growable.length === 0) break;

    let grew = false;
    for (const { d } of growable) {
      // Cari kNext: utamakan pembagi pas dari totalDemand agar 0 kelebihan potong!
      let kNext = d.kOnTable + 1;
      for (let cand = d.kOnTable + 1; cand <= Math.min(d.totalDemand, d.kOnTable + 4); cand++) {
        if (d.totalDemand % cand === 0) {
          kNext = cand;
          break;
        }
      }
      if (kNext > d.totalDemand) continue;

      const trialPack = packSingleZone(d.items, d.unitQtyById, kNext, false);
      const nextTotalLen =
        curTotalLen -
        d.pack.result.totalLengthCm +
        trialPack.result.totalLengthCm;
      if (
        trialPack.result.unplacedItemIds.length === 0 &&
        nextTotalLen <= usableMaxCm
      ) {
        d.kOnTable = kNext;
        d.stacks = Math.max(1, Math.ceil(d.totalDemand / kNext));
        d.pack = trialPack;
        grew = true;
        break;
      }
    }
    if (!grew) break;
    await yieldToUi();
  }

  // 5b) Jika setelah penskalaan kOnTable ada zona bertipe sama yang kini memiliki `stacks` sama,
  // gabungkan agar packing & interlock antar baris makin rapat!
  const mergedDrafts: ZoneDraft[] = [];
  const draftByCatStack = new Map<string, ZoneDraft>();
  for (const d of drafts) {
    const key = `${d.category}|${d.stacks}`;
    const existing = draftByCatStack.get(key);
    if (!existing) {
      const scaledMap = new Map<string, number>();
      for (const [id, uq] of d.unitQtyById.entries()) {
        scaledMap.set(id, uq * d.kOnTable);
      }
      const clone: ZoneDraft = {
        ...d,
        items: [...d.items],
        unitQtyById: scaledMap,
        totalDemand: d.stacks,
        kOnTable: 1,
      };
      draftByCatStack.set(key, clone);
      mergedDrafts.push(clone);
    } else {
      const existingIds = new Set(existing.items.map((it) => it.id));
      for (const it of d.items) {
        if (!existingIds.has(it.id)) {
          existing.items.push(it);
          existingIds.add(it.id);
        }
      }
      for (const [id, uq] of d.unitQtyById.entries()) {
        existing.unitQtyById.set(
          id,
          (existing.unitQtyById.get(id) ?? 0) + uq * d.kOnTable,
        );
      }
      const labels = Array.from(
        new Set(existing.items.map((it) => getGroupLabel(it))),
      );
      existing.label =
        existing.category === "sleeve"
          ? labels.length === 1
            ? `Lengan ${labels[0]}`
            : `Lengan (${labels.join(" + ")})`
          : labels.length === 1
            ? `Badan ${labels[0]}`
            : `Badan (${labels.join(" + ")})`;
    }
  }
  drafts.length = 0;
  drafts.push(...mergedDrafts);

  // 6) Deep-optimize (Simulated Annealing + 0.25 cm compactor) untuk setiap zona final
  for (let i = 0; i < drafts.length; i++) {
    const d = drafts[i];
    onProgress?.(`Merapatkan zona ${i + 1}/${drafts.length}: ${d.label}...`);
    const deep = packSingleZone(d.items, d.unitQtyById, d.kOnTable, true);
    if (deep.result.unplacedItemIds.length === 0 && deep.result.totalLengthCm > 0) {
      d.pack = deep;
    }
    await yieldToUi();
  }

  // 6b) Optimasi Blok Lengan Kelipatan 5 (100% efisiensi dengan sisa seminimal mungkin!):
  // Prioritas #1: Jika jumlah lengan >= 6 dan bukan kelipatan 5 (mis. 12 = 10 + 2),
  // pisahkan sisa lengan ke Zona Lengan Bawah (isi 5 lengan penuh = 100%) dengan gelaran LEBIH SEDIKIT
  // (tangga di bawah!) sehingga sisa turun drastis (mis. +60 -> +10 atau 0) & kain makin irit!
  // Fallback #2: Jika tidak muat <= 600 cm, baru pakai auto-pad +1..3 lengan di zona yang sama.
  const calcRawEfficiency = (list: ZoneDraft[]) => {
    let area = 0;
    let len = 0;
    for (const z of list) {
      len += z.pack.result.totalLengthCm;
      for (const p of z.pack.result.placedItems) {
        area += p.wCm * p.hCm;
      }
    }
    return len > 0 ? (area / (config.rollWidthCm * len)) * 100 : 0;
  };

  if (calcRawEfficiency(drafts) < 99.95) {
    const extraZonesToAdd: ZoneDraft[] = [];

    for (const d of drafts) {
      if (d.category !== "sleeve") continue;
      const flatQty = new Map<string, number>();
      let totalSleevesOnTable = 0;
      for (const [id, q] of d.unitQtyById.entries()) {
        const tq = q * d.kOnTable;
        if (tq > 0) {
          flatQty.set(id, tq);
          totalSleevesOnTable += tq;
        }
      }
      const remMod = totalSleevesOnTable % 5;
      if (remMod === 0) continue;

      const curTotalLen =
        drafts.reduce((s, z) => s + z.pack.result.totalLengthCm, 0) +
        extraZonesToAdd.reduce((s, z) => s + z.pack.result.totalLengthCm, 0);

      // Coba Prioritas #1: Pecah menjadi Zona Lengan Utama (kelipatan 5) + Zona Lengan Sisa (5 lengan, gelaran lebih sedikit!)
      let splitApplied = false;
      if (totalSleevesOnTable >= 6 && d.stacks >= 2) {
        // Ambil `remMod` lengan dari item ber-qty terbanyak (seimbang kiri/kanan)
        const mainMap = new Map<string, number>(flatQty);
        const movedCountById = new Map<string, number>();
        for (let r = 0; r < remMod; r++) {
          const sortedMain = [...d.items]
            .filter((it) => (mainMap.get(it.id) ?? 0) > 0)
            .sort(
              (a, b) =>
                (mainMap.get(b.id) ?? 0) - (mainMap.get(a.id) ?? 0) ||
                b.targetCm.w - a.targetCm.w,
            );
          if (sortedMain.length === 0) break;
          const pick = sortedMain[0];
          mainMap.set(pick.id, (mainMap.get(pick.id) ?? 0) - 1);
          if ((mainMap.get(pick.id) ?? 0) <= 0) mainMap.delete(pick.id);
          movedCountById.set(pick.id, (movedCountById.get(pick.id) ?? 0) + 1);
        }

        // Kebutuhan total lembar (bagian) yang dipindahkan ke Zona Lengan Sisa
        const remNeedParts = new Map<string, number>();
        for (const [id, cnt] of movedCountById.entries()) {
          remNeedParts.set(id, cnt * d.stacks * mult);
        }

        const movedIds = Array.from(remNeedParts.keys());
        if (movedIds.length > 0 && movedIds.length <= 5) {
          // Distribusikan tepat 5 slot di meja untuk Zona Lengan Sisa agar `S_rem` seminimal mungkin (0 kurang!)
          const remMap = new Map<string, number>();
          for (const id of movedIds) remMap.set(id, 1);
          let slotsLeft = 5 - movedIds.length;
          while (slotsLeft > 0) {
            let worstId = movedIds[0];
            let worstRatio = -1;
            for (const id of movedIds) {
              const ratio = (remNeedParts.get(id) ?? 0) / (remMap.get(id) ?? 1);
              if (ratio > worstRatio) {
                worstRatio = ratio;
                worstId = id;
              }
            }
            remMap.set(worstId, (remMap.get(worstId) ?? 0) + 1);
            slotsLeft--;
          }

          let remStacks = 1;
          for (const id of movedIds) {
            const need = remNeedParts.get(id) ?? 0;
            const perStack = (remMap.get(id) ?? 1) * mult;
            remStacks = Math.max(remStacks, Math.ceil(need / perStack));
          }

          if (remStacks < d.stacks) {
            const mainItems = d.items.filter((it) => (mainMap.get(it.id) ?? 0) > 0);
            const remItems = d.items.filter((it) => (remMap.get(it.id) ?? 0) > 0);
            const mainPack = packSingleZone(mainItems, mainMap, 1, true);
            const remPack = packSingleZone(remItems, remMap, 1, true);

            const nextTotalLen =
              curTotalLen -
              d.pack.result.totalLengthCm +
              mainPack.result.totalLengthCm +
              remPack.result.totalLengthCm;

            if (
              mainPack.result.unplacedItemIds.length === 0 &&
              remPack.result.unplacedItemIds.length === 0 &&
              mainPack.result.totalLengthCm > 0 &&
              remPack.result.totalLengthCm > 0 &&
              nextTotalLen <= usableMaxCm
            ) {
              const remLabels = Array.from(
                new Set(remItems.map((it) => getGroupLabel(it))),
              );
              const remZone: ZoneDraft = {
                label:
                  remLabels.length === 1
                    ? `Lengan Sisa (${remLabels[0]})`
                    : `Lengan Sisa (${remLabels.join(" + ")})`,
                category: "sleeve",
                items: remItems,
                unitQtyById: remMap,
                totalDemand: remStacks,
                kOnTable: 1,
                stacks: remStacks,
                pack: remPack,
              };

              const beforeRaw = calcRawEfficiency([...drafts, ...extraZonesToAdd]);
              const origPack = d.pack;
              d.pack = mainPack;
              const afterRaw = calcRawEfficiency([
                ...drafts,
                ...extraZonesToAdd,
                remZone,
              ]);

              if (afterRaw > beforeRaw + 0.15) {
                d.items = mainItems;
                d.unitQtyById = mainMap;
                d.kOnTable = 1;
                extraZonesToAdd.push(remZone);
                splitApplied = true;
              } else {
                d.pack = origPack;
              }
            }
          }
        }
      }

      if (splitApplied) {
        await yieldToUi();
        continue;
      }

      // Fallback #2: Jika tidak bisa dipecah ke zona bawah, coba auto-pad +1..3 lengan di zona yang sama
      const needed = 5 - remMod;
      if (needed < 1 || needed > 3) continue;

      const sortedSleeves = [...d.items].sort(
        (a, b) =>
          (flatQty.get(b.id) ?? 0) - (flatQty.get(a.id) ?? 0) ||
          b.targetCm.w - a.targetCm.w,
      );
      if (sortedSleeves.length === 0) continue;

      const paddedMap = new Map<string, number>(flatQty);
      for (let n = 0; n < needed; n++) {
        const pick = sortedSleeves[n % sortedSleeves.length];
        paddedMap.set(pick.id, (paddedMap.get(pick.id) ?? 0) + 1);
      }

      const trialPack = packSingleZone(d.items, paddedMap, 1, true);
      const nextTotalLen =
        curTotalLen -
        d.pack.result.totalLengthCm +
        trialPack.result.totalLengthCm;
      if (
        trialPack.result.unplacedItemIds.length === 0 &&
        trialPack.result.totalLengthCm > 0 &&
        nextTotalLen <= usableMaxCm
      ) {
        const beforeRaw = calcRawEfficiency([...drafts, ...extraZonesToAdd]);
        const origPack = d.pack;
        d.pack = trialPack;
        const afterRaw = calcRawEfficiency([...drafts, ...extraZonesToAdd]);
        if (afterRaw > beforeRaw + 0.15) {
          d.unitQtyById = paddedMap;
          d.kOnTable = 1;
          d.extraPaddedSleeves = needed;
        } else {
          d.pack = origPack;
        }
      }
      await yieldToUi();
    }

    if (extraZonesToAdd.length > 0) {
      drafts.push(...extraZonesToAdd);
    }
  }

  // 7) URUTKAN ZONA DARI TUMPUKAN TERBANYAK -> TERKECIL (bentuk tangga, tanpa bolong di tengah!)
  drafts.sort(
    (a, b) =>
      b.stacks - a.stacks ||
      (a.category === "body" ? 0 : 1) - (b.category === "body" ? 0 : 1) ||
      b.pack.result.totalLengthCm - a.pack.result.totalLengthCm,
  );

  // 8) Gabungkan zona ke dalam 1 batch (<= 600 cm); pecah ke batch berikutnya hanya jika total > maxLengthCm
  const batchGroups: ZoneDraft[][] = [];
  let curGroup: ZoneDraft[] = [];
  let curGroupLen = 0;

  for (const d of drafts) {
    const zLen = d.pack.result.totalLengthCm;
    if (curGroup.length > 0 && curGroupLen + zLen > usableMaxCm + 0.5) {
      batchGroups.push(curGroup);
      curGroup = [d];
      curGroupLen = zLen;
    } else {
      curGroup.push(d);
      curGroupLen += zLen;
    }
  }
  if (curGroup.length > 0) batchGroups.push(curGroup);

  const allUsedFoldIds = new Set<string>();
  const batches: MarkerBatch[] = [];
  const topM = config.topBottomMarginCm;

  for (let bIdx = 0; bIdx < batchGroups.length; bIdx++) {
    const group = batchGroups[bIdx];
    // Pastikan urutan di dalam batch tetap terbanyak -> terkecil
    group.sort(
      (a, b) =>
        b.stacks - a.stacks ||
        (a.category === "body" ? 0 : 1) - (b.category === "body" ? 0 : 1) ||
        b.pack.result.totalLengthCm - a.pack.result.totalLengthCm,
    );

    const zones: MarkerZone[] = [];
    const mergedPlaced: PlacedItem[] = [];
    const batchFoldIds = new Set<string>();
    let curY = topM;
    let totalArtworkArea = 0;
    let totalZoneFabricCm = 0;
    let totalPatternsOnTable = 0;

    for (let zIdx = 0; zIdx < group.length; zIdx++) {
      const d = group[zIdx];
      const zLen = d.pack.result.totalLengthCm;
      const yStartCm = Number(curY.toFixed(2));
      const yEndCm = Number((curY + zLen).toFixed(2));

      for (const fid of d.pack.usedFoldIds) {
        batchFoldIds.add(fid);
        allUsedFoldIds.add(fid);
      }

      for (const p of d.pack.result.placedItems) {
        mergedPlaced.push({
          ...p,
          instanceId: `z${zIdx + 1}_${p.instanceId}`,
          sheetIndex: 0,
          yCm: Number((p.yCm + curY).toFixed(3)),
        });
        totalArtworkArea += p.wCm * p.hCm;
      }

      const zoneFabricCm = Number((zLen * d.stacks).toFixed(2));
      totalZoneFabricCm += zoneFabricCm;
      const zonePatterns = Array.from(d.unitQtyById.values()).reduce(
        (s, q) => s + q * d.kOnTable,
        0,
      );
      totalPatternsOnTable += zonePatterns;

      const producedUnitSets = d.stacks * d.kOnTable * mult;
      const targetUnitSets = d.totalDemand * mult;
      const extraUnitSets = Math.max(0, producedUnitSets - targetUnitSets);
      const zoneTotalParts = zonePatterns * d.stacks * mult;
      const paddedParts = (d.extraPaddedSleeves ?? 0) * d.stacks * mult;
      const padNote =
        paddedParts > 0
          ? ` (+${paddedParts} bagian cadangan / +${d.extraPaddedSleeves} lengan di meja)`
          : extraUnitSets > 0
            ? ` (+${extraUnitSets} cadangan)`
            : " (0 sisa)";

      zones.push({
        zoneIndex: zIdx + 1,
        label: d.label,
        category: d.category,
        yStartCm,
        yEndCm,
        lengthCm: zLen,
        stacks: d.stacks,
        fabricLayers: d.stacks * mult,
        efficiencyPercent: d.pack.result.efficiencyPercent,
        zoneFabricCm,
        detailText: `${zonePatterns} pola/meja × ${d.stacks * mult} lapis = ${zoneTotalParts} bagian${padNote}`,
      });

      curY += zLen;
    }

    // Hitung laporan produksi akurat: jumlah pcs jadi, bagian jadi, dan sisa bagian
    const producedByItem = new Map<string, number>();
    for (const d of group) {
      const layerFactor = d.kOnTable * d.stacks * mult;
      for (const [id, uq] of d.unitQtyById.entries()) {
        producedByItem.set(id, (producedByItem.get(id) ?? 0) + uq * layerFactor);
      }
    }

    const batchItemIds = new Set(producedByItem.keys());
    const batchItems = enabledItems.filter((it) => batchItemIds.has(it.id));
    const itemsBySize = new Map<string, DesignItem[]>();
    let bagianJadi = 0;
    let targetBagian = 0;
    let sisaBagian = 0;
    const sisaByKey = new Map<string, number>();

    for (const it of batchItems) {
      const prod = producedByItem.get(it.id) ?? 0;
      const tgt = it.qty;
      const extra = Math.max(0, prod - tgt);
      bagianJadi += prod;
      targetBagian += tgt;
      sisaBagian += extra;

      const sz = getGroupLabel(it);
      const list = itemsBySize.get(sz) ?? [];
      list.push(it);
      itemsBySize.set(sz, list);

      if (extra > 0) {
        const catLabel = classifyPart(it) === "body" ? "Badan" : "Lengan";
        const key = `${sz} ${catLabel}`;
        sisaByKey.set(key, (sisaByKey.get(key) ?? 0) + extra);
      }
    }

    let pcsJadi = 0;
    const pcsPerSize: string[] = [];
    for (const [sz, list] of itemsBySize.entries()) {
      // Jumlah kaos utuh ukuran ini = nilai minimum bagian yang terpotong (depan/belakang/lengan)
      const minProd = Math.min(
        ...list.map((it) => producedByItem.get(it.id) ?? 0),
      );
      pcsJadi += minProd;
      pcsPerSize.push(`${sz}: ${minProd}`);
    }

    const sisaDetail = Array.from(sisaByKey.entries()).map(
      ([k, v]) => `${k}: +${v} bagian`,
    );

    const productionReport: MarkerProductionReport = {
      pcsJadi,
      pcsPerSize,
      bagianJadi,
      targetBagian,
      sisaBagian,
      sisaDetail,
    };

    const totalLengthCm = Number((curY + topM).toFixed(2));
    const totalFilmArea = config.rollWidthCm * totalLengthCm;
    const efficiencyPercent =
      totalFilmArea > 0
        ? Number(
            Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1),
          )
        : 0;
    const maxStacks = Math.max(1, ...zones.map((z) => z.stacks));
    const spreadingSteps = buildSpreadingSteps(zones);

    const mergedResult: PackingResult = {
      placedItems: mergedPlaced,
      sheets:
        totalLengthCm > 0
          ? [
              {
                sheetIndex: 0,
                lengthCm: totalLengthCm,
                itemsCount: mergedPlaced.length,
              },
            ]
          : [],
      unplacedItemIds: [],
      totalItemsPlaced: mergedPlaced.length,
      totalLengthCm,
      totalLengthMeter: Number((totalLengthCm / 100).toFixed(2)),
      efficiencyPercent,
      estimatedPrice: 0,
      computeTimeMs: 0,
    };

    const splitNames = Array.from(batchFoldIds)
      .map((id) => foldPairs.get(id)?.fileName)
      .filter((n): n is string => Boolean(n));

    batches.push({
      batchIndex: bIdx,
      stacks: maxStacks,
      fabricLayers: maxStacks * mult,
      setsPerLayer: totalPatternsOnTable,
      lengthCm: totalLengthCm,
      totalFabricCm: Number(totalZoneFabricCm.toFixed(2)),
      summaryText: `${zones.length} Zona Bertingkat (maks ${maxStacks} gelaran / ${maxStacks * mult} lapis) · Total kain ${(totalZoneFabricCm / 100).toFixed(2)} m`,
      splitItems: splitNames,
      zones,
      spreadingSteps,
      productionReport,
      result: mergedResult,
    });
  }

  const totalOrderParts = enabledItems.reduce((s, it) => s + it.qty, 0);
  const totalFabricCm = Number(
    batches.reduce((s, b) => s + b.totalFabricCm, 0).toFixed(2),
  );
  const maxBatchStacks = Math.max(1, ...batches.map((b) => b.stacks));

  return {
    plan: {
      batches,
      totalStacks: maxBatchStacks,
      totalFabricLayers: maxBatchStacks * mult,
      tubularMode,
      totalFabricCm,
      baseSummaryText: `Gelar Bertingkat · ${totalOrderParts} bagian total`,
      splitSourceIds: Array.from(allUsedFoldIds),
    },
    usedFoldIds: allUsedFoldIds,
  };
}
