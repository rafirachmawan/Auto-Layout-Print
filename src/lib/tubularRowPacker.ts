import type {
  AlphaMask,
  DesignItem,
  GangSheetConfig,
  PackingResult,
  PlacedItem,
} from "@/types/gangsheet";

export interface FoldPair {
  sourceId: string;
  fileName: string;
  leftHalf: DesignItem;
  rightHalf: DesignItem;
}

interface RowBlueprint {
  leftFold?: FoldPair;
  rightFold?: FoldPair;
  /** Untuk 1-sisi lipatan berpasangan (2 baris: 1 leftHalf + 1 rightHalf = 1 pola utuh) */
  singleFold?: {
    pair: FoldPair;
    side: "left" | "right";
    isSecondOfPair: boolean;
  };
  /** Kolom tumpukan vertikal bagian pendek utuh (mis. 2-3 lengan) di samping 1 badan lebar (> W/2) */
  sideStack?: {
    items: DesignItem[];
    side: "left" | "right";
  };
  /** Tepi kiri & kanan diisi tumpukan 2-3 separuh lengan mengapit 1 badan lebar di tengah (mis. 22 + 58 + 22 = 102 cm) */
  flankFoldStack?: {
    items: FoldPair[];
  };
  /** Tumpukan 2-3 separuh lengan di tepi seberang `singleFold` untuk mengisi celah sisa (mis. 28 + 56 + 21.5 = 105.5 cm) */
  oppositeFoldStack?: {
    items: FoldPair[];
    side: "left" | "right";
  };
  middle: DesignItem[];
  usedWidthCm: number;
  maxHeightCm: number;
  minHeightCm: number;
  category: "body" | "sleeve" | "mixed";
  groupKey: string;
}

interface RowAction {
  rows: RowBlueprint[];
  consume: Map<string, number>;
  score: number;
}

interface BuildOptions {
  allowSplit2: boolean;
  /** Bonus tambahan untuk baris yang memakai tepi lipatan (kiri/kanan) agar sistem aktif memanfaatkannya */
  foldPreferenceBonus: number;
  /** Izinkan sideStack (lengan utuh di samping badan lebar) */
  allowSideStack: boolean;
  /** Izinkan flankFoldStack (separuh lengan di tepi kiri & kanan mengapit badan lebar di tengah) */
  allowFlankFoldStack: boolean;
  /** Jika true, beri penalti jika pasangan badan menyisakan badan sempit jadi orphan (lebih baik badan terlebar yang masuk flankFoldStack) */
  preferWidestOrphan?: boolean;
  /** Jika true, prioritaskan badan yatim (> W/2 tanpa pasangan badan) mengambil lengan untuk flankFoldStack/sideStack sebelum baris lengan murni menghabiskannya */
  prioritizeOrphanFlank?: boolean;
  /** Jika true, prioritaskan 1 baris badan seukuran (tinggi & lebar setara) agar selang-seling belah-tepi <-> utuh rata 100% */
  preferSameSizeBodyRows?: boolean;
}

const GRID_CELLS_PER_CM = 4; // 0.25 cm per cell -> presisi tinggi & sangat cepat

interface Raster {
  wCells: number;
  hCells: number;
  cells: Uint8Array;
}

function classifyPart(item: DesignItem): "body" | "sleeve" {
  return item.targetCm.h >= 45 || item.targetCm.h >= item.targetCm.w * 1.05
    ? "body"
    : "sleeve";
}

function halfWidthOf(pair: FoldPair): number {
  return Math.max(pair.leftHalf.targetCm.w, pair.rightHalf.targetCm.w);
}

const upsideDownCache = new WeakMap<AlphaMask, boolean>();

/**
 * Mendeteksi apakah pola (lengan / badan) digambar terbalik 180° di file sumber (.cdr/.png),
 * dengan membandingkan kepadatan piksel 22% atas vs 22% bawah:
 * - Pada pola normal (bahu/kubah lengan di ATAS, ujung rata di BAWAH), 22% bawah jauh lebih padat.
 * - Jika 22% bawah justru lebih kosong daripada 22% atas (selisih > 0.04), berarti pola terbalik.
 * Menyamakan orientasi ini memastikan semua lengan/badan dalam 1 baris selalu rata & saling mengunci!
 */
function isSourceUpsideDown(item: DesignItem): boolean {
  const mask = item.alphaMask;
  if (!mask || mask.width < 4 || mask.height < 8) return false;
  const cached = upsideDownCache.get(mask);
  if (cached !== undefined) return cached;

  const bandRows = Math.max(1, Math.floor(mask.height * 0.22));
  const w = mask.width;
  const totalBandPx = bandRows * w;
  let topSolid = 0;
  let botSolid = 0;

  for (let y = 0; y < bandRows; y++) {
    const topOff = y * w;
    const botOff = (mask.height - 1 - y) * w;
    for (let x = 0; x < w; x++) {
      if (mask.data[topOff + x] === 1) topSolid++;
      if (mask.data[botOff + x] === 1) botSolid++;
    }
  }

  const topFill = topSolid / Math.max(1, totalBandPx);
  const botFill = botSolid / Math.max(1, totalBandPx);
  const flipped = botFill < topFill - 0.04;
  upsideDownCache.set(mask, flipped);
  return flipped;
}

function alignItemRot(item: DesignItem, targetRot: 0 | 180): 0 | 180 {
  return isSourceUpsideDown(item) ? (targetRot === 180 ? 0 : 180) : targetRot;
}

function alignPairRot(pair: FoldPair, targetRot: 0 | 180): 0 | 180 {
  return isSourceUpsideDown(pair.leftHalf)
    ? targetRot === 180
      ? 0
      : 180
    : targetRot;
}

/**
 * Memilih separuh yang tepat (`leftHalf` vs `rightHalf`) agar garis tengah pola (sisi potong belah-2)
 * selalu menempel persis pada tepi lipatan kain sarung (`left` atau `right`) untuk rotasi 0° atau 180°.
 */
function pickFoldHalfForEdge(
  pair: FoldPair,
  edge: "left" | "right",
  rot: 0 | 180,
): DesignItem {
  if (edge === "left") {
    return rot === 0 ? pair.rightHalf : pair.leftHalf;
  }
  return rot === 0 ? pair.leftHalf : pair.rightHalf;
}

function buildRaster(item: DesignItem, rot: 0 | 180, gapCm: number): Raster {
  const wCells = Math.max(1, Math.ceil(item.targetCm.w * GRID_CELLS_PER_CM));
  const hCells = Math.max(1, Math.ceil(item.targetCm.h * GRID_CELLS_PER_CM));
  const raw = new Uint8Array(wCells * hCells);
  const mask: AlphaMask | undefined = item.alphaMask;
  const is180 = rot === 180;

  if (!mask || mask.width <= 0 || mask.height <= 0) {
    raw.fill(1);
  } else if (gapCm <= 0.01) {
    // Mode shared cut line (1 garis potong bersama, mepet 0 mm tanpa tumpang tindih):
    // Gunakan center-sampling presisi agar tidak menambah celah tak terlihat +0.5 cm di setiap batas!
    for (let cy = 0; cy < hCells; cy++) {
      const my = Math.min(
        mask.height - 1,
        Math.floor(((cy + 0.5) / hCells) * mask.height),
      );
      const sy = is180 ? mask.height - 1 - my : my;
      const rowOff = sy * mask.width;
      for (let cx = 0; cx < wCells; cx++) {
        const mx = Math.min(
          mask.width - 1,
          Math.floor(((cx + 0.5) / wCells) * mask.width),
        );
        const sx = is180 ? mask.width - 1 - mx : mx;
        if (mask.data[rowOff + sx] === 1) raw[cy * wCells + cx] = 1;
      }
    }
  } else {
    for (let cy = 0; cy < hCells; cy++) {
      const y0 = Math.floor((cy / hCells) * mask.height);
      const y1 = Math.max(y0 + 1, Math.ceil(((cy + 1) / hCells) * mask.height));
      for (let cx = 0; cx < wCells; cx++) {
        const x0 = Math.floor((cx / wCells) * mask.width);
        const x1 = Math.max(
          x0 + 1,
          Math.ceil(((cx + 1) / wCells) * mask.width),
        );
        let hit = false;
        for (let my = y0; my < y1 && !hit; my++) {
          const sy = is180 ? mask.height - 1 - my : my;
          const rowOff = sy * mask.width;
          for (let mx = x0; mx < x1; mx++) {
            const sx = is180 ? mask.width - 1 - mx : mx;
            if (mask.data[rowOff + sx] === 1) {
              hit = true;
              break;
            }
          }
        }
        if (hit) raw[cy * wCells + cx] = 1;
      }
    }
  }

  const padCells =
    gapCm > 0.01 ? Math.max(1, Math.ceil(gapCm * 0.5 * GRID_CELLS_PER_CM)) : 0;
  if (padCells <= 0) {
    return { wCells, hCells, cells: raw };
  }

  const dilated = new Uint8Array(wCells * hCells);
  for (let cy = 0; cy < hCells; cy++) {
    for (let cx = 0; cx < wCells; cx++) {
      if (raw[cy * wCells + cx] !== 1) continue;
      const yMin = Math.max(0, cy - padCells);
      const yMax = Math.min(hCells - 1, cy + padCells);
      const xMin = Math.max(0, cx - padCells);
      const xMax = Math.min(wCells - 1, cx + padCells);
      for (let ny = yMin; ny <= yMax; ny++) {
        const off = ny * wCells;
        for (let nx = xMin; nx <= xMax; nx++) {
          dilated[off + nx] = 1;
        }
      }
    }
  }
  return { wCells, hCells, cells: dilated };
}

function addConsume(m: Map<string, number>, id: string, qty: number) {
  m.set(id, (m.get(id) ?? 0) + qty);
}

function scoreRow(
  usedWidthCm: number,
  printableW: number,
  minH: number,
  maxH: number,
  sameCategory: boolean,
  isFold: boolean,
  foldBonus: number,
): number {
  const fill = Math.min(1, usedWidthCm / Math.max(1, printableW));
  const hUniform = maxH > 0 ? minH / maxH : 1;
  // Prioritas #1: maksimalkan pengisian ke kanan (mendekati lebar kain penuh 108 cm)
  return (
    fill * 1.45 +
    hUniform * 0.25 +
    (sameCategory ? 0.08 : 0) +
    (isFold ? foldBonus : 0)
  );
}

