import { compactTubularTrueShape } from "@/lib/tubularCompactor";
import { type FoldPair, packTubularRowBlocks } from "@/lib/tubularRowPacker";
import type {
  ColorDemandRow,
  ColorProductionBreakdown,
  DesignItem,
  GangSheetConfig,
  MarkerBatch,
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
  "FRONT",
  "BACK",
  "BODY",
];
const POOLABLE_LABEL_KEYWORDS = [
  "LENGAN",
  "SLEEVE",
  "MANSET",
  "KUPLUK",
  "HOOD",
  "SAKU",
  "POCKET",
  "KERAH",
  "COLLAR",
  "RIB",
];

function classifyPart(item: DesignItem): "body" | "sleeve" {
  if (item.partLabel && item.partLabel.trim().length > 0) {
    const upper = item.partLabel.trim().toUpperCase();
    if (BODY_LABEL_KEYWORDS.some((kw) => upper.includes(kw))) return "body";
    if (POOLABLE_LABEL_KEYWORDS.some((kw) => upper.includes(kw))) {
      return "sleeve";
    }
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
  const bucketW = Math.round(item.targetCm.w / 2) * 2;
  const fallback = `${bucketW}cm`;
  return pk ? `${pk} ${fallback}` : fallback;
}

function getPartDisplayName(item: DesignItem): string {
  if (item.partLabel && item.partLabel.trim().length > 0) {
    return item.partLabel.trim().replace(/\s+/g, " ");
  }
  return classifyPart(item) === "body" ? "Badan" : "Lengan";
}

function stripDirectionSuffix(label: string): string {
  return label
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ")
    .replace(/\s+(KIRI|KANAN|LEFT|RIGHT|L|R)$/i, "")
    .trim();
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

function buildComplementSpreadingSteps(
  zones: MarkerZone[],
  hasColor: boolean,
): string[] {
  if (zones.length === 0) return [];
  const totalZ = zones.length;
  const formatRange = (startIdx: number, endIdx: number): string =>
    startIdx === endIdx
      ? `Zona ${zones[startIdx].zoneIndex}`
      : `Zona ${zones[startIdx].zoneIndex}–${zones[endIdx].zoneIndex}`;

  if (hasColor) {
    const colorOrder: string[] = [];
    const seen = new Set<string>();
    for (const z of zones) {
      for (const cs of z.colorStacks ?? []) {
        if (!seen.has(cs.warna)) {
          seen.add(cs.warna);
          colorOrder.push(cs.warna);
        }
      }
    }

    interface StepRec {
      warna: string;
      tierIdx: number;
      isFirstForColor: boolean;
      isLastForColor: boolean;
      delta: number;
      yA: number;
      yB: number;
      cutLen: number;
      rangeText: string;
    }

    const rawSteps: StepRec[] = [];
    const totalStacksByColor = new Map<string, number>();

    for (const warna of colorOrder) {
      const rem = zones.map(
        (z) => z.colorStacks?.find((cs) => cs.warna === warna)?.stacks ?? 0,
      );
      totalStacksByColor.set(
        warna,
        rem.reduce((mx, v) => Math.max(mx, v), 0),
      );
      const colorTiers: Array<{
        startIdx: number;
        endIdx: number;
        delta: number;
      }> = [];
      let safety = 0;
      while (rem.some((r) => r > 0) && safety < 64) {
        safety++;
        let bestStart = -1;
        let bestEnd = -1;
        let curS = -1;
        for (let i = 0; i < totalZ; i++) {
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
        let minS = Infinity;
        for (let i = bestStart; i <= bestEnd; i++) {
          if (rem[i] < minS) minS = rem[i];
        }
        if (!Number.isFinite(minS) || minS <= 0) break;
        colorTiers.push({ startIdx: bestStart, endIdx: bestEnd, delta: minS });
        for (let i = bestStart; i <= bestEnd; i++) {
          rem[i] -= minS;
        }
      }

      colorTiers.forEach((tier, tIdx) => {
        const yA = zones[tier.startIdx].yStartCm;
        const yB = zones[tier.endIdx].yEndCm;
        const cutLen = Number((yB - yA).toFixed(1));
        rawSteps.push({
          warna,
          tierIdx: tIdx,
          isFirstForColor: tIdx === 0,
          isLastForColor: tIdx === colorTiers.length - 1,
          delta: tier.delta,
          yA,
          yB,
          cutLen,
          rangeText: formatRange(tier.startIdx, tier.endIdx),
        });
      });
    }

    rawSteps.sort((a, b) => {
      if (Math.abs(a.yA - b.yA) > 0.05) return a.yA - b.yA;
      if (Math.abs(b.cutLen - a.cutLen) > 0.05) return b.cutLen - a.cutLen;
      const totA = totalStacksByColor.get(a.warna) ?? 0;
      const totB = totalStacksByColor.get(b.warna) ?? 0;
      if (totA !== totB) return totA - totB;
      return a.warna.localeCompare(b.warna);
    });

    return rawSteps.map((s) => {
      const posLabel =
        s.isFirstForColor && s.isLastForColor
          ? ""
          : s.isFirstForColor
            ? "Bawah: "
            : s.isLastForColor
              ? "Atas: "
              : "Tengah: ";
      const prefix = s.isFirstForColor
        ? `Gelar ${s.delta} glr`
        : `+${s.delta} glr`;
      return `[${s.warna}] ${posLabel}${prefix} × ${s.cutLen.toFixed(1)} cm (${s.yA.toFixed(1)}–${s.yB.toFixed(1)} cm · ${s.rangeText})`;
    });
  }

  // Single-color stepped spreading steps
  const steps: string[] = [];
  const rem = zones.map((z) => z.stacks);
  const tiers: Array<{ startIdx: number; endIdx: number; delta: number }> = [];
  let safety = 0;
  while (rem.some((r) => r > 0) && safety < 64) {
    safety++;
    let bestStart = -1;
    let bestEnd = -1;
    let curS = -1;
    for (let i = 0; i < totalZ; i++) {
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
    let minS = Infinity;
    for (let i = bestStart; i <= bestEnd; i++) {
      if (rem[i] < minS) minS = rem[i];
    }
    if (!Number.isFinite(minS) || minS <= 0) break;
    tiers.push({ startIdx: bestStart, endIdx: bestEnd, delta: minS });
    for (let i = bestStart; i <= bestEnd; i++) {
      rem[i] -= minS;
    }
  }
  tiers.forEach((tier, idx) => {
    const yA = zones[tier.startIdx].yStartCm;
    const yB = zones[tier.endIdx].yEndCm;
    const cutLen = Number((yB - yA).toFixed(1));
    const posLabel =
      tiers.length === 1
        ? ""
        : idx === 0
          ? "Bawah (Terpanjang): "
          : idx === tiers.length - 1
            ? "Atas (Terpendek): "
            : "Tengah: ";
    const prefix = idx === 0 ? `Gelar ${tier.delta} glr` : `+${tier.delta} glr`;
    steps.push(
      `${posLabel}${prefix} × ${cutLen.toFixed(1)} cm (${yA.toFixed(1)}–${yB.toFixed(1)} cm · ${formatRange(tier.startIdx, tier.endIdx)})`,
    );
  });
  return steps;
}

export interface ComplementCanvasResult {
  batch: MarkerBatch;
  usedFoldIds: Set<string>;
  /** Tambahan pcs utuh hasil penggenapan sisa per (warna -> groupLabel -> jumlah pcs utuh) */
  addedWholePcsByColor: Array<{
    warna: string;
    groupLabel: string;
    pcs: number;
  }>;
  /** Gelaran khusus kanvas pelengkap per warna (format plain warna, mis. "PUTIH", "BIRU") */
  totalGelaranPelengkapByColor: Array<{
    warna: string;
    jumlahGelaran: number;
  }>;
}

/**
 * Membangun Kanvas Pelengkap Sisa (terpisah dari Kanvas Utama).
 *
 * Cara kerja:
 * 1. Membaca sisa bagian lepas (`sisaLepasDetail` / `sisaDetail`) dari Kanvas Utama
 *    untuk setiap `(Warna, Ukuran/Pola)`.
 * 2. Jika tidak ada sisa bagian lepas, mengembalikan `null` (tidak perlu Kanvas 2).
 * 3. Untuk tiap `(Warna, Ukuran/Pola)` yang bersisa:
 *    - `targetGenap = max(sisa setiap bagian)`
 *    - `kurang(bagian) = targetGenap - sisa(bagian)`
 * 4. Menyusun semua bagian `kurang > 0` ke Kanvas 2 (Pelengkap Sisa) menggunakan
 *    aturan kain yang SAMA persis dengan Kanvas Utama (Tubular 2 lapis, 0°/180°,
 *    belah tepi lipatan, boleh tumpuk beda warna).
 */
export function buildComplementCanvas(
  primaryBatch: MarkerBatch,
  baseItems: DesignItem[],
  foldPairs: Map<string, FoldPair>,
  allLookupItemsById: Map<string, DesignItem>,
  config: GangSheetConfig,
  options: {
    tubularMode: boolean;
    allowSplit2: boolean;
    colorDemands?: ColorDemandRow[];
  },
): ComplementCanvasResult | null {
  const prodRep = primaryBatch.productionReport;
  if (!prodRep || baseItems.length === 0) return null;

  const mult = options.tubularMode ? 2 : 1;
  const printableW = config.rollWidthCm - 2 * config.sideMarginCm;
  if (printableW <= 1) return null;

  // Kelompokkan item dasar berdasarkan groupLabel (ukuran / pola+ukuran)
  const itemsByGroup = new Map<string, DesignItem[]>();
  for (const it of baseItems) {
    const grp = getGroupLabel(it);
    const list = itemsByGroup.get(grp) ?? [];
    list.push(it);
    itemsByGroup.set(grp, list);
  }

  // Daftar grup diurutkan dari nama terpanjang agar prefix matching akurat (mis. "POLA-KAOS XL" sebelum "XL")
  const sortedGroups = Array.from(itemsByGroup.keys()).sort(
    (a, b) => b.length - a.length,
  );

  // Parse baris sisa: "${sz} ${partName}: +${cnt} bagian"
  const parseLooseLines = (lines: string[]): Map<string, Map<string, number>> => {
    // groupLabel -> (itemId -> excessCount)
    const out = new Map<string, Map<string, number>>();
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || /^cadangan\b/i.test(line)) continue;
      // Hilangkan tag [WARNA] di depan jika ada
      const cleanLine = line.replace(/^\[[^\]]+\]\s*/, "");
      const m = cleanLine.match(/^(.+?)\s*:\s*\+(\d+)\s*bagian/i);
      if (!m) continue;
      const prefix = m[1].trim();
      const cnt = Number(m[2]) || 0;
      if (cnt <= 0) continue;

      const prefixUpper = prefix.toUpperCase();
      let matchedGroup: string | null = null;
      let partText = "";
      for (const grp of sortedGroups) {
        const grpUpper = grp.toUpperCase();
        if (prefixUpper.startsWith(`${grpUpper} `)) {
          matchedGroup = grp;
          partText = prefix.slice(grp.length).trim();
          break;
        }
      }
      if (!matchedGroup || !partText) continue;

      const grpItems = itemsByGroup.get(matchedGroup) ?? [];
      if (grpItems.length === 0) continue;

      const partUpper = partText.toUpperCase().replace(/\s+/g, " ");
      // 1) Cocok persis nama bagian (case-insensitive)
      let matchedItems = grpItems.filter(
        (it) => getPartDisplayName(it).toUpperCase() === partUpper,
      );
      // 2) Fallback: cocok nama dasar tanpa KIRI/KANAN (mis. "Lengan")
      if (matchedItems.length === 0) {
        const baseTarget = stripDirectionSuffix(partUpper);
        matchedItems = grpItems.filter(
          (it) =>
            stripDirectionSuffix(getPartDisplayName(it).toUpperCase()) ===
            baseTarget,
        );
      }
      if (matchedItems.length === 0) continue;

      let gMap = out.get(matchedGroup);
      if (!gMap) {
        gMap = new Map<string, number>();
        out.set(matchedGroup, gMap);
      }
      if (matchedItems.length === 1) {
        const id = matchedItems[0].id;
        gMap.set(id, (gMap.get(id) ?? 0) + cnt);
      } else {
        // Bagi rata ke item yang cocok jika label masih agregat
        const baseShare = Math.floor(cnt / matchedItems.length);
        const rem = cnt % matchedItems.length;
        matchedItems.forEach((it, idx) => {
          const share = baseShare + (idx < rem ? 1 : 0);
          if (share > 0) gMap!.set(it.id, (gMap!.get(it.id) ?? 0) + share);
        });
      }
    }
    return out;
  };

  // Kumpulkan kebutuhan pelengkap per (warna, groupLabel)
  interface ColorMissingEntry {
    warna: string; // mis. "KP (PUTIH)" atau "" untuk single-color
    missingByGroup: Map<string, Map<string, number>>; // groupLabel -> (itemId -> missingParts)
    addedWholePcsByGroup: Map<string, number>; // groupLabel -> targetGenap pcs utuh
  }

  const hasColor = Boolean(prodRep.byColor && prodRep.byColor.length > 0);
  const colorEntries: ColorMissingEntry[] = [];
  const addedWholePcsByColor: Array<{
    warna: string;
    groupLabel: string;
    pcs: number;
  }> = [];

  const sourceColorBlocks: Array<{ warna: string; lines: string[] }> = hasColor
    ? prodRep.byColor!.map((c) => ({
        warna: c.warna,
        lines: c.sisaLepasDetail,
      }))
    : [{ warna: "", lines: prodRep.sisaDetail }];

  for (const blk of sourceColorBlocks) {
    const excessByGroup = parseLooseLines(blk.lines);
    const missingByGroup = new Map<string, Map<string, number>>();
    const addedWholePcsByGroup = new Map<string, number>();

    for (const [grp, exMap] of excessByGroup.entries()) {
      const grpItems = itemsByGroup.get(grp) ?? [];
      if (grpItems.length === 0) continue;

      let targetGenap = 0;
      for (const it of grpItems) {
        const ex = exMap.get(it.id) ?? 0;
        if (ex > targetGenap) targetGenap = ex;
      }
      if (targetGenap <= 0) continue;

      const missMap = new Map<string, number>();
      let hasAnyMissing = false;
      for (const it of grpItems) {
        const ex = exMap.get(it.id) ?? 0;
        const miss = Math.max(0, targetGenap - ex);
        if (miss > 0) {
          missMap.set(it.id, miss);
          hasAnyMissing = true;
        }
      }
      if (hasAnyMissing) {
        missingByGroup.set(grp, missMap);
        addedWholePcsByGroup.set(grp, targetGenap);
        addedWholePcsByColor.push({
          warna: blk.warna,
          groupLabel: grp,
          pcs: targetGenap,
        });
      }
    }

    if (missingByGroup.size > 0) {
      colorEntries.push({
        warna: blk.warna,
        missingByGroup,
        addedWholePcsByGroup,
      });
    }
  }

  // Tidak ada sisa bagian lepas yang perlu dilengkapi -> tidak buat Kanvas 2
  if (colorEntries.length === 0) return null;

  // Bangun zona pelengkap per (groupLabel, category: "body" | "sleeve")
  interface ComplementZoneDraft {
    key: string;
    label: string;
    groupLabel: string;
    category: "body" | "sleeve";
    items: DesignItem[];
    qtyOnTableById: Map<string, number>;
    colorStacks: ZoneColorStacks[];
    totalStacks: number;
    packed: PackingResult;
    usedFoldIds: Set<string>;
  }

  const bucketKeys: string[] = [];
  const bucketItemsMap = new Map<
    string,
    {
      groupLabel: string;
      category: "body" | "sleeve";
      items: DesignItem[];
      neededByColor: Map<string, Map<string, number>>; // warna -> (itemId -> missingParts)
    }
  >();

  for (const ce of colorEntries) {
    for (const [grp, missMap] of ce.missingByGroup.entries()) {
      const grpItems = itemsByGroup.get(grp) ?? [];
      for (const it of grpItems) {
        const miss = missMap.get(it.id) ?? 0;
        if (miss <= 0) continue;
        const cat = classifyPart(it);
        const bKey = `${grp}|${cat}`;
        let bucket = bucketItemsMap.get(bKey);
        if (!bucket) {
          bucket = {
            groupLabel: grp,
            category: cat,
            items: [],
            neededByColor: new Map(),
          };
          bucketItemsMap.set(bKey, bucket);
          bucketKeys.push(bKey);
        }
        if (!bucket.items.some((x) => x.id === it.id)) {
          bucket.items.push(it);
        }
        let cMap = bucket.neededByColor.get(ce.warna);
        if (!cMap) {
          cMap = new Map<string, number>();
          bucket.neededByColor.set(ce.warna, cMap);
        }
        cMap.set(it.id, (cMap.get(it.id) ?? 0) + miss);
      }
    }
  }

  const zoneDrafts: ComplementZoneDraft[] = [];

  for (const bKey of bucketKeys) {
    const bucket = bucketItemsMap.get(bKey)!;
    const items = bucket.items;
    if (items.length === 0) continue;

    // Tentukan jumlah pola di meja (1 lapis) agar hemat kain & muat lebar roll
    // 1 pola di meja × mult (2 lapis di tubular) = mult bagian per gelaran
    const layerDemandByColorAndId = new Map<string, Map<string, number>>();
    const allLayerDemands: number[] = [];

    for (const [warna, needMap] of bucket.neededByColor.entries()) {
      const lMap = new Map<string, number>();
      for (const it of items) {
        const need = needMap.get(it.id) ?? 0;
        const layerNeed = need > 0 ? Math.ceil(need / mult) : 0;
        if (layerNeed > 0) {
          lMap.set(it.id, layerNeed);
          allLayerDemands.push(layerNeed);
        }
      }
      layerDemandByColorAndId.set(warna, lMap);
    }

    // Jumlah pola ideal per item pada 1 gelaran (1 baris penuh di lebar kain):
    const avgW =
      items.reduce((s, it) => s + it.targetCm.w, 0) / Math.max(1, items.length);
    const fitsPerRow = Math.max(
      1,
      Math.floor((printableW + 0.5) / Math.max(1, avgW)),
    );
    const maxDemandPerItem = new Map<string, number>();
    for (const it of items) {
      let mx = 0;
      for (const lMap of layerDemandByColorAndId.values()) {
        mx = Math.max(mx, lMap.get(it.id) ?? 0);
      }
      maxDemandPerItem.set(it.id, mx);
    }

    const qtyOnTableById = new Map<string, number>();
    const colorStacks: ZoneColorStacks[] = [];
    let totalStacks = 0;

    // Di kain Tubular (2 lapis), Lengan Kiri + Kanan adalah 1 pool bolak-balik
    // (1 pola lengan × 1 gelaran 2 lapis = 1 Kiri + 1 Kanan = 2 bagian, 0 sisa!).
    const isPooledSleeveTubular =
      options.tubularMode && bucket.category === "sleeve" && items.length >= 2;

    if (isPooledSleeveTubular) {
      const totalLayerNeedByColor = new Map<string, number>();
      const allPooledDemands: number[] = [];
      let maxPooledNeed = 0;
      for (const [warna, needMap] of bucket.neededByColor.entries()) {
        let sumNeed = 0;
        for (const it of items) sumNeed += needMap.get(it.id) ?? 0;
        const lNeed = sumNeed > 0 ? Math.ceil(sumNeed / mult) : 0;
        if (lNeed > 0) {
          totalLayerNeedByColor.set(warna, lNeed);
          allPooledDemands.push(lNeed);
          if (lNeed > maxPooledNeed) maxPooledNeed = lNeed;
        }
      }
      const pooledDiv = computeGcd(allPooledDemands);
      const totalOnTable = Math.max(
        1,
        Math.min(maxPooledNeed, Math.min(Math.max(1, fitsPerRow + 1), pooledDiv)),
      );
      // Distribusikan totalOnTable ke item lengan (mis. 1 -> [1,0], 2 -> [1,1], 3 -> [2,1])
      const baseEach = Math.floor(totalOnTable / items.length);
      const remEach = totalOnTable % items.length;
      items.forEach((it, idx) => {
        const q = baseEach + (idx < remEach ? 1 : 0);
        if (q > 0) qtyOnTableById.set(it.id, q);
      });

      for (const [warna, lNeed] of totalLayerNeedByColor.entries()) {
        const cStacks = Math.max(1, Math.ceil(lNeed / totalOnTable));
        totalStacks += cStacks;
        if (hasColor && warna) {
          colorStacks.push({
            warna,
            stacks: cStacks,
            fabricLayers: cStacks * mult,
          });
        }
      }
    } else {
      // Pakai GCD demand antar warna supaya jumlah gelaran tetap rapi & tidak membuat pola berlebih
      const commonDiv = computeGcd(allLayerDemands);
      const targetPerItem =
        bucket.category === "sleeve"
          ? Math.max(
              1,
              Math.min(
                Math.max(1, Math.ceil(fitsPerRow / Math.max(1, items.length)) + 1),
                commonDiv,
              ),
            )
          : Math.max(1, Math.min(fitsPerRow, commonDiv));

      for (const it of items) {
        const mx = maxDemandPerItem.get(it.id) ?? 1;
        qtyOnTableById.set(it.id, Math.max(1, Math.min(mx, targetPerItem)));
      }

      // Hitung jumlah gelaran per warna untuk zona ini
      for (const [warna, lMap] of layerDemandByColorAndId.entries()) {
        let cStacks = 0;
        for (const it of items) {
          const lNeed = lMap.get(it.id) ?? 0;
          if (lNeed <= 0) continue;
          const onTable = Math.max(1, qtyOnTableById.get(it.id) ?? 1);
          cStacks = Math.max(cStacks, Math.ceil(lNeed / onTable));
        }
        if (cStacks > 0) {
          totalStacks += cStacks;
          if (hasColor && warna) {
            colorStacks.push({
              warna,
              stacks: cStacks,
              fabricLayers: cStacks * mult,
            });
          }
        }
      }
    }
    if (totalStacks <= 0) continue;

    // Susun potongan fisik zona ini memakai engine yang sama dengan Kanvas Utama
    const activeItems = items.filter((it) => (qtyOnTableById.get(it.id) ?? 0) > 0);
    const zoneFoldPairs = new Map<string, FoldPair>();
    if (options.tubularMode && options.allowSplit2) {
      for (const it of activeItems) {
        const fp = foldPairs.get(it.id);
        if (fp) zoneFoldPairs.set(it.id, fp);
      }
    }

    const packedOut = packTubularRowBlocks(
      activeItems,
      qtyOnTableById,
      zoneFoldPairs,
      config,
      options.tubularMode && options.allowSplit2,
      true,
    );
    let packed: PackingResult = packedOut.result;

    if (packed.placedItems.length > 1) {
      packed = compactTubularTrueShape(
        packed,
        allLookupItemsById,
        config,
        zoneFoldPairs,
      );
    }

    const usedFoldIds = new Set<string>(packedOut.usedFoldIds);
    for (const p of packed.placedItems) {
      if (p.itemId.endsWith("__L") || p.itemId.endsWith("__R")) {
        usedFoldIds.add(p.itemId.slice(0, -3));
      }
    }

    const catTitle = bucket.category === "body" ? "Badan" : "Lengan";
    zoneDrafts.push({
      key: bKey,
      label: `Pelengkap ${catTitle} ${bucket.groupLabel}`,
      groupLabel: bucket.groupLabel,
      category: bucket.category,
      items,
      qtyOnTableById,
      colorStacks,
      totalStacks,
      packed,
      usedFoldIds,
    });
  }

  if (zoneDrafts.length === 0) return null;

  // Urutkan zona secara kontigu berdasarkan warna + gelaran terbanyak (sama dengan Kanvas Utama)
  if (hasColor) {
    const ownerOf = (z: ComplementZoneDraft): string =>
      z.colorStacks.length === 1 ? z.colorStacks[0].warna : "__SHARED__";
    const ownerMaxStacks = new Map<string, number>();
    for (const z of zoneDrafts) {
      const own = ownerOf(z);
      ownerMaxStacks.set(
        own,
        Math.max(ownerMaxStacks.get(own) ?? 0, z.totalStacks),
      );
    }
    zoneDrafts.sort((a, b) => {
      const oa = ownerOf(a);
      const ob = ownerOf(b);
      if (oa !== ob) {
        if (oa === "__SHARED__") return -1;
        if (ob === "__SHARED__") return 1;
        const ma = ownerMaxStacks.get(oa) ?? 0;
        const mb = ownerMaxStacks.get(ob) ?? 0;
        if (mb !== ma) return mb - ma;
        return oa.localeCompare(ob);
      }
      if (b.totalStacks !== a.totalStacks) return b.totalStacks - a.totalStacks;
      return b.packed.totalLengthCm - a.packed.totalLengthCm;
    });
  } else {
    zoneDrafts.sort(
      (a, b) =>
        b.totalStacks - a.totalStacks ||
        b.packed.totalLengthCm - a.packed.totalLengthCm,
    );
  }

  // Gabungkan semua zona secara vertikal menjadi 1 kanvas pelengkap (Kanvas 2)
  const mergedPlaced: PlacedItem[] = [];
  const zones: MarkerZone[] = [];
  const allUsedFoldIds = new Set<string>();
  const splitItemNames = new Set<string>();
  const instanceCounters = new Map<string, number>();

  let curY = config.topBottomMarginCm;
  let totalArtworkArea = 0;
  let totalFabricCm = 0;
  let maxStacks = 0;

  zoneDrafts.forEach((zd, idx) => {
    const yStart = Number(curY.toFixed(2));
    const segLen = Math.max(0.1, Number(zd.packed.totalLengthCm.toFixed(2)));
    const yEnd = Number((yStart + segLen).toFixed(2));

    for (const fid of zd.usedFoldIds) {
      allUsedFoldIds.add(fid);
      const fp = foldPairs.get(fid);
      if (fp) splitItemNames.add(fp.fileName);
    }

    for (const p of zd.packed.placedItems) {
      const cnt = (instanceCounters.get(p.itemId) ?? 0) + 1;
      instanceCounters.set(p.itemId, cnt);
      totalArtworkArea += p.wCm * p.hCm;
      mergedPlaced.push({
        ...p,
        instanceId: `comp_${p.itemId}_${cnt}`,
        sheetIndex: 0,
        yCm: Number((yStart + (p.yCm - config.topBottomMarginCm)).toFixed(3)),
      });
    }

    const zoneFabricCm = Number((segLen * zd.totalStacks).toFixed(2));
    totalFabricCm += zoneFabricCm;
    if (zd.totalStacks > maxStacks) maxStacks = zd.totalStacks;

    zones.push({
      zoneIndex: idx + 1,
      label: zd.label,
      category: zd.category,
      yStartCm: yStart,
      yEndCm: yEnd,
      lengthCm: segLen,
      stacks: zd.totalStacks,
      fabricLayers: zd.totalStacks * mult,
      ...(zd.colorStacks.length > 0 ? { colorStacks: zd.colorStacks } : {}),
      efficiencyPercent: zd.packed.efficiencyPercent,
      zoneFabricCm,
      detailText: `${zd.packed.placedItems.length} pola pelengkap · ${zd.totalStacks} gelaran (${zd.totalStacks * mult} lapis)`,
    });

    curY = yEnd;
  });

  const totalLengthCm = Number((curY + config.topBottomMarginCm).toFixed(2));
  const totalLengthMeter = Number((totalLengthCm / 100).toFixed(2));
  const totalFilmArea = config.rollWidthCm * totalLengthCm;
  const efficiencyPercent =
    totalFilmArea > 0
      ? Number(
          Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1),
        )
      : 0;

  const spreadingSteps = buildComplementSpreadingSteps(zones, hasColor);

  // Hitung laporan produksi Kanvas Pelengkap & total gelaran per warna
  const totalGelaranPelengkapByColor: Array<{
    warna: string;
    jumlahGelaran: number;
  }> = [];
  const byColorReports: ColorProductionBreakdown[] = [];

  if (hasColor) {
    const plainGelaranMap = new Map<string, number>();
    for (const ce of colorEntries) {
      let cMaxGlr = 0;
      let cFabricCm = 0;
      for (const z of zones) {
        const cs = z.colorStacks?.find((x) => x.warna === ce.warna);
        if (cs) {
          if (cs.stacks > cMaxGlr) cMaxGlr = cs.stacks;
          cFabricCm += z.lengthCm * cs.stacks;
        }
      }
      const mWarna = ce.warna.match(/\(([^)]+)\)\s*$/);
      const plainWarna = mWarna ? mWarna[1].trim().toUpperCase() : ce.warna;
      plainGelaranMap.set(
        plainWarna,
        (plainGelaranMap.get(plainWarna) ?? 0) + cMaxGlr,
      );

      let cPcs = 0;
      const cPcsPerSize: string[] = [];
      const cCadanganPcsDetail: string[] = [];
      for (const [grp, pcs] of ce.addedWholePcsByGroup.entries()) {
        cPcs += pcs;
        cPcsPerSize.push(`${grp}: +${pcs} pcs`);
        cCadanganPcsDetail.push(`${grp}: +${pcs} pcs`);
      }

      byColorReports.push({
        warna: ce.warna,
        totalGelaran: cMaxGlr,
        totalFabricCm: Number(cFabricCm.toFixed(2)),
        pcsJadi: cPcs,
        pcsPerSize: cPcsPerSize,
        sisaBagian: 0,
        cadanganPcsDetail: cCadanganPcsDetail,
        sisaLepasDetail: [],
      });
    }

    for (const [warna, jumlahGelaran] of plainGelaranMap.entries()) {
      totalGelaranPelengkapByColor.push({ warna, jumlahGelaran });
    }
  }

  let totalAddedPcs = 0;
  let totalTargetParts = 0;
  let totalCutParts = 0;
  const pcsPerSizeSummary: string[] = [];

  for (const ce of colorEntries) {
    for (const [grp, pcs] of ce.addedWholePcsByGroup.entries()) {
      totalAddedPcs += pcs;
      pcsPerSizeSummary.push(
        ce.warna ? `[${ce.warna}] ${grp}: +${pcs}` : `${grp}: +${pcs}`,
      );
    }
    for (const missMap of ce.missingByGroup.values()) {
      for (const miss of missMap.values()) totalTargetParts += miss;
    }
  }

  for (const zd of zoneDrafts) {
    for (const [, q] of zd.qtyOnTableById.entries()) {
      totalCutParts += q * zd.totalStacks * mult;
    }
  }

  const productionReport: MarkerProductionReport = {
    pcsJadi: totalAddedPcs,
    pcsPerSize: pcsPerSizeSummary,
    bagianJadi: totalCutParts,
    targetBagian: totalTargetParts,
    sisaBagian: Math.max(0, totalCutParts - totalTargetParts),
    sisaDetail: [],
    ...(byColorReports.length > 0 ? { byColor: byColorReports } : {}),
  };

  const result: PackingResult = {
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
    totalLengthMeter,
    efficiencyPercent,
    estimatedPrice: Number((totalLengthMeter * config.pricePerMeter).toFixed(2)),
    computeTimeMs: 0,
  };

  const batch: MarkerBatch = {
    batchIndex: 1,
    batchKind: "complement",
    batchTitle: "Pelengkap Sisa",
    stacks: maxStacks,
    fabricLayers: maxStacks * mult,
    setsPerLayer: totalAddedPcs,
    lengthCm: totalLengthCm,
    totalFabricCm: Number(totalFabricCm.toFixed(2)),
    summaryText: `Pelengkap Sisa → +${totalAddedPcs} pcs utuh (${zones.length} Zona · Total kain ${(totalFabricCm / 100).toFixed(2)} m)`,
    splitItems: Array.from(splitItemNames),
    zones,
    spreadingSteps,
    productionReport,
    result,
  };

  return {
    batch,
    usedFoldIds: allUsedFoldIds,
    addedWholePcsByColor,
    totalGelaranPelengkapByColor,
  };
}
