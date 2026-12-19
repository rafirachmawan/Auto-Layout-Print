import jsQR from 'jsqr';

export interface Pt2D {
  x: number;
  y: number;
}

export interface DetectedHoleCm {
  id: string;
  label: string;
  xCm: number;
  yCm: number;
  wCm: number;
  hCm: number;
}

export interface QrCornerScanResult {
  foundCount: number;
  complete: boolean;
  /** [TL, TR, BR, BL] in natural image coordinates (null if not found) */
  corners: [Pt2D | null, Pt2D | null, Pt2D | null, Pt2D | null];
}

const QR_CODE_TO_INDEX: Record<string, 0 | 1 | 2 | 3> = {
  MEJA_TL: 0,
  MEJA_TR: 1,
  MEJA_BR: 2,
  MEJA_BL: 3,
};

/**
 * Automatically detects the 4 printed corner QR markers (`MEJA_TL`, `MEJA_TR`, `MEJA_BR`, `MEJA_BL`)
 * in a table photo by scanning overlapping high-res tiles with `jsqr`.
 */
export function detectTableQrCorners(img: HTMLImageElement): QrCornerScanResult {
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  const found: [Pt2D | null, Pt2D | null, Pt2D | null, Pt2D | null] = [
    null,
    null,
    null,
    null,
  ];
  let foundCount = 0;

  if (natW <= 0 || natH <= 0) {
    return { foundCount: 0, complete: false, corners: found };
  }

  const tileCanvas = document.createElement('canvas');
  const tileCtx = tileCanvas.getContext('2d', { willReadFrequently: true });
  if (!tileCtx) {
    return { foundCount: 0, complete: false, corners: found };
  }

  // Normalized [rx, ry, rw, rh] tiles: 4 overlapping quadrants first, then 3x3 fine grid if needed
  const tiles: Array<[number, number, number, number]> = [
    // 4 quadrants (58% x 58%)
    [0, 0, 0.58, 0.58],
    [0.42, 0, 0.58, 0.58],
    [0.42, 0.42, 0.58, 0.58],
    [0, 0.42, 0.58, 0.58],
    // 3x3 overlapping finer tiles (42% x 42%) for smaller QRs in wide photos
    [0, 0, 0.42, 0.42],
    [0.29, 0, 0.42, 0.42],
    [0.58, 0, 0.42, 0.42],
    [0, 0.29, 0.42, 0.42],
    [0.58, 0.29, 0.42, 0.42],
    [0, 0.58, 0.42, 0.42],
    [0.29, 0.58, 0.42, 0.42],
    [0.58, 0.58, 0.42, 0.42],
  ];

  const maxTileDim = 820;

  for (const [rx, ry, rw, rh] of tiles) {
    if (foundCount === 4) break;

    const sx = Math.floor(rx * natW);
    const sy = Math.floor(ry * natH);
    const sw = Math.max(16, Math.floor(rw * natW));
    const sh = Math.max(16, Math.floor(rh * natH));
    const scale = Math.min(1, maxTileDim / Math.max(sw, sh));
    const dw = Math.max(16, Math.round(sw * scale));
    const dh = Math.max(16, Math.round(sh * scale));

    tileCanvas.width = dw;
    tileCanvas.height = dh;
    tileCtx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
    const imgData = tileCtx.getImageData(0, 0, dw, dh);

    const decoded = jsQR(imgData.data, dw, dh, {
      inversionAttempts: 'dontInvert',
    });
    if (!decoded || !decoded.data) continue;

    const code = decoded.data.trim().toUpperCase();
    const cornerIdx = QR_CODE_TO_INDEX[code];
    if (cornerIdx === undefined || found[cornerIdx] !== null) continue;

    const loc = decoded.location;
    const cxTile =
      (loc.topLeftCorner.x +
        loc.topRightCorner.x +
        loc.bottomRightCorner.x +
        loc.bottomLeftCorner.x) *
      0.25;
    const cyTile =
      (loc.topLeftCorner.y +
        loc.topRightCorner.y +
        loc.bottomRightCorner.y +
        loc.bottomLeftCorner.y) *
      0.25;

    found[cornerIdx] = {
      x: sx + cxTile / scale,
      y: sy + cyTile / scale,
    };
    foundCount++;
  }

  return {
    foundCount,
    complete: foundCount === 4,
    corners: found,
  };
}