/**
 * Memilih 1 aksi baris terbaik dari sisa stok `rem`:
 * 1) Baris utuh 1 jenis
 * 2) Baris utuh campuran 2 jenis
 * 3) Baris belah tepi 2 sisi (separuh kiri + utuh tengah + separuh kanan)
 * 4) Baris belah tepi 1 sisi berpasangan (2 baris: N utuh + 1 separuh di 1 tepi)
 * 5) Baris kombo badan lebar + kolom 2–3 lengan utuh di samping (opsional)
 * 6) Baris kombo badan lebar di tengah + tumpukan 2–3 separuh lengan di tepi kiri & kanan (simetris!)
 */
function pickBestRowAction(
  rem: Map<string, number>,
  activeItems: DesignItem[],
  foldPairs: Map<string, FoldPair>,
  printableW: number,
  gap: number,
  opts: BuildOptions,
  strictHeightRatio: number,
): RowAction | null {
  const avail = activeItems.filter((it) => (rem.get(it.id) ?? 0) > 0);
  if (avail.length === 0) return null;

  const eps = 0.08;
  let best: RowAction | null = null;

  const consider = (cand: RowAction) => {
    let adjustedScore = cand.score;
    if (opts.preferWidestOrphan && remainingBodies.length >= 3) {
      // Cek apakah konsumsi ini menyisakan badan yang lebih sempit sebagai orphan dibanding badan terlebar
      let widestRemainingW = 0;
      let widestOrphanAfter = 0;
      let narrowestOrphanAfter = Infinity;
      const afterBodies = remainingBodies.filter(
        (b) => (rem.get(b.id) ?? 0) - (cand.consume.get(b.id) ?? 0) > 0,
      );
      for (const b of afterBodies) {
        if (b.targetCm.w > widestRemainingW) widestRemainingW = b.targetCm.w;
      }
      for (const b of afterBodies) {
        const qB = (rem.get(b.id) ?? 0) - (cand.consume.get(b.id) ?? 0);
        let hasPartner = false;
        for (const o of afterBodies) {
          const qO =
            (rem.get(o.id) ?? 0) -
            (cand.consume.get(o.id) ?? 0) -
            (o.id === b.id ? 1 : 0);
          if (qO <= 0) continue;
          if (b.targetCm.w + o.targetCm.w + gap <= printableW + eps) {
            hasPartner = true;
            break;
          }
        }
        if (!hasPartner && qB > 0) {
          if (b.targetCm.w > widestOrphanAfter)
            widestOrphanAfter = b.targetCm.w;
          if (b.targetCm.w < narrowestOrphanAfter)
            narrowestOrphanAfter = b.targetCm.w;
        }
      }
      // Jika meninggalkan orphan yang bukan badan terlebar, beri penalti agar badan terlebar (mis. XXL)
      // yang masuk flankFoldStack (sehingga celah samping jauh lebih sempit!)
      if (narrowestOrphanAfter < widestRemainingW - 0.5) {
        adjustedScore -= 0.22;
      } else if (
        widestOrphanAfter > 0 &&
        narrowestOrphanAfter >= widestRemainingW - 0.5
      ) {
        adjustedScore += 0.06;
      }
    }
    if (!best || adjustedScore > best.score) {
      best = { ...cand, score: adjustedScore };
    }
  };

  // Hitung apakah ada badan yang "yatim" (terlalu lebar untuk berpasangan dengan badan sisa mana pun,
  // atau tinggal 1 badan terakhir). Badan seperti ini WAJIB diprioritaskan mendapat pasangan lengan
  // (flankFoldStack / sideStack) agar TIDAK PERNAH berdiri sendirian meninggalkan ruang kosong 50x77 cm!
  const remainingBodies = avail.filter((it) => classifyPart(it) === "body");
  const totalRemSleeves = avail
    .filter((it) => classifyPart(it) === "sleeve")
    .reduce((s, it) => s + (rem.get(it.id) ?? 0), 0);

  const isOrphanBody = (body: DesignItem): boolean => {
    for (const other of remainingBodies) {
      const availOther =
        (rem.get(other.id) ?? 0) - (other.id === body.id ? 1 : 0);
      if (availOther <= 0) continue;
      if (body.targetCm.w + other.targetCm.w + gap <= printableW + eps) {
        return false;
      }
    }
    return true;
  };

  const totalOrphanBodies = remainingBodies
    .filter((b) => isOrphanBody(b))
    .reduce((s, b) => s + (rem.get(b.id) ?? 0), 0);
  const maxSleevesPerOrphan =
    totalOrphanBodies >= 2
      ? Math.max(2, Math.floor(totalRemSleeves / totalOrphanBodies))
      : 3;

  // 1) Baris Utuh 1 Jenis
  for (const a of avail) {
    const qA = rem.get(a.id) ?? 0;
    const maxK = Math.min(
      qA,
      Math.floor((printableW + gap + eps) / Math.max(0.5, a.targetCm.w + gap)),
    );
    if (maxK < 1) continue;
    const usedW = maxK * a.targetCm.w + (maxK - 1) * gap;
    const cat = classifyPart(a);
    consider({
      rows: [
        {
          middle: Array.from({ length: maxK }, () => a),
          usedWidthCm: usedW,
          maxHeightCm: a.targetCm.h,
          minHeightCm: a.targetCm.h,
          category: cat,
          groupKey: `${cat}_W_${a.id}_x${maxK}`,
        },
      ],
      consume: new Map<string, number>([[a.id, maxK]]),
      score: scoreRow(
        usedW,
        printableW,
        a.targetCm.h,
        a.targetCm.h,
        true,
        false,
        0,
      ),
    });
  }

  // 2) Baris Utuh Campuran 2 Jenis (mis. 57 + 51 = 108 cm)
  for (let i = 0; i < avail.length; i++) {
    const a = avail[i];
    const qA = rem.get(a.id) ?? 0;
    const catA = classifyPart(a);
    for (let j = i + 1; j < avail.length; j++) {
      const b = avail[j];
      const qB = rem.get(b.id) ?? 0;
      const catB = classifyPart(b);
      const minH = Math.min(a.targetCm.h, b.targetCm.h);
      const maxH = Math.max(a.targetCm.h, b.targetCm.h);
      if (minH / maxH < strictHeightRatio) continue;

      const maxKA = Math.min(
        qA,
        Math.floor(
          (printableW + gap + eps) / Math.max(0.5, a.targetCm.w + gap),
        ),
      );
      for (let ka = 1; ka <= maxKA; ka++) {
        const remW = printableW - ka * a.targetCm.w - ka * gap;
        if (remW + eps < b.targetCm.w) break;
        const kb = Math.min(
          qB,
          Math.floor((remW + gap + eps) / Math.max(0.5, b.targetCm.w + gap)),
        );
        if (kb < 1) continue;
        const usedW =
          ka * a.targetCm.w + kb * b.targetCm.w + (ka + kb - 1) * gap;
        if (usedW > printableW + eps) continue;
        const sameCat = catA === catB;
        const middle: DesignItem[] = [
          ...Array.from({ length: ka }, () => a),
          ...Array.from({ length: kb }, () => b),
        ];
        consider({
          rows: [
            {
              middle,
              usedWidthCm: usedW,
              maxHeightCm: maxH,
              minHeightCm: minH,
              category: sameCat ? catA : "mixed",
              groupKey: `${sameCat ? catA : "mixed"}_M_${a.id}x${ka}_${b.id}x${kb}`,
            },
          ],
          consume: new Map<string, number>([
            [a.id, ka],
            [b.id, kb],
          ]),
          score:
            scoreRow(usedW, printableW, minH, maxH, sameCat, false, 0) +
            (opts.preferSameSizeBodyRows &&
            catA === "body" &&
            catB === "body" &&
            Math.abs(a.targetCm.w - b.targetCm.w) <= 1.5 &&
            Math.abs(a.targetCm.h - b.targetCm.h) <= 1.5
              ? 0.16
              : 0),
        });
      }
    }
  }

  if (opts.allowSplit2 && foldPairs.size > 0) {
    // 3) Baris Belah Tepi 2 Sisi Simetris (separuh kiri + utuh tengah + separuh kanan)
    for (const fItem of avail) {
      const pair = foldPairs.get(fItem.id);
      if (!pair) continue;
      const qF = rem.get(fItem.id) ?? 0;
      if (qF < 1) continue;
      const hw = halfWidthOf(pair);
      const corridorW = printableW - 2 * hw - 2 * gap;
      if (corridorW < 5) continue;
      const catF = classifyPart(fItem);

      for (const mItem of avail) {
        const qM = (rem.get(mItem.id) ?? 0) - (mItem.id === fItem.id ? 1 : 0);
        if (qM < 1) continue;
        const minH = Math.min(fItem.targetCm.h, mItem.targetCm.h);
        const maxH = Math.max(fItem.targetCm.h, mItem.targetCm.h);
        if (minH / maxH < strictHeightRatio) continue;

        const maxKM = Math.min(
          qM,
          Math.floor(
            (corridorW + gap + eps) / Math.max(0.5, mItem.targetCm.w + gap),
          ),
        );
        if (maxKM < 1) continue;
        const usedW = 2 * hw + maxKM * mItem.targetCm.w + (maxKM + 1) * gap;
        if (usedW > printableW + eps) continue;

        const catM = classifyPart(mItem);
        const sameCat = catF === catM;
        const consume = new Map<string, number>();
        addConsume(consume, fItem.id, 1);
        addConsume(consume, mItem.id, maxKM);
        consider({
          rows: [
            {
              leftFold: pair,
              rightFold: pair,
              middle: Array.from({ length: maxKM }, () => mItem),
              usedWidthCm: usedW,
              maxHeightCm: maxH,
              minHeightCm: minH,
              category: sameCat ? catF : "mixed",
              groupKey: `${sameCat ? catF : "mixed"}_F2_${fItem.id}_${mItem.id}x${maxKM}`,
            },
          ],
          consume,
          score: scoreRow(
            usedW,
            printableW,
            minH,
            maxH,
            sameCat,
            true,
            opts.foldPreferenceBonus,
          ),
        });
      }
    }

    // 4) Baris Belah Tepi 1 Sisi Berpasangan (2 baris: N utuh + 1 separuh di tepi)
    for (const fItem of avail) {
      const pair = foldPairs.get(fItem.id);
      if (!pair) continue;
      const qF = rem.get(fItem.id) ?? 0;
      if (qF < 1) continue;
      const hw = halfWidthOf(pair);
      const corridorW = printableW - hw - gap;
      if (corridorW < 5) continue;
      const catF = classifyPart(fItem);

      // 4a) 1 jenis di bagian utuh
      for (const mItem of avail) {
        const qMAfterF =
          (rem.get(mItem.id) ?? 0) - (mItem.id === fItem.id ? 1 : 0);
        const maxPerRow = Math.min(
          Math.floor(qMAfterF / 2),
          Math.floor(
            (corridorW + gap + eps) / Math.max(0.5, mItem.targetCm.w + gap),
          ),
        );
        if (maxPerRow < 1) continue;
        const minH = Math.min(fItem.targetCm.h, mItem.targetCm.h);
        const maxH = Math.max(fItem.targetCm.h, mItem.targetCm.h);
        if (minH / maxH < strictHeightRatio) continue;

        const usedW = hw + maxPerRow * mItem.targetCm.w + maxPerRow * gap;
        if (usedW > printableW + eps) continue;
        const catM = classifyPart(mItem);
        const sameCat = catF === catM;

        const consume = new Map<string, number>();
        addConsume(consume, fItem.id, 1);
        addConsume(consume, mItem.id, maxPerRow * 2);

        const gk = `${sameCat ? catF : "mixed"}_F1_${fItem.id}_${mItem.id}x${maxPerRow}`;
        const mid = Array.from({ length: maxPerRow }, () => mItem);
        consider({
          rows: [
            {
              singleFold: { pair, side: "right", isSecondOfPair: false },
              middle: mid,
              usedWidthCm: usedW,
              maxHeightCm: maxH,
              minHeightCm: minH,
              category: sameCat ? catF : "mixed",
              groupKey: gk,
            },
            {
              // Baris pasangan menaruh lipatan di tepi KIRI agar puncak lengkungan lengan geser setengah lebar
              // dan masuk persis ke lembah antara 2 lengan baris atasnya ("adu lengan")!
              singleFold: { pair, side: "left", isSecondOfPair: true },
              middle: mid,
              usedWidthCm: usedW,
              maxHeightCm: maxH,
              minHeightCm: minH,
              category: sameCat ? catF : "mixed",
              groupKey: gk,
            },
          ],
          consume,
          score: scoreRow(
            usedW,
            printableW,
            minH,
            maxH,
            sameCat,
            true,
            opts.foldPreferenceBonus,
          ),
        });

        // 4a-combo) Jika baris 1-sisi lipatan badan menyisakan celah >= 10 cm di tepi seberang
        // (mis. 28 + 56 = 84 cm di kain 110 cm -> sisa 26 cm), isi tepi seberang dengan
        // tumpukan 2-3 separuh lengan (mis. 21.5 cm -> total 105.5 cm = 96% penuh)!
        const remOppW = printableW - usedW - gap;
        if (
          opts.allowFlankFoldStack &&
          catF === "body" &&
          catM === "body" &&
          remOppW >= 10
        ) {
          const fittingOpp = avail
            .filter((s) => {
              if (s.id === fItem.id || s.id === mItem.id) return false;
              const p = foldPairs.get(s.id);
              if (!p) return false;
              return (
                halfWidthOf(p) <= remOppW + eps &&
                s.targetCm.h <= maxH * 0.65
              );
            })
            .sort(
              (a, b) =>
                halfWidthOf(foldPairs.get(b.id)!) -
                  halfWidthOf(foldPairs.get(a.id)!) ||
                b.targetCm.h - a.targetCm.h,
            );

          if (fittingOpp.length > 0) {
            const oppPairs: FoldPair[] = [];
            const oppConsume = new Map<string, number>(consume);
            let stackH = 0;
            let maxOppHw = 0;
            const maxAllowedH = maxH * 1.15;
            for (const s of fittingOpp) {
              const p = foldPairs.get(s.id)!;
              const oppHw = halfWidthOf(p);
              const availS = (rem.get(s.id) ?? 0) - (oppConsume.get(s.id) ?? 0);
              for (let c = 0; c < availS; c++) {
                if (oppPairs.length >= 3) break;
                const nextH =
                  oppPairs.length === 0
                    ? s.targetCm.h
                    : stackH + gap + s.targetCm.h;
                if (nextH <= maxAllowedH) {
                  oppPairs.push(p);
                  addConsume(oppConsume, s.id, 1);
                  stackH = nextH;
                  if (oppHw > maxOppHw) maxOppHw = oppHw;
                } else {
                  break;
                }
              }
            }

            if (oppPairs.length >= 2) {
              const comboW = usedW + gap + maxOppHw;
              const effH = Math.max(maxH, stackH);
              const comboGk = `body_F1O_${fItem.id}_${mItem.id}x${maxPerRow}_${oppPairs[0].sourceId}x${oppPairs.length}`;
              consider({
                rows: [
                  {
                    singleFold: { pair, side: "right", isSecondOfPair: false },
                    oppositeFoldStack: { items: oppPairs, side: "left" },
                    middle: mid,
                    usedWidthCm: comboW,
                    maxHeightCm: effH,
                    minHeightCm: Math.min(minH, stackH),
                    category: "body",
                    groupKey: comboGk,
                  },
                  {
                    singleFold: { pair, side: "left", isSecondOfPair: true },
                    oppositeFoldStack: { items: oppPairs, side: "right" },
                    middle: mid,
                    usedWidthCm: comboW,
                    maxHeightCm: effH,
                    minHeightCm: Math.min(minH, stackH),
                    category: "body",
                    groupKey: comboGk,
                  },
                ],
                consume: oppConsume,
                score: scoreRow(
                  comboW,
                  printableW,
                  Math.min(minH, stackH),
                  effH,
                  true,
                  true,
                  opts.foldPreferenceBonus +
                    (opts.prioritizeOrphanFlank ? 0.35 : 0.14),
                ),
              });
            }
          }
        }
      }

      // 4b) 2 jenis di bagian utuh + 1 separuh di tepi (mis. 44 + 41 + 20.5 = 105.5 cm)
      for (let i = 0; i < avail.length; i++) {
        const m1 = avail[i];
        const q1 = (rem.get(m1.id) ?? 0) - (m1.id === fItem.id ? 1 : 0);
        if (q1 < 2) continue;
        for (let j = i + 1; j < avail.length; j++) {
          const m2 = avail[j];
          const q2 = (rem.get(m2.id) ?? 0) - (m2.id === fItem.id ? 1 : 0);
          if (q2 < 2) continue;
          const minH = Math.min(fItem.targetCm.h, m1.targetCm.h, m2.targetCm.h);
          const maxH = Math.max(fItem.targetCm.h, m1.targetCm.h, m2.targetCm.h);
          if (minH / maxH < strictHeightRatio) continue;

          const usedW = hw + m1.targetCm.w + m2.targetCm.w + 2 * gap;
          if (usedW > printableW + eps) continue;
          const cat1 = classifyPart(m1);
          const cat2 = classifyPart(m2);
          const sameCat = catF === cat1 && catF === cat2;

          const consume = new Map<string, number>();
          addConsume(consume, fItem.id, 1);
          addConsume(consume, m1.id, 2);
          addConsume(consume, m2.id, 2);

          const gk = `${sameCat ? catF : "mixed"}_F1M_${fItem.id}_${m1.id}_${m2.id}`;
          const mid = [m1, m2];
          consider({
            rows: [
              {
                singleFold: { pair, side: "right", isSecondOfPair: false },
                middle: mid,
                usedWidthCm: usedW,
                maxHeightCm: maxH,
                minHeightCm: minH,
                category: sameCat ? catF : "mixed",
                groupKey: gk,
              },
              {
                singleFold: { pair, side: "left", isSecondOfPair: true },
                middle: mid,
                usedWidthCm: usedW,
                maxHeightCm: maxH,
                minHeightCm: minH,
                category: sameCat ? catF : "mixed",
                groupKey: gk,
              },
            ],
            consume,
            score: scoreRow(
              usedW,
              printableW,
              minH,
              maxH,
              sameCat,
              true,
              opts.foldPreferenceBonus,
            ),
          });
        }
      }

      // 4c) Lintas-item 2.5 lengan selang-seling kiri-kanan (persis pola blok lengan rapat):
      // Mengizinkan 4 lengan dari item berbeda (mis. lengan kiri qty=1 + lengan kanan qty=1 + ukuran lain)
      // mengisi 2 baris berpasangan: [½ fItem KIRI + 2 lengan] & [2 lengan + ½ fItem KANAN]!
      if (catF === "sleeve") {
        const pool: DesignItem[] = [];
        const sleeveCandidates = avail
          .filter((it) => {
            if (classifyPart(it) !== "sleeve") return false;
            const minH = Math.min(fItem.targetCm.h, it.targetCm.h);
            const maxH = Math.max(fItem.targetCm.h, it.targetCm.h);
            return minH / maxH >= strictHeightRatio;
          })
          .sort((a, b) => b.targetCm.w - a.targetCm.w || b.targetCm.h - a.targetCm.h);

        for (const it of sleeveCandidates) {
          const availQ = (rem.get(it.id) ?? 0) - (it.id === fItem.id ? 1 : 0);
          for (let c = 0; c < Math.min(availQ, 4); c++) {
            pool.push(it);
          }
        }

        if (pool.length >= 4) {
          const pickRowMid = (available: DesignItem[]): DesignItem[] => {
            const chosen: DesignItem[] = [];
            let curW = 0;
            for (let idx = 0; idx < available.length; ) {
              const cand = available[idx];
              const nextW =
                chosen.length === 0 ? cand.targetCm.w : curW + gap + cand.targetCm.w;
              if (nextW <= corridorW + eps) {
                chosen.push(cand);
                curW = nextW;
                available.splice(idx, 1);
              } else {
                idx++;
              }
            }
            return chosen;
          };

          const remPool = [...pool];
          const row1Mid = pickRowMid(remPool);
          const row2Mid = pickRowMid(remPool);

          if (row1Mid.length >= 2 && row2Mid.length >= 2) {
            const usedW1 =
              hw +
              row1Mid.reduce((s, it) => s + it.targetCm.w, 0) +
              row1Mid.length * gap;
            const usedW2 =
              hw +
              row2Mid.reduce((s, it) => s + it.targetCm.w, 0) +
              row2Mid.length * gap;
            const allParts = [fItem, ...row1Mid, ...row2Mid];
            const minH = Math.min(...allParts.map((it) => it.targetCm.h));
            const maxH = Math.max(...allParts.map((it) => it.targetCm.h));
            const avgUsedW = (usedW1 + usedW2) * 0.5;

            const consume = new Map<string, number>();
            addConsume(consume, fItem.id, 1);
            for (const it of row1Mid) addConsume(consume, it.id, 1);
            for (const it of row2Mid) addConsume(consume, it.id, 1);

            const gk = `sleeve_F1X_${fItem.id}_${row1Mid[0].id}_${row2Mid[0].id}`;
            consider({
              rows: [
                {
                  singleFold: { pair, side: "left", isSecondOfPair: false },
                  middle: row1Mid,
                  usedWidthCm: usedW1,
                  maxHeightCm: Math.max(
                    fItem.targetCm.h,
                    ...row1Mid.map((it) => it.targetCm.h),
                  ),
                  minHeightCm: Math.min(
                    fItem.targetCm.h,
                    ...row1Mid.map((it) => it.targetCm.h),
                  ),
                  category: "sleeve",
                  groupKey: gk,
                },
                {
                  singleFold: { pair, side: "right", isSecondOfPair: true },
                  middle: row2Mid,
                  usedWidthCm: usedW2,
                  maxHeightCm: Math.max(
                    fItem.targetCm.h,
                    ...row2Mid.map((it) => it.targetCm.h),
                  ),
                  minHeightCm: Math.min(
                    fItem.targetCm.h,
                    ...row2Mid.map((it) => it.targetCm.h),
                  ),
                  category: "sleeve",
                  groupKey: gk,
                },
              ],
              consume,
              score:
                scoreRow(
                  avgUsedW,
                  printableW,
                  minH,
                  maxH,
                  true,
                  true,
                  opts.foldPreferenceBonus,
                ) + 0.08,
            });
          }
        }
      }
    }

    // 6) Baris Kombo Simetris Tepi Lipatan: 1 Badan Lebar di tengah + tumpukan 2–3 separuh lengan di tepi kiri & kanan!
    // Contoh: 22 (separuh lengan XXL) + 58 (badan XXL) + 22 (separuh lengan XXL) = 102 cm!
    if (opts.allowFlankFoldStack) {
      for (const body of avail) {
        if (classifyPart(body) !== "body") continue;
        const sideAvailEach = (printableW - body.targetCm.w - 2 * gap) * 0.5;
        if (sideAvailEach < 8) continue;

        const fittingShort = avail
          .filter((s) => {
            if (s.id === body.id) return false;
            const p = foldPairs.get(s.id);
            if (!p) return false;
            return (
              halfWidthOf(p) <= sideAvailEach + eps &&
              s.targetCm.h <= body.targetCm.h * 0.65
            );
          })
          .sort(
            (a, b) =>
              halfWidthOf(foldPairs.get(b.id)!) -
                halfWidthOf(foldPairs.get(a.id)!) ||
              b.targetCm.h - a.targetCm.h,
          );

        if (fittingShort.length === 0) continue;

        const flankPairs: FoldPair[] = [];
        const flankConsume = new Map<string, number>([[body.id, 1]]);
        let stackH = 0;
        let stackArea = 0;
        let maxHalfW = 0;
        const maxAllowedH = body.targetCm.h * 1.15;
        const bodyIsOrphan = isOrphanBody(body);
        const maxFlankCount = bodyIsOrphan ? maxSleevesPerOrphan : 3;

        for (const s of fittingShort) {
          const pair = foldPairs.get(s.id)!;
          const hw = halfWidthOf(pair);
          const availS = (rem.get(s.id) ?? 0) - (flankConsume.get(s.id) ?? 0);
          for (let c = 0; c < availS; c++) {
            if (flankPairs.length >= maxFlankCount) break;
            const nextH =
              flankPairs.length === 0
                ? s.targetCm.h
                : stackH + gap + s.targetCm.h;
            if (nextH <= maxAllowedH) {
              flankPairs.push(pair);
              addConsume(flankConsume, s.id, 1);
              stackH = nextH;
              stackArea += s.targetCm.w * s.targetCm.h;
              if (hw > maxHalfW) maxHalfW = hw;
            } else {
              break;
            }
          }
        }

        if (flankPairs.length >= 2) {
          const effH = Math.max(body.targetCm.h, stackH);
          const areaFill =
            (body.targetCm.w * body.targetCm.h + stackArea) /
            Math.max(1, printableW * effH);
          const usedW = body.targetCm.w + 2 * maxHalfW + 2 * gap;
          consider({
            rows: [
              {
                middle: [body],
                flankFoldStack: { items: flankPairs },
                usedWidthCm: usedW,
                maxHeightCm: effH,
                minHeightCm: Math.min(body.targetCm.h, stackH),
                category: "body",
                groupKey: `body_FF_${body.id}_${flankPairs[0].sourceId}x${flankPairs.length}`,
              },
            ],
            consume: flankConsume,
            score:
              areaFill * 1.15 +
              (Math.min(body.targetCm.h, stackH) / effH) * 0.28 +
              0.08 +
              opts.foldPreferenceBonus +
              (bodyIsOrphan ? (opts.prioritizeOrphanFlank ? 0.92 : 0.42) : 0),
          });
        }
      }
    }
  }

  // 5) Baris Kombo Rapi: 1 Badan Lebar (> W/2) + Kolom 2–3 Lengan utuh bertumpuk vertikal di sampingnya
  if (opts.allowSideStack) {
    for (const body of avail) {
      if (classifyPart(body) !== "body") continue;
      const remW = printableW - body.targetCm.w - gap;
      if (remW < 15) continue;

      const fittingShort = avail
        .filter(
          (s) =>
            s.id !== body.id &&
            s.targetCm.w <= remW + eps &&
            s.targetCm.h <= body.targetCm.h * 0.65,
        )
        .sort(
          (a, b) => b.targetCm.w - a.targetCm.w || b.targetCm.h - a.targetCm.h,
        );

      if (fittingShort.length === 0) continue;

      const stackItems: DesignItem[] = [];
      const stackConsume = new Map<string, number>([[body.id, 1]]);
      let stackH = 0;
      let stackArea = 0;
      let maxStackW = 0;
      const maxAllowedH = body.targetCm.h * 1.15;
      const bodyIsOrphan = isOrphanBody(body);
      const maxStackCount = bodyIsOrphan ? maxSleevesPerOrphan : 3;

      for (const s of fittingShort) {
        const availS = (rem.get(s.id) ?? 0) - (stackConsume.get(s.id) ?? 0);
        for (let c = 0; c < availS; c++) {
          if (stackItems.length >= maxStackCount) break;
          const nextH =
            stackItems.length === 0
              ? s.targetCm.h
              : stackH + gap + s.targetCm.h;
          if (nextH <= maxAllowedH) {
            stackItems.push(s);
            addConsume(stackConsume, s.id, 1);
            stackH = nextH;
            stackArea += s.targetCm.w * s.targetCm.h;
            if (s.targetCm.w > maxStackW) maxStackW = s.targetCm.w;
          } else {
            break;
          }
        }
      }

      if (stackItems.length >= 2) {
        const effH = Math.max(body.targetCm.h, stackH);
        const areaFill =
          (body.targetCm.w * body.targetCm.h + stackArea) /
          Math.max(1, printableW * effH);
        const usedW = body.targetCm.w + gap + maxStackW;
        consider({
          rows: [
            {
              middle: [body],
              sideStack: { items: stackItems, side: "right" },
              usedWidthCm: usedW,
              maxHeightCm: effH,
              minHeightCm: Math.min(body.targetCm.h, stackH),
              category: "body",
              groupKey: `body_CS_${body.id}_${stackItems[0].id}x${stackItems.length}`,
            },
          ],
          consume: stackConsume,
          score:
            areaFill * 1.15 +
            (Math.min(body.targetCm.h, stackH) / effH) * 0.28 +
            0.06 +
            (bodyIsOrphan ? (opts.prioritizeOrphanFlank ? 0.88 : 0.38) : 0),
        });
      }
    }
  }

  return best;
}

