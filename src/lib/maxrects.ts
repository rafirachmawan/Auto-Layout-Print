import {
  GangSheetConfig,
  PackableItem,
  PackingResult,
  PlacedItem,
  RotationDeg,
} from '@/types/gangsheet';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const EPS = 1e-6;
const STRIP_MAX_HEIGHT = 100000; // 1000 meters virtual strip height

function isContainedIn(a: Rect, b: Rect): boolean {
  return (
    a.x >= b.x - EPS &&
    a.y >= b.y - EPS &&
    a.x + a.w <= b.x + b.w + EPS &&
    a.y + a.h <= b.y + b.h + EPS
  );
}

/**
 * 2D Strip Packing using MaxRects (Best Top-Left / Best Short Side Fit)
 * with Longest Side First sorting.
 */
export function packGangSheet(
  items: PackableItem[],
  config: GangSheetConfig
): PackingResult {
  const startTime = performance.now();

  const printableW = config.rollWidthCm - 2 * config.sideMarginCm;
  const gap = Math.max(0, config.gapCm);

  if (printableW <= EPS || items.length === 0) {
    return {
      placedItems: [],
      unplacedItemIds: items.map((i) => i.id),
      totalItemsPlaced: 0,
      totalLengthCm: 0,
      totalLengthMeter: 0,
      efficiencyPercent: 0,
      estimatedPrice: 0,
      computeTimeMs: Math.round(performance.now() - startTime),
    };
  }

  interface Job {
    instanceId: string;
    itemId: string;
    fileName: string;
    wCm: number;
    hCm: number;
    canRotate: boolean;
    baseRotationDeg: RotationDeg;
  }

  const jobs: Job[] = [];
  const unplacedSet = new Set<string>();

  for (const item of items) {
    if (item.wCm <= 0 || item.hCm <= 0 || item.qty <= 0) continue;

    const manualRot: RotationDeg = item.manualRotationDeg ?? 0;
    const manualSwaps = manualRot === 90 || manualRot === 270;
    const effW = manualSwaps ? item.hCm : item.wCm;
    const effH = manualSwaps ? item.wCm : item.hCm;

    // If user explicitly set a manual rotation (90/180/270), honor it strictly
    const canRotate =
      manualRot === 0 && config.allowRotation && !item.lockOrientation;
    const fitsNormal = effW <= printableW + EPS;
    const fitsRotated = canRotate && effH <= printableW + EPS;

    if (!fitsNormal && !fitsRotated) {
      unplacedSet.add(item.id);
      continue;
    }

    for (let q = 0; q < item.qty; q++) {
      jobs.push({
        instanceId: `${item.id}_${q + 1}`,
        itemId: item.id,
        fileName: item.fileName,
        wCm: effW,
        hCm: effH,
        canRotate,
        baseRotationDeg: manualRot,
      });
    }
  }

  // Sort Longest Side First (then area descending, then itemId for determinism)
  jobs.sort((a, b) => {
    const maxA = Math.max(a.wCm, a.hCm);
    const maxB = Math.max(b.wCm, b.hCm);
    if (Math.abs(maxB - maxA) > EPS) return maxB - maxA;

    const areaA = a.wCm * a.hCm;
    const areaB = b.wCm * b.hCm;
    if (Math.abs(areaB - areaA) > EPS) return areaB - areaA;

    return a.itemId.localeCompare(b.itemId);
  });

  // Strip width includes one trailing gap so rightmost item doesn't waste gap space
  const stripW = printableW + gap;
  let freeRects: Rect[] = [{ x: 0, y: 0, w: stripW, h: STRIP_MAX_HEIGHT }];

  const placedItems: PlacedItem[] = [];
  let maxContentY = 0;
  let totalArtworkArea = 0;

  for (const job of jobs) {
    const pwNormal = job.wCm + gap;
    const phNormal = job.hCm + gap;
    const pwRot = job.hCm + gap;
    const phRot = job.wCm + gap;

    let bestScoreY = Infinity;
    let bestShortSideFit = Infinity;
    let bestScoreX = Infinity;
    let bestNode: Rect | null = null;
    let bestRotated = false;
    let bestArtworkW = job.wCm;
    let bestArtworkH = job.hCm;

    for (const free of freeRects) {
      // Evaluate normal orientation (W, H)
      if (pwNormal <= free.w + EPS && phNormal <= free.h + EPS) {
        const leftoverH = free.w - pwNormal;
        const leftoverV = free.h - phNormal;
        const shortSideFit = Math.min(leftoverH, leftoverV);

        const isBetter =
          free.y < bestScoreY - 0.01 ||
          (Math.abs(free.y - bestScoreY) <= 0.01 &&
            (shortSideFit < bestShortSideFit - 0.01 ||
              (Math.abs(shortSideFit - bestShortSideFit) <= 0.01 &&
                free.x < bestScoreX - 0.01)));

        if (isBetter) {
          bestScoreY = free.y;
          bestShortSideFit = shortSideFit;
          bestScoreX = free.x;
          bestNode = { x: free.x, y: free.y, w: pwNormal, h: phNormal };
          bestRotated = false;
          bestArtworkW = job.wCm;
          bestArtworkH = job.hCm;
        }
      }

      // Evaluate rotated 90° orientation (H, W)
      if (
        job.canRotate &&
        Math.abs(job.wCm - job.hCm) > EPS &&
        pwRot <= free.w + EPS &&
        phRot <= free.h + EPS
      ) {
        const leftoverH = free.w - pwRot;
        const leftoverV = free.h - phRot;
        const shortSideFit = Math.min(leftoverH, leftoverV);

        const isBetter =
          free.y < bestScoreY - 0.01 ||
          (Math.abs(free.y - bestScoreY) <= 0.01 &&
            (shortSideFit < bestShortSideFit - 0.01 ||
              (Math.abs(shortSideFit - bestShortSideFit) <= 0.01 &&
                free.x < bestScoreX - 0.01)));

        if (isBetter) {
          bestScoreY = free.y;
          bestShortSideFit = shortSideFit;
          bestScoreX = free.x;
          bestNode = { x: free.x, y: free.y, w: pwRot, h: phRot };
          bestRotated = true;
          bestArtworkW = job.hCm;
          bestArtworkH = job.wCm;
        }
      }
    }

    if (!bestNode) {
      unplacedSet.add(job.itemId);
      continue;
    }

    const finalRot: RotationDeg = bestRotated ? 90 : job.baseRotationDeg;
    placedItems.push({
      instanceId: job.instanceId,
      itemId: job.itemId,
      fileName: job.fileName,
      xCm: Number((config.sideMarginCm + bestNode.x).toFixed(3)),
      yCm: Number((config.topBottomMarginCm + bestNode.y).toFixed(3)),
      wCm: Number(bestArtworkW.toFixed(3)),
      hCm: Number(bestArtworkH.toFixed(3)),
      rotated: finalRot === 90 || finalRot === 270,
      rotationDeg: finalRot,
    });

    maxContentY = Math.max(maxContentY, bestNode.y + bestArtworkH);
    totalArtworkArea += bestArtworkW * bestArtworkH;

    // Split intersecting freeRects
    const nextFreeRects: Rect[] = [];
    for (const free of freeRects) {
      // Check intersection
      if (
        bestNode.x >= free.x + free.w - EPS ||
        bestNode.x + bestNode.w <= free.x + EPS ||
        bestNode.y >= free.y + free.h - EPS ||
        bestNode.y + bestNode.h <= free.y + EPS
      ) {
        nextFreeRects.push(free);
        continue;
      }

      // Top split
      if (bestNode.y > free.y + EPS) {
        nextFreeRects.push({
          x: free.x,
          y: free.y,
          w: free.w,
          h: bestNode.y - free.y,
        });
      }
      // Bottom split
      if (bestNode.y + bestNode.h < free.y + free.h - EPS) {
        nextFreeRects.push({
          x: free.x,
          y: bestNode.y + bestNode.h,
          w: free.w,
          h: free.y + free.h - (bestNode.y + bestNode.h),
        });
      }
      // Left split
      if (bestNode.x > free.x + EPS) {
        nextFreeRects.push({
          x: free.x,
          y: free.y,
          w: bestNode.x - free.x,
          h: free.h,
        });
      }
      // Right split
      if (bestNode.x + bestNode.w < free.x + free.w - EPS) {
        nextFreeRects.push({
          x: bestNode.x + bestNode.w,
          y: free.y,
          w: free.x + free.w - (bestNode.x + bestNode.w),
          h: free.h,
        });
      }
    }

    // Prune redundant contained rectangles
    const pruned: Rect[] = [];
    for (let i = 0; i < nextFreeRects.length; i++) {
      const rA = nextFreeRects[i];
      if (rA.w <= EPS || rA.h <= EPS) continue;
      let contained = false;
      for (let j = 0; j < nextFreeRects.length; j++) {
        if (i === j) continue;
        if (isContainedIn(rA, nextFreeRects[j])) {
          contained = true;
          break;
        }
      }
      if (!contained) {
        pruned.push(rA);
      }
    }
    freeRects = pruned;
  }

  const totalLengthCm =
    placedItems.length > 0
      ? Number((config.topBottomMarginCm * 2 + maxContentY).toFixed(2))
      : 0;
  const totalLengthMeter = Number((totalLengthCm / 100).toFixed(2));

  const totalFilmArea = config.rollWidthCm * totalLengthCm;
  const efficiencyPercent =
    totalFilmArea > 0
      ? Number(
          Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1)
        )
      : 0;

  const estimatedPrice = Math.round(totalLengthMeter * (config.pricePerMeter || 0));

  return {
    placedItems,
    unplacedItemIds: Array.from(unplacedSet),
    totalItemsPlaced: placedItems.length,
    totalLengthCm,
    totalLengthMeter,
    efficiencyPercent,
    estimatedPrice,
    computeTimeMs: Math.round(performance.now() - startTime),
  };
}
