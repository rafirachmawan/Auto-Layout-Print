import {
  AlphaMask,
  GangSheetConfig,
  PackableItem,
  PackingResult,
  PlacedItem,
  RotationDeg,
} from '@/types/gangsheet';

const EPS = 1e-6;

interface BinaryGrid {
  w: number;
  h: number;
  data: Uint8Array;
}

interface VariantMask {
  key: string;
  rotationDeg: RotationDeg;
  w: number;
  h: number;
  wCm: number;
  hCm: number;
  /** Pre-shifted 32-bit bitsets for each bit offset 0..31 */
  shiftedBits: Uint32Array[];
  /** Number of 32-bit words per row for each bit offset 0..31 */
  shiftedWords: Uint8Array;
  /** Row indices sorted to check densest rows first for fast collision rejection */
  checkOrder: Int32Array;
  /** Dilated mask at bit offset 0 for fast stamping onto the occupancy board */
  dilatedW: number;
  dilatedH: number;
  dilatedWords: number;
  dilatedBits: Uint32Array;
  padCells: number;
}

/**
 * Resamples an AlphaMask onto a target cell grid (wCells x hCells) conservatively:
 * if ANY source opaque pixel falls inside a target cell, that cell is marked solid (1).
 */
function resampleMaskConservative(
  mask: AlphaMask | undefined,
  wCells: number,
  hCells: number
): BinaryGrid {
  const data = new Uint8Array(wCells * hCells);

  if (!mask || mask.width <= 0 || mask.height <= 0) {
    data.fill(1);
    return { w: wCells, h: hCells, data };
  }

  const srcW = mask.width;
  const srcH = mask.height;
  const src = mask.data;

  for (let dy = 0; dy < hCells; dy++) {
    const sy0 = Math.floor((dy * srcH) / hCells);
    const sy1 = Math.max(sy0 + 1, Math.ceil(((dy + 1) * srcH) / hCells));
    const dstRow = dy * wCells;

    for (let dx = 0; dx < wCells; dx++) {
      const sx0 = Math.floor((dx * srcW) / wCells);
      const sx1 = Math.max(sx0 + 1, Math.ceil(((dx + 1) * srcW) / wCells));

      let solid = 0;
      outer: for (let sy = sy0; sy < sy1 && sy < srcH; sy++) {
        const sRow = sy * srcW;
        for (let sx = sx0; sx < sx1 && sx < srcW; sx++) {
          if (src[sRow + sx]) {
            solid = 1;
            break outer;
          }
        }
      }
      data[dstRow + dx] = solid;
    }
  }

  return { w: wCells, h: hCells, data };
}

/**
 * Rotates a binary grid clockwise by 0, 90, 180, or 270 degrees.
 * Matches HTML5 Canvas and PDF rendering conventions.
 */
function rotateGrid(grid: BinaryGrid, deg: RotationDeg): BinaryGrid {
  const { w, h, data } = grid;
  if (deg === 0) return grid;

  if (deg === 180) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const srcRow = y * w;
      const dstRow = (h - 1 - y) * w;
      for (let x = 0; x < w; x++) {
        out[dstRow + (w - 1 - x)] = data[srcRow + x];
      }
    }
    return { w, h, data: out };
  }

  if (deg === 90) {
    const outW = h;
    const outH = w;
    const out = new Uint8Array(outW * outH);
    for (let y = 0; y < h; y++) {
      const srcRow = y * w;
      const dstX = h - 1 - y;
      for (let x = 0; x < w; x++) {
        out[x * outW + dstX] = data[srcRow + x];
      }
    }
    return { w: outW, h: outH, data: out };
  }

  // 270 deg CW
  const outW = h;
  const outH = w;
  const out = new Uint8Array(outW * outH);
  for (let y = 0; y < h; y++) {
    const srcRow = y * w;
    for (let x = 0; x < w; x++) {
      out[(w - 1 - x) * outW + y] = data[srcRow + x];
    }
  }
  return { w: outW, h: outH, data: out };
}

/**
 * Dilates a binary grid by a circular Euclidean kernel of radius `pad` cells.
 * Only boundary solid cells stamp the kernel for speed.
 */