/**
 * Mengubah baris lengan 2-pola (mis. 41 + 41 = 82 cm) menjadi simetris 3-kolom
 * (`20.5 kiri + 41 tengah + 20.5 kanan`) agar sejajar dengan blok 3-kolom di bawahnya
 * dan bagian tengahnya bisa masuk ke lekuk leher badan di bawahnya!
 */
function applySleeveTwoFoldAlign(
  rows: RowBlueprint[],
  foldPairs: Map<string, FoldPair>,
  printableW: number,
  gap: number,
  allowSplit2: boolean,
): RowBlueprint[] {
  if (!allowSplit2) return rows;
  return rows.map((r) => {
    if (
      r.category === "sleeve" &&
      !r.leftFold &&
      !r.rightFold &&
      !r.singleFold &&
      r.middle.length === 2
    ) {
      const splitTarget = foldPairs.has(r.middle[1].id)
        ? r.middle[1]
        : foldPairs.has(r.middle[0].id)
          ? r.middle[0]
          : null;
      if (!splitTarget) return r;
      const keepItem = splitTarget === r.middle[1] ? r.middle[0] : r.middle[1];
      const pair = foldPairs.get(splitTarget.id)!;
      const hw = halfWidthOf(pair);
      const usedW = 2 * hw + keepItem.targetCm.w + 2 * gap;
      if (usedW <= printableW + 0.15) {
        return {
          ...r,
          leftFold: pair,
          rightFold: pair,
          middle: [keepItem],
          usedWidthCm: usedW,
        };
      }
    }
    return r;
  });
}

