import { packGangSheet } from '@/lib/maxrects';
import { packGangSheetTrueShape } from '@/lib/trueShapePacker';
import {
  GangSheetConfig,
  PackableItem,
  PackingResult,
  PlacedItem,
  SheetSummary,
  UltraSearchProfile,
} from '@/types/gangsheet';

const EPS = 1e-6;

/**
 * Packs items across one or more sheets when `config.maxSheetLengthCm > 0`,
 * ensuring no single sheet exceeds `maxSheetLengthCm` and no design is cut in half.
 */
export function packGangSheetMulti(
  items: PackableItem[],
  config: GangSheetConfig,
  profile?: UltraSearchProfile,
): PackingResult {
  const startTime = performance.now();
  const hasObstacles = Boolean(config.obstacles && config.obstacles.length > 0);
  const singlePack =
    hasObstacles || config.packingMode === 'shape' || config.packingMode === 'ultra'
      ? (its: PackableItem[], cfg: GangSheetConfig) =>
          packGangSheetTrueShape(its, cfg, profile)
      : packGangSheet;

  const maxLen = config.maxSheetLengthCm;
  if (!maxLen || maxLen <= 0) {
    const res = singlePack(items, config);
    const sheets: SheetSummary[] =
      res.placedItems.length > 0 && res.totalLengthCm > 0
        ? [
            {
              sheetIndex: 0,
              lengthCm: res.totalLengthCm,
              itemsCount: res.placedItems.length,
            },
          ]
        : [];
    return {
      ...res,
      placedItems: res.placedItems.map((p) => ({ ...p, sheetIndex: 0 })),
      sheets,
    };
  }

  const topBottom = Math.max(0, config.topBottomMarginCm);
  const maxContentBottom = maxLen - topBottom;

  let remaining: PackableItem[] = items
    .filter((i) => i.qty > 0)
    .map((i) => ({ ...i }));

  const allPlaced: PlacedItem[] = [];
  const sheets: SheetSummary[] = [];
  const unplacedSet = new Set<string>();
  let sheetIndex = 0;

  while (remaining.length > 0) {
    const res = singlePack(remaining, config);
    for (const id of res.unplacedItemIds) {
      unplacedSet.add(id);
    }

    if (res.placedItems.length === 0) {
      for (const item of remaining) {
        unplacedSet.add(item.id);
      }
      break;
    }

    if (res.totalLengthCm <= maxLen + EPS) {
      for (const p of res.placedItems) {
        allPlaced.push({
          ...p,
          instanceId: `s${sheetIndex}_${p.instanceId}`,
          sheetIndex,
        });
      }
      sheets.push({
        sheetIndex,
        lengthCm: res.totalLengthCm,
        itemsCount: res.placedItems.length,
      });
      break;
    }

    const fitting = res.placedItems.filter(
      (p) => p.yCm + p.hCm <= maxContentBottom + EPS
    );

    if (fitting.length === 0) {
      // The very first placed item is taller than the sheet printable height.
      const blockerId = res.placedItems[0].itemId;
      unplacedSet.add(blockerId);
      remaining = remaining.filter((i) => i.id !== blockerId);
      continue;
    }

    let maxBottom = 0;
    const placedCountByItem = new Map<string, number>();
    for (const p of fitting) {
      if (p.yCm + p.hCm > maxBottom) {
        maxBottom = p.yCm + p.hCm;
      }
      placedCountByItem.set(p.itemId, (placedCountByItem.get(p.itemId) ?? 0) + 1);
      allPlaced.push({
        ...p,
        instanceId: `s${sheetIndex}_${p.instanceId}`,
        sheetIndex,
      });
    }

    const sheetLengthCm = Number((maxBottom + topBottom).toFixed(2));
    sheets.push({
      sheetIndex,
      lengthCm: sheetLengthCm,
      itemsCount: fitting.length,
    });

    remaining = remaining
      .map((item) => ({
        ...item,
        qty: item.qty - (placedCountByItem.get(item.id) ?? 0),
      }))
      .filter((item) => item.qty > 0);

    sheetIndex++;
  }

  const totalLengthCm = Number(
    sheets.reduce((sum, s) => sum + s.lengthCm, 0).toFixed(2)
  );
  const totalLengthMeter = Number((totalLengthCm / 100).toFixed(2));
  const totalPlacedArea = allPlaced.reduce(
    (sum, p) => sum + p.wCm * p.hCm,
    0
  );
  const totalFilmArea = config.rollWidthCm * totalLengthCm;
  const efficiencyPercent =
    totalFilmArea > 0
      ? Number(
          Math.min(100, (totalPlacedArea / totalFilmArea) * 100).toFixed(1)
        )
      : 0;
  const estimatedPrice =
    config.pricePerMeter > 0
      ? Math.round(totalLengthMeter * config.pricePerMeter)
      : 0;

  return {
    placedItems: allPlaced,
    sheets,
    unplacedItemIds: Array.from(unplacedSet),
    totalItemsPlaced: allPlaced.length,
    totalLengthCm,
    totalLengthMeter,
    efficiencyPercent,
    estimatedPrice,
    computeTimeMs: Math.round(performance.now() - startTime),
  };
}