function dilateGrid(grid: BinaryGrid, pad: number): BinaryGrid {
  if (pad <= 0) return grid;

  const { w, h, data } = grid;
  const outW = w + 2 * pad;
  const outH = h + 2 * pad;
  const out = new Uint8Array(outW * outH);

  // Precompute disk offsets
  const diskOffsets: Array<[number, number]> = [];
  const r2 = pad * pad;
  for (let dy = -pad; dy <= pad; dy++) {
    for (let dx = -pad; dx <= pad; dx++) {
      if (dx * dx + dy * dy <= r2) {
        diskOffsets.push([dx, dy]);
      }
    }
  }

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!data[row + x]) continue;

      const cx = x + pad;
      const cy = y + pad;
      out[cy * outW + cx] = 1;

      // Check if interior (all 4 neighbors solid)
      const isInterior =
        x > 0 &&
        x < w - 1 &&
        y > 0 &&
        y < h - 1 &&
        data[row + x - 1] &&
        data[row + x + 1] &&
        data[(y - 1) * w + x] &&
        data[(y + 1) * w + x];

      if (isInterior) continue;

      for (let k = 0; k < diskOffsets.length; k++) {
        const nx = cx + diskOffsets[k][0];
        const ny = cy + diskOffsets[k][1];
        out[ny * outW + nx] = 1;
      }
    }
  }

  return { w: outW, h: outH, data: out };
}

function buildVariantMask(
  key: string,
  baseGrid: BinaryGrid,
  rotationDeg: RotationDeg,
  wCm: number,
  hCm: number,
  padCells: number
): VariantMask {
  const solid = rotateGrid(baseGrid, rotationDeg);
  const { w, h, data } = solid;

  // Build 32 pre-shifted bitsets
  const shiftedBits: Uint32Array[] = new Array(32);
  const shiftedWords = new Uint8Array(32);

  for (let shift = 0; shift < 32; shift++) {
    const wordsPerRow = Math.ceil((w + shift) / 32);
    shiftedWords[shift] = wordsPerRow;
    const bits = new Uint32Array(h * wordsPerRow);

    for (let y = 0; y < h; y++) {
      const srcRow = y * w;
      const dstRow = y * wordsPerRow;
      for (let x = 0; x < w; x++) {
        if (data[srcRow + x]) {
          const bitPos = x + shift;
          bits[dstRow + (bitPos >> 5)] |= 1 << (bitPos & 31);
        }
      }
    }
    shiftedBits[shift] = bits;
  }

  // Sort rows by popcount descending so collision checks reject faster
  const rowCounts: Array<{ y: number; count: number }> = [];
  for (let y = 0; y < h; y++) {
    let count = 0;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (data[row + x]) count++;
    }
    if (count > 0) {
      rowCounts.push({ y, count });
    }
  }
  rowCounts.sort((a, b) => b.count - a.count);
  const checkOrder = new Int32Array(rowCounts.length);
  for (let i = 0; i < rowCounts.length; i++) {
    checkOrder[i] = rowCounts[i].y;
  }

  // Build dilated mask packed at bit offset 0
  const dilated = dilateGrid(solid, padCells);
  const dilatedWords = Math.ceil(dilated.w / 32);
  const dilatedBits = new Uint32Array(dilated.h * dilatedWords);
  for (let y = 0; y < dilated.h; y++) {
    const srcRow = y * dilated.w;
    const dstRow = y * dilatedWords;
    for (let x = 0; x < dilated.w; x++) {
      if (dilated.data[srcRow + x]) {
        dilatedBits[dstRow + (x >> 5)] |= 1 << (x & 31);
      }
    }
  }

  const rotated = rotationDeg === 90 || rotationDeg === 270;

  return {
    key,
    rotationDeg,
    w,
    h,
    wCm: rotated ? hCm : wCm,
    hCm: rotated ? wCm : hCm,
    shiftedBits,
    shiftedWords,
    checkOrder,
    dilatedW: dilated.w,
    dilatedH: dilated.h,
    dilatedWords,
    dilatedBits,
    padCells,
  };
}

class BitsetBoard {
  readonly gridW: number;
  readonly rowWords: number;
  capacityRows: number;
  data: Uint32Array;