/**
 * Menggeser baris badan utuh secara selang-seling menjadi `separuh kiri + utuh tengah + separuh kanan`
 * (seperti TES1122.cdr* biru, berlaku untuk `54+54`, `51+51`, maupun `57+51` -> `25.5 + 57 + 25.5 = 108 cm`!)
 * agar bahu baris bawah masuk jauh lebih dalam ke celah antara 2 badan baris atas!
 */
function applyAlternatingBodyFoldShift(
  rows: RowBlueprint[],
  foldPairs: Map<string, FoldPair>,
  printableW: number,
  gap: number,
  allowSplit2: boolean,
  everyRow = false,
): RowBlueprint[] {
  if (!allowSplit2) return rows;
  const out = [...rows];
  let bodyRowCounter = 0;

  for (let i = 0; i < out.length; i++) {
    const r = out[i];
    if (
      r.category === "body" &&
      !r.leftFold &&
      !r.rightFold &&
      !r.singleFold &&
      !r.sideStack &&
      !r.flankFoldStack &&
      r.middle.length >= 2
    ) {
      const shouldShift = everyRow || bodyRowCounter % 2 === 1;
      bodyRowCounter++;
      if (!shouldShift) continue;

      // Pilih 1 pola paling sempit di baris ini untuk dibelah ke tepi kiri & kanan, sisanya tetap utuh di tengah
      let splitIdx = -1;
      let minW = Infinity;
      for (let m = 0; m < r.middle.length; m++) {
        if (foldPairs.has(r.middle[m].id) && r.middle[m].targetCm.w < minW) {
          minW = r.middle[m].targetCm.w;
          splitIdx = m;
        }
      }
      if (splitIdx < 0) continue;

      const pair = foldPairs.get(r.middle[splitIdx].id)!;
      const pairFoldW = pair.leftHalf.targetCm.w + pair.rightHalf.targetCm.w;
      const restMid = r.middle.filter((_, idx) => idx !== splitIdx);
      const usedW =
        pairFoldW +
        restMid.reduce((s, it) => s + it.targetCm.w, 0) +
        (restMid.length + 1) * gap;
      if (usedW <= printableW + 0.25) {
        out[i] = {
          ...r,
          leftFold: pair,
          rightFold: pair,
          middle: restMid,
          usedWidthCm: usedW,
        };
      }
    }
  }
  return out;
}

