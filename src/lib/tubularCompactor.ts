import type {
  AlphaMask,
  DesignItem,
  GangSheetConfig,
  PackingResult,
  PlacedItem,
} from "@/types/gangsheet";

const CELLS_PER_CM = 2; // 0.5 cm per cell -> fast (<40ms) & crisp true-shape interlock

interface RasterizedPiece {
  wCells: number;
  hCells: number;
  /** Dilated solid cells (1 = occupied including gap/2 safety) */
  cells: Uint8Array;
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

  // Dilate slightly for gap safety (half-gap per side, minimum 0 cells if gap === 0)
  const padCells = gapCm > 0.01 ? Math.max(1, Math.ceil((gapCm * 0.5) * CELLS_PER_CM)) : 0;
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

function isFoldLockedPlacement(p: PlacedItem): boolean {
  return (
    p.instanceId.includes("_foldL_") ||
    p.instanceId.includes("_foldR_") ||
    p.instanceId.includes("_b1L_") ||
    p.instanceId.includes("_b1R_") ||
    p.instanceId.includes("_b2L_") ||
    p.instanceId.includes("_b2R_")
  );
}

/**
 * Tahap 2 True-Shape Compactor (bebas dinding koridor lurus):
 * Merapatkan seluruh potongan (lipatan tepi + tengah + zona bawah) dalam 1 grid true-shape
 * berbasis `alphaMask`:
 * - Potongan lipatan tepi tetap terkunci di X tepi kiri / tepi kanan (hanya digeser ke atas).
 * - Potongan tengah & bawah bebas menyelip masuk ke lekukan ketiak/bahu potongan tepi dan celah zona!
 */
export function compactTubularTrueShape(
  result: PackingResult,
  itemsById: Map<string, DesignItem>,
  config: GangSheetConfig,
): PackingResult {
  if (result.placedItems.length <= 1) return result;

  const sideM = config.sideMarginCm;
  const topM = config.topBottomMarginCm;
  const printableW = config.rollWidthCm - 2 * sideM;
  if (printableW <= 1) return result;

  const gridW = Math.max(1, Math.ceil(printableW * CELLS_PER_CM));
  const maxYCm = Math.max(
    result.totalLengthCm + 10,
    ...result.placedItems.map((p) => p.yCm + p.hCm + 5),
  );
  const gridH = Math.max(1, Math.ceil(maxYCm * CELLS_PER_CM));
  const grid = new Uint16Array(gridW * gridH); // 0 = empty, >0 = occupancy count

  const rasterCache = new Map<string, RasterizedPiece>();
  const getRaster = (p: PlacedItem): RasterizedPiece | null => {
    const item = itemsById.get(p.itemId);
    if (!item) return null;
    const rot = Math.round(p.rotationDeg || 0);
    const key = `${item.id}|${rot}`;
    const hit = rasterCache.get(key);
    if (hit) return hit;
    const r = buildRasterizedPiece(item, rot, config.gapCm);
    rasterCache.set(key, r);
    return r;
  };

  const stamp = (
    r: RasterizedPiece,
    gx: number,
    gy: number,
    delta: 1 | -1,
  ): void => {
    for (let cy = 0; cy < r.hCells; cy++) {
      const ty = gy + cy;
      if (ty < 0 || ty >= gridH) continue;
      const rowGrid = ty * gridW;
      const rowPiece = cy * r.wCells;
      for (let cx = 0; cx < r.wCells; cx++) {
        if (r.cells[rowPiece + cx] !== 1) continue;
        const tx = gx + cx;
        if (tx < 0 || tx >= gridW) continue;
        grid[rowGrid + tx] = Math.max(0, grid[rowGrid + tx] + delta);
      }
    }
  };

  const fitsAt = (r: RasterizedPiece, gx: number, gy: number): boolean => {
    if (gx < 0 || gy < 0 || gx + r.wCells > gridW || gy + r.hCells > gridH) {
      return false;
    }
    for (let cy = 0; cy < r.hCells; cy++) {
      const rowGrid = (gy + cy) * gridW;
      const rowPiece = cy * r.wCells;
      for (let cx = 0; cx < r.wCells; cx++) {
        if (r.cells[rowPiece + cx] === 1 && grid[rowGrid + gx + cx] > 0) {
          return false;
        }
      }
    }
    return true;
  };

  // Clone placements and stamp initial occupancy
  const working = result.placedItems.map((p) => ({
    placed: { ...p },
    foldLocked: isFoldLockedPlacement(p),
    raster: getRaster(p),
    gx: Math.max(0, Math.round((p.xCm - sideM) * CELLS_PER_CM)),
    gy: Math.max(0, Math.round((p.yCm - topM) * CELLS_PER_CM)),
  }));

  for (const w of working) {
    if (!w.raster) continue;
    w.gx = Math.min(Math.max(0, gridW - w.raster.wCells), w.gx);
    w.gy = Math.min(Math.max(0, gridH - w.raster.hCells), w.gy);
    stamp(w.raster, w.gx, w.gy, 1);
  }

  // 2 passes of true-shape upward & lateral interlock compaction
  for (let pass = 0; pass < 2; pass++) {
    // Urutkan dari atas ke bawah agar potongan atas merapat dulu
    const order = [...working].sort((a, b) => a.gy - b.gy || a.gx - b.gx);

    for (const w of order) {
      if (!w.raster) continue;
      const r = w.raster;
      stamp(r, w.gx, w.gy, -1);

      let bestX = w.gx;
      let bestY = w.gy;

      if (w.foldLocked) {
        // Potongan lipatan tepi: X WAJIB tetap menempel tepi, hanya boleh geser ke atas (Y turun)
        while (bestY > 0 && fitsAt(r, bestX, bestY - 1)) {
          bestY--;
        }
      } else {
        // Potongan tengah/bawah: cari posisi Y terkecil yang bebas tabrakan true-shape di seluruh lebar kain!
        // Coba geser lurus ke atas dulu, lalu sapu posisi X di sekitar posisi sekarang & seluruh lebar
        const maxGx = Math.max(0, gridW - r.wCells);
        const tryY = (yCand: number): number | null => {
          if (fitsAt(r, bestX, yCand)) return bestX;
          // Cek geser kiri/kanan bertahap dari bestX agar tampilan tetap rapi & dekat posisi asal
          const maxDelta = Math.max(bestX, maxGx - bestX);
          for (let d = 1; d <= maxDelta; d++) {
            if (bestX - d >= 0 && fitsAt(r, bestX - d, yCand)) return bestX - d;
            if (bestX + d <= maxGx && fitsAt(r, bestX + d, yCand)) return bestX + d;
          }
          return null;
        };

        // Langkah cepat turun Y (langkah 4 sel = 2 cm, lalu halus 1 sel = 0.5 cm)
        let probeY = bestY;
        while (probeY >= 4) {
          const nx = tryY(probeY - 4);
          if (nx !== null) {
            bestX = nx;
            bestY = probeY - 4;
            probeY -= 4;
          } else {
            break;
          }
        }
        while (bestY > 0) {
          const nx = tryY(bestY - 1);
          if (nx !== null) {
            bestX = nx;
            bestY -= 1;
          } else {
            break;
          }
        }
      }

      w.gx = bestX;
      w.gy = bestY;
      if (!w.foldLocked) {
        w.placed.xCm = Number((sideM + bestX / CELLS_PER_CM).toFixed(3));
      }
      w.placed.yCm = Number((topM + bestY / CELLS_PER_CM).toFixed(3));
      stamp(r, w.gx, w.gy, 1);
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
      ? Number(Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1))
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
