import { computePaddedDefectRect } from "@/lib/defects";
import {
  AlphaMask,
  GangSheetConfig,
  PackableItem,
  PackingResult,
  PlacedItem,
  RotationDeg,
  UltraSearchProfile,
} from "@/types/gangsheet";

const EPS = 1e-6;

interface BinaryGrid {
  w: number;
  h: number;
  data: Uint8Array;
}

interface VariantMask {
  key: string;
  rotationDeg: RotationDeg;
  isDiagonal: boolean;
  w: number;
  h: number;
  wCm: number;
  hCm: number;
  origWCm: number;
  origHCm: number;
  centerOffsetXCm: number;
  centerOffsetYCm: number;
  /** Pre-shifted 32-bit bitsets for each bit offset 0..31 */
  shiftedBits: Uint32Array[];
  /** Number of 32-bit words per row for each bit offset 0..31 */
  shiftedWords: Uint8Array;
  /** Row indices sorted to check densest rows first for fast collision rejection */
  checkOrder: Int32Array;
  /** Densest row index and its solid cell count for O(1) whole-row pruning */
  maxRowY: number;
  maxRowPop: number;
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
  hCells: number,
): BinaryGrid {
  const data = new Uint8Array(wCells * hCells);

  if (!mask || mask.width <= 0 || mask.height <= 0) {
    data.fill(1);
    return { w: wCells, h: hCells, data };
  }

  const srcW = mask.width;
  const srcH = mask.height;
  const src = mask.data;

  const upX = srcW < wCells;
  const upY = srcH < hCells;

  for (let dy = 0; dy < hCells; dy++) {
    const sy0 = upY
      ? Math.min(srcH - 1, Math.floor(((dy + 0.5) * srcH) / hCells))
      : Math.floor((dy * srcH) / hCells);
    const sy1 = upY
      ? sy0 + 1
      : Math.max(sy0 + 1, Math.ceil(((dy + 1) * srcH) / hCells));
    const dstRow = dy * wCells;

    for (let dx = 0; dx < wCells; dx++) {
      const sx0 = upX
        ? Math.min(srcW - 1, Math.floor(((dx + 0.5) * srcW) / wCells))
        : Math.floor((dx * srcW) / wCells);
      const sx1 = upX
        ? sx0 + 1
        : Math.max(sx0 + 1, Math.ceil(((dx + 1) * srcW) / wCells));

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

/**
 * Rotates a binary grid clockwise by any angle `deg` (degrees) and tight-crops
 * to the exact solid bounding box, returning the rotated grid and the offset
 * from the tight bounding box top-left to the original artwork center.
 */
function rotateGridArbitrary(
  grid: BinaryGrid,
  deg: number,
  cellsPerCm: number,
  origWCm: number,
  origHCm: number,
): {
  solid: BinaryGrid;
  wCm: number;
  hCm: number;
  centerOffsetXCm: number;
  centerOffsetYCm: number;
} {
  const norm = ((deg % 360) + 360) % 360;
  if (norm === 0 || norm === 90 || norm === 180 || norm === 270) {
    const solid = rotateGrid(grid, norm);
    const rotated = norm === 90 || norm === 270;
    const wCm = rotated ? origHCm : origWCm;
    const hCm = rotated ? origWCm : origHCm;
    return {
      solid,
      wCm,
      hCm,
      centerOffsetXCm: wCm / 2,
      centerOffsetYCm: hCm / 2,
    };
  }

  const { w, h, data } = grid;
  const cx = w * 0.5;
  const cy = h * 0.5;
  const rad = (norm * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Find exact tight bounding box of solid pixels in rotated space
  let minRx = Infinity;
  let maxRx = -Infinity;
  let minRy = Infinity;
  let maxRy = -Infinity;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    const dy = y + 0.5 - cy;
    for (let x = 0; x < w; x++) {
      if (!data[row + x]) continue;
      const dx = x + 0.5 - cx;
      const rx = dx * cos - dy * sin;
      const ry = dx * sin + dy * cos;
      if (rx < minRx) minRx = rx;
      if (rx > maxRx) maxRx = rx;
      if (ry < minRy) minRy = ry;
      if (ry > maxRy) maxRy = ry;
    }
  }

  if (!Number.isFinite(minRx)) {
    const solid = { w: 1, h: 1, data: new Uint8Array([1]) };
    return {
      solid,
      wCm: 1 / cellsPerCm,
      hCm: 1 / cellsPerCm,
      centerOffsetXCm: 0.5 / cellsPerCm,
      centerOffsetYCm: 0.5 / cellsPerCm,
    };
  }

  const bx0 = Math.floor(minRx - 0.5);
  const by0 = Math.floor(minRy - 0.5);
  const bx1 = Math.ceil(maxRx + 0.5);
  const by1 = Math.ceil(maxRy + 0.5);
  const outW = Math.max(1, bx1 - bx0);
  const outH = Math.max(1, by1 - by0);
  const out = new Uint8Array(outW * outH);

  // Inverse-map each destination cell (using 2x2 sub-samples for conservative coverage without bloat)
  const subOffsets = [-0.25, 0.25];
  for (let oy = 0; oy < outH; oy++) {
    const outRow = oy * outW;
    const baseRy = oy + 0.5 + by0;
    for (let ox = 0; ox < outW; ox++) {
      const baseRx = ox + 0.5 + bx0;
      let hit = 0;
      subLoop: for (let syi = 0; syi < 2; syi++) {
        const ry = baseRy + subOffsets[syi];
        for (let sxi = 0; sxi < 2; sxi++) {
          const rx = baseRx + subOffsets[sxi];
          // Inverse rotation (-rad): dx = rx*cos + ry*sin, dy = -rx*sin + ry*cos
          const sx = Math.floor(rx * cos + ry * sin + cx);
          const sy = Math.floor(-rx * sin + ry * cos + cy);
          if (sx >= 0 && sx < w && sy >= 0 && sy < h && data[sy * w + sx]) {
            hit = 1;
            break subLoop;
          }
        }
      }
      out[outRow + ox] = hit;
    }
  }

  return {
    solid: { w: outW, h: outH, data: out },
    wCm: outW / cellsPerCm,
    hCm: outH / cellsPerCm,
    centerOffsetXCm: -bx0 / cellsPerCm,
    centerOffsetYCm: -by0 / cellsPerCm,
  };
}

function buildVariantMask(
  key: string,
  baseGrid: BinaryGrid,
  rotationDeg: RotationDeg,
  origWCm: number,
  origHCm: number,
  padCells: number,
  cellsPerCm: number,
): VariantMask {
  const { solid, wCm, hCm, centerOffsetXCm, centerOffsetYCm } =
    rotateGridArbitrary(baseGrid, rotationDeg, cellsPerCm, origWCm, origHCm);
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
  const maxRowY = rowCounts.length > 0 ? rowCounts[0].y : 0;
  const maxRowPop = rowCounts.length > 0 ? rowCounts[0].count : 0;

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

  const normRot = ((rotationDeg % 360) + 360) % 360;
  const isDiagonal = normRot % 90 !== 0;

  return {
    key,
    rotationDeg: normRot,
    isDiagonal,
    w,
    h,
    wCm,
    hCm,
    origWCm,
    origHCm,
    centerOffsetXCm,
    centerOffsetYCm,
    shiftedBits,
    shiftedWords,
    checkOrder,
    maxRowY,
    maxRowPop,
    dilatedW: dilated.w,
    dilatedH: dilated.h,
    dilatedWords,
    dilatedBits,
    padCells,
  };
}

function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

class BitsetBoard {
  readonly gridW: number;
  readonly rowWords: number;
  capacityRows: number;
  data: Uint32Array;
  /** Number of free (0) cells remaining in each row, for O(1) whole-row pruning */
  rowFree: Int16Array;

  constructor(gridW: number, initialRows = 256) {
    this.gridW = gridW;
    this.rowWords = Math.ceil(gridW / 32);
    this.capacityRows = initialRows;
    this.data = new Uint32Array(initialRows * this.rowWords);
    this.rowFree = new Int16Array(initialRows);
    this.rowFree.fill(gridW);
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
    const nextFree = new Int16Array(nextCap);
    nextFree.fill(this.gridW);
    nextFree.set(this.rowFree);
    this.rowFree = nextFree;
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
      // Recompute exact free cells in row `by` (masked to gridW bits) for O(1) row pruning
      let filled = 0;
      const lastWordIdx = rowWords - 1;
      for (let k = 0; k < lastWordIdx; k++) {
        const wv = board[bRowOff + k];
        if (wv !== 0) filled += popcount32(wv);
      }
      const remBits = this.gridW & 31;
      const lastMask = remBits === 0 ? 0xffffffff : (1 << remBits) - 1;
      const lastVal = board[bRowOff + lastWordIdx] & lastMask;
      if (lastVal !== 0) filled += popcount32(lastVal);
      this.rowFree[by] = this.gridW - filled;
    }
  }

  /** Marks an axis-aligned rectangle [x0, x1) x [y0, y1) in grid cells as permanently occupied (e.g. fabric defect). */
  stampRect(x0: number, y0: number, x1: number, y1: number) {
    const cx0 = Math.max(0, Math.floor(x0));
    const cy0 = Math.max(0, Math.floor(y0));
    const cx1 = Math.min(this.gridW, Math.ceil(x1));
    const cy1 = Math.ceil(y1);
    if (cx1 <= cx0 || cy1 <= cy0) return;

    this.ensureRows(cy1 + 1);
    const board = this.data;
    const rowWords = this.rowWords;
    const lastWordIdx = rowWords - 1;
    const remBits = this.gridW & 31;
    const lastMask = remBits === 0 ? 0xffffffff : (1 << remBits) - 1;

    for (let by = cy0; by < cy1; by++) {
      const bRowOff = by * rowWords;
      for (let x = cx0; x < cx1; x++) {
        board[bRowOff + (x >> 5)] |= 1 << (x & 31);
      }
      let filled = 0;
      for (let k = 0; k < lastWordIdx; k++) {
        const wv = board[bRowOff + k];
        if (wv !== 0) filled += popcount32(wv);
      }
      const lastVal = board[bRowOff + lastWordIdx] & lastMask;
      if (lastVal !== 0) filled += popcount32(lastVal);
      this.rowFree[by] = this.gridW - filled;
    }
  }
}

/**
 * 2D True-Shape Nesting using conservative binary alpha masks,
 * Euclidean gap dilation, 32-bit bitset collision checks, and monotonic cursor caching.
 */
export function packGangSheetTrueShape(
  items: PackableItem[],
  config: GangSheetConfig,
  profile?: UltraSearchProfile,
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

  const isUltraMode = config.packingMode === "ultra";
  // Two-resolution architecture for Ultra mode:
  // - Search (Phase A & B): 3 cells/cm on 180cm roll (~3.3mm/cell, orthogonal-only) -> ~10x faster, enables 300-500+ SA iterations!
  // - Polish (Phase C) & Standard mode: 5 cells/cm on 180cm roll (2mm/cell) + diagonal angles for sleeves/hoods!
  const polishCellsPerCm = Math.min(10, Math.max(5, Math.floor(900 / printableW)));
  const searchCellsPerCm = isUltraMode
    ? Math.min(5, Math.max(3, Math.floor(540 / printableW)))
    : polishCellsPerCm;

  if (
    isUltraMode &&
    profile?.strategy === "two-col-interlock" &&
    !profile.isSubColumn &&
    (!config.obstacles || config.obstacles.length === 0) &&
    items.reduce((s, i) => s + Math.max(0, i.qty), 0) >= 8
  ) {
    // True 2-Column Vertical Partitioning (Guillotine Column Split):
    // Splits the roll into Left Zone (col1W: bodies + hoods) and Right Zone (col2W: sleeves stacked vertically),
    // packs each zone independently with full true-shape + diagonal interlocking, and auto-balances heights!
    const splitDeadline = startTime + (profile.budgetMs ?? 7000);
    const unitItems: PackableItem[] = [];
    for (const it of items) {
      if (it.wCm <= 0 || it.hCm <= 0 || it.qty <= 0) continue;
      for (let q = 0; q < it.qty; q++) {
        unitItems.push({ ...it, qty: 1 });
      }
    }

    const totalArea = unitItems.reduce((s, u) => s + u.wCm * u.hCm, 0);
    const estTargetLen = totalArea / Math.max(1, printableW);

    // Discover natural narrow-column widths (22%..44% of printableW) from item dimensions & body-pair remainders
    const rawSplits: number[] = [];
    const sortedByArea = [...unitItems].sort(
      (a, b) => b.wCm * b.hCm - a.wCm * a.hCm,
    );
    const maxW = sortedByArea[0]?.wCm ?? 0;
    const minCol2 = printableW * 0.22;
    const maxCol2 = printableW * 0.36;

    // 1) PRIORITY: Remainders after placing 2 big bodies upright side-by-side (e.g. 180 - (65+61) = 54cm!)
    const prioritySplits: number[] = [];
    const bigWs = Array.from(
      new Set(
        sortedByArea
          .slice(0, Math.min(8, sortedByArea.length))
          .map((u) => Math.round(u.wCm * 2) / 2),
      ),
    );
    for (let i = 0; i < bigWs.length; i++) {
      for (let j = i; j < bigWs.length; j++) {
        const rem = printableW - (bigWs[i] + bigWs[j] + 2 * gapCm);
        if (rem >= minCol2 && rem <= maxCol2) {
          prioritySplits.push(rem);
        }
      }
    }
    // 2) Medium item widths + small slack (e.g. 51cm sleeve -> 52cm column)
    for (const u of unitItems) {
      for (const dim of [u.wCm, u.hCm]) {
        const cand = dim + 1.0;
        if (cand >= minCol2 && cand <= maxCol2 && dim < maxW * 0.88) {
          rawSplits.push(cand);
        }
      }
    }

    // Keep priority body-pair remainders FIRST (largest fitting narrow column first, e.g. 54cm before 50cm)
    prioritySplits.sort((a, b) => b - a);
    rawSplits.sort((a, b) => b - a);
    const candidateCol2Ws: number[] = [];
    for (const w of [...prioritySplits, ...rawSplits]) {
      if (candidateCol2Ws.every((ew) => Math.abs(ew - w) >= 1.5)) {
        candidateCol2Ws.push(w);
        if (candidateCol2Ws.length >= 3) break;
      }
    }

    let bestSplitRes: PackingResult | null = null;

    for (const col2W of candidateCol2Ws) {
      if (performance.now() > splitDeadline - 1200) break;
      const col1W = printableW - col2W - gapCm;
      if (col1W < maxW - EPS) continue;

      // Partition items: prioritize pieces that fit snugly into col2W (like sleeves) up to balanced target height
      const col1: PackableItem[] = [];
      const col2: PackableItem[] = [];
      let col2Area = 0;
      const targetCol2Area = estTargetLen * col2W * 0.96;

      // Score each piece by how tightly it fills col2W (prefer medium-width pieces close to col2W!)
      const indexed = unitItems.map((u, idx) => {
        const fitsUp = u.wCm <= col2W + EPS;
        const fitsSide =
          (config.packingMode === "ultra" || config.allowRotation) &&
          !u.lockOrientation &&
          u.hCm <= col2W + EPS;
        const bestW = Math.max(fitsUp ? u.wCm : 0, fitsSide ? u.hCm : 0);
        const fitRatio = bestW > 0 ? bestW / col2W : 0;
        return { u, idx, bestW, fitRatio };
      });

      const col2Candidates = indexed
        .filter((x) => x.bestW > 0)
        .sort((a, b) => {
          if (Math.abs(b.fitRatio - a.fitRatio) > 0.04) {
            return b.fitRatio - a.fitRatio;
          }
          return b.u.wCm * b.u.hCm - a.u.wCm * a.u.hCm;
        });

      const inCol2 = new Set<number>();
      for (const c of col2Candidates) {
        const a = c.u.wCm * c.u.hCm;
        if (col2Area + a * 0.6 <= targetCol2Area || col2.length === 0) {
          col2.push(c.u);
          inCol2.add(c.idx);
          col2Area += a;
        }
      }
      for (let i = 0; i < unitItems.length; i++) {
        if (!inCol2.has(i)) col1.push(unitItems[i]);
      }

      if (col1.length === 0 || col2.length === 0) continue;

      const packSub = (
        subItems: PackableItem[],
        subW: number,
        strat: UltraSearchProfile["strategy"],
        ms: number,
      ) =>
        packGangSheetTrueShape(
          subItems,
          {
            ...config,
            rollWidthCm: subW,
            sideMarginCm: 0,
            topBottomMarginCm: 0,
          },
          { seedIndex: (profile.seedIndex ?? 1) + 10, strategy: strat, budgetMs: ms, isSubColumn: true },
        );

      let curCol1 = [...col1];
      let curCol2 = [...col2];

      for (let balIter = 0; balIter < 3; balIter++) {
        if (performance.now() > splitDeadline - 500) break;
        const r1 = packSub(curCol1, col1W, "balanced-upright", 1100);
        const r2 = packSub(curCol2, col2W, "diagonal-search", 700);

        if (r1.totalItemsPlaced + r2.totalItemsPlaced === unitItems.length) {
          const combinedContentY = Math.max(r1.totalLengthCm, r2.totalLengthCm);
          const combinedTotalY = Number(
            (config.topBottomMarginCm * 2 + combinedContentY).toFixed(2),
          );

          if (
            bestSplitRes === null ||
            combinedTotalY < bestSplitRes.totalLengthCm - 0.01
          ) {
            const seenCount = new Map<string, number>();
            const mergedPlaced: PlacedItem[] = [];
            for (const p of r1.placedItems) {
              const cnt = (seenCount.get(p.itemId) ?? 0) + 1;
              seenCount.set(p.itemId, cnt);
              mergedPlaced.push({
                ...p,
                instanceId: `${p.itemId}_${cnt}`,
                xCm: Number((config.sideMarginCm + p.xCm).toFixed(3)),
                yCm: Number((config.topBottomMarginCm + p.yCm).toFixed(3)),
              });
            }
            const col2OffsetX = config.sideMarginCm + col1W + gapCm;
            for (const p of r2.placedItems) {
              const cnt = (seenCount.get(p.itemId) ?? 0) + 1;
              seenCount.set(p.itemId, cnt);
              mergedPlaced.push({
                ...p,
                instanceId: `${p.itemId}_${cnt}`,
                xCm: Number((col2OffsetX + p.xCm).toFixed(3)),
                yCm: Number((config.topBottomMarginCm + p.yCm).toFixed(3)),
              });
            }
            const totalLenMeter = Number((combinedTotalY / 100).toFixed(2));
            const totalFilm = config.rollWidthCm * combinedTotalY;
            bestSplitRes = {
              placedItems: mergedPlaced,
              unplacedItemIds: [],
              totalItemsPlaced: mergedPlaced.length,
              totalLengthCm: combinedTotalY,
              totalLengthMeter: totalLenMeter,
              efficiencyPercent:
                totalFilm > 0
                  ? Number(Math.min(100, (totalArea / totalFilm) * 100).toFixed(1))
                  : 0,
              estimatedPrice: Math.round(totalLenMeter * (config.pricePerMeter || 0)),
              computeTimeMs: Math.round(performance.now() - startTime),
            };
          }

          // Balance: move 1 eligible piece from taller column to shorter column
          const diff = r1.totalLengthCm - r2.totalLengthCm;
          if (Math.abs(diff) < 3.5) break;
          if (diff > 0) {
            // Move smallest fitting piece from col1 -> col2
            let moveIdx = -1;
            let bestMoveArea = Infinity;
            for (let i = 0; i < curCol1.length; i++) {
              const u = curCol1[i];
              const fits =
                u.wCm <= col2W + EPS ||
                (!u.lockOrientation && u.hCm <= col2W + EPS);
              const a = u.wCm * u.hCm;
              if (fits && a < bestMoveArea) {
                bestMoveArea = a;
                moveIdx = i;
              }
            }
            if (moveIdx === -1) break;
            curCol2.push(curCol1.splice(moveIdx, 1)[0]);
          } else {
            // Move smallest piece from col2 -> col1
            if (curCol2.length <= 1) break;
            let moveIdx = 0;
            let minA = Infinity;
            for (let i = 0; i < curCol2.length; i++) {
              const a = curCol2[i].wCm * curCol2[i].hCm;
              if (a < minA) {
                minA = a;
                moveIdx = i;
              }
            }
            curCol1.push(curCol2.splice(moveIdx, 1)[0]);
          }
        } else {
          break;
        }
      }
    }

    if (bestSplitRes !== null) {
      return {
        ...bestSplitRes,
        computeTimeMs: Math.round(performance.now() - startTime),
      };
    }
  }

  let maxInputArea = 0;
  for (const it of items) {
    const a = it.wCm * it.hCm;
    if (a > maxInputArea) maxInputArea = a;
  }

  // Diagonal angles (matching human interlocking of curved hoods & tapered sleeves)
  const DIAGONAL_ANGLES: RotationDeg[] = [45, 135, 225, 315, 30, 150, 210, 330];

  interface Job {
    instanceId: string;
    itemId: string;
    fileName: string;
    wCm: number;
    hCm: number;
    variants: VariantMask[];
  }

  type AngleFilter =
    | "all"
    | "all-diag"
    | "upright"
    | "upright-180"
    | "flip-180"
    | "sideways";
  type TieMode = "minMaxY" | "wallHug" | "compact" | "minGyNarrow" | "minGyWide";
  type ScanDir = "ltr" | "rtl" | "alt";

  const filterVariants = (
    variants: VariantMask[],
    filter: AngleFilter,
  ): VariantMask[] => {
    if (filter === "all-diag") return variants;
    let filtered: VariantMask[];
    if (filter === "all") {
      filtered = variants.filter((v) => !v.isDiagonal);
    } else if (filter === "upright") {
      filtered = variants.filter((v) => v.rotationDeg === 0);
    } else if (filter === "upright-180") {
      filtered = variants.filter(
        (v) => v.rotationDeg === 0 || v.rotationDeg === 180,
      );
    } else if (filter === "flip-180") {
      // Places 180° BEFORE 0° so Row 1 puts flat hems flush at y=0 and necks facing DOWN
      // to interlock neck-to-neck with Row 2 (saving 4-6cm vertically!)
      const v180 = variants.filter((v) => v.rotationDeg === 180);
      const v0 = variants.filter((v) => v.rotationDeg === 0);
      filtered = [...v180, ...v0];
    } else {
      filtered = variants.filter(
        (v) => v.rotationDeg === 90 || v.rotationDeg === 270,
      );
    }
    return filtered.length > 0 ? filtered : variants;
  };

  const buildPackContext = (
    cellsPerCm: number,
    includeDiagonal: boolean,
  ) => {
    const gridW = Math.max(1, Math.floor(printableW * cellsPerCm + 1e-6));
    const padCells =
      gapCm > 0 ? Math.max(1, Math.round(gapCm * cellsPerCm)) : 0;

    const ctxJobs: Job[] = [];
    const ctxUnplacedSet = new Set<string>();
    const variantMap = new Map<string, VariantMask[]>();
    const shapeCache = new Map<string, VariantMask[]>();

    const hashGrid = (g: BinaryGrid): string => {
      let h = 0x811c9dc5;
      const d = g.data;
      for (let i = 0; i < d.length; i++) {
        h ^= d[i];
        h = Math.imul(h, 0x01000193);
      }
      return `${g.w}x${g.h}_${(h >>> 0).toString(36)}`;
    };

    for (const item of items) {
      if (item.wCm <= 0 || item.hCm <= 0 || item.qty <= 0) continue;

      const manualRot: RotationDeg = item.manualRotationDeg ?? 0;
      const canRotate =
        manualRot === 0 &&
        (config.packingMode === "ultra" || config.allowRotation) &&
        !item.lockOrientation;
      const allowedRots: RotationDeg[] =
        manualRot !== 0 ? [manualRot] : canRotate ? [0, 180, 90, 270] : [0];

      const fitsAny = allowedRots.some((deg) => {
        const rw = deg === 90 || deg === 270 ? item.hCm : item.wCm;
        return rw <= printableW + EPS;
      });

      if (!fitsAny) {
        ctxUnplacedSet.add(item.id);
        continue;
      }

      let variants = variantMap.get(item.id);
      if (!variants) {
        let wCells = Math.max(1, Math.round(item.wCm * cellsPerCm));
        let hCells = Math.max(1, Math.round(item.hCm * cellsPerCm));
        if (item.wCm <= printableW + EPS && wCells > gridW) wCells = gridW;
        if (item.hCm <= printableW + EPS && hCells > gridW) hCells = gridW;

        const baseGrid = resampleMaskConservative(item.alphaMask, wCells, hCells);

        const itemArea = item.wCm * item.hCm;
        const fillRatio = item.alphaMask?.fillRatio ?? 1;
        const enableDiag =
          includeDiagonal &&
          canRotate &&
          (itemArea < maxInputArea * 0.82 || fillRatio < 0.78);

        const rotsToBuild: RotationDeg[] = enableDiag
          ? [...allowedRots, ...DIAGONAL_ANGLES]
          : allowedRots;

        const shapeKey = `${hashGrid(baseGrid)}_${Math.round(item.wCm * 100)}x${Math.round(item.hCm * 100)}_${rotsToBuild.join(",")}`;
        const cached = shapeCache.get(shapeKey);
        if (cached) {
          variants = cached;
        } else {
          variants = [];
          for (const deg of rotsToBuild) {
            const vKey = `${shapeKey}_${deg}`;
            const built = buildVariantMask(
              vKey,
              baseGrid,
              deg,
              item.wCm,
              item.hCm,
              padCells,
              cellsPerCm,
            );
            if (built.w > gridW) continue;
            variants.push(built);
          }
          shapeCache.set(shapeKey, variants);
        }
        variantMap.set(item.id, variants);
      }

      if (variants.length === 0) {
        ctxUnplacedSet.add(item.id);
        continue;
      }

      for (let q = 0; q < item.qty; q++) {
        ctxJobs.push({
          instanceId: `${item.id}_${q + 1}`,
          itemId: item.id,
          fileName: item.fileName,
          wCm: item.wCm,
          hCm: item.hCm,
          variants,
        });
      }
    }

    // Sort jobs canonically by fileName + instanceId for 100% determinism
    ctxJobs.sort((a, b) => {
      const fn = a.fileName.localeCompare(b.fileName);
      if (fn !== 0) return fn;
      return a.instanceId.localeCompare(b.instanceId);
    });

    const ctxRunStrategy = (
      orderedJobs: Job[],
      angleFilter: AngleFilter = "all",
      tieMode: TieMode = "minMaxY",
      coarseStep = 1,
      jobFilters?: AngleFilter[],
      cutoffCmY = Infinity,
      scanDir: ScanDir = "ltr",
      prePlaced?: Array<{ placed: PlacedItem; variant: VariantMask; gx: number; gy: number }>,
    ) => {
      const board = new BitsetBoard(gridW, 256);
      const cursors = new Map<string, { x: number; y: number }>();

      const placedItems: PlacedItem[] = [];
      const localUnplaced = new Set<string>(ctxUnplacedSet);
    let maxContentCellsX = 0;
    let maxContentCellsY = 0;
    let maxContentCmY = 0;
    let totalArtworkArea = 0;
    let obstacleMaxY = 0;

    // Optional: pre-stamp fixed defect obstacles (zero overhead when none exist)
    if (config.obstacles && config.obstacles.length > 0) {
      for (const d of config.obstacles) {
        const rect = computePaddedDefectRect(d, config.rollWidthCm);
        if (rect.wCm <= EPS || rect.hCm <= EPS) continue;
        const ox0 = (rect.xCm - config.sideMarginCm) * cellsPerCm;
        const oy0 = (rect.yCm - config.topBottomMarginCm) * cellsPerCm;
        const ox1 = (rect.xCm + rect.wCm - config.sideMarginCm) * cellsPerCm;
        const oy1 = (rect.yCm + rect.hCm - config.topBottomMarginCm) * cellsPerCm;
        if (ox1 <= 0 || oy1 <= 0 || ox0 >= gridW) continue;
        board.stampRect(ox0, oy0, ox1, oy1);
        obstacleMaxY = Math.max(obstacleMaxY, Math.ceil(oy1));
      }
    }

    if (prePlaced && prePlaced.length > 0) {
      for (const pp of prePlaced) {
        board.stampDilated(pp.variant, pp.gx, pp.gy);
        placedItems.push(pp.placed);
        maxContentCellsX = Math.max(maxContentCellsX, pp.gx + pp.variant.w);
        maxContentCellsY = Math.max(maxContentCellsY, pp.gy + pp.variant.h);
        maxContentCmY = Math.max(
          maxContentCmY,
          pp.placed.yCm - config.topBottomMarginCm + pp.placed.hCm,
        );
        totalArtworkArea += pp.variant.origWCm * pp.variant.origHCm;
      }
    }

    for (let jIdx = 0; jIdx < orderedJobs.length; jIdx++) {
      const job = orderedJobs[jIdx];
      const effFilter = jobFilters ? jobFilters[jIdx] : angleFilter;
      const activeVariants = filterVariants(job.variants, effFilter);
      let bestVariant: VariantMask | null = null;
      let bestGx = 0;
      let bestGy = 0;
      let bestNewMaxY = Infinity;
      let bestNewMaxX = Infinity;
      let bestEndY = Infinity;
      let bestWallScore = Infinity;

      // Pass 1 (Pocket-Tucking): If previous items don't span the full roll width yet,
      // try tucking this item inside the existing occupied area (maxContentCellsX x maxContentCellsY)
      // so smaller designs automatically nest into transparent pockets of larger designs
      // before spilling out to the right.
      if (
        maxContentCellsX > 0 &&
        maxContentCellsX < gridW &&
        maxContentCellsY > 0
      ) {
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
          const step =
            coarseStep > 1
              ? Math.min(
                  coarseStep,
                  Math.max(1, Math.min(pocketMaxX, pocketMaxY)),
                )
              : pocketMaxX > 20 && pocketMaxY > 20
                ? 2
                : 1;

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
            // Refine to exact 1-cell top-left position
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
        const stepY = coarseStep > 1 ? coarseStep : 1;
        const scanRight =
          scanDir === "rtl" || (scanDir === "alt" && (jIdx & 1) === 1);
        for (let vIdx = 0; vIdx < activeVariants.length; vIdx++) {
          const variant = activeVariants[vIdx];
          const maxX = gridW - variant.w;
          if (maxX < 0) continue;

          const cursor =
            coarseStep === 1 && !scanRight && scanDir === "ltr"
              ? (cursors.get(variant.key) ?? { x: 0, y: 0 })
              : { x: scanRight ? maxX : 0, y: 0 };
          let gy = cursor.y;
          let gx = cursor.x;
          let found = false;

          // Upper bound on gy: past both placed items and any fixed defect obstacles is guaranteed empty
          const safeLimitY = Math.max(maxContentCellsY, obstacleMaxY) + padCells + 4;
          board.ensureRows(safeLimitY + variant.h + padCells + stepY + 2);

          while (gy <= safeLimitY) {
            // O(1) whole-row prune: if the board row for this variant's densest row doesn't even have
            // enough total free cells across the entire roll width, no gx on this row can possibly fit!
            if (board.rowFree[gy + variant.maxRowY] < variant.maxRowPop) {
              gy += stepY;
              gx = scanRight ? maxX : 0;
              continue;
            }

            // Early prune: if this variant can't possibly beat bestNewMaxY/bestGy/bestWallScore, stop scanning it
            // (Note: do NOT update cursor if pruned early!)
            const minGy = Math.max(0, gy - stepY + 1);
            const minPossibleNewMaxY = Math.max(
              maxContentCellsY,
              minGy + variant.h,
            );
            if (bestVariant !== null) {
              if (tieMode === "minMaxY") {
                if (
                  minPossibleNewMaxY > bestNewMaxY ||
                  (minPossibleNewMaxY === bestNewMaxY && minGy > bestGy)
                ) {
                  break;
                }
              } else if (tieMode === "wallHug") {
                const minPossibleWallScore =
                  minPossibleNewMaxY * 1.4 + minGy * 0.8 + variant.w * 0.45;
                if (minPossibleWallScore > bestWallScore + 0.001) {
                  break;
                }
              } else if (tieMode === "compact") {
                const minPossibleCompactScore =
                  minPossibleNewMaxY * 1.55 +
                  (minGy + variant.h) * 0.65 +
                  minGy * 0.45 +
                  variant.w * 0.35;
                if (minPossibleCompactScore > bestWallScore + 0.001) {
                  break;
                }
              } else if (minGy > bestGy) {
                break;
              }
            }

            const rowStartGx = gx;
            const stepX =
              coarseStep > 1 ? Math.max(2, coarseStep) : maxX > 16 ? 2 : 1;
            let hitGx = -1;
            if (!scanRight) {
              while (gx <= maxX) {
                if (board.canPlace(variant, gx, gy)) {
                  hitGx = gx;
                  break;
                }
                if (gx === maxX) break;
                gx = Math.min(maxX, gx + stepX);
              }
            } else {
              while (gx >= 0) {
                if (board.canPlace(variant, gx, gy)) {
                  hitGx = gx;
                  break;
                }
                if (gx === 0) break;
                gx = Math.max(0, gx - stepX);
              }
            }

            if (hitGx !== -1) {
              if (stepY > 1) {
                // Gravity-slide up and toward scan edge (left or right) to exact 1-cell tight contact
                gx = hitGx;
                for (let pass = 0; pass < 2; pass++) {
                  while (gy > 0 && board.canPlace(variant, gx, gy - 1)) {
                    gy--;
                  }
                  if (!scanRight) {
                    while (gx > 0 && board.canPlace(variant, gx - 1, gy)) {
                      gx--;
                    }
                  } else {
                    while (gx < maxX && board.canPlace(variant, gx + 1, gy)) {
                      gx++;
                    }
                  }
                }
              } else if (stepX > 1) {
                if (!scanRight) {
                  const fineStart = Math.max(rowStartGx, hitGx - stepX + 1);
                  for (let fx = fineStart; fx <= hitGx; fx++) {
                    if (board.canPlace(variant, fx, gy)) {
                      gx = fx;
                      break;
                    }
                  }
                } else {
                  const fineEnd = Math.min(rowStartGx, hitGx + stepX - 1);
                  for (let fx = fineEnd; fx >= hitGx; fx--) {
                    if (board.canPlace(variant, fx, gy)) {
                      gx = fx;
                      break;
                    }
                  }
                }
              } else {
                gx = hitGx;
              }
              found = true;
            }

            if (found) {
              if (tieMode === "wallHug" || tieMode === "compact") {
                // Avoid dead edge-holes & reward tight horizontal true-shape interlocking (gx + w)
                const isCompact = tieMode === "compact";
                const edgeGap = scanRight ? maxX - gx : gx;
                if (edgeGap > cellsPerCm * 2) {
                  let bestLocalGy = gy;
                  let bestLocalGx = gx;
                  const initEdge = scanRight ? gridW - gx : gx + variant.w;
                  let bestLocalScore = isCompact
                    ? Math.max(maxContentCellsY, gy + variant.h) * 1.55 +
                      (gy + variant.h) * 0.65 +
                      gy * 0.45 +
                      initEdge * 0.35
                    : Math.max(maxContentCellsY, gy + variant.h) * 1.4 +
                      gy * 0.8 +
                      initEdge * 0.45;
                  const probeStepY = Math.max(1, Math.floor(stepY / 2));
                  const probeStepX = Math.max(1, Math.floor(stepX / 2));
                  const probeLimit = Math.min(safeLimitY, gy + cellsPerCm * 3);
                  for (
                    let py = gy + probeStepY;
                    py <= probeLimit;
                    py += probeStepY
                  ) {
                    if (
                      board.rowFree[py + variant.maxRowY] < variant.maxRowPop
                    ) {
                      continue;
                    }
                    let pHit = -1;
                    if (!scanRight) {
                      const maxProbeX = bestLocalGx - 1;
                      for (let px = 0; px <= maxProbeX; px += probeStepX) {
                        if (board.canPlace(variant, px, py)) {
                          pHit = px;
                          break;
                        }
                      }
                    } else {
                      const minProbeX = bestLocalGx + 1;
                      for (let px = maxX; px >= minProbeX; px -= probeStepX) {
                        if (board.canPlace(variant, px, py)) {
                          pHit = px;
                          break;
                        }
                      }
                    }
                    if (pHit !== -1) {
                      let ry = py;
                      let rx = pHit;
                      while (ry > 0 && board.canPlace(variant, rx, ry - 1))
                        ry--;
                      if (!scanRight) {
                        while (rx > 0 && board.canPlace(variant, rx - 1, ry))
                          rx--;
                      } else {
                        while (rx < maxX && board.canPlace(variant, rx + 1, ry))
                          rx++;
                      }
                      const rEdge = scanRight ? gridW - rx : rx + variant.w;
                      const sc = isCompact
                        ? Math.max(maxContentCellsY, ry + variant.h) * 1.55 +
                          (ry + variant.h) * 0.65 +
                          ry * 0.45 +
                          rEdge * 0.35
                        : Math.max(maxContentCellsY, ry + variant.h) * 1.4 +
                          ry * 0.8 +
                          rEdge * 0.45;
                      if (sc < bestLocalScore) {
                        bestLocalScore = sc;
                        bestLocalGy = ry;
                        bestLocalGx = rx;
                        if ((scanRight ? maxX - rx : rx) === 0) break;
                      }
                    }
                  }
                  gy = bestLocalGy;
                  gx = bestLocalGx;
                }
              }
              break;
            }
            gy += stepY;
            gx = scanRight ? maxX : 0;
          }

          if (!found) continue;

          // All positions strictly before (gy, gx) are proven invalid forever for this variant (when coarseStep === 1 & ltr)
          if (coarseStep === 1 && scanDir === "ltr") {
            cursors.set(variant.key, { x: gx, y: gy });
          }

          const endY = gy + variant.h;
          const newMaxY = Math.max(maxContentCellsY, endY);
          const newMaxX = Math.max(maxContentCellsX, gx + variant.w);

          const curWallEdge = scanRight ? gridW - gx : gx + variant.w;
          const curWallScore =
            tieMode === "compact"
              ? newMaxY * 1.55 + endY * 0.65 + gy * 0.45 + curWallEdge * 0.35
              : newMaxY * 1.4 + gy * 0.8 + curWallEdge * 0.45;

          let isBetter = false;
          if (bestVariant === null) {
            isBetter = true;
          } else if (tieMode === "minMaxY") {
            isBetter =
              newMaxY < bestNewMaxY ||
              (newMaxY === bestNewMaxY &&
                (gy < bestGy ||
                  (gy === bestGy &&
                    (endY < bestEndY ||
                      (endY === bestEndY &&
                        (newMaxX < bestNewMaxX ||
                          (newMaxX === bestNewMaxX && gx < bestGx)))))));
          } else if (tieMode === "wallHug" || tieMode === "compact") {
            isBetter =
              curWallScore < bestWallScore - 0.001 ||
              (Math.abs(curWallScore - bestWallScore) <= 0.001 &&
                endY < bestEndY);
          } else if (tieMode === "minGyNarrow") {
            isBetter =
              gy < bestGy ||
              (gy === bestGy &&
                (gx < bestGx ||
                  (gx === bestGx &&
                    (variant.w < bestVariant.w ||
                      (variant.w === bestVariant.w && endY < bestEndY)))));
          } else {
            // minGyWide: top-left first, preferring wider orientation to minimize row height
            isBetter =
              gy < bestGy ||
              (gy === bestGy &&
                (gx < bestGx ||
                  (gx === bestGx &&
                    (endY < bestEndY ||
                      (endY === bestEndY && variant.w > bestVariant.w)))));
          }

          if (isBetter) {
            bestVariant = variant;
            bestGx = gx;
            bestGy = gy;
            bestNewMaxY = newMaxY;
            bestNewMaxX = newMaxX;
            bestEndY = endY;
            bestWallScore = curWallScore;
          }
        }
      }

      if (!bestVariant) {
        localUnplaced.add(job.itemId);
        continue;
      }

      board.stampDilated(bestVariant, bestGx, bestGy);

      const rawXCm = bestGx / cellsPerCm;
      const clampedXCm = Math.min(
        rawXCm,
        Math.max(0, printableW - bestVariant.wCm),
      );
      const yCmRel = bestGy / cellsPerCm;

      placedItems.push({
        instanceId: job.instanceId,
        itemId: job.itemId,
        fileName: job.fileName,
        xCm: Number((config.sideMarginCm + clampedXCm).toFixed(3)),
        yCm: Number((config.topBottomMarginCm + yCmRel).toFixed(3)),
        wCm: Number(bestVariant.wCm.toFixed(3)),
        hCm: Number(bestVariant.hCm.toFixed(3)),
        rotated:
          bestVariant.rotationDeg === 90 || bestVariant.rotationDeg === 270,
        rotationDeg: bestVariant.rotationDeg,
        ...(bestVariant.isDiagonal
          ? {
              origWCm: Number(bestVariant.origWCm.toFixed(3)),
              origHCm: Number(bestVariant.origHCm.toFixed(3)),
              centerOffsetXCm: Number(bestVariant.centerOffsetXCm.toFixed(3)),
              centerOffsetYCm: Number(bestVariant.centerOffsetYCm.toFixed(3)),
            }
          : {}),
      });

      maxContentCellsX = Math.max(maxContentCellsX, bestGx + bestVariant.w);
      maxContentCellsY = Math.max(maxContentCellsY, bestGy + bestVariant.h);
      maxContentCmY = Math.max(maxContentCmY, yCmRel + bestVariant.hCm);
      totalArtworkArea += bestVariant.origWCm * bestVariant.origHCm;

      // Early branch-and-bound prune: if we already exceeded the best known length, abort immediately!
      if (maxContentCmY >= cutoffCmY - 0.001) {
        return {
          placedItems: [],
          unplacedSet: localUnplaced,
          maxContentCmY: Infinity,
          totalArtworkArea: 0,
        };
      }
    }

    return {
      placedItems,
      unplacedSet: localUnplaced,
      maxContentCmY,
      totalArtworkArea,
    };
  };

    return {
      cellsPerCm,
      gridW,
      padCells,
      jobs: ctxJobs,
      unplacedSet: ctxUnplacedSet,
      runStrategy: ctxRunStrategy,
    };
  };

  // Build primary context (fast 3 cells/cm search in Ultra; diagonal-search worker enables diagonal right in search!)
  const searchWithDiag = isUltraMode && profile?.strategy === "diagonal-search";
  const searchCtx = buildPackContext(searchCellsPerCm, searchWithDiag);
  const { jobs, runStrategy } = searchCtx;

  // Strategy 1: Area Descending (places big jerseys first, then presses sleeves/collars into every gap)
  const jobsByArea = [...jobs].sort((a, b) => {
    const areaA = a.wCm * a.hCm;
    const areaB = b.wCm * b.hCm;
    if (Math.abs(areaB - areaA) > EPS) return areaB - areaA;
    const maxA = Math.max(a.wCm, a.hCm);
    const maxB = Math.max(b.wCm, b.hCm);
    if (Math.abs(maxB - maxA) > EPS) return maxB - maxA;
    return a.fileName.localeCompare(b.fileName);
  });

  // Strategy 2: Longest Side First (excels for long narrow strips / mixed orientations)
  const jobsByLongest = [...jobs].sort((a, b) => {
    const maxA = Math.max(a.wCm, a.hCm);
    const maxB = Math.max(b.wCm, b.hCm);
    if (Math.abs(maxB - maxA) > EPS) return maxB - maxA;
    const areaA = a.wCm * a.hCm;
    const areaB = b.wCm * b.hCm;
    if (Math.abs(areaB - areaA) > EPS) return areaB - areaA;
    return a.fileName.localeCompare(b.fileName);
  });

  const isUltra = config.packingMode === "ultra";
  // At 3 cells/cm search resolution, step=2 (~6.6mm) with gravity slide is ~10x faster than 5 cells/cm + diagonal,
  // enabling 300-600 full SA iterations in Phase B before exact 5 cells/cm 1-cell + diagonal polish in Phase C.
  const fastStep = jobs.length <= 120 ? 2 : 3;
  let best = runStrategy(jobsByArea, "all", "minMaxY", isUltra ? fastStep : 1);

  if (jobs.length > 1 && !isUltra && jobs.length <= 250) {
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

  // Ultra mode: diverse seeds (including width-pairing row builder), Jostle compaction,
  // multi-basin Simulated Annealing + Ruin-and-Recreate with free rotation,
  // and Top-K 1-cell exact precision polish.
  if (isUltra && jobs.length > 0) {
    const strategyKind = profile?.strategy ?? "balanced-upright";
    const ultraBudgetMs =
      profile?.budgetMs ?? (jobs.length <= 80 ? 10000 : 8000);
    const ultraDeadline = performance.now() + ultraBudgetMs;
    let bestOrder: Job[] = jobsByArea;
    let bestFilter: AngleFilter = "all";
    let bestTieMode: TieMode = "minMaxY";
    let bestJobFilters: AngleFilter[] | undefined = undefined;
    let bestScanDir: ScanDir = "ltr";

    interface CandidateConfig {
      order: Job[];
      filter: AngleFilter;
      tie: TieMode;
      jobFilters?: AngleFilter[];
      scan: ScanDir;
      placedCount: number;
      maxContentCmY: number;
      sig: string;
    }

    const topCandidates: CandidateConfig[] = [];
    const TOP_K = 6;

    const makeSignature = (
      order: Job[],
      tie: TieMode,
      scan: ScanDir,
      maxY: number,
    ): string => {
      const head = order
        .slice(0, 4)
        .map((j) => j.itemId)
        .join(",");
      return `${tie}|${scan}|${Math.round(maxY * 2)}|${head}`;
    };

    const recordCandidate = (
      alt: ReturnType<typeof runStrategy>,
      orderUsed: Job[],
      filterUsed: AngleFilter,
      tieUsed: TieMode,
      jobFiltersUsed?: AngleFilter[],
      scanDirUsed: ScanDir = "ltr",
    ) => {
      if (alt.placedItems.length === 0 || !Number.isFinite(alt.maxContentCmY)) {
        return;
      }
      const sig = makeSignature(orderUsed, tieUsed, scanDirUsed, alt.maxContentCmY);
      const existingIdx = topCandidates.findIndex((c) => c.sig === sig);
      if (existingIdx !== -1) {
        if (alt.maxContentCmY < topCandidates[existingIdx].maxContentCmY - 0.001) {
          topCandidates[existingIdx] = {
            order: [...orderUsed],
            filter: filterUsed,
            tie: tieUsed,
            jobFilters: jobFiltersUsed ? [...jobFiltersUsed] : undefined,
            scan: scanDirUsed,
            placedCount: alt.placedItems.length,
            maxContentCmY: alt.maxContentCmY,
            sig,
          };
        }
        return;
      }
      topCandidates.push({
        order: [...orderUsed],
        filter: filterUsed,
        tie: tieUsed,
        jobFilters: jobFiltersUsed ? [...jobFiltersUsed] : undefined,
        scan: scanDirUsed,
        placedCount: alt.placedItems.length,
        maxContentCmY: alt.maxContentCmY,
        sig,
      });
      topCandidates.sort((a, b) => {
        if (b.placedCount !== a.placedCount) return b.placedCount - a.placedCount;
        return a.maxContentCmY - b.maxContentCmY;
      });
      if (topCandidates.length > TOP_K) {
        topCandidates.length = TOP_K;
      }
    };

    recordCandidate(best, jobsByArea, "all", "minMaxY", undefined, "ltr");

    const updateBest = (
      alt: ReturnType<typeof runStrategy>,
      orderUsed: Job[],
      filterUsed: AngleFilter,
      tieUsed: TieMode,
      jobFiltersUsed?: AngleFilter[],
      scanDirUsed: ScanDir = "ltr",
    ): boolean => {
      recordCandidate(
        alt,
        orderUsed,
        filterUsed,
        tieUsed,
        jobFiltersUsed,
        scanDirUsed,
      );
      if (
        alt.placedItems.length > best.placedItems.length ||
        (alt.placedItems.length === best.placedItems.length &&
          alt.maxContentCmY < best.maxContentCmY - 0.001)
      ) {
        best = alt;
        bestOrder = orderUsed;
        bestFilter = filterUsed;
        bestTieMode = tieUsed;
        bestJobFilters = jobFiltersUsed;
        bestScanDir = scanDirUsed;
        return true;
      }
      return false;
    };

    const orientationModes: AngleFilter[] = [
      "upright",
      "upright-180",
      "sideways",
    ];

    if (jobs.length > 1) {
      const TINY_AREA_CM2 = 15;
      const regularJobs = jobs.filter((j) => j.wCm * j.hCm >= TINY_AREA_CM2);
      const tinyJobs = jobs.filter((j) => j.wCm * j.hCm < TINY_AREA_CM2);

      // Strategy 3: Height-band ascending
      const jobsByBandAsc = [
        ...[...regularJobs].sort((a, b) => {
          const minA = Math.min(a.wCm, a.hCm);
          const minB = Math.min(b.wCm, b.hCm);
          if (Math.abs(minA - minB) > EPS) return minA - minB;
          return a.wCm * a.hCm - b.wCm * b.hCm;
        }),
        ...tinyJobs,
      ];

      // Strategy 4: Area ascending with tiny pieces last
      const jobsByAreaAsc = [
        ...[...regularJobs].sort((a, b) => a.wCm * a.hCm - b.wCm * b.hCm),
        ...tinyJobs,
      ];

      // Strategy 5: Shortest-side ascending
      const jobsByShortest = [...jobs].sort((a, b) => {
        const minA = Math.min(a.wCm, a.hCm);
        const minB = Math.min(b.wCm, b.hCm);
        if (Math.abs(minA - minB) > EPS) return minA - minB;
        return b.wCm * b.hCm - a.wCm * a.hCm;
      });

      // Strategy 6: Height descending
      const jobsByHeight = [...jobs].sort((a, b) => {
        if (Math.abs(b.hCm - a.hCm) > EPS) return b.hCm - a.hCm;
        return b.wCm * b.hCm - a.wCm * a.hCm;
      });

      // Strategy 7: Width descending
      const jobsByWidth = [...jobs].sort((a, b) => {
        if (Math.abs(b.wCm - a.wCm) > EPS) return b.wCm - a.wCm;
        return b.wCm * b.hCm - a.wCm * a.hCm;
      });

      // Strategy 8: Perimeter descending
      const jobsByPerimeter = [...jobs].sort((a, b) => {
        const pA = a.wCm + a.hCm;
        const pB = b.wCm + b.hCm;
        if (Math.abs(pB - pA) > EPS) return pB - pA;
        return b.wCm * b.hCm - a.wCm * a.hCm;
      });

      // Strategy 9: Big + small interleaved
      const jobsInterleaved: typeof jobs = [];
      let left = 0;
      let right = jobsByArea.length - 1;
      while (left <= right) {
        jobsInterleaved.push(jobsByArea[left++]);
        if (left <= right) jobsInterleaved.push(jobsByArea[right--]);
      }

      // Strategy 10: Human-style Width-Pairing
      // Mode "3-across": keeps tall anchors upright (e.g. 3 hoodie bodies side-by-side across 180cm)
      // Mode "2-col": pairs 2 big bodies per row + fills remaining side column with sleeves/hoods (like 229/230cm human layout)
      const buildWidthPairedOrder = (
        mode: "3-across" | "2-col" | "free",
        useDiagFill: boolean,
      ): { order: Job[]; filters: AngleFilter[] } => {
        const pool = [...jobsByArea];
        const outOrder: Job[] = [];
        const outFilters: AngleFilter[] = [];
        const used = new Uint8Array(pool.length);

        const fillFilter: AngleFilter = useDiagFill ? "all-diag" : "all";
        // Treat only true main body panels (>= 80% of largest piece area) as "big"
        // so sleeves (~55-75% area) are actively paired into the 3rd column next to 2 bodies!
        const bigAreaThreshold =
          pool.length > 0 ? pool[0].wCm * pool[0].hCm * 0.8 : 0;

        const jobHasFilter = (j: Job, f: AngleFilter): boolean => {
          if (f === "upright-180") {
            return j.variants.some(
              (v) => v.rotationDeg === 0 || v.rotationDeg === 180,
            );
          }
          if (f === "sideways") {
            return j.variants.some(
              (v) => v.rotationDeg === 90 || v.rotationDeg === 270,
            );
          }
          return true;
        };

        let placedCount = 0;
        while (placedCount < pool.length) {
          let anchorIdx = -1;
          for (let i = 0; i < pool.length; i++) {
            if (!used[i]) {
              anchorIdx = i;
              break;
            }
          }
          if (anchorIdx === -1) break;

          const anchor = pool[anchorIdx];
          used[anchorIdx] = 1;
          placedCount++;

          const anchorIsBig = anchor.wCm * anchor.hCm >= bigAreaThreshold;
          const anchorFilter: AngleFilter =
            mode === "free"
              ? fillFilter
              : anchorIsBig && jobHasFilter(anchor, "upright-180")
                ? "upright-180"
                : fillFilter;
          const anchorW = anchor.wCm;

          outOrder.push(anchor);
          outFilters.push(anchorFilter);

          let remW = printableW - anchorW;
          let bigInRow = anchorIsBig ? 1 : 0;

          while (remW > gapCm + 1) {
            let bestIdx = -1;
            let bestFitW = -1;
            let bestFitFilter: AngleFilter = fillFilter;

            for (let i = 0; i < pool.length; i++) {
              if (used[i]) continue;
              const cand = pool[i];
              const candIsBig = cand.wCm * cand.hCm >= bigAreaThreshold;
              if (mode === "2-col" && candIsBig && bigInRow >= 2) continue;

              // Try upright width
              if (
                jobHasFilter(cand, "upright-180") &&
                cand.wCm + gapCm <= remW + EPS &&
                cand.wCm > bestFitW
              ) {
                bestFitW = cand.wCm;
                bestIdx = i;
                bestFitFilter = candIsBig ? "upright-180" : fillFilter;
              }
              // Try sideways width (only for non-big pieces in 3-across/2-col, or all in free)
              if (
                (mode === "free" || !candIsBig) &&
                jobHasFilter(cand, "sideways") &&
                cand.hCm + gapCm <= remW + EPS &&
                cand.hCm > bestFitW
              ) {
                bestFitW = cand.hCm;
                bestIdx = i;
                bestFitFilter = fillFilter;
              }
            }

            if (bestIdx === -1) break;
            used[bestIdx] = 1;
            placedCount++;
            if (pool[bestIdx].wCm * pool[bestIdx].hCm >= bigAreaThreshold) {
              bigInRow++;
            }
            outOrder.push(pool[bestIdx]);
            outFilters.push(bestFitFilter);
            remW -= bestFitW + gapCm;
          }
        }

        return { order: outOrder, filters: outFilters };
      };

      const widthPair3Across = buildWidthPairedOrder("3-across", false);
      const widthPair2Col = buildWidthPairedOrder("2-col", false);
      const widthPairFree = buildWidthPairedOrder("free", false);

      // Jostle helper: re-packs items sorted by bottom edge descending (shakes out tail bottlenecks)
      const runJostle = (
        startRes: ReturnType<typeof runStrategy>,
        startOrder: Job[],
        startFilters: AngleFilter[] | undefined,
        startFilter: AngleFilter,
        tie: TieMode,
        startScan: ScanDir,
        step: number,
        bounces: number,
        deadline: number,
      ) => {
        let curRes = startRes;
        let curOrder = startOrder;
        let curFilters = startFilters;
        let curScan: ScanDir = startScan;

        const jobByInstance = new Map<string, { job: Job; filter: AngleFilter }>();
        for (let i = 0; i < curOrder.length; i++) {
          jobByInstance.set(curOrder[i].instanceId, {
            job: curOrder[i],
            filter: curFilters ? curFilters[i] : startFilter,
          });
        }

        for (let b = 0; b < bounces; b++) {
          if (performance.now() > deadline) break;
          if (curRes.placedItems.length !== jobs.length) break;

          // Sort by bottom edge descending (alternate with top edge descending on odd bounces)
          const sortedPlaced = [...curRes.placedItems].sort((a, bItem) => {
            const metricA = b % 2 === 0 ? a.yCm + a.hCm : a.yCm;
            const metricB = b % 2 === 0 ? bItem.yCm + bItem.hCm : bItem.yCm;
            if (Math.abs(metricB - metricA) > 0.01) return metricB - metricA;
            return bItem.wCm * bItem.hCm - a.wCm * a.hCm;
          });

          const nextOrder: Job[] = [];
          const nextFilters: AngleFilter[] = [];
          for (const p of sortedPlaced) {
            const entry = jobByInstance.get(p.instanceId);
            if (entry) {
              nextOrder.push(entry.job);
              nextFilters.push(entry.filter);
            }
          }
          if (nextOrder.length !== jobs.length) break;

          curScan = curScan === "ltr" ? "rtl" : "ltr";
          const alt = runStrategy(
            nextOrder,
            startFilter,
            tie,
            step,
            curFilters ? nextFilters : undefined,
            best.placedItems.length === jobs.length
              ? best.maxContentCmY + 3.0
              : Infinity,
            curScan,
          );

          if (alt.placedItems.length === jobs.length) {
            updateBest(
              alt,
              nextOrder,
              startFilter,
              tie,
              curFilters ? nextFilters : undefined,
              curScan,
            );
            curRes = alt;
            curOrder = nextOrder;
            curFilters = curFilters ? nextFilters : undefined;
          } else {
            break;
          }
        }
      };

      // Strategy 11: Exact 2/3-piece Subset-Sum Balanced Row Builder
      // Solves cases like [65, 65, 61, 61, 51, 51] on a 180cm roll where greedy [65+65=130] leaves
      // 50cm (1cm too narrow for 51!), whereas exact subset-sum finds [65+61+51=177] x 2 full rows!
      const buildBalancedWidthRows = (
        uprightOnly: boolean,
      ): { order: Job[]; filters: AngleFilter[] } => {
        const pool = [...jobsByArea];
        const outOrder: Job[] = [];
        const outFilters: AngleFilter[] = [];
        const used = new Uint8Array(pool.length);
        const maxArea = pool.length > 0 ? pool[0].wCm * pool[0].hCm : 0;
        const smallAreaCut = maxArea * 0.45;

        const getOpts = (
          j: Job,
        ): Array<{ w: number; h: number; f: AngleFilter }> => {
          const opts: Array<{ w: number; h: number; f: AngleFilter }> = [];
          const hasUp = j.variants.some(
            (v) => v.rotationDeg === 0 || v.rotationDeg === 180,
          );
          if (hasUp && j.wCm <= printableW + EPS) {
            opts.push({ w: j.wCm, h: j.hCm, f: "upright-180" });
          }
          if (!uprightOnly) {
            const hasSide = j.variants.some(
              (v) => v.rotationDeg === 90 || v.rotationDeg === 270,
            );
            if (hasSide && j.hCm <= printableW + EPS) {
              opts.push({ w: j.hCm, h: j.wCm, f: "sideways" });
            }
          }
          if (opts.length === 0) {
            opts.push({ w: j.wCm, h: j.hCm, f: "all" });
          }
          return opts;
        };

        while (true) {
          // Collect up to 14 largest unused non-small pieces
          const avail: number[] = [];
          for (let i = 0; i < pool.length && avail.length < 14; i++) {
            if (!used[i] && pool[i].wCm * pool[i].hCm >= smallAreaCut) {
              avail.push(i);
            }
          }
          if (avail.length === 0) break;

          const aIdx = avail[0];
          const aOpts = getOpts(pool[aIdx]);

          let bestScore = -Infinity;
          let bestPick: Array<{ idx: number; f: AngleFilter; w: number }> = [
            { idx: aIdx, f: aOpts[0].f, w: aOpts[0].w },
          ];

          for (const oa of aOpts) {
            // 1-piece fallback
            const sc1 = oa.w;
            if (sc1 > bestScore) {
              bestScore = sc1;
              bestPick = [{ idx: aIdx, f: oa.f, w: oa.w }];
            }

            // 2-piece & 3-piece exact combinations
            for (let bi = 1; bi < avail.length; bi++) {
              const bIdx = avail[bi];
              const bOpts = getOpts(pool[bIdx]);
              for (const ob of bOpts) {
                const w2 = oa.w + ob.w + gapCm;
                if (w2 > printableW + EPS) continue;

                const hDiff2 = Math.abs(oa.h - ob.h);
                const sc2 = oa.w + ob.w - 0.12 * hDiff2;
                if (sc2 > bestScore) {
                  bestScore = sc2;
                  bestPick = [
                    { idx: aIdx, f: oa.f, w: oa.w },
                    { idx: bIdx, f: ob.f, w: ob.w },
                  ];
                }

                // 3-piece combination
                const rem2 = printableW - w2 - gapCm;
                if (rem2 > 5) {
                  for (let ci = bi + 1; ci < avail.length; ci++) {
                    const cIdx = avail[ci];
                    const cOpts = getOpts(pool[cIdx]);
                    for (const oc of cOpts) {
                      if (oc.w > rem2 + EPS) continue;
                      const maxH = Math.max(oa.h, ob.h, oc.h);
                      const minH = Math.min(oa.h, ob.h, oc.h);
                      // Bonus (+4 cm) for packing 3 substantial pieces into a full-width row
                      const sc3 = oa.w + ob.w + oc.w + 4.0 - 0.15 * (maxH - minH);
                      if (sc3 > bestScore) {
                        bestScore = sc3;
                        bestPick = [
                          { idx: aIdx, f: oa.f, w: oa.w },
                          { idx: bIdx, f: ob.f, w: ob.w },
                          { idx: cIdx, f: oc.f, w: oc.w },
                        ];
                      }
                    }
                  }
                }
              }
            }
          }

          for (const p of bestPick) {
            used[p.idx] = 1;
            outOrder.push(pool[p.idx]);
            outFilters.push(p.f);
          }
        }

        // Append all remaining smaller pieces (hoods, collars, pockets) with free rotation
        for (let i = 0; i < pool.length; i++) {
          if (!used[i]) {
            used[i] = 1;
            outOrder.push(pool[i]);
            outFilters.push("all");
          }
        }

        return { order: outOrder, filters: outFilters };
      };

      const balancedRowsUpright = buildBalancedWidthRows(true);
      const balancedRowsMixed = buildBalancedWidthRows(false);

      // Alternating-row neck-to-neck interlocking filters: Row 1 uses "flip-180" (flat hem at y=0, neck down),
      // Row 2 uses "upright-180" (neck up interlocking into Row 1, flat hem at bottom!), tail is free!
      const makeInterlockRowFilters = (baseFilters: AngleFilter[]): AngleFilter[] => {
        let row1Count = 0;
        return baseFilters.map((f) => {
          if (f === "upright-180" && row1Count < 3) {
            row1Count++;
            return "flip-180";
          }
          return f;
        });
      };
      const balancedRowsInterlockFilters = makeInterlockRowFilters(
        balancedRowsUpright.filters,
      );

      // Helper: keep the largest `keepFraction` of pieces in a uniform column orientation
      // (e.g. upright-180 so 2 bodies + 1 sleeve form clean full-width rows without greedy 90° flipping),
      // while freeing all smaller pieces (sleeves, hoods, collars) to rotate freely!
      const makeHeadFilter = (
        order: Job[],
        keepFraction: number,
        headFilter: AngleFilter,
        tailFilter: AngleFilter = "all",
      ): AngleFilter[] => {
        const cut = Math.max(1, Math.round(order.length * keepFraction));
        return order.map((_, i) => (i < cut ? headFilter : tailFilter));
      };

      // Deterministic PRNG seeded uniquely per worker profile so parallel workers explore distinct basins
      let seed = (0x9e3779b9 + (profile?.seedIndex ?? 0) * 0x85ebca6b) | 0;
      const nextRand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };

      const makeShuffledOrder = (): Job[] => {
        const arr = [...jobsByArea];
        for (let k = arr.length - 1; k > 0; k--) {
          const j = Math.floor(nextRand() * (k + 1));
          [arr[k], arr[j]] = [arr[j], arr[k]];
        }
        return arr;
      };

      // Phase A: Strategy-specialized initial seeds (each parallel worker focuses on a distinct family!)
      type SeedSpec = {
        order: Job[];
        filter: AngleFilter;
        tie: TieMode;
        scan: ScanDir;
        jobFilters?: AngleFilter[];
      };

      const diagTail = (f: AngleFilter): AngleFilter =>
        searchWithDiag && f === "all" ? "all-diag" : f;

      let phaseASeeds: SeedSpec[];
      if (strategyKind === "diagonal-search") {
        phaseASeeds = [
          {
            order: balancedRowsUpright.order,
            filter: "all-diag",
            tie: "compact",
            scan: "ltr",
            jobFilters: balancedRowsUpright.filters.map(diagTail),
          },
          {
            order: jobsByArea,
            filter: "all-diag",
            tie: "compact",
            scan: "ltr",
            jobFilters: makeHeadFilter(jobsByArea, 0.35, "upright-180", "all-diag"),
          },
          {
            order: jobsByArea,
            filter: "all-diag",
            tie: "wallHug",
            scan: "alt",
          },
          {
            order: widthPair2Col.order,
            filter: "all-diag",
            tie: "compact",
            scan: "ltr",
            jobFilters: widthPair2Col.filters.map(diagTail),
          },
          {
            order: jobsByArea,
            filter: "all-diag",
            tie: "compact",
            scan: "ltr",
          },
          {
            order: jobsByLongest,
            filter: "all-diag",
            tie: "compact",
            scan: "ltr",
          },
        ];
      } else if (strategyKind === "small-first-jostle") {
        phaseASeeds = [
          { order: jobsByAreaAsc, filter: "all", tie: "compact", scan: "ltr" },
          { order: jobsByAreaAsc, filter: "all", tie: "wallHug", scan: "alt" },
          { order: jobsByBandAsc, filter: "all", tie: "compact", scan: "ltr" },
          { order: jobsByBandAsc, filter: "all", tie: "minMaxY", scan: "rtl" },
          { order: jobsInterleaved, filter: "all", tie: "compact", scan: "alt" },
          { order: jobsByShortest, filter: "all", tie: "wallHug", scan: "ltr" },
          {
            order: balancedRowsUpright.order,
            filter: "all",
            tie: "compact",
            scan: "rtl",
            jobFilters: balancedRowsUpright.filters,
          },
        ];
      } else if (strategyKind === "random-explore") {
        phaseASeeds = [
          {
            order: balancedRowsMixed.order,
            filter: "all",
            tie: "compact",
            scan: "alt",
            jobFilters: balancedRowsMixed.filters,
          },
          ...Array.from({ length: 8 }, (_, idx): SeedSpec => ({
            order: makeShuffledOrder(),
            filter: idx % 3 === 0 ? "upright-180" : "all",
            tie: idx % 2 === 0 ? "compact" : "wallHug",
            scan: idx % 3 === 0 ? "rtl" : idx % 3 === 1 ? "alt" : "ltr",
          })),
        ];
      } else if (strategyKind === "two-col-interlock") {
        phaseASeeds = [
          {
            order: widthPair2Col.order,
            filter: "all",
            tie: "compact",
            scan: "ltr",
            jobFilters: widthPair2Col.filters,
          },
          {
            order: widthPair2Col.order,
            filter: "all",
            tie: "wallHug",
            scan: "alt",
            jobFilters: widthPair2Col.filters,
          },
          {
            order: widthPair3Across.order,
            filter: "all",
            tie: "compact",
            scan: "ltr",
            jobFilters: widthPair3Across.filters,
          },
          {
            order: widthPair3Across.order,
            filter: "all",
            tie: "wallHug",
            scan: "rtl",
            jobFilters: widthPair3Across.filters,
          },
          {
            order: jobsByArea,
            filter: "all",
            tie: "wallHug",
            scan: "ltr",
            jobFilters: makeHeadFilter(jobsByArea, 0.5, "upright-180", "all"),
          },
          { order: jobsByHeight, filter: "all", tie: "wallHug", scan: "alt" },
          { order: jobsByWidth, filter: "all", tie: "compact", scan: "ltr" },
        ];
      } else if (strategyKind === "free-sa-compact") {
        phaseASeeds = [
          { order: jobsByArea, filter: "all", tie: "compact", scan: "alt" },
          { order: jobsByArea, filter: "all", tie: "wallHug", scan: "ltr" },
          { order: jobsByLongest, filter: "all", tie: "compact", scan: "ltr" },
          { order: jobsByHeight, filter: "all", tie: "compact", scan: "alt" },
          { order: jobsByWidth, filter: "all", tie: "minMaxY", scan: "ltr" },
          { order: jobsByPerimeter, filter: "all", tie: "compact", scan: "ltr" },
          { order: jobsByArea, filter: "sideways", tie: "minMaxY", scan: "ltr" },
          {
            order: widthPairFree.order,
            filter: "all",
            tie: "compact",
            scan: "alt",
          },
        ];
      } else {
        // Default / "balanced-upright": exact 2/3-piece Subset-Sum full-width rows + neck-to-neck interlocking
        phaseASeeds = [
          {
            order: balancedRowsUpright.order,
            filter: "all",
            tie: "compact",
            scan: "ltr",
            jobFilters: balancedRowsInterlockFilters,
          },
          {
            order: balancedRowsUpright.order,
            filter: "all",
            tie: "wallHug",
            scan: "ltr",
            jobFilters: balancedRowsInterlockFilters,
          },
          {
            order: balancedRowsUpright.order,
            filter: "all",
            tie: "compact",
            scan: "ltr",
            jobFilters: balancedRowsUpright.filters,
          },
          {
            order: balancedRowsUpright.order,
            filter: "all",
            tie: "wallHug",
            scan: "ltr",
            jobFilters: balancedRowsUpright.filters,
          },
          {
            order: balancedRowsUpright.order,
            filter: "all",
            tie: "minMaxY",
            scan: "alt",
            jobFilters: balancedRowsInterlockFilters,
          },
          {
            order: balancedRowsMixed.order,
            filter: "all",
            tie: "compact",
            scan: "ltr",
            jobFilters: balancedRowsMixed.filters,
          },
          {
            order: jobsByArea,
            filter: "all",
            tie: "compact",
            scan: "ltr",
            jobFilters: makeHeadFilter(jobsByArea, 0.35, "flip-180", "all"),
          },
          {
            order: jobsByArea,
            filter: "all",
            tie: "compact",
            scan: "ltr",
            jobFilters: makeHeadFilter(jobsByArea, 0.35, "upright-180", "all"),
          },
          {
            order: jobsByArea,
            filter: "all",
            tie: "compact",
            scan: "alt",
            jobFilters: makeHeadFilter(jobsByArea, 0.5, "upright-180", "all"),
          },
          { order: jobsByArea, filter: "upright-180", tie: "compact", scan: "ltr" },
        ];
      }

      // Reserve ~28% of budget (capped at 2600ms) for Phase C so sub-column runs still get full Phase A & B!
      const phaseCReserveMs = Math.min(2600, Math.floor(ultraBudgetMs * 0.28));
      const searchDeadline = ultraDeadline - phaseCReserveMs;

      for (const s of phaseASeeds) {
        if (performance.now() > searchDeadline - Math.min(1800, ultraBudgetMs * 0.2)) break;
        const seedCutoff =
          best.placedItems.length === jobs.length
            ? best.maxContentCmY + 3.0
            : Infinity;
        updateBest(
          runStrategy(
            s.order,
            s.filter,
            s.tie,
            fastStep,
            s.jobFilters,
            seedCutoff,
            s.scan,
          ),
          s.order,
          s.filter,
          s.tie,
          s.jobFilters,
          s.scan,
        );
      }

      // Quick Jostle compaction on the Phase A winner
      runJostle(
        best,
        bestOrder,
        bestJobFilters,
        bestFilter,
        bestTieMode,
        bestScanDir,
        fastStep,
        strategyKind === "small-first-jostle" ? 5 : 3,
        searchDeadline - 1500,
      );

      // Phase B: Multi-Basin Simulated Annealing + Ruin-and-Recreate
      const allFilterChoices: AngleFilter[] = searchWithDiag
        ? ["all-diag", "all", "upright-180", "flip-180", "sideways", "upright"]
        : ["all", "upright-180", "flip-180", "sideways", "upright"];
      const allTieChoices: TieMode[] = [
        "compact",
        "minMaxY",
        "wallHug",
        "minGyNarrow",
        "minGyWide",
      ];
      const allScanChoices: ScanDir[] = ["ltr", "rtl", "alt"];
      const sizeKeyOf = (j: Job) =>
        `${Math.round(Math.min(j.wCm, j.hCm))}x${Math.round(Math.max(j.wCm, j.hCm))}`;

      const uniqueSizeKeys = Array.from(new Set(jobs.map(sizeKeyOf)));
      const searchStart = performance.now();

      // Helper to find the job index of a bottleneck piece (one touching the bottom edge maxContentCmY)
      const pickBottleneckIndex = (
        order: Job[],
        res: ReturnType<typeof runStrategy>,
      ): number => {
        if (res.placedItems.length === 0) {
          return Math.floor(nextRand() * order.length);
        }
        const threshold = res.maxContentCmY - 3.5;
        const bottleneckIds = new Set<string>();
        for (const p of res.placedItems) {
          if (p.yCm - config.topBottomMarginCm + p.hCm >= threshold) {
            bottleneckIds.add(p.instanceId);
          }
        }
        const indices: number[] = [];
        for (let k = 0; k < order.length; k++) {
          if (bottleneckIds.has(order[k].instanceId)) {
            indices.push(k);
          }
        }
        if (indices.length > 0) {
          return indices[Math.floor(nextRand() * indices.length)];
        }
        return Math.floor(nextRand() * order.length);
      };

      // Pick a genuinely distinct second-best candidate for Basin 2
      const secondCand =
        topCandidates.find(
          (c) =>
            c.order[0]?.instanceId !== bestOrder[0]?.instanceId ||
            c.tie !== bestTieMode,
        ) ?? topCandidates[1];

      interface BasinSpec {
        order: Job[];
        filters: AngleFilter[];
        tie: TieMode;
        scan: ScanDir;
        budgetShare: number;
        tempStart: number;
        useGlobalBestStart?: boolean;
      }

      const basins: BasinSpec[] = [
        // Basin 1 (35% budget): Simulated Annealing from Phase A global best (fully free rotations)
        {
          order: [...bestOrder],
          filters: bestJobFilters
            ? [...bestJobFilters]
            : bestOrder.map(() => bestFilter),
          tie: bestTieMode,
          scan: bestScanDir,
          budgetShare: 0.35,
          tempStart: 2.2,
        },
        // Basin 2 (35% budget): Simulated Annealing from 2nd diverse seed (e.g. Width-Pairing / Longest)
        {
          order: secondCand ? [...secondCand.order] : [...widthPairFree.order],
          filters: secondCand
            ? secondCand.jobFilters
              ? [...secondCand.jobFilters]
              : secondCand.order.map(() => secondCand.filter)
            : [...widthPairFree.filters],
          tie: secondCand ? secondCand.tie : "wallHug",
          scan: secondCand ? secondCand.scan : "alt",
          budgetShare: 0.35,
          tempStart: 2.8,
        },
        // Basin 3 (30% budget): Focused intensification + Ruin-and-Recreate on global best
        {
          order: [...bestOrder],
          filters: bestJobFilters
            ? [...bestJobFilters]
            : bestOrder.map(() => bestFilter),
          tie: bestTieMode,
          scan: bestScanDir,
          budgetShare: 0.3,
          tempStart: 0.8,
          useGlobalBestStart: true,
        },
      ];

      const totalSearchMs = Math.max(1, searchDeadline - searchStart);
      const maxItersPerBasin = jobs.length <= 80 ? 450 : 110;
      let cumShare = 0;

      for (let bIdx = 0; bIdx < basins.length; bIdx++) {
        const spec = basins[bIdx];
        cumShare += spec.budgetShare;
        const basinStart = performance.now();
        const basinEnd = Math.min(
          searchStart + cumShare * totalSearchMs,
          searchDeadline,
        );
        if (basinStart >= basinEnd) break;
        const basinDuration = Math.max(1, basinEnd - basinStart);

        let rBestOrder = spec.useGlobalBestStart
          ? [...bestOrder]
          : [...spec.order];
        let rBestFilters = spec.useGlobalBestStart
          ? bestJobFilters
            ? [...bestJobFilters]
            : bestOrder.map(() => bestFilter)
          : [...spec.filters];
        let rBestTie: TieMode = spec.useGlobalBestStart
          ? bestTieMode
          : spec.tie;
        let rBestScan: ScanDir = spec.useGlobalBestStart
          ? bestScanDir
          : spec.scan;

        let rBest = spec.useGlobalBestStart
          ? best
          : runStrategy(
              rBestOrder,
              "all",
              rBestTie,
              fastStep,
              rBestFilters,
              Infinity,
              rBestScan,
            );
        if (!spec.useGlobalBestStart) {
          updateBest(
            rBest,
            rBestOrder,
            "all",
            rBestTie,
            rBestFilters,
            rBestScan,
          );
        }

        let currentOrder = [...rBestOrder];
        let currentFilters = [...rBestFilters];
        let currentTie: TieMode = rBestTie;
        let currentScan: ScanDir = rBestScan;
        let currentRes = rBest;
        let staleIters = 0;

        for (let iter = 0; iter < maxItersPerBasin; iter++) {
          const now = performance.now();
          if (now > basinEnd) break;

          // Exponentially cooling SA temperature
          const progress = Math.min(1, (now - basinStart) / basinDuration);
          const temp = spec.tempStart * Math.pow(0.03, progress);

          const candOrder = [...currentOrder];
          const candFilters = [...currentFilters];
          let candTie: TieMode = currentTie;
          let candScan: ScanDir = currentScan;

          if (staleIters >= 20) {
            // Re-anchor at this basin's best with a multi-move perturbation
            for (let k = 0; k < candOrder.length; k++) {
              candOrder[k] = rBestOrder[k];
              candFilters[k] = rBestFilters[k];
            }
            candTie = rBestTie;
            candScan =
              nextRand() < 0.4
                ? allScanChoices[Math.floor(nextRand() * allScanChoices.length)]
                : rBestScan;
            const kickSwaps = Math.min(
              5,
              Math.max(2, Math.floor(candOrder.length / 5)),
            );
            for (let k = 0; k < kickSwaps; k++) {
              const a = Math.floor(nextRand() * candOrder.length);
              const b = Math.floor(nextRand() * candOrder.length);
              if (a !== b) {
                [candOrder[a], candOrder[b]] = [candOrder[b], candOrder[a]];
                [candFilters[a], candFilters[b]] = [
                  candFilters[b],
                  candFilters[a],
                ];
              }
            }
            if (nextRand() < 0.65 && uniqueSizeKeys.length > 0) {
              const targetKey =
                uniqueSizeKeys[Math.floor(nextRand() * uniqueSizeKeys.length)];
              const nextF =
                allFilterChoices[
                  Math.floor(nextRand() * allFilterChoices.length)
                ];
              for (let k = 0; k < candOrder.length; k++) {
                if (sizeKeyOf(candOrder[k]) === targetKey) {
                  candFilters[k] = nextF;
                }
              }
            }
            staleIters = 0;
          } else {
            const r = nextRand();
            if (r < 0.3) {
              // Bottleneck-directed promotion: move a bottom-most piece earlier in the order
              const from = pickBottleneckIndex(candOrder, currentRes);
              const to = Math.floor(nextRand() * Math.max(1, from));
              if (from !== to) {
                const [movedJob] = candOrder.splice(from, 1);
                const [movedF] = candFilters.splice(from, 1);
                candOrder.splice(to, 0, movedJob);
                candFilters.splice(to, 0, movedF);
              }
            } else if (r < 0.52) {
              // Swap 2 jobs
              const a = Math.floor(nextRand() * candOrder.length);
              const b = Math.floor(nextRand() * candOrder.length);
              if (a !== b) {
                [candOrder[a], candOrder[b]] = [candOrder[b], candOrder[a]];
                [candFilters[a], candFilters[b]] = [
                  candFilters[b],
                  candFilters[a],
                ];
              }
            } else if (r < 0.68 && candOrder.length >= 5) {
              // Ruin-and-Recreate (LNS): take a contiguous block (or bottom tail) and re-order + re-orient
              const blockLen = Math.min(
                candOrder.length,
                Math.max(3, Math.floor(3 + nextRand() * Math.min(8, candOrder.length * 0.3))),
              );
              const startIdx =
                nextRand() < 0.5
                  ? Math.max(0, candOrder.length - blockLen)
                  : Math.floor(nextRand() * (candOrder.length - blockLen + 1));
              const subPairs = [];
              for (let k = startIdx; k < startIdx + blockLen; k++) {
                subPairs.push({ job: candOrder[k], filter: candFilters[k] });
              }
              // Fisher-Yates shuffle the ruined block
              for (let k = subPairs.length - 1; k > 0; k--) {
                const j = Math.floor(nextRand() * (k + 1));
                [subPairs[k], subPairs[j]] = [subPairs[j], subPairs[k]];
              }
              const flipBlockOrient = nextRand() < 0.5;
              for (let k = 0; k < subPairs.length; k++) {
                candOrder[startIdx + k] = subPairs[k].job;
                candFilters[startIdx + k] = flipBlockOrient
                  ? allFilterChoices[
                      Math.floor(nextRand() * allFilterChoices.length)
                    ]
                  : subPairs[k].filter;
              }
            } else if (r < 0.82 && uniqueSizeKeys.length > 0) {
              // Flip orientation mode for an entire size group (fully free!)
              const targetKey =
                uniqueSizeKeys[Math.floor(nextRand() * uniqueSizeKeys.length)];
              const nextF =
                allFilterChoices[
                  Math.floor(nextRand() * allFilterChoices.length)
                ];
              for (let k = 0; k < candOrder.length; k++) {
                if (sizeKeyOf(candOrder[k]) === targetKey) {
                  candFilters[k] = nextF;
                }
              }
            } else if (r < 0.92) {
              // Flip orientation of a bottleneck or random single job
              const idx =
                nextRand() < 0.65
                  ? pickBottleneckIndex(candOrder, currentRes)
                  : Math.floor(nextRand() * candOrder.length);
              candFilters[idx] =
                allFilterChoices[
                  Math.floor(nextRand() * allFilterChoices.length)
                ];
            } else if (r < 0.96) {
              // Switch scan direction
              candScan =
                allScanChoices[Math.floor(nextRand() * allScanChoices.length)];
            } else {
              // Switch tie-breaking heuristic
              candTie =
                allTieChoices[Math.floor(nextRand() * allTieChoices.length)];
            }
          }

          // SA-aware cutoff: allow uphill moves within temperature window so SA can escape local minima
          const cutoff =
            currentRes.placedItems.length === jobs.length
              ? Math.max(rBest.maxContentCmY, currentRes.maxContentCmY) +
                Math.max(0.3, temp * 2.5)
              : Infinity;

          const alt = runStrategy(
            candOrder,
            "all",
            candTie,
            fastStep,
            candFilters,
            cutoff,
            candScan,
          );

          if (
            alt.placedItems.length > rBest.placedItems.length ||
            (alt.placedItems.length === rBest.placedItems.length &&
              alt.maxContentCmY < rBest.maxContentCmY - 0.001)
          ) {
            rBest = alt;
            rBestOrder = candOrder;
            rBestFilters = candFilters;
            rBestTie = candTie;
            rBestScan = candScan;
            currentOrder = candOrder;
            currentFilters = candFilters;
            currentTie = candTie;
            currentScan = candScan;
            currentRes = alt;
            staleIters = 0;
            updateBest(alt, candOrder, "all", candTie, candFilters, candScan);
          } else if (alt.placedItems.length === currentRes.placedItems.length) {
            const delta = alt.maxContentCmY - currentRes.maxContentCmY;
            if (delta <= 0.01 || nextRand() < Math.exp(-delta / Math.max(0.05, temp))) {
              currentOrder = candOrder;
              currentFilters = candFilters;
              currentTie = candTie;
              currentScan = candScan;
              currentRes = alt;
            }
            staleIters++;
          } else {
            staleIters++;
          }
        }

        // Jostle bounce on this basin's best before moving to next basin
        runJostle(
          rBest,
          rBestOrder,
          rBestFilters,
          "all",
          rBestTie,
          rBestScan,
          fastStep,
          2,
          basinEnd,
        );
      }

      // Phase C: High-resolution (5 cells/cm = 2mm/cell on 180cm roll) exact 1-cell polish
      // across Top-K winning orderings — testing both orthogonal AND diagonal interlocking!
      const polishCtx = buildPackContext(polishCellsPerCm, true);
      const polishJobById = new Map<string, Job>();
      for (const pj of polishCtx.jobs) {
        polishJobById.set(pj.instanceId, pj);
      }

      const mapOrderToPolish = (order: Job[]): Job[] => {
        const mapped: Job[] = [];
        for (const j of order) {
          const pj = polishJobById.get(j.instanceId);
          if (pj) mapped.push(pj);
        }
        return mapped;
      };

      const polishQueue: CandidateConfig[] = [
        {
          order: bestOrder,
          filter: bestFilter,
          tie: bestTieMode,
          jobFilters: bestJobFilters,
          scan: bestScanDir,
          placedCount: best.placedItems.length,
          maxContentCmY: best.maxContentCmY,
          sig: "global_best",
        },
        ...topCandidates,
      ];

      const polishState: {
        best: ReturnType<typeof runStrategy> | null;
        order: Job[];
        filter: AngleFilter;
        tie: TieMode;
        jobFilters?: AngleFilter[];
        scan: ScanDir;
      } = {
        best: null,
        order: polishCtx.jobs,
        filter: "all",
        tie: "compact",
        jobFilters: undefined,
        scan: "ltr",
      };

      const updatePolishBest = (
        alt: ReturnType<typeof runStrategy>,
        orderUsed: Job[],
        filterUsed: AngleFilter,
        tieUsed: TieMode,
        jobFiltersUsed?: AngleFilter[],
        scanDirUsed: ScanDir = "ltr",
      ) => {
        if (
          polishState.best === null ||
          alt.placedItems.length > polishState.best.placedItems.length ||
          (alt.placedItems.length === polishState.best.placedItems.length &&
            alt.maxContentCmY < polishState.best.maxContentCmY - 0.001)
        ) {
          polishState.best = alt;
          polishState.order = orderUsed;
          polishState.filter = filterUsed;
          polishState.tie = tieUsed;
          polishState.jobFilters = jobFiltersUsed;
          polishState.scan = scanDirUsed;
        }
      };

      const seenPolish = new Set<string>();
      let orthoTested = 0;
      let diagTested = 0;
      for (const cand of polishQueue) {
        if (
          orthoTested >= 3 ||
          (performance.now() > ultraDeadline - 1200 && polishState.best !== null)
        ) {
          break;
        }
        const key = `${cand.tie}|${cand.scan}|${cand.order.map((j) => j.instanceId).join(",")}|${cand.jobFilters ? cand.jobFilters.join(",") : cand.filter}`;
        if (seenPolish.has(key)) continue;
        seenPolish.add(key);

        const pOrder = mapOrderToPolish(cand.order);
        if (pOrder.length === 0) continue;
        orthoTested++;

        const curCutoff =
          polishState.best !== null &&
          polishState.best.placedItems.length === polishCtx.jobs.length
            ? polishState.best.maxContentCmY + 0.05
            : Infinity;

        // 1) Exact 1-cell high-res orthogonal polish
        const polishedOrtho = polishCtx.runStrategy(
          pOrder,
          cand.filter,
          cand.tie,
          1,
          cand.jobFilters,
          curCutoff,
          cand.scan,
        );
        updatePolishBest(
          polishedOrtho,
          pOrder,
          cand.filter,
          cand.tie,
          cand.jobFilters,
          cand.scan,
        );

        // 2) ALWAYS test diagonal interlocking on the #1 candidate
        if (diagTested === 0) {
          diagTested++;
          const diagFilters: AngleFilter[] = pOrder.map((j, idx) => {
            const hasDiag = j.variants.some((v) => v.isDiagonal);
            if (hasDiag) return "all-diag";
            return cand.jobFilters ? cand.jobFilters[idx] : cand.filter;
          });
          const diagCutoff =
            polishState.best !== null &&
            polishState.best.placedItems.length === polishCtx.jobs.length
              ? polishState.best.maxContentCmY + 0.05
              : Infinity;
          const polishedDiag = polishCtx.runStrategy(
            pOrder,
            "all",
            cand.tie === "minMaxY" ? "compact" : cand.tie,
            2,
            diagFilters,
            diagCutoff,
            cand.scan,
          );
          if (
            polishedDiag.placedItems.length === polishCtx.jobs.length &&
            (polishState.best === null ||
              polishedDiag.maxContentCmY < polishState.best.maxContentCmY - 0.05)
          ) {
            // Refine winning diagonal layout at exact 1-cell precision
            const polishedDiagExact = polishCtx.runStrategy(
              pOrder,
              "all",
              cand.tie === "minMaxY" ? "compact" : cand.tie,
              1,
              diagFilters,
              polishState.best !== null
                ? polishState.best.maxContentCmY + 0.05
                : Infinity,
              cand.scan,
            );
            updatePolishBest(
              polishedDiagExact,
              pOrder,
              "all",
              cand.tie === "minMaxY" ? "compact" : cand.tie,
              diagFilters,
              cand.scan,
            );
          }
        }
      }

      // Phase C.2: GUARANTEED Partial-Board Tail LNS Optimizer (dedicated budget, skipped in tiny sub-columns)
      if (
        !profile?.isSubColumn &&
        polishState.best !== null &&
        polishState.best.placedItems.length === polishCtx.jobs.length &&
        polishCtx.jobs.length >= 6
      ) {
        const tailDeadline = performance.now() + 1500;
        const basePlaced = [...polishState.best.placedItems].sort(
          (a, bItem) => a.yCm + a.hCm - (bItem.yCm + bItem.hCm),
        );
        const keepCount = Math.max(
          2,
          Math.min(
            basePlaced.length - 3,
            Math.floor(basePlaced.length * 0.35),
          ),
        );
        const keptSet = new Set<string>();
        const prePlaced: Array<{
          placed: PlacedItem;
          variant: VariantMask;
          gx: number;
          gy: number;
        }> = [];

        for (let i = 0; i < keepCount; i++) {
          const p = basePlaced[i];
          const pj = polishJobById.get(p.instanceId);
          if (!pj) continue;
          const v =
            pj.variants.find(
              (vr) => Math.abs(vr.rotationDeg - p.rotationDeg) < 0.01,
            ) ?? pj.variants[0];
          const gx = Math.max(
            0,
            Math.min(
              polishCtx.gridW - v.w,
              Math.round((p.xCm - config.sideMarginCm) * polishCtx.cellsPerCm),
            ),
          );
          const gy = Math.max(
            0,
            Math.round((p.yCm - config.topBottomMarginCm) * polishCtx.cellsPerCm),
          );
          prePlaced.push({ placed: p, variant: v, gx, gy });
          keptSet.add(p.instanceId);
        }

        const tailJobs = polishCtx.jobs.filter((j) => !keptSet.has(j.instanceId));
        if (prePlaced.length === keepCount && tailJobs.length >= 3) {
          const tailTies: TieMode[] = ["compact", "wallHug", "minMaxY"];
          const tailScans: ScanDir[] = ["ltr", "rtl", "alt"];
          const maxTailTries = 24;
          for (let t = 0; t < maxTailTries; t++) {
            if (performance.now() > tailDeadline) break;
            const candTail = [...tailJobs];
            if (t === 0) {
              // Area descending
              candTail.sort((a, b) => b.wCm * b.hCm - a.wCm * a.hCm);
            } else if (t === 1) {
              // Area ascending (hoods first, sleeves last)
              candTail.sort((a, b) => a.wCm * a.hCm - b.wCm * b.hCm);
            } else {
              // Random shuffle of tail pieces
              for (let k = candTail.length - 1; k > 0; k--) {
                const rIdx = Math.floor(nextRand() * (k + 1));
                [candTail[k], candTail[rIdx]] = [candTail[rIdx], candTail[k]];
              }
            }
            const tTie = tailTies[t % tailTies.length];
            const tScan = tailScans[Math.floor(t / 3) % tailScans.length];
            const tFilters: AngleFilter[] = candTail.map((j) =>
              j.variants.some((v) => v.isDiagonal) ? "all-diag" : "all",
            );
            const tCutoff = polishState.best.maxContentCmY + 0.05;
            const tRes = polishCtx.runStrategy(
              candTail,
              "all",
              tTie,
              2,
              tFilters,
              tCutoff,
              tScan,
              prePlaced,
            );
            if (
              tRes.placedItems.length === polishCtx.jobs.length &&
              tRes.maxContentCmY < polishState.best.maxContentCmY - 0.05
            ) {
              // Refine winning tail at exact 1-cell precision
              const tExact = polishCtx.runStrategy(
                candTail,
                "all",
                tTie,
                1,
                tFilters,
                polishState.best.maxContentCmY + 0.05,
                tScan,
                prePlaced,
              );
              if (
                tExact.placedItems.length === polishCtx.jobs.length &&
                tExact.maxContentCmY < polishState.best.maxContentCmY - 0.001
              ) {
                polishState.best = tExact;
              }
            }
          }
        }
      }

      // Final 1-cell high-res Jostle bounce on the winning polished layout
      if (polishState.best !== null && performance.now() < ultraDeadline - 150) {
        const pBestNow = polishState.best;
        if (pBestNow.placedItems.length === polishCtx.jobs.length) {
          const pMap = new Map<string, { job: Job; filter: AngleFilter }>();
          for (let i = 0; i < polishState.order.length; i++) {
            pMap.set(polishState.order[i].instanceId, {
              job: polishState.order[i],
              filter: polishState.jobFilters
                ? polishState.jobFilters[i]
                : polishState.filter,
            });
          }
          const sortedPlaced = [...pBestNow.placedItems].sort((a, bItem) => {
            const mA = a.yCm + a.hCm;
            const mB = bItem.yCm + bItem.hCm;
            if (Math.abs(mB - mA) > 0.01) return mB - mA;
            return bItem.wCm * bItem.hCm - a.wCm * a.hCm;
          });
          const jOrder: Job[] = [];
          const jFilters: AngleFilter[] = [];
          for (const p of sortedPlaced) {
            const e = pMap.get(p.instanceId);
            if (e) {
              jOrder.push(e.job);
              jFilters.push(e.filter);
            }
          }
          if (jOrder.length === polishCtx.jobs.length) {
            const jScan: ScanDir = polishState.scan === "ltr" ? "rtl" : "ltr";
            const jRes = polishCtx.runStrategy(
              jOrder,
              polishState.filter,
              polishState.tie,
              1,
              polishState.jobFilters ? jFilters : undefined,
              pBestNow.maxContentCmY + 0.05,
              jScan,
            );
            updatePolishBest(
              jRes,
              jOrder,
              polishState.filter,
              polishState.tie,
              polishState.jobFilters ? jFilters : undefined,
              jScan,
            );
          }
        }
      }

      if (polishState.best !== null) {
        best = polishState.best;
      }
    } else if (jobs.length === 1) {
      const polishCtx = buildPackContext(polishCellsPerCm, false);
      for (const mode of orientationModes) {
        const alt = polishCtx.runStrategy(polishCtx.jobs, mode, "minMaxY", 1);
        updateBest(alt, polishCtx.jobs, mode, "minMaxY");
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
          Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1),
        )
      : 0;

  const estimatedPrice = Math.round(
    totalLengthMeter * (config.pricePerMeter || 0),
  );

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