/**
 * Selang-seling murni baris badan `Utuh (A + B) <-> Belah Tepi (½B + A + ½B)`:
 * Berbeda dari `applyAlternatingBodyFoldShift`, fungsi ini juga MENGEMBALIKAN baris yang
 * sebelumnya sudah terbelah ke bentuk `Utuh` bila gilirannya `Utuh`, sehingga 2 baris badan
 * berurutan TIDAK PERNAH bertabrakan bahu-ketemu-bahu (hemat ±4–8 cm per sambungan)!
 */
function applyStrictAlternatingBodyFold(
  rows: RowBlueprint[],
  foldPairs: Map<string, FoldPair>,
  allItemById: Map<string, DesignItem>,
  printableW: number,
  gap: number,
  startShifted: boolean,
): RowBlueprint[] {
  const out = [...rows];
  let bodyRowCounter = 0;

  for (let i = 0; i < out.length; i++) {
    const r = out[i];
    if (
      r.category !== "body" ||
      r.singleFold ||
      r.sideStack ||
      r.flankFoldStack ||
      r.oppositeFoldStack
    ) {
      continue;
    }

    const isCurrentlyFolded = Boolean(
      r.leftFold && r.rightFold && r.leftFold.sourceId === r.rightFold.sourceId,
    );
    const shouldShift = (bodyRowCounter % 2 === 1) !== startShifted;
    bodyRowCounter++;

    if (shouldShift && !isCurrentlyFolded && r.middle.length >= 2) {
      let splitIdx = -1;
      let minW = Infinity;
      for (let m = 0; m < r.middle.length; m++) {
        if (foldPairs.has(r.middle[m].id) && r.middle[m].targetCm.w < minW) {
          minW = r.middle[m].targetCm.w;
          splitIdx = m;
        }
      }
      if (splitIdx < 0) continue;
      const pair = foldPairs.get(r.middle[splitIdx].id)!;
      const pairFoldW = pair.leftHalf.targetCm.w + pair.rightHalf.targetCm.w;
      const restMid = r.middle.filter((_, idx) => idx !== splitIdx);
      const usedW =
        pairFoldW +
        restMid.reduce((s, it) => s + it.targetCm.w, 0) +
        (restMid.length + 1) * gap;
      if (usedW <= printableW + 0.25) {
        out[i] = {
          ...r,
          leftFold: pair,
          rightFold: pair,
          middle: restMid,
          usedWidthCm: usedW,
        };
      }
    } else if (!shouldShift && isCurrentlyFolded && r.leftFold) {
      const origItem = allItemById.get(r.leftFold.sourceId);
      if (!origItem) continue;
      const newMid = [...r.middle, origItem];
      const usedW =
        newMid.reduce((s, it) => s + it.targetCm.w, 0) +
        Math.max(0, newMid.length - 1) * gap;
      if (usedW <= printableW + 0.15) {
        out[i] = {
          ...r,
          leftFold: undefined,
          rightFold: undefined,
          middle: newMid,
          usedWidthCm: usedW,
        };
      }
    }
  }
  return out;
}

interface RowInstanceSpec {
  item: DesignItem;
  xCm: number;
  localYCm: number;
  rot: 0 | 180;
  tag: "whole" | "foldL" | "foldR";
  foldSourceId?: string;
}

function buildRowInstanceSpecs(
  row: RowBlueprint,
  rot: 0 | 180,
  leftEdgeX: number,
  rightEdgeX: number,
  gap: number,
  forceSingleFoldSide?: "left" | "right",
): RowInstanceSpec[] {
  const specs: RowInstanceSpec[] = [];

  if (row.flankFoldStack && row.middle.length === 1) {
    const body = row.middle[0];
    const bodyRot = alignItemRot(body, rot);
    const bodyX =
      leftEdgeX + Math.max(0, (rightEdgeX - leftEdgeX - body.targetCm.w) * 0.5);
    specs.push({
      item: body,
      xCm: bodyX,
      localYCm: 0,
      rot: bodyRot,
      tag: "whole",
    });

    let curLY = 0;
    let curRY = 0;
    for (let i = 0; i < row.flankFoldStack.items.length; i++) {
      const pair = row.flankFoldStack.items[i];
      const baseRot: 0 | 180 = i % 2 === 1 ? (rot === 0 ? 180 : 0) : rot;
      const sRot = alignPairRot(pair, baseRot);
      const lItem = pickFoldHalfForEdge(pair, "left", sRot);
      const rItem = pickFoldHalfForEdge(pair, "right", sRot);
      specs.push({
        item: lItem,
        xCm: leftEdgeX,
        localYCm: curLY,
        rot: sRot,
        tag: "foldL",
        foldSourceId: pair.sourceId,
      });
      specs.push({
        item: rItem,
        xCm: rightEdgeX - rItem.targetCm.w,
        localYCm: curRY,
        rot: sRot,
        tag: "foldR",
        foldSourceId: pair.sourceId,
      });
      curLY += lItem.targetCm.h + gap;
      curRY += rItem.targetCm.h + gap;
    }
    return specs;
  }

  if (row.sideStack && row.middle.length === 1) {
    const body = row.middle[0];
    const bodyRot = alignItemRot(body, rot);
    const stackOnRight = row.sideStack.side === "right";
    const bodyX = stackOnRight ? leftEdgeX : rightEdgeX - body.targetCm.w;
    specs.push({
      item: body,
      xCm: bodyX,
      localYCm: 0,
      rot: bodyRot,
      tag: "whole",
    });

    const colLeft = stackOnRight
      ? leftEdgeX + body.targetCm.w + gap
      : leftEdgeX;
    const colRight = stackOnRight
      ? rightEdgeX
      : rightEdgeX - body.targetCm.w - gap;
    const colW = Math.max(0, colRight - colLeft);

    let curY = 0;
    for (let i = 0; i < row.sideStack.items.length; i++) {
      const sItem = row.sideStack.items[i];
      const sX = colLeft + Math.max(0, (colW - sItem.targetCm.w) * 0.5);
      const baseRot: 0 | 180 = i % 2 === 1 ? (rot === 0 ? 180 : 0) : rot;
      const sRot = alignItemRot(sItem, baseRot);
      specs.push({
        item: sItem,
        xCm: sX,
        localYCm: curY,
        rot: sRot,
        tag: "whole",
      });
      curY += sItem.targetCm.h + gap;
    }
    return specs;
  }

  let corLeft = leftEdgeX;
  let corRight = rightEdgeX;

  if (row.leftFold && row.rightFold) {
    const lRot = alignPairRot(row.leftFold, rot);
    const rRot = alignPairRot(row.rightFold, rot);
    const lItem = pickFoldHalfForEdge(row.leftFold, "left", lRot);
    const rItem = pickFoldHalfForEdge(row.rightFold, "right", rRot);
    specs.push({
      item: lItem,
      xCm: leftEdgeX,
      localYCm: 0,
      rot: lRot,
      tag: "foldL",
      foldSourceId: row.leftFold.sourceId,
    });
    specs.push({
      item: rItem,
      xCm: rightEdgeX - rItem.targetCm.w,
      localYCm: 0,
      rot: rRot,
      tag: "foldR",
      foldSourceId: row.rightFold.sourceId,
    });
    corLeft = leftEdgeX + lItem.targetCm.w + gap;
    corRight = rightEdgeX - rItem.targetCm.w - gap;
  } else if (row.singleFold && row.oppositeFoldStack) {
    // Baris kombo 1-sisi lipatan badan + tumpukan separuh lengan di tepi seberang (mis. 28 + 56 + 21.5 = 105.5 cm)
    const sfSide = forceSingleFoldSide ?? row.singleFold.side;
    const oppSide: "left" | "right" = sfSide === "left" ? "right" : "left";
    const sfRot = alignPairRot(row.singleFold.pair, rot);
    const fItem = pickFoldHalfForEdge(row.singleFold.pair, sfSide, sfRot);
    const maxOppW = Math.max(
      ...row.oppositeFoldStack.items.map((p) => halfWidthOf(p)),
    );
    const sfLeft = sfSide === "left" ? leftEdgeX : rightEdgeX - fItem.targetCm.w;
    const midStartX =
      sfSide === "left"
        ? leftEdgeX + fItem.targetCm.w + gap
        : leftEdgeX + maxOppW + gap;

    // 1) Badan tengah diletakkan pertama (index 0) agar jadi patokan turun vertikal di stackRowsTrueShape
    let curX = midStartX;
    for (const m of row.middle) {
      specs.push({
        item: m,
        xCm: curX,
        localYCm: 0,
        rot: alignItemRot(m, rot),
        tag: "whole",
      });
      curX += m.targetCm.w + gap;
    }

    // 2) Separuh badan di tepi lipatan sfSide
    specs.push({
      item: fItem,
      xCm: sfLeft,
      localYCm: 0,
      rot: sfRot,
      tag: sfSide === "left" ? "foldL" : "foldR",
      foldSourceId: row.singleFold.pair.sourceId,
    });

    // 3) Tumpukan 2-3 separuh lengan di tepi seberang oppSide
    let curY = 0;
    for (let k = 0; k < row.oppositeFoldStack.items.length; k++) {
      const p = row.oppositeFoldStack.items[k];
      const baseRot: 0 | 180 = k % 2 === 0 ? rot : rot === 180 ? 0 : 180;
      const sRot = alignPairRot(p, baseRot);
      const oItem = pickFoldHalfForEdge(p, oppSide, sRot);
      specs.push({
        item: oItem,
        xCm: oppSide === "left" ? leftEdgeX : rightEdgeX - oItem.targetCm.w,
        localYCm: curY,
        rot: sRot,
        tag: oppSide === "left" ? "foldL" : "foldR",
        foldSourceId: p.sourceId,
      });
      curY += oItem.targetCm.h + gap;
    }
    return specs;
  } else if (row.singleFold) {
    const side = forceSingleFoldSide ?? row.singleFold.side;
    const sfRot = alignPairRot(row.singleFold.pair, rot);
    const fItem = pickFoldHalfForEdge(row.singleFold.pair, side, sfRot);
    if (side === "left") {
      specs.push({
        item: fItem,
        xCm: leftEdgeX,
        localYCm: 0,
        rot: sfRot,
        tag: "foldL",
        foldSourceId: row.singleFold.pair.sourceId,
      });
      corLeft = leftEdgeX + fItem.targetCm.w + gap;
    } else {
      specs.push({
        item: fItem,
        xCm: rightEdgeX - fItem.targetCm.w,
        localYCm: 0,
        rot: sfRot,
        tag: "foldR",
        foldSourceId: row.singleFold.pair.sourceId,
      });
      corRight = rightEdgeX - fItem.targetCm.w - gap;
    }
  }

  const totalMidW =
    row.middle.reduce((s, it) => s + it.targetCm.w, 0) +
    Math.max(0, row.middle.length - 1) * gap;
  // Rapatkan potongan tengah langsung menempel ke batas kiri koridor (corLeft) agar membentuk
  // 1 garis potong bersama (tidak terpecah jadi 2 celah kosong di kiri dan kanan)!
  const startX = corLeft;
  void totalMidW;
  void corRight;

  let curX = startX;
  for (const m of row.middle) {
    specs.push({
      item: m,
      xCm: curX,
      localYCm: 0,
      rot: alignItemRot(m, rot),
      tag: "whole",
    });
    curX += m.targetCm.w + gap;
  }

  return specs;
}