/**
 * Solves an 8x8 linear system A * x = b via Gaussian elimination with partial pivoting.
 */
function solve8x8(A: number[][], b: number[]): number[] | null {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) {
      M[col][j] /= pivot;
    }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-12) continue;
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }

  return M.map((row) => row[n]);
}

/**
 * Computes the 3x3 inverse homography matrix mapping rectified rectangle
 * [0..dstW] x [0..dstH] -> source quad [TL, TR, BR, BL].
 */
export function computeRectToQuadHomography(
  quad: [Pt2D, Pt2D, Pt2D, Pt2D],
  dstW: number,
  dstH: number,
): number[] | null {
  const dst: [Pt2D, Pt2D, Pt2D, Pt2D] = [
    { x: 0, y: 0 },
    { x: dstW, y: 0 },
    { x: dstW, y: dstH },
    { x: 0, y: dstH },
  ];

  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const u = dst[i].x;
    const v = dst[i].y;
    const x = quad[i].x;
    const y = quad[i].y;
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
    b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
    b.push(y);
  }

  const h = solve8x8(A, b);
  if (!h) return null;
  return [...h, 1];
}

/**
 * Warps the 4-corner fabric region from `img` into a top-down rectangular ImageData
 * of size `outW x outH` using bilinear interpolation.
 */
export function warpTablePhoto(
  img: HTMLImageElement,
  quad: [Pt2D, Pt2D, Pt2D, Pt2D],
  outW: number,
  outH: number,
): ImageData | null {
  const H = computeRectToQuadHomography(quad, outW, outH);
  if (!H) return null;

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = img.naturalWidth;
  srcCanvas.height = img.naturalHeight;
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) return null;
  srcCtx.drawImage(img, 0, 0);
  const srcData = srcCtx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
  const sBuf = srcData.data;
  const sW = srcData.width;
  const sH = srcData.height;

  const outData = new ImageData(outW, outH);
  const dBuf = outData.data;

  const [h0, h1, h2, h3, h4, h5, h6, h7, h8] = H;

  for (let v = 0; v < outH; v++) {
    const rowOff = v * outW * 4;
    const h1v = h1 * v + h2;
    const h4v = h4 * v + h5;
    const h7v = h7 * v + h8;

    for (let u = 0; u < outW; u++) {
      const w = h6 * u + h7v;
      if (Math.abs(w) < 1e-8) continue;
      const sx = (h0 * u + h1v) / w;
      const sy = (h3 * u + h4v) / w;

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const dstIdx = rowOff + u * 4;

      if (x0 < 0 || y0 < 0 || x0 >= sW - 1 || y0 >= sH - 1) {
        const cx = Math.max(0, Math.min(sW - 1, Math.round(sx)));
        const cy = Math.max(0, Math.min(sH - 1, Math.round(sy)));
        const sIdx = (cy * sW + cx) * 4;
        dBuf[dstIdx] = sBuf[sIdx];
        dBuf[dstIdx + 1] = sBuf[sIdx + 1];
        dBuf[dstIdx + 2] = sBuf[sIdx + 2];
        dBuf[dstIdx + 3] = 255;
        continue;
      }

      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * sW + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + sW * 4;
      const i11 = i01 + 4;

      dBuf[dstIdx] = Math.round(
        sBuf[i00] * w00 + sBuf[i10] * w10 + sBuf[i01] * w01 + sBuf[i11] * w11,
      );
      dBuf[dstIdx + 1] = Math.round(
        sBuf[i00 + 1] * w00 +
          sBuf[i10 + 1] * w10 +
          sBuf[i01 + 1] * w01 +
          sBuf[i11 + 1] * w11,
      );
      dBuf[dstIdx + 2] = Math.round(
        sBuf[i00 + 2] * w00 +
          sBuf[i10 + 2] * w10 +
          sBuf[i01 + 2] * w01 +
          sBuf[i11 + 2] * w11,
      );
      dBuf[dstIdx + 3] = 255;
    }
  }

  return outData;
}

