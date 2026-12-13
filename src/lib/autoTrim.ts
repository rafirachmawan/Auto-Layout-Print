import { AlphaMask, TrimBox } from '@/types/gangsheet';

/**
 * Reads the embedded physical DPI from a PNG file's `pHYs` chunk (pixels per meter).
 * CorelDRAW, Photoshop, and Illustrator write this chunk so 1:1 physical cm sizes
 * are preserved even when exported at 72, 96, 150, 200, or 300 DPI.
 * Returns null if no meter-based pHYs chunk is present.
 */
export async function readPngEmbeddedDpi(file: Blob): Promise<number | null> {
  try {
    // pHYs must appear before IDAT; reading first 128 KB is more than enough
    const slice = file.slice(0, 131072);
    const buf = await slice.arrayBuffer();
    if (buf.byteLength < 33) return null;

    const view = new DataView(buf);
    // Verify PNG signature: 89 50 4E 47 0D 0A 1A 0A
    if (
      view.getUint32(0, false) !== 0x89504e47 ||
      view.getUint32(4, false) !== 0x0d0a1a0a
    ) {
      return null;
    }

    let offset = 8;
    while (offset + 12 <= buf.byteLength) {
      const length = view.getUint32(offset, false);
      const type = view.getUint32(offset + 4, false);
      const dataStart = offset + 8;

      // 'pHYs' = 0x70485973
      if (type === 0x70485973 && length === 9 && dataStart + 9 <= buf.byteLength) {
        const pxPerMeterX = view.getUint32(dataStart, false);
        const unit = view.getUint8(dataStart + 8);
        if (unit === 1 && pxPerMeterX > 0) {
          const dpi = pxPerMeterX * 0.0254;
          if (dpi >= 20 && dpi <= 2400) {
            return dpi;
          }
        }
        return null;
      }

      // Stop at 'IDAT' (0x49444154) or 'IEND' (0x49454E44)
      if (type === 0x49444154 || type === 0x49454e44) {
        break;
      }

      offset = dataStart + length + 4;
    }
  } catch {
    return null;
  }
  return null;
}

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

/**
 * Extracts a conservative downsampled binary alpha mask from the trimmed region.
 * Any opaque source pixel (alpha > alphaThreshold) marks its target cell as 1,
 * guaranteeing thin edges/details are never lost during true-shape nesting.
 */
export function computeAlphaMask(
  data: Uint8ClampedArray,
  imgWidth: number,
  trimBox: TrimBox,
  alphaThreshold = 24,
  maxDim = 128
): AlphaMask {
  const trimmedW = trimBox.maxX - trimBox.minX + 1;
  const trimmedH = trimBox.maxY - trimBox.minY + 1;

  const scale = Math.min(1, maxDim / Math.max(trimmedW, trimmedH));
  const maskW = Math.max(1, Math.round(trimmedW * scale));
  const maskH = Math.max(1, Math.round(trimmedH * scale));
  const mask = new Uint8Array(maskW * maskH);

  let opaqueSrcPixels = 0;
  for (let sy = 0; sy < trimmedH; sy++) {
    const srcY = trimBox.minY + sy;
    const my = Math.min(maskH - 1, Math.floor((sy * maskH) / trimmedH));
    const srcRowOffset = srcY * imgWidth * 4;
    const maskRowOffset = my * maskW;

    for (let sx = 0; sx < trimmedW; sx++) {
      const alpha = data[srcRowOffset + (trimBox.minX + sx) * 4 + 3];
      if (alpha > alphaThreshold) {
        opaqueSrcPixels++;
        const mx = Math.min(maskW - 1, Math.floor((sx * maskW) / trimmedW));
        mask[maskRowOffset + mx] = 1;
      }
    }
  }

  const totalSrcPixels = trimmedW * trimmedH;
  const fillRatio = totalSrcPixels > 0 ? opaqueSrcPixels / totalSrcPixels : 1;

  return {
    width: maskW,
    height: maskH,
    data: mask,
    fillRatio,
  };
}

export interface AutoTrimOutput {
  originalPx: { w: number; h: number };
  trimmedPx: { w: number; h: number };
  trimBox: TrimBox;
  trimmedBlob: Blob;
  alphaMask: AlphaMask;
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
  const alphaMask = computeAlphaMask(
    imageData.data,
    origW,
    trimBox,
    Math.max(24, alphaThreshold)
  );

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

  // Release canvas backing stores immediately
  canvas.width = 0;
  canvas.height = 0;
  outCanvas.width = 0;
  outCanvas.height = 0;

  return {
    originalPx: { w: origW, h: origH },
    trimmedPx: { w: trimmedW, h: trimmedH },
    trimBox,
    trimmedBlob,
    alphaMask,
  };
}

/**
 * Rotates a PNG Blob clockwise by an arbitrary angle in degrees (e.g. 10°, 20°, 45°)
 * onto a tightly sized transparent canvas, returning a new PNG File ready for auto-trim.
 */
export async function rotatePngBlobByAngle(
  sourceBlob: Blob,
  angleDeg: number,
  fileName: string
): Promise<File> {
  const bmp = await createImageBitmap(sourceBlob);
  try {
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));

    const outW = Math.max(1, Math.ceil(bmp.width * cos + bmp.height * sin));
    const outH = Math.max(1, Math.ceil(bmp.width * sin + bmp.height * cos));

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Gagal membuat canvas 2D untuk rotasi gambar.');
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(outW / 2, outH / 2);
    ctx.rotate(rad);
    ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => {
        if (b) resolve(b);
        else reject(new Error('Gagal menyimpan hasil rotasi ke PNG.'));
      }, 'image/png');
    });

    return new File([blob], fileName, { type: 'image/png' });
  } finally {
    bmp.close();
  }
}