/**
 * Menumpuk daftar baris secara vertikal dengan true-shape `alphaMask` interlock (0° vs 180°).
 * Untuk baris kombo (flankFoldStack / sideStack), setiap potongan di kolom samping didorong
 * satu per satu agar saling mengunci rapat di dalam tinggi badan!
 */
function stackRowsTrueShape(
  rows: RowBlueprint[],
  config: GangSheetConfig,
  firstRowRot?: 0 | 180,
  tieBreakRot: 0 | 180 | "alt" = "alt",
): { result: PackingResult; usedFoldIds: Set<string> } {
  const t0 = performance.now();
  const sideM = config.sideMarginCm;
  const topM = config.topBottomMarginCm;
  const gap = Math.max(0, config.gapCm);
  const leftEdgeX = sideM;
  const rightEdgeX = config.rollWidthCm - sideM;
  const printableW = rightEdgeX - leftEdgeX;

  const estTotalH = rows.reduce((s, r) => s + r.maxHeightCm + gap, 0) + 30;
  const gridW = Math.max(1, Math.ceil(printableW * GRID_CELLS_PER_CM) + 2);
  const gridH = Math.max(1, Math.ceil(estTotalH * GRID_CELLS_PER_CM) + 8);
  const grid = new Uint16Array(gridW * gridH);

  const rasterCache = new Map<string, Raster>();
  const getRaster = (item: DesignItem, rot: 0 | 180): Raster => {
    const key = `${item.id}|${rot}`;
    const hit = rasterCache.get(key);
    if (hit) return hit;
    const r = buildRaster(item, rot, gap);
    rasterCache.set(key, r);
    return r;
  };

  const fitsPiece = (r: Raster, gx: number, gy: number): boolean => {
    if (gy < 0 || gy + r.hCells > gridH) return false;
    const xStart = Math.max(0, gx);
    for (let cy = 0; cy < r.hCells; cy++) {
      const rowG = (gy + cy) * gridW;
      const rowR = cy * r.wCells;
      for (let cx = 0; cx < r.wCells; cx++) {
        if (r.cells[rowR + cx] === 1) {
          const tx = xStart + cx;
          if (tx < gridW && grid[rowG + tx] !== 0) return false;
        }
      }
    }
    return true;
  };

  const stampPiece = (r: Raster, gx: number, gy: number, delta: 1 | -1 = 1) => {
    const xStart = Math.max(0, gx);
    for (let cy = 0; cy < r.hCells; cy++) {
      const ty = gy + cy;
      if (ty < 0 || ty >= gridH) continue;
      const rowG = ty * gridW;
      const rowR = cy * r.wCells;
      for (let cx = 0; cx < r.wCells; cx++) {
        if (r.cells[rowR + cx] === 1) {
          const tx = xStart + cx;
          if (tx < gridW)
            grid[rowG + tx] = Math.max(0, grid[rowG + tx] + delta);
        }
      }
    }
  };

  const placedItems: PlacedItem[] = [];
  const placedMeta: Array<{
    item: DesignItem;
    gx: number;
    gy: number;
    rot: 0 | 180;
    raster: Raster;
    tag: "whole" | "foldL" | "foldR";
  }> = [];
  const usedFoldIds = new Set<string>();
  let currentMaxCellY = 0;
  let seq = 0;
  let prevRowRot: 0 | 180 = firstRowRot ?? 180;

  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    const prefFirst: 0 | 180 =
      row.category === "sleeve" && row.singleFold
        ? row.singleFold.isSecondOfPair
          ? 0
          : 180
        : tieBreakRot === "alt"
          ? prevRowRot === 180
            ? 0
            : 180
          : tieBreakRot;
    const altTie: 0 | 180 = prefFirst === 180 ? 0 : 180;
    const preferredRots: Array<0 | 180> =
      ri === 0 && firstRowRot !== undefined
        ? row.category === "sleeve" && row.singleFold && !row.singleFold.isSecondOfPair
          ? [180]
          : [firstRowRot]
        : row.category === "sleeve" && row.singleFold
          ? row.singleFold.isSecondOfPair
            ? [0]
            : [180]
          : [prefFirst, altTie];

    let bestChoice: {
      specs: RowInstanceSpec[];
      rasters: Raster[];
      gxs: number[];
      placedGys: number[];
      newMaxCellY: number;
      chosenRot: 0 | 180;
    } | null = null;

    for (const rot of preferredRots) {
      const specs = buildRowInstanceSpecs(row, rot, leftEdgeX, rightEdgeX, gap);
      const rasters = specs.map((sp) => getRaster(sp.item, sp.rot));
      const gxs = specs.map((sp) =>
        Math.max(0, Math.round((sp.xCm - sideM) * GRID_CELLS_PER_CM)),
      );
      const localGys = specs.map((sp) =>
        Math.max(0, Math.round(sp.localYCm * GRID_CELLS_PER_CM)),
      );

      let placedGys: number[];
      if (
        (row.sideStack || row.flankFoldStack || row.oppositeFoldStack) &&
        specs.length >= 2
      ) {
        let bodyGy = Math.min(gridH - 1, currentMaxCellY);
        while (bodyGy >= 4 && fitsPiece(rasters[0], gxs[0], bodyGy - 4)) {
          bodyGy -= 4;
        }
        while (bodyGy > 0 && fitsPiece(rasters[0], gxs[0], bodyGy - 1)) {
          bodyGy -= 1;
        }
        placedGys = [bodyGy];
        const tempPlaced: Array<{ r: Raster; gx: number; gy: number }> = [
          { r: rasters[0], gx: gxs[0], gy: bodyGy },
        ];
        const overlapsTemp = (r: Raster, gx: number, gy: number): boolean => {
          for (const prev of tempPlaced) {
            if (
              gx >= prev.gx + prev.r.wCells ||
              gx + r.wCells <= prev.gx ||
              gy >= prev.gy + prev.r.hCells ||
              gy + r.hCells <= prev.gy
            ) {
              continue;
            }
            const x0 = Math.max(gx, prev.gx);
            const x1 = Math.min(gx + r.wCells, prev.gx + prev.r.wCells);
            const y0 = Math.max(gy, prev.gy);
            const y1 = Math.min(gy + r.hCells, prev.gy + prev.r.hCells);
            for (let y = y0; y < y1; y++) {
              const rRow = (y - gy) * r.wCells;
              const pRow = (y - prev.gy) * prev.r.wCells;
              for (let x = x0; x < x1; x++) {
                if (
                  r.cells[rRow + (x - gx)] === 1 &&
                  prev.r.cells[pRow + (x - prev.gx)] === 1
                ) {
                  return true;
                }
              }
            }
          }
          return false;
        };

        let leftPrevBottom = bodyGy;
        let rightPrevBottom = bodyGy;
        for (let k = 1; k < specs.length; k++) {
          const isLeft = specs[k].tag === "foldL";
          const startBottom = isLeft ? leftPrevBottom : rightPrevBottom;
          let sGy = Math.min(gridH - 1, Math.max(currentMaxCellY, startBottom));
          const minAllowed = Math.max(0, bodyGy - 8);
          while (
            sGy >= minAllowed + 4 &&
            fitsPiece(rasters[k], gxs[k], sGy - 4) &&
            !overlapsTemp(rasters[k], gxs[k], sGy - 4)
          ) {
            sGy -= 4;
          }
          while (
            sGy > minAllowed &&
            fitsPiece(rasters[k], gxs[k], sGy - 1) &&
            !overlapsTemp(rasters[k], gxs[k], sGy - 1)
          ) {
            sGy -= 1;
          }
          placedGys.push(sGy);
          tempPlaced.push({ r: rasters[k], gx: gxs[k], gy: sGy });
          if (isLeft) {
            leftPrevBottom = Math.max(leftPrevBottom, sGy + rasters[k].hCells);
          } else {
            rightPrevBottom = Math.max(
              rightPrevBottom,
              sGy + rasters[k].hCells,
            );
          }
        }
      } else {
        const rowFitsAt = (gy: number): boolean => {
          for (let k = 0; k < specs.length; k++) {
            if (!fitsPiece(rasters[k], gxs[k], gy + localGys[k])) return false;
          }
          return true;
        };

        let gy = Math.min(gridH - 1, currentMaxCellY);
        while (gy >= 4 && rowFitsAt(gy - 4)) {
          gy -= 4;
        }
        while (gy > 0 && rowFitsAt(gy - 1)) {
          gy -= 1;
        }
        placedGys = localGys.map((lg) => gy + lg);
      }

      let candMaxY = currentMaxCellY;
      for (let k = 0; k < rasters.length; k++) {
        const b = placedGys[k] + rasters[k].hCells;
        if (b > candMaxY) candMaxY = b;
      }

      if (!bestChoice || candMaxY < bestChoice.newMaxCellY) {
        bestChoice = {
          specs,
          rasters,
          gxs,
          placedGys,
          newMaxCellY: candMaxY,
          chosenRot: rot,
        };
      }
    }

    if (!bestChoice) continue;
    prevRowRot = bestChoice.chosenRot;

    for (let k = 0; k < bestChoice.specs.length; k++) {
      const sp = bestChoice.specs[k];
      const placedGy = bestChoice.placedGys[k];
      stampPiece(bestChoice.rasters[k], bestChoice.gxs[k], placedGy, 1);
      seq++;
      const tagSuffix =
        sp.tag === "foldL"
          ? `_foldL_${seq}`
          : sp.tag === "foldR"
            ? `_foldR_${seq}`
            : `_row_${seq}`;
      if (sp.tag !== "whole" && sp.foldSourceId) {
        usedFoldIds.add(sp.foldSourceId);
      }
      placedItems.push({
        instanceId: `${sp.item.id}${tagSuffix}`,
        itemId: sp.item.id,
        fileName: sp.item.fileName,
        sheetIndex: 0,
        xCm: Number(sp.xCm.toFixed(3)),
        yCm: Number((topM + placedGy / GRID_CELLS_PER_CM).toFixed(3)),
        wCm: sp.item.targetCm.w,
        hCm: sp.item.targetCm.h,
        rotated: false,
        rotationDeg: sp.rot,
      });
      placedMeta.push({
        item: sp.item,
        gx: bestChoice.gxs[k],
        gy: placedGy,
        rot: sp.rot,
        raster: bestChoice.rasters[k],
        tag: sp.tag,
      });
    }
    currentMaxCellY = bestChoice.newMaxCellY;
  }

  // Perapatan vertikal independen per kolom (2 pass):
  // Posisi X tiap potongan tetap terkunci rapi (tepi kiri/tengah/tepi kanan tidak bergeser menyamping),
  // namun tiap potongan bebas naik mengisi celah vertikal (mis. selisih tinggi M 72 cm vs XXL 77.5 cm
  // atau celah antar separuh lengan di tepi) serta menguji rotasi 0°/180° untuk potongan utuh!
  for (let pass = 0; pass < 2; pass++) {
    const order = placedMeta
      .map((_, idx) => idx)
      .sort(
        (a, b) =>
          placedMeta[a].gy - placedMeta[b].gy ||
          placedMeta[a].gx - placedMeta[b].gx,
      );

    for (const idx of order) {
      const m = placedMeta[idx];
      stampPiece(m.raster, m.gx, m.gy, -1);

      let bestGy = m.gy;
      let bestRot = m.rot;
      let bestRaster = m.raster;

      const trySlideUp = (r: Raster, gx: number, startGy: number): number => {
        let y = startGy;
        while (y >= 4 && fitsPiece(r, gx, y - 4)) y -= 4;
        while (y > 0 && fitsPiece(r, gx, y - 1)) y -= 1;
        return y;
      };

      const bestGx = m.gx;
      bestGy = trySlideUp(m.raster, m.gx, m.gy);

      // Untuk potongan utuh (bukan lipatan tepi), uji rotasi 0° <-> 180° di posisi X yang sama
      // agar potongan tetap menempel 1 garis potong bersama dengan sebelahnya (tidak membuat celah baru)
      if (m.tag === "whole") {
        const altRot: 0 | 180 = m.rot === 0 ? 180 : 0;
        const altRaster = getRaster(m.item, altRot);
        if (fitsPiece(altRaster, m.gx, m.gy)) {
          const altGy = trySlideUp(altRaster, m.gx, m.gy);
          if (altGy < bestGy - 1) {
            bestGy = altGy;
            bestRot = altRot;
            bestRaster = altRaster;
          }
        }
      }

      m.gx = bestGx;
      m.gy = bestGy;
      m.rot = bestRot;
      m.raster = bestRaster;
      const rawXCm = sideM + bestGx / GRID_CELLS_PER_CM;
      const maxXCm = Math.max(sideM, sideM + printableW - placedItems[idx].wCm);
      placedItems[idx].xCm = Number(
        Math.min(maxXCm, Math.max(sideM, rawXCm)).toFixed(3),
      );
      placedItems[idx].yCm = Number(
        (topM + bestGy / GRID_CELLS_PER_CM).toFixed(3),
      );
      placedItems[idx].rotationDeg = bestRot;
      stampPiece(m.raster, m.gx, m.gy, 1);
    }
  }

  let maxBottomY = 0;
  let totalArtworkArea = 0;
  for (const p of placedItems) {
    const b = p.yCm - topM + p.hCm;
    if (b > maxBottomY) maxBottomY = b;
    totalArtworkArea += p.wCm * p.hCm;
  }

  const totalLengthCm =
    placedItems.length > 0 ? Number((topM * 2 + maxBottomY).toFixed(2)) : 0;
  const totalFilmArea = config.rollWidthCm * totalLengthCm;
  const efficiencyPercent =
    totalFilmArea > 0
      ? Number(
          Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1),
        )
      : 0;

  return {
    result: {
      placedItems,
      sheets:
        totalLengthCm > 0
          ? [
              {
                sheetIndex: 0,
                lengthCm: totalLengthCm,
                itemsCount: placedItems.length,
              },
            ]
          : [],
      unplacedItemIds: [],
      totalItemsPlaced: placedItems.length,
      totalLengthCm,
      totalLengthMeter: Number((totalLengthCm / 100).toFixed(2)),
      efficiencyPercent,
      estimatedPrice: 0,
      computeTimeMs: Math.round(performance.now() - t0),
    },
    usedFoldIds,
  };
}