  constructor(gridW: number, initialRows = 256) {
    this.gridW = gridW;
    this.rowWords = Math.ceil(gridW / 32);
    this.capacityRows = initialRows;
    this.data = new Uint32Array(initialRows * this.rowWords);
  }

  ensureRows(requiredRows: number) {
    if (requiredRows <= this.capacityRows) return;
    let nextCap = this.capacityRows;
    while (nextCap < requiredRows) {
      nextCap *= 2;
    }
    const next = new Uint32Array(nextCap * this.rowWords);
    next.set(this.data);
    this.data = next;
    this.capacityRows = nextCap;
  }

  canPlace(variant: VariantMask, gx: number, gy: number): boolean {
    const wordIdx = gx >> 5;
    const shift = gx & 31;
    const sWords = variant.shiftedWords[shift];
    const sBits = variant.shiftedBits[shift];
    const checkOrder = variant.checkOrder;
    const board = this.data;
    const rowWords = this.rowWords;

    if (sWords === 1) {
      for (let i = 0; i < checkOrder.length; i++) {
        const r = checkOrder[i];
        if (board[(gy + r) * rowWords + wordIdx] & sBits[r]) {
          return false;
        }
      }
      return true;
    }

    for (let i = 0; i < checkOrder.length; i++) {
      const r = checkOrder[i];
      const bOff = (gy + r) * rowWords + wordIdx;
      const sOff = r * sWords;
      for (let k = 0; k < sWords; k++) {
        if (board[bOff + k] & sBits[sOff + k]) {
          return false;
        }
      }
    }
    return true;
  }

  stampDilated(variant: VariantMask, gx: number, gy: number) {
    const startX = gx - variant.padCells;
    const startY = gy - variant.padCells;
    const dH = variant.dilatedH;
    const dWords = variant.dilatedWords;
    const dBits = variant.dilatedBits;

    this.ensureRows(Math.max(0, startY + dH + 1));

    const board = this.data;
    const rowWords = this.rowWords;

    const minY = Math.max(0, -startY);
    for (let r = minY; r < dH; r++) {
      const by = startY + r;
      const bRowOff = by * rowWords;
      const dRowOff = r * dWords;

      for (let wIdx = 0; wIdx < dWords; wIdx++) {
        const word = dBits[dRowOff + wIdx];
        if (word === 0) continue;

        const bitStart = startX + (wIdx << 5);
        // Fast path when word is completely >= 0
        if (bitStart >= 0) {
          const targetWord = bitStart >> 5;
          const shift = bitStart & 31;
          if (targetWord < rowWords) {
            board[bRowOff + targetWord] |= word << shift;
          }
          if (shift !== 0 && targetWord + 1 < rowWords) {
            board[bRowOff + targetWord + 1] |= word >>> (32 - shift);
          }
        } else {
          // Partially off the left edge (negative x): shift right to drop < 0 bits
          const clipBits = -bitStart;
          if (clipBits < 32) {
            board[bRowOff] |= word >>> clipBits;
          }
        }
      }
    }
  }
}

/**
 * 2D True-Shape Nesting using conservative binary alpha masks,
 * Euclidean gap dilation, 32-bit bitset collision checks, and monotonic cursor caching.
 */
