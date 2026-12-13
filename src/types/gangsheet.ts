export type RollPreset = '60' | '30' | 'custom';

export interface PixelSize {
  w: number;
  h: number;
}

export interface CmSize {
  w: number;
  h: number;
}

export interface TrimBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface DesignItem {
  id: string;
  fileName: string;
  fileSize: number;
  originalPx: PixelSize;
  trimmedPx: PixelSize;
  trimBox: TrimBox;
  targetCm: CmSize;
  qty: number;
  lockOrientation: boolean;
  dpi: number;
  dpiWarning: boolean;
  exceedsWidthError?: string;
  trimmedBlob: Blob;
  objectUrl: string;
}

export interface GangSheetConfig {
  rollPreset: RollPreset;
  rollWidthCm: number;
  sideMarginCm: number;
  topBottomMarginCm: number;
  gapCm: number;
  allowRotation: boolean;
  showCutMarks: boolean;
  pricePerMeter: number;
  clientName: string;
  clientWhatsapp: string;
}

export interface PackableItem {
  id: string;
  fileName: string;
  wCm: number;
  hCm: number;
  qty: number;
  lockOrientation: boolean;
}

export interface PlacedItem {
  instanceId: string;
  itemId: string;
  fileName: string;
  xCm: number;
  yCm: number;
  wCm: number;
  hCm: number;
  rotated: boolean;
}

export interface PackingResult {
  placedItems: PlacedItem[];
  unplacedItemIds: string[];
  totalItemsPlaced: number;
  totalLengthCm: number;
  totalLengthMeter: number;
  efficiencyPercent: number;
  estimatedPrice: number;
  computeTimeMs: number;
}
