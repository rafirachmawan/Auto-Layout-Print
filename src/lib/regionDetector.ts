import { SvgViewBox } from '@/types/gangsheet';

export interface ImageRegion {
  id: string;
  label: string;
  /** Coordinates in source image pixels (0..imgW, 0..imgH) */
  x: number;
  y: number;
  w: number;
  h: number;
  selected: boolean;
}

/**
 * Automatically detects separated visual islands/patterns in an image using
 * downsampled connected-component labeling (BFS).
 * Supports both transparent PNGs and white-background sublimation sheets.
 */
export async function detectImageRegions(
  sourceBlob: Blob,
  options?: { ignoreWhiteBg?: boolean; minAreaRatio?: number }
): Promise<{ imgW: number; imgH: number; regions: ImageRegion[] }> {
  const ignoreWhiteBg = options?.ignoreWhiteBg ?? false;
  const minAreaRatio = options?.minAreaRatio ?? 0.0012;

  const bmp = await createImageBitmap(sourceBlob);
  const imgW = bmp.width;
  const imgH = bmp.height;

  const maxGrid = 420;
  const scale = Math.min(1, maxGrid / Math.max(imgW, imgH, 1));
  const gw = Math.max(1, Math.round(imgW * scale));
  const gh = Math.max(1, Math.round(imgH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = gw;
  canvas.height = gh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bmp.close();
    throw new Error('Gagal membuat canvas untuk deteksi bagian.');
  }

  ctx.drawImage(bmp, 0, 0, gw, gh);
  bmp.close();

  const imgData = ctx.getImageData(0, 0, gw, gh).data;
  const mask = new Uint8Array(gw * gh);

  for (let i = 0; i < gw * gh; i++) {
    const off = i * 4;
    const r = imgData[off];
    const g = imgData[off + 1];
    const b = imgData[off + 2];
    const a = imgData[off + 3];

    if (a <= 20) continue;
    if (ignoreWhiteBg && r >= 240 && g >= 240 && b >= 240) continue;
    mask[i] = 1;
  }

  // Dilate by 2 grid cells so thin nearby strokes of a single pattern stay grouped together
  const dilated = new Uint8Array(gw * gh);
  const pad = 2;
  for (let y = 0; y < gh; y++) {
    const row = y * gw;
    for (let x = 0; x < gw; x++) {
      if (!mask[row + x]) continue;
      const y0 = Math.max(0, y - pad);
      const y1 = Math.min(gh - 1, y + pad);
      const x0 = Math.max(0, x - pad);
      const x1 = Math.min(gw - 1, x + pad);
      for (let ny = y0; ny <= y1; ny++) {
        const nrow = ny * gw;
        for (let nx = x0; nx <= x1; nx++) {
          dilated[nrow + nx] = 1;
        }
      }
    }
  }

  // BFS connected components
  const visited = new Uint8Array(gw * gh);
  const queue = new Int32Array(gw * gh);
  const rawBoxes: Array<{
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    pixels: number;
  }> = [];

  const minPixels = Math.max(12, Math.round(gw * gh * minAreaRatio));

  for (let start = 0; start < gw * gh; start++) {
    if (!dilated[start] || visited[start]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    let minX = gw;
    let minY = gh;
    let maxX = 0;
    let maxY = 0;
    let pixels = 0;

    while (head < tail) {
      const idx = queue[head++];
      const cx = idx % gw;
      const cy = (idx - cx) / gw;
      if (mask[idx]) {
        pixels++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
      }

      // 4-neighbors on dilated mask
      if (cx > 0) {
        const n = idx - 1;
        if (dilated[n] && !visited[n]) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
      if (cx + 1 < gw) {
        const n = idx + 1;
        if (dilated[n] && !visited[n]) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
      if (cy > 0) {
        const n = idx - gw;
        if (dilated[n] && !visited[n]) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
      if (cy + 1 < gh) {
        const n = idx + gw;
        if (dilated[n] && !visited[n]) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
    }

    if (pixels >= minPixels && maxX >= minX && maxY >= minY) {
      rawBoxes.push({ minX, minY, maxX, maxY, pixels });
    }
  }

  // Sort top-to-bottom, left-to-right for natural reading order
  rawBoxes.sort((a, b) => {
    const rowDiff = Math.floor(a.minY / 20) - Math.floor(b.minY / 20);
    if (rowDiff !== 0) return rowDiff;
    return a.minX - b.minX;
  });

  // Convert back to source image pixel coordinates with slight 2px safety margin
  const invScale = 1 / scale;
  const regions: ImageRegion[] = rawBoxes.slice(0, 60).map((b, i) => {
    const x = Math.max(0, Math.floor(b.minX * invScale) - 2);
    const y = Math.max(0, Math.floor(b.minY * invScale) - 2);
    const x2 = Math.min(imgW, Math.ceil((b.maxX + 1) * invScale) + 2);
    const y2 = Math.min(imgH, Math.ceil((b.maxY + 1) * invScale) + 2);
    return {
      id: `reg_${Date.now()}_${i}`,
      label: `Bagian ${i + 1}`,
      x,
      y,
      w: Math.max(1, x2 - x),
      h: Math.max(1, y2 - y),
      selected: true,
    };
  });

  return { imgW, imgH, regions };
}

/**
 * Crops a rectangular pixel region from a source image Blob into a new PNG File.
 */
export async function cropRegionToPngFile(
  sourceBlob: Blob,
  region: { x: number; y: number; w: number; h: number },
  fileName: string
): Promise<File> {
  const bmp = await createImageBitmap(sourceBlob);
  try {
    const sx = Math.max(0, Math.min(bmp.width - 1, Math.round(region.x)));
    const sy = Math.max(0, Math.min(bmp.height - 1, Math.round(region.y)));
    const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(region.w)));
    const sh = Math.max(1, Math.min(bmp.height - sy, Math.round(region.h)));

    const canvas = document.createElement('canvas');
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Gagal membuat canvas 2D untuk memotong bagian.');
    }

    ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => {
        if (b) resolve(b);
        else reject(new Error('Gagal menyimpan potongan gambar ke PNG.'));
      }, 'image/png');
    });

    return new File([blob], fileName, { type: 'image/png' });
  } finally {
    bmp.close();
  }
}

/**
 * Computes the sub-viewBox in SVG coordinates corresponding to a pixel crop region.
 */
export function computeCroppedViewBox(
  parentViewBox: SvgViewBox,
  parentW: number,
  parentH: number,
  region: { x: number; y: number; w: number; h: number }
): SvgViewBox {
  if (parentW <= 0 || parentH <= 0) return parentViewBox;
  return {
    x: parentViewBox.x + (region.x / parentW) * parentViewBox.w,
    y: parentViewBox.y + (region.y / parentH) * parentViewBox.h,
    w: (region.w / parentW) * parentViewBox.w,
    h: (region.h / parentH) * parentViewBox.h,
  };
}
