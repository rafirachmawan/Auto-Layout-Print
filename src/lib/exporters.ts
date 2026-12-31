import {
  PDFDocument,
  PDFEmbeddedPage,
  PDFImage,
  clip,
  closePath,
  concatTransformationMatrix,
  degrees,
  endPath,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from 'pdf-lib';
import {
  DesignItem,
  GangSheetConfig,
  MarkerZone,
  PackingResult,
} from '@/types/gangsheet';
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

function triggerDirectDownload(url: string, filename: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export async function exportPdf1To1(
  items: DesignItem[],
  config: GangSheetConfig,
  result: PackingResult,
  options?: { drawPageBorder?: boolean }
): Promise<void> {
  if (result.placedItems.length === 0 || result.totalLengthCm <= 0) {
    throw new Error('Tidak ada desain yang tersusun untuk diekspor.');
  }

  const pageWidthPt = config.rollWidthCm * CM_TO_PT;
  const sheets =
    result.sheets && result.sheets.length > 0
      ? result.sheets
      : [{ sheetIndex: 0, lengthCm: result.totalLengthCm, itemsCount: result.placedItems.length }];

  // Embed each unique source PDF page ONCE per sheet (avoiding bloat when a multi-design PDF
  // is cropped into many pieces via Region Picker!) and each unique PNG once.
  const itemMap = new Map(items.map((item) => [item.id, item]));
  const pdfDocIdMap = new Map<Uint8Array, number>();
  let nextPdfDocId = 0;

  const getPdfPageKey = (bytes: Uint8Array, pageIndex: number) => {
    let docId = pdfDocIdMap.get(bytes);
    if (docId === undefined) {
      docId = nextPdfDocId++;
      pdfDocIdMap.set(bytes, docId);
    }
    return `${docId}_${pageIndex}`;
  };

  const safeName = (config.clientName.trim() || 'gangsheet')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .toLowerCase();
  const mirrorTag = config.mirrorExport ? '_mirror' : '';

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheet = sheets[sIdx];
    const sheetDoc = await PDFDocument.create();
    const pageHeightPt = sheet.lengthCm * CM_TO_PT;
    const page = sheetDoc.addPage([pageWidthPt, pageHeightPt]);
    const sheetPlaced = result.placedItems.filter(
      (p) => (p.sheetIndex ?? 0) === sheet.sheetIndex
    );

    const sheetImages = new Map<string, PDFImage>();
    const sheetLoadedPdfs = new Map<Uint8Array, PDFDocument>();
    const sheetEmbPages = new Map<
      string,
      { embPage: PDFEmbeddedPage; srcW: number; srcH: number }
    >();

    for (const placed of sheetPlaced) {
      const item = itemMap.get(placed.itemId);
      if (!item) continue;

      const rot = placed.rotationDeg ?? (placed.rotated ? 90 : 0);
      const isFineRotated =
        (item.manualRotationDeg ?? 0) % 90 !== 0 || rot % 90 !== 0;
      if (item.pdfSource && !isFineRotated) {
        const pageKey = getPdfPageKey(
          item.pdfSource.pdfBytes,
          item.pdfSource.pageIndex
        );
        if (sheetEmbPages.has(pageKey)) continue;

        let srcPdf = sheetLoadedPdfs.get(item.pdfSource.pdfBytes);
        if (!srcPdf) {
          srcPdf = await PDFDocument.load(item.pdfSource.pdfBytes, {
            ignoreEncryption: true,
          });
          sheetLoadedPdfs.set(item.pdfSource.pdfBytes, srcPdf);
        }
        const srcPage = srcPdf.getPage(item.pdfSource.pageIndex);
        const [embPage] = await sheetDoc.embedPages([srcPage]);
        sheetEmbPages.set(pageKey, {
          embPage,
          srcW: embPage.width,
          srcH: embPage.height,
        });
      } else {
        if (sheetImages.has(placed.itemId)) continue;
        const bytes = await item.trimmedBlob.arrayBuffer();
        const pdfImg = await sheetDoc.embedPng(bytes);
        sheetImages.set(placed.itemId, pdfImg);
      }
    }

    if (config.mirrorExport) {
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(-1, 0, 0, 1, pageWidthPt, 0)
      );
    }

    for (const placed of sheetPlaced) {
      const item = itemMap.get(placed.itemId);
      if (!item) continue;

      const wPt = placed.wCm * CM_TO_PT;
      const hPt = placed.hCm * CM_TO_PT;
      const rawXPt = placed.xCm * CM_TO_PT;
      const xPt =
        wPt <= pageWidthPt + 0.01
          ? Math.max(0, Math.min(pageWidthPt - wPt, rawXPt))
          : rawXPt;
      const topPt = pageHeightPt - placed.yCm * CM_TO_PT;
      const bottomPt = topPt - hPt;
      const rot = placed.rotationDeg ?? (placed.rotated ? 90 : 0);

      const isFineRotated =
        (item.manualRotationDeg ?? 0) % 90 !== 0 || rot % 90 !== 0;
      if (item.pdfSource && !isFineRotated) {
        const pageKey = getPdfPageKey(
          item.pdfSource.pdfBytes,
          item.pdfSource.pageIndex
        );
        const entry = sheetEmbPages.get(pageKey);
        if (!entry) continue;

        const { embPage, srcW, srcH } = entry;
        const cb = item.pdfSource.cropBoxPt;
        const cbW = Math.max(0.5, cb.right - cb.left);
        const cbH = Math.max(0.5, cb.top - cb.bottom);

        page.pushOperators(
          pushGraphicsState(),
          moveTo(xPt, bottomPt),
          lineTo(xPt + wPt, bottomPt),
          lineTo(xPt + wPt, topPt),
          lineTo(xPt, topPt),
          closePath(),
          clip(),
          endPath()
        );

        if (rot === 90) {
          const sx = hPt / cbW;
          const sy = wPt / cbH;
          page.drawPage(embPage, {
            x: xPt - cb.bottom * sy,
            y: topPt + cb.left * sx,
            width: srcW * sx,
            height: srcH * sy,
            rotate: degrees(-90),
          });
        } else if (rot === 180) {
          const sx = wPt / cbW;
          const sy = hPt / cbH;
          page.drawPage(embPage, {
            x: xPt + wPt + cb.left * sx,
            y: topPt + cb.bottom * sy,
            width: srcW * sx,
            height: srcH * sy,
            rotate: degrees(180),
          });
        } else if (rot === 270) {
          const sx = hPt / cbW;
          const sy = wPt / cbH;
          page.drawPage(embPage, {
            x: xPt + wPt + cb.bottom * sy,
            y: bottomPt - cb.left * sx,
            width: srcW * sx,
            height: srcH * sy,
            rotate: degrees(90),
          });
        } else {
          const sx = wPt / cbW;
          const sy = hPt / cbH;
          page.drawPage(embPage, {
            x: xPt - cb.left * sx,
            y: bottomPt - cb.bottom * sy,
            width: srcW * sx,
            height: srcH * sy,
          });
        }

        page.pushOperators(popGraphicsState());
      } else {
        const pdfImg = sheetImages.get(placed.itemId);
        if (!pdfImg) continue;

        const drawOpts =
          rot % 90 !== 0 && placed.origWCm && placed.origHCm
            ? (() => {
                const owPt = placed.origWCm * CM_TO_PT;
                const ohPt = placed.origHCm * CM_TO_PT;
                const cxPt =
                  xPt + (placed.centerOffsetXCm ?? placed.wCm / 2) * CM_TO_PT;
                const cyPt =
                  topPt - (placed.centerOffsetYCm ?? placed.hCm / 2) * CM_TO_PT;
                const rad = (-rot * Math.PI) / 180;
                const cos = Math.cos(rad);
                const sin = Math.sin(rad);
                const blX = cxPt + (-owPt / 2) * cos - (-ohPt / 2) * sin;
                const blY = cyPt + (-owPt / 2) * sin + (-ohPt / 2) * cos;
                return {
                  x: blX,
                  y: blY,
                  width: owPt,
                  height: ohPt,
                  rotate: degrees(-rot),
                };
              })()
            : rot === 90
              ? { x: xPt, y: topPt, width: hPt, height: wPt, rotate: degrees(-90) }
              : rot === 180
                ? {
                    x: xPt + wPt,
                    y: topPt,
                    width: wPt,
                    height: hPt,
                    rotate: degrees(180),
                  }
                : rot === 270
                  ? {
                      x: xPt + wPt,
                      y: bottomPt,
                      width: hPt,
                      height: wPt,
                      rotate: degrees(90),
                    }
                  : { x: xPt, y: bottomPt, width: wPt, height: hPt };

        page.drawImage(pdfImg, drawOpts);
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

    if (config.mirrorExport) {
      page.pushOperators(popGraphicsState());
    }

    if (options?.drawPageBorder && pageWidthPt > 1 && pageHeightPt > 1) {
      const borderPt = 1;
      const insetPt = borderPt / 2;
      page.drawRectangle({
        x: insetPt,
        y: insetPt,
        width: pageWidthPt - borderPt,
        height: pageHeightPt - borderPt,
        borderColor: rgb(0, 0, 0),
        borderWidth: borderPt,
      });
    }

    const pdfBytes = await sheetDoc.save({ useObjectStreams: false });
    const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
    const partTag = sheets.length > 1 ? `_part${sIdx + 1}` : '';
    triggerDownload(
      blob,
      `${safeName}${partTag}_${config.rollWidthCm}x${Math.ceil(sheet.lengthCm)}cm_1to1${mirrorTag}.pdf`
    );
    if (sIdx < sheets.length - 1) {
      await new Promise((r) => setTimeout(r, 350));
    }
  }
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
      if (rot % 90 !== 0 && placed.origWCm && placed.origHCm) {
        const cxPx = cmToPxAtDpi(
          placed.xCm + (placed.centerOffsetXCm ?? placed.wCm / 2),
          300,
        );
        const cyPx = cmToPxAtDpi(
          placed.yCm + (placed.centerOffsetYCm ?? placed.hCm / 2),
          300,
        );
        const owPx = cmToPxAtDpi(placed.origWCm, 300);
        const ohPx = cmToPxAtDpi(placed.origHCm, 300);
        ctx.translate(cxPx, cyPx);
        ctx.rotate((rot * Math.PI) / 180);
        ctx.drawImage(bmp, -owPx / 2, -ohPx / 2, owPx, ohPx);
      } else if (rot === 90) {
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
      if (rot % 90 !== 0 && placed.origWCm && placed.origHCm) {
        const cx = x + (placed.centerOffsetXCm ?? w / 2);
        const cy = y + (placed.centerOffsetYCm ?? h / 2);
        const ow = placed.origWCm;
        const oh = placed.origHCm;
        transform = `translate(${fmtNum(cx)},${fmtNum(cy)}) rotate(${fmtNum(rot)}) translate(${fmtNum(-ow / 2)},${fmtNum(-oh / 2)}) scale(${fmtNum(ow / vb.w)},${fmtNum(oh / vb.h)}) translate(${fmtNum(-vb.x)},${fmtNum(-vb.y)})`;
      } else if (rot === 90) {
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
        if (rot % 90 !== 0 && placed.origWCm && placed.origHCm) {
          const cx = x + (placed.centerOffsetXCm ?? w / 2);
          const cy = y + (placed.centerOffsetYCm ?? h / 2);
          const ow = placed.origWCm;
          const oh = placed.origHCm;
          bodyLines.push(
            `    <g transform="translate(${fmtNum(cx)},${fmtNum(cy)}) rotate(${fmtNum(rot)})"><image x="${fmtNum(-ow / 2)}" y="${fmtNum(-oh / 2)}" width="${fmtNum(ow)}" height="${fmtNum(oh)}" href="${dataUrl}" xlink:href="${dataUrl}" preserveAspectRatio="none" /></g>`
          );
        } else if (rot === 90) {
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

/**
 * Exports a native CMYK .cdr file via local CorelDRAW COM automation.
 * Original CMYK fills, PowerClips, gradients, and vectors from source .cdr files
 * are copied directly without RGB conversion or rasterization.
 */
export async function exportCdrNativeCmyk(
  items: DesignItem[],
  config: GangSheetConfig,
  result: PackingResult,
  customLayoutName?: string,
  options?: { drawPageBorder?: boolean }
): Promise<void> {
  if (result.placedItems.length === 0 || result.totalLengthCm <= 0) {
    throw new Error('Tidak ada desain yang tersusun untuk diekspor.');
  }

  const itemMap = new Map(items.map((item) => [item.id, item]));
  const trimmedLayoutName = customLayoutName?.trim() ?? '';
  const cleanLayoutFileName = trimmedLayoutName.replace(/[\\/:*?"<>|]+/g, '_');
  const safeName = (config.clientName.trim() || 'gangsheet')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .toLowerCase();
  const mirrorTag = config.mirrorExport ? '_mirror' : '';

  const sheets =
    result.sheets && result.sheets.length > 0
      ? result.sheets
      : [
          {
            sheetIndex: 0,
            lengthCm: result.totalLengthCm,
            itemsCount: result.placedItems.length,
          },
        ];

  const exportedParts: Array<{ token: string; fileName: string }> = [];

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheet = sheets[sIdx];
    const partTag = sheets.length > 1 ? `_part${sIdx + 1}` : '';
    const fileName = cleanLayoutFileName
      ? `${cleanLayoutFileName}${partTag}.cdr`
      : `${safeName}${partTag}_${config.rollWidthCm}x${Math.ceil(sheet.lengthCm)}cm_cmyk_1to1${mirrorTag}.cdr`;

    const sheetPlaced = result.placedItems.filter(
      (p) => (p.sheetIndex ?? 0) === sheet.sheetIndex
    );
    if (sheetPlaced.length === 0) continue;

    const formData = new FormData();
    const attachedPngIds = new Set<string>();

    const placements = sheetPlaced.map((placed) => {
      const item = itemMap.get(placed.itemId);
      const isFineRotated = Boolean(
        item && (item.manualRotationDeg ?? 0) % 90 !== 0
      );

      // Always use native CMYK CDR vector object when cdrSource is present (including fine/auto-straighten angles)
      const useNativeCdr = Boolean(item?.cdrSource);

      if (!useNativeCdr && item && !attachedPngIds.has(item.id)) {
        attachedPngIds.add(item.id);
        formData.append(`png_${item.id}`, item.trimmedBlob, `${item.id}.png`);
      }

      const basePackerRot = placed.rotationDeg ?? (placed.rotated ? 90 : 0);
      const rot =
        useNativeCdr && isFineRotated
          ? ((item?.manualRotationDeg ?? 0) + basePackerRot) % 360
          : basePackerRot;
      const hasTrimMeta = Boolean(
        item && item.originalPx.w > 0 && item.originalPx.h > 0
      );
      const trimOffsetXNorm =
        hasTrimMeta && item
          ? (item.trimBox.minX + item.trimBox.maxX + 1) /
              (2 * item.originalPx.w) -
            0.5
          : 0;
      const trimOffsetYNorm =
        hasTrimMeta && item
          ? (item.trimBox.minY + item.trimBox.maxY + 1) /
              (2 * item.originalPx.h) -
            0.5
          : 0;
      return {
        itemId: placed.itemId,
        xCm: placed.xCm,
        yCm: placed.yCm,
        wCm: placed.wCm,
        hCm: placed.hCm,
        rotationDeg: rot,
        origWCm: placed.origWCm,
        origHCm: placed.origHCm,
        centerOffsetXCm: placed.centerOffsetXCm,
        centerOffsetYCm: placed.centerOffsetYCm,
        trimOffsetXNorm,
        trimOffsetYNorm,
        allowResize: Boolean(item?.userResized),
        cdrSource:
          useNativeCdr && item?.cdrSource
            ? {
                ...item.cdrSource,
                resetMasterRotation:
                  item.cdrSource.resetMasterRotation ??
                  (!item.cdrSource.removeSubStaticId &&
                    !/^[A-Za-z0-9]+_bagian\d+/i.test(item.fileName)),
              }
            : undefined,
      };
    });

    formData.append(
      'manifest',
      JSON.stringify({
        rollWidthCm: config.rollWidthCm,
        totalLengthCm: sheet.lengthCm,
        showCutMarks: config.showCutMarks,
        mirrorExport: config.mirrorExport,
        drawPageBorder: Boolean(options?.drawPageBorder),
        fileName,
        placements,
      })
    );

    let res: Response;
    try {
      res = await fetch('/api/export-cdr', {
        method: 'POST',
        body: formData,
      });
    } catch {
      throw new Error(
        `Koneksi ke server terputus saat menyusun CDR${sheets.length > 1 ? ` Part ${sIdx + 1}` : ''}. Pastikan server Next.js berjalan.`
      );
    }

    if (!res.ok) {
      let errMsg = `Gagal mengekspor file CDR CMYK${sheets.length > 1 ? ` Part ${sIdx + 1}` : ''}.`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data.error) errMsg = data.error;
      } catch {
        // ignore non-JSON error
      }
      throw new Error(errMsg);
    }

    const data = (await res.json()) as {
      ok?: boolean;
      token?: string;
      downloadUrl?: string;
      fileName?: string;
      error?: string;
    };
    if (!data.ok || !data.downloadUrl) {
      throw new Error(
        data.error ||
          `Server gagal menyiapkan file CDR${sheets.length > 1 ? ` Part ${sIdx + 1}` : ''}.`
      );
    }

    if (sheets.length === 1) {
      const dlRes = await fetch(data.downloadUrl);
      if (!dlRes.ok) {
        throw new Error('Gagal mengunduh file CDR dari server.');
      }
      const cdrBlob = await dlRes.blob();
      triggerDownload(cdrBlob, data.fileName || fileName);
    } else if (data.token) {
      exportedParts.push({
        token: data.token,
        fileName: data.fileName || fileName,
      });
    }
  }

  if (sheets.length > 1 && exportedParts.length > 0) {
    const zipName = cleanLayoutFileName
      ? `${cleanLayoutFileName}.zip`
      : `${safeName}_${config.rollWidthCm}cm_${exportedParts.length}hal_cmyk_1to1${mirrorTag}.zip`;
    const zipUrl = `/api/export-cdr?zipParts=${encodeURIComponent(
      JSON.stringify(exportedParts)
    )}&name=${encodeURIComponent(zipName)}`;
    const zipRes = await fetch(zipUrl);
    if (!zipRes.ok) {
      throw new Error('Gagal mengunduh arsip ZIP CDR dari server.');
    }
    const zipBlob = await zipRes.blob();
    triggerDownload(zipBlob, zipName);
  }
}

export interface MarkerPreviewSummary {
  batchLabel: string;
  stacks: number;
  fabricLayers: number;
  tubularMode: boolean;
  totalFabricMeter: number;
  batchFabricMeter: number;
  targetSummary: string;
  batchDetail: string;
  /** Info jumlah hasil & cadangan (+X), mis. "52 set (+2 cadangan)" atau "50 set (pas)" */
  producedSummary?: string;
  /** Daftar zona bertingkat (jika mode Gelar Bertingkat aktif) */
  zones?: MarkerZone[];
  /** Panduan urutan gelar tangga (jika mode Gelar Bertingkat aktif) */
  spreadingSteps?: string[];
  /** Rincian sisa bagian (mis. ["XL Badan: +2 bagian", "XL Lengan: +10 bagian"]) */
  sisaDetail?: string[];
  /** Ringkasan hasil jadi per warna/ukuran (mis. ["LSB (BIRU): XL 100 pcs (48.16 m · +8 sisa)"]) */
  hasilJadiSummary?: string[];
  /** Saran penambahan ukuran otomatis jika efisiensi < 100% */
  efficiencySuggestion?: string;
}

/**
 * Exports a lightweight PNG overview of the entire preview workspace
 * showing ALL canvases side-by-side (for WhatsApp/client preview & archive).
 */
export async function exportPreviewOverviewPng(
  items: DesignItem[],
  config: GangSheetConfig,
  result: PackingResult,
  darkBg = false,
  customLayoutName?: string,
  markerSummary?: MarkerPreviewSummary
): Promise<void> {
  if (result.placedItems.length === 0 || result.totalLengthCm <= 0) {
    throw new Error('Tidak ada desain yang tersusun untuk diekspor.');
  }

  const sheets =
    result.sheets && result.sheets.length > 0
      ? result.sheets
      : [
          {
            sheetIndex: 0,
            lengthCm: result.totalLengthCm,
            itemsCount: result.totalItemsPlaced,
          },
        ];

  const sheetGapCm = Math.max(8, Math.round(config.rollWidthCm * 0.15));
  const totalWcm =
    sheets.length * config.rollWidthCm + (sheets.length - 1) * sheetGapCm;
  const maxHcm = Math.max(...sheets.map((s) => s.lengthCm), 10);

  const pxPerCm = Math.max(
    4,
    Math.min(12, Math.floor(2600 / Math.max(totalWcm, maxHcm)))
  );

  const zones = markerSummary?.zones ?? [];
  const hasilJadiSummary = markerSummary?.hasilJadiSummary ?? [];
  const spreadingSteps = markerSummary?.spreadingSteps ?? [];
  const sisaDetail = markerSummary?.sisaDetail ?? [];
  const efficiencySuggestion = markerSummary?.efficiencySuggestion;
  const hasZones = zones.length > 0;
  const hasHasilJadi = hasilJadiSummary.length > 0;
  const hasSteps = spreadingSteps.length > 0;
  const hasSisaDetail = sisaDetail.length > 0;
  const hasSuggestion = Boolean(efficiencySuggestion);

  const sheetW = Math.round(config.rollWidthCm * pxPerCm);
  const sheetGapPx =
    sheets.length > 1 && hasZones
      ? Math.max(Math.round(sheetGapCm * pxPerCm), 580)
      : Math.round(sheetGapCm * pxPerCm);
  const padX = 36;

  const totalSheetsRowW =
    sheets.length * sheetW + (sheets.length - 1) * sheetGapPx;
  const rightZoneAnnotW = hasZones ? 560 : 0;
  const minHeaderW = markerSummary ? 1140 : 640;
  const canvasW = Math.max(
    minHeaderW,
    padX * 2 + totalSheetsRowW + rightZoneAnnotW
  );

  // Ukur tinggi baris tambahan untuk pill Zona & Urutan Gelar di header (auto-wrap)
  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  const innerW = canvasW - padX * 2;

  const layoutPills = (
    labels: string[],
    font: string,
    padH: number,
    gapX: number,
    prefixW = 0
  ): Array<Array<{ text: string; w: number; x: number }>> => {
    if (labels.length === 0) return [];
    if (mCtx) mCtx.font = font;
    const rows: Array<Array<{ text: string; w: number; x: number }>> = [];
    let curRow: Array<{ text: string; w: number; x: number }> = [];
    let curX = prefixW;
    for (const text of labels) {
      const tw = mCtx ? mCtx.measureText(text).width : text.length * 6.8;
      const pillW = Math.min(innerW - 4, Math.ceil(tw) + padH * 2);
      if (curRow.length > 0 && curX + pillW > innerW) {
        rows.push(curRow);
        curRow = [];
        curX = 0;
      }
      curRow.push({ text, w: pillW, x: curX });
      curX += pillW + gapX;
    }
    if (curRow.length > 0) rows.push(curRow);
    return rows;
  };

  const zonePillLabels = zones.map((z) => {
    const colorSuffix =
      z.colorStacks && z.colorStacks.length > 0
        ? ` [${z.colorStacks.map((c) => `${c.warna} ${c.stacks}`).join(' + ')}]`
        : '';
    return `Zona ${z.zoneIndex} (${z.label}): 0–${z.yEndCm.toFixed(1)} cm${z.zoneIndex > 1 ? ` (segmen ${z.lengthCm.toFixed(1)} cm)` : ''} · ${z.stacks} gelaran (${z.fabricLayers} lapis)${colorSuffix}`;
  });
  const stepPillLabels = spreadingSteps.map(
    (st, idx) => `${idx + 1}. ${st.replace(/^\d+\.\s*/, '')}`
  );
  const zonePillFont = '600 11px ui-sans-serif, system-ui, sans-serif';
  const stepPillFont = '600 11px ui-sans-serif, system-ui, sans-serif';
  const stepPrefixW = 92;

  const zoneRows = hasZones
    ? layoutPills(zonePillLabels, zonePillFont, 10, 8, 0)
    : [];
  const hasilRows = hasHasilJadi
    ? layoutPills(hasilJadiSummary, stepPillFont, 10, 8, stepPrefixW)
    : [];
  const stepRows = hasSteps
    ? layoutPills(stepPillLabels, stepPillFont, 10, 8, stepPrefixW)
    : [];
  const sisaPrefixW = 92;
  const sisaRows = hasSisaDetail
    ? layoutPills(sisaDetail, stepPillFont, 10, 8, sisaPrefixW)
    : [];

  const pillRowH = 24;
  const pillRowGap = 6;
  const extraZonesH =
    zoneRows.length > 0
      ? 10 + zoneRows.length * pillRowH + (zoneRows.length - 1) * pillRowGap
      : 0;
  const extraHasilH =
    hasilRows.length > 0
      ? 10 + hasilRows.length * pillRowH + (hasilRows.length - 1) * pillRowGap
      : 0;
  const extraStepsH =
    stepRows.length > 0
      ? 10 + stepRows.length * pillRowH + (stepRows.length - 1) * pillRowGap
      : 0;
  const extraSisaH =
    sisaRows.length > 0
      ? 10 + sisaRows.length * pillRowH + (sisaRows.length - 1) * pillRowGap
      : 0;
  const extraSugH = hasSuggestion ? 10 + pillRowH : 0;

  const headerH = markerSummary
    ? 166 + extraZonesH + extraHasilH + extraStepsH + extraSisaH + extraSugH
    : 52;
  const labelH = 26;
  const padBottom = 32;

  const canvasH = headerH + labelH + 14 + Math.ceil(maxHcm * pxPerCm) + padBottom;
  const sheetRowStartX = hasZones
    ? Math.max(
        padX,
        Math.round((canvasW - (totalSheetsRowW + rightZoneAnnotW)) / 2)
      )
    : markerSummary
      ? Math.max(padX, Math.round((canvasW - totalSheetsRowW) / 2))
      : padX;

  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Gagal membuat canvas pratinjau.');
  }

  // Workspace background
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(0, 0, canvasW, canvasH);

  // Top summary header
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvasW, headerH);
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, headerH - 0.5);
  ctx.lineTo(canvasW, headerH - 0.5);
  ctx.stroke();

  const mirrorNote = config.mirrorExport ? ' • Mirror Aktif' : '';
  if (markerSummary) {
    const innerW = canvasW - padX * 2;
    // Baris 1: Judul Layout + Badge Mode + Lebar Kain
    const titleText = (customLayoutName || 'Pola Potong Kaos').trim();
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 20px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(titleText, padX, 26);

    const titleW = ctx.measureText(titleText).width;
    const badgeX = padX + titleW + 14;
    const badgeText = `${markerSummary.batchLabel}  •  POLA POTONG (${markerSummary.tubularMode ? 'KAIN TUBULAR' : 'KAIN FINISH'})`;
    ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
    const badgeW = ctx.measureText(badgeText).width + 18;
    ctx.fillStyle = '#4f46e5';
    ctx.beginPath();
    ctx.roundRect(badgeX, 14, badgeW, 24, 6);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(badgeText, badgeX + 9, 26);

    ctx.fillStyle = '#334155';
    ctx.font = 'bold 15px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(
      `Lebar Kain: ${config.rollWidthCm} cm${mirrorNote}`,
      canvasW - padX,
      26
    );
    ctx.textAlign = 'left';

    // Baris 2: 6 Kartu Statistik besar & mudah dibaca
    const cards: Array<{
      label: string;
      value: string;
      sub?: string;
      valueColor?: string;
      bg?: string;
      border?: string;
    }> = [
      {
        label: 'PANJANG / GELARAN',
        value: `${result.totalLengthCm.toFixed(1)} cm`,
        sub: `(${result.totalLengthMeter.toFixed(2)} m)`,
      },
      {
        label: 'TOTAL POLA',
        value: `${result.totalItemsPlaced} pcs`,
        sub: `${sheets.length} Kanvas`,
      },
      {
        label: 'EFISIENSI AREA',
        value: `${result.efficiencyPercent.toFixed(1)}%`,
        valueColor: result.efficiencyPercent >= 75 ? '#059669' : '#0f172a',
        bg: '#ecfdf5',
        border: '#a7f3d0',
      },
      {
        label: 'TUMPUKAN',
        value: markerSummary.tubularMode
          ? `${markerSummary.stacks} gelaran`
          : `${markerSummary.stacks} lapis`,
        sub: markerSummary.tubularMode
          ? `${markerSummary.fabricLayers} lapis`
          : undefined,
        valueColor: '#312e81',
        bg: '#eef2ff',
        border: '#c7d2fe',
      },
      {
        label: 'TOTAL KAIN',
        value: `${markerSummary.totalFabricMeter.toFixed(2)} m`,
        valueColor: '#312e81',
        bg: '#eef2ff',
        border: '#c7d2fe',
      },
      {
        label: 'HASIL / LEBIH',
        value: markerSummary.producedSummary || '-',
        valueColor: '#047857',
        bg: '#ecfdf5',
        border: '#a7f3d0',
      },
    ];

    const cardGap = 10;
    const cardW = (innerW - cardGap * (cards.length - 1)) / cards.length;
    const cardY = 48;
    const cardH = 68;

    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const cx = padX + i * (cardW + cardGap);
      ctx.fillStyle = c.bg || '#f8fafc';
      ctx.strokeStyle = c.border || '#e2e8f0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(cx, cardY, cardW, cardH, 8);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#64748b';
      ctx.font = 'bold 10px ui-sans-serif, system-ui, sans-serif';
      ctx.textBaseline = 'top';
      ctx.fillText(c.label, cx + 12, cardY + 10);

      ctx.fillStyle = c.valueColor || '#0f172a';
      ctx.font = 'bold 18px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(c.value, cx + 12, cardY + 26, cardW - 22);

      if (c.sub) {
        ctx.fillStyle = '#64748b';
        ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
        ctx.fillText(c.sub, cx + 12, cardY + 49, cardW - 22);
      }
    }

    // Baris 3: Strip detail Target & Isi 1 gelaran
    const stripY = 126;
    const stripH = 30;
    ctx.fillStyle = '#eef2ff';
    ctx.strokeStyle = '#c7d2fe';
    ctx.beginPath();
    ctx.roundRect(padX, stripY, innerW, stripH, 6);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#312e81';
    ctx.font = '600 13px ui-sans-serif, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const detailLine = `Target: ${markerSummary.targetSummary}   •   Isi 1 gelaran: ${markerSummary.batchDetail}`;
    ctx.fillText(detailLine, padX + 12, stripY + stripH / 2, innerW - 24);

    // Baris 4: Pill daftar Zona Bertingkat (amber-orange, sama seperti preview)
    let curHeaderY = stripY + stripH;
    if (zoneRows.length > 0) {
      curHeaderY += 10;
      ctx.font = zonePillFont;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      for (const row of zoneRows) {
        for (const pill of row) {
          const px = padX + pill.x;
          ctx.fillStyle = '#fffbeb';
          ctx.strokeStyle = '#f59e0b';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(px, curHeaderY, pill.w, pillRowH, 6);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = '#78350f';
          ctx.fillText(pill.text, px + 10, curHeaderY + pillRowH / 2, pill.w - 16);
        }
        curHeaderY += pillRowH + pillRowGap;
      }
      curHeaderY -= pillRowGap;
    }

    // Baris 4b: Pill Hasil Jadi per warna & ukuran (indigo)
    if (hasilRows.length > 0) {
      curHeaderY += 10;
      ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = '#3730a3';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText('Hasil Jadi:', padX, curHeaderY + pillRowH / 2);

      ctx.font = stepPillFont;
      for (const row of hasilRows) {
        for (const pill of row) {
          const px = padX + pill.x;
          ctx.fillStyle = '#eef2ff';
          ctx.strokeStyle = '#a5b4fc';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(px, curHeaderY, pill.w, pillRowH, 6);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = '#3730a3';
          ctx.fillText(pill.text, px + 10, curHeaderY + pillRowH / 2, pill.w - 16);
        }
        curHeaderY += pillRowH + pillRowGap;
      }
      curHeaderY -= pillRowGap;
    }

    // Baris 5: Pill Urutan Gelar Tangga lengkap (emerald-hijau, sama seperti preview)
    if (stepRows.length > 0) {
      curHeaderY += 10;
      ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = '#065f46';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText('Urutan Gelar:', padX, curHeaderY + pillRowH / 2);

      ctx.font = stepPillFont;
      for (const row of stepRows) {
        for (const pill of row) {
          const px = padX + pill.x;
          ctx.fillStyle = '#ecfdf5';
          ctx.strokeStyle = '#6ee7b7';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(px, curHeaderY, pill.w, pillRowH, 6);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = '#065f46';
          ctx.fillText(pill.text, px + 10, curHeaderY + pillRowH / 2, pill.w - 16);
        }
        curHeaderY += pillRowH + pillRowGap;
      }
      curHeaderY -= pillRowGap;
    }

    // Baris 6: Pill Rincian Sisa Bagian (rose/amber agar langsung jelas bagian mana yang lebih)
    if (sisaRows.length > 0) {
      curHeaderY += 10;
      ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = '#9a3412';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText('Rincian Sisa:', padX, curHeaderY + pillRowH / 2);

      ctx.font = stepPillFont;
      for (const row of sisaRows) {
        for (const pill of row) {
          const px = padX + pill.x;
          ctx.fillStyle = '#fff7ed';
          ctx.strokeStyle = '#fdba74';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(px, curHeaderY, pill.w, pillRowH, 6);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = '#9a3412';
          ctx.fillText(pill.text, px + 10, curHeaderY + pillRowH / 2, pill.w - 16);
        }
        curHeaderY += pillRowH + pillRowGap;
      }
      curHeaderY -= pillRowGap;
    }

    // Baris 7: Pill Saran Optimasi 100% (biru, jika efisiensi < 100%)
    if (efficiencySuggestion) {
      curHeaderY += 10;
      ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = '#1d4ed8';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText('Saran 100%:', padX, curHeaderY + pillRowH / 2);

      const sugX = padX + 92;
      const sugW = Math.min(
        innerW - 92,
        Math.ceil(ctx.measureText(efficiencySuggestion).width) + 24
      );
      ctx.fillStyle = '#eff6ff';
      ctx.strokeStyle = '#93c5fd';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(sugX, curHeaderY, sugW, pillRowH, 6);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#1e40af';
      ctx.fillText(
        efficiencySuggestion,
        sugX + 10,
        curHeaderY + pillRowH / 2,
        sugW - 18
      );
    }
  } else {
    const summaryText = `Roll ${config.rollWidthCm} cm  •  Total Panjang: ${result.totalLengthCm.toFixed(1)} cm (${result.totalLengthMeter.toFixed(2)} m)  •  ${result.totalItemsPlaced} pcs (${sheets.length} Kanvas)  •  Efisiensi: ${result.efficiencyPercent.toFixed(1)}%${mirrorNote}`;
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 14px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(summaryText, padX, headerH / 2);
  }

  // Load item images once
  const itemMap = new Map(items.map((i) => [i.id, i]));
  const loadedImgs = new Map<string, HTMLImageElement>();
  await Promise.all(
    items.map(
      (item) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => {
            loadedImgs.set(item.id, img);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = item.objectUrl;
        })
    )
  );

  const marginPx = config.sideMarginCm * pxPerCm;
  const topMarginPx = config.topBottomMarginCm * pxPerCm;

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const s = sheets[sIdx];
    const sOriginX = sheetRowStartX + sIdx * (sheetW + sheetGapPx);
    const sOriginY = headerH + labelH + 10;
    const sH = Math.round(s.lengthCm * pxPerCm);

    // Label pill above each canvas
    const label = `Kanvas ${sIdx + 1} (${s.lengthCm.toFixed(1)} cm)`;
    ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
    const textW = ctx.measureText(label).width;
    const pillW = textW + 14;
    const pillH = 20;
    const pillY = sOriginY - pillH - 5;
    ctx.fillStyle = '#2563eb';
    ctx.fillRect(sOriginX, pillY, pillW, pillH);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, sOriginX + 7, pillY + pillH / 2);

    // Sheet drop shadow
    ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
    ctx.fillRect(sOriginX + 4, sOriginY + 4, sheetW, sH);

    // Sheet background
    ctx.save();
    ctx.beginPath();
    ctx.rect(sOriginX, sOriginY, sheetW, sH);
    ctx.clip();

    ctx.fillStyle = darkBg ? '#1e293b' : '#ffffff';
    ctx.fillRect(sOriginX, sOriginY, sheetW, sH);

    // Margin box
    ctx.save();
    ctx.strokeStyle = 'rgba(14, 165, 233, 0.55)';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(
      sOriginX + marginPx,
      sOriginY + topMarginPx,
      Math.max(0, sheetW - 2 * marginPx),
      Math.max(0, sH - 2 * topMarginPx)
    );
    ctx.restore();

    // Placed items
    ctx.save();
    if (config.mirrorExport) {
      ctx.translate(sOriginX + sheetW, 0);
      ctx.scale(-1, 1);
      ctx.translate(-sOriginX, 0);
    }

    for (const placed of result.placedItems) {
      if ((placed.sheetIndex ?? 0) !== s.sheetIndex) continue;
      const item = itemMap.get(placed.itemId);
      if (!item) continue;

      const x = sOriginX + placed.xCm * pxPerCm;
      const y = sOriginY + placed.yCm * pxPerCm;
      const w = placed.wCm * pxPerCm;
      const h = placed.hCm * pxPerCm;
      const rot = placed.rotationDeg ?? (placed.rotated ? 90 : 0);
      const img = loadedImgs.get(placed.itemId);

      if (img) {
        ctx.save();
        if (rot % 90 !== 0 && placed.origWCm && placed.origHCm) {
          const cx = x + (placed.centerOffsetXCm ?? placed.wCm / 2) * pxPerCm;
          const cy = y + (placed.centerOffsetYCm ?? placed.hCm / 2) * pxPerCm;
          const ow = placed.origWCm * pxPerCm;
          const oh = placed.origHCm * pxPerCm;
          ctx.translate(cx, cy);
          ctx.rotate((rot * Math.PI) / 180);
          ctx.drawImage(img, -ow / 2, -oh / 2, ow, oh);
        } else if (rot === 90) {
          ctx.translate(x + w, y);
          ctx.rotate(Math.PI / 2);
          ctx.drawImage(img, 0, 0, h, w);
        } else if (rot === 180) {
          ctx.translate(x + w, y + h);
          ctx.rotate(Math.PI);
          ctx.drawImage(img, 0, 0, w, h);
        } else if (rot === 270) {
          ctx.translate(x, y + h);
          ctx.rotate(-Math.PI / 2);
          ctx.drawImage(img, 0, 0, h, w);
        } else {
          ctx.drawImage(img, x, y, w, h);
        }
        ctx.restore();
      }

      if (config.showCutMarks) {
        ctx.save();
        ctx.strokeStyle = 'rgba(30, 41, 59, 0.75)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
      }
    }
    ctx.restore();
    ctx.restore();

    // Sheet outer border
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 1;
    ctx.strokeRect(sOriginX, sOriginY, sheetW, sH);

    // Overlay garis batas & label Zona Bertingkat (sama seperti preview live)
    if (hasZones && sIdx === 0) {
      for (const z of zones) {
        const y0 = sOriginY + z.yStartCm * pxPerCm;
        const y1 = sOriginY + z.yEndCm * pxPerCm;

        // Garis putus-putus oranye pemisah zona di dalam kanvas
        ctx.save();
        ctx.strokeStyle = '#ea580c';
        ctx.lineWidth = 2;
        ctx.setLineDash([7, 4]);
        if (z.zoneIndex > 1) {
          ctx.beginPath();
          ctx.moveTo(sOriginX, y0);
          ctx.lineTo(sOriginX + sheetW, y0);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.moveTo(sOriginX, y1);
        ctx.lineTo(sOriginX + sheetW, y1);
        ctx.stroke();
        ctx.restore();

        // Bracket vertikal oranye di sisi kanan kanvas
        const bx = sOriginX + sheetW + 10;
        const tick = 7;
        ctx.save();
        ctx.strokeStyle = '#ea580c';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(bx - tick, y0 + 1);
        ctx.lineTo(bx, y0 + 1);
        ctx.lineTo(bx, y1 - 1);
        ctx.lineTo(bx - tick, y1 - 1);
        ctx.stroke();

        // Pill label oranye di tengah bracket kanan
        const midY = (y0 + y1) / 2;
        const zoneBadgeText = `ZONA ${z.zoneIndex} · ${z.lengthCm.toFixed(1)} cm (${z.yStartCm.toFixed(1)}–${z.yEndCm.toFixed(1)} cm) · ${z.stacks} gelaran (${z.fabricLayers} lapis) · ${z.label} · ${z.efficiencyPercent.toFixed(1)}%`;
        ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
        const pillMaxW = Math.max(200, canvasW - (bx + 12) - padX);
        const pillW = Math.min(pillMaxW, Math.ceil(ctx.measureText(zoneBadgeText).width) + 18);
        const pillH = 24;
        const pillX = bx + 10;
        const pillY = Math.max(sOriginY, Math.min(sOriginY + sH - pillH, midY - pillH / 2));

        ctx.fillStyle = '#c2410c';
        ctx.beginPath();
        ctx.roundRect(pillX, pillY, pillW, pillH, 5);
        ctx.fill();

        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(zoneBadgeText, pillX + 9, pillY + pillH / 2, pillW - 18);
        ctx.restore();
      }
    }
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Gagal membuat gambar pratinjau PNG.'));
    }, 'image/png');
  });

  const trimmedLayoutName = customLayoutName?.trim() ?? '';
  const cleanLayoutFileName = trimmedLayoutName.replace(/[\\/:*?"<>|]+/g, '_');
  const safeName = (config.clientName.trim() || 'gangsheet')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .toLowerCase();
  triggerDownload(
    blob,
    cleanLayoutFileName
      ? `${cleanLayoutFileName}.png`
      : `${safeName}_preview_${config.rollWidthCm}cm_${sheets.length}hal.png`
  );
}

/**
 * Exports layout metadata JSON (`namaLayout`, `ukuran`, `catatan`)
 * using `<namaLayout>.json` as the download filename.
 */
export function exportLayoutMetadataJson(
  namaLayout: string,
  totalLengthCm: number,
  catatan: string
): void {
  const trimmedName = namaLayout.trim();
  if (!trimmedName) {
    throw new Error('Nama Layout wajib diisi sebelum download JSON.');
  }
  const cleanFileName = trimmedName.replace(/[\\/:*?"<>|]+/g, '_');
  const payload = {
    namaLayout: trimmedName,
    ukuran: Number(totalLengthCm.toFixed(1)),
    catatan: catatan.trim(),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  triggerDownload(blob, `${cleanFileName}.json`);
}
