import type { DefectObstacle } from '@/types/gangsheet';

export interface PaddedDefectRect {
  id: string;
  label: string;
  /** Outer (padded) rectangle in roll cm coordinates */
  xCm: number;
  yCm: number;
  wCm: number;
  hCm: number;
  /** Raw inner defect rectangle in roll cm coordinates (for visual preview) */
  rawXCm: number;
  rawYCm: number;
  rawWCm: number;
  rawHCm: number;
}

/**
 * Computes the edge-safe padded bounding rectangle of a defect obstacle in cm.
 * Unlike naive `width + padding * 2`, clamping both edges prevents extra overhang
 * when a defect touches x = 0, x = rollWidthCm, or y = 0.
 */
export function computePaddedDefectRect(
  d: DefectObstacle,
  rollWidthCm: number,
): PaddedDefectRect {
  const pad = Math.max(0, d.paddingCm || 0);
  const rawX = Math.max(0, d.xCm || 0);
  const rawY = Math.max(0, d.yCm || 0);
  const rawW = Math.max(0, d.wCm || 0);
  const rawH = Math.max(0, d.hCm || 0);

  const x1 = Math.max(0, rawX - pad);
  const x2 = Math.min(rollWidthCm, rawX + rawW + pad);
  const y1 = Math.max(0, rawY - pad);
  const y2 = rawY + rawH + pad;

  return {
    id: d.id,
    label: d.label,
    xCm: x1,
    yCm: y1,
    wCm: Math.max(0, x2 - x1),
    hCm: Math.max(0, y2 - y1),
    rawXCm: rawX,
    rawYCm: rawY,
    rawWCm: rawW,
    rawHCm: rawH,
  };
}
