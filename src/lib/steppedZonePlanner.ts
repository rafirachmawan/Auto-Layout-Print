import { compactTubularTrueShape } from "@/lib/tubularCompactor";
import { type FoldPair, packTubularRowBlocks } from "@/lib/tubularRowPacker";
import type {
  ColorDemandRow,
  ColorProductionBreakdown,
  DesignItem,
  EfficiencySuggestion,
  GangSheetConfig,
  MarkerBatch,
  MarkerPlan,
  MarkerProductionReport,
  MarkerZone,
  PackingResult,
  PlacedItem,
  ZoneColorStacks,
} from "@/types/gangsheet";

const BODY_LABEL_KEYWORDS = [
  "DEPAN",
  "BELAKANG",
  "BADAN",
  "BODY",
  "FRONT",
  "BACK",
];

const POOLABLE_LABEL_KEYWORDS = [
  "LENGAN",
  "SLEEVE",
  "KUPLUK",
  "HOOD",
  "SAKU",
  "KANTONG",
  "POCKET",
  "MANSET",
  "RIB",
  "KERAH",
  "TANGAN",
];

/**
 * Menghapus akhiran arah (`KIRI`, `KANAN`, `LEFT`, `RIGHT`, `_L`, `_R`) agar potongan
 * simetris bolak-balik (mis. `LENGAN KIRI` & `LENGAN KANAN` -> `LENGAN`,
 * `KUPLUK KIRI` & `KUPLUK KANAN` -> `KUPLUK`) otomatis masuk 1 pool stok.
 */
