'use client';

import { useCallback, useEffect, useRef } from 'react';
import { autoTrimPngMainThread, AutoTrimOutput } from '@/lib/autoTrim';
import { packGangSheetMulti } from '@/lib/multiSheetPacker';
import { extractSimplePolygonCm } from '@/lib/polygonContour';
import {
  GangSheetConfig,
  PackableItem,
  PackingResult,
  UltraSearchProfile,
  UltraStrategyKind,
} from '@/types/gangsheet';
import type { WorkerRequest, WorkerResponse } from '@/workers/gangsheet.worker';

interface PendingPromise<T> {
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

const TOURNAMENT_STRATEGIES: UltraStrategyKind[] = [
  'balanced-upright',
  'diagonal-search',
  'two-col-interlock',
  'free-sa-compact',
  'small-first-jostle',
  'random-explore',
];

export function useGangSheetWorker() {
  const poolRef = useRef<Worker[]>([]);
  const pendingRef = useRef<Map<string, PendingPromise<unknown>>>(new Map());

  const createManagedWorker = useCallback(() => {
    const worker = new Worker(
      new URL('../workers/gangsheet.worker.ts', import.meta.url),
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

    return worker;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof Worker === 'undefined') {
      return;
    }

    // Start with 1 primary worker immediately; additional tournament workers spin up lazily on Ultra pack
    poolRef.current = [createManagedWorker()];

    const pendingMap = pendingRef.current;
    return () => {
      for (const w of poolRef.current) {
        w.terminate();
      }
      poolRef.current = [];
      pendingMap.clear();
    };
  }, [createManagedWorker]);

  const trimFile = useCallback(async (file: File): Promise<AutoTrimOutput> => {
    const worker = poolRef.current[0];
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

  const runOnWorker = useCallback(
    (
      worker: Worker,
      items: PackableItem[],
      config: GangSheetConfig,
      profile?: UltraSearchProfile,
    ) => {
      const requestId = `pack_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      return new Promise<{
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
          profile,
        };
        worker.postMessage(req);
      });
    },
    [],
  );

  const packItems = useCallback(
    async (
      items: PackableItem[],
      config: GangSheetConfig,
    ): Promise<PackingResult> => {
      if (poolRef.current.length === 0) {
        return packGangSheetMulti(items, config);
      }

      const wallStart = performance.now();

      // Ultra mode with >1 items: try native Rust `sparrow` solver first (state-of-the-art polygon
      // overlap-separation + continuous compaction), falling back cleanly to 4-worker JS tournament.
      const totalPieces = items.reduce((s, i) => s + Math.max(0, i.qty), 0);
      const hasObstacles = Boolean(config.obstacles && config.obstacles.length > 0);
      if (
        config.packingMode === 'ultra' &&
        totalPieces > 1 &&
        !hasObstacles &&
        (!config.maxSheetLengthCm || config.maxSheetLengthCm <= 0)
      ) {
        try {
          const sparrowItems = items.map((it) => ({
            id: it.id,
            fileName: it.fileName,
            wCm: it.wCm,
            hCm: it.hCm,
            qty: it.qty,
            lockOrientation: it.lockOrientation,
            manualRotationDeg: it.manualRotationDeg,
            polygon: extractSimplePolygonCm(it.alphaMask, it.wCm, it.hCm),
          }));
          const resp = await fetch('/api/pack-sparrow', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              items: sparrowItems,
              config,
              timeLimitSec: totalPieces <= 40 ? 15 : 20,
            }),
          });
          if (resp.ok) {
            const data = (await resp.json()) as { result?: PackingResult };
            if (data.result && data.result.placedItems.length > 0) {
              return {
                ...data.result,
                computeTimeMs: Math.round(performance.now() - wallStart),
              };
            }
          }
        } catch (err) {
          console.warn('Sparrow unavailable, falling back to JS worker tournament:', err);
        }
      }

      if (config.packingMode === 'ultra' && totalPieces > 1) {
        const hwCores =
          typeof navigator !== 'undefined' && navigator.hardwareConcurrency
            ? navigator.hardwareConcurrency
            : 4;
        const targetWorkers = Math.min(
          4,
          TOURNAMENT_STRATEGIES.length,
          Math.max(2, hwCores - 1),
        );

        while (poolRef.current.length < targetWorkers) {
          poolRef.current.push(createManagedWorker());
        }

        const workerBudgetMs = totalPieces <= 80 ? 7000 : 6000;
        const jobs = TOURNAMENT_STRATEGIES.slice(0, targetWorkers).map(
          (strategy, idx) => {
            const profile: UltraSearchProfile = {
              seedIndex: idx + 1,
              strategy,
              budgetMs: workerBudgetMs,
            };
            return runOnWorker(poolRef.current[idx], items, config, profile);
          },
        );

        const settled = await Promise.allSettled(jobs);
        let winner: PackingResult | null = null;

        for (const s of settled) {
          if (s.status !== 'fulfilled') continue;
          const res = s.value.result;
          const isStale =
            res.sheets === undefined ||
            s.value.packingMode !== config.packingMode ||
            (config.maxSheetLengthCm > 0 &&
              res.totalLengthCm > config.maxSheetLengthCm + 1e-3 &&
              res.sheets.length <= 1);
          if (isStale) continue;

          if (
            winner === null ||
            res.totalItemsPlaced > winner.totalItemsPlaced ||
            (res.totalItemsPlaced === winner.totalItemsPlaced &&
              res.totalLengthCm < winner.totalLengthCm - 0.001) ||
            (res.totalItemsPlaced === winner.totalItemsPlaced &&
              Math.abs(res.totalLengthCm - winner.totalLengthCm) <= 0.001 &&
              res.efficiencyPercent > winner.efficiencyPercent)
          ) {
            winner = res;
          }
        }

        if (winner) {
          return {
            ...winner,
            computeTimeMs: Math.round(performance.now() - wallStart),
          };
        }
        return packGangSheetMulti(items, config);
      }

      const res = await runOnWorker(poolRef.current[0], items, config);
      const isStaleWorker =
        res.result.sheets === undefined ||
        res.packingMode !== config.packingMode ||
        (config.maxSheetLengthCm > 0 &&
          res.result.totalLengthCm > config.maxSheetLengthCm + 1e-3 &&
          res.result.sheets.length <= 1);
      if (isStaleWorker) {
        return packGangSheetMulti(items, config);
      }
      return res.result;
    },
    [createManagedWorker, runOnWorker],
  );

  return { trimFile, packItems };
}
