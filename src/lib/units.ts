import { GangSheetConfig, PackingResult, DesignItem } from '@/types/gangsheet';

export const DEFAULT_DPI = 300;
export const LOW_DPI_THRESHOLD = 150;
export const CM_TO_PT = 28.3464567;
export const INCH_TO_CM = 2.54;
export const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB

export function pxToCmAtDpi(px: number, dpi = DEFAULT_DPI): number {
  return Number(((px / dpi) * INCH_TO_CM).toFixed(2));
}

export function cmToPxAtDpi(cm: number, dpi = DEFAULT_DPI): number {
  return Math.round((cm / INCH_TO_CM) * dpi);
}

export function calculateDpi(pxWidth: number, cmWidth: number): number {
  if (cmWidth <= 0) return 0;
  return Math.round(pxWidth / (cmWidth / INCH_TO_CM));
}

export function calculateHeightFromWidth(
  targetWidthCm: number,
  pxW: number,
  pxH: number
): number {
  if (pxW <= 0 || targetWidthCm <= 0) return 0;
  return Number((targetWidthCm * (pxH / pxW)).toFixed(2));
}

export function formatRupiah(amount: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Math.round(amount));
}

export function buildWhatsappSummary(
  config: GangSheetConfig,
  items: DesignItem[],
  result: PackingResult
): string {
  const lines: string[] = [];
  lines.push('*RINCIAN ORDER CETAK DTF (GANG SHEET)*');
  if (config.clientName.trim()) {
    lines.push(`Klien: ${config.clientName.trim()}`);
  }
  lines.push(
    `Roll: ${config.rollWidthCm} cm (Margin: ${config.sideMarginCm} cm, Gap: ${config.gapCm} cm)`
  );
  lines.push('');
  lines.push('*Daftar Desain:*');
  items.forEach((item, idx) => {
    lines.push(
      `${idx + 1}. ${item.fileName} — ${item.targetCm.w} × ${item.targetCm.h} cm (${item.qty} pcs)`
    );
  });
  lines.push('');
  lines.push(`Total Desain: *${result.totalItemsPlaced} pcs*`);
  lines.push(
    `Total Panjang Film: *${result.totalLengthCm.toFixed(1)} cm (${result.totalLengthMeter.toFixed(2)} m)*`
  );
  lines.push(`Efisiensi Area: *${result.efficiencyPercent.toFixed(1)}%*`);
  if (config.pricePerMeter > 0) {
    lines.push(
      `Harga/Meter: ${formatRupiah(config.pricePerMeter)}\n*Estimasi Tagihan: ${formatRupiah(result.estimatedPrice)}*`
    );
  }
  return lines.join('\n');
}
