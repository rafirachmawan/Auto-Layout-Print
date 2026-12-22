export interface AjtPolaEntry {
  idDesignPola?: string;
  linkDesign: string;
  ukuran: string[];
}

/**
 * Payload resmi dari BE AJT.
 * `lebar` (cm) fleksibel per request; `marginX`/`marginY` dalam cm.
 */
export interface AjtJobRequest {
  idPermintaanPola?: string;
  /** Lebar roll (cm). `rollWidthCm` diterima sebagai alias. */
  lebar?: number;
  rollWidthCm?: number;
  marginX?: number;
  marginY?: number;
  gapCm?: number;
  pola?: AjtPolaEntry[];
  /** Alias lama untuk `pola` */
  designs?: AjtPolaEntry[];
  /** Kompatibilitas payload lama (impor manual) */
  orders?: Array<{
    linkDesign?: string;
    ukuran?: string[];
    bagian?: Array<{ kodeBagian?: string; jumlah?: number }>;
    kodeDesign?: string;
  }>;
}

export interface NormalizedJob {
  idPermintaanPola: string;
  lebar: number;
  marginX: number | null;
  marginY: number | null;
  gapCm: number | null;
  pola: AjtPolaEntry[];
}

export interface ShapeNode {
  PageIndex: number;
  ParentStaticId: number;
  StaticId: number;
  Type: number;
  Name: string;
  WidthCm: number;
  HeightCm: number;
  Xcm: number;
  Ycm: number;
  ChildCount: number;
  Depth: number;
}

export interface ContainerInfo {
  size: string;
  pageIndex: number;
  containerId: number;
  qrId: number;
  partIds: number[];
}

export interface RenderedPart {
  size: string;
  pageIndex: number;
  partId: number;
  pngPath: string;
  widthCm: number;
  heightCm: number;
}

export interface PackItem {
  id: string;
  fileName: string;
  size: string;
  idDesignPola?: string;
  partId?: number;
  wCm: number;
  hCm: number;
  /** Polygon CCW terpusat (origin = pusat artwork), cm */
  polygon: Array<[number, number]>;
}

export interface PackConfig {
  rollWidthCm: number;
  sideMarginCm: number;
  topBottomMarginCm: number;
  gapCm: number;
  allowRotation: boolean;
}

export interface SavedDesignRef {
  idDesignPola: string;
  linkDesign: string;
}

export interface SavedLayoutItem {
  fileName: string;
  idDesignPola?: string;
  partId?: number;
  sheetIndex: number;
  xCm: number;
  yCm: number;
  wCm: number;
  hCm: number;
  rotated: boolean;
  rotationDeg: number;
  origWCm?: number;
  origHCm?: number;
  centerOffsetXCm?: number;
  centerOffsetYCm?: number;
}

export interface SavedLayout {
  design: SavedDesignRef[];
  rollWidthCm: number;
  sideMarginCm: number;
  topBottomMarginCm: number;
  gapCm: number;
  allowRotation: boolean;
  totalLengthCm: number;
  totalItemsPlaced: number;
  placedItems: SavedLayoutItem[];
}

export interface PackOutcome {
  totalLengthCm: number;
  totalLengthMeter: number;
  totalItemsPlaced: number;
  unplaced: string[];
  computeTimeMs: number;
  layout: SavedLayout;
}
