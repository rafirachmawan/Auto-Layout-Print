import { AlphaMask, PixelSize } from '@/types/gangsheet';

export interface StraightenResult {
  /** Optimal clockwise rotation angle in degrees (1..359), or 0 if no straightening needed */
  angleDeg: number;
  /** Fraction of bounding-box area saved (0..1) */
  areaSavings: number;
}

/**
 * Finds the clockwise rotation angle (in [-44..44] degrees, normalized to 0..359)
 * that minimizes the axis-aligned bounding box area of the opaque pixels.
 * Only returns a non-zero angle if it reduces bounding-box area by >= minSavings (default 15%).
 */
export function findOptimalStraightenAngle(
  mask: AlphaMask,
  trimmedPx: PixelSize,
  minSavings = 0.15
): StraightenResult {
  const mw = mask.width;
  const mh = mask.height;
  if (mw < 4 || mh < 4 || trimmedPx.w < 4 || trimmedPx.h < 4) {
    return { angleDeg: 0, areaSavings: 0 };
  }

  // Extract boundary points (minX/maxX per row) in true physical aspect ratio
  const scaleX = trimmedPx.w / mw;
  const scaleY = trimmedPx.h / mh;
  const cx = trimmedPx.w / 2;
  const cy = trimmedPx.h / 2;

  const ptsX: number[] = [];
  const ptsY: number[] = [];

  for (let y = 0; y < mh; y++) {
    let minX = -1;
    let maxX = -1;
    const rowOff = y * mw;
    for (let x = 0; x < mw; x++) {
      if (mask.data[rowOff + x] > 0) {
        if (minX === -1) minX = x;
        maxX = x;
      }
    }
    if (minX !== -1) {
      const py = (y + 0.5) * scaleY - cy;
      ptsX.push((minX + 0.5) * scaleX - cx);
      ptsY.push(py);
      if (maxX !== minX) {
        ptsX.push((maxX + 0.5) * scaleX - cx);
        ptsY.push(py);
      }
    }
  }

  if (ptsX.length < 4) {
    return { angleDeg: 0, areaSavings: 0 };
  }

  const measureArea = (deg: number): number => {
    const rad = (deg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < ptsX.length; i++) {
      const x = ptsX[i];
      const y = ptsY[i];
      const rx = x * cos - y * sin;
      const ry = x * sin + y * cos;
      if (rx < minX) minX = rx;
      if (rx > maxX) maxX = rx;
      if (ry < minY) minY = ry;
      if (ry > maxY) maxY = ry;
    }
    return Math.max(1, (maxX - minX) * (maxY - minY));
  };

  const baseArea = measureArea(0);
  let bestDeg = 0;
  let bestArea = baseArea;

  // Coarse search in [-44, 44] degrees (step 2°) to keep upright orientation
  for (let deg = -44; deg <= 44; deg += 2) {
    if (deg === 0) continue;
    const area = measureArea(deg);
    if (area < bestArea) {
      bestArea = area;
      bestDeg = deg;
    }
  }

  // Fine search around bestDeg (step 1°)
  const startFine = Math.max(-44, bestDeg - 2);
  const endFine = Math.min(44, bestDeg + 2);
  for (let deg = startFine; deg <= endFine; deg += 1) {
    if (deg === 0) continue;
    const area = measureArea(deg);
    if (area < bestArea) {
      bestArea = area;
      bestDeg = deg;
    }
  }

  const savings = 1 - bestArea / baseArea;
  if (Math.abs(bestDeg) < 3 || savings < minSavings) {
    return { angleDeg: 0, areaSavings: 0 };
  }

  const normalized = ((Math.round(bestDeg) % 360) + 360) % 360;
  return { angleDeg: normalized, areaSavings: savings };
}