export interface AutoCropFabricResult {
  croppedData: ImageData;
  fabricWidthCm: number;
  fabricHeightCm: number;
  didAutoCrop: boolean;
  note?: string;
}

/**
 * Automatically detects the actual fabric edges inside a 4-QR rectified table image
 * (removing white table borders, tape measures, and corner QR stickers) so (0, 0)
 * aligns directly with the fabric's top-left corner.
 */
export function autoCropFabricArea(
  imgData: ImageData,
  totalWidthCm: number,
  totalHeightCm: number,
): AutoCropFabricResult {
  const { width: w, height: h, data } = imgData;

  // 1. Sample central 40% region to determine dominant fabric RGB color
  const xStart = Math.floor(w * 0.3);
  const xEnd = Math.ceil(w * 0.7);
  const yStart = Math.floor(h * 0.3);
  const yEnd = Math.ceil(h * 0.7);
  const step = Math.max(1, Math.floor(Math.min(w, h) / 70));

  const rVals: number[] = [];
  const gVals: number[] = [];
  const bVals: number[] = [];
  for (let y = yStart; y < yEnd; y += step) {
    for (let x = xStart; x < xEnd; x += step) {
      const idx = (y * w + x) * 4;
      rVals.push(data[idx]);
      gVals.push(data[idx + 1]);
      bVals.push(data[idx + 2]);
    }
  }

  if (rVals.length === 0) {
    return {
      croppedData: imgData,
      fabricWidthCm: totalWidthCm,
      fabricHeightCm: totalHeightCm,
      didAutoCrop: false,
    };
  }

  rVals.sort((a, b) => a - b);
  gVals.sort((a, b) => a - b);
  bVals.sort((a, b) => a - b);
  const mid = Math.floor(rVals.length / 2);
  const fabR = rVals[mid];
  const fabG = gVals[mid];
  const fabB = bVals[mid];

  // If fabric itself is white/very light, skip color-based border crop to avoid false trimming
  if (fabR > 205 && fabG > 205 && fabB > 205) {
    return {
      croppedData: imgData,
      fabricWidthCm: totalWidthCm,
      fabricHeightCm: totalHeightCm,
      didAutoCrop: false,
      note: 'Kain berwarna putih/terang — memakai area penuh 4 QR.',
    };
  }

  const tolSq = 62 * 62 * 3;
  const isFabricPx = (x: number, y: number): boolean => {
    const idx = (y * w + x) * 4;
    const dr = data[idx] - fabR;
    const dg = data[idx + 1] - fabG;
    const db = data[idx + 2] - fabB;
    return dr * dr + dg * dg + db * db <= tolSq;
  };

  // 2. Find left & right fabric edges (scanning middle 70% of height)
  const sy0 = Math.floor(h * 0.15);
  const sy1 = Math.ceil(h * 0.85);
  const ySamples = Math.max(1, Math.ceil((sy1 - sy0) / 2));

  let minX = 0;
  for (let x = 0; x < w; x++) {
    let hit = 0;
    for (let y = sy0; y < sy1; y += 2) {
      if (isFabricPx(x, y)) hit++;
    }
    if (hit / ySamples >= 0.52) {
      minX = x;
      break;
    }
  }

  let maxX = w - 1;
  for (let x = w - 1; x >= minX; x--) {
    let hit = 0;
    for (let y = sy0; y < sy1; y += 2) {
      if (isFabricPx(x, y)) hit++;
    }
    if (hit / ySamples >= 0.52) {
      maxX = x;
      break;
    }
  }

  // 3. Find top & bottom fabric edges (scanning inside [minX..maxX])
  const sx0 = Math.min(maxX, minX + Math.floor((maxX - minX) * 0.1));
  const sx1 = Math.max(sx0 + 1, maxX - Math.floor((maxX - minX) * 0.1));
  const xSamples = Math.max(1, Math.ceil((sx1 - sx0) / 2));

  let minY = 0;
  for (let y = 0; y < h; y++) {
    let hit = 0;
    for (let x = sx0; x < sx1; x += 2) {
      if (isFabricPx(x, y)) hit++;
    }
    if (hit / xSamples >= 0.52) {
      minY = y;
      break;
    }
  }

  let maxY = h - 1;
  for (let y = h - 1; y >= minY; y--) {
    let hit = 0;
    for (let x = sx0; x < sx1; x += 2) {
      if (isFabricPx(x, y)) hit++;
    }
    if (hit / xSamples >= 0.52) {
      maxY = y;
      break;
    }
  }

  const cropW = maxX - minX + 1;
  const cropH = maxY - minY + 1;

  // Sanity guard: only apply crop if detected fabric is a plausible rectangle (>= 55% of frame)
  if (cropW < w * 0.55 || cropH < h * 0.55) {
    return {
      croppedData: imgData,
      fabricWidthCm: totalWidthCm,
      fabricHeightCm: totalHeightCm,
      didAutoCrop: false,
    };
  }

  const trimmedMeaningfully =
    minX > w * 0.008 ||
    maxX < w * 0.992 ||
    minY > h * 0.008 ||
    maxY < h * 0.992;

  if (!trimmedMeaningfully) {
    return {
      croppedData: imgData,
      fabricWidthCm: totalWidthCm,
      fabricHeightCm: totalHeightCm,
      didAutoCrop: false,
    };
  }

  const out = new ImageData(cropW, cropH);
  const dst = out.data;
  for (let y = 0; y < cropH; y++) {
    const srcStart = ((minY + y) * w + minX) * 4;
    const srcEnd = srcStart + cropW * 4;
    dst.set(data.subarray(srcStart, srcEnd), y * cropW * 4);
  }

  const fabricWidthCm = Number(((cropW / w) * totalWidthCm).toFixed(1));
  const fabricHeightCm = Number(((cropH / h) * totalHeightCm).toFixed(1));

  return {
    croppedData: out,
    fabricWidthCm,
    fabricHeightCm,
    didAutoCrop: true,
  };
}