function groupAtomicRowBlocks(rows: RowBlueprint[]): RowBlueprint[][] {
  const blocks: RowBlueprint[][] = [];
  for (let i = 0; i < rows.length; ) {
    const cur = rows[i];
    const next = rows[i + 1];
    if (
      cur.singleFold &&
      !cur.singleFold.isSecondOfPair &&
      next?.singleFold?.isSecondOfPair
    ) {
      blocks.push([cur, next]);
      i += 2;
    } else {
      blocks.push([cur]);
      i += 1;
    }
  }
  return blocks;
}

function interleaveSleeveBodyRows(rows: RowBlueprint[]): RowBlueprint[] {
  const blocks = groupAtomicRowBlocks(rows);
  const sleeves = blocks.filter((b) => b[0].category === "sleeve");
  const others = blocks.filter((b) => b[0].category !== "sleeve");
  if (sleeves.length === 0 || others.length === 0) return rows;

  const out: RowBlueprint[] = [];
  const step = Math.max(1, Math.floor(others.length / sleeves.length));
  let sIdx = 0;
  for (let i = 0; i < others.length; i++) {
    out.push(...others[i]);
    if ((i + 1) % step === 0 && sIdx < sleeves.length) {
      out.push(...sleeves[sIdx++]);
    }
  }
  while (sIdx < sleeves.length) {
    out.push(...sleeves[sIdx++]);
  }
  return out;
}

function optimizeRowOrderSA(
  initialRows: RowBlueprint[],
  initialPack: { result: PackingResult; usedFoldIds: Set<string> },
  config: GangSheetConfig,
  startRot: 0 | 180,
  tieRot: 0 | 180 | "alt",
  timeBudgetMs: number,
): { result: PackingResult; usedFoldIds: Set<string> } {
  const blocks = groupAtomicRowBlocks(initialRows);
  if (blocks.length < 3) return initialPack;

  // Mulberry32 deterministik agar hasil selalu konsisten 100%
  let seed = 42;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  let curBlocks = [...blocks];
  let curLen = initialPack.result.totalLengthCm;
  let bestPack = initialPack;
  let bestLen = curLen;

  const t0 = performance.now();
  const maxIter = 44;

  for (let iter = 0; iter < maxIter; iter++) {
    if (performance.now() - t0 > timeBudgetMs) break;

    const n = curBlocks.length;
    const trial = [...curBlocks];
    const move = rand();
    const i = Math.floor(rand() * n);
    let j = Math.floor(rand() * n);
    if (i === j) j = (j + 1) % n;

    if (move < 0.45) {
      // Swap 2 blok baris
      const tmp = trial[i];
      trial[i] = trial[j];
      trial[j] = tmp;
    } else if (move < 0.8) {
      // Pindahkan 1 blok baris ke posisi lain
      const [moved] = trial.splice(i, 1);
      trial.splice(j, 0, moved);
    } else {
      // Balik sub-segmen urutan baris
      const lo = Math.min(i, j);
      const hi = Math.max(i, j);
      const sub = trial.slice(lo, hi + 1).reverse();
      trial.splice(lo, hi - lo + 1, ...sub);
    }

    const flatRows = trial.flat();
    const packed = stackRowsTrueShape(flatRows, config, startRot, tieRot);
    const len = packed.result.totalLengthCm;
    const delta = len - curLen;
    const temp = Math.max(0.15, 2.8 * (1 - iter / maxIter));

    if (delta < -0.02 || rand() < Math.exp(-delta / temp)) {
      curBlocks = trial;
      curLen = len;
    }

    if (len < bestLen - 0.02) {
      bestLen = len;
      bestPack = packed;
    }
  }

  return bestPack;
}

/**
 * Mesin Utama Row-Block Tiling untuk Mode Pola Potong (Kain Sarung):
 * Menguji 6 strategi belah-tepi bebas (depan, belakang, maupun lengan di tepi kiri/kanan),
 * selang-seling lengan-badan, serta Simulated Annealing urutan baris (saat `deepOptimize = true`)
 * lalu memilih yang TERPENDEK & TERAPI pada grid true-shape `alphaMask`.
 */
