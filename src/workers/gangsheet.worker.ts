import { computeTrimBoundingBox } from '@/lib/autoTrim';
import { packGangSheet } from '@/lib/maxrects';
import { GangSheetConfig, PackableItem, TrimBox } from '@/types/gangsheet';

export type WorkerRequest =
  | {
      type: 'AUTO_TRIM';
      requestId: string;
      file: File;
      alphaThreshold?: number;
    }
  | {
      type: 'PACK';
      requestId: string;
      items: PackableItem[];
      config: GangSheetConfig;
    };

export type WorkerResponse =
  | {
      type: 'AUTO_TRIM_RESULT';
      requestId: string;
      originalPx: { w: number; h: number };
      trimmedPx: { w: number; h: number };
      trimBox: TrimBox;
      trimmedBlob: Blob;
    }
  | {
      type: 'PACK_RESULT';
      requestId: string;
      result: ReturnType<typeof packGangSheet>;
    }
  | {
      type: 'ERROR';
      requestId: string;
      message: string;
    };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  try {
    if (msg.type === 'PACK') {
      const result = packGangSheet(msg.items, msg.config);
      const response: WorkerResponse = {
        type: 'PACK_RESULT',
        requestId: msg.requestId,
        result,
      };
      self.postMessage(response);
      return;
    }

    if (msg.type === 'AUTO_TRIM') {
      if (typeof OffscreenCanvas === 'undefined') {
        throw new Error('OFFSCREEN_CANVAS_UNSUPPORTED');
      }

      const bitmap = await createImageBitmap(msg.file);
      const origW = bitmap.width;
      const origH = bitmap.height;

      const canvas = new OffscreenCanvas(origW, origH);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        bitmap.close();
        throw new Error('Gagal membuat OffscreenCanvas 2D context.');
      }

      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();

      const imageData = ctx.getImageData(0, 0, origW, origH);
      const box = computeTrimBoundingBox(
        imageData.data,
        origW,
        origH,
        msg.alphaThreshold ?? 10
      );

      const trimBox: TrimBox = box ?? {
        minX: 0,
        minY: 0,
        maxX: origW - 1,
        maxY: origH - 1,
      };

      const trimmedW = trimBox.maxX - trimBox.minX + 1;
      const trimmedH = trimBox.maxY - trimBox.minY + 1;

      const outCanvas = new OffscreenCanvas(trimmedW, trimmedH);
      const outCtx = outCanvas.getContext('2d');
      if (!outCtx) {
        throw new Error('Gagal membuat output OffscreenCanvas.');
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

      const trimmedBlob = await outCanvas.convertToBlob({ type: 'image/png' });

      const response: WorkerResponse = {
        type: 'AUTO_TRIM_RESULT',
        requestId: msg.requestId,
        originalPx: { w: origW, h: origH },
        trimmedPx: { w: trimmedW, h: trimmedH },
        trimBox,
        trimmedBlob,
      };
      self.postMessage(response);
    }
  } catch (err) {
    const response: WorkerResponse = {
      type: 'ERROR',
      requestId: msg.requestId,
      message: err instanceof Error ? err.message : 'Worker error',
    };
    self.postMessage(response);
  }
};
