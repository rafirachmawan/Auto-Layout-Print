import { PdfCropBoxPt, PixelSize, TrimBox } from '@/types/gangsheet';
import { CM_TO_PT } from '@/lib/units';

export interface RenderedPdfPageEntry {
  pngFile: File;
  widthCm: number;
  heightCm: number;
  pageIndex: number;
  pageWpt: number;
  pageHpt: number;
  pdfBytes: Uint8Array;
}

/**
 * Renders every page of an uploaded PDF file into transparent PNG previews (for Auto-Trim,
 * Alpha-Mask True-Shape Nesting, and Preview Canvas) while keeping the original lossless
 * CMYK PDF bytes intact for pure CMYK vector PDF export.
 */
export async function renderPdfToPageEntries(
  file: File,
  maxDim = 2048
): Promise<RenderedPdfPageEntry[]> {
  const rawBuffer = await file.arrayBuffer();
  const pdfBytes = new Uint8Array(rawBuffer);

  // Dynamically import pdfjs-dist on the client only
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

  // Pass a copy (.slice()) because pdfjs transfers the buffer to its Web Worker
  const loadingTask = pdfjs.getDocument({
    data: pdfBytes.slice(),
    useSystemFonts: true,
  });
  const pdfDoc = await loadingTask.promise;

  const baseName = file.name.replace(/\.pdf$/i, '');
  const entries: RenderedPdfPageEntry[] = [];

  try {
    const numPages = pdfDoc.numPages;

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const pageWpt = baseViewport.width;
      const pageHpt = baseViewport.height;

      const widthCm = pageWpt / CM_TO_PT;
      const heightCm = pageHpt / CM_TO_PT;

      // Render at ~200-300 DPI capped at maxDim for crisp preview & alpha mask
      const targetScale = Math.min(
        300 / 72,
        maxDim / Math.max(pageWpt, pageHpt, 1)
      );
      const viewport = page.getViewport({ scale: Math.max(0.25, targetScale) });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(16, Math.round(viewport.width));
      canvas.height = Math.max(16, Math.round(viewport.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Gagal membuat canvas 2D untuk membaca halaman PDF.');
      }

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      await page.render({
        canvasContext: ctx,
        canvas,
        viewport,
        background: 'rgba(0,0,0,0)',
      }).promise;

      const pngBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => {
          if (b) resolve(b);
          else reject(new Error('Gagal membuat preview PNG dari halaman PDF.'));
        }, 'image/png');
      });

      canvas.width = 0;
      canvas.height = 0;

      const pageFileName =
        numPages === 1
          ? `${baseName}.pdf`
          : `${baseName}_hal${pageNum}.pdf`;

      entries.push({
        pngFile: new File([pngBlob], pageFileName, { type: 'image/png' }),
        widthCm,
        heightCm,
        pageIndex: pageNum - 1,
        pageWpt,
        pageHpt,
        pdfBytes,
      });
    }
  } finally {
    await loadingTask.destroy();
  }

  return entries;
}

/**
 * Converts a top-down pixel TrimBox into an exact bottom-up PDF bounding box (points)
 * relative to the original PDF page dimensions.
 */
export function computePdfCropBoxPt(
  pageWpt: number,
  pageHpt: number,
  originalPx: PixelSize,
  trimBox: TrimBox
): PdfCropBoxPt {
  if (originalPx.w <= 0 || originalPx.h <= 0) {
    return { left: 0, bottom: 0, right: pageWpt, top: pageHpt };
  }
  const left = (trimBox.minX / originalPx.w) * pageWpt;
  const right = ((trimBox.maxX + 1) / originalPx.w) * pageWpt;
  const top = pageHpt - (trimBox.minY / originalPx.h) * pageHpt;
  const bottom = pageHpt - ((trimBox.maxY + 1) / originalPx.h) * pageHpt;

  return {
    left: Math.max(0, left),
    bottom: Math.max(0, bottom),
    right: Math.min(pageWpt, Math.max(left + 1, right)),
    top: Math.min(pageHpt, Math.max(bottom + 1, top)),
  };
}

/**
 * Crops an existing PdfCropBoxPt proportionally when the user slices a sub-region
 * via the Region Picker modal — keeping cropped regions 100% pure CMYK vector!
 */
export function computeCroppedPdfBoxPt(
  parentBox: PdfCropBoxPt,
  parentW: number,
  parentH: number,
  region: { x: number; y: number; w: number; h: number }
): PdfCropBoxPt {
  if (parentW <= 0 || parentH <= 0) return parentBox;
  const boxW = parentBox.right - parentBox.left;
  const boxH = parentBox.top - parentBox.bottom;

  const left = parentBox.left + (region.x / parentW) * boxW;
  const right = parentBox.left + ((region.x + region.w) / parentW) * boxW;
  const top = parentBox.top - (region.y / parentH) * boxH;
  const bottom = parentBox.top - ((region.y + region.h) / parentH) * boxH;

  return {
    left: Math.max(parentBox.left, left),
    bottom: Math.max(parentBox.bottom, bottom),
    right: Math.min(parentBox.right, Math.max(left + 0.5, right)),
    top: Math.min(parentBox.top, Math.max(bottom + 0.5, top)),
  };
}