/**
 * Auto-detects high-contrast holes/stickers inside a rectified fabric image
 * by comparing each pixel against the fabric's median RGB color.
 */
export function autoDetectHolesByContrast(
  imgData: ImageData,
  tableWidthCm: number,
  tableHeightCm: number,
  colorThreshold = 68,
): DetectedHoleCm[] {
  const { width: w, height: h, data } = imgData;
  const pxPerCmX = w / Math.max(1, tableWidthCm);
  const pxPerCmY = h / Math.max(1, tableHeightCm);

  // Sample interior pixels (skip 3% edge border to avoid table edge strips)
  const marginX = Math.max(2, Math.floor(w * 0.03));
  const marginY = Math.max(2, Math.floor(h * 0.03));
  const rVals: number[] = [];
  const gVals: number[] = [];
  const bVals: number[] = [];

  const step = Math.max(1, Math.floor(Math.min(w, h) / 60));
  for (let y = marginY; y < h - marginY; y += step) {
    for (let x = marginX; x < w - marginX; x += step) {
      const idx = (y * w + x) * 4;
      rVals.push(data[idx]);
      gVals.push(data[idx + 1]);
      bVals.push(data[idx + 2]);
    }
  }
  if (rVals.length === 0) return [];

  rVals.sort((a, b) => a - b);
  gVals.sort((a, b) => a - b);
  bVals.sort((a, b) => a - b);
  const mid = Math.floor(rVals.length / 2);
  const bgR = rVals[mid];
  const bgG = gVals[mid];
  const bgB = bVals[mid];

  // Build binary mask of pixels far from dominant fabric color
  const mask = new Uint8Array(w * h);
  const threshSq = colorThreshold * colorThreshold * 3;
  for (let y = marginY; y < h - marginY; y++) {
    const rowOff = y * w;
    for (let x = marginX; x < w - marginX; x++) {
      const idx = (rowOff + x) * 4;
      const dr = data[idx] - bgR;
      const dg = data[idx + 1] - bgG;
      const db = data[idx + 2] - bgB;
      if (dr * dr + dg * dg + db * db > threshSq) {
        mask[rowOff + x] = 1;
      }
    }
  }

  // Connected components BFS
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  const minAreaPx = Math.max(12, Math.round(1.5 * pxPerCmX * pxPerCmY)); // ignore < 1.5 cm² noise
  const maxAreaPx = Math.round(w * h * 0.45); // ignore huge lighting glitches
  const results: DetectedHoleCm[] = [];

  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;

    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;
    let count = 0;

    while (head < tail) {
      const cur = queue[head++];
      count++;
      const cx = cur % w;
      const cy = (cur - cx) / w;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      if (cx > 0 && mask[cur - 1] && !visited[cur - 1]) {
        visited[cur - 1] = 1;
        queue[tail++] = cur - 1;
      }
      if (cx + 1 < w && mask[cur + 1] && !visited[cur + 1]) {
        visited[cur + 1] = 1;
        queue[tail++] = cur + 1;
      }
      if (cy > 0 && mask[cur - w] && !visited[cur - w]) {
        visited[cur - w] = 1;
        queue[tail++] = cur - w;
      }
      if (cy + 1 < h && mask[cur + w] && !visited[cur + w]) {
        visited[cur + w] = 1;
        queue[tail++] = cur + w;
      }
    }

    if (count >= minAreaPx && count <= maxAreaPx) {
      const xCm = Number((minX / pxPerCmX).toFixed(1));
      const yCm = Number((minY / pxPerCmY).toFixed(1));
      const wCm = Number(Math.max(0.5, (maxX - minX + 1) / pxPerCmX).toFixed(1));
      const hCm = Number(Math.max(0.5, (maxY - minY + 1) / pxPerCmY).toFixed(1));
      results.push({
        id: `scan_${Date.now()}_${results.length + 1}`,
        label: `Bolong Scan #${results.length + 1}`,
        xCm,
        yCm,
        wCm,
        hCm,
      });
    }
  }

  return results;
}

