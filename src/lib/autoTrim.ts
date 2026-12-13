import { TrimBox } from '@/types/gangsheet';

/**
 * Scans RGBA pixel buffer for pixels with alpha > alphaThreshold (default 10)
 * and returns the tightest bounding box [minX, minY, maxX, maxY] inclusive.
 * Returns null if the image is completely transparent.
 */
export function computeTrimBoundingBox(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  alphaThreshold = 10
): TrimBox | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const alpha = data[rowOffset + x * 4 + 3];
      if (alpha > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return null;
  }

  return { minX, minY, maxX, maxY };
}

export interface AutoTrimOutput {
  originalPx: { w: number; h: number };
  trimmedPx: { w: number; h: number };
  trimBox: TrimBox;
  trimmedBlob: Blob;
}

/**
 * Fallback main-thread auto-trim for environments without OffscreenCanvas in Worker.
 */
export async function autoTrimPngMainThread(
  file: File,
  alphaThreshold = 10
): Promise<AutoTrimOutput> {
  const bitmap = await createImageBitmap(file);
  const origW = bitmap.width;
  const origH = bitmap.height;

  const canvas = document.createElement('canvas');
  canvas.width = origW;
  canvas.height = origH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bitmap.close();
    throw new Error('Gagal menginisialisasi Canvas 2D context.');
  }

  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  const imageData = ctx.getImageData(0, 0, origW, origH);
  const box = computeTrimBoundingBox(imageData.data, origW, origH, alphaThreshold);

  const trimBox: TrimBox = box ?? {
    minX: 0,
    minY: 0,
    maxX: origW - 1,
    maxY: origH - 1,
  };

  const trimmedW = trimBox.maxX - trimBox.minX + 1;
  const trimmedH = trimBox.maxY - trimBox.minY + 1;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = trimmedW;
  outCanvas.height = trimmedH;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) {
    throw new Error('Gagal membuat canvas output untuk auto-trim.');
  }

  outCtx.drawImage(
    canvas,
    trimBox.minX,
    trimBox.minY,
    trimmedW,
    trimmedH,
    0,
    0,
    trimmedW,
    trimmedH
  );

  const trimmedBlob = await new Promise<Blob>((resolve, reject) => {
    outCanvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Gagal mengonversi hasil trim ke PNG.'));
    }, 'image/png');
  });

  return {
    originalPx: { w: origW, h: origH },
    trimmedPx: { w: trimmedW, h: trimmedH },
    trimBox,
    trimmedBlob,
  };
}
