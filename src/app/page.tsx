"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Layers } from "lucide-react";
import { DesignListPanel } from "@/components/DesignListPanel";
import { PreviewCanvasPanel } from "@/components/PreviewCanvasPanel";
import { RegionPickerModal } from "@/components/RegionPickerModal";
import { useGangSheetWorker } from "@/hooks/useGangSheetWorker";
import { readPngEmbeddedDpi, rotatePngBlobByAngle } from "@/lib/autoTrim";
import {
  type MarkerBatchStrategy,
  planMarkerLayers,
} from "@/lib/markerPlanner";
import { splitDesignItemInHalf } from "@/lib/markerSplit";
import {
  exportCdrNativeCmyk,
  exportLayoutMetadataJson,
  exportPdf1To1,
  exportPreviewOverviewPng,
  type MarkerPreviewSummary,
} from "@/lib/exporters";
import {
  computeCroppedPdfBoxPt,
  computePdfCropBoxPt,
  renderPdfToPageEntries,
} from "@/lib/pdfVector";
import {
  computeCroppedViewBox,
  cropRegionToPngFile,
  ImageRegion,
} from "@/lib/regionDetector";
import {
  computeTrimmedViewBox,
  extractSvgGroupRegions,
  measureSvgContentMeta,
  NormalizedGroupRegion,
  rasterizeSvgToPng,
} from "@/lib/svgVector";
import {
  calculateDpi,
  calculateHeightFromWidth,
  DEFAULT_DPI,
  LOW_DPI_THRESHOLD,
  MAX_FILE_SIZE_BYTES,
  pxToCmAtDpi,
} from "@/lib/units";
import {
  CdrSourceRef,
  ColorDemandRow,
  DesignItem,
  EfficiencySuggestion,
  GangSheetConfig,
  MarkerPlan,
  MarkerProductionReport,
  MarkerZone,
  PackableItem,
  PackingResult,
  PdfSourceRef,
  PlacedItem,
  PresetRegion,
  RotationDeg,
} from "@/types/gangsheet";

interface SavedDesignRef {
  idDesignPola: string;
  linkDesign: string;
}

interface SavedLayoutItem {
  fileName: string;
  idDesignPola?: string;
  linkDesign?: string;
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
  clipHalf?: "left" | "right";
}

interface SavedLayoutPayload {
  design?: SavedDesignRef[];
  rollWidthCm: number;
  sideMarginCm: number;
  topBottomMarginCm: number;
  gapCm: number;
  allowRotation: boolean;
  totalLengthCm: number;
  totalItemsPlaced: number;
  placedItems: SavedLayoutItem[];
  isTurbular?: boolean;
  isTubular?: boolean;
  efficiencyPercent?: number;
  totalGelaran?: number;
  totalLapis?: number;
  totalKainMeter?: number;
  hasilSet?: number;
  cadanganSet?: number;
  targetSummary?: string;
  batchDetail?: string;
  zones?: MarkerZone[];
  spreadingSteps?: string[];
  totalGelaranPerWarna?: Array<{
    warna?: string;
    kainKe?: number;
    jumlahGelaran?: number;
  }>;
  productionReport?: MarkerProductionReport;
  efficiencySuggestion?: EfficiencySuggestion;
}

function extractSavedComplementLayout(
  raw: unknown,
): SavedLayoutPayload | null {
  const visit = (value: unknown): SavedLayoutPayload | null => {
    if (!value || typeof value !== "object") return null;
    if (Array.isArray(value)) {
      for (const el of value) {
        const found = visit(el);
        if (found) return found;
      }
      return null;
    }
    const obj = value as Record<string, unknown>;
    const nestedLayout =
      obj.layout && typeof obj.layout === "object"
        ? (obj.layout as Record<string, unknown>)
        : null;
    const compCandidate = obj.layoutPelengkap ?? nestedLayout?.layoutPelengkap;
    const tgObj =
      obj.totalGelaran &&
      typeof obj.totalGelaran === "object" &&
      !Array.isArray(obj.totalGelaran)
        ? (obj.totalGelaran as Record<string, unknown>)
        : null;
    const compGelaran =
      obj.totalGelaranPelengkap ?? tgObj?.totalGelaranPelengkap;
    if (compCandidate) {
      return extractSavedLayout({
        layout: compCandidate,
        ...(compGelaran ? { totalGelaran: compGelaran } : {}),
      });
    }
    if (Array.isArray(obj.orders)) {
      for (const o of obj.orders) {
        const found = visit(o);
        if (found) return found;
      }
    }
    return null;
  };
  return visit(raw);
}

function extractSavedLayout(raw: unknown): SavedLayoutPayload | null {
  const visit = (value: unknown): SavedLayoutPayload | null => {
    if (!value || typeof value !== "object") return null;
    if (Array.isArray(value)) {
      for (const el of value) {
        const found = visit(el);
        if (found) return found;
      }
      return null;
    }
    const obj = value as Record<string, unknown>;
    const rawLayoutField = obj.layout ?? obj.layoutJson ?? obj.layoutUtama;
    let unwrappedLayout: unknown = rawLayoutField;
    if (typeof unwrappedLayout === "string") {
      try {
        unwrappedLayout = JSON.parse(unwrappedLayout);
      } catch {
        unwrappedLayout = null;
      }
    }
    if (
      unwrappedLayout &&
      typeof unwrappedLayout === "object" &&
      "layoutUtama" in (unwrappedLayout as Record<string, unknown>) &&
      (unwrappedLayout as Record<string, unknown>).layoutUtama
    ) {
      unwrappedLayout = (unwrappedLayout as Record<string, unknown>).layoutUtama;
    }
    const candidateRaw =
      unwrappedLayout ??
      (Array.isArray(obj.placedItems) ? obj : null);
    if (candidateRaw && typeof candidateRaw === "object") {
      const p = candidateRaw as Record<string, unknown>;
      if (
        Array.isArray(p.placedItems) &&
        p.placedItems.length > 0 &&
        Number.isFinite(Number(p.rollWidthCm)) &&
        Number.isFinite(Number(p.totalLengthCm))
      ) {
        const tgList = Array.isArray(obj.totalGelaran)
          ? (obj.totalGelaran as Array<{ jumlahGelaran?: unknown }>)
          : obj.totalGelaran &&
              typeof obj.totalGelaran === "object" &&
              Array.isArray(
                (obj.totalGelaran as Record<string, unknown>).totalGelaranUtama,
              )
            ? ((obj.totalGelaran as Record<string, unknown>)
                .totalGelaranUtama as Array<{ jumlahGelaran?: unknown }>)
            : null;
        return {
          design: Array.isArray(p.design)
            ? (p.design as SavedDesignRef[]).filter(
                (d) =>
                  d &&
                  typeof d.idDesignPola === "string" &&
                  typeof d.linkDesign === "string",
              )
            : undefined,
          rollWidthCm: Number(p.rollWidthCm),
          sideMarginCm: Math.max(0, Number(p.sideMarginCm) || 0),
          topBottomMarginCm: Math.max(0, Number(p.topBottomMarginCm) || 0),
          gapCm: Math.max(0, Number(p.gapCm) || 0),
          allowRotation: p.allowRotation !== false,
          totalLengthCm: Number(p.totalLengthCm),
          totalItemsPlaced: Number(p.totalItemsPlaced) || p.placedItems.length,
          placedItems: p.placedItems as SavedLayoutItem[],
          ...(typeof p.isTurbular === "boolean"
            ? { isTurbular: p.isTurbular }
            : {}),
          ...(typeof p.isTubular === "boolean"
            ? { isTubular: p.isTubular }
            : {}),
          ...(typeof p.efficiencyPercent === "number"
            ? { efficiencyPercent: p.efficiencyPercent }
            : {}),
          ...(typeof p.totalGelaran === "number"
            ? { totalGelaran: p.totalGelaran }
            : tgList
              ? {
                  totalGelaran: tgList.reduce(
                    (s, g) => s + Math.max(0, Number(g?.jumlahGelaran) || 0),
                    0,
                  ),
                }
              : {}),
            ...(typeof p.totalLapis === "number"
              ? { totalLapis: p.totalLapis }
              : {}),
            ...(typeof p.totalKainMeter === "number"
              ? { totalKainMeter: p.totalKainMeter }
              : {}),
            ...(typeof p.hasilSet === "number"
              ? { hasilSet: p.hasilSet }
              : {}),
            ...(typeof p.cadanganSet === "number"
              ? { cadanganSet: p.cadanganSet }
              : {}),
            ...(typeof p.targetSummary === "string"
              ? { targetSummary: p.targetSummary }
              : {}),
            ...(typeof p.batchDetail === "string"
              ? { batchDetail: p.batchDetail }
              : {}),
            ...(Array.isArray(p.zones)
              ? { zones: p.zones as MarkerZone[] }
              : {}),
            ...(Array.isArray(p.spreadingSteps)
              ? { spreadingSteps: p.spreadingSteps as string[] }
              : {}),
            ...(Array.isArray(p.totalGelaranPerWarna)
              ? {
                  totalGelaranPerWarna: p.totalGelaranPerWarna as Array<{
                    warna?: string;
                    kainKe?: number;
                    jumlahGelaran?: number;
                  }>,
                }
              : {}),
            ...(p.productionReport && typeof p.productionReport === "object"
              ? {
                  productionReport:
                    p.productionReport as MarkerProductionReport,
                }
              : {}),
            ...(p.efficiencySuggestion &&
            typeof p.efficiencySuggestion === "object"
              ? {
                  efficiencySuggestion:
                    p.efficiencySuggestion as EfficiencySuggestion,
                }
              : obj.efficiencySuggestion &&
                  typeof obj.efficiencySuggestion === "object"
                ? {
                    efficiencySuggestion:
                      obj.efficiencySuggestion as EfficiencySuggestion,
                  }
                : {}),
          };
        }
      }
    return null;
  };
  return visit(raw);
}

const INITIAL_CONFIG: GangSheetConfig = {
  rollPreset: "60",
  rollWidthCm: 60,
  maxSheetLengthCm: 250,
  sideMarginCm: 0,
  topBottomMarginCm: 0,
  gapCm: 0.2,
  packingMode: "ultra",
  allowRotation: true,
  showCutMarks: false,
  mirrorExport: false,
  pricePerMeter: 0,
  clientName: "",
  clientWhatsapp: "",
};

const EMPTY_RESULT: PackingResult = {
  placedItems: [],
  sheets: [],
  unplacedItemIds: [],
  totalItemsPlaced: 0,
  totalLengthCm: 0,
  totalLengthMeter: 0,
  efficiencyPercent: 0,
  estimatedPrice: 0,
  computeTimeMs: 0,
};