/**
 * Magic-wand flood fill at a clicked point `(clickX, clickY)` in rectified image pixels.
 * Lets the operator click directly on any hole/sticker to extract its exact cm bounding box.
 */
export function detectHoleAtClick(
  imgData: ImageData,
  clickX: number,
  clickY: number,
  tableWidthCm: number,
  tableHeightCm: number,
  tolerance = 58,
): DetectedHoleCm | null {
  const { width: w, height: h, data } = imgData;
  const sx = Math.max(0, Math.min(w - 1, Math.round(clickX)));
  const sy = Math.max(0, Math.min(h - 1, Math.round(clickY)));
  const startIdx = (sy * w + sx) * 4;
  const targetR = data[startIdx];
  const targetG = data[startIdx + 1];
  const targetB = data[startIdx + 2];

  const tolSq = tolerance * tolerance * 3;
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  const startCell = sy * w + sx;
  queue[tail++] = startCell;
  visited[startCell] = 1;

  let minX = sx;
  let maxX = sx;
  let minY = sy;
  let maxY = sy;
  let count = 0;
  const maxPixels = Math.round(w * h * 0.35);

  while (head < tail && count < maxPixels) {
    const cur = queue[head++];
    count++;
    const cx = cur % w;
    const cy = (cur - cx) / w;
    if (cx < minX) minX = cx;
    if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;

    const neighbors = [
      cx > 0 ? cur - 1 : -1,
      cx + 1 < w ? cur + 1 : -1,
      cy > 0 ? cur - w : -1,
      cy + 1 < h ? cur + w : -1,
    ];
    for (const n of neighbors) {
      if (n < 0 || visited[n]) continue;
      const p = n * 4;
      const dr = data[p] - targetR;
      const dg = data[p + 1] - targetG;
      const db = data[p + 2] - targetB;
      if (dr * dr + dg * dg + db * db <= tolSq) {
        visited[n] = 1;
        queue[tail++] = n;
      }
    }
  }

  if (count < 4 || count >= maxPixels) return null;

  const pxPerCmX = w / Math.max(1, tableWidthCm);
  const pxPerCmY = h / Math.max(1, tableHeightCm);
  return {
    id: `click_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    label: 'Bolong Klik',
    xCm: Number((minX / pxPerCmX).toFixed(1)),
    yCm: Number((minY / pxPerCmY).toFixed(1)),
    wCm: Number(Math.max(0.5, (maxX - minX + 1) / pxPerCmX).toFixed(1)),
    hCm: Number(Math.max(0.5, (maxY - minY + 1) / pxPerCmY).toFixed(1)),
  };
}