function normalizePartBaseLabel(rawLabel: string): string {
  return rawLabel
    .trim()
    .toUpperCase()
    .replace(/[_\-\s]+(KIRI|KANAN|LEFT|RIGHT|L|R)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getPartDisplayCategory(item: DesignItem): string {
  if (item.partLabel && item.partLabel.trim().length > 0) {
    return normalizePartBaseLabel(item.partLabel);
  }
  return classifyPart(item) === "body" ? "Badan" : "Lengan";
}

/**
 * Memecah total sisa dari 1 pool (mis. Lengan Kanan + Lengan Kiri = +4 atau +5)
 * kembali ke nama bagian asli dari QR (persis sesuai teks QR, tanpa memaksa uppercase).
 * - Jika genap (mis. 4): dibagi rata (2 Kanan, 2 Kiri).
 * - Jika ganjil (mis. 5): bagi rata + sisa (+1) diberikan ke bagian yang paling banyak terpotong di meja.
 */
function splitPoolExcessByOriginalPart(
  poolItems: DesignItem[],
  excessCount: number,
  producedByItemId: Map<string, number>,
): Array<{ label: string; count: number }> {
  if (excessCount <= 0 || poolItems.length === 0) return [];

  const labelProdMap = new Map<string, number>();
  const labelOrder: string[] = [];
  for (const it of poolItems) {
    const rawLabel =
      it.partLabel && it.partLabel.trim().length > 0
        ? it.partLabel.trim().replace(/\s+/g, " ")
        : getPartDisplayCategory(it);
    if (!labelProdMap.has(rawLabel)) {
      labelOrder.push(rawLabel);
      labelProdMap.set(rawLabel, 0);
    }
    labelProdMap.set(
      rawLabel,
      (labelProdMap.get(rawLabel) ?? 0) + (producedByItemId.get(it.id) ?? 0),
    );
  }

  if (labelOrder.length <= 1) {
    return [
      {
        label: labelOrder[0] ?? getPartDisplayCategory(poolItems[0]),
        count: excessCount,
      },
    ];
  }

  const n = labelOrder.length;
  const base = Math.floor(excessCount / n);
  const rem = excessCount % n;

  const bonusLabels = new Set(
    [...labelOrder]
      .sort((a, b) => (labelProdMap.get(b) ?? 0) - (labelProdMap.get(a) ?? 0))
      .slice(0, rem),
  );

  const result: Array<{ label: string; count: number }> = [];
  for (const label of labelOrder) {
    const cnt = base + (bonusLabels.has(label) ? 1 : 0);
    if (cnt > 0) result.push({ label, count: cnt });
  }
  return result;
}

function classifyPart(item: DesignItem): "body" | "sleeve" {
  if (item.partLabel && item.partLabel.trim().length > 0) {
    const upper = item.partLabel.trim().toUpperCase();
    if (BODY_LABEL_KEYWORDS.some((kw) => upper.includes(kw))) return "body";
    if (POOLABLE_LABEL_KEYWORDS.some((kw) => upper.includes(kw)))
      return "sleeve";
  }
  return item.targetCm.h >= 45 || item.targetCm.h >= item.targetCm.w * 1.05
    ? "body"
    : "sleeve";
}

function getGroupLabel(item: DesignItem): string {
  const pk = item.patternKey?.trim().toUpperCase();
  const explicit =
    item.sizeGroup?.trim().toUpperCase() ||
    item.fileName.match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]?.toUpperCase();
  if (explicit) return pk ? `${pk} ${explicit}` : explicit;
  // Kelompokkan lebar per 2 cm agar Depan & Belakang ukuran sama masuk grup yang sama
  const bucketW = Math.round(item.targetCm.w / 2) * 2;
  const fallback = `${bucketW}cm`;
  return pk ? `${pk} ${fallback}` : fallback;
}

/**
 * Kunci pool produksi:
 * - Jika ada `patternKey` (multi-pola, mis. Kaos + Longsleeve): dipisahkan per pola di depan kunci!
 * - Jika ada `partLabel` dari QR sub-grup:
 *   - `DEPAN` / `BELAKANG` (badan) tetap dipisah per bagian.
 *   - `LENGAN KIRI` & `LENGAN KANAN` -> `part|<ukuran>|LENGAN` (1 pool bolak-balik!).
 *   - `KUPLUK KIRI` & `KUPLUK KANAN` -> `part|<ukuran>|KUPLUK` (1 pool bolak-balik!).
 * - Jika tidak ada `partLabel` (file .cdr lama): fallback ke deteksi ukuran sebelumnya.
 */
function getProductionPoolKey(item: DesignItem): string {
  const sz = getGroupLabel(item);
  const pkPrefix = item.patternKey?.trim().toUpperCase()
    ? `${item.patternKey.trim().toUpperCase()}|`
    : "";
  if (item.partLabel && item.partLabel.trim().length > 0) {
    const base = normalizePartBaseLabel(item.partLabel);
    if (BODY_LABEL_KEYWORDS.some((kw) => base.includes(kw))) {
      return `${pkPrefix}body|${sz}|${base}`;
    }
    return `${pkPrefix}part|${sz}|${base}`;
  }
  if (classifyPart(item) !== "sleeve") {
    return `${pkPrefix}body|${item.id}`;
  }
  const bw = Math.round(item.targetCm.w * 2);
  const bh = Math.round(item.targetCm.h * 2);
  return `${pkPrefix}sleeve|${sz}|${bw}x${bh}`;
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
  /** Permintaan per warna (opsional) untuk menghitung gelaran & sisa per warna */
  colorDemands?: ColorDemandRow[];
  /** Internal: lewati pencarian saran tambahan ukuran (untuk mencegah rekursi) */
  skipSuggestion?: boolean;
  /** Internal: mode cepat tanpa SA deep untuk simulasi saran */
  fastMode?: boolean;
  onProgress?: (message: string) => void;
}

/**
 * Menghitung distribusi gelaran per warna pada tiap zona, panduan gelar tangga per warna,
 * serta rincian cadangan baju utuh & sisa bagian lepas milik masing-masing warna.
 */
function computeSteppedColorPlan(
  group: ZoneDraft[],
  zones: MarkerZone[],
  batchItems: DesignItem[],
  colorDemands: ColorDemandRow[],
  mult: number,
): {
  byColor: ColorProductionBreakdown[];
  colorSpreadingSteps: string[];
  updatedTotalFabricCm: number;
  updatedMaxStacks: number;
} | null {
  const mergedColorMap = new Map<string, Record<string, number>>();
  const colorOrder: string[] = [];
  for (const row of colorDemands) {
    const rawKode = (row.kodeProduk || "").trim().toUpperCase();
    const rawWarna = (row.warna || "").trim().toUpperCase();
    if (!rawWarna && !rawKode) continue;
    const label =
      rawKode && rawWarna ? `${rawKode} (${rawWarna})` : rawKode || rawWarna;
    let hasPositive = false;
    for (const v of Object.values(row.qtyBySize)) {
      if ((Number(v) || 0) > 0) hasPositive = true;
    }
    if (!hasPositive) continue;
    if (!mergedColorMap.has(label)) {
      mergedColorMap.set(label, {});
      colorOrder.push(label);
    }
    const acc = mergedColorMap.get(label)!;
    const rowPk = row.patternKey?.trim().toUpperCase();
    for (const [sz, qty] of Object.entries(row.qtyBySize)) {
      const baseSz = sz.trim().toUpperCase();
      const k = rowPk ? `${rowPk} ${baseSz}` : baseSz;
      const n = Math.max(0, Math.round(Number(qty) || 0));
      if (n > 0) acc[k] = (acc[k] ?? 0) + n;
    }
  }
  if (colorOrder.length === 0) return null;

  const itemById = new Map(batchItems.map((it) => [it.id, it]));
  const zonePoolSlots: Array<Map<string, number>> = group.map((d) => {
    const m = new Map<string, number>();
    for (const [id, uq] of d.unitQtyById.entries()) {
      const it = itemById.get(id);
      if (!it) continue;
      const pKey = getProductionPoolKey(it);
      m.set(pKey, (m.get(pKey) ?? 0) + uq * d.kOnTable);
    }
    return m;
  });

  const zoneColorStacksList: ZoneColorStacks[][] = zones.map(() => []);
  const byColor: ColorProductionBreakdown[] = [];
  const rawPhysicalSteps: Array<{
    warna: string;
    add: number;
    a: number;
    b: number;
    isFirstInRun: boolean;
  }> = [];

  for (const warna of colorOrder) {
    const qtyBySize = mergedColorMap.get(warna)!;
    const targetByPool = new Map<string, number>();
    const itemsBySize = new Map<string, DesignItem[]>();
    for (const it of batchItems) {
      const sz = getGroupLabel(it);
      const q = qtyBySize[sz] ?? 0;
      const pKey = getProductionPoolKey(it);
      targetByPool.set(pKey, (targetByPool.get(pKey) ?? 0) + q);
      const list = itemsBySize.get(sz) ?? [];
      list.push(it);
      itemsBySize.set(sz, list);
    }

    const remNeed = new Map<string, number>(targetByPool);
    const stacksByZone = new Array<number>(group.length).fill(0);

    let guard = 0;
    while (guard++ < 500) {
      let hasRem = false;
      for (const v of remNeed.values()) {
        if (v > 0) {
          hasRem = true;
          break;
        }
      }
      if (!hasRem) break;

      let bestZ = -1;
      let bestScore = -Infinity;
      for (let zi = 0; zi < group.length; zi++) {
        const slots = zonePoolSlots[zi];
        let useful = 0;
        let wasted = 0;
        for (const [pKey, sl] of slots.entries()) {
          const produced = sl * mult;
          const need = remNeed.get(pKey) ?? 0;
          if (need > 0) {
            const u = Math.min(need, produced);
            useful += u;
            wasted += Math.max(0, produced - need);
          } else {
            wasted += produced;
          }
        }
        if (useful <= 0) continue;
        const zLen = Math.max(10, zones[zi].lengthCm);
        const score = (useful * 2.8 - wasted * 0.45) / zLen;
        if (
          score > bestScore + 1e-4 ||
          (Math.abs(score - bestScore) <= 1e-4 &&
            bestZ >= 0 &&
            stacksByZone[zi] < stacksByZone[bestZ])
        ) {
          bestScore = score;
          bestZ = zi;
        }
      }
      if (bestZ < 0) break;

      stacksByZone[bestZ] += 1;
      for (const [pKey, sl] of zonePoolSlots[bestZ].entries()) {
        const cur = remNeed.get(pKey) ?? 0;
        if (cur > 0) remNeed.set(pKey, Math.max(0, cur - sl * mult));
      }
    }

    // Backward trim pass: jika zona campuran menambah produksi untuk pool yang sudah penuh
    // dari zona murni (mis. Zona 4 Lengan XL 15 glr + Zona 3 Lengan XL+L 7 glr -> kelebihan +74!),
    // pangkas gelaran zona yang sudah redundan selama semua pool tetap >= targetByPool.
    const curProducedByPool = new Map<string, number>();
    for (let zi = 0; zi < zones.length; zi++) {
      const st = stacksByZone[zi];
      if (st <= 0) continue;
      for (const [pKey, sl] of zonePoolSlots[zi].entries()) {
        curProducedByPool.set(
          pKey,
          (curProducedByPool.get(pKey) ?? 0) + sl * st * mult,
        );
      }
    }
    const trimOrder = zones
      .map((z, idx) => ({ idx, len: z.lengthCm }))
      .sort((a, b) => b.len - a.len);
    for (const { idx: zi } of trimOrder) {
      while (stacksByZone[zi] > 0) {
        let canRemove = true;
        for (const [pKey, sl] of zonePoolSlots[zi].entries()) {
          const need = targetByPool.get(pKey) ?? 0;
          const afterProd = (curProducedByPool.get(pKey) ?? 0) - sl * mult;
          if (afterProd < need) {
            canRemove = false;
            break;
          }
        }
        if (!canRemove) break;
        stacksByZone[zi] -= 1;
        for (const [pKey, sl] of zonePoolSlots[zi].entries()) {
          curProducedByPool.set(
            pKey,
            (curProducedByPool.get(pKey) ?? 0) - sl * mult,
          );
        }
      }
    }

    let colorFabricCm = 0;
    const producedByPool = new Map<string, number>();
    const producedByItemColor = new Map<string, number>();
    for (let zi = 0; zi < zones.length; zi++) {
      const st = stacksByZone[zi];
      if (st <= 0) continue;
      zoneColorStacksList[zi].push({
        warna,
        stacks: st,
        fabricLayers: st * mult,
      });
      colorFabricCm += zones[zi].lengthCm * st;
      for (const [pKey, sl] of zonePoolSlots[zi].entries()) {
        producedByPool.set(
          pKey,
          (producedByPool.get(pKey) ?? 0) + sl * st * mult,
        );
      }
      const dZone = group[zi];
      if (dZone) {
        for (const [id, uq] of dZone.unitQtyById.entries()) {
          producedByItemColor.set(
            id,
            (producedByItemColor.get(id) ?? 0) +
              uq * dZone.kOnTable * st * mult,
          );
        }
      }
    }

    const activeZIdx = stacksByZone
      .map((st, idx) => ({ st, idx }))
      .filter((x) => x.st > 0);
    if (activeZIdx.length > 0) {
      // Bagi zona aktif warna ini menjadi segmen-segmen bersebelahan (contiguous runs)
      // agar tiap segmen bertingkat (baik mulai dari Zona 1 maupun Zona 3 dst.)
      // menampilkan urutan "Gelar N glr (rentang penuh) -> Tambah +M glr (rentang pendek)".
      const runs: Array<{ startZ: number; endZ: number }> = [];
      let rStart = activeZIdx[0].idx;
      let rEnd = rStart;
      for (let k = 1; k < activeZIdx.length; k++) {
        if (activeZIdx[k].idx === rEnd + 1) {
          rEnd = activeZIdx[k].idx;
        } else {
          runs.push({ startZ: rStart, endZ: rEnd });
          rStart = activeZIdx[k].idx;
          rEnd = rStart;
        }
      }
      runs.push({ startZ: rStart, endZ: rEnd });

      for (const { startZ, endZ } of runs) {
        let isDesc = true;
        let isAsc = true;
        for (let zi = startZ + 1; zi <= endZ; zi++) {
          if (stacksByZone[zi] > stacksByZone[zi - 1]) isDesc = false;
          if (stacksByZone[zi] < stacksByZone[zi - 1]) isAsc = false;
        }

        if (isDesc) {
          let cum = 0;
          let runIdx = 0;
          for (let zi = endZ; zi >= startZ; zi--) {
            const st = stacksByZone[zi];
            if (st <= cum) continue;
            rawPhysicalSteps.push({
              warna,
              add: st - cum,
              a: startZ,
              b: zi,
              isFirstInRun: runIdx === 0,
            });
            cum = st;
            runIdx++;
          }
        } else if (isAsc) {
          let cum = 0;
          let runIdx = 0;
          for (let zi = startZ; zi <= endZ; zi++) {
            const st = stacksByZone[zi];
            if (st <= cum) continue;
            rawPhysicalSteps.push({
              warna,
              add: st - cum,
              a: zi,
              b: endZ,
              isFirstInRun: runIdx === 0,
            });
            cum = st;
            runIdx++;
          }
        } else {
          let zi = startZ;
          while (zi <= endZ) {
            const st = stacksByZone[zi];
            let segEnd = zi;
            while (segEnd + 1 <= endZ && stacksByZone[segEnd + 1] === st) {
              segEnd++;
            }
            rawPhysicalSteps.push({
              warna,
              add: st,
              a: zi,
              b: segEnd,
              isFirstInRun: true,
            });
            zi = segEnd + 1;
          }
        }
      }
    }

    let pcsJadi = 0;
    const pcsPerSize: string[] = [];
    const cadanganPcsDetail: string[] = [];
    const sisaLepasDetail: string[] = [];
    let colorSisaBagian = 0;

    for (const [sz, list] of itemsBySize.entries()) {
      const poolCounts = new Map<
        string,
        { count: number; items: DesignItem[] }
      >();
      for (const it of list) {
        const pKey = getProductionPoolKey(it);
        const cur = poolCounts.get(pKey);
        if (cur) {
          cur.count += 1;
          cur.items.push(it);
        } else {
          poolCounts.set(pKey, { count: 1, items: [it] });
        }
      }
      const pcsThisSize = Math.min(
        ...Array.from(poolCounts.entries()).map(([pKey, info]) =>
          Math.floor((producedByPool.get(pKey) ?? 0) / info.count),
        ),
      );
      if (pcsThisSize > 0) {
        pcsJadi += pcsThisSize;
        pcsPerSize.push(`${sz}: ${pcsThisSize}`);
      }

      const tgtSz = qtyBySize[sz] ?? 0;
      const extraPcs = Math.max(0, pcsThisSize - tgtSz);
      if (extraPcs > 0) {
        cadanganPcsDetail.push(`${sz}: +${extraPcs} pcs`);
      }

      const looseByLabel = new Map<string, number>();
      for (const [pKey, info] of poolCounts.entries()) {
        const prod = producedByPool.get(pKey) ?? 0;
        const tgt = targetByPool.get(pKey) ?? 0;
        const extraTotal = Math.max(0, prod - tgt);
        colorSisaBagian += extraTotal;
        const loose = Math.max(0, extraTotal - extraPcs * info.count);
        if (loose > 0) {
          const splits = splitPoolExcessByOriginalPart(
            info.items,
            loose,
            producedByItemColor,
          );
          for (const sp of splits) {
            looseByLabel.set(
              sp.label,
              (looseByLabel.get(sp.label) ?? 0) + sp.count,
            );
          }
        }
      }
      for (const [partName, cnt] of looseByLabel.entries()) {
        sisaLepasDetail.push(`${sz} ${partName}: +${cnt} bagian`);
      }
    }

    const colorMaxGelaran = Math.max(0, ...stacksByZone);
    byColor.push({
      warna,
      totalGelaran: colorMaxGelaran,
      totalFabricCm: Number(colorFabricCm.toFixed(2)),
      pcsJadi,
      pcsPerSize,
      sisaBagian: colorSisaBagian,
      cadanganPcsDetail,
      sisaLepasDetail,
    });
  }

  let updatedTotalFabricCm = 0;
  let updatedMaxStacks = 1;
  for (let zi = 0; zi < zones.length; zi++) {
    const cs = zoneColorStacksList[zi];
    const sumStacks = cs.reduce((s, x) => s + x.stacks, 0);
    if (sumStacks > 0) {
      zones[zi].colorStacks = cs;
      zones[zi].stacks = sumStacks;
      zones[zi].fabricLayers = sumStacks * mult;
      zones[zi].zoneFabricCm = Number(
        (zones[zi].lengthCm * sumStacks).toFixed(2),
      );
      const colorTag = cs.map((x) => `${x.warna} ${x.stacks} glr`).join(" + ");
      zones[zi].detailText = `${colorTag} (${sumStacks * mult} lapis)`;
    }
    updatedTotalFabricCm += zones[zi].zoneFabricCm;
    if (zones[zi].stacks > updatedMaxStacks)
      updatedMaxStacks = zones[zi].stacks;
  }

  // Susun 1 daftar urutan gelar fisik gabungan:
  // 1) Semua tarikan dari pangkal 0 cm diurutkan dari PALING PANJANG (Bawah) -> PALING PENDEK (Atas),
  //    lintas warna diperbolehkan (sesuai aturan tumpukan tidak harus sewarna).
  // 2) Segmen warna yang tidak mulai dari Zona 1 ditulis jujur sebagai "area start–end cm"
  //    (bukan "0–yEndCm") agar operator tidak salah potong zona warna lain.
  const fmtRange = (a: number, b: number) =>
    a === b ? `Zona ${a + 1}` : `Zona ${a + 1}–${b + 1}`;
  const fromZeroSteps = rawPhysicalSteps
    .filter((s) => s.a === 0)
    .sort((x, y) => y.b - x.b || y.add - x.add);
  const detachedSteps = rawPhysicalSteps
    .filter((s) => s.a > 0)
    .sort((x, y) => x.a - y.a || y.b - x.b);

  const colorSpreadingSteps: string[] = [];
  fromZeroSteps.forEach((s, idx) => {
    const posLabel =
      idx === 0
        ? "Bawah (Terpanjang)"
        : idx === fromZeroSteps.length - 1
          ? "Atas (Terpendek)"
          : "Tengah";
    const action = idx === 0 ? `Gelar ${s.add}` : `+${s.add}`;
    colorSpreadingSteps.push(
      `${posLabel}: ${action} glr [${s.warna}] · 0–${zones[s.b].yEndCm.toFixed(1)} cm (${fmtRange(s.a, s.b)})`,
    );
  });
  detachedSteps.forEach((s) => {
    const action = s.isFirstInRun ? `Gelar ${s.add}` : `+${s.add}`;
    colorSpreadingSteps.push(
      `Area terpisah: ${action} glr [${s.warna}] · area ${zones[s.a].yStartCm.toFixed(1)}–${zones[s.b].yEndCm.toFixed(1)} cm (${fmtRange(s.a, s.b)})`,
    );
  });

  return {
    byColor,
    colorSpreadingSteps,
    updatedTotalFabricCm: Number(updatedTotalFabricCm.toFixed(2)),
    updatedMaxStacks,
  };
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
    colorDemands,
    skipSuggestion = false,
    fastMode = false,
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
    if (fastMode) {
      return base;
    }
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

  // 4b) Sebelum Step 5 menghabiskan kuota 600 cm untuk baris badan, pastikan zona Lengan
  // yang masih terlalu kecil (< 5 lengan = 1 baris bolong ~76%, padahal totalDemand >= 3)
  // langsung digenapkan ke 5 lengan (2 baris penuh 2½ lengan = 100%) dengan gelaran lebih sedikit!
  for (const d of drafts) {
    if (d.category !== "sleeve" || d.stacks < 3) continue;
    let totalOnTable = 0;
    for (const q of d.unitQtyById.values()) totalOnTable += q * d.kOnTable;
    if (totalOnTable <= 0 || totalOnTable >= 5) continue;
    if (d.pack.result.efficiencyPercent >= 95) continue;

    const needed = 5 - totalOnTable;
    const sortedItems = [...d.items].sort(
      (a, b) =>
        (d.unitQtyById.get(b.id) ?? 0) - (d.unitQtyById.get(a.id) ?? 0) ||
        b.targetCm.w - a.targetCm.w,
    );
    if (sortedItems.length === 0) continue;

    const paddedMap = new Map<string, number>();
    for (const [id, q] of d.unitQtyById.entries()) {
      paddedMap.set(id, q * d.kOnTable);
    }
    for (let n = 0; n < needed; n++) {
      const pick = sortedItems[n % sortedItems.length];
      paddedMap.set(pick.id, (paddedMap.get(pick.id) ?? 0) + 1);
    }

    // Hitung gelaran baru untuk zona ini (gabungkan lengan identik kanan/kiri)
    const poolNeed = new Map<string, number>();
    const poolSlots = new Map<string, number>();
    for (const it of d.items) {
      const pKey = getProductionPoolKey(it);
      const zoneNeed = (d.unitQtyById.get(it.id) ?? 0) * d.totalDemand * mult;
      poolNeed.set(pKey, (poolNeed.get(pKey) ?? 0) + zoneNeed);
      poolSlots.set(
        pKey,
        (poolSlots.get(pKey) ?? 0) + (paddedMap.get(it.id) ?? 0),
      );
    }
    let newStacks = 1;
    for (const [pKey, need] of poolNeed.entries()) {
      const perStack = Math.max(1, poolSlots.get(pKey) ?? 1) * mult;
      newStacks = Math.max(newStacks, Math.ceil(need / perStack));
    }

    const trialPack = packSingleZone(d.items, paddedMap, 1, false);
    const curTotalLen = drafts.reduce(
      (s, z) => s + z.pack.result.totalLengthCm,
      0,
    );
    const nextTotalLen =
      curTotalLen -
      d.pack.result.totalLengthCm +
      trialPack.result.totalLengthCm;
    const origFabric = d.pack.result.totalLengthCm * d.stacks;
    const nextFabric = trialPack.result.totalLengthCm * newStacks;

    if (
      trialPack.result.unplacedItemIds.length === 0 &&
      trialPack.result.totalLengthCm > 0 &&
      nextTotalLen <= usableMaxCm &&
      trialPack.result.efficiencyPercent >
        d.pack.result.efficiencyPercent + 5 &&
      nextFabric <= origFabric + 10
    ) {
      d.unitQtyById = paddedMap;
      d.kOnTable = 1;
      d.stacks = newStacks;
      d.totalDemand = newStacks;
      d.pack = trialPack;
      await yieldToUi();
    }
  }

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
      // Hitung estimasi panjang per k=1 agar tidak memanggil packer pada kNext yang jelas > usableMaxCm
      const unitLenEst = d.pack.result.totalLengthCm / Math.max(1, d.kOnTable);
      const unitPatterns = Array.from(d.unitQtyById.values()).reduce(
        (s, q) => s + q,
        0,
      );
      const maxKByLen = Math.floor(
        (usableMaxCm - (curTotalLen - d.pack.result.totalLengthCm) + 15) /
          Math.max(1, unitLenEst),
      );
      // Cegah zona lengan membengkak hingga 25–50 pola di 1 zona (SA + true-shape compactor O(N²)),
      // karena 5–20 lengan sudah 100% efisien.
      const maxKBySleeve =
        d.category === "sleeve" && unitPatterns > 0
          ? Math.max(d.kOnTable, Math.floor(20 / unitPatterns))
          : d.totalDemand;
      const maxAllowedK = Math.min(d.totalDemand, maxKByLen, maxKBySleeve);
      if (maxAllowedK <= d.kOnTable) continue;

      // Cari kNext: utamakan pembagi pas dari totalDemand yang masih <= maxAllowedK agar 0 kelebihan potong!
      let kNext = d.kOnTable + 1;
      for (
        let cand = d.kOnTable + 1;
        cand <= Math.min(maxAllowedK, d.kOnTable + 4);
        cand++
      ) {
        if (d.totalDemand % cand === 0) {
          kNext = cand;
          break;
        }
      }
      if (kNext > maxAllowedK) continue;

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
  if (!fastMode) {
    for (let i = 0; i < drafts.length; i++) {
      const d = drafts[i];
      onProgress?.(`Merapatkan zona ${i + 1}/${drafts.length}: ${d.label}...`);
      const deep = packSingleZone(d.items, d.unitQtyById, d.kOnTable, true);
      if (
        deep.result.unplacedItemIds.length === 0 &&
        deep.result.totalLengthCm > 0
      ) {
        d.pack = deep;
      }
      await yieldToUi();
    }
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

  // Jalankan Step 6b kapan pun efisiensi < 99.95% ATAU ada zona lengan yang jumlah polanya
  // bukan kelipatan 5 (mis. 24 lengan -> 24 % 5 = 4 -> menyisakan 1 bolong di baris terbawah!).
  const hasNonMultiple5SleeveZone = drafts.some((d) => {
    if (d.category !== "sleeve") return false;
    let total = 0;
    for (const q of d.unitQtyById.values()) total += q * d.kOnTable;
    return total > 0 && total % 5 !== 0;
  });

  if (calcRawEfficiency(drafts) < 99.95 || hasNonMultiple5SleeveZone) {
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

        // Kebutuhan total lembar (bagian) AKTUAL yang dipindahkan ke Zona Lengan Sisa
        // (hitung terhadap target order asli agar kelebihan gelaran sebelumnya tidak ikut dipindah!)
        const otherProdById = new Map<string, number>();
        for (const z of [...drafts, ...extraZonesToAdd]) {
          if (z === d) continue;
          const factor = z.kOnTable * z.stacks * mult;
          for (const [id, uq] of z.unitQtyById.entries()) {
            otherProdById.set(id, (otherProdById.get(id) ?? 0) + uq * factor);
          }
        }
        const remNeedParts = new Map<string, number>();
        for (const [id, cnt] of movedCountById.entries()) {
          const itemObj = d.items.find((it) => it.id === id);
          if (itemObj) {
            const producedByOthersAndMain =
              (otherProdById.get(id) ?? 0) +
              (mainMap.get(id) ?? 0) * d.stacks * mult;
            const actualDeficit = Math.max(
              0,
              itemObj.qty - producedByOthersAndMain,
            );
            if (actualDeficit > 0) {
              remNeedParts.set(id, actualDeficit);
            }
          } else {
            remNeedParts.set(id, cnt * d.stacks * mult);
          }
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

          // Hitung gelaran Zona Lengan Sisa dengan menggabungkan lengan kiri/kanan yang identik
          // (mis. 3 Lengan-1 + 2 Lengan-2 = 5 lengan XL × 4 glr × 2 lapis = 40 pas, bukan 5 glr = 50!)
          const remPoolNeed = new Map<string, number>();
          const remPoolSlots = new Map<string, number>();
          for (const id of movedIds) {
            const itemObj = d.items.find((it) => it.id === id);
            const pKey = itemObj ? getProductionPoolKey(itemObj) : id;
            remPoolNeed.set(
              pKey,
              (remPoolNeed.get(pKey) ?? 0) + (remNeedParts.get(id) ?? 0),
            );
            remPoolSlots.set(
              pKey,
              (remPoolSlots.get(pKey) ?? 0) + (remMap.get(id) ?? 1),
            );
          }

          let remStacks = 1;
          for (const [pKey, need] of remPoolNeed.entries()) {
            const perStack = (remPoolSlots.get(pKey) ?? 1) * mult;
            remStacks = Math.max(remStacks, Math.ceil(need / perStack));
          }

          if (remStacks < d.stacks) {
            const mainItems = d.items.filter(
              (it) => (mainMap.get(it.id) ?? 0) > 0,
            );
            const remItems = d.items.filter(
              (it) => (remMap.get(it.id) ?? 0) > 0,
            );
            const mainPack = packSingleZone(mainItems, mainMap, 1, !fastMode);
            const remPack = packSingleZone(remItems, remMap, 1, !fastMode);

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

              const beforeRaw = calcRawEfficiency([
                ...drafts,
                ...extraZonesToAdd,
              ]);
              const origZoneFabric = d.pack.result.totalLengthCm * d.stacks;
              const nextZoneFabric =
                mainPack.result.totalLengthCm * d.stacks +
                remPack.result.totalLengthCm * remStacks;
              const origPack = d.pack;
              d.pack = mainPack;
              const afterRaw = calcRawEfficiency([
                ...drafts,
                ...extraZonesToAdd,
                remZone,
              ]);

              if (
                afterRaw > beforeRaw + 0.15 ||
                (nextZoneFabric <= origZoneFabric + 0.5 &&
                  afterRaw >= beforeRaw - 0.1)
              ) {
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

      // Fallback #2: Jika tidak bisa dipecah ke zona bawah (mis. zona lengan cuma 2 pola = 76.8%!),
      // genapkan ke kelipatan 5 (mis. 2 -> 5 lengan = 2 baris penuh 100%) DAN hitung ulang gelarannya
      // terhadap kebutuhan aktual (mis. 18 glr -> 8 glr = hemat kain & celah hilang 100%)!
      const needed = 5 - remMod;
      if (needed < 1 || needed > 4) continue;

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

      // Hitung ulang gelaran baru setelah digenapkan ke kelipatan 5 (gabungkan lengan identik kanan/kiri)
      const otherProdPad = new Map<string, number>();
      for (const z of [...drafts, ...extraZonesToAdd]) {
        if (z === d) continue;
        const factor = z.kOnTable * z.stacks * mult;
        for (const [id, uq] of z.unitQtyById.entries()) {
          otherProdPad.set(id, (otherProdPad.get(id) ?? 0) + uq * factor);
        }
      }
      const padPoolNeed = new Map<string, number>();
      const padPoolSlots = new Map<string, number>();
      for (const it of d.items) {
        const pKey = getProductionPoolKey(it);
        const deficit = Math.max(0, it.qty - (otherProdPad.get(it.id) ?? 0));
        padPoolNeed.set(pKey, (padPoolNeed.get(pKey) ?? 0) + deficit);
        padPoolSlots.set(
          pKey,
          (padPoolSlots.get(pKey) ?? 0) + (paddedMap.get(it.id) ?? 0),
        );
      }
      let newStacks = 1;
      for (const [pKey, need] of padPoolNeed.entries()) {
        if (need <= 0) continue;
        const perStack = Math.max(1, padPoolSlots.get(pKey) ?? 1) * mult;
        newStacks = Math.max(newStacks, Math.ceil(need / perStack));
      }
      newStacks = Math.min(d.stacks, newStacks);

      const trialPack = packSingleZone(d.items, paddedMap, 1, !fastMode);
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
        const origZoneEff = d.pack.result.efficiencyPercent;
        const origZoneFabric = d.pack.result.totalLengthCm * d.stacks;
        const nextZoneFabric = trialPack.result.totalLengthCm * newStacks;
        const origPack = d.pack;
        d.pack = trialPack;
        const afterRaw = calcRawEfficiency([...drafts, ...extraZonesToAdd]);

        const fillsGapCheaper =
          trialPack.result.efficiencyPercent > origZoneEff + 3 &&
          nextZoneFabric <= origZoneFabric + 10;

        if (
          fillsGapCheaper ||
          afterRaw > beforeRaw + 0.15 ||
          (trialPack.result.totalLengthCm <=
            origPack.result.totalLengthCm + 0.5 &&
            afterRaw >= beforeRaw - 0.1)
        ) {
          const stacksReduced = newStacks < d.stacks;
          d.unitQtyById = paddedMap;
          d.kOnTable = 1;
          d.stacks = newStacks;
          d.totalDemand = newStacks;
          d.extraPaddedSleeves = stacksReduced ? undefined : needed;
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

  // 6c) Reduksi Sisa Gabungan (Cara 1 + Cara 2) khusus Gelar Bertingkat:
  // - Cara 1a: Pangkas `stacks` zona jika setelah penyesuaian slot semua item masih >= target.
  // - Cara 1b: Pada zona lengan sisa dengan kelebihan potong, uji kurangi slot berlebih jika
  //   sisa turun drastis dan efisiensi total batch tetap tinggi (>= 96%).
  // - Cara 2 (Anak Tangga Bawah untuk permintaan ganjil): Jika masih ada sisa >= 2 bagian,
  //   turunkan gelaran zona sisa menjadi `sTry` dan pindahkan kekurangan tipisnya ke sub-zona
  //   bawah (`subStacks` lebih kecil) selama total panjang <= usableMaxCm & kain lebih irit!
  const calcBatchProduction = (list: ZoneDraft[]) => {
    const prod = new Map<string, number>();
    for (const z of list) {
      const factor = z.kOnTable * z.stacks * mult;
      for (const [id, uq] of z.unitQtyById.entries()) {
        prod.set(id, (prod.get(id) ?? 0) + uq * factor);
      }
    }
    const poolProd = new Map<string, number>();
    const poolTarget = new Map<string, number>();
    for (const it of enabledItems) {
      const pKey = getProductionPoolKey(it);
      poolProd.set(pKey, (poolProd.get(pKey) ?? 0) + (prod.get(it.id) ?? 0));
      poolTarget.set(pKey, (poolTarget.get(pKey) ?? 0) + it.qty);
    }
    let totalExtra = 0;
    let totalDeficit = 0;
    for (const [pKey, tgt] of poolTarget.entries()) {
      const p = poolProd.get(pKey) ?? 0;
      if (p > tgt) totalExtra += p - tgt;
      else if (p < tgt) totalDeficit += tgt - p;
    }
    return { prod, totalExtra, totalDeficit };
  };

  // Cara 1a: Cek apakah ada zona yang stacks-nya bisa dikurangi tanpa menimbulkan defisit
  for (const d of drafts) {
    while (d.stacks > 1) {
      d.stacks -= 1;
      const check = calcBatchProduction(drafts);
      if (check.totalDeficit > 0) {
        d.stacks += 1;
        break;
      }
    }
  }

  // Cara 1b: Pada zona lengan sisa (label "Lengan Sisa"), jika ada item kelebihan potong
  // akibat padding slot, coba kurangi 1 slot item berlebih jika menurunkan sisa & efisiensi tetap >= 96%
  for (const d of drafts) {
    if (d.category !== "sleeve" || !d.label.startsWith("Lengan Sisa")) continue;
    let improved = true;
    let guard = 0;
    while (improved && guard++ < 4) {
      improved = false;
      const before = calcBatchProduction(drafts);
      if (before.totalExtra <= 0) break;

      const excessIds = d.items
        .filter((it) => {
          const curSlots = (d.unitQtyById.get(it.id) ?? 0) * d.kOnTable;
          if (curSlots <= 1) return false;
          const prod = before.prod.get(it.id) ?? 0;
          return prod - it.qty >= d.stacks * mult;
        })
        .sort(
          (a, b) =>
            (before.prod.get(b.id) ?? 0) -
            b.qty -
            ((before.prod.get(a.id) ?? 0) - a.qty),
        );

      if (excessIds.length === 0) break;
      const pick = excessIds[0];
      const beforeEff = calcRawEfficiency(drafts);
      const beforeFabric = drafts.reduce(
        (s, z) => s + z.pack.result.totalLengthCm * z.stacks,
        0,
      );
      const nextMap = new Map<string, number>();
      for (const [id, q] of d.unitQtyById.entries()) {
        nextMap.set(id, q * d.kOnTable);
      }
      nextMap.set(pick.id, (nextMap.get(pick.id) ?? 1) - 1);

      const trialPack = packSingleZone(d.items, nextMap, 1, !fastMode);
      if (
        trialPack.result.unplacedItemIds.length === 0 &&
        trialPack.result.totalLengthCm > 0
      ) {
        const origMap = d.unitQtyById;
        const origK = d.kOnTable;
        const origPack = d.pack;
        d.unitQtyById = nextMap;
        d.kOnTable = 1;
        d.pack = trialPack;

        const after = calcBatchProduction(drafts);
        const afterEff = calcRawEfficiency(drafts);
        const afterLen = drafts.reduce(
          (s, z) => s + z.pack.result.totalLengthCm,
          0,
        );
        const afterFabric = drafts.reduce(
          (s, z) => s + z.pack.result.totalLengthCm * z.stacks,
          0,
        );
        if (
          after.totalDeficit === 0 &&
          after.totalExtra < before.totalExtra &&
          afterLen <= usableMaxCm &&
          afterFabric <= beforeFabric + 0.05 &&
          afterEff >= beforeEff - 0.1
        ) {
          improved = true;
        } else {
          d.unitQtyById = origMap;
          d.kOnTable = origK;
          d.pack = origPack;
        }
      }
    }
  }

  // Cara 2: Pecah Anak Tangga Bawah untuk permintaan ganjil / tidak habis dibagi!
  // Contoh: Zona Sisa butuh 44 lembar (5 pola × 5 glr = 50 -> +6 sisa).
  // Dipecah jadi: Zona Sisa Atas (5 pola × 4 glr = 40) + Anak Tangga Bawah (2 pola × 1 glr = 4) -> 0 sisa!
  const stepDownSubZones: ZoneDraft[] = [];
  const candidateTargets = [...drafts]
    .filter((d) => d.category === "sleeve" && d.stacks >= 2)
    .sort((a, b) => a.stacks - b.stacks);

  for (const d of candidateTargets) {
    const before = calcBatchProduction([...drafts, ...stepDownSubZones]);
    if (before.totalExtra < 2) break;

    const curTotalLen =
      drafts.reduce((s, z) => s + z.pack.result.totalLengthCm, 0) +
      stepDownSubZones.reduce((s, z) => s + z.pack.result.totalLengthCm, 0);
    const remainLenBudget = usableMaxCm - curTotalLen;
    if (remainLenBudget < 15) continue;

    // Hitung produksi dari semua zona LAIN selain `d`
    const otherProd = new Map<string, number>();
    for (const z of [...drafts, ...stepDownSubZones]) {
      if (z === d) continue;
      const factor = z.kOnTable * z.stacks * mult;
      for (const [id, uq] of z.unitQtyById.entries()) {
        otherProd.set(id, (otherProd.get(id) ?? 0) + uq * factor);
      }
    }

    const oldZoneFabric = d.pack.result.totalLengthCm * d.stacks;
    let bestSplit: {
      newStacks: number;
      subZone: ZoneDraft;
      newExtra: number;
      newFabric: number;
    } | null = null;

    const tryStacksList = [d.stacks - 1, d.stacks - 2].filter((s) => s >= 1);
    for (const sTry of tryStacksList) {
      const deficitById = new Map<string, number>();
      for (const it of d.items) {
        const uq = (d.unitQtyById.get(it.id) ?? 0) * d.kOnTable;
        const prodAtSTry = (otherProd.get(it.id) ?? 0) + uq * sTry * mult;
        const def = Math.max(0, it.qty - prodAtSTry);
        if (def > 0) deficitById.set(it.id, def);
      }
      if (deficitById.size === 0) continue;

      const maxSubStacks = Math.min(3, sTry);
      for (let subStacks = 1; subStacks <= maxSubStacks; subStacks++) {
        const subMap = new Map<string, number>();
        let totalSubPatterns = 0;
        for (const [id, def] of deficitById.entries()) {
          const q = Math.max(1, Math.ceil(def / (subStacks * mult)));
          subMap.set(id, q);
          totalSubPatterns += q;
        }
        // Batasi anak tangga bawah agar ringkas (<= 5 pola, 1–2 baris saja)
        if (totalSubPatterns > 5) continue;

        const subItems = d.items.filter((it) => (subMap.get(it.id) ?? 0) > 0);
        const subPack = packSingleZone(subItems, subMap, 1, !fastMode);
        if (
          subPack.result.unplacedItemIds.length > 0 ||
          subPack.result.totalLengthCm <= 0
        ) {
          continue;
        }
        if (subPack.result.totalLengthCm > remainLenBudget + 0.05) continue;

        const subLabels = Array.from(
          new Set(subItems.map((it) => getGroupLabel(it))),
        );
        const subZone: ZoneDraft = {
          label:
            subLabels.length === 1
              ? `Tangga Sisa (${subLabels[0]})`
              : `Tangga Sisa (${subLabels.join(" + ")})`,
          category: "sleeve",
          items: subItems,
          unitQtyById: subMap,
          totalDemand: subStacks,
          kOnTable: 1,
          stacks: subStacks,
          pack: subPack,
        };

        const origStacks = d.stacks;
        const beforeSplitEff = calcRawEfficiency([
          ...drafts,
          ...stepDownSubZones,
        ]);
        d.stacks = sTry;
        const afterList = [...drafts, ...stepDownSubZones, subZone];
        const after = calcBatchProduction(afterList);
        const afterSplitEff = calcRawEfficiency(afterList);
        d.stacks = origStacks;

        const newFabric =
          d.pack.result.totalLengthCm * sTry +
          subPack.result.totalLengthCm * subStacks;

        if (
          after.totalDeficit === 0 &&
          after.totalExtra < before.totalExtra &&
          newFabric <= oldZoneFabric + 0.05 &&
          afterSplitEff >= beforeSplitEff - 0.1
        ) {
          if (
            !bestSplit ||
            after.totalExtra < bestSplit.newExtra ||
            (after.totalExtra === bestSplit.newExtra &&
              newFabric < bestSplit.newFabric)
          ) {
            bestSplit = {
              newStacks: sTry,
              subZone,
              newExtra: after.totalExtra,
              newFabric,
            };
          }
        }
      }
    }

    if (bestSplit) {
      d.stacks = bestSplit.newStacks;
      stepDownSubZones.push(bestSplit.subZone);
      await yieldToUi();
    }
  }

  if (stepDownSubZones.length > 0) {
    drafts.push(...stepDownSubZones);
  }

  // 6d) Khusus Multi-Warna (>= 2 warna): pecah zona Badan besar (mis. 444 cm = 3 blok × 148 cm)
  // menjadi sub-zona anak tangga agar tiap warna bisa gelar pendek sesuai kebutuhannya
  // (memangkas sisa cadangan & meteran kain secara drastis tanpa menurunkan efisiensi 100%)!
  const distinctActiveColors = new Set(
    (colorDemands ?? [])
      .filter((r) =>
        Object.values(r.qtyBySize).some((v) => (Number(v) || 0) > 0),
      )
      .map(
        (r) =>
          `${(r.kodeProduk || "").trim().toUpperCase()}|${(r.warna || "").trim().toUpperCase()}`,
      ),
  );
  if (distinctActiveColors.size >= 2) {
    const gcd2 = (a: number, b: number): number => {
      let x = Math.abs(Math.round(a));
      let y = Math.abs(Math.round(b));
      while (y !== 0) {
        const t = y;
        y = x % y;
        x = t;
      }
      return Math.max(1, x);
    };

    const splitDrafts: ZoneDraft[] = [];
    for (const d of drafts) {
      // 6d-a) Pecah zona Lengan campuran (mis. Lengan XL + L, 97 cm) menjadi per ukuran
      // (Lengan XL 48.5 cm + Lengan L 48.5 cm, masing-masing 5 lengan = 100%) agar warna yang
      // tidak memesan ukuran tertentu (mis. PUTIH tidak pesan L) tidak ikut memotong lengannya!
      if (d.category === "sleeve") {
        const bySize = new Map<string, DesignItem[]>();
        let totalSl = 0;
        for (const it of d.items) {
          const q = (d.unitQtyById.get(it.id) ?? 0) * d.kOnTable;
          if (q <= 0) continue;
          totalSl += q;
          const sz = getGroupLabel(it);
          const list = bySize.get(sz) ?? [];
          list.push(it);
          bySize.set(sz, list);
        }
        const sizeHasMultipleColors = (() => {
          const owners = new Set<string>();
          for (const sz of bySize.keys()) {
            for (const row of colorDemands ?? []) {
              const rowPk = row.patternKey?.trim().toUpperCase();
              const matchedQty = Object.entries(row.qtyBySize).reduce(
                (s, [rsz, q]) => {
                  const key = rowPk
                    ? `${rowPk} ${rsz.trim().toUpperCase()}`
                    : rsz.trim().toUpperCase();
                  return key === sz ? s + (Number(q) || 0) : s;
                },
                0,
              );
              if (matchedQty > 0) {
                owners.add(
                  `${(row.kodeProduk || "").trim().toUpperCase()}|${(row.warna || "").trim().toUpperCase()}`,
                );
              }
            }
          }
          return owners.size >= 2;
        })();

        // Jika multi-warna dan ukuran-ukuran di dalam zona lengan ini dimiliki warna berbeda
        // (mis. L hanya PUTIH, XL hanya BIRU), WAJIB pecah per ukuran meski totalSl < 8
        // agar warna lain tidak ikut memotong ratusan lengan nyasar!
        if (bySize.size >= 2 && (totalSl >= 8 || sizeHasMultipleColors)) {
          // Jangan duplikasi zona lengan jika ukuran tsb sudah punya zona lengan tunggal sendiri
          // (mis. "Lengan Sisa (XL)") di daftar drafts!
          const existingSingleSizeSleeves = new Set<string>();
          for (const other of drafts) {
            if (other === d || other.category !== "sleeve") continue;
            const otherSizes = new Set(
              other.items
                .filter(
                  (it) =>
                    (other.unitQtyById.get(it.id) ?? 0) * other.kOnTable > 0,
                )
                .map((it) => getGroupLabel(it)),
            );
            if (otherSizes.size === 1) {
              for (const osz of otherSizes) existingSingleSizeSleeves.add(osz);
            }
          }

          const perSizeZones: ZoneDraft[] = [];
          let addedLen = 0;
          let allOk = true;
          for (const [sz, szItems] of bySize.entries()) {
            if (existingSingleSizeSleeves.has(sz)) continue;
            const szMap = new Map<string, number>();
            for (const it of szItems) szMap.set(it.id, 1);
            let slotsLeft = 5 - szItems.length;
            let idx = 0;
            while (slotsLeft > 0 && szItems.length > 0) {
              const pick = szItems[idx % szItems.length];
              szMap.set(pick.id, (szMap.get(pick.id) ?? 0) + 1);
              slotsLeft--;
              idx++;
            }
            const szPack = packSingleZone(szItems, szMap, 1, !fastMode);
            const minSleeveSplitEff = sizeHasMultipleColors ? 82.0 : 95.0;
            if (
              szPack.result.unplacedItemIds.length > 0 ||
              szPack.result.totalLengthCm <= 0 ||
              szPack.result.efficiencyPercent < minSleeveSplitEff
            ) {
              allOk = false;
              break;
            }
            addedLen += szPack.result.totalLengthCm;
            perSizeZones.push({
              ...d,
              label: `Lengan ${sz}`,
              items: szItems,
              unitQtyById: szMap,
              kOnTable: 1,
              totalDemand: d.stacks,
              pack: szPack,
            });
          }
          const curTotalLen = drafts.reduce(
            (s, z) => s + z.pack.result.totalLengthCm,
            0,
          );
          const nextTotalLen =
            curTotalLen - d.pack.result.totalLengthCm + addedLen;
          if (allOk && nextTotalLen <= usableMaxCm + 0.5) {
            splitDrafts.push(...perSizeZones);
            continue;
          }
        }
        splitDrafts.push(d);
        continue;
      }

      // 6d-b) Pecah zona Badan campuran (mis. Badan XL + L) per ukuran bila warna-warna
      // tidak memesan ukuran yang sama (mis. PUTIH hanya minta L, BIRU hanya minta XL),
      // agar tiap warna hanya memotong badan ukuran yang benar-benar dipesannya (0 terbuang)!
      if (d.category === "body") {
        const bodyBySize = new Map<string, DesignItem[]>();
        for (const it of d.items) {
          const q = (d.unitQtyById.get(it.id) ?? 0) * d.kOnTable;
          if (q <= 0) continue;
          const sz = getGroupLabel(it);
          const list = bodyBySize.get(sz) ?? [];
          list.push(it);
          bodyBySize.set(sz, list);
        }

        if (bodyBySize.size >= 2) {
          // Cek apakah profil warna antar ukuran di zona ini berbeda
          const colorQtyByColorKey = new Map<string, Record<string, number>>();
          for (const row of colorDemands ?? []) {
            const cKey = `${(row.kodeProduk || "").trim().toUpperCase()}|${(row.warna || "").trim().toUpperCase()}`;
            const cur = colorQtyByColorKey.get(cKey) ?? {};
            const rowPk = row.patternKey?.trim().toUpperCase();
            for (const [sz, q] of Object.entries(row.qtyBySize)) {
              const n = Math.max(0, Math.round(Number(q) || 0));
              const normSz = rowPk
                ? `${rowPk} ${sz.trim().toUpperCase()}`
                : sz.trim().toUpperCase();
              if (n > 0) cur[normSz] = (cur[normSz] ?? 0) + n;
            }
            if (Object.values(cur).some((v) => v > 0)) {
              colorQtyByColorKey.set(cKey, cur);
            }
          }
          const sizeColorSigs = new Set<string>();
          for (const sz of bodyBySize.keys()) {
            const owners = Array.from(colorQtyByColorKey.entries())
              .filter(([, qMap]) => (qMap[sz] ?? 0) > 0)
              .map(([cKey]) => cKey)
              .sort()
              .join(",");
            sizeColorSigs.add(owners);
          }

          if (sizeColorSigs.size >= 2) {
            const perSizeBodyZones: ZoneDraft[] = [];
            let addedLen = 0;
            let allOk = true;
            for (const [sz, szItems] of bodyBySize.entries()) {
              const szMap = new Map<string, number>();
              for (const it of szItems) {
                const uq = (d.unitQtyById.get(it.id) ?? 0) * d.kOnTable;
                if (uq > 0) szMap.set(it.id, uq);
              }
              const szPack = packSingleZone(szItems, szMap, 1, !fastMode);
              if (
                szPack.result.unplacedItemIds.length > 0 ||
                szPack.result.totalLengthCm <= 0 ||
                szPack.result.efficiencyPercent < 90.0
              ) {
                allOk = false;
                break;
              }
              addedLen += szPack.result.totalLengthCm;
              perSizeBodyZones.push({
                ...d,
                label: `Badan ${sz}`,
                items: szItems,
                unitQtyById: szMap,
                kOnTable: 1,
                totalDemand: d.stacks,
                pack: szPack,
              });
            }
            const curTotalLen = drafts.reduce(
              (s, z) => s + z.pack.result.totalLengthCm,
              0,
            );
            const nextTotalLen =
              curTotalLen - d.pack.result.totalLengthCm + addedLen;
            if (allOk && nextTotalLen <= usableMaxCm + 0.5) {
              splitDrafts.push(...perSizeBodyZones);
              continue;
            }
          }
        }
      }

      if (d.category !== "body" || d.pack.result.totalLengthCm < 240) {
        splitDrafts.push(d);
        continue;
      }
      const flatVals = Array.from(d.unitQtyById.values())
        .map((q) => q * d.kOnTable)
        .filter((q) => q > 0);
      if (flatVals.length === 0) {
        splitDrafts.push(d);
        continue;
      }
      const blockCount = flatVals.reduce((acc, n) => gcd2(acc, n), flatVals[0]);
      if (blockCount < 2 || blockCount > 4) {
        splitDrafts.push(d);
        continue;
      }

      const unitMap = new Map<string, number>();
      for (const [id, q] of d.unitQtyById.entries()) {
        const uq = Math.round((q * d.kOnTable) / blockCount);
        if (uq > 0) unitMap.set(id, uq);
      }
      const unitPack = packSingleZone(d.items, unitMap, 1, !fastMode);
      const curTotalLen = drafts.reduce(
        (s, z) => s + z.pack.result.totalLengthCm,
        0,
      );
      const nextTotalLen =
        curTotalLen -
        d.pack.result.totalLengthCm +
        unitPack.result.totalLengthCm * blockCount;

      if (
        unitPack.result.unplacedItemIds.length === 0 &&
        unitPack.result.totalLengthCm > 0 &&
        nextTotalLen <= usableMaxCm + 0.5 &&
        unitPack.result.efficiencyPercent >=
          d.pack.result.efficiencyPercent - 1.0
      ) {
        for (let b = 0; b < blockCount; b++) {
          splitDrafts.push({
            ...d,
            label: `${d.label} #${b + 1}`,
            unitQtyById: new Map(unitMap),
            kOnTable: 1,
            totalDemand: d.stacks,
            pack: unitPack,
          });
        }
      } else {
        splitDrafts.push(d);
      }
    }
    drafts.length = 0;
    drafts.push(...splitDrafts);
  }

  // 7) URUTKAN ZONA:
  // - Single-warna: Tumpukan terbanyak -> terkecil (bentuk tangga standar).
  // - Multi-warna (>= 2 warna): Kelompokkan zona milik warna yang sama agar bersebelahan
  //   (Zona bersama dulu, lalu Warna 1 [Badan -> Lengan], lalu Warna 2 [Badan -> Lengan], dst.)
  //   supaya tukang gelar tidak perlu melompati zona warna lain!
  if (distinctActiveColors.size >= 2) {
    const colorDemandsAgg = new Map<
      string,
      { totalQty: number; sizes: Set<string> }
    >();
    for (const row of colorDemands ?? []) {
      const cKey = `${(row.kodeProduk || "").trim().toUpperCase()}|${(row.warna || "").trim().toUpperCase()}`;
      const rowPk = row.patternKey?.trim().toUpperCase();
      let entry = colorDemandsAgg.get(cKey);
      for (const [sz, q] of Object.entries(row.qtyBySize)) {
        const n = Math.max(0, Math.round(Number(q) || 0));
        if (n <= 0) continue;
        if (!entry) {
          entry = { totalQty: 0, sizes: new Set() };
          colorDemandsAgg.set(cKey, entry);
        }
        entry.totalQty += n;
        entry.sizes.add(
          rowPk
            ? `${rowPk} ${sz.trim().toUpperCase()}`
            : sz.trim().toUpperCase(),
        );
      }
    }
    const orderedColors = Array.from(colorDemandsAgg.entries())
      .sort((a, b) => b[1].totalQty - a[1].totalQty)
      .map(([cKey]) => cKey);
    const colorRankMap = new Map<string, number>(
      orderedColors.map((cKey, idx) => [cKey, idx + 1]),
    );

    const getZoneColorGroupRank = (z: ZoneDraft): number => {
      const zSizes = new Set(z.items.map((it) => getGroupLabel(it)));
      const owners: string[] = [];
      for (const [cKey, info] of colorDemandsAgg.entries()) {
        for (const sz of zSizes) {
          if (info.sizes.has(sz)) {
            owners.push(cKey);
            break;
          }
        }
      }
      if (owners.length === 1) {
        return colorRankMap.get(owners[0]) ?? 99;
      }
      // Zona bersama (>= 2 warna) di posisi paling atas (0)
      return 0;
    };

    drafts.sort(
      (a, b) =>
        getZoneColorGroupRank(a) - getZoneColorGroupRank(b) ||
        (a.category === "body" ? 0 : 1) - (b.category === "body" ? 0 : 1) ||
        b.stacks - a.stacks ||
        b.pack.result.totalLengthCm - a.pack.result.totalLengthCm,
    );
  } else {
    drafts.sort(
      (a, b) =>
        b.stacks - a.stacks ||
        (a.category === "body" ? 0 : 1) - (b.category === "body" ? 0 : 1) ||
        b.pack.result.totalLengthCm - a.pack.result.totalLengthCm,
    );
  }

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
    // Untuk single-warna, pastikan urutan di dalam batch tetap terbanyak -> terkecil;
    // untuk multi-warna, pertahankan urutan kelompok warna dari Step 7.
    if (distinctActiveColors.size < 2) {
      group.sort(
        (a, b) =>
          b.stacks - a.stacks ||
          (a.category === "body" ? 0 : 1) - (b.category === "body" ? 0 : 1) ||
          b.pack.result.totalLengthCm - a.pack.result.totalLengthCm,
      );
    }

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
        producedByItem.set(
          id,
          (producedByItem.get(id) ?? 0) + uq * layerFactor,
        );
      }
    }

    const batchItemIds = new Set(producedByItem.keys());
    const batchItems = enabledItems.filter((it) => batchItemIds.has(it.id));
    const itemsBySize = new Map<string, DesignItem[]>();
    const poolMap = new Map<
      string,
      { items: DesignItem[]; prod: number; tgt: number }
    >();
    let bagianJadi = 0;
    let targetBagian = 0;
    let sisaBagian = 0;
    const sisaByKey = new Map<string, number>();

    for (const it of batchItems) {
      const prod = producedByItem.get(it.id) ?? 0;
      const tgt = it.qty;
      bagianJadi += prod;
      targetBagian += tgt;

      const sz = getGroupLabel(it);
      const list = itemsBySize.get(sz) ?? [];
      list.push(it);
      itemsBySize.set(sz, list);

      const pKey = getProductionPoolKey(it);
      const entry = poolMap.get(pKey);
      if (entry) {
        entry.items.push(it);
        entry.prod += prod;
        entry.tgt += tgt;
      } else {
        poolMap.set(pKey, { items: [it], prod, tgt });
      }
    }

    for (const entry of poolMap.values()) {
      const extra = Math.max(0, entry.prod - entry.tgt);
      sisaBagian += extra;
      if (extra > 0) {
        const rep = entry.items[0];
        const sz = getGroupLabel(rep);
        const splits = splitPoolExcessByOriginalPart(
          entry.items,
          extra,
          producedByItem,
        );
        for (const sp of splits) {
          const key = `${sz} ${sp.label}`;
          sisaByKey.set(key, (sisaByKey.get(key) ?? 0) + sp.count);
        }
      }
    }

    let pcsJadi = 0;
    const pcsPerSize: string[] = [];
    for (const [sz, list] of itemsBySize.entries()) {
      // Kelompokkan per pool (badan tetap per item, lengan identik kanan/kiri digabung)
      const sizePools = new Map<string, { count: number; prod: number }>();
      for (const it of list) {
        const pKey = getProductionPoolKey(it);
        const cur = sizePools.get(pKey);
        const p = producedByItem.get(it.id) ?? 0;
        if (cur) {
          cur.count += 1;
          cur.prod += p;
        } else {
          sizePools.set(pKey, { count: 1, prod: p });
        }
      }
      const minProd = Math.min(
        ...Array.from(sizePools.values()).map((sp) =>
          Math.floor(sp.prod / sp.count),
        ),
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

    let totalLengthCm = Number((curY + topM).toFixed(2));
    const totalFilmArea = config.rollWidthCm * totalLengthCm;
    let efficiencyPercent =
      totalFilmArea > 0
        ? Number(
            Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1),
          )
        : 0;
    let maxStacks = Math.max(1, ...zones.map((z) => z.stacks));
    let spreadingSteps = buildSpreadingSteps(zones);
    let finalBatchFabricCm = Number(totalZoneFabricCm.toFixed(2));

    if (colorDemands && colorDemands.length > 0) {
      const colorPlan = computeSteppedColorPlan(
        group,
        zones,
        batchItems,
        colorDemands,
        mult,
      );
      if (colorPlan) {
        productionReport.byColor = colorPlan.byColor;
        finalBatchFabricCm = colorPlan.updatedTotalFabricCm;
        maxStacks = colorPlan.updatedMaxStacks;

        // Buang zona yang tidak terpakai warna mana pun (0 glr) dan urutkan ulang
        // berdasarkan jumlah gelaran AKTUAL (terbanyak di 0 cm -> terkecil di y_max)
        // agar semua gelaran selalu rata dari titik pangkal 0 cm tanpa zona kosong!
        const activePairs: Array<{ z: MarkerZone; d: ZoneDraft }> = [];
        for (let zi = 0; zi < zones.length; zi++) {
          const z = zones[zi];
          if (z.colorStacks && z.colorStacks.length > 0 && z.stacks > 0) {
            activePairs.push({ z, d: group[zi] });
          }
        }
        if (activePairs.length > 0) {
          // Kelompokkan zona milik warna yang sama agar SELALU bersebelahan
          // (tidak terpotong/terjepit warna lain seperti BIRU Z1 + PUTIH Z2–3 + BIRU Z4–5!),
          // zona bersama (>= 2 warna) di paling atas (0 cm), dan di dalam setiap kelompok
          // urutkan dari gelaran terbanyak -> terkecil (tangga rapi).
          const maxStacksByOwner = new Map<string, number>();
          for (const { z } of activePairs) {
            const cs = z.colorStacks ?? [];
            if (cs.length === 1) {
              const owner = cs[0].warna;
              maxStacksByOwner.set(
                owner,
                Math.max(maxStacksByOwner.get(owner) ?? 0, z.stacks),
              );
            }
          }
          const ownerOrder = Array.from(maxStacksByOwner.entries())
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([w]) => w);
          const ownerRank = new Map<string, number>(
            ownerOrder.map((w, idx) => [w, idx + 1]),
          );
          const getPairOwnerRank = (z: MarkerZone): number => {
            const cs = z.colorStacks ?? [];
            if (cs.length === 1) return ownerRank.get(cs[0].warna) ?? 99;
            return 0; // Zona bersama lintas warna selalu di posisi paling atas (0 cm)
          };

          activePairs.sort(
            (a, b) =>
              getPairOwnerRank(a.z) - getPairOwnerRank(b.z) ||
              b.z.stacks - a.z.stacks ||
              (a.z.category === "body" ? 0 : 1) -
                (b.z.category === "body" ? 0 : 1) ||
              b.z.lengthCm - a.z.lengthCm,
          );

          // Gabungkan zona Badan bersebelahan yang memiliki warna & jumlah gelaran SAMA PERSIS
          // (mis. 2 zona Badan M masing-masing 9 glr) menjadi 1 zona 2-baris agar otomatis ADU BAHU!
          const colorStacksSig = (z: MarkerZone): string =>
            (z.colorStacks ?? [])
              .map((cs) => `${cs.warna}:${cs.stacks}`)
              .sort()
              .join("|");

          let mergedAnyBodyPair = false;
          const coalescedPairs: Array<{ z: MarkerZone; d: ZoneDraft }> = [];
          for (let i = 0; i < activePairs.length; ) {
            const cur = activePairs[i];
            if (cur.z.category === "body") {
              const sig = colorStacksSig(cur.z);
              let j = i + 1;
              while (
                j < activePairs.length &&
                activePairs[j].z.category === "body" &&
                colorStacksSig(activePairs[j].z) === sig
              ) {
                j++;
              }
              if (j - i >= 2) {
                const run = activePairs.slice(i, j);
                const mergedItems: DesignItem[] = [];
                const seenItemIds = new Set<string>();
                const mergedQty = new Map<string, number>();
                let sumLen = 0;
                for (const r of run) {
                  sumLen += r.d.pack.result.totalLengthCm;
                  for (const it of r.d.items) {
                    if (!seenItemIds.has(it.id)) {
                      seenItemIds.add(it.id);
                      mergedItems.push(it);
                    }
                    const q = (r.d.unitQtyById.get(it.id) ?? 0) * r.d.kOnTable;
                    if (q > 0) {
                      mergedQty.set(it.id, (mergedQty.get(it.id) ?? 0) + q);
                    }
                  }
                }
                const mergedPack = packSingleZone(
                  mergedItems,
                  mergedQty,
                  1,
                  !fastMode,
                );
                if (
                  mergedPack.result.unplacedItemIds.length === 0 &&
                  mergedPack.result.totalLengthCm > 0 &&
                  mergedPack.result.totalLengthCm <= sumLen + 0.05
                ) {
                  const newLen = mergedPack.result.totalLengthCm;
                  const savedLen = Math.max(0, sumLen - newLen);
                  const newZoneFabric = Number(
                    (newLen * cur.z.stacks).toFixed(2),
                  );
                  const sizeLabels = Array.from(
                    new Set(mergedItems.map((it) => getGroupLabel(it))),
                  );
                  const mergedLabel =
                    sizeLabels.length === 1
                      ? `Badan ${sizeLabels[0]}`
                      : `Badan (${sizeLabels.join(" + ")})`;

                  // Kurangi pemakaian kain warna terkait sesuai penghematan adu bahu
                  if (savedLen > 0.001 && productionReport.byColor) {
                    for (const cs of cur.z.colorStacks ?? []) {
                      const cRep = productionReport.byColor.find(
                        (c) => c.warna === cs.warna,
                      );
                      if (cRep) {
                        cRep.totalFabricCm = Number(
                          Math.max(
                            0,
                            cRep.totalFabricCm - savedLen * cs.stacks,
                          ).toFixed(2),
                        );
                      }
                    }
                    finalBatchFabricCm = Number(
                      Math.max(
                        0,
                        finalBatchFabricCm - savedLen * cur.z.stacks,
                      ).toFixed(2),
                    );
                  }

                  coalescedPairs.push({
                    z: {
                      ...cur.z,
                      label: mergedLabel,
                      lengthCm: newLen,
                      efficiencyPercent: mergedPack.result.efficiencyPercent,
                      zoneFabricCm: newZoneFabric,
                    },
                    d: {
                      ...cur.d,
                      label: mergedLabel,
                      items: mergedItems,
                      unitQtyById: mergedQty,
                      kOnTable: 1,
                      pack: mergedPack,
                    },
                  });
                  mergedAnyBodyPair = true;
                  i = j;
                  continue;
                }
              }
            }
            coalescedPairs.push(cur);
            i++;
          }

          if (mergedAnyBodyPair) {
            activePairs.length = 0;
            activePairs.push(...coalescedPairs);
          }

          const needsRepack =
            mergedAnyBodyPair ||
            activePairs.length !== zones.length ||
            activePairs.some((p, idx) => p.z !== zones[idx]);

          if (needsRepack) {
            zones.length = 0;
            mergedPlaced.length = 0;
            curY = topM;
            totalArtworkArea = 0;
            totalPatternsOnTable = 0;

            for (let zi = 0; zi < activePairs.length; zi++) {
              const { z, d } = activePairs[zi];
              const zLen = d.pack.result.totalLengthCm;
              z.zoneIndex = zi + 1;
              z.yStartCm = Number(curY.toFixed(2));
              z.yEndCm = Number((curY + zLen).toFixed(2));
              z.lengthCm = zLen;
              zones.push(z);

              for (const p of d.pack.result.placedItems) {
                mergedPlaced.push({
                  ...p,
                  instanceId: `z${zi + 1}_${p.instanceId}`,
                  sheetIndex: 0,
                  yCm: Number((p.yCm + curY).toFixed(3)),
                });
                totalArtworkArea += p.wCm * p.hCm;
              }
              totalPatternsOnTable += Array.from(d.unitQtyById.values()).reduce(
                (s, q) => s + q * d.kOnTable,
                0,
              );
              curY += zLen;
            }

            totalLengthCm = Number((curY + topM).toFixed(2));
            const newFilmArea = config.rollWidthCm * totalLengthCm;
            efficiencyPercent =
              newFilmArea > 0
                ? Number(
                    Math.min(
                      100,
                      (totalArtworkArea / newFilmArea) * 100,
                    ).toFixed(1),
                  )
                : 0;
          }
        }

        // Bangun urutan gelar yang JUJUR & MUDAH DIBACA operator:
        // Kelompokkan per warna menurut posisi zona fisik (0 cm -> y_max),
        // tampilkan panjang potong kain aktual (× length cm) serta rentang zona di kertas.
        const colorNamesOrdered: string[] = [];
        const colorSeen = new Set<string>();
        for (const z of zones) {
          for (const cs of z.colorStacks ?? []) {
            if (!colorSeen.has(cs.warna)) {
              colorSeen.add(cs.warna);
              colorNamesOrdered.push(cs.warna);
            }
          }
        }

        const totalStacksByColor = new Map<string, number>();
        for (const c of colorPlan.byColor) {
          totalStacksByColor.set(c.warna, c.totalGelaran);
        }

        const collectedSteps: Array<{
          yA: number;
          cutLen: number;
          warna: string;
          text: string;
        }> = [];
        for (const warna of colorNamesOrdered) {
          const stByZ = zones.map(
            (z) =>
              (z.colorStacks ?? []).find((cs) => cs.warna === warna)?.stacks ??
              0,
          );
          const activeIdxs = stByZ
            .map((st, idx) => ({ st, idx }))
            .filter((x) => x.st > 0);
          if (activeIdxs.length === 0) continue;

          // Pisahkan ke segmen zona bersebelahan (contiguous runs)
          const runs: Array<{ startZ: number; endZ: number }> = [];
          let rStart = activeIdxs[0].idx;
          let rEnd = rStart;
          for (let k = 1; k < activeIdxs.length; k++) {
            if (activeIdxs[k].idx === rEnd + 1) {
              rEnd = activeIdxs[k].idx;
            } else {
              runs.push({ startZ: rStart, endZ: rEnd });
              rStart = activeIdxs[k].idx;
              rEnd = rStart;
            }
          }
          runs.push({ startZ: rStart, endZ: rEnd });

          for (const { startZ, endZ } of runs) {
            // Peel horizontal layers dari terpanjang (Bawah) -> terpendek (Atas)
            // hanya pada zona di dalam segmen warna ini
            const rem = stByZ.map((v, idx) =>
              idx >= startZ && idx <= endZ ? v : 0,
            );
            const runSteps: Array<{ add: number; a: number; b: number }> = [];
            let guard = 0;
            while (guard++ < 30) {
              let bestStart = -1;
              let bestEnd = -1;
              let curS = -1;
              for (let i = startZ; i <= endZ; i++) {
                if (rem[i] > 0) {
                  if (curS === -1) curS = i;
                  if (bestStart === -1 || i - curS > bestEnd - bestStart) {
                    bestStart = curS;
                    bestEnd = i;
                  }
                } else {
                  curS = -1;
                }
              }
              if (bestStart === -1) break;
              let take = Infinity;
              for (let i = bestStart; i <= bestEnd; i++) {
                if (rem[i] < take) take = rem[i];
              }
              if (!Number.isFinite(take) || take <= 0) break;
              for (let i = bestStart; i <= bestEnd; i++) rem[i] -= take;
              runSteps.push({ add: take, a: bestStart, b: bestEnd });
            }

            runSteps.forEach((s, idx) => {
              const isFirst = idx === 0;
              const isLast = idx === runSteps.length - 1;
              const posLabel =
                runSteps.length === 1
                  ? ""
                  : isFirst
                    ? "Bawah: "
                    : isLast
                      ? "Atas: "
                      : "Tengah: ";
              const action = isFirst ? `Gelar ${s.add} glr` : `+${s.add} glr`;
              const yA = zones[s.a].yStartCm;
              const yB = zones[s.b].yEndCm;
              const cutLen = yB - yA;
              const zLabel =
                s.a === s.b ? `Zona ${s.a + 1}` : `Zona ${s.a + 1}–${s.b + 1}`;
              collectedSteps.push({
                yA,
                cutLen,
                warna,
                text: `[${warna}] ${posLabel}${action} × ${cutLen.toFixed(1)} cm (${yA.toFixed(1)}–${yB.toFixed(1)} cm · ${zLabel})`,
              });
            });
          }
        }
        // Urutkan berdasarkan posisi start (yA ASC), lalu panjang kain tujuan (cutLen DESC: terpanjang -> terpendek),
        // dan saat panjang sama, dahulukan warna dengan total gelaran lebih kecil (mis. KP 6+1 sebelum KB 9+1 -> 3, 1, 4, 2).
        collectedSteps.sort((a, b) =>
          Math.abs(a.yA - b.yA) > 0.05
            ? a.yA - b.yA
            : Math.abs(b.cutLen - a.cutLen) > 0.05
              ? b.cutLen - a.cutLen
              : (totalStacksByColor.get(a.warna) ?? 0) -
                  (totalStacksByColor.get(b.warna) ?? 0) ||
                a.warna.localeCompare(b.warna),
        );
        spreadingSteps = collectedSteps.map((s) => s.text);

        // Recalculate total fabric from active zones only
        finalBatchFabricCm = Number(
          zones.reduce((s, z) => s + z.zoneFabricCm, 0).toFixed(2),
        );
        maxStacks = Math.max(1, ...zones.map((z) => z.stacks));

        const totalPcsAllColors = colorPlan.byColor.reduce(
          (s, c) => s + c.pcsJadi,
          0,
        );
        const totalSisaAllColors = colorPlan.byColor.reduce(
          (s, c) => s + c.sisaBagian,
          0,
        );
        productionReport.pcsJadi = totalPcsAllColors;
        productionReport.sisaBagian = totalSisaAllColors;
        productionReport.bagianJadi =
          productionReport.targetBagian + totalSisaAllColors;
        const pcsBySizeAgg = new Map<string, number>();
        for (const c of colorPlan.byColor) {
          for (const ps of c.pcsPerSize) {
            const m = ps.match(/^([^:]+):\s*(\d+)$/);
            if (!m) continue;
            const sz = m[1].trim().toUpperCase();
            pcsBySizeAgg.set(sz, (pcsBySizeAgg.get(sz) ?? 0) + Number(m[2]));
          }
        }
        if (pcsBySizeAgg.size > 0) {
          productionReport.pcsPerSize = Array.from(pcsBySizeAgg.entries()).map(
            ([sz, cnt]) => `${sz}: ${cnt}`,
          );
        }
        const colorSisaLines: string[] = [];
        for (const c of colorPlan.byColor) {
          for (const cp of c.cadanganPcsDetail) {
            colorSisaLines.push(`[${c.warna}] Cadangan ${cp}`);
          }
          for (const sl of c.sisaLepasDetail) {
            colorSisaLines.push(`[${c.warna}] ${sl}`);
          }
        }
        if (colorSisaLines.length > 0) {
          productionReport.sisaDetail = colorSisaLines;
        }
      }
    }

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
      totalFabricCm: finalBatchFabricCm,
      summaryText: `${zones.length} Zona Bertingkat (maks ${maxStacks} gelaran / ${maxStacks * mult} lapis) · Total kain ${(finalBatchFabricCm / 100).toFixed(2)} m`,
      splitItems: splitNames,
      zones,
      spreadingSteps,
      productionReport,
      result: mergedResult,
    });
  }

  // 9) Saran Penambahan Ukuran Otomatis jika efisiensi < 100% atau ada zona renggang (< 97%)
  if (!skipSuggestion && batches.length > 0) {
    const primary = batches[0];
    const minZoneEff = primary.zones?.length
      ? Math.min(...primary.zones.map((z) => z.efficiencyPercent))
      : primary.result.efficiencyPercent;
    const needsBoost =
      primary.result.efficiencyPercent < 99.95 ||
      (distinctActiveColors.size < 2 && minZoneEff < 97.0);

    if (needsBoost) {
      const sizeLabels = Array.from(
        new Set(enabledItems.map((it) => getGroupLabel(it))),
      );
      const sizeWidth = new Map<string, number>();
      for (const it of enabledItems) {
        const sz = getGroupLabel(it);
        if (classifyPart(it) === "body") {
          sizeWidth.set(sz, Math.max(sizeWidth.get(sz) ?? 0, it.targetCm.w));
        }
      }
      sizeLabels.sort(
        (a, b) => (sizeWidth.get(a) ?? 999) - (sizeWidth.get(b) ?? 999),
      );

      const deltas = [2, 4, 6, 8, 10, 12, 16, 20];
      let bestFast: {
        sz: string;
        delta: number;
        trialItems: DesignItem[];
        eff: number;
        minZEff: number;
      } | null = null;

      let probes = 0;
      for (const sz of sizeLabels) {
        for (const delta of deltas) {
          if (probes++ >= 12) break;
          const trialItems = enabledItems.map((it) =>
            getGroupLabel(it) === sz ? { ...it, qty: it.qty + delta } : it,
          );
          const trialRes = await planSteppedZonesTubular(
            trialItems,
            foldPairs,
            allLookupItemsById,
            config,
            {
              minLengthCm,
              maxLengthCm,
              allowSplit2,
              tubularMode,
              skipSuggestion: true,
              fastMode: true,
            },
          );
          const tbFast = trialRes.plan.batches[0];
          if (!tbFast) continue;
          const fEff = tbFast.result.efficiencyPercent;
          const fMinZ = tbFast.zones?.length
            ? Math.min(...tbFast.zones.map((z) => z.efficiencyPercent))
            : fEff;
          if (
            fEff < primary.result.efficiencyPercent + 0.5 &&
            fMinZ < minZoneEff + 6.0 &&
            !(fEff >= 99.95 && fMinZ >= 97.0)
          ) {
            continue;
          }

          const isFull100 = fEff >= 99.95 && fMinZ >= 97.0;
          const prevFull100 =
            bestFast !== null &&
            bestFast.eff >= 99.95 &&
            bestFast.minZEff >= 97.0;

          if (
            !bestFast ||
            (isFull100 && !prevFull100) ||
            (isFull100 === prevFull100 &&
              (delta < bestFast.delta ||
                (delta === bestFast.delta && fEff > bestFast.eff)))
          ) {
            bestFast = { sz, delta, trialItems, eff: fEff, minZEff: fMinZ };
          }
          if (isFull100) break;
        }
        if (probes >= 12) break;
      }

      // Verifikasi HANYA 1 kandidat terbaik dengan mode penuh (`fastMode: false`) agar cepat
      // dan angka yang disarankan 100% IDENTIK saat user klik "Terapkan Saran"!
      if (bestFast) {
        const verifiedRes = await planSteppedZonesTubular(
          bestFast.trialItems,
          foldPairs,
          allLookupItemsById,
          config,
          {
            minLengthCm,
            maxLengthCm,
            allowSplit2,
            tubularMode,
            skipSuggestion: true,
            fastMode: false,
          },
        );
        const tb = verifiedRes.plan.batches[0];
        if (tb) {
          const tEff = tb.result.efficiencyPercent;
          const tMinZ = tb.zones?.length
            ? Math.min(...tb.zones.map((z) => z.efficiencyPercent))
            : tEff;
          const improves =
            (tEff >= 99.95 && tMinZ >= 97.0) ||
            tEff >= primary.result.efficiencyPercent + 0.5 ||
            tMinZ >= minZoneEff + 6.0;
          if (improves) {
            primary.efficiencySuggestion = {
              currentEfficiency: primary.result.efficiencyPercent,
              targetEfficiency: tEff,
              additions: [{ ukuran: bestFast.sz, tambah: bestFast.delta }],
              summaryText: `Tambah ${bestFast.sz} +${bestFast.delta} pcs → Efisiensi ${tEff.toFixed(1)}% (${tb.lengthCm.toFixed(1)} cm · ${(tb.totalFabricCm / 100).toFixed(2)} m kain)`,
              projectedTotalFabricMeter: Number(
                (tb.totalFabricCm / 100).toFixed(2),
              ),
              projectedLengthCm: tb.lengthCm,
            };
          }
        }
      }
    }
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
