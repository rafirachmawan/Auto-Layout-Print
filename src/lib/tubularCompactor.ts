import type { FoldPair } from "@/lib/tubularRowPacker";
import type {
  AlphaMask,
  DesignItem,
  GangSheetConfig,
  PackingResult,
  PlacedItem,
} from "@/types/gangsheet";

const CELLS_PER_CM = 4; // 0.25 cm per cell -> presisi tinggi, selaras dengan tubularRowPacker

interface RasterizedPiece {
  wCells: number;
  hCells: number;
  /** Dilated solid cells (1 = occupied including gap/2 safety) */
  cells: Uint8Array;
  /** Packed 32-bit row bitsets for 32x faster collision checks */
  pWords: number;
  rowBits: Uint32Array;
  /** Row indices that have at least one solid cell */
  nonEmptyRows: Int32Array;
  /** Minimum occupied cells per row count (for fast row-free skip) */
  minRowPop: number;
}

function buildRasterizedPiece(
  item: DesignItem,
  rotDeg: number,
  gapCm: number,
): RasterizedPiece {
  const wCells = Math.max(1, Math.ceil(item.targetCm.w * CELLS_PER_CM));
  const hCells = Math.max(1, Math.ceil(item.targetCm.h * CELLS_PER_CM));
  const raw = new Uint8Array(wCells * hCells);
  const mask: AlphaMask | undefined = item.alphaMask;
  const is180 = Math.abs((((rotDeg % 360) + 360) % 360) - 180) < 1;

  if (!mask || mask.width <= 0 || mask.height <= 0) {
    raw.fill(1);
  } else if (gapCm <= 0.01) {
    // Mode shared cut line (gap 0 mm): center-sampling presisi tanpa padding tak terlihat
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
        const x1 = Math.max(x0 + 1, Math.ceil(((cx + 1) / wCells) * mask.width));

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

  // Dilate for gap safety (half-gap per side; 0 cells when gapCm <= 0.01)
  const padCells =
    gapCm > 0.01 ? Math.max(1, Math.ceil(gapCm * 0.5 * CELLS_PER_CM)) : 0;

  let finalCells = raw;
  if (padCells > 0) {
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
    finalCells = dilated;
  }

  const pWords = (wCells + 31) >>> 5;
  const rowBits = new Uint32Array(hCells * pWords);
  const nonEmptyList: number[] = [];
  let minRowPop = wCells;

  for (let cy = 0; cy < hCells; cy++) {
    const srcOff = cy * wCells;
    const dstOff = cy * pWords;
    let pop = 0;
    for (let cx = 0; cx < wCells; cx++) {
      if (finalCells[srcOff + cx] === 1) {
        rowBits[dstOff + (cx >>> 5)] |= 1 << (cx & 31);
        pop++;
      }
    }
    if (pop > 0) {
      nonEmptyList.push(cy);
      if (pop < minRowPop) minRowPop = pop;
    }
  }

  return {
    wCells,
    hCells,
    cells: finalCells,
    pWords,
    rowBits,
    nonEmptyRows: new Int32Array(nonEmptyList),
    minRowPop: nonEmptyList.length > 0 ? minRowPop : 0,
  };
}

function getFoldEdge(p: PlacedItem): "left" | "right" | null {
  if (
    p.instanceId.includes("_foldL_") ||
    p.instanceId.includes("_b1L_") ||
    p.instanceId.includes("_b2L_")
  ) {
    return "left";
  }
  if (
    p.instanceId.includes("_foldR_") ||
    p.instanceId.includes("_b1R_") ||
    p.instanceId.includes("_b2R_")
  ) {
    return "right";
  }
  return null;
}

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

/**
 * Tahap 2 True-Shape Compactor (0.25 cm bitset, Global Pocket-Jump + Flip 0°↔180°):
 * Merapatkan seluruh potongan (lipatan tepi + tengah + ekor bawah) dalam 1 grid true-shape
 * berbasis `alphaMask`:
 * - Potongan lipatan tepi tetap terkunci di X tepi kiri / tepi kanan (bisa geser naik & uji flip 0°↔180°
 *   dengan menukar `leftHalf ↔ rightHalf` agar garis belah selalu menempel di lipatan kain).
 * - Potongan tengah & bawah bebas "melompat" dari y = 0 ke kantong kosong mana pun di atasnya
 *   serta menguji rotasi 0° ↔ 180° agar lengkungan lengan/bahu saling mengunci maksimal!
 */
export function compactTubularTrueShape(
  result: PackingResult,
  itemsById: Map<string, DesignItem>,
  config: GangSheetConfig,
  foldPairs?: Map<string, FoldPair>,
): PackingResult {
  if (result.placedItems.length <= 1) return result;

  const sideM = config.sideMarginCm;
  const topM = config.topBottomMarginCm;
  const printableW = config.rollWidthCm - 2 * sideM;
  if (printableW <= 1) return result;

  const gridW = Math.max(1, Math.ceil(printableW * CELLS_PER_CM));
  const maxYCm = Math.max(
    result.totalLengthCm + 8,
    ...result.placedItems.map((p) => p.yCm + p.hCm + 4),
  );
  const gridH = Math.max(1, Math.ceil(maxYCm * CELLS_PER_CM));
  const grid = new Uint16Array(gridW * gridH); // 0 = empty, >0 = occupancy count
  const wordsPerRow = ((gridW + 31) >>> 5) + 1; // +1 zero-padded guard word
  const gridBits = new Uint32Array(gridH * wordsPerRow);
  const rowOccupied = new Int32Array(gridH);

  // Map half-item ID -> FoldPair agar potongan lipatan tepi bisa ikut menguji flip 0° <-> 180°
  const halfIdToPair = new Map<string, FoldPair>();
  if (foldPairs) {
    for (const pair of foldPairs.values()) {
      halfIdToPair.set(pair.leftHalf.id, pair);
      halfIdToPair.set(pair.rightHalf.id, pair);
    }
  }

  const rasterCache = new Map<string, RasterizedPiece>();
  const getRaster = (item: DesignItem, rotDeg: number): RasterizedPiece => {
    const normRot = Math.abs((((rotDeg % 360) + 360) % 360) - 180) < 1 ? 180 : 0;
    const key = `${item.id}|${normRot}`;
    const hit = rasterCache.get(key);
    if (hit) return hit;
    const r = buildRasterizedPiece(item, normRot, config.gapCm);
    rasterCache.set(key, r);
    return r;
  };

  const stamp = (
    r: RasterizedPiece,
    gx: number,
    gy: number,
    delta: 1 | -1,
  ): void => {
    const rows = r.nonEmptyRows;
    for (let i = 0; i < rows.length; i++) {
      const cy = rows[i];
      const ty = gy + cy;
      if (ty < 0 || ty >= gridH) continue;
      const rowGrid = ty * gridW;
      const rowBitBase = ty * wordsPerRow;
      const rowPiece = cy * r.wCells;
      for (let cx = 0; cx < r.wCells; cx++) {
        if (r.cells[rowPiece + cx] !== 1) continue;
        const tx = gx + cx;
        if (tx < 0 || tx >= gridW) continue;
        const prev = grid[rowGrid + tx];
        const next = prev + delta;
        if (next <= 0) {
          grid[rowGrid + tx] = 0;
          if (prev > 0) {
            gridBits[rowBitBase + (tx >>> 5)] &= ~(1 << (tx & 31));
            rowOccupied[ty]--;
          }
        } else {
          grid[rowGrid + tx] = next;
          if (prev === 0) {
            gridBits[rowBitBase + (tx >>> 5)] |= 1 << (tx & 31);
            rowOccupied[ty]++;
          }
        }
      }
    }
  };

  const fitsAt = (r: RasterizedPiece, gx: number, gy: number): boolean => {
    if (gx < 0 || gy < 0 || gx + r.wCells > gridW || gy + r.hCells > gridH) {
      return false;
    }
    const wordOff = gx >>> 5;
    const bitShift = gx & 31;
    const invShift = 32 - bitShift;
    const pWords = r.pWords;
    const pBits = r.rowBits;
    const rows = r.nonEmptyRows;

    if (bitShift === 0) {
      for (let i = 0; i < rows.length; i++) {
        const cy = rows[i];
        const ty = gy + cy;
        if (rowOccupied[ty] === 0) continue;
        const gRow = ty * wordsPerRow + wordOff;
        const pRow = cy * pWords;
        for (let w = 0; w < pWords; w++) {
          if ((gridBits[gRow + w] & pBits[pRow + w]) !== 0) return false;
        }
      }
    } else {
      for (let i = 0; i < rows.length; i++) {
        const cy = rows[i];
        const ty = gy + cy;
        if (rowOccupied[ty] === 0) continue;
        const gRow = ty * wordsPerRow + wordOff;
        const pRow = cy * pWords;
        for (let w = 0; w < pWords; w++) {
          const pw = pBits[pRow + w];
          if (pw === 0) continue;
          if ((gridBits[gRow + w] & (pw << bitShift)) !== 0) return false;
          const hi = pw >>> invShift;
          if (hi !== 0 && (gridBits[gRow + w + 1] & hi) !== 0) return false;
        }
      }
    }
    return true;
  };

  interface WorkingPiece {
    placed: PlacedItem;
    item: DesignItem;
    foldEdge: "left" | "right" | null;
    foldPair: FoldPair | null;
    rot: 0 | 180;
    raster: RasterizedPiece;
    gx: number;
    gy: number;
  }

  const working: WorkingPiece[] = [];
  for (const p of result.placedItems) {
    const item = itemsById.get(p.itemId);
    if (!item) continue;
    const rot: 0 | 180 =
      Math.abs(((((p.rotationDeg || 0) % 360) + 360) % 360) - 180) < 1
        ? 180
        : 0;
    const raster = getRaster(item, rot);
    const foldEdge = getFoldEdge(p);
    const foldPair = foldEdge ? (halfIdToPair.get(item.id) ?? null) : null;
    const gx = Math.min(
      Math.max(0, gridW - raster.wCells),
      Math.max(0, Math.round((p.xCm - sideM) * CELLS_PER_CM)),
    );
    const gy = Math.min(
      Math.max(0, gridH - raster.hCells),
      Math.max(0, Math.round((p.yCm - topM) * CELLS_PER_CM)),
    );
    working.push({
      placed: { ...p },
      item,
      foldEdge,
      foldPair,
      rot,
      raster,
      gx,
      gy,
    });
  }

  for (const w of working) {
    stamp(w.raster, w.gx, w.gy, 1);
  }

  // Helper: cari posisi Y terkecil dari y = 0 ke bawah (pocket jump global!) untuk potongan bebas
  const findGlobalBestXY = (
    r: RasterizedPiece,
    origGx: number,
    maxAllowedY: number,
  ): { gx: number; gy: number } | null => {
    const maxGx = Math.max(0, gridW - r.wCells);
    const minFreeNeeded = r.minRowPop;
    const yLimit = Math.min(maxAllowedY, gridH - r.hCells);
    if (yLimit < 0) return null;

    // Cek 1 baris Y: coba origGx dulu (rapi), lalu sapu ke kiri/kanan bertahap langkah 2 sel (0.5 cm)
    // dan jika tidak ketemu, langkah 1 sel (0.25 cm) di dekat origGx
    const findXAtY = (yCand: number): number | null => {
      // Quick reject: cek baris tengah & atas-bawah piece apakah punya cukup sel kosong
      if (minFreeNeeded > 0) {
        const midCy = r.nonEmptyRows[r.nonEmptyRows.length >> 1];
        if (gridW - rowOccupied[yCand + midCy] < minFreeNeeded) return null;
      }
      if (fitsAt(r, origGx, yCand)) return origGx;

      // Sapu dari origGx melebar (langkah 1 sel dekat, langkah 2 sel jauh agar sangat cepat)
      const maxDelta = Math.max(origGx, maxGx - origGx);
      for (let d = 1; d <= maxDelta; d += d < 12 ? 1 : 2) {
        const lx = origGx - d;
        if (lx >= 0 && fitsAt(r, lx, yCand)) return lx;
        const rx = origGx + d;
        if (rx <= maxGx && fitsAt(r, rx, yCand)) return rx;
      }
      return null;
    };

    // Scan kasar langkah 4 sel (1 cm) dari y = 0 ke bawah sampai yLimit
    for (let y = 0; y <= yLimit; y += 4) {
      const fx = findXAtY(y);
      if (fx !== null) {
        // Haluskan mundur 1-3 sel ke atas agar persis mepet 0.25 cm
        let bestY = y;
        let bestX = fx;
        while (bestY > 0) {
          const prevX = findXAtY(bestY - 1);
          if (prevX !== null) {
            bestY--;
            bestX = prevX;
          } else {
            break;
          }
        }
        return { gx: bestX, gy: bestY };
      }
    }

    // Jika tidak ada kantong di atas, cek sisa 1-3 sel tepat di atas yLimit
    for (let y = Math.max(0, yLimit - 3); y <= yLimit; y++) {
      const fx = findXAtY(y);
      if (fx !== null) {
        let bestY = y;
        let bestX = fx;
        while (bestY > 0) {
          const prevX = findXAtY(bestY - 1);
          if (prevX !== null) {
            bestY--;
            bestX = prevX;
          } else {
            break;
          }
        }
        return { gx: bestX, gy: bestY };
      }
    }

    return null;
  };

  const tStart = performance.now();
  const TIME_BUDGET_MS = 220;

  // 3 pass:
  // Pass 0 & 1: Atas ke bawah (merapatkan badan/lengan dari atas ke bawah)
  // Pass 2: Bawah ke atas (menarik ekor paling bawah agar lompat masuk ke kantong kosong di atas!)
  for (let pass = 0; pass < 3; pass++) {
    if (pass > 0 && performance.now() - tStart > TIME_BUDGET_MS) break;

    const order =
      pass === 2
        ? [...working].sort(
            (a, b) =>
              b.gy + b.raster.hCells - (a.gy + a.raster.hCells) || a.gx - b.gx,
          )
        : [...working].sort((a, b) => a.gy - b.gy || a.gx - b.gx);

    for (const w of order) {
      if (performance.now() - tStart > TIME_BUDGET_MS) break;

      stamp(w.raster, w.gx, w.gy, -1);

      let bestX = w.gx;
      let bestY = w.gy;
      let bestRot = w.rot;
      let bestItem = w.item;
      let bestRaster = w.raster;

      if (w.foldEdge) {
        // Potongan lipatan tepi: X WAJIB tetap menempel tepi kiri/kanan.
        // Uji slide ke atas pada rotasi sekarang, serta uji flip 0° <-> 180° dengan tukar leftHalf <-> rightHalf!
        const slideUpAtX = (r: RasterizedPiece, fixedX: number, startY: number) => {
          let y = startY;
          while (y >= 4 && fitsAt(r, fixedX, y - 4)) y -= 4;
          while (y > 0 && fitsAt(r, fixedX, y - 1)) y -= 1;
          return y;
        };

        bestY = slideUpAtX(w.raster, w.gx, w.gy);

        // Uji juga lompat ke kantong kosong di tepi yang sama dari y = 0 (khususnya untuk separuh lengan di tepi)
        if (bestY > 4) {
          for (let y = 0; y < bestY; y += 4) {
            if (fitsAt(w.raster, w.gx, y)) {
              bestY = slideUpAtX(w.raster, w.gx, y);
              break;
            }
          }
        }

        if (w.foldPair) {
          const altRot: 0 | 180 = w.rot === 0 ? 180 : 0;
          const altItem = pickFoldHalfForEdge(w.foldPair, w.foldEdge, altRot);
          const altRaster = getRaster(altItem, altRot);
          const altX =
            w.foldEdge === "left" ? 0 : Math.max(0, gridW - altRaster.wCells);
          let altBestY = bestY;

          // Cek mulai dari y = 0 di tepi yang sama, atau slide dari w.gy
          let foundAlt = false;
          for (let y = 0; y < bestY; y += 4) {
            if (fitsAt(altRaster, altX, y)) {
              altBestY = slideUpAtX(altRaster, altX, y);
              foundAlt = true;
              break;
            }
          }
          if (!foundAlt && fitsAt(altRaster, altX, w.gy)) {
            altBestY = slideUpAtX(altRaster, altX, w.gy);
            foundAlt = true;
          }

          if (foundAlt && altBestY < bestY) {
            bestX = altX;
            bestY = altBestY;
            bestRot = altRot;
            bestItem = altItem;
            bestRaster = altRaster;
          }
        }
      } else {
        // Potongan tengah / bebas: cari kantong Y terkecil global di seluruh lebar kain, uji 0° & 180°!
        const cand0 = findGlobalBestXY(w.raster, w.gx, w.gy);
        if (cand0 && cand0.gy < bestY) {
          bestX = cand0.gx;
          bestY = cand0.gy;
        }

        const altRot: 0 | 180 = w.rot === 0 ? 180 : 0;
        const altRaster = getRaster(w.item, altRot);
        // Hanya perlu mencari lebih tinggi dari bestY (atau sama dengan bestY tapi lebih dekat ke origGx)
        const candAlt = findGlobalBestXY(altRaster, w.gx, bestY);
        if (
          candAlt &&
          (candAlt.gy < bestY ||
            (candAlt.gy === bestY &&
              Math.abs(candAlt.gx - w.gx) < Math.abs(bestX - w.gx)))
        ) {
          bestX = candAlt.gx;
          bestY = candAlt.gy;
          bestRot = altRot;
          bestRaster = altRaster;
        }
      }

      w.gx = bestX;
      w.gy = bestY;
      w.rot = bestRot;
      w.item = bestItem;
      w.raster = bestRaster;

      w.placed.itemId = bestItem.id;
      w.placed.fileName = bestItem.fileName;
      w.placed.wCm = bestItem.targetCm.w;
      w.placed.hCm = bestItem.targetCm.h;
      w.placed.rotationDeg = bestRot;
      if (!w.foldEdge) {
        w.placed.xCm = Number((sideM + bestX / CELLS_PER_CM).toFixed(3));
      } else {
        w.placed.xCm =
          w.foldEdge === "left"
            ? Number(sideM.toFixed(3))
            : Number((sideM + printableW - bestItem.targetCm.w).toFixed(3));
      }
      w.placed.yCm = Number((topM + bestY / CELLS_PER_CM).toFixed(3));

      stamp(w.raster, w.gx, w.gy, 1);
    }
  }

  const newPlaced = working.map((w) => w.placed);
  let maxBottom = 0;
  let totalArtworkArea = 0;
  for (const p of newPlaced) {
    const b = p.yCm - topM + p.hCm;
    if (b > maxBottom) maxBottom = b;
    totalArtworkArea += p.wCm * p.hCm;
  }

  const newLengthCm =
    newPlaced.length > 0 ? Number((topM * 2 + maxBottom).toFixed(2)) : 0;

  // Hanya pakai hasil compaction jika benar-benar memperpendek (atau sama dengan layout lebih rapi)
  if (newLengthCm <= 0 || newLengthCm > result.totalLengthCm + 0.05) {
    return result;
  }

  const totalFilmArea = config.rollWidthCm * newLengthCm;
  const efficiencyPercent =
    totalFilmArea > 0
      ? Number(
          Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1),
        )
      : 0;

  return {
    ...result,
    placedItems: newPlaced,
    sheets:
      newLengthCm > 0
        ? [{ sheetIndex: 0, lengthCm: newLengthCm, itemsCount: newPlaced.length }]
        : [],
    totalLengthCm: newLengthCm,
    totalLengthMeter: Number((newLengthCm / 100).toFixed(2)),
    efficiencyPercent,
  };
}
