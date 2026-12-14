'use client';

import { useCallback, useEffect, useRef } from 'react';
import { autoTrimPngMainThread, AutoTrimOutput } from '@/lib/autoTrim';
import { packGangSheetMulti } from '@/lib/multiSheetPacker';
import {
  GangSheetConfig,
  PackableItem,
  PackingResult,
} from '@/types/gangsheet';
import type { WorkerRequest, WorkerResponse } from '@/workers/gangsheet.worker';

interface PendingPromise<T> {
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

export function useGangSheetWorker() {
  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef<Map<string, PendingPromise<unknown>>>(new Map());

  useEffect(() => {
    if (typeof window === 'undefined' || typeof Worker === 'undefined') {
      return;
    }

    const worker = new Worker(
      new URL('../workers/gangsheet.worker.ts', import.meta.url)
    );

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const pending = pendingRef.current.get(msg.requestId);
      if (!pending) return;
      pendingRef.current.delete(msg.requestId);

      if (msg.type === 'ERROR') {
        pending.reject(new Error(msg.message));
      } else if (msg.type === 'AUTO_TRIM_RESULT') {
        if (!msg.alphaMask) {
          pending.reject(new Error('STALE_WORKER'));
          return;
        }
        pending.resolve({
          originalPx: msg.originalPx,
          trimmedPx: msg.trimmedPx,
          trimBox: msg.trimBox,
          trimmedBlob: msg.trimmedBlob,
          alphaMask: msg.alphaMask,
        });
      } else if (msg.type === 'PACK_RESULT') {
        pending.resolve({
          packingMode: msg.packingMode,
          result: msg.result,
        });
      }
    };

    worker.onerror = (err) => {
      console.error('GangSheet Worker error:', err);
    };

    workerRef.current = worker;

    const pendingMap = pendingRef.current;
    return () => {
      worker.terminate();
      workerRef.current = null;
      pendingMap.clear();
    };
  }, []);

  const trimFile = useCallback(async (file: File): Promise<AutoTrimOutput> => {
    const worker = workerRef.current;
    if (!worker || typeof OffscreenCanvas === 'undefined') {
      return autoTrimPngMainThread(file, 10);
    }

    const requestId = `trim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      return await new Promise<AutoTrimOutput>((resolve, reject) => {
        pendingRef.current.set(requestId, {
          resolve: resolve as (v: unknown) => void,
          reject,
        });
        const req: WorkerRequest = {
          type: 'AUTO_TRIM',
          requestId,
          file,
          alphaThreshold: 10,
        };
        worker.postMessage(req);
      });
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message === 'OFFSCREEN_CANVAS_UNSUPPORTED' ||
          err.message === 'STALE_WORKER')
      ) {
        return autoTrimPngMainThread(file, 10);
      }
      throw err;
    }
  }, []);

  const packItems = useCallback(
    async (
      items: PackableItem[],
      config: GangSheetConfig
    ): Promise<PackingResult> => {
      const worker = workerRef.current;
      if (!worker) {
        return packGangSheetMulti(items, config);
      }

      const requestId = `pack_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await new Promise<{
        packingMode?: GangSheetConfig['packingMode'];
        result: PackingResult;
      }>((resolve, reject) => {
        pendingRef.current.set(requestId, {
          resolve: resolve as (v: unknown) => void,
          reject,
        });
        const req: WorkerRequest = {
          type: 'PACK',
          requestId,
          items,
          config,
        };
        worker.postMessage(req);
      });

      // Fallback if an outdated HMR worker ignored packingMode or multi-sheet splitting
      const isStaleWorker =
        res.result.sheets === undefined ||
        (config.packingMode === 'shape' && res.packingMode !== 'shape') ||
        (config.maxSheetLengthCm > 0 &&
          res.result.totalLengthCm > config.maxSheetLengthCm + 1e-3 &&
          res.result.sheets.length <= 1);
      if (isStaleWorker) {
        return packGangSheetMulti(items, config);
      }
      return res.result;
    },
    []
  );

  return { trimFile, packItems };
}