export function packTubularRowBlocks(
  allItems: DesignItem[],
  qtyById: Map<string, number>,
  foldPairs: Map<string, FoldPair>,
  config: GangSheetConfig,
  allowSplit2: boolean,
  deepOptimize = false,
): { result: PackingResult; usedFoldIds: Set<string> } {
  const printableW = config.rollWidthCm - 2 * config.sideMarginCm;
  const gap = Math.max(0, config.gapCm);
  const activeItems = allItems.filter((it) => (qtyById.get(it.id) ?? 0) > 0);

  if (activeItems.length === 0 || printableW <= 1) {
    return {
      result: {
        placedItems: [],
        sheets: [],
        unplacedItemIds: [],
        totalItemsPlaced: 0,
        totalLengthCm: 0,
        totalLengthMeter: 0,
        efficiencyPercent: 0,
        estimatedPrice: 0,
        computeTimeMs: 0,
      },
      usedFoldIds: new Set(),
    };
  }

  const buildRows = (
    opts: BuildOptions,
    sleevesFirstPool = false,
  ): RowBlueprint[] => {
    const rem = new Map<string, number>();
    for (const it of activeItems) {
      rem.set(it.id, qtyById.get(it.id) ?? 0);
    }

    const rows: RowBlueprint[] = [];

    const runLoop = (pool: DesignItem[]) => {
      let guard = 0;
      while (guard++ < 400) {
        const totalLeft = pool.reduce((s, it) => s + (rem.get(it.id) ?? 0), 0);
        if (totalLeft <= 0) break;

        let action = pickBestRowAction(
          rem,
          pool,
          foldPairs,
          printableW,
          gap,
          opts,
          0.72,
        );
        if (!action) {
          action = pickBestRowAction(
            rem,
            pool,
            foldPairs,
            printableW,
            gap,
            opts,
            0.0,
          );
        }
        if (!action) break;

        for (const [id, q] of action.consume.entries()) {
          rem.set(id, Math.max(0, (rem.get(id) ?? 0) - q));
        }
        rows.push(...action.rows);
      }
    };

    if (sleevesFirstPool) {
      // Susun Blok Lengan dulu (seperti TES1122.cdr* ungu) baru Blok Badan
      const sleeves = activeItems.filter((it) => classifyPart(it) === "sleeve");
      runLoop(sleeves);
      runLoop(activeItems);
    } else {
      runLoop(activeItems);
    }

    const catRank = (c: RowBlueprint["category"]) =>
      c === "sleeve" ? 0 : c === "body" ? 1 : 2;
    rows.sort(
      (a, b) =>
        catRank(a.category) - catRank(b.category) ||
        a.groupKey.localeCompare(b.groupKey) ||
        b.maxHeightCm - a.maxHeightCm,
    );

    return rows;
  };

  const candidates: RowBlueprint[][] = [];

  if (allowSplit2 && foldPairs.size > 0) {
    // Strategi 1: Prioritaskan belah tepi (badan + lengan mengapit badan lebar secara simetris) + alternating body shift
    const s1 = buildRows({
      allowSplit2: true,
      foldPreferenceBonus: 0.04,
      allowSideStack: false,
      allowFlankFoldStack: true,
    });
    candidates.push(s1);
    candidates.push(
      applyAlternatingBodyFoldShift(
        s1,
        foldPairs,
        printableW,
        gap,
        true,
        false,
      ),
    );

    // Strategi 2: Blok Lengan murni dulu (belah tepi 1 sisi/2 sisi) + Blok Badan alternating shift (persis gaya TES1122.cdr*)
    const s2 = buildRows(
      {
        allowSplit2: true,
        foldPreferenceBonus: 0.04,
        allowSideStack: false,
        allowFlankFoldStack: true,
      },
      true,
    );
    candidates.push(
      applyAlternatingBodyFoldShift(
        s2,
        foldPairs,
        printableW,
        gap,
        true,
        false,
      ),
    );

    // Strategi 3: Campuran bebas (sideStack + flankFoldStack + belah tepi 1 & 2 sisi) + alternating body shift
    const s3 = buildRows({
      allowSplit2: true,
      foldPreferenceBonus: 0.015,
      allowSideStack: true,
      allowFlankFoldStack: true,
    });
    candidates.push(
      applyAlternatingBodyFoldShift(
        s3,
        foldPairs,
        printableW,
        gap,
        true,
        false,
      ),
    );

    // Strategi 4: Semua badan 2-pola digeser ke tepi (maksimalkan interlock bahu)
    candidates.push(
      applyAlternatingBodyFoldShift(s3, foldPairs, printableW, gap, true, true),
    );

    // Strategi 5: Selang-seling murni Utuh <-> Belah Tepi (seperti TES1122.cdr* agar bahu masuk 10-14 cm lebih dalam!)
    const s5 = buildRows({
      allowSplit2: true,
      foldPreferenceBonus: -0.02,
      allowSideStack: false,
      allowFlankFoldStack: true,
    });
    const s5Alt = applyAlternatingBodyFoldShift(
      s5,
      foldPairs,
      printableW,
      gap,
      true,
      false,
    );
    candidates.push(s5Alt);
    // Uji juga urutan Blok Badan di atas + Blok Lengan di bawah (kadang lengan masuk ke lekuk bahu bawah)
    candidates.push([...s5Alt].reverse());
    candidates.push([...s1].reverse());

    // Strategi 6: Ubah baris lengan 2-pola (mis. 41+41) menjadi simetris 3-kolom (20.5 + 41 + 20.5)
    // agar sudut kiri/kanan atas terisi penuh & lengan tengah masuk ke lekuk leher badan di bawahnya!
    const s5SleeveAlign = applySleeveTwoFoldAlign(
      s5Alt,
      foldPairs,
      printableW,
      gap,
      true,
    );
    candidates.push(s5SleeveAlign);
    candidates.push([...s5SleeveAlign].reverse());

    // Strategi 7: Orphan-aware (utamakan badan terlebar masuk flankFoldStack agar celah samping minimal pada 3+ ukuran mis. L+XL+XXL)
    const sOrphan = buildRows({
      allowSplit2: true,
      foldPreferenceBonus: 0.02,
      allowSideStack: false,
      allowFlankFoldStack: true,
      preferWidestOrphan: true,
    });
    const sOrphanAlt = applyAlternatingBodyFoldShift(
      sOrphan,
      foldPairs,
      printableW,
      gap,
      true,
      false,
    );
    candidates.push(sOrphanAlt);

    // Strategi 7b: Prioritaskan badan yatim (mis. XL: 11 vs L: 4 pada kain 110 cm) mengambil lengan
    // untuk flankFoldStack (21.5 + 56 + 21.5 = 99 cm) / sideStack (56 + 43 = 99 cm) sebelum baris lengan murni menghabiskannya!
    const sOrphanFlank = buildRows({
      allowSplit2: true,
      foldPreferenceBonus: 0.02,
      allowSideStack: false,
      allowFlankFoldStack: true,
      preferWidestOrphan: true,
      prioritizeOrphanFlank: true,
    });
    const sOrphanFlankAlt = applyAlternatingBodyFoldShift(
      sOrphanFlank,
      foldPairs,
      printableW,
      gap,
      true,
      false,
    );
    candidates.push(sOrphanFlankAlt);
    candidates.push([...sOrphanFlankAlt].reverse());

    const sOrphanSide = buildRows({
      allowSplit2: true,
      foldPreferenceBonus: 0.02,
      allowSideStack: true,
      allowFlankFoldStack: true,
      preferWidestOrphan: true,
      prioritizeOrphanFlank: true,
    });
    const sOrphanSideAlt = applyAlternatingBodyFoldShift(
      sOrphanSide,
      foldPairs,
      printableW,
      gap,
      true,
      false,
    );
    candidates.push(sOrphanSideAlt);

    // Strategi 8: Badan Seukuran Per Baris (selang-seling Belah Tepi ½A+A+½A <-> Utuh B+B) + Blok Lengan 2.5 di bawah
    // (persis layout garmen: tinggi tiap baris 100% rata, bahu mengunci penuh di posisi 25% & 75%)
    const sSameSize = buildRows({
      allowSplit2: true,
      foldPreferenceBonus: 0.02,
      allowSideStack: false,
      allowFlankFoldStack: true,
      preferSameSizeBodyRows: true,
    });
    const sSameSizeAlt = applyAlternatingBodyFoldShift(
      sSameSize,
      foldPairs,
      printableW,
      gap,
      true,
      false,
    );
    candidates.push(sSameSizeAlt);
    candidates.push([...sSameSizeAlt].reverse());

    // Strategi 8b: Selang-seling murni Utuh <-> Belah Tepi (0 bahu-ketemu-bahu) untuk semua kandidat utama!
    const allItemById = new Map(activeItems.map((it) => [it.id, it]));
    const strictSources = [s1, s3, s5, sSameSize];
    for (const srcRows of strictSources) {
      for (const startShifted of [false, true]) {
        const strict = applyStrictAlternatingBodyFold(
          srcRows,
          foldPairs,
          allItemById,
          printableW,
          gap,
          startShifted,
        );
        candidates.push(strict);
        candidates.push([...strict].reverse());
      }
    }

    // Strategi 9 (khusus deepOptimize): Selang-seling baris Lengan di antara baris Badan
    if (deepOptimize) {
      candidates.push(interleaveSleeveBodyRows(s5SleeveAlign));
      candidates.push(interleaveSleeveBodyRows(s1));
      candidates.push(interleaveSleeveBodyRows(sOrphanAlt));
      candidates.push(interleaveSleeveBodyRows(sOrphanFlankAlt));
      candidates.push(interleaveSleeveBodyRows(sSameSizeAlt));
    }
  } else {
    const base = buildRows({
      allowSplit2: false,
      foldPreferenceBonus: 0,
      allowSideStack: true,
      allowFlankFoldStack: false,
    });
    candidates.push(base);
    if (deepOptimize) {
      candidates.push(interleaveSleeveBodyRows(base));
    }
  }

  let bestPack: { result: PackingResult; usedFoldIds: Set<string> } | null =
    null;
  let bestRows: RowBlueprint[] = candidates[0] ?? [];
  let bestStartRot: 0 | 180 = 180;
  let bestTieRot: 0 | 180 | "alt" = "alt";

  for (const candRows of candidates) {
    // Uji kombinasi (baris pertama 180°/0° x tie-break "alt"/180°/0°), ambil yang PALING PENDEK!
    // Mode "alt" memastikan batas bawah-ketemu-bawah selalu selang-seling 180° <-> 0° agar bahu saling mengunci!
    const tieModes: Array<0 | 180 | "alt"> = deepOptimize
      ? ["alt", 180, 0]
      : ["alt", 180];
    for (const startRot of [180, 0] as const) {
      for (const tieRot of tieModes) {
        const packed = stackRowsTrueShape(candRows, config, startRot, tieRot);
        if (
          !bestPack ||
          packed.result.totalLengthCm < bestPack.result.totalLengthCm - 0.05
        ) {
          bestPack = packed;
          bestRows = candRows;
          bestStartRot = startRot;
          bestTieRot = tieRot;
        }
      }
    }
  }

  if (deepOptimize && bestPack && bestRows.length >= 3) {
    bestPack = optimizeRowOrderSA(
      bestRows,
      bestPack,
      config,
      bestStartRot,
      bestTieRot,
      140,
    );
  }

  return bestPack!;
}