export default function HomePage() {
  const { trimFile, packItems } = useGangSheetWorker();

  const [items, setItems] = useState<DesignItem[]>([]);
  const [config, setConfig] = useState<GangSheetConfig>(INITIAL_CONFIG);
  const [result, setResult] = useState<PackingResult>(EMPTY_RESULT);

  const [isProcessingFiles, setIsProcessingFiles] = useState(false);
  const savedLayoutRef = useRef<{
    packKey: string;
    result: PackingResult;
  } | null>(null);
  const [processingMessage, setProcessingMessage] = useState<string | null>(
    null,
  );
  const [settledPackKey, setSettledPackKey] = useState<string>("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [isExportingCdr, setIsExportingCdr] = useState(false);
  const [isExportingPreview, setIsExportingPreview] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [markerMode, setMarkerMode] = useState(false);
  const [markerAllowSplit2, setMarkerAllowSplit2] = useState(true);
  const [markerBatchStrategy, setMarkerBatchStrategy] =
    useState<MarkerBatchStrategy>("stepped_zones");
  const [markerTubularMode, setMarkerTubularMode] = useState(true);
  const [markerMinLengthCm, setMarkerMinLengthCm] = useState(500);
  const [markerMaxLengthCm, setMarkerMaxLengthCm] = useState(600);
  const [markerPlan, setMarkerPlan] = useState<MarkerPlan | null>(null);
  const [markerBatchIndex, setMarkerBatchIndex] = useState(0);
  const [markerVirtualItems, setMarkerVirtualItems] = useState<DesignItem[]>([]);
  const [markerColorDemands, setMarkerColorDemands] = useState<ColorDemandRow[]>(
    [],
  );
  const [isPlanningMarker, setIsPlanningMarker] = useState(false);
  const [markerProgress, setMarkerProgress] = useState<string | null>(null);
  const [namaLayout, setNamaLayout] = useState<string>("");
  const [catatan, setCatatan] = useState<string>("");
  const [regionPickerItem, setRegionPickerItem] = useState<DesignItem | null>(
    null,
  );

  const itemsRef = useRef<DesignItem[]>(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  // Revoke all object URLs on unmount
  useEffect(() => {
    return () => {
      itemsRef.current.forEach((item) => URL.revokeObjectURL(item.objectUrl));
    };
  }, []);

  // Derive width validation errors cleanly without mutating state in effects
  const itemsWithValidation = useMemo(() => {
    const printableW = Math.max(
      0,
      Number((config.rollWidthCm - 2 * config.sideMarginCm).toFixed(2)),
    );

    return items.map((item) => {
      const manualRot = item.manualRotationDeg ?? 0;
      const effW =
        manualRot === 90 || manualRot === 270
          ? item.targetCm.h
          : item.targetCm.w;
      const effH =
        manualRot === 90 || manualRot === 270
          ? item.targetCm.w
          : item.targetCm.h;
      const canRotate =
        manualRot === 0 && config.allowRotation && !item.lockOrientation;
      const fitsNormal = effW <= printableW + 1e-6;
      const fitsRotated = canRotate && effH <= printableW + 1e-6;

      let exceedsWidthError: string | undefined;
      if (printableW <= 0) {
        exceedsWidthError = "Lebar area cetak efektif harus > 0 cm";
      } else if (!fitsNormal && !fitsRotated) {
        exceedsWidthError = `Desain ${item.fileName} melebihi lebar area cetak ${printableW} cm`;
      }

      return {
        ...item,
        exceedsWidthError,
      };
    });
  }, [items, config.rollWidthCm, config.sideMarginCm, config.allowRotation]);

  // Run MaxRects packing in Web Worker whenever items or config changes
  const packKey = useMemo(
    () =>
      JSON.stringify({
        items: items.map((i) => [
          i.id,
          i.targetCm.w,
          i.targetCm.h,
          i.qty,
          i.lockOrientation,
          i.manualRotationDeg,
          i.enabled !== false,
        ]),
        rollWidthCm: config.rollWidthCm,
        maxSheetLengthCm: config.maxSheetLengthCm,
        sideMarginCm: config.sideMarginCm,
        topBottomMarginCm: config.topBottomMarginCm,
        gapCm: config.gapCm,
        packingMode: config.packingMode,
        allowRotation: config.allowRotation,
        sparrowRotationMode: config.sparrowRotationMode ?? "free",
        pricePerMeter: config.pricePerMeter,
        obstacles: (config.obstacles ?? []).map((o) => [
          o.xCm,
          o.yCm,
          o.wCm,
          o.hCm,
          o.paddingCm,
        ]),
      }),
    [items, config],
  );

  const isPacking = items.length > 0 && settledPackKey !== packKey;

  // Run MaxRects/TrueShape packing in Web Worker whenever items or config changes (debounced 350ms for rapid Qty/width edits)
  useEffect(() => {
    let cancelled = false;

    if (savedLayoutRef.current && savedLayoutRef.current.packKey === packKey) {
      setResult(savedLayoutRef.current.result);
      setSettledPackKey(packKey);
      return () => {
        cancelled = true;
      };
    }
    if (savedLayoutRef.current && savedLayoutRef.current.packKey !== packKey) {
      savedLayoutRef.current = null;
    }

    const runPack = () => {
      const packable: PackableItem[] = items
        .filter((i) => i.enabled !== false)
        .map((i) => {
        const isFineAngle = (i.manualRotationDeg ?? 0) % 90 !== 0;
        return {
          id: i.id,
          fileName: i.fileName,
          wCm: i.targetCm.w,
          hCm: i.targetCm.h,
          qty: i.qty,
          lockOrientation: isFineAngle ? true : i.lockOrientation,
          manualRotationDeg: isFineAngle
            ? 0
            : ((i.manualRotationDeg ?? 0) as RotationDeg),
          alphaMask: i.alphaMask,
        };
      });

      packItems(packable, config)
        .then((res) => {
          if (!cancelled) {
            setResult(res);
            setSettledPackKey(packKey);
          }
        })
        .catch((err) => {
          console.error("Packing error:", err);
          if (!cancelled) {
            setSettledPackKey(packKey);
          }
        });
    };

    if (items.length === 0) {
      runPack();
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(runPack, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [items, config, packItems, packKey]);

  const handleFilesSelected = useCallback(
    async (fileList: FileList | File[]) => {
      setUploadError(null);
      const files = Array.from(fileList);
      const validFiles: File[] = [];
      const errors: string[] = [];

      for (const file of files) {
        const lowerName = file.name.toLowerCase();
        const isPng = file.type === "image/png" || lowerName.endsWith(".png");
        const isCdr = lowerName.endsWith(".cdr");
        const isPdf =
          file.type === "application/pdf" || lowerName.endsWith(".pdf");
        const isSvg =
          file.type === "image/svg+xml" || lowerName.endsWith(".svg");
        if (!isPng && !isCdr && !isSvg && !isPdf) {
          errors.push(
            `${file.name}: hanya mendukung format .pdf, .png, .svg, atau .cdr`,
          );
          continue;
        }
        if (file.size > MAX_FILE_SIZE_BYTES) {
          errors.push(`${file.name}: ukuran melebihi batas 100 MB`);
          continue;
        }
        validFiles.push(file);
      }

      if (errors.length > 0) {
        setUploadError(errors.join(" | "));
      }
      if (validFiles.length === 0) return;

      setIsProcessingFiles(true);
      try {
        // Convert any .cdr or .svg files into rasterized PNG entries (while preserving pure SVG vector source & group boxes!)
        const pngEntriesToProcess: Array<{
          file: File;
          sourceDpi?: number;
          preferredWidthCm?: number;
          preferredHeightCm?: number;
          vectorSvg?: string;
          vectorBaseViewBox?: { x: number; y: number; w: number; h: number };
          rawGroups?: NormalizedGroupRegion[];
          cdrSource?: CdrSourceRef;
          pdfPageMeta?: {
            pdfBytes: Uint8Array;
            pageIndex: number;
            pageWpt: number;
            pageHpt: number;
          };
        }> = [];
        const conversionErrors: string[] = [];

        for (const file of validFiles) {
          const lower = file.name.toLowerCase();
          if (lower.endsWith(".cdr")) {
            setProcessingMessage(`Mengonversi ${file.name}...`);
            const formData = new FormData();
            formData.append("file", file);

            const res = await fetch("/api/convert-cdr", {
              method: "POST",
              body: formData,
            });
            const data = (await res.json()) as {
              engine?: string;
              files?: Array<{
                fileName: string;
                base64?: string;
                svgText?: string;
                widthCm?: number;
                heightCm?: number;
                exportDpi?: number;
                cdrSource?: CdrSourceRef;
                groups?: NormalizedGroupRegion[];
              }>;
              error?: string;
            };

            if (!res.ok || !data.files || data.files.length === 0) {
              conversionErrors.push(
                `${file.name}: ${data.error || "Gagal mengonversi file .cdr"}`,
              );
              continue;
            }

            for (const converted of data.files) {
              if (!converted.base64 && converted.svgText) {
                // Fast SVG-only path (Inkscape or CorelDRAW SVG fallback): rasterize preview & extract SVG groups in browser
                const { pngFile, meta } = await rasterizeSvgToPng(
                  converted.svgText,
                  converted.fileName,
                );
                const svgGroups = extractSvgGroupRegions(
                  converted.svgText,
                  meta.viewBox,
                );
                pngEntriesToProcess.push({
                  file: pngFile,
                  sourceDpi: converted.exportDpi,
                  preferredWidthCm:
                    converted.widthCm && converted.widthCm > 0
                      ? converted.widthCm
                      : meta.widthCm,
                  preferredHeightCm:
                    converted.heightCm && converted.heightCm > 0
                      ? converted.heightCm
                      : undefined,
                  vectorSvg: converted.svgText,
                  vectorBaseViewBox: meta.viewBox,
                  rawGroups:
                    converted.groups && converted.groups.length > 0
                      ? converted.groups
                      : svgGroups,
                  cdrSource: converted.cdrSource,
                });
                continue;
              }

              if (!converted.base64) continue;
              // Decode base64 lewat native browser fetch (async, tidak membekukan UI dengan loop atob!)
              const blob = await fetch(
                `data:image/png;base64,${converted.base64}`,
              ).then((r) => r.blob());
              const pngFile = new File([blob], converted.fileName, {
                type: "image/png",
              });
              pngEntriesToProcess.push({
                file: pngFile,
                sourceDpi: converted.exportDpi,
                preferredWidthCm:
                  converted.widthCm && converted.widthCm > 0
                    ? converted.widthCm
                    : undefined,
                preferredHeightCm:
                  converted.heightCm && converted.heightCm > 0
                    ? converted.heightCm
                    : undefined,
                vectorSvg: converted.svgText,
                rawGroups: converted.groups,
                cdrSource: converted.cdrSource,
              });
            }
          } else if (
            lower.endsWith(".pdf") ||
            file.type === "application/pdf"
          ) {
            setProcessingMessage(`Membaca halaman PDF CMYK ${file.name}...`);
            const pdfEntries = await renderPdfToPageEntries(file);
            for (const pe of pdfEntries) {
              pngEntriesToProcess.push({
                file: pe.pngFile,
                preferredWidthCm: pe.widthCm,
                pdfPageMeta: {
                  pdfBytes: pe.pdfBytes,
                  pageIndex: pe.pageIndex,
                  pageWpt: pe.pageWpt,
                  pageHpt: pe.pageHpt,
                },
              });
            }
          } else if (lower.endsWith(".svg") || file.type === "image/svg+xml") {
            setProcessingMessage(`Memproses vektor ${file.name}...`);
            const svgText = await file.text();
            const { pngFile, meta } = await rasterizeSvgToPng(
              svgText,
              file.name,
            );
            const svgGroups = extractSvgGroupRegions(svgText, meta.viewBox);
            pngEntriesToProcess.push({
              file: pngFile,
              preferredWidthCm: meta.widthCm,
              vectorSvg: svgText,
              vectorBaseViewBox: meta.viewBox,
              rawGroups: svgGroups,
            });
          } else {
            const embeddedDpi = await readPngEmbeddedDpi(file);
            pngEntriesToProcess.push({
              file,
              sourceDpi: embeddedDpi ?? undefined,
            });
          }
        }

        if (conversionErrors.length > 0) {
          setUploadError((prev) =>
            prev
              ? `${prev} | ${conversionErrors.join(" | ")}`
              : conversionErrors.join(" | "),
          );
        }

        if (pngEntriesToProcess.length === 0) return;

        // Process images sequentially to avoid Worker canvas OOM on large 300 DPI batches
        const processed: DesignItem[] = [];
        const trimErrors: string[] = [];

        for (let idx = 0; idx < pngEntriesToProcess.length; idx++) {
          const {
            file,
            sourceDpi,
            preferredWidthCm,
            preferredHeightCm,
            vectorSvg,
            vectorBaseViewBox,
            rawGroups,
            cdrSource,
            pdfPageMeta,
          } = pngEntriesToProcess[idx];

          setProcessingMessage(
            pngEntriesToProcess.length > 1
              ? `Memproses & auto-trim (${idx + 1}/${pngEntriesToProcess.length}): ${file.name}...`
              : `Memproses & auto-trim ${file.name}...`,
          );

          try {
            let trimmed: Awaited<ReturnType<typeof trimFile>>;
            try {
              trimmed = await trimFile(file);
            } catch (primaryErr) {
              if (vectorSvg) {
                const { pngFile: fallbackPng } = await rasterizeSvgToPng(
                  vectorSvg,
                  file.name,
                );
                trimmed = await trimFile(fallbackPng);
              } else {
                throw primaryErr;
              }
            }
            const effectiveDpi =
              sourceDpi && sourceDpi > 0 ? sourceDpi : DEFAULT_DPI;
            const trimRatioW =
              trimmed.originalPx.w > 0
                ? trimmed.trimmedPx.w / trimmed.originalPx.w
                : 1;
            const trimRatioH =
              trimmed.originalPx.h > 0
                ? trimmed.trimmedPx.h / trimmed.originalPx.h
                : 1;
            // When importing directly from CorelDRAW (.cdr), preserve exact 2-decimal cm dimensions!
            const useExactCdrSize = Boolean(
              cdrSource && preferredWidthCm && preferredHeightCm,
            );
            const defaultW = Math.max(
              0.5,
              useExactCdrSize
                ? Number(preferredWidthCm!.toFixed(2))
                : preferredWidthCm
                  ? Number(
                      (
                        preferredWidthCm * (trimRatioW < 0.96 ? trimRatioW : 1)
                      ).toFixed(2),
                    )
                  : pxToCmAtDpi(trimmed.trimmedPx.w, effectiveDpi),
            );
            const defaultH = useExactCdrSize
              ? Number(preferredHeightCm!.toFixed(2))
              : preferredHeightCm && trimRatioH >= 0.96
                ? Number(preferredHeightCm.toFixed(2))
                : calculateHeightFromWidth(
                    defaultW,
                    trimmed.trimmedPx.w,
                    trimmed.trimmedPx.h,
                  );
            const dpi = calculateDpi(trimmed.trimmedPx.w, defaultW);

            let vectorViewBox;
            if (vectorSvg) {
              const expectedAspect =
                trimmed.originalPx.h > 0
                  ? trimmed.originalPx.w / trimmed.originalPx.h
                  : undefined;
              const baseVb =
                vectorBaseViewBox ??
                measureSvgContentMeta(vectorSvg, expectedAspect).viewBox;
              vectorViewBox = computeTrimmedViewBox(
                baseVb,
                trimmed.originalPx,
                trimmed.trimBox,
                trimmed.trimmedPx,
              );
            }

            let presetRegions: PresetRegion[] | undefined;
            if (rawGroups && rawGroups.length > 1) {
              const mapped: PresetRegion[] = [];
              for (const g of rawGroups) {
                const rawX = g.xNorm * trimmed.originalPx.w;
                const rawY = g.yNorm * trimmed.originalPx.h;
                const rawX2 = (g.xNorm + g.wNorm) * trimmed.originalPx.w;
                const rawY2 = (g.yNorm + g.hNorm) * trimmed.originalPx.h;

                const tx = Math.max(0, Math.round(rawX - trimmed.trimBox.minX));
                const ty = Math.max(0, Math.round(rawY - trimmed.trimBox.minY));
                const tx2 = Math.min(
                  trimmed.trimmedPx.w,
                  Math.round(rawX2 - trimmed.trimBox.minX),
                );
                const ty2 = Math.min(
                  trimmed.trimmedPx.h,
                  Math.round(rawY2 - trimmed.trimBox.minY),
                );
                if (tx2 - tx > 4 && ty2 - ty > 4) {
                  mapped.push({
                    label: g.label,
                    x: tx,
                    y: ty,
                    w: tx2 - tx,
                    h: ty2 - ty,
                  });
                }
              }
              if (mapped.length > 0) {
                presetRegions = mapped;
              }
            }

            let pdfSource: PdfSourceRef | undefined;
            if (pdfPageMeta) {
              pdfSource = {
                pdfBytes: pdfPageMeta.pdfBytes,
                pageIndex: pdfPageMeta.pageIndex,
                cropBoxPt: computePdfCropBoxPt(
                  pdfPageMeta.pageWpt,
                  pdfPageMeta.pageHpt,
                  trimmed.originalPx,
                  trimmed.trimBox,
                ),
              };
            }

            processed.push({
              id: `item_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
              fileName: file.name,
              fileSize: file.size,
              originalPx: trimmed.originalPx,
              trimmedPx: trimmed.trimmedPx,
              trimBox: trimmed.trimBox,
              targetCm: { w: defaultW, h: defaultH },
              qty: 1,
              lockOrientation: false,
              manualRotationDeg: 0,
              dpi,
              dpiWarning:
                vectorSvg || pdfSource ? false : dpi < LOW_DPI_THRESHOLD,
              trimmedBlob: trimmed.trimmedBlob,
              objectUrl: URL.createObjectURL(trimmed.trimmedBlob),
              alphaMask: trimmed.alphaMask,
              vectorSvg,
              vectorViewBox,
              isVector: Boolean(vectorSvg || pdfSource),
              presetRegions,
              cdrSource,
              pdfSource,
            });
          } catch (fileErr) {
            const msg =
              fileErr instanceof Error
                ? fileErr.message
                : "Gagal decode gambar";
            trimErrors.push(`${file.name}: ${msg}`);
          }
        }

        if (trimErrors.length > 0) {
          setUploadError((prev) =>
            prev
              ? `${prev} | ${trimErrors.join(" | ")}`
              : trimErrors.join(" | "),
          );
        }

        if (processed.length > 0) {
          setItems((prev) => [...prev, ...processed]);
        }
      } catch (err) {
        setUploadError(
          err instanceof Error
            ? `Gagal memproses gambar: ${err.message}`
            : "Gagal memproses gambar PNG.",
        );
      } finally {
        setIsProcessingFiles(false);
        setProcessingMessage(null);
      }
    },
    [trimFile],
  );

  const handleJsonFileSelected = useCallback(
    async (file: File) => {
      setUploadError(null);
      setIsProcessingFiles(true);
      setProcessingMessage('Membaca JSON & mengunduh file CDR...');

      try {
        const text = await file.text();
        const rawParsed = JSON.parse(text) as unknown;
        const orders = Array.isArray(rawParsed) ? rawParsed : [rawParsed];
        const savedLayout = extractSavedLayout(rawParsed);
        const savedComplementLayout = extractSavedComplementLayout(rawParsed);

        // Ekstrak daftar permintaan per warna + kodeProduk jika ada di payload BE AJT (`pola[].permintaan[]`) atau output `.agent` (`targetStok[]`)
        const extractedColorMap = new Map<
          string,
          { kodeProduk: string; warna: string; qtyBySize: Record<string, number> }
        >();
        const pushColorEntry = (
          kodeRaw: unknown,
          warnaRaw: unknown,
          ukuranRaw: unknown,
          jumlahRaw: unknown,
        ) => {
          const kodeProduk =
            typeof kodeRaw === "string" ? kodeRaw.trim().toUpperCase() : "";
          const warna =
            typeof warnaRaw === "string" ? warnaRaw.trim().toUpperCase() : "";
          const ukuran =
            typeof ukuranRaw === "string" ? ukuranRaw.trim().toUpperCase() : "";
          const jumlah = Math.round(Number(jumlahRaw) || 0);
          if ((!warna && !kodeProduk) || !ukuran || jumlah <= 0) return;
          const key = `${kodeProduk}|${warna}`;
          const cur = extractedColorMap.get(key) ?? {
            kodeProduk,
            warna,
            qtyBySize: {},
          };
          cur.qtyBySize[ukuran] = (cur.qtyBySize[ukuran] ?? 0) + jumlah;
          extractedColorMap.set(key, cur);
        };
        if (rawParsed && typeof rawParsed === "object") {
          const root = rawParsed as Record<string, unknown>;
          if (Array.isArray(root.targetStok)) {
            for (const ts of root.targetStok) {
              if (ts && typeof ts === "object") {
                const o = ts as Record<string, unknown>;
                pushColorEntry(o.kodeProduk, o.warna, o.ukuran, o.jumlah);
              }
            }
          }
          if (extractedColorMap.size === 0 && Array.isArray(root.pola)) {
            for (const p of root.pola) {
              if (p && typeof p === "object" && Array.isArray((p as Record<string, unknown>).permintaan)) {
                for (const pm of (p as Record<string, unknown>).permintaan as Array<Record<string, unknown>>) {
                  pushColorEntry(pm.kodeProduk, pm.warna, pm.ukuran, pm.jumlah);
                }
              }
            }
          }
        }
        if (extractedColorMap.size > 0) {
          setMarkerColorDemands(
            Array.from(extractedColorMap.values()).map((entry, i) => ({
              id: `json_clr_${Date.now()}_${i}`,
              kodeProduk: entry.kodeProduk,
              warna: entry.warna,
              qtyBySize: entry.qtyBySize,
            })),
          );
        } else {
          setMarkerColorDemands([]);
        }

        setProcessingMessage(
          'Mencocokkan QR Code di CorelDRAW & menghapus QR...'
        );
        const res = await fetch('/api/import-json-cdr', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orders }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          error?: string;
          unmatched?: string[];
          items?: Array<{
            kodeDesign: string;
            kodeBagian: string;
            partLabel?: string;
            linkDesign?: string;
            qty: number;
            fileName: string;
            pngBase64: string;
            widthCm: number;
            heightCm: number;
            dpi: number;
            cdrSource: {
              token: string;
              pageIndex: number;
              shapeStaticId: number;
              removeSubStaticId?: number;
            };
          }>;
        };

        if (!res.ok || !data.ok || !data.items) {
          throw new Error(data.error || 'Gagal mengimpor JSON & CDR.');
        }

        const processed: DesignItem[] = [];
        const linkByItemId = new Map<string, string>();
        for (let i = 0; i < data.items.length; i++) {
          const entry = data.items[i];
          setProcessingMessage(
            `Memproses desain ${i + 1}/${data.items.length} (${entry.kodeBagian})...`
          );
          const pngBlob = await (await fetch(entry.pngBase64)).blob();
          const pngFile = new File([pngBlob], entry.fileName, {
            type: 'image/png',
          });
          const trimmed = await trimFile(pngFile);

          const defaultW = Math.max(0.5, Number(entry.widthCm.toFixed(3)));
          const defaultH = calculateHeightFromWidth(
            defaultW,
            trimmed.trimmedPx.w,
            trimmed.trimmedPx.h
          );
          const dpi = calculateDpi(trimmed.trimmedPx.w, defaultW);

          const itemId = `item_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`;
          if (entry.linkDesign) {
            linkByItemId.set(itemId, entry.linkDesign.trim());
          }
          const sizeMatch = entry.kodeBagian.match(/^([A-Za-z0-9]+)_bagian\d+/i);
          processed.push({
            id: itemId,
            fileName: entry.fileName,
            fileSize: pngFile.size,
            originalPx: trimmed.originalPx,
            trimmedPx: trimmed.trimmedPx,
            trimBox: trimmed.trimBox,
            targetCm: { w: defaultW, h: defaultH },
            sizeGroup: sizeMatch ? sizeMatch[1].toUpperCase() : undefined,
            partLabel: entry.partLabel,
            qty: Math.max(1, entry.qty),
            lockOrientation: false,
            manualRotationDeg: 0,
            dpi,
            dpiWarning: false,
            trimmedBlob: trimmed.trimmedBlob,
            objectUrl: URL.createObjectURL(trimmed.trimmedBlob),
            alphaMask: trimmed.alphaMask,
            isVector: true,
            cdrSource: entry.cdrSource,
          });
        }

        if (processed.length > 0) {
          let appliedSavedLayout = false;
          const isMarkerSavedLayout = Boolean(
            savedLayout &&
              (savedLayout.totalGelaran !== undefined ||
                savedLayout.isTurbular !== undefined ||
                savedLayout.isTubular !== undefined ||
                savedLayout.placedItems.some((p) => Boolean(p.clipHalf))),
          );

          if (
            savedLayout &&
            savedLayout.placedItems.length > 0 &&
            (isMarkerSavedLayout ||
              savedLayout.placedItems.length ===
                processed.reduce((sum, item) => sum + item.qty, 0))
          ) {
            const byName = new Map<string, DesignItem[]>();
            const byPartId = new Map<number, DesignItem[]>();
            const byLinkAndPartId = new Map<string, DesignItem[]>();
            for (const item of processed) {
              const itemLink = linkByItemId.get(item.id);
              const repeat = isMarkerSavedLayout ? 1 : item.qty;
              for (let q = 0; q < repeat; q++) {
                const list = byName.get(item.fileName) ?? [];
                list.push(item);
                byName.set(item.fileName, list);
                if (item.cdrSource?.shapeStaticId !== undefined) {
                  const pList = byPartId.get(item.cdrSource.shapeStaticId) ?? [];
                  pList.push(item);
                  byPartId.set(item.cdrSource.shapeStaticId, pList);
                  if (itemLink) {
                    const key = `${itemLink}|${item.cdrSource.shapeStaticId}`;
                    const lpList = byLinkAndPartId.get(key) ?? [];
                    lpList.push(item);
                    byLinkAndPartId.set(key, lpList);
                  }
                }
              }
            }
            const designLinkById = new Map<string, string>();
            for (const d of savedLayout.design ?? []) {
              designLinkById.set(d.idDesignPola.trim(), d.linkDesign.trim());
            }
            const usedIds = new Set<string>();
            const counters = new Map<string, number>();
            const mappedPlaced: PlacedItem[] = [];
            const splitCache = new Map<string, [DesignItem, DesignItem]>();
            const virtualItemsMap = new Map<string, DesignItem>(
              processed.map((it) => [it.id, it]),
            );
            const splitSourceIds = new Set<string>();
            let allMatched = true;
            let totalArtworkArea = 0;

            for (const sp of savedLayout.placedItems) {
              let matched: DesignItem | undefined;
              const resolvedLink =
                sp.linkDesign?.trim() ||
                (sp.idDesignPola ? designLinkById.get(sp.idDesignPola.trim()) : undefined);
              const pickFrom = (pool?: DesignItem[]) =>
                isMarkerSavedLayout
                  ? pool?.[0]
                  : pool?.find((cand) => !usedIds.has(cand.id));

              if (resolvedLink && sp.partId !== undefined) {
                const key = `${resolvedLink}|${sp.partId}`;
                matched = pickFrom(byLinkAndPartId.get(key));
              }
              if (!matched && sp.partId !== undefined) {
                matched = pickFrom(byPartId.get(sp.partId));
              }
              if (!matched) {
                matched = pickFrom(byName.get(sp.fileName));
              }
              if (!matched) {
                allMatched = false;
                break;
              }
              if (!isMarkerSavedLayout) usedIds.add(matched.id);

              let renderItem = matched;
              if (sp.clipHalf === "left" || sp.clipHalf === "right") {
                let halves = splitCache.get(matched.id);
                if (!halves) {
                  halves = await splitDesignItemInHalf(matched);
                  splitCache.set(matched.id, halves);
                  virtualItemsMap.set(halves[0].id, halves[0]);
                  virtualItemsMap.set(halves[1].id, halves[1]);
                }
                splitSourceIds.add(matched.id);
                renderItem = sp.clipHalf === "left" ? halves[0] : halves[1];
              }

              const count = (counters.get(renderItem.id) ?? 0) + 1;
              counters.set(renderItem.id, count);
              totalArtworkArea += sp.wCm * sp.hCm;
              mappedPlaced.push({
                instanceId: `${renderItem.id}_${count}`,
                itemId: renderItem.id,
                fileName: renderItem.fileName,
                sheetIndex: sp.sheetIndex ?? 0,
                xCm: sp.xCm,
                yCm: sp.yCm,
                wCm: sp.wCm,
                hCm: sp.hCm,
                rotated: Boolean(sp.rotated),
                rotationDeg: Number(sp.rotationDeg) || 0,
                ...(sp.origWCm !== undefined ? { origWCm: sp.origWCm } : {}),
                ...(sp.origHCm !== undefined ? { origHCm: sp.origHCm } : {}),
                ...(sp.centerOffsetXCm !== undefined
                  ? { centerOffsetXCm: sp.centerOffsetXCm }
                  : {}),
                ...(sp.centerOffsetYCm !== undefined
                  ? { centerOffsetYCm: sp.centerOffsetYCm }
                  : {}),
              });
            }

            if (allMatched && mappedPlaced.length > 0) {
              const isTubularSaved = Boolean(
                savedLayout.isTurbular ??
                  savedLayout.isTubular ??
                  (savedLayout.placedItems.some((p) => Boolean(p.clipHalf)) ||
                    Boolean(savedLayout.zones && savedLayout.zones.length > 0)),
              );
              // Isi otomatis qty tiap item dari targetSummary (mis. "XL: 5 · L: 8 (52 bagian)")
              if (isMarkerSavedLayout && savedLayout.targetSummary) {
                const qtyBySize = new Map<string, number>();
                const re = /([A-Za-z0-9]+)\s*:\s*(\d+)/g;
                let m: RegExpExecArray | null;
                while ((m = re.exec(savedLayout.targetSummary)) !== null) {
                  const sz = m[1].trim().toUpperCase();
                  const q = Number(m[2]);
                  if (sz && Number.isFinite(q) && q > 0) qtyBySize.set(sz, q);
                }
                if (qtyBySize.size > 0) {
                  for (const it of processed) {
                    const sz =
                      it.sizeGroup?.trim().toUpperCase() ||
                      it.fileName.match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]?.toUpperCase();
                    if (sz && qtyBySize.has(sz)) {
                      it.qty = qtyBySize.get(sz)!;
                      it.sizeGroup = sz;
                    }
                  }
                }
              }
              const nextConfig: GangSheetConfig = {
                ...config,
                rollPreset:
                  savedLayout.rollWidthCm === 30 ||
                  savedLayout.rollWidthCm === 58 ||
                  savedLayout.rollWidthCm === 60
                    ? (String(savedLayout.rollWidthCm) as GangSheetConfig["rollPreset"])
                    : "custom",
                rollWidthCm: savedLayout.rollWidthCm,
                maxSheetLengthCm: 0,
                sideMarginCm: savedLayout.sideMarginCm,
                topBottomMarginCm: savedLayout.topBottomMarginCm,
                gapCm: savedLayout.gapCm,
                allowRotation: savedLayout.allowRotation,
                sparrowRotationMode: isMarkerSavedLayout
                  ? isTubularSaved
                    ? "upright"
                    : "free"
                  : config.sparrowRotationMode,
              };
              const totalLengthCm = savedLayout.totalLengthCm;
              const totalLengthMeter = Number((totalLengthCm / 100).toFixed(2));
              const totalFilmArea = nextConfig.rollWidthCm * totalLengthCm;
              const savedResult: PackingResult = {
                placedItems: mappedPlaced,
                sheets:
                  totalLengthCm > 0
                    ? [
                        {
                          sheetIndex: 0,
                          lengthCm: totalLengthCm,
                          itemsCount: mappedPlaced.length,
                        },
                      ]
                    : [],
                unplacedItemIds: [],
                totalItemsPlaced: mappedPlaced.length,
                totalLengthCm,
                totalLengthMeter,
                efficiencyPercent:
                  typeof savedLayout.efficiencyPercent === "number"
                    ? savedLayout.efficiencyPercent
                    : totalFilmArea > 0
                      ? Number(
                          Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1),
                        )
                      : 0,
                estimatedPrice: Math.round(
                  totalLengthMeter * (nextConfig.pricePerMeter || 0),
                ),
                computeTimeMs: 0,
              };
              const nextPackKey = JSON.stringify({
                items: processed.map((i) => [
                  i.id,
                  i.targetCm.w,
                  i.targetCm.h,
                  i.qty,
                  i.lockOrientation,
                  i.manualRotationDeg,
                  i.enabled !== false,
                ]),
                rollWidthCm: nextConfig.rollWidthCm,
                maxSheetLengthCm: nextConfig.maxSheetLengthCm,
                sideMarginCm: nextConfig.sideMarginCm,
                topBottomMarginCm: nextConfig.topBottomMarginCm,
                gapCm: nextConfig.gapCm,
                packingMode: nextConfig.packingMode,
                allowRotation: nextConfig.allowRotation,
                sparrowRotationMode: nextConfig.sparrowRotationMode ?? "free",
                pricePerMeter: nextConfig.pricePerMeter,
                obstacles: (nextConfig.obstacles ?? []).map((o) => [
                  o.xCm,
                  o.yCm,
                  o.wCm,
                  o.hCm,
                  o.paddingCm,
                ]),
              });
              savedLayoutRef.current = {
                packKey: nextPackKey,
                result: savedResult,
              };
              setConfig(nextConfig);
              setItems(processed);
              setResult(savedResult);
              setSettledPackKey(nextPackKey);
              if (isMarkerSavedLayout) {
                const stacks = Math.max(1, savedLayout.totalGelaran ?? 1);
                const fabricLayers =
                  savedLayout.totalLapis ?? (isTubularSaved ? stacks * 2 : stacks);
                const totalFabricCm =
                  typeof savedLayout.totalKainMeter === "number"
                    ? Number((savedLayout.totalKainMeter * 100).toFixed(2))
                    : Number((totalLengthCm * stacks).toFixed(2));
                const importedBatches: MarkerPlan["batches"] = [
                  {
                    batchIndex: 0,
                    ...(savedComplementLayout
                      ? { batchKind: "primary" as const, batchTitle: "Utama" }
                      : {}),
                    stacks,
                    fabricLayers,
                    setsPerLayer: Math.max(
                      1,
                      Math.round(
                        (savedLayout.hasilSet ?? stacks) /
                          Math.max(1, isTubularSaved ? stacks * 2 : stacks),
                      ),
                    ),
                    lengthCm: totalLengthCm,
                    totalFabricCm,
                    summaryText:
                      savedLayout.batchDetail ||
                      `${mappedPlaced.length} pola di meja`,
                    splitItems: Array.from(splitSourceIds)
                      .map((id) => virtualItemsMap.get(id)?.fileName)
                      .filter((n): n is string => Boolean(n)),
                    ...(savedLayout.zones ? { zones: savedLayout.zones } : {}),
                    ...(() => {
                      if (
                        savedLayout.spreadingSteps &&
                        savedLayout.spreadingSteps.length > 0
                      ) {
                        return { spreadingSteps: savedLayout.spreadingSteps };
                      }
                      const lenStr = totalLengthCm.toFixed(1);
                      if (
                        savedLayout.totalGelaranPerWarna &&
                        savedLayout.totalGelaranPerWarna.length > 0
                      ) {
                        return {
                          spreadingSteps: savedLayout.totalGelaranPerWarna.map(
                            (g, idx) => {
                              const w = String(g.warna ?? "KAIN").trim().toUpperCase();
                              const k = Number(g.kainKe) || 1;
                              const glr = Math.max(1, Number(g.jumlahGelaran) || 1);
                              return `${idx + 1}. [${w} ke-${k}] Gelar ${glr} glr × ${lenStr} cm (0.0–${lenStr} cm · Full)`;
                            },
                          ),
                        };
                      }
                      if (stacks > 0 && totalLengthCm > 0) {
                        return {
                          spreadingSteps: [
                            `1. Gelar ${stacks} glr × ${lenStr} cm (0.0–${lenStr} cm · Full)`,
                          ],
                        };
                      }
                      return {};
                    })(),
                    ...(savedLayout.productionReport
                      ? { productionReport: savedLayout.productionReport }
                      : {}),
                    ...(savedLayout.efficiencySuggestion
                      ? {
                          efficiencySuggestion:
                            savedLayout.efficiencySuggestion,
                        }
                      : {}),
                    result: savedResult,
                  },
                ];

                let combinedTotalFabricCm = totalFabricCm;

                if (
                  savedComplementLayout &&
                  savedComplementLayout.placedItems.length > 0
                ) {
                  const compCounters = new Map<string, number>();
                  const compMappedPlaced: PlacedItem[] = [];
                  const compSplitIds = new Set<string>();
                  let compArtworkArea = 0;
                  let compAllMatched = true;

                  for (const sp of savedComplementLayout.placedItems) {
                    let matched: DesignItem | undefined;
                    const resolvedLink =
                      sp.linkDesign?.trim() ||
                      (sp.idDesignPola
                        ? designLinkById.get(sp.idDesignPola.trim())
                        : undefined);
                    if (resolvedLink && sp.partId !== undefined) {
                      matched = byLinkAndPartId.get(
                        `${resolvedLink}|${sp.partId}`,
                      )?.[0];
                    }
                    if (!matched && sp.partId !== undefined) {
                      matched = byPartId.get(sp.partId)?.[0];
                    }
                    if (!matched) {
                      matched = byName.get(sp.fileName)?.[0];
                    }
                    if (!matched) {
                      compAllMatched = false;
                      break;
                    }

                    let renderItem = matched;
                    if (sp.clipHalf === "left" || sp.clipHalf === "right") {
                      let halves = splitCache.get(matched.id);
                      if (!halves) {
                        halves = await splitDesignItemInHalf(matched);
                        splitCache.set(matched.id, halves);
                        virtualItemsMap.set(halves[0].id, halves[0]);
                        virtualItemsMap.set(halves[1].id, halves[1]);
                      }
                      splitSourceIds.add(matched.id);
                      compSplitIds.add(matched.id);
                      renderItem = sp.clipHalf === "left" ? halves[0] : halves[1];
                    }

                    const cnt = (compCounters.get(renderItem.id) ?? 0) + 1;
                    compCounters.set(renderItem.id, cnt);
                    compArtworkArea += sp.wCm * sp.hCm;
                    compMappedPlaced.push({
                      instanceId: `comp_${renderItem.id}_${cnt}`,
                      itemId: renderItem.id,
                      fileName: renderItem.fileName,
                      sheetIndex: sp.sheetIndex ?? 0,
                      xCm: sp.xCm,
                      yCm: sp.yCm,
                      wCm: sp.wCm,
                      hCm: sp.hCm,
                      rotated: Boolean(sp.rotated),
                      rotationDeg: Number(sp.rotationDeg) || 0,
                      ...(sp.origWCm !== undefined ? { origWCm: sp.origWCm } : {}),
                      ...(sp.origHCm !== undefined ? { origHCm: sp.origHCm } : {}),
                      ...(sp.centerOffsetXCm !== undefined
                        ? { centerOffsetXCm: sp.centerOffsetXCm }
                        : {}),
                      ...(sp.centerOffsetYCm !== undefined
                        ? { centerOffsetYCm: sp.centerOffsetYCm }
                        : {}),
                    });
                  }

                  if (compAllMatched && compMappedPlaced.length > 0) {
                    const compLenCm = savedComplementLayout.totalLengthCm;
                    const compLenM = Number((compLenCm / 100).toFixed(2));
                    const compFilmArea = nextConfig.rollWidthCm * compLenCm;
                    const compStacks = Math.max(
                      1,
                      savedComplementLayout.totalGelaran ?? 1,
                    );
                    const compLayers =
                      savedComplementLayout.totalLapis ??
                      (isTubularSaved ? compStacks * 2 : compStacks);
                    const compFabricCm =
                      savedComplementLayout.totalKainMeter !== undefined
                        ? Number(
                            (savedComplementLayout.totalKainMeter * 100).toFixed(2),
                          )
                        : Number((compLenCm * compStacks).toFixed(2));
                    combinedTotalFabricCm = Number(
                      (combinedTotalFabricCm + compFabricCm).toFixed(2),
                    );
                    const compResult: PackingResult = {
                      placedItems: compMappedPlaced,
                      sheets:
                        compLenCm > 0
                          ? [
                              {
                                sheetIndex: 0,
                                lengthCm: compLenCm,
                                itemsCount: compMappedPlaced.length,
                              },
                            ]
                          : [],
                      unplacedItemIds: [],
                      totalItemsPlaced: compMappedPlaced.length,
                      totalLengthCm: compLenCm,
                      totalLengthMeter: compLenM,
                      efficiencyPercent:
                        savedComplementLayout.efficiencyPercent ??
                        (compFilmArea > 0
                          ? Number(
                              Math.min(
                                100,
                                (compArtworkArea / compFilmArea) * 100,
                              ).toFixed(1),
                            )
                          : 0),
                      estimatedPrice: Number(
                        (compLenM * nextConfig.pricePerMeter).toFixed(2),
                      ),
                      computeTimeMs: 0,
                    };
                    importedBatches.push({
                      batchIndex: 1,
                      batchKind: "complement",
                      batchTitle: "Pelengkap Sisa",
                      stacks: compStacks,
                      fabricLayers: compLayers,
                      setsPerLayer: Math.max(
                        1,
                        savedComplementLayout.hasilSet ?? compMappedPlaced.length,
                      ),
                      lengthCm: compLenCm,
                      totalFabricCm: compFabricCm,
                      summaryText:
                        savedComplementLayout.batchDetail ||
                        `${compMappedPlaced.length} pola pelengkap`,
                      splitItems: Array.from(compSplitIds)
                        .map((id) => virtualItemsMap.get(id)?.fileName)
                        .filter((n): n is string => Boolean(n)),
                      ...(savedComplementLayout.zones
                        ? { zones: savedComplementLayout.zones }
                        : {}),
                      ...(savedComplementLayout.spreadingSteps
                        ? { spreadingSteps: savedComplementLayout.spreadingSteps }
                        : {}),
                      ...(savedComplementLayout.productionReport
                        ? {
                            productionReport:
                              savedComplementLayout.productionReport,
                          }
                        : {}),
                      result: compResult,
                    });
                  }
                }

                const importedPlan: MarkerPlan = {
                  batches: importedBatches,
                  totalStacks: stacks,
                  totalFabricLayers: fabricLayers,
                  tubularMode: isTubularSaved,
                  totalFabricCm: combinedTotalFabricCm,
                  baseSummaryText:
                    savedLayout.targetSummary || `${mappedPlaced.length} pola`,
                  splitSourceIds: Array.from(splitSourceIds),
                };
                setMarkerMode(true);
                setMarkerTubularMode(isTubularSaved);
                setMarkerAllowSplit2(isTubularSaved);
                setMarkerPlan(importedPlan);
                setMarkerVirtualItems(Array.from(virtualItemsMap.values()));
                setMarkerBatchIndex(0);
              }
              appliedSavedLayout = true;
            }
          }

          if (!appliedSavedLayout) {
            setItems((prev) => [...prev, ...processed]);
          }
        }

        if (data.unmatched && data.unmatched.length > 0) {
          setUploadError(
            `Sebagian kodeBagian tidak ditemukan QR-nya di CDR: ${data.unmatched.join(', ')}`
          );
        } else if (processed.length === 0) {
          setUploadError('Tidak ada desain yang cocok antara JSON dan QR Code di CDR.');
        }
      } catch (err) {
        setUploadError(
          err instanceof Error
            ? err.message
            : 'Gagal memproses file JSON ERP AJT.'
        );
      } finally {
        setIsProcessingFiles(false);
        setProcessingMessage(null);
      }
    },
    [trimFile, config],
  );

  const handleImportCorelSelection = useCallback(
    async (mode: "merged" | "separate") => {
      setUploadError(null);
      setIsProcessingFiles(true);
      setProcessingMessage(
        mode === "separate"
          ? "Mengambil seleksi CorelDRAW (pisah per objek)..."
          : "Mengambil seleksi aktif dari CorelDRAW...",
      );
      try {
        const res = await fetch("/api/corel-selection", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode }),
        });
        const data = (await res.json()) as {
          engine?: string;
          docName?: string;
          files?: Array<{
            fileName: string;
            base64: string;
            svgText?: string;
            widthCm?: number;
            exportDpi?: number;
          }>;
          error?: string;
        };

        if (!res.ok || !data.files || data.files.length === 0) {
          setUploadError(
            data.error || "Gagal mengambil seleksi dari CorelDRAW.",
          );
          return;
        }

        const processed: DesignItem[] = [];
        for (let i = 0; i < data.files.length; i++) {
          const converted = data.files[i];
          setProcessingMessage(
            data.files.length > 1
              ? `Memproses & auto-trim (${i + 1}/${data.files.length})...`
              : "Memproses & auto-trim gambar...",
          );
          const binaryStr = atob(converted.base64);
          const bytes = new Uint8Array(binaryStr.length);
          for (let idx = 0; idx < binaryStr.length; idx++) {
            bytes[idx] = binaryStr.charCodeAt(idx);
          }
          const pngFile = new File([bytes], converted.fileName, {
            type: "image/png",
          });

          const trimmed = await trimFile(pngFile);
          const effectiveDpi =
            converted.exportDpi && converted.exportDpi > 0
              ? converted.exportDpi
              : DEFAULT_DPI;
          const trimRatioW =
            trimmed.originalPx.w > 0
              ? trimmed.trimmedPx.w / trimmed.originalPx.w
              : 1;
          const defaultW = Math.max(
            0.5,
            converted.widthCm && converted.widthCm > 0
              ? Number(
                  (
                    converted.widthCm * (trimRatioW < 0.96 ? trimRatioW : 1)
                  ).toFixed(1),
                )
              : pxToCmAtDpi(trimmed.trimmedPx.w, effectiveDpi),
          );
          const defaultH = calculateHeightFromWidth(
            defaultW,
            trimmed.trimmedPx.w,
            trimmed.trimmedPx.h,
          );
          const dpi = calculateDpi(trimmed.trimmedPx.w, defaultW);
          const vectorSvg = converted.svgText;
          let vectorViewBox;
          if (vectorSvg) {
            const meta = measureSvgContentMeta(vectorSvg);
            vectorViewBox = computeTrimmedViewBox(
              meta.viewBox,
              trimmed.originalPx,
              trimmed.trimBox,
              trimmed.trimmedPx,
            );
          }

          processed.push({
            id: `item_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
            fileName: pngFile.name,
            fileSize: pngFile.size,
            originalPx: trimmed.originalPx,
            trimmedPx: trimmed.trimmedPx,
            trimBox: trimmed.trimBox,
            targetCm: { w: defaultW, h: defaultH },
            qty: 1,
            lockOrientation: false,
            manualRotationDeg: 0,
            dpi,
            dpiWarning: vectorSvg ? false : dpi < LOW_DPI_THRESHOLD,
            trimmedBlob: trimmed.trimmedBlob,
            objectUrl: URL.createObjectURL(trimmed.trimmedBlob),
            alphaMask: trimmed.alphaMask,
            vectorSvg,
            vectorViewBox,
            isVector: Boolean(vectorSvg),
          });
        }

        setItems((prev) => [...prev, ...processed]);
      } catch (err) {
        setUploadError(
          err instanceof Error
            ? `Gagal mengambil seleksi CorelDRAW: ${err.message}`
            : "Gagal mengambil seleksi CorelDRAW.",
        );
      } finally {
        setIsProcessingFiles(false);
        setProcessingMessage(null);
      }
    },
    [trimFile],
  );

  const handleUpdateItemWidth = useCallback((id: string, widthCm: number) => {
    const safeW = Math.max(0.5, Math.min(200, widthCm));
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const h = calculateHeightFromWidth(
          safeW,
          item.trimmedPx.w,
          item.trimmedPx.h,
        );
        const dpi = calculateDpi(item.trimmedPx.w, safeW);
        return {
          ...item,
          targetCm: { w: safeW, h },
          userResized: true,
          dpi,
          dpiWarning: dpi < LOW_DPI_THRESHOLD,
        };
      }),
    );
  }, []);

  const handleResetItemWidthTo300Dpi = useCallback((id: string) => {
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const defaultW = Math.max(
          0.5,
          pxToCmAtDpi(item.trimmedPx.w, DEFAULT_DPI),
        );
        const h = calculateHeightFromWidth(
          defaultW,
          item.trimmedPx.w,
          item.trimmedPx.h,
        );
        const dpi = calculateDpi(item.trimmedPx.w, defaultW);
        return {
          ...item,
          targetCm: { w: defaultW, h },
          userResized: false,
          dpi,
          dpiWarning: dpi < LOW_DPI_THRESHOLD,
        };
      }),
    );
  }, []);

  const handleUpdateItemQty = useCallback((id: string, qty: number) => {
    setItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, qty } : item)),
    );
  }, []);

  const handleToggleItemLock = useCallback((id: string) => {
    setItems((prev) =>
      prev.map((item) =>
        item.id === id
          ? { ...item, lockOrientation: !item.lockOrientation }
          : item,
      ),
    );
  }, []);

  const handleSetItemRotation = useCallback(
    async (id: string, rawAngleDeg: number) => {
      const normalized = ((Math.round(rawAngleDeg) % 360) + 360) % 360;
      const target = itemsRef.current.find((i) => i.id === id);
      if (!target) return;

      const prevAngle = target.manualRotationDeg ?? 0;
      if (normalized === prevAngle) return;

      const prevWasFine = prevAngle % 90 !== 0;
      const nextIsFine = normalized % 90 !== 0;

      // Fast path: switching between 0/90/180/270 without prior fine rotation
      if (!prevWasFine && !nextIsFine) {
        setItems((prev) =>
          prev.map((item) =>
            item.id === id ? { ...item, manualRotationDeg: normalized } : item,
          ),
        );
        return;
      }

      const baseBlob = target.baseTrimmedBlob ?? target.trimmedBlob;
      const basePx = target.baseTrimmedPx ?? target.trimmedPx;
      const cmPerPx = target.targetCm.w / Math.max(1, target.trimmedPx.w);

      try {
        if (!nextIsFine) {
          // Restore crisp 0° base blob and apply 0/90/180/270 via packer
          const baseFile = new File([baseBlob], target.fileName, {
            type: "image/png",
          });
          const trimmed = await trimFile(baseFile);
          const restoredW = Math.max(
            0.5,
            Number((trimmed.trimmedPx.w * cmPerPx).toFixed(1)),
          );
          const restoredH = calculateHeightFromWidth(
            restoredW,
            trimmed.trimmedPx.w,
            trimmed.trimmedPx.h,
          );
          const dpi = calculateDpi(trimmed.trimmedPx.w, restoredW);
          const newUrl = URL.createObjectURL(trimmed.trimmedBlob);

          setItems((prev) =>
            prev.map((item) => {
              if (item.id !== id) return item;
              URL.revokeObjectURL(item.objectUrl);
              return {
                ...item,
                trimmedPx: trimmed.trimmedPx,
                trimBox: trimmed.trimBox,
                trimmedBlob: trimmed.trimmedBlob,
                objectUrl: newUrl,
                alphaMask: trimmed.alphaMask,
                baseTrimmedBlob: baseBlob,
                baseTrimmedPx: basePx,
                targetCm: { w: restoredW, h: restoredH },
                dpi,
                dpiWarning: item.isVector ? false : dpi < LOW_DPI_THRESHOLD,
                manualRotationDeg: normalized,
              };
            }),
          );
        } else {
          // Fine angle (e.g. 10°, 20°, 30°...): rotate from original 0° base blob
          const rotatedFile = await rotatePngBlobByAngle(
            baseBlob,
            normalized,
            target.fileName,
          );
          const trimmed = await trimFile(rotatedFile);
          const newW = Math.max(
            0.5,
            Number((trimmed.trimmedPx.w * cmPerPx).toFixed(1)),
          );
          const newH = calculateHeightFromWidth(
            newW,
            trimmed.trimmedPx.w,
            trimmed.trimmedPx.h,
          );
          const dpi = calculateDpi(trimmed.trimmedPx.w, newW);
          const newUrl = URL.createObjectURL(trimmed.trimmedBlob);

          setItems((prev) =>
            prev.map((item) => {
              if (item.id !== id) return item;
              URL.revokeObjectURL(item.objectUrl);
              return {
                ...item,
                trimmedPx: trimmed.trimmedPx,
                trimBox: trimmed.trimBox,
                trimmedBlob: trimmed.trimmedBlob,
                objectUrl: newUrl,
                alphaMask: trimmed.alphaMask,
                baseTrimmedBlob: baseBlob,
                baseTrimmedPx: basePx,
                targetCm: { w: newW, h: newH },
                dpi,
                dpiWarning: item.isVector ? false : dpi < LOW_DPI_THRESHOLD,
                manualRotationDeg: normalized,
              };
            }),
          );
        }
      } catch (err) {
        console.error("Rotation error:", err);
      }
    },
    [trimFile],
  );

  const handleToggleItemEnabled = useCallback((id: string) => {
    setItems((prev) =>
      prev.map((item) =>
        item.id === id ? { ...item, enabled: item.enabled === false ? true : false } : item,
      ),
    );
  }, []);

  const handleConfirmRegions = useCallback(
    async (
      sourceItem: DesignItem,
      selectedRegions: ImageRegion[],
      replaceOriginal: boolean,
    ) => {
      setUploadError(null);
      setIsProcessingFiles(true);
      setProcessingMessage(
        `Memotong ${selectedRegions.length} bagian dari ${sourceItem.fileName}...`,
      );
      try {
        const baseName = sourceItem.fileName.replace(/\.[^.]+$/, "");
        const cmPerPxX =
          sourceItem.targetCm.w / Math.max(1, sourceItem.trimmedPx.w);

        const newItems = await Promise.all(
          selectedRegions.map(async (reg, idx) => {
            const partName = `${baseName}_bagian${idx + 1}.png`;
            const croppedFile = await cropRegionToPngFile(
              sourceItem.trimmedBlob,
              reg,
              partName,
            );
            const trimmed = await trimFile(croppedFile);

            // Preserve exact 1:1 physical cm scale from parent item
            const croppedW = Math.max(
              0.5,
              Number((trimmed.trimmedPx.w * cmPerPxX).toFixed(1)),
            );
            const croppedH = calculateHeightFromWidth(
              croppedW,
              trimmed.trimmedPx.w,
              trimmed.trimmedPx.h,
            );
            const dpi = calculateDpi(trimmed.trimmedPx.w, croppedW);

            let vectorViewBox;
            if (sourceItem.vectorSvg && sourceItem.vectorViewBox) {
              const regionVb = computeCroppedViewBox(
                sourceItem.vectorViewBox,
                sourceItem.trimmedPx.w,
                sourceItem.trimmedPx.h,
                reg,
              );
              vectorViewBox = computeTrimmedViewBox(
                regionVb,
                trimmed.originalPx,
                trimmed.trimBox,
                trimmed.trimmedPx,
              );
            }

            let pdfSource: PdfSourceRef | undefined;
            if (sourceItem.pdfSource) {
              const regionBoxPt = computeCroppedPdfBoxPt(
                sourceItem.pdfSource.cropBoxPt,
                sourceItem.trimmedPx.w,
                sourceItem.trimmedPx.h,
                reg,
              );
              const trimmedBoxPt = computeCroppedPdfBoxPt(
                regionBoxPt,
                trimmed.originalPx.w,
                trimmed.originalPx.h,
                {
                  x: trimmed.trimBox.minX,
                  y: trimmed.trimBox.minY,
                  w: trimmed.trimmedPx.w,
                  h: trimmed.trimmedPx.h,
                },
              );
              pdfSource = {
                pdfBytes: sourceItem.pdfSource.pdfBytes,
                pageIndex: sourceItem.pdfSource.pageIndex,
                cropBoxPt: trimmedBoxPt,
              };
            }

            const item: DesignItem = {
              id: `item_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
              fileName: partName,
              fileSize: croppedFile.size,
              originalPx: trimmed.originalPx,
              trimmedPx: trimmed.trimmedPx,
              trimBox: trimmed.trimBox,
              targetCm: { w: croppedW, h: croppedH },
              qty: 1,
              lockOrientation: false,
              manualRotationDeg: 0,
              dpi,
              dpiWarning:
                sourceItem.vectorSvg || pdfSource
                  ? false
                  : dpi < LOW_DPI_THRESHOLD,
              trimmedBlob: trimmed.trimmedBlob,
              objectUrl: URL.createObjectURL(trimmed.trimmedBlob),
              alphaMask: trimmed.alphaMask,
              vectorSvg: sourceItem.vectorSvg,
              vectorViewBox,
              isVector: Boolean(sourceItem.vectorSvg || pdfSource),
              pdfSource,
            };
            return item;
          }),
        );

        setItems((prev) => {
          if (replaceOriginal) {
            const idx = prev.findIndex((i) => i.id === sourceItem.id);
            if (idx !== -1) {
              URL.revokeObjectURL(prev[idx].objectUrl);
              const next = [...prev];
              next.splice(idx, 1, ...newItems);
              return next;
            }
          }
          return [...prev, ...newItems];
        });
      } catch (err) {
        setUploadError(
          err instanceof Error
            ? `Gagal memotong bagian desain: ${err.message}`
            : "Gagal memotong bagian desain.",
        );
      } finally {
        setIsProcessingFiles(false);
        setProcessingMessage(null);
      }
    },
    [trimFile],
  );

  const handleRemoveItem = useCallback((id: string) => {
    setItems((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target) {
        URL.revokeObjectURL(target.objectUrl);
      }
      return prev.filter((i) => i.id !== id);
    });
  }, []);

  const handleResetAll = useCallback(() => {
    setItems((prev) => {
      prev.forEach((i) => URL.revokeObjectURL(i.objectUrl));
      return [];
    });
    setMarkerMode(false);
    setMarkerPlan(null);
    setMarkerVirtualItems((prev) => {
      prev.forEach((i) => {
        if (i.id.endsWith("__L") || i.id.endsWith("__R")) {
          URL.revokeObjectURL(i.objectUrl);
        }
      });
      return [];
    });
    setMarkerBatchIndex(0);
    setMarkerColorDemands([]);
    setUploadError(null);
    setExportError(null);
  }, []);

  const handleUpdateConfig = useCallback((patch: Partial<GangSheetConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  const activeMarkerBatch =
    markerMode && markerPlan
      ? (markerPlan.batches[markerBatchIndex] ?? markerPlan.batches[0] ?? null)
      : null;

  const displayItems =
    markerMode && activeMarkerBatch && markerVirtualItems.length > 0
      ? markerVirtualItems
      : itemsWithValidation;
  const exportItems =
    markerMode && activeMarkerBatch && markerVirtualItems.length > 0
      ? markerVirtualItems
      : items;
  const hasDualMarkerCanvas = Boolean(
    markerMode &&
      markerPlan &&
      markerPlan.batches.length === 2 &&
      markerPlan.batches[1]?.batchKind === "complement",
  );

  const displayResult = useMemo<PackingResult>(() => {
    if (hasDualMarkerCanvas && markerPlan) {
      const b0 = markerPlan.batches[0];
      const b1 = markerPlan.batches[1];
      const mergedPlaced: PlacedItem[] = [
        ...b0.result.placedItems.map((p) => ({ ...p, sheetIndex: 0 })),
        ...b1.result.placedItems.map((p) => ({ ...p, sheetIndex: 1 })),
      ];
      const combinedLenCm = Number((b0.lengthCm + b1.lengthCm).toFixed(2));
      return {
        placedItems: mergedPlaced,
        sheets: [
          {
            sheetIndex: 0,
            lengthCm: b0.lengthCm,
            itemsCount: b0.result.placedItems.length,
          },
          {
            sheetIndex: 1,
            lengthCm: b1.lengthCm,
            itemsCount: b1.result.placedItems.length,
          },
        ],
        unplacedItemIds: [],
        totalItemsPlaced: mergedPlaced.length,
        totalLengthCm: combinedLenCm,
        totalLengthMeter: Number((combinedLenCm / 100).toFixed(2)),
        efficiencyPercent: activeMarkerBatch
          ? activeMarkerBatch.result.efficiencyPercent
          : b0.result.efficiencyPercent,
        estimatedPrice: Number(
          ((combinedLenCm / 100) * config.pricePerMeter).toFixed(2),
        ),
        computeTimeMs: b0.result.computeTimeMs + b1.result.computeTimeMs,
      };
    }
    return activeMarkerBatch ? activeMarkerBatch.result : result;
  }, [hasDualMarkerCanvas, markerPlan, activeMarkerBatch, result, config.pricePerMeter]);

  const handleUpdateItemSizeGroup = useCallback(
    (id: string, sizeGroup: string) => {
      setItems((prev) =>
        prev.map((i) =>
          i.id === id
            ? { ...i, sizeGroup: sizeGroup.trim().toUpperCase() || undefined }
            : i,
        ),
      );
    },
    [],
  );

  const handleBulkUpdateSizeQty = useCallback(
    (sizeGroup: string, qty: number) => {
      const safeQty = Math.max(1, Math.min(5000, Math.round(qty)));
      const targetKey = sizeGroup.trim().toUpperCase();
      setItems((prev) =>
        prev.map((i) => {
          const itemKey =
            i.sizeGroup?.trim().toUpperCase() ||
            i.fileName.match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]?.toUpperCase() ||
            "SEMUA";
          if (targetKey === "SEMUA" || itemKey === targetKey) {
            return { ...i, qty: safeQty };
          }
          return i;
        }),
      );
    },
    [],
  );

  const handleRunMarkerPlan = useCallback(async () => {
    if (items.length === 0) return;
    setUploadError(null);
    setExportError(null);
    setIsPlanningMarker(true);
    setMarkerProgress("Memulai perhitungan Pola Potong (5–6 m)...");
    try {
      const { plan, virtualItems } = await planMarkerLayers(items, config, {
        minLengthCm: Math.max(100, markerMinLengthCm),
        maxLengthCm: Math.max(markerMinLengthCm + 10, markerMaxLengthCm),
        allowSplit2: markerAllowSplit2,
        tubularMode: markerTubularMode,
        batchStrategy: markerBatchStrategy,
        colorDemands:
          markerColorDemands.length > 0 ? markerColorDemands : undefined,
        onProgress: setMarkerProgress,
      });
      setMarkerPlan(plan);
      setMarkerVirtualItems(virtualItems);
      setMarkerBatchIndex(0);
    } catch (err) {
      setUploadError(
        err instanceof Error
          ? err.message
          : "Gagal menghitung Mode Pola Potong (5–6 m).",
      );
    } finally {
      setIsPlanningMarker(false);
      setMarkerProgress(null);
    }
  }, [
    items,
    config,
    markerAllowSplit2,
    markerBatchStrategy,
    markerTubularMode,
    markerMinLengthCm,
    markerMaxLengthCm,
    markerColorDemands,
  ]);

  const handleChangeMarkerColorDemands = useCallback(
    (rows: ColorDemandRow[]) => {
      setMarkerColorDemands(rows);
      if (rows.length === 0) return;
      const totalBySize = new Map<string, number>();
      for (const r of rows) {
        for (const [sz, qty] of Object.entries(r.qtyBySize)) {
          const k = sz.trim().toUpperCase();
          totalBySize.set(k, (totalBySize.get(k) ?? 0) + Math.max(0, Math.round(Number(qty) || 0)));
        }
      }
      setItems((prev) =>
        prev.map((it) => {
          const sg =
            it.sizeGroup?.trim().toUpperCase() ||
            it.fileName.match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]?.toUpperCase() ||
            "ALL";
          const tot = totalBySize.get(sg);
          if (tot !== undefined && tot > 0) {
            return { ...it, qty: tot };
          }
          return it;
        }),
      );
    },
    [],
  );

  const handleApplyEfficiencySuggestion = useCallback(
    async (suggestion: EfficiencySuggestion) => {
      const addBySize = new Map<string, number>();
      for (const a of suggestion.additions) {
        const k = a.ukuran.trim().toUpperCase();
        addBySize.set(k, (addBySize.get(k) ?? 0) + a.tambah);
      }
      const nextItems = items.map((it) => {
        const sg =
          it.sizeGroup?.trim().toUpperCase() ||
          it.fileName.match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]?.toUpperCase() ||
          "";
        const add = addBySize.get(sg) ?? 0;
        return add > 0 ? { ...it, qty: it.qty + add } : it;
      });
      setItems(nextItems);

      // Sinkronkan juga daftar Order per Warna jika sedang aktif
      let nextColorDemands = markerColorDemands;
      if (markerColorDemands.length > 0) {
        nextColorDemands = markerColorDemands.map((r) => ({
          ...r,
          qtyBySize: { ...r.qtyBySize },
        }));
        for (const [sz, add] of addBySize.entries()) {
          if (add <= 0) continue;
          const targetIdx = nextColorDemands.findIndex(
            (r) => (r.qtyBySize[sz] ?? 0) > 0,
          );
          const idx = targetIdx >= 0 ? targetIdx : nextColorDemands.length - 1;
          nextColorDemands[idx].qtyBySize[sz] =
            (nextColorDemands[idx].qtyBySize[sz] ?? 0) + add;
        }
        setMarkerColorDemands(nextColorDemands);
      }

      setIsPlanningMarker(true);
      setMarkerProgress("Menerapkan saran optimasi 100%...");
      try {
        const { plan, virtualItems } = await planMarkerLayers(nextItems, config, {
          minLengthCm: Math.max(100, markerMinLengthCm),
          maxLengthCm: Math.max(markerMinLengthCm + 10, markerMaxLengthCm),
          allowSplit2: markerAllowSplit2,
          tubularMode: markerTubularMode,
          batchStrategy: markerBatchStrategy,
          colorDemands:
            nextColorDemands.length > 0 ? nextColorDemands : undefined,
          onProgress: setMarkerProgress,
        });
        setMarkerPlan(plan);
        setMarkerVirtualItems(virtualItems);
        setMarkerBatchIndex(0);
      } catch (err) {
        setUploadError(
          err instanceof Error
            ? err.message
            : "Gagal menerapkan saran optimasi.",
        );
      } finally {
        setIsPlanningMarker(false);
        setMarkerProgress(null);
      }
    },
    [
      items,
      config,
      markerMinLengthCm,
      markerMaxLengthCm,
      markerAllowSplit2,
      markerTubularMode,
      markerBatchStrategy,
      markerColorDemands,
    ],
  );

  const handleExportPdf = useCallback(async () => {
    setExportError(null);
    setIsExportingPdf(true);
    try {
      await exportPdf1To1(exportItems, config, displayResult, {
        drawPageBorder: markerMode,
      });
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : "Gagal mengekspor PDF 1:1.",
      );
    } finally {
      setIsExportingPdf(false);
    }
  }, [exportItems, config, displayResult, markerMode]);

  const handleExportCdr = useCallback(async () => {
    if (!namaLayout.trim()) {
      setExportError("Nama Layout wajib diisi terlebih dahulu sebelum Download CDR.");
      return;
    }
    setExportError(null);
    setIsExportingCdr(true);
    try {
      await exportCdrNativeCmyk(
        exportItems,
        config,
        displayResult,
        namaLayout.trim(),
        {
          drawPageBorder: markerMode,
        },
      );
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : "Gagal mengekspor CDR CMYK 1:1.",
      );
    } finally {
      setIsExportingCdr(false);
    }
  }, [
    exportItems,
    config,
    displayResult,
    namaLayout,
    markerMode,
  ]);

  const handleExportJson = useCallback(() => {
    if (!namaLayout.trim()) {
      setExportError("Nama Layout wajib diisi terlebih dahulu sebelum Download JSON.");
      return;
    }
    setExportError(null);
    try {
      exportLayoutMetadataJson(namaLayout, displayResult.totalLengthCm, catatan);
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : "Gagal mengekspor file JSON.",
      );
    }
  }, [namaLayout, displayResult.totalLengthCm, catatan]);

  const activeMarkerSummary = useMemo<MarkerPreviewSummary | null>(() => {
    if (!markerMode || !markerPlan || !activeMarkerBatch) return null;
    // Ambil teks "Total XX set (+Y cadangan)" atau "0 lebih (pas)" jika tersedia di summaryText
    const totalMatch = activeMarkerBatch.summaryText.match(
      /Total\s+\d+\s+(?:set|pcs)\s*\(\+\d+\s+cadangan[^)]*\)/i,
    );
    const pasMatch = activeMarkerBatch.summaryText.match(/0\s+lebih\s*\(pas\)/i);
    const mult = markerPlan.tubularMode ? 2 : 1;
    const prodRep = activeMarkerBatch.productionReport;
    const batchProduced = activeMarkerBatch.stacks * activeMarkerBatch.setsPerLayer * mult;
    const producedSummary = prodRep
      ? `${prodRep.pcsJadi} pcs · ${prodRep.bagianJadi} bagian (${prodRep.sisaBagian > 0 ? `+${prodRep.sisaBagian} sisa` : "0 sisa"})`
      : totalMatch
        ? totalMatch[0].replace(/^Total\s+/i, "")
        : pasMatch
          ? `${batchProduced} set (0 lebih)`
          : `${batchProduced} set (0 lebih)`;
    return {
      batchLabel: activeMarkerBatch.batchTitle
        ? `Layout ${activeMarkerBatch.batchIndex + 1} · ${activeMarkerBatch.batchTitle}`
        : `Batch ${activeMarkerBatch.batchIndex + 1}/${markerPlan.batches.length}`,
      stacks: activeMarkerBatch.stacks,
      fabricLayers:
        activeMarkerBatch.fabricLayers ??
        (markerPlan.tubularMode
          ? activeMarkerBatch.stacks * 2
          : activeMarkerBatch.stacks),
      tubularMode: Boolean(markerPlan.tubularMode),
      totalFabricMeter: Number((markerPlan.totalFabricCm / 100).toFixed(2)),
      batchFabricMeter: Number((activeMarkerBatch.totalFabricCm / 100).toFixed(2)),
      targetSummary: markerPlan.baseSummaryText,
      batchDetail: activeMarkerBatch.summaryText,
      producedSummary,
      hasilJadiSummary: prodRep?.byColor?.length
        ? prodRep.byColor.map(
            (c) =>
              `${c.warna}: ${c.pcsPerSize.join(", ")} pcs (${(c.totalFabricCm / 100).toFixed(2)} m${c.sisaBagian > 0 ? ` · +${c.sisaBagian} sisa` : " · pas"})`,
          )
        : prodRep?.pcsPerSize?.length
          ? [`Total: ${prodRep.pcsPerSize.join(", ")} pcs`]
          : undefined,
      zones: activeMarkerBatch.zones,
      spreadingSteps: activeMarkerBatch.spreadingSteps,
      sisaDetail: activeMarkerBatch.productionReport?.sisaDetail,
      efficiencySuggestion: activeMarkerBatch.efficiencySuggestion?.summaryText,
    };
  }, [markerMode, markerPlan, activeMarkerBatch]);

  const handleExportPreview = useCallback(
    async (darkBg: boolean) => {
      if (!namaLayout.trim()) {
        setExportError(
          "Nama Layout wajib diisi terlebih dahulu sebelum Download Gambar Preview.",
        );
        return;
      }
      setExportError(null);
      setIsExportingPreview(true);
      try {
        await exportPreviewOverviewPng(
          exportItems,
          config,
          displayResult,
          darkBg,
          namaLayout,
          activeMarkerSummary ?? undefined,
        );
      } catch (err) {
        setExportError(
          err instanceof Error ? err.message : "Gagal mengekspor gambar preview.",
        );
      } finally {
        setIsExportingPreview(false);
      }
    },
    [exportItems, config, displayResult, namaLayout, activeMarkerSummary],
  );

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-slate-50 text-slate-900">
      {/* Top Bar */}
      <header className="flex shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-600 text-white">
            <Layers className="h-4 w-4" />
          </div>
          <div>
            <h1 className="text-sm font-bold leading-tight text-slate-900">
              Auto Gang Sheet Builder
            </h1>
            <p className="text-[11px] text-slate-500">
              Otomatisasi Layouting DTF • Auto-Trim, MaxRects &amp; True-Shape
              1:1 RIP Export
            </p>
          </div>
        </div>
        <div className="hidden items-center gap-2 text-xs text-slate-500 sm:flex">
          <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 font-medium text-emerald-700">
            Client-Side Web Worker
          </span>
        </div>
      </header>

      {/* Main Split View: 40% Left / 60% Right on Desktop */}
      <main className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[40%_60%] lg:overflow-hidden">
        <div className="min-h-0 lg:h-full">
          <DesignListPanel
            items={itemsWithValidation}
            config={config}
            isProcessingFiles={isProcessingFiles}
            processingMessage={processingMessage}
            uploadError={uploadError}
            onFilesSelected={handleFilesSelected}
            onJsonFileSelected={handleJsonFileSelected}
            onImportCorelSelection={handleImportCorelSelection}
            onUpdateItemWidth={handleUpdateItemWidth}
            onResetItemWidthTo300Dpi={handleResetItemWidthTo300Dpi}
            onUpdateItemQty={handleUpdateItemQty}
            onToggleItemLock={handleToggleItemLock}
            onToggleItemEnabled={handleToggleItemEnabled}
            onSetItemRotation={handleSetItemRotation}
            onOpenRegionPicker={setRegionPickerItem}
            onRemoveItem={handleRemoveItem}
            onResetAll={handleResetAll}
            onUpdateConfig={handleUpdateConfig}
            namaLayout={namaLayout}
            catatan={catatan}
            onChangeNamaLayout={setNamaLayout}
            onChangeCatatan={setCatatan}
            markerMode={markerMode}
            onToggleMarkerMode={(enabled) => {
              setMarkerMode(enabled);
              if (enabled) {
                setMarkerTubularMode(true);
                setMarkerAllowSplit2(true);
                setMarkerBatchStrategy("single_batch");
                setMarkerMinLengthCm(500);
                setMarkerMaxLengthCm(600);
                handleUpdateConfig({
                  sparrowRotationMode: "upright",
                  maxSheetLengthCm: 0,
                  sideMarginCm: 0,
                  topBottomMarginCm: 0,
                  gapCm: 0,
                  ...(config.rollWidthCm === 60
                    ? { rollPreset: "custom", rollWidthCm: 108 }
                    : {}),
                });
              } else {
                handleUpdateConfig({ sparrowRotationMode: "free" });
              }
            }}
            markerAllowSplit2={markerAllowSplit2}
            onToggleMarkerAllowSplit2={setMarkerAllowSplit2}
            markerBatchStrategy={markerBatchStrategy}
            onChangeMarkerBatchStrategy={setMarkerBatchStrategy}
            markerTubularMode={markerTubularMode}
            onToggleMarkerTubularMode={(isTubular) => {
              setMarkerTubularMode(isTubular);
              setMarkerAllowSplit2(isTubular);
              if (!isTubular && markerBatchStrategy === "stepped_zones") {
                setMarkerBatchStrategy("single_batch");
              } else if (isTubular) {
                setMarkerBatchStrategy("stepped_zones");
              }
              handleUpdateConfig({
                sparrowRotationMode: isTubular ? "upright" : "free",
                maxSheetLengthCm: 0,
                sideMarginCm: 0,
                topBottomMarginCm: 0,
                gapCm: 0,
              });
            }}
            markerMinLengthCm={markerMinLengthCm}
            markerMaxLengthCm={markerMaxLengthCm}
            onChangeMarkerMinLengthCm={setMarkerMinLengthCm}
            onChangeMarkerMaxLengthCm={setMarkerMaxLengthCm}
            onUpdateItemSizeGroup={handleUpdateItemSizeGroup}
            onBulkUpdateSizeQty={handleBulkUpdateSizeQty}
            markerPlan={markerPlan}
            markerBatchIndex={markerBatchIndex}
            onSelectMarkerBatch={setMarkerBatchIndex}
            isPlanningMarker={isPlanningMarker}
            markerProgress={markerProgress}
            onRunMarkerPlan={handleRunMarkerPlan}
            markerColorDemands={markerColorDemands}
            onChangeMarkerColorDemands={handleChangeMarkerColorDemands}
            onApplyEfficiencySuggestion={handleApplyEfficiencySuggestion}
          />
        </div>

        <div className="min-h-[520px] lg:h-full lg:min-h-0">
          <PreviewCanvasPanel
            items={displayItems}
            config={config}
            result={displayResult}
            markerSummary={activeMarkerSummary}
            markerZones={activeMarkerBatch?.zones}
            markerSpreadingSteps={activeMarkerBatch?.spreadingSteps}
            markerBatches={
              markerMode && markerPlan && markerPlan.batches.length > 1
                ? markerPlan.batches
                : undefined
            }
            markerBatchIndex={markerBatchIndex}
            onSelectMarkerBatch={setMarkerBatchIndex}
            isLoading={isProcessingFiles || isPlanningMarker || (!markerMode && isPacking)}
            loadingText={
              isProcessingFiles
                ? processingMessage || "Memproses & memotong file desain..."
                : isPlanningMarker
                  ? markerProgress || "Menghitung Pola Potong 5–6 m & tumpukan..."
                  : config.packingMode === "ultra"
                    ? "Mode Super Hemat: mencari panjang roll terpendek..."
                    : "Menyusun desain ke kanvas..."
            }
            isExportingPdf={isExportingPdf}
            isExportingCdr={isExportingCdr}
            isExportingPreview={isExportingPreview}
            exportError={exportError}
            namaLayout={namaLayout}
            onExportPdf={handleExportPdf}
            onExportCdr={handleExportCdr}
            onExportJson={handleExportJson}
            onExportPreview={handleExportPreview}
          />
        </div>
      </main>

      {regionPickerItem && (
        <RegionPickerModal
          item={regionPickerItem}
          onClose={() => setRegionPickerItem(null)}
          onConfirm={handleConfirmRegions}
        />
      )}
    </div>
  );
}
