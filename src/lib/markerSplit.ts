import { computeAlphaMask, computeTrimBoundingBox } from "@/lib/autoTrim";
import type { DesignItem } from "@/types/gangsheet";

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => {
      if (!b) reject(new Error("Gagal membuat PNG belah 2."));
      else resolve(b);
    }, "image/png");
  });
}

/**
 * Membelah 1 DesignItem secara vertikal di garis tengah menjadi 2 bagian (Kiri & Kanan),
 * lengkap dengan auto-trim, alphaMask, dan referensi cdrSource.clipHalf untuk export CDR.
 */
export async function splitDesignItemInHalf(
  item: DesignItem,
): Promise<[DesignItem, DesignItem]> {
  const img = await loadImageFromBlob(item.trimmedBlob);
  const srcW = img.naturalWidth || item.trimmedPx.w;
  const srcH = img.naturalHeight || item.trimmedPx.h;

  // Untuk pola CDR asli (vektor di-clip langsung di CorelDRAW) atau gambar sangat besar,
  // cukup gunakan resolusi preview maks 512 px agar belah-2 selesai < 20 ms & tidak pernah freeze browser!
  const maxDim = item.cdrSource ? 512 : 1200;
  const downScale = Math.min(1, maxDim / Math.max(1, srcW, srcH));
  const fullW = Math.max(8, Math.round(srcW * downScale));
  const fullH = Math.max(8, Math.round(srcH * downScale));
  const midX = Math.floor(fullW / 2);

  if (midX < 4 || fullW - midX < 4) {
    throw new Error(`Desain ${item.fileName} terlalu sempit untuk dibelah 2.`);
  }

  // Gambar ulang ke 1 canvas kerja ukuran kecil (jika di-downscale) agar crop kiri & kanan super cepat
  const workCanvas = document.createElement("canvas");
  workCanvas.width = fullW;
  workCanvas.height = fullH;
  const workCtx = workCanvas.getContext("2d");
  if (!workCtx) throw new Error("Canvas context tidak tersedia.");
  workCtx.drawImage(img, 0, 0, srcW, srcH, 0, 0, fullW, fullH);

  const buildHalf = async (
    side: "left" | "right",
    sx: number,
    sw: number,
  ): Promise<DesignItem> => {
    const rawCanvas = document.createElement("canvas");
    rawCanvas.width = sw;
    rawCanvas.height = fullH;
    const rawCtx = rawCanvas.getContext("2d");
    if (!rawCtx) throw new Error("Canvas context tidak tersedia.");
    rawCtx.drawImage(workCanvas, sx, 0, sw, fullH, 0, 0, sw, fullH);

    const imgData = rawCtx.getImageData(0, 0, sw, fullH);
    const trimBox = computeTrimBoundingBox(imgData.data, sw, fullH, 10) ?? {
      minX: 0,
      minY: 0,
      maxX: sw - 1,
      maxY: fullH - 1,
    };

    const tw = Math.max(1, trimBox.maxX - trimBox.minX + 1);
    const th = Math.max(1, trimBox.maxY - trimBox.minY + 1);

    const trimCanvas = document.createElement("canvas");
    trimCanvas.width = tw;
    trimCanvas.height = th;
    const trimCtx = trimCanvas.getContext("2d");
    if (!trimCtx) throw new Error("Canvas context tidak tersedia.");
    trimCtx.drawImage(rawCanvas, trimBox.minX, trimBox.minY, tw, th, 0, 0, tw, th);

    const trimmedBlob = await canvasToPngBlob(trimCanvas);
    const alphaMask = computeAlphaMask(imgData.data, sw, trimBox, 24, 256);

    const scaleX = item.targetCm.w / Math.max(1, fullW);
    const scaleY = item.targetCm.h / Math.max(1, fullH);
    const wCm = Math.max(0.5, Number((tw * scaleX).toFixed(3)));
    const hCm = Math.max(0.5, Number((th * scaleY).toFixed(3)));

    const suffix = side === "left" ? "Kiri" : "Kanan";
    const baseName = item.fileName.replace(/\.png$/i, "");

    return {
      ...item,
      id: `${item.id}__${side === "left" ? "L" : "R"}`,
      fileName: `${baseName}_(${suffix}).png`,
      originalPx: { w: sw, h: fullH },
      trimmedPx: { w: tw, h: th },
      trimBox,
      targetCm: { w: wCm, h: hCm },
      trimmedBlob,
      objectUrl: URL.createObjectURL(trimmedBlob),
      alphaMask,
      cdrSource: item.cdrSource
        ? { ...item.cdrSource, clipHalf: side }
        : undefined,
    };
  };

  const leftItem = await buildHalf("left", 0, midX);
  const rightItem = await buildHalf("right", midX, fullW - midX);
  return [leftItem, rightItem];
}
