export type RollPreset = '60' | '30' | '110' | '160' | 'custom';

export type PackingMode = 'rect' | 'shape' | 'ultra';

export type UltraStrategyKind =
  | 'balanced-upright'
  | 'diagonal-search'
  | 'free-sa-compact'
  | 'two-col-interlock'
  | 'small-first-jostle'
  | 'random-explore';

export interface UltraSearchProfile {
  seedIndex: number;
  strategy: UltraStrategyKind;
  budgetMs?: number;
  /** Internal flag to prevent recursive 2-column splitting */
  isSubColumn?: boolean;
}

export type RotationDeg = number;

export interface AlphaMask {
  width: number;
  height: number;
  /** Compact binary mask (1 = opaque, 0 = transparent), length = width * height */
  data: Uint8Array;
  /** Fraction of opaque pixels inside the trimmed bounding box (0..1) */
  fillRatio: number;
}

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

export interface SvgViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PresetRegion {
  label: string;
  /** Pixel coordinates relative to trimmedPx */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfCropBoxPt {
  left: number;
  bottom: number;
  right: number;
  top: number;
}

export interface PdfSourceRef {
  /** Original lossless PDF bytes (preserves 100% native DeviceCMYK, PowerClips, gradients, and vectors) */
  pdfBytes: Uint8Array;
  /** 0-based page index inside the source PDF */
  pageIndex: number;
  /** Tight bounding box in PDF points (origin bottom-left of source page) */
  cropBoxPt: PdfCropBoxPt;
}

export interface CdrSourceRef {
  /** Cached source .cdr token on local server */
  token: string;
  pageIndex: number;
  /** CorelDRAW Shape.StaticID (0 = whole page) */
  shapeStaticId: number;
  /** Optional sub-shape StaticID (e.g. tracking QR code) to delete on final CDR export */
  removeSubStaticId?: number;
  /** Optional half-split clip for Pola Potong mode */
  clipHalf?: "left" | "right";
}

export interface DesignItem {
  id: string;
  fileName: string;
  fileSize: number;
  originalPx: PixelSize;
  trimmedPx: PixelSize;
  trimBox: TrimBox;
  targetCm: CmSize;
  /** True only when user explicitly changed width in UI */
  userResized?: boolean;
  /** Whether this design is included in the current layout (default true; false skips it for re-print/patch) */
  enabled?: boolean;
  qty: number;
  lockOrientation: boolean;
  /** Manual rotation angle in degrees (0..359, supports 10° fine steps as well as 90°/180°/270°) */
  manualRotationDeg: number;
  /** Original 0° trimmed PNG blob preserved so repeated angle adjustments never compound blur */
  baseTrimmedBlob?: Blob;
  baseTrimmedPx?: PixelSize;
  dpi: number;
  dpiWarning: boolean;
  exceedsWidthError?: string;
  trimmedBlob: Blob;
  objectUrl: string;
  alphaMask: AlphaMask;
  /** Pure vector SVG source (present when imported from .svg or CorelDRAW vector selection) */
  vectorSvg?: string;
  /** Trimmed viewBox in SVG coordinates aligned 1:1 with trimmedPx */
  vectorViewBox?: SvgViewBox;
  isVector?: boolean;
  /** Exact top-level group bounding boxes from CorelDRAW (.cdr) or .svg */
  presetRegions?: PresetRegion[];
  /** Reference to original CMYK CorelDRAW object for lossless CMYK .cdr export */
  cdrSource?: CdrSourceRef;
  /** Reference to original lossless CMYK PDF page for pure CMYK vector PDF export (works on Linux VPS without CorelDRAW!) */
  pdfSource?: PdfSourceRef;
}

export interface DefectObstacle {
  id: string;
  label: string;
  /** Distance from left edge of roll in cm */
  xCm: number;
  /** Distance from top edge of roll in cm */
  yCm: number;
  /** Defect width in cm */
  wCm: number;
  /** Defect height in cm */
  hCm: number;
  /** Safety padding around defect in cm (default 1) */
  paddingCm: number;
}

export type SparrowRotationMode = "free" | "upright" | "locked";

export interface GangSheetConfig {
  rollPreset: RollPreset;
  rollWidthCm: number;
  maxSheetLengthCm: number;
  sideMarginCm: number;
  topBottomMarginCm: number;
  gapCm: number;
  packingMode: PackingMode;
  allowRotation: boolean;
  sparrowRotationMode?: SparrowRotationMode;
  showCutMarks: boolean;
  mirrorExport: boolean;
  pricePerMeter: number;
  clientName: string;
  clientWhatsapp: string;
  /** Optional defect/hole zones (in cm relative to roll top-left) to avoid during nesting */
  obstacles?: DefectObstacle[];
}

export interface PackableItem {
  id: string;
  fileName: string;
  wCm: number;
  hCm: number;
  qty: number;
  lockOrientation: boolean;
  manualRotationDeg?: RotationDeg;
  alphaMask?: AlphaMask;
}

export interface PlacedItem {
  instanceId: string;
  itemId: string;
  fileName: string;
  sheetIndex?: number;
  xCm: number;
  yCm: number;
  wCm: number;
  hCm: number;
  rotated: boolean;
  rotationDeg: RotationDeg;
  /** Unrotated artwork width/height in cm (set when rotationDeg is non-90° diagonal) */
  origWCm?: number;
  origHCm?: number;
  /** Offset from placed (xCm, yCm) tight bbox top-left to the rotated artwork center */
  centerOffsetXCm?: number;
  centerOffsetYCm?: number;
}

export interface SheetSummary {
  sheetIndex: number;
  lengthCm: number;
  itemsCount: number;
}

export interface PackingResult {
  placedItems: PlacedItem[];
  sheets?: SheetSummary[];
  unplacedItemIds: string[];
  totalItemsPlaced: number;
  totalLengthCm: number;
  totalLengthMeter: number;
  efficiencyPercent: number;
  estimatedPrice: number;
  computeTimeMs: number;
}

export interface MarkerBatch {
  batchIndex: number;
  /** Jumlah gelaran (kain sarung: 1 gelaran = 2 lapis kain) */
  stacks: number;
  /** Jumlah lapis kain fisik (stacks * 2 jika kain sarung, else stacks) */
  fabricLayers?: number;
  /** Jumlah set rasio dasar per 1 lapis marker */
  setsPerLayer: number;
  /** Panjang 1 lapis marker (cm), target 500-600 cm */
  lengthCm: number;
  /** Total kain batch ini = lengthCm * stacks */
  totalFabricCm: number;
  /** Ringkasan isi per lapis */
  summaryText: string;
  /** Daftar nama item yang dibelah 2 (jika ada) */
  splitItems: string[];
  /** Hasil layout untuk preview & export batch ini */
  result: PackingResult;
}

export interface MarkerPlan {
  batches: MarkerBatch[];
  totalStacks: number;
  totalFabricLayers?: number;
  tubularMode?: boolean;
  totalFabricCm: number;
  baseSummaryText: string;
  splitSourceIds: string[];
}