export function packGangSheetTrueShape(
  items: PackableItem[],
  config: GangSheetConfig
): PackingResult {
  const startTime = performance.now();

  const printableW = config.rollWidthCm - 2 * config.sideMarginCm;
  const gapCm = Math.max(0, config.gapCm);

  if (printableW <= EPS || items.length === 0) {
    return {
      placedItems: [],
      unplacedItemIds: items.map((i) => i.id),
      totalItemsPlaced: 0,
      totalLengthCm: 0,
      totalLengthMeter: 0,
      efficiencyPercent: 0,
      estimatedPrice: 0,
      computeTimeMs: Math.round(performance.now() - startTime),
    };
  }

  // Target 1 mm precision (10 cells/cm), capping gridW <= 640 for speed on very wide rolls
  const cellsPerCm = Math.min(10, Math.max(4, Math.floor(640 / printableW)));
  const gridW = Math.max(1, Math.floor(printableW * cellsPerCm + 1e-6));
  const padCells =
    gapCm > 0 ? Math.max(1, Math.ceil(gapCm * cellsPerCm - 1e-6)) : 0;

  interface Job {
    instanceId: string;
    itemId: string;
    fileName: string;
    wCm: number;
    hCm: number;
    variants: VariantMask[];
  }

  const jobs: Job[] = [];
  const unplacedSet = new Set<string>();
  const variantMap = new Map<string, VariantMask[]>();

  for (const item of items) {
    if (item.wCm <= 0 || item.hCm <= 0 || item.qty <= 0) continue;

    const manualRot: RotationDeg = item.manualRotationDeg ?? 0;
    const canRotate =
      manualRot === 0 &&
      (config.packingMode === 'ultra' || config.allowRotation) &&
      !item.lockOrientation;
    const allowedRots: RotationDeg[] =
      manualRot !== 0 ? [manualRot] : canRotate ? [0, 180, 90, 270] : [0];

    const fitsAny = allowedRots.some((deg) => {
      const rw = deg === 90 || deg === 270 ? item.hCm : item.wCm;
      return rw <= printableW + EPS;
    });

    if (!fitsAny) {
      unplacedSet.add(item.id);
      continue;
    }

    let variants = variantMap.get(item.id);
    if (!variants) {
      let wCells = Math.max(1, Math.ceil(item.wCm * cellsPerCm - 1e-6));
      let hCells = Math.max(1, Math.ceil(item.hCm * cellsPerCm - 1e-6));
      if (item.wCm <= printableW + EPS && wCells > gridW) wCells = gridW;
      if (item.hCm <= printableW + EPS && hCells > gridW) hCells = gridW;

      const baseGrid = resampleMaskConservative(item.alphaMask, wCells, hCells);

      variants = [];
      for (const deg of allowedRots) {
        const isRot90 = deg === 90 || deg === 270;
        const rotW = isRot90 ? hCells : wCells;
        if (rotW > gridW) continue;
        const vKey = `${item.id}_${deg}`;
        variants.push(
          buildVariantMask(vKey, baseGrid, deg, item.wCm, item.hCm, padCells)
        );
      }
      variantMap.set(item.id, variants);
    }

    if (variants.length === 0) {
      unplacedSet.add(item.id);
      continue;
    }

    for (let q = 0; q < item.qty; q++) {
      jobs.push({
        instanceId: `${item.id}_${q + 1}`,
        itemId: item.id,
        fileName: item.fileName,
        wCm: item.wCm,
        hCm: item.hCm,
        variants,
      });
    }
  }

  type AngleFilter = 'all' | 'upright' | 'upright-180' | 'sideways';

  const filterVariants = (
    variants: VariantMask[],
    filter: AngleFilter
  ): VariantMask[] => {
    if (filter === 'all') return variants;
    let filtered: VariantMask[];
    if (filter === 'upright') {
      filtered = variants.filter((v) => v.rotationDeg === 0);
    } else if (filter === 'upright-180') {
      filtered = variants.filter(
        (v) => v.rotationDeg === 0 || v.rotationDeg === 180
      );
    } else {
      filtered = variants.filter(
        (v) => v.rotationDeg === 90 || v.rotationDeg === 270
      );
    }
    return filtered.length > 0 ? filtered : variants;
  };

  const runStrategy = (orderedJobs: Job[], angleFilter: AngleFilter = 'all') => {
    const board = new BitsetBoard(gridW, 256);
    const cursors = new Map<string, { x: number; y: number }>();

    const placedItems: PlacedItem[] = [];
    const localUnplaced = new Set<string>(unplacedSet);
    let maxContentCellsX = 0;
    let maxContentCellsY = 0;
    let maxContentCmY = 0;
    let totalArtworkArea = 0;

    for (const job of orderedJobs) {
      const activeVariants = filterVariants(job.variants, angleFilter);
    let bestVariant: VariantMask | null = null;
    let bestGx = 0;
    let bestGy = 0;
    let bestNewMaxY = Infinity;
    let bestNewMaxX = Infinity;
    let bestEndY = Infinity;

    // Pass 1 (Pocket-Tucking): If previous items don't span the full roll width yet,
    // try tucking this item inside the existing occupied area (maxContentCellsX x maxContentCellsY)
    // so smaller designs automatically nest into transparent pockets of larger designs
    // before spilling out to the right.
    if (maxContentCellsX > 0 && maxContentCellsX < gridW && maxContentCellsY > 0) {
      for (let vIdx = 0; vIdx < activeVariants.length; vIdx++) {
        const variant = activeVariants[vIdx];
        if (variant.w > maxContentCellsX || variant.h > maxContentCellsY) {
          continue;
        }
        const pocketMaxX = maxContentCellsX - variant.w;
        const pocketMaxY = maxContentCellsY - variant.h;

        let foundPocket = false;
        let pGx = 0;
        let pGy = 0;
        const step = pocketMaxX > 24 && pocketMaxY > 24 ? 3 : 1;

        outerPocket: for (let gy = 0; gy <= pocketMaxY; gy += step) {
          if (bestVariant !== null && gy > bestGy + step) {
            break outerPocket;
          }
          for (let gx = 0; gx <= pocketMaxX; gx += step) {
            if (board.canPlace(variant, gx, gy)) {
              pGx = gx;
              pGy = gy;
              foundPocket = true;
              break outerPocket;
            }
          }
        }

        if (foundPocket && step > 1) {
          // Refine to exact 1-cell (1mm) top-left position
          for (let pass = 0; pass < 2; pass++) {
            while (pGy > 0 && board.canPlace(variant, pGx, pGy - 1)) {
              pGy--;
            }
            while (pGx > 0 && board.canPlace(variant, pGx - 1, pGy)) {
              pGx--;
            }
          }
        }

        if (foundPocket) {
          const endY = pGy + variant.h;
          const isBetter =
            bestVariant === null ||
            pGy < bestGy ||
            (pGy === bestGy &&
              (endY < bestEndY || (endY === bestEndY && pGx < bestGx)));

          if (isBetter) {
            bestVariant = variant;
            bestGx = pGx;
            bestGy = pGy;
            bestNewMaxY = maxContentCellsY;
            bestNewMaxX = maxContentCellsX;
            bestEndY = endY;
          }
        }
      }
    }

    // Pass 2 (Full-width monotonic cursor scan): Only needed if Pass 1 didn't tuck it inside
    if (bestVariant === null) {
      for (let vIdx = 0; vIdx < activeVariants.length; vIdx++) {
        const variant = activeVariants[vIdx];
        const maxX = gridW - variant.w;
        if (maxX < 0) continue;

        const cursor = cursors.get(variant.key) ?? { x: 0, y: 0 };
        let gy = cursor.y;
        let gx = cursor.x;
        let found = false;

        // Upper bound on gy: maxContentCellsY + padCells + 4 is guaranteed empty
        const safeLimitY = maxContentCellsY + padCells + 4;
        board.ensureRows(safeLimitY + variant.h + padCells + 2);

        while (gy <= safeLimitY) {
          // Early prune: if this variant can't possibly beat bestNewMaxY/bestGy, stop scanning it
          // (Note: do NOT update cursor if pruned early!)
          const minPossibleNewMaxY = Math.max(maxContentCellsY, gy + variant.h);
          if (
            bestVariant !== null &&
            (minPossibleNewMaxY > bestNewMaxY ||
              (minPossibleNewMaxY === bestNewMaxY && gy > bestGy))
          ) {
            break;
          }

          const rowStartGx = gx;
          const stepX = maxX - rowStartGx > 24 ? 3 : 1;
          let hitGx = -1;
          while (gx <= maxX) {
            if (board.canPlace(variant, gx, gy)) {
              hitGx = gx;
              break;
            }
            if (gx === maxX) break;
            gx = Math.min(maxX, gx + stepX);
          }

          if (hitGx !== -1) {
            if (stepX > 1) {
              const fineStart = Math.max(rowStartGx, hitGx - stepX + 1);
              for (let fx = fineStart; fx <= hitGx; fx++) {
                if (board.canPlace(variant, fx, gy)) {
                  gx = fx;
                  break;
                }
              }
            } else {
              gx = hitGx;
            }
            found = true;
          }

          if (found) break;
          gy++;
          gx = 0;
        }

        if (!found) continue;

        // All positions strictly before (gy, gx) are proven invalid forever for this variant
        cursors.set(variant.key, { x: gx, y: gy });

        const endY = gy + variant.h;
        const newMaxY = Math.max(maxContentCellsY, endY);
        const newMaxX = Math.max(maxContentCellsX, gx + variant.w);

        const isBetter =
          bestVariant === null ||
          newMaxY < bestNewMaxY ||
          (newMaxY === bestNewMaxY &&
            (gy < bestGy ||
              (gy === bestGy &&
                (endY < bestEndY ||
                  (endY === bestEndY &&
                    (newMaxX < bestNewMaxX ||
                      (newMaxX === bestNewMaxX && gx < bestGx)))))));

        if (isBetter) {
          bestVariant = variant;
          bestGx = gx;
          bestGy = gy;
          bestNewMaxY = newMaxY;
          bestNewMaxX = newMaxX;
          bestEndY = endY;
        }
      }
    }

    if (!bestVariant) {
      localUnplaced.add(job.itemId);
      continue;
    }

    board.stampDilated(bestVariant, bestGx, bestGy);

    const rawXCm = bestGx / cellsPerCm;
    const clampedXCm = Math.min(rawXCm, Math.max(0, printableW - bestVariant.wCm));
    const yCmRel = bestGy / cellsPerCm;

    placedItems.push({
      instanceId: job.instanceId,
      itemId: job.itemId,
      fileName: job.fileName,
      xCm: Number((config.sideMarginCm + clampedXCm).toFixed(3)),
      yCm: Number((config.topBottomMarginCm + yCmRel).toFixed(3)),
      wCm: Number(bestVariant.wCm.toFixed(3)),
      hCm: Number(bestVariant.hCm.toFixed(3)),
      rotated: bestVariant.rotationDeg === 90 || bestVariant.rotationDeg === 270,
      rotationDeg: bestVariant.rotationDeg,
    });

    maxContentCellsX = Math.max(maxContentCellsX, bestGx + bestVariant.w);
    maxContentCellsY = Math.max(maxContentCellsY, bestGy + bestVariant.h);
    maxContentCmY = Math.max(maxContentCmY, yCmRel + bestVariant.hCm);
    totalArtworkArea += bestVariant.wCm * bestVariant.hCm;
  }

    return {
      placedItems,
      unplacedSet: localUnplaced,
      maxContentCmY,
      totalArtworkArea,
    };
  };

  // Strategy 1: Area Descending (places big jerseys first, then presses sleeves/collars into every gap)
  const jobsByArea = [...jobs].sort((a, b) => {
    const areaA = a.wCm * a.hCm;
    const areaB = b.wCm * b.hCm;
    if (Math.abs(areaB - areaA) > EPS) return areaB - areaA;
    const maxA = Math.max(a.wCm, a.hCm);
    const maxB = Math.max(b.wCm, b.hCm);
    if (Math.abs(maxB - maxA) > EPS) return maxB - maxA;
    return a.itemId.localeCompare(b.itemId);
  });

  // Strategy 2: Longest Side First (excels for long narrow strips / mixed orientations)
  const jobsByLongest = [...jobs].sort((a, b) => {
    const maxA = Math.max(a.wCm, a.hCm);
    const maxB = Math.max(b.wCm, b.hCm);
    if (Math.abs(maxB - maxA) > EPS) return maxB - maxA;
    const areaA = a.wCm * a.hCm;
    const areaB = b.wCm * b.hCm;
    if (Math.abs(areaB - areaA) > EPS) return areaB - areaA;
    return a.itemId.localeCompare(b.itemId);
  });

  let best = runStrategy(jobsByArea);
  const isUltra = config.packingMode === 'ultra';

  if (jobs.length > 1 && (isUltra || jobs.length <= 250)) {
    // Only run Strategy 2 if the two orderings actually differ
    let orderDiffers = false;
    for (let i = 0; i < jobs.length; i++) {
      if (jobsByArea[i].itemId !== jobsByLongest[i].itemId) {
        orderDiffers = true;
        break;
      }
    }
    if (orderDiffers) {
      const alt = runStrategy(jobsByLongest);
      if (
        alt.placedItems.length > best.placedItems.length ||
        (alt.placedItems.length === best.placedItems.length &&
          alt.maxContentCmY < best.maxContentCmY - 0.05)
      ) {
        best = alt;
      }
    }
  }

  // Ultra mode: ALWAYS compare upright (0°), upright+180°, sideways (90°/270°), and mixed all-rotations
  // on jobsByArea first (never skipped by timeout), then run extra orderings & shuffles within budget.
  if (isUltra && jobs.length > 0) {
    const ultraDeadline = performance.now() + 2500;
    let bestFilter: AngleFilter = 'all';

    const updateBest = (
      alt: ReturnType<typeof runStrategy>,
      filterUsed: AngleFilter
    ) => {
      if (
        alt.placedItems.length > best.placedItems.length ||
        (alt.placedItems.length === best.placedItems.length &&
          alt.maxContentCmY < best.maxContentCmY - 0.001)
      ) {
        best = alt;
        bestFilter = filterUsed;
      }
    };

    const orientationModes: AngleFilter[] = [
      'upright',
      'upright-180',
      'sideways',
    ];

    // Always evaluate all core orientation modes on jobsByArea so horizontal vs vertical is never skipped
    for (const mode of orientationModes) {
      updateBest(runStrategy(jobsByArea, mode), mode);
    }

    for (const mode of orientationModes) {
      if (jobs.length <= 1 || performance.now() > ultraDeadline) break;
      updateBest(runStrategy(jobsByLongest, mode), mode);
    }

    if (jobs.length > 1 && performance.now() <= ultraDeadline) {
      // Strategy 3: Shortest-side ascending
      const jobsByShortest = [...jobs].sort((a, b) => {
        const minA = Math.min(a.wCm, a.hCm);
        const minB = Math.min(b.wCm, b.hCm);
        if (Math.abs(minA - minB) > EPS) return minA - minB;
        return b.wCm * b.hCm - a.wCm * a.hCm;
      });

      // Strategy 4: Big + small interleaved
      const jobsInterleaved: typeof jobs = [];
      let left = 0;
      let right = jobsByArea.length - 1;
      while (left <= right) {
        jobsInterleaved.push(jobsByArea[left++]);
        if (left <= right) jobsInterleaved.push(jobsByArea[right--]);
      }

      const extraCandidates: Array<typeof jobs> = [
        jobsByShortest,
        jobsInterleaved,
      ];

      // Seeded deterministic PRNG (mulberry32) for reproducible random shuffles
      let seed = 0x9e3779b9;
      const nextRand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };

      const maxShuffles = jobs.length <= 80 ? 14 : 6;
      for (let s = 0; s < maxShuffles; s++) {
        const shuffled = [...jobsByArea];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(nextRand() * (i + 1));
          const tmp = shuffled[i];
          shuffled[i] = shuffled[j];
          shuffled[j] = tmp;
        }
        extraCandidates.push(shuffled);
      }

      const filtersToTry: AngleFilter[] =
        bestFilter !== 'all' ? [bestFilter, 'all'] : ['all'];

      for (const candidate of extraCandidates) {
        for (const f of filtersToTry) {
          if (performance.now() > ultraDeadline) break;
          updateBest(runStrategy(candidate, f), f);
        }
        if (performance.now() > ultraDeadline) break;
      }
    }
  }

  const { placedItems, maxContentCmY, totalArtworkArea } = best;

  const totalLengthCm =
    placedItems.length > 0
      ? Number((config.topBottomMarginCm * 2 + maxContentCmY).toFixed(2))
      : 0;
  const totalLengthMeter = Number((totalLengthCm / 100).toFixed(2));

  const totalFilmArea = config.rollWidthCm * totalLengthCm;
  const efficiencyPercent =
    totalFilmArea > 0
      ? Number(
          Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1)
        )
      : 0;

  const estimatedPrice = Math.round(totalLengthMeter * (config.pricePerMeter || 0));

  return {
    placedItems,
    unplacedItemIds: Array.from(best.unplacedSet),
    totalItemsPlaced: placedItems.length,
    totalLengthCm,
    totalLengthMeter,
    efficiencyPercent,
    estimatedPrice,
    computeTimeMs: Math.round(performance.now() - startTime),
  };
}
