import { PDFDocument, PDFImage, degrees, rgb } from 'pdf-lib';
import { DesignItem, GangSheetConfig, PackingResult } from '@/types/gangsheet';
import { CM_TO_PT, cmToPxAtDpi } from '@/lib/units';

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function exportPdf1To1(
  items: DesignItem[],
  config: GangSheetConfig,
  result: PackingResult
): Promise<void> {
  if (result.placedItems.length === 0 || result.totalLengthCm <= 0) {
    throw new Error('Tidak ada desain yang tersusun untuk diekspor.');
  }

  const pdfDoc = await PDFDocument.create();
  const pageWidthPt = config.rollWidthCm * CM_TO_PT;
  const pageHeightPt = result.totalLengthCm * CM_TO_PT;

  const page = pdfDoc.addPage([pageWidthPt, pageHeightPt]);

  // Embed each unique design PNG once (lossless RGB)
  const itemMap = new Map(items.map((item) => [item.id, item]));
  const embeddedImages = new Map<string, PDFImage>();

  for (const placed of result.placedItems) {
    if (embeddedImages.has(placed.itemId)) continue;
    const item = itemMap.get(placed.itemId);
    if (!item) continue;
    const bytes = await item.trimmedBlob.arrayBuffer();
    const pdfImg = await pdfDoc.embedPng(bytes);
    embeddedImages.set(placed.itemId, pdfImg);
  }

  for (const placed of result.placedItems) {
    const pdfImg = embeddedImages.get(placed.itemId);
    if (!pdfImg) continue;

    const xPt = placed.xCm * CM_TO_PT;
    const wPt = placed.wCm * CM_TO_PT;
    const hPt = placed.hCm * CM_TO_PT;
    const topPt = pageHeightPt - placed.yCm * CM_TO_PT;

    if (placed.rotated) {
      // 90° clockwise rotation around top-left (xPt, topPt)
      page.drawImage(pdfImg, {
        x: xPt,
        y: topPt,
        width: hPt,
        height: wPt,
        rotate: degrees(-90),
      });
    } else {
      page.drawImage(pdfImg, {
        x: xPt,
        y: topPt - hPt,
        width: wPt,
        height: hPt,
      });
    }

    if (config.showCutMarks) {
      page.drawRectangle({
        x: xPt,
        y: topPt - hPt,
        width: wPt,
        height: hPt,
        borderColor: rgb(0.35, 0.35, 0.35),
        borderWidth: 0.5,
        borderDashArray: [3, 3],
      });
    }
  }

  const pdfBytes = await pdfDoc.save();
  const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
  const safeName = (config.clientName.trim() || 'gangsheet')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .toLowerCase();
  triggerDownload(
    blob,
    `${safeName}_${config.rollWidthCm}x${Math.ceil(result.totalLengthCm)}cm_1to1.pdf`
  );
}

export const MAX_CLIENT_PNG_LENGTH_CM = 200;

export async function exportPng300Dpi(
  items: DesignItem[],
  config: GangSheetConfig,
  result: PackingResult
): Promise<void> {
  if (result.placedItems.length === 0 || result.totalLengthCm <= 0) {
    throw new Error('Tidak ada desain yang tersusun untuk diekspor.');
  }

  if (result.totalLengthCm > MAX_CLIENT_PNG_LENGTH_CM) {
    throw new Error(
      `Panjang film (${result.totalLengthCm} cm) melebihi batas render PNG browser (${MAX_CLIENT_PNG_LENGTH_CM} cm). Gunakan Download PDF 1:1 untuk panjang di atas 200 cm.`
    );
  }

  const widthPx = cmToPxAtDpi(config.rollWidthCm, 300);
  const heightPx = cmToPxAtDpi(result.totalLengthCm, 300);

  const canvas = document.createElement('canvas');
  canvas.width = widthPx;
  canvas.height = heightPx;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Gagal membuat canvas untuk ekspor PNG.');
  }

  ctx.clearRect(0, 0, widthPx, heightPx);

  const itemMap = new Map(items.map((item) => [item.id, item]));
  const bitmapMap = new Map<string, ImageBitmap>();

  try {
    for (const placed of result.placedItems) {
      if (bitmapMap.has(placed.itemId)) continue;
      const item = itemMap.get(placed.itemId);
      if (!item) continue;
      const bmp = await createImageBitmap(item.trimmedBlob);
      bitmapMap.set(placed.itemId, bmp);
    }

    for (const placed of result.placedItems) {
      const bmp = bitmapMap.get(placed.itemId);
      if (!bmp) continue;

      const xPx = cmToPxAtDpi(placed.xCm, 300);
      const yPx = cmToPxAtDpi(placed.yCm, 300);
      const wPx = cmToPxAtDpi(placed.wCm, 300);
      const hPx = cmToPxAtDpi(placed.hCm, 300);

      ctx.save();
      if (placed.rotated) {
        ctx.translate(xPx + wPx, yPx);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(bmp, 0, 0, hPx, wPx);
      } else {
        ctx.drawImage(bmp, xPx, yPx, wPx, hPx);
      }
      ctx.restore();

      if (config.showCutMarks) {
        ctx.save();
        ctx.strokeStyle = 'rgba(80, 80, 80, 0.7)';
        ctx.lineWidth = 2;
        ctx.setLineDash([12, 12]);
        ctx.strokeRect(xPx, yPx, wPx, hPx);
        ctx.restore();
      }
    }
  } finally {
    bitmapMap.forEach((bmp) => bmp.close());
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Gagal menghasilkan file PNG 300 DPI.'));
    }, 'image/png');
  });

  const safeName = (config.clientName.trim() || 'gangsheet')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .toLowerCase();
  triggerDownload(
    blob,
    `${safeName}_${config.rollWidthCm}x${Math.ceil(result.totalLengthCm)}cm_300dpi.png`
  );
}
