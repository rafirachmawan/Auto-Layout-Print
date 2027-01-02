import fs from "node:fs";
import { PNG } from "pngjs";
import { computeAlphaMask, computeTrimBoundingBox } from "../../src/lib/autoTrim";
import { extractSimplePolygonCm } from "../../src/lib/polygonContour";
import { AgentError } from "./errors";
import type { PackItem, RenderedPart } from "./types";

/**
 * Menyiapkan item layout dari PNG hasil render CorelDRAW.
 * Aturan identik dengan aplikasi print:
 * - lebar = WidthCm dari CDR, dibulatkan 1 desimal (min 0.5)
 * - tinggi = lebar x rasio piksel hasil auto-trim (2 desimal)
 * - alpha mask: threshold 24, maxDim 256
 */
export function buildPackItem(
  part: RenderedPart,
  partIndex?: number,
  idDesignPola?: string,
): PackItem {
  const png = PNG.sync.read(fs.readFileSync(part.pngPath));
  const data = png.data as unknown as Uint8ClampedArray;

  const trimBox = computeTrimBoundingBox(data, png.width, png.height, 10);
  if (!trimBox) {
    throw new AgentError(
      "PART_EMPTY",
      `Bagian ${part.partId} (${part.size}) tidak memiliki area cetak yang terlihat.`,
    );
  }

  const trimmedW = trimBox.maxX - trimBox.minX + 1;
  const trimmedH = trimBox.maxY - trimBox.minY + 1;
  if (trimmedW <= 0 || trimmedH <= 0) {
    throw new AgentError(
      "PART_EMPTY",
      `Bagian ${part.partId} (${part.size}) memiliki dimensi tidak valid.`,
    );
  }

  const widthCm = Math.max(0.5, Number(part.widthCm.toFixed(3)));
  const heightCm = Number((widthCm * (trimmedH / trimmedW)).toFixed(2));

  const mask = computeAlphaMask(data, png.width, trimBox, 24, 256);
  const polygon = extractSimplePolygonCm(mask, widthCm, heightCm, {
    mode: "pattern",
  });

  return {
    id: `${part.size}_${part.pageIndex}_${part.partId}`,
    fileName:
      partIndex !== undefined
        ? `${part.size}_bagian${partIndex}.png`
        : `${part.size}_${part.partId}.png`,
    size: part.size,
    ...(idDesignPola ? { idDesignPola } : {}),
    ...(part.partLabel ? { partLabel: part.partLabel } : {}),
    partId: part.partId,
    ...(part.partQrId ? { removeSubStaticId: part.partQrId } : {}),
    wCm: widthCm,
    hCm: heightCm,
    polygon,
    alphaMask: mask,
  };
}
