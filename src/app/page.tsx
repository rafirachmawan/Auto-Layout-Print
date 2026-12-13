'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Layers } from 'lucide-react';
import { DesignListPanel } from '@/components/DesignListPanel';
import { PreviewCanvasPanel } from '@/components/PreviewCanvasPanel';
import { useGangSheetWorker } from '@/hooks/useGangSheetWorker';
import { exportPdf1To1, exportPng300Dpi } from '@/lib/exporters';
import {
  buildWhatsappSummary,
  calculateDpi,
  calculateHeightFromWidth,
  DEFAULT_DPI,
  LOW_DPI_THRESHOLD,
  MAX_FILE_SIZE_BYTES,
  pxToCmAtDpi,
} from '@/lib/units';
import {
  DesignItem,
  GangSheetConfig,
  PackableItem,
  PackingResult,
} from '@/types/gangsheet';

const INITIAL_CONFIG: GangSheetConfig = {
  rollPreset: '60',
  rollWidthCm: 60,
  sideMarginCm: 1,
  topBottomMarginCm: 1,
  gapCm: 0.5,
  allowRotation: true,
  showCutMarks: false,
  pricePerMeter: 45000,
  clientName: '',
  clientWhatsapp: '',
};

const EMPTY_RESULT: PackingResult = {
  placedItems: [],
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
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [isExportingPng, setIsExportingPng] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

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
      Number((config.rollWidthCm - 2 * config.sideMarginCm).toFixed(2))
    );

    return items.map((item) => {
      const canRotate = config.allowRotation && !item.lockOrientation;
      const fitsNormal = item.targetCm.w <= printableW + 1e-6;
      const fitsRotated = canRotate && item.targetCm.h <= printableW + 1e-6;

      let exceedsWidthError: string | undefined;
      if (printableW <= 0) {
        exceedsWidthError = 'Lebar area cetak efektif harus > 0 cm';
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
  useEffect(() => {
    let cancelled = false;

    const packable: PackableItem[] = items.map((i) => ({
      id: i.id,
      fileName: i.fileName,
      wCm: i.targetCm.w,
      hCm: i.targetCm.h,
      qty: i.qty,
      lockOrientation: i.lockOrientation,
    }));

    packItems(packable, config)
      .then((res) => {
        if (!cancelled) {
          setResult(res);
        }
      })
      .catch((err) => {
        console.error('Packing error:', err);
      });

    return () => {
      cancelled = true;
    };
  }, [items, config, packItems]);

  const handleFilesSelected = useCallback(
    async (fileList: FileList | File[]) => {
      setUploadError(null);
      const files = Array.from(fileList);
      const validFiles: File[] = [];
      const errors: string[] = [];

      for (const file of files) {
        const isPng =
          file.type === 'image/png' || file.name.toLowerCase().endsWith('.png');
        if (!isPng) {
          errors.push(`${file.name}: hanya mendukung format .png`);
          continue;
        }
        if (file.size > MAX_FILE_SIZE_BYTES) {
          errors.push(`${file.name}: ukuran melebihi batas 50 MB`);
          continue;
        }
        validFiles.push(file);
      }

      if (errors.length > 0) {
        setUploadError(errors.join(' | '));
      }
      if (validFiles.length === 0) return;

      setIsProcessingFiles(true);
      try {
        const processed = await Promise.all(
          validFiles.map(async (file) => {
            const trimmed = await trimFile(file);
            const defaultW = Math.max(
              0.5,
              pxToCmAtDpi(trimmed.trimmedPx.w, DEFAULT_DPI)
            );
            const defaultH = calculateHeightFromWidth(
              defaultW,
              trimmed.trimmedPx.w,
              trimmed.trimmedPx.h
            );
            const dpi = calculateDpi(trimmed.trimmedPx.w, defaultW);

            const item: DesignItem = {
              id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              fileName: file.name,
              fileSize: file.size,
              originalPx: trimmed.originalPx,
              trimmedPx: trimmed.trimmedPx,
              trimBox: trimmed.trimBox,
              targetCm: { w: defaultW, h: defaultH },
              qty: 1,
              lockOrientation: false,
              dpi,
              dpiWarning: dpi < LOW_DPI_THRESHOLD,
              trimmedBlob: trimmed.trimmedBlob,
              objectUrl: URL.createObjectURL(trimmed.trimmedBlob),
            };
            return item;
          })
        );

        setItems((prev) => [...prev, ...processed]);
      } catch (err) {
        setUploadError(
          err instanceof Error
            ? `Gagal memproses gambar: ${err.message}`
            : 'Gagal memproses gambar PNG.'
        );
      } finally {
        setIsProcessingFiles(false);
      }
    },
    [trimFile]
  );

  const handleUpdateItemWidth = useCallback((id: string, widthCm: number) => {
    const safeW = Math.max(0.5, Math.min(200, widthCm));
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const h = calculateHeightFromWidth(
          safeW,
          item.trimmedPx.w,
          item.trimmedPx.h
        );
        const dpi = calculateDpi(item.trimmedPx.w, safeW);
        return {
          ...item,
          targetCm: { w: safeW, h },
          dpi,
          dpiWarning: dpi < LOW_DPI_THRESHOLD,
        };
      })
    );
  }, []);

  const handleResetItemWidthTo300Dpi = useCallback((id: string) => {
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const defaultW = Math.max(
          0.5,
          pxToCmAtDpi(item.trimmedPx.w, DEFAULT_DPI)
        );
        const h = calculateHeightFromWidth(
          defaultW,
          item.trimmedPx.w,
          item.trimmedPx.h
        );
        const dpi = calculateDpi(item.trimmedPx.w, defaultW);
        return {
          ...item,
          targetCm: { w: defaultW, h },
          dpi,
          dpiWarning: dpi < LOW_DPI_THRESHOLD,
        };
      })
    );
  }, []);

  const handleUpdateItemQty = useCallback((id: string, qty: number) => {
    setItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, qty } : item))
    );
  }, []);

  const handleToggleItemLock = useCallback((id: string) => {
    setItems((prev) =>
      prev.map((item) =>
        item.id === id
          ? { ...item, lockOrientation: !item.lockOrientation }
          : item
      )
    );
  }, []);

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
    setUploadError(null);
    setExportError(null);
  }, []);

  const handleUpdateConfig = useCallback((patch: Partial<GangSheetConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleExportPdf = useCallback(async () => {
    setExportError(null);
    setIsExportingPdf(true);
    try {
      await exportPdf1To1(items, config, result);
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : 'Gagal mengekspor PDF 1:1.'
      );
    } finally {
      setIsExportingPdf(false);
    }
  }, [items, config, result]);

  const handleExportPng = useCallback(async () => {
    setExportError(null);
    setIsExportingPng(true);
    try {
      await exportPng300Dpi(items, config, result);
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : 'Gagal mengekspor PNG 300 DPI.'
      );
    } finally {
      setIsExportingPng(false);
    }
  }, [items, config, result]);

  const handleCopyWhatsapp = useCallback(async (): Promise<boolean> => {
    const text = buildWhatsappSummary(config, items, result);
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
      // Fallback for non-HTTPS LAN access (e.g. http://192.168.x.x:3000)
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }, [config, items, result]);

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
              Otomatisasi Layouting DTF • Auto-Trim &amp; MaxRects 1:1 RIP Export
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
            uploadError={uploadError}
            onFilesSelected={handleFilesSelected}
            onUpdateItemWidth={handleUpdateItemWidth}
            onResetItemWidthTo300Dpi={handleResetItemWidthTo300Dpi}
            onUpdateItemQty={handleUpdateItemQty}
            onToggleItemLock={handleToggleItemLock}
            onRemoveItem={handleRemoveItem}
            onResetAll={handleResetAll}
            onUpdateConfig={handleUpdateConfig}
          />
        </div>

        <div className="min-h-[520px] lg:h-full lg:min-h-0">
          <PreviewCanvasPanel
            items={itemsWithValidation}
            config={config}
            result={result}
            isExportingPdf={isExportingPdf}
            isExportingPng={isExportingPng}
            exportError={exportError}
            onExportPdf={handleExportPdf}
            onExportPng={handleExportPng}
            onCopyWhatsapp={handleCopyWhatsapp}
          />
        </div>
      </main>
    </div>
  );
}
