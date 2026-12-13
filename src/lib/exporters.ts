import { PDFDocument, PDFImage, degrees, rgb } from 'pdf-lib';
import { DesignItem, GangSheetConfig, PackingResult } from '@/types/gangsheet';
import { CM_TO_PT, cmToPxAtDpi } from '@/lib/units';
import { extractNamespacedSvg, parseSvgMetadata } from '@/lib/svgVector';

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
    const bottomPt = topPt - hPt;
    const rot = placed.rotationDeg ?? (placed.rotated ? 90 : 0);

    if (rot === 90) {
      // 90° clockwise rotation
      page.drawImage(pdfImg, {
        x: xPt,
        y: topPt,
        width: hPt,
        height: wPt,
        rotate: degrees(-90),
      });
    } else if (rot === 180) {
      // 180° rotation
      page.drawImage(pdfImg, {
        x: xPt + wPt,
        y: topPt,
        width: wPt,
        height: hPt,
        rotate: degrees(180),
      });
    } else if (rot === 270) {
      // 270° clockwise (90° counter-clockwise) rotation
      page.drawImage(pdfImg, {
        x: xPt + wPt,
        y: bottomPt,
        width: hPt,
        height: wPt,
        rotate: degrees(90),
      });
    } else {
      page.drawImage(pdfImg, {
        x: xPt,
        y: bottomPt,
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

  if (config.mirrorExport) {
    ctx.save();
    ctx.translate(widthPx, 0);
    ctx.scale(-1, 1);
  }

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

      const rot = placed.rotationDeg ?? (placed.rotated ? 90 : 0);
      ctx.save();
      if (rot === 90) {
        ctx.translate(xPx + wPx, yPx);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(bmp, 0, 0, hPx, wPx);
      } else if (rot === 180) {
        ctx.translate(xPx + wPx, yPx + hPx);
        ctx.rotate(Math.PI);
        ctx.drawImage(bmp, 0, 0, wPx, hPx);
      } else if (rot === 270) {
        ctx.translate(xPx, yPx + hPx);
        ctx.rotate(-Math.PI / 2);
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
    if (config.mirrorExport) {
      ctx.restore();
    }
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
  const mirrorTag = config.mirrorExport ? '_mirror' : '';
  triggerDownload(
    blob,
    `${safeName}_${config.rollWidthCm}x${Math.ceil(result.totalLengthCm)}cm_300dpi${mirrorTag}.png`
  );
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Gagal membaca data PNG untuk SVG.'));
    reader.readAsDataURL(blob);
  });
}

function fmtNum(n: number): string {
  return Number(n.toFixed(4)).toString();
}

/**
 * Exports a 1:1 physical-cm SVG file.
 * Any design imported from .svg or CorelDRAW vector selection is emitted as pure vector paths
 * (ideal for reflective/polyflex cutting plotters); raster PNG designs are embedded as data URIs.
 */
export async function exportSvgVector1To1(
  items: DesignItem[],
  config: GangSheetConfig,
  result: PackingResult
): Promise<void> {
  if (result.placedItems.length === 0 || result.totalLengthCm <= 0) {
    throw new Error('Tidak ada desain yang tersusun untuk diekspor.');
  }

  const itemMap = new Map(items.map((item) => [item.id, item]));
  const vectorCache = new Map<
    string,
    {
      body: string;
      viewBox: { x: number; y: number; w: number; h: number };
    }
  >();
  const rasterCache = new Map<string, string>();

  const styleChunks: string[] = [];
  const defChunks: string[] = [];

  let designIdx = 0;
  for (const placed of result.placedItems) {
    if (vectorCache.has(placed.itemId) || rasterCache.has(placed.itemId)) {
      continue;
    }
    const item = itemMap.get(placed.itemId);
    if (!item) continue;

    if (item.vectorSvg) {
      const prefix = `d${designIdx++}`;
      const ns = extractNamespacedSvg(item.vectorSvg, prefix);
      if (ns.styles.trim()) styleChunks.push(ns.styles);
      if (ns.defs.trim()) defChunks.push(ns.defs);

      const vb =
        item.vectorViewBox ?? parseSvgMetadata(item.vectorSvg).viewBox;
      vectorCache.set(placed.itemId, {
        body: ns.body,
        viewBox: vb,
      });
    } else {
      const dataUrl = await blobToDataUrl(item.trimmedBlob);
      rasterCache.set(placed.itemId, dataUrl);
    }
  }

  const bodyLines: string[] = [];

  for (const placed of result.placedItems) {
    const x = placed.xCm;
    const y = placed.yCm;
    const w = placed.wCm;
    const h = placed.hCm;
    const rot = placed.rotationDeg ?? (placed.rotated ? 90 : 0);

    const vec = vectorCache.get(placed.itemId);
    if (vec) {
      const vb = vec.viewBox;
      let transform: string;
      if (rot === 90) {
        transform = `translate(${fmtNum(x + w)},${fmtNum(y)}) rotate(90) scale(${fmtNum(h / vb.w)},${fmtNum(w / vb.h)}) translate(${fmtNum(-vb.x)},${fmtNum(-vb.y)})`;
      } else if (rot === 180) {
        transform = `translate(${fmtNum(x + w)},${fmtNum(y + h)}) rotate(180) scale(${fmtNum(w / vb.w)},${fmtNum(h / vb.h)}) translate(${fmtNum(-vb.x)},${fmtNum(-vb.y)})`;
      } else if (rot === 270) {
        transform = `translate(${fmtNum(x)},${fmtNum(y + h)}) rotate(-90) scale(${fmtNum(h / vb.w)},${fmtNum(w / vb.h)}) translate(${fmtNum(-vb.x)},${fmtNum(-vb.y)})`;
      } else {
        transform = `translate(${fmtNum(x)},${fmtNum(y)}) scale(${fmtNum(w / vb.w)},${fmtNum(h / vb.h)}) translate(${fmtNum(-vb.x)},${fmtNum(-vb.y)})`;
      }
      bodyLines.push(`    <g transform="${transform}">${vec.body}</g>`);
    } else {
      const dataUrl = rasterCache.get(placed.itemId);
      if (dataUrl) {
        if (rot === 90) {
          bodyLines.push(
            `    <g transform="translate(${fmtNum(x + w)},${fmtNum(y)}) rotate(90)"><image x="0" y="0" width="${fmtNum(h)}" height="${fmtNum(w)}" href="${dataUrl}" xlink:href="${dataUrl}" preserveAspectRatio="none" /></g>`
          );
        } else if (rot === 180) {
          bodyLines.push(
            `    <g transform="translate(${fmtNum(x + w)},${fmtNum(y + h)}) rotate(180)"><image x="0" y="0" width="${fmtNum(w)}" height="${fmtNum(h)}" href="${dataUrl}" xlink:href="${dataUrl}" preserveAspectRatio="none" /></g>`
          );
        } else if (rot === 270) {
          bodyLines.push(
            `    <g transform="translate(${fmtNum(x)},${fmtNum(y + h)}) rotate(-90)"><image x="0" y="0" width="${fmtNum(h)}" height="${fmtNum(w)}" href="${dataUrl}" xlink:href="${dataUrl}" preserveAspectRatio="none" /></g>`
          );
        } else {
          bodyLines.push(
            `    <image x="${fmtNum(x)}" y="${fmtNum(y)}" width="${fmtNum(w)}" height="${fmtNum(h)}" href="${dataUrl}" xlink:href="${dataUrl}" preserveAspectRatio="none" />`
          );
        }
      }
    }

    if (config.showCutMarks) {
      bodyLines.push(
        `    <rect x="${fmtNum(x)}" y="${fmtNum(y)}" width="${fmtNum(w)}" height="${fmtNum(h)}" fill="none" stroke="#555555" stroke-width="0.03" stroke-dasharray="0.2 0.2" />`
      );
    }
  }

  const rollW = fmtNum(config.rollWidthCm);
  const totalH = fmtNum(result.totalLengthCm);

  const defsSection =
    styleChunks.length > 0 || defChunks.length > 0
      ? `  <defs>\n${
          styleChunks.length > 0
            ? `    <style type="text/css"><![CDATA[\n${styleChunks.join('\n')}\n    ]]></style>\n`
            : ''
        }${defChunks.length > 0 ? `${defChunks.join('\n')}\n` : ''}  </defs>\n`
      : '';

  const contentGroup = config.mirrorExport
    ? `  <g transform="translate(${rollW},0) scale(-1,1)">\n${bodyLines.join('\n')}\n  </g>`
    : `  <g>\n${bodyLines.join('\n')}\n  </g>`;

  const svgOutput = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${rollW}cm" height="${totalH}cm" viewBox="0 0 ${rollW} ${totalH}">
${defsSection}${contentGroup}
</svg>
`;

  const blob = new Blob([svgOutput], { type: 'image/svg+xml;charset=utf-8' });
  const safeName = (config.clientName.trim() || 'gangsheet')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .toLowerCase();
  const mirrorTag = config.mirrorExport ? '_mirror' : '';
  triggerDownload(
    blob,
    `${safeName}_${config.rollWidthCm}x${Math.ceil(result.totalLengthCm)}cm_vector_1to1${mirrorTag}.svg`
  );
}
