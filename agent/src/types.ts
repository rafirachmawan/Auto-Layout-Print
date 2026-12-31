import type {
  AlphaMask,
  EfficiencySuggestion,
  MarkerProductionReport,
  MarkerZone,
} from "../../src/types/gangsheet";

export interface AjtPermintaanItem {
  idPermintaan?: string;
  kodeProduk?: string;
  kategoriSlug?: string;
  warna?: string;
  ukuran: string;
  jumlah: number;
}

export interface AjtPolaEntry {
  idDesignPola?: string;
  kodePola?: string;
  linkDesign: string;
  ukuran?: string[];
  permintaan?: AjtPermintaanItem[];
}

export interface TotalGelaranByColor {
  warna: string;
  kainKe: number;
  jumlahGelaran: number;
}

export interface TotalGelaranPayload {
  totalGelaranUtama: TotalGelaranByColor[];
  totalGelaranPelengkap: TotalGelaranByColor[];
}

export interface CadanganStokEntry {
  kodePola: string;
  kategoriSlug: string;
  ukuran: string;
  jumlah: number;
  warna: string;
}

export interface TargetStokEntry {
  idPermintaan?: string;
  kodeProduk: string;
  kategoriSlug: string;
  warna: string;
  kainKe: number;
  ukuran: string;
  jumlah: number;
  jumlahTambahan: number;
}

export interface StokTambahanEntry {
  kodeProduk: string;
  kategoriSlug: string;
  warna: string;
  kainKe: number;
  ukuran: string;
  jumlah: number;
  jumlahTambahan: number;
}

export interface SpreadingStepsPayload {
  spreadingStepsUtama: string[];
  spreadingStepsPelengkap: string[];
}

export interface LayoutPairPayload {
  layoutUtama: SavedLayout;
  layoutPelengkap: SavedLayout | null;
}

/**
 * Payload resmi dari BE AJT.
 * `lebar` (cm) fleksibel per request; `marginX`/`marginY` dalam cm.
 * Jika `permintaan` atau `isTurbular`/`isTubular` dikirim, otomatis masuk Mode Pola Potong (5–6 m & tumpukan).
 */
export interface AjtJobRequest {
  idPermintaanPola?: string;
  /** Lebar roll (cm). `rollWidthCm` diterima sebagai alias. */
  lebar?: number;
  rollWidthCm?: number;
  marginX?: number;
  marginY?: number;
  gapCm?: number;
  /** True = Kain Tubular (Sarung 2 lapis + belah tepi), False = Kain Finish (Terbuka 1 lapis + rotasi bebas) */
  isTurbular?: boolean;
  /** Alias ejaan alternatif untuk isTurbular */
  isTubular?: boolean;
  minPanjangCm?: number;
  maxPanjangCm?: number;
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

export interface NormalizedPermintaanItem {
  idPermintaan?: string;
  idDesignPola: string;
  kodePola: string;
  kodeProduk: string;
  kategoriSlug: string;
  warna: string;
  ukuran: string;
  jumlah: number;
}

export interface NormalizedPolaEntry {
  idDesignPola?: string;
  kodePola?: string;
  linkDesign: string;
  ukuran: string[];
  qtyBySize: Record<string, number>;
  permintaan: AjtPermintaanItem[];
}

export interface NormalizedJob {
  idPermintaanPola: string;
  lebar: number;
  marginX: number | null;
  marginY: number | null;
  gapCm: number | null;
  isMarkerMode: boolean;
  isTurbular: boolean;
  minPanjangCm: number;
  maxPanjangCm: number;
  pola: NormalizedPolaEntry[];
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

export interface ContainerPartInfo {
  partId: number;
  qrId?: number;
  partLabel?: string;
}

export interface ContainerInfo {
  size: string;
  pageIndex: number;
  containerId: number;
  qrId: number;
  partIds: number[];
  parts: ContainerPartInfo[];
}

export interface RenderedPart {
  size: string;
  pageIndex: number;
  partId: number;
  partQrId?: number;
  partLabel?: string;
  pngPath: string;
  widthCm: number;
  heightCm: number;
}

export interface PackItem {
  id: string;
  fileName: string;
  size: string;
  idDesignPola?: string;
  kodePola?: string;
  kategoriSlug?: string;
  partLabel?: string;
  partId?: number;
  removeSubStaticId?: number;
  qty?: number;
  wCm: number;
  hCm: number;
  /** Polygon CCW terpusat (origin = pusat artwork), cm */
  polygon: Array<[number, number]>;
  /** Alpha mask 256px untuk interlock true-shape Mode Pola Potong Tubular */
  alphaMask?: AlphaMask;
}

export interface PackConfig {
  rollWidthCm: number;
  sideMarginCm: number;
  topBottomMarginCm: number;
  gapCm: number;
  allowRotation: boolean;
  /** Override opsional durasi sparrow.exe (detik) untuk probe cepat Kain Finish */
  timeLimitSec?: number;
}

export interface SavedDesignRef {
  idDesignPola: string;
  kodePola?: string;
  linkDesign: string;
}

export interface SavedLayoutItem {
  fileName: string;
  idDesignPola?: string;
  partId?: number;
  partLabel?: string;
  removeSubStaticId?: number;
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
  /** Khusus Mode Pola Potong Tubular: belah-2 tepi lipatan kiri/kanan */
  clipHalf?: "left" | "right";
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
  /** Metadata tambahan khusus Mode Pola Potong (Tubular & Finish) */
  isTurbular?: boolean;
  efficiencyPercent?: number;
  totalGelaran?: number;
  totalLapis?: number;
  totalKainMeter?: number;
  hasilSet?: number;
  cadanganSet?: number;
  targetSummary?: string;
  batchDetail?: string;
  /** Rincian per warna (disalin juga di level atas job:status) */
  totalGelaranPerWarna?: TotalGelaranByColor[];
  /** Khusus Gelar Bertingkat (isTurbular: true) */
  zones?: MarkerZone[];
  spreadingSteps?: string[];
  productionReport?: MarkerProductionReport;
  efficiencySuggestion?: EfficiencySuggestion;
}

export interface PackOutcome {
  totalLengthCm: number;
  totalLengthMeter: number;
  totalItemsPlaced: number;
  unplaced: string[];
  computeTimeMs: number;
  layout: SavedLayout;
  /** Kanvas terpisah untuk melengkapi sisa bagian lepas dari Kanvas Utama (hanya ada jika ada sisa) */
  layoutPelengkap?: SavedLayout | null;
  totalLengthPelengkapCm?: number;
  totalGelaranPelengkapByColor?: TotalGelaranByColor[];
  /** Rincian khusus Mode Pola Potong multi-warna untuk dikirim di level atas job:status BE AJT */
  totalGelaranByColor?: TotalGelaranByColor[];
  stokTambahan?: StokTambahanEntry[];
  targetStok?: TargetStokEntry[];
  spreadingStepsUtama?: string[];
  spreadingStepsPelengkap?: string[];
  efficiencySuggestion?: EfficiencySuggestion;
}
