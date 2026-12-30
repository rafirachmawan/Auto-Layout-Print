'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  FileJson,
  Info,
  Lock,
  LockOpen,
  Plus,
  RotateCcw,
  RotateCw,
  Ruler,
  Scissors,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { TablePhotoModal } from '@/components/TablePhotoModal';
import type { MarkerBatchStrategy } from '@/lib/markerPlanner';
import {
  ColorDemandRow,
  DefectObstacle,
  DesignItem,
  EfficiencySuggestion,
  GangSheetConfig,
  MarkerPlan,
  RollPreset,
} from '@/types/gangsheet';
import { DEFAULT_DPI, pxToCmAtDpi } from '@/lib/units';

interface DesignListPanelProps {
  items: DesignItem[];
  config: GangSheetConfig;
  isProcessingFiles: boolean;
  processingMessage?: string | null;
  uploadError: string | null;
  onFilesSelected: (files: FileList | File[]) => void;
  onJsonFileSelected?: (file: File) => void;
  onImportCorelSelection?: (mode: 'merged' | 'separate') => void;
  onUpdateItemWidth: (id: string, widthCm: number) => void;
  onResetItemWidthTo300Dpi: (id: string) => void;
  onUpdateItemQty: (id: string, qty: number) => void;
  onToggleItemLock: (id: string) => void;
  onToggleItemEnabled: (id: string) => void;
  onSetItemRotation: (id: string, angleDeg: number) => void;
  onOpenRegionPicker: (item: DesignItem) => void;
  onRemoveItem: (id: string) => void;
  onResetAll: () => void;
  onUpdateConfig: (patch: Partial<GangSheetConfig>) => void;
  namaLayout: string;
  catatan: string;
  onChangeNamaLayout: (value: string) => void;
  onChangeCatatan: (value: string) => void;
  markerMode?: boolean;
  onToggleMarkerMode?: (enabled: boolean) => void;
  markerAllowSplit2?: boolean;
  onToggleMarkerAllowSplit2?: (enabled: boolean) => void;
  markerBatchStrategy?: MarkerBatchStrategy;
  onChangeMarkerBatchStrategy?: (strategy: MarkerBatchStrategy) => void;
  markerTubularMode?: boolean;
  onToggleMarkerTubularMode?: (enabled: boolean) => void;
  markerMinLengthCm?: number;
  markerMaxLengthCm?: number;
  onChangeMarkerMinLengthCm?: (cm: number) => void;
  onChangeMarkerMaxLengthCm?: (cm: number) => void;
  onUpdateItemSizeGroup?: (id: string, sizeGroup: string) => void;
  onBulkUpdateSizeQty?: (sizeGroup: string, qty: number) => void;
  markerPlan?: MarkerPlan | null;
  markerBatchIndex?: number;
  onSelectMarkerBatch?: (idx: number) => void;
  isPlanningMarker?: boolean;
  markerProgress?: string | null;
  onRunMarkerPlan?: () => void;
  markerColorDemands?: ColorDemandRow[];
  onChangeMarkerColorDemands?: (rows: ColorDemandRow[]) => void;
  onApplyEfficiencySuggestion?: (suggestion: EfficiencySuggestion) => void;
}

export function DesignListPanel({
  items,
  config,
  isProcessingFiles,
  processingMessage,
  uploadError,
  onFilesSelected,
  onJsonFileSelected,
  onUpdateItemWidth,
  onResetItemWidthTo300Dpi,
  onUpdateItemQty,
  onToggleItemLock,
  onToggleItemEnabled,
  onSetItemRotation,
  onOpenRegionPicker,
  onRemoveItem,
  onResetAll,
  onUpdateConfig,
  namaLayout,
  catatan,
  onChangeNamaLayout,
  onChangeCatatan,
  markerMode = false,
  onToggleMarkerMode,
  markerAllowSplit2 = true,
  onToggleMarkerAllowSplit2,
  markerBatchStrategy = "single_batch",
  onChangeMarkerBatchStrategy,
  markerTubularMode = true,
  onToggleMarkerTubularMode,
  markerMinLengthCm = 500,
  markerMaxLengthCm = 600,
  onChangeMarkerMinLengthCm,
  onChangeMarkerMaxLengthCm,
  onUpdateItemSizeGroup,
  onBulkUpdateSizeQty,
  markerPlan = null,
  markerBatchIndex = 0,
  onSelectMarkerBatch,
  isPlanningMarker = false,
  markerProgress = null,
  onRunMarkerPlan,
  markerColorDemands = [],
  onChangeMarkerColorDemands,
  onApplyEfficiencySuggestion,
}: DesignListPanelProps) {
  const inputId = 'gangsheet-png-upload';
  const jsonInputId = 'gangsheet-json-upload';
  const [isDragging, setIsDragging] = useState(false);
  const [widthDrafts, setWidthDrafts] = useState<Record<string, string>>({});
  const [qtyDrafts, setQtyDrafts] = useState<Record<string, string>>({});
  const [rollWidthDraft, setRollWidthDraft] = useState<string | null>(null);
  const [rollConfirmed, setRollConfirmed] = useState(false);
  const [openRotateItemId, setOpenRotateItemId] = useState<string | null>(null);
  const [defectOpen, setDefectOpen] = useState(false);
  const [photoScanOpen, setPhotoScanOpen] = useState(false);
  const [defectX, setDefectX] = useState('');
  const [defectY, setDefectY] = useState('');
  const [defectW, setDefectW] = useState('');
  const [defectH, setDefectH] = useState('');
  const [defectPad, setDefectPad] = useState('1');
  const [defectLabel, setDefectLabel] = useState('');

  const obstacles = config.obstacles ?? [];
  const handleAddDefect = () => {
    const x = parseFloat(defectX);
    const y = parseFloat(defectY);
    const w = parseFloat(defectW);
    const h = parseFloat(defectH);
    const pad = Math.max(0, parseFloat(defectPad) || 0);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      return;
    }
    const next: DefectObstacle = {
      id: `defect_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: defectLabel.trim() || `Bolong #${obstacles.length + 1}`,
      xCm: Number.isFinite(x) ? Math.max(0, x) : 0,
      yCm: Number.isFinite(y) ? Math.max(0, y) : 0,
      wCm: w,
      hCm: h,
      paddingCm: pad,
    };
    onUpdateConfig({ obstacles: [...obstacles, next] });
    setDefectX('');
    setDefectY('');
    setDefectW('');
    setDefectH('');
    setDefectLabel('');
  };
  const handleRemoveDefect = (id: string) => {
    onUpdateConfig({ obstacles: obstacles.filter((o) => o.id !== id) });
  };

  const isRollReady = rollConfirmed || items.length > 0;

  const printableWidthCm = Math.max(
    0,
    Number((config.rollWidthCm - 2 * config.sideMarginCm).toFixed(2))
  );

  const handleDrop = (e: React.DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onFilesSelected(e.dataTransfer.files);
    }
  };

  const handleRollPresetChange = (preset: RollPreset) => {
    setRollWidthDraft(null);
    if (preset === '60') {
      onUpdateConfig({
        rollPreset: '60',
        rollWidthCm: 60,
        sideMarginCm: 0,
        maxSheetLengthCm: 250,
      });
    } else if (preset === '30') {
      onUpdateConfig({
        rollPreset: '30',
        rollWidthCm: 30,
        sideMarginCm: 0,
        maxSheetLengthCm: 0,
      });
    } else if (preset === '110') {
      onUpdateConfig({
        rollPreset: '110',
        rollWidthCm: 110,
        sideMarginCm: 0,
        maxSheetLengthCm: 0,
      });
    } else if (preset === '160') {
      onUpdateConfig({
        rollPreset: '160',
        rollWidthCm: 160,
        sideMarginCm: 0,
        maxSheetLengthCm: 0,
      });
    } else {
      onUpdateConfig({ rollPreset: 'custom', maxSheetLengthCm: 0 });
    }
  };

  const handleRollWidthChange = (raw: string) => {
    if (raw !== '' && !/^\d*([.,]\d*)?$/.test(raw)) return;
    setRollWidthDraft(raw);
    const normalized = raw.replace(',', '.').trim();
    if (normalized === '' || normalized === '.') return;
    const parsed = parseFloat(normalized);
    if (Number.isFinite(parsed) && parsed >= 1) {
      onUpdateConfig({
        rollWidthCm: Math.min(300, parsed),
      });
    }
  };

  const handleRollWidthBlur = () => {
    if (rollWidthDraft === null) return;
    const normalized = rollWidthDraft.replace(',', '.').trim();
    const parsed = parseFloat(normalized);
    if (Number.isFinite(parsed)) {
      onUpdateConfig({
        rollWidthCm: Math.max(1, Math.min(300, parsed)),
      });
    }
    setRollWidthDraft(null);
  };

  const rollWidthInputValue =
    rollWidthDraft !== null ? rollWidthDraft : String(config.rollWidthCm);

  return (
    <aside className="flex h-full flex-col overflow-y-auto border-b border-slate-200 bg-slate-50/60 p-3.5 pb-6 space-y-3.5 lg:border-b-0 lg:border-r">
      {/* Nama Layout & Catatan */}
      <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs space-y-2">
        <div>
          <div className="flex items-center justify-between gap-2">
            <label className="text-[11px] font-semibold text-slate-700">
              Nama Layout <span className="text-red-500">*</span>
            </label>
            <span className="text-[10px] font-medium text-red-500">
              Wajib diisi untuk Download CDR, JSON &amp; Preview
            </span>
          </div>
          <input
            type="text"
            value={namaLayout}
            onChange={(e) => onChangeNamaLayout(e.target.value)}
            placeholder="Contoh: HODIE-A01"
            className={`mt-1 h-8 w-full rounded-md border px-2.5 text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none ${
              !namaLayout.trim() && items.length > 0
                ? 'border-amber-400 bg-amber-50/40 focus:border-blue-500'
                : 'border-slate-300 bg-white focus:border-blue-500'
            }`}
          />
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600">
            Catatan
          </label>
          <textarea
            rows={2}
            value={catatan}
            onChange={(e) => onChangeCatatan(e.target.value)}
            placeholder="Catatan produksi (opsional)..."
            className="mt-1 w-full resize-none rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
          />
        </div>
      </div>

      {/* Section 1: Desain yang mau dicetak */}
      <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[11px] font-bold text-white">
              1
            </span>
            <h2 className="text-sm font-semibold text-slate-900">
              Desain yang mau dicetak
            </h2>
            {items.length > 0 && (
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                {items.length} file
              </span>
            )}
          </div>
          {items.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setWidthDrafts({});
                setQtyDrafts({});
                setRollConfirmed(false);
                onResetAll();
              }}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset Semua
            </button>
          )}
        </div>

        {!isRollReady ? (
          <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-900">
              <Ruler className="h-4 w-4 text-blue-600" />
              <span>Pilih Ukuran Roll Kanvas Dulu</span>
            </div>
            <p className="mt-0.5 text-[11px] text-blue-700/80">
              Pastikan lebar bahan/roll sudah sesuai sebelum mengunggah desain.
            </p>

            <div className="mt-2.5 grid grid-cols-3 gap-1.5 sm:grid-cols-5">
              {(
                [
                  { preset: '30' as RollPreset, label: '30 cm' },
                  { preset: '60' as RollPreset, label: '60 cm' },
                  { preset: '110' as RollPreset, label: '110 cm' },
                  { preset: '160' as RollPreset, label: '160 cm' },
                  { preset: 'custom' as RollPreset, label: 'Custom' },
                ] as const
              ).map((opt) => {
                const selected = config.rollPreset === opt.preset;
                return (
                  <button
                    key={opt.preset}
                    type="button"
                    onClick={() => {
                      handleRollPresetChange(opt.preset);
                      if (opt.preset !== 'custom') {
                        setRollConfirmed(true);
                      }
                    }}
                    className={`rounded-md border px-2.5 py-2 text-center text-xs font-semibold transition ${
                      selected
                        ? 'border-blue-500 bg-white text-blue-800 shadow-2xs ring-1 ring-blue-300'
                        : 'border-blue-200/80 bg-white/80 text-slate-700 hover:border-blue-400 hover:bg-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {config.rollPreset === 'custom' && (
              <div className="mt-2.5 flex items-center gap-2">
                <div className="relative flex-1">
                  <input
                    type="text"
                    inputMode="decimal"
                    value={rollWidthInputValue}
                    onChange={(e) => handleRollWidthChange(e.target.value)}
                    onBlur={handleRollWidthBlur}
                    className="h-8 w-full rounded-md border border-blue-300 bg-white pl-2.5 pr-7 text-xs font-medium tabular-nums text-slate-800 focus:border-blue-500 focus:outline-none"
                    placeholder="Lebar roll (cm, min 1)"
                  />
                  <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-slate-400">
                    cm
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setRollConfirmed(true)}
                  className="inline-flex h-8 items-center gap-1 rounded-md bg-blue-600 px-3 text-xs font-semibold text-white transition hover:bg-blue-700"
                >
                  <Check className="h-3.5 w-3.5" />
                  Pakai Ukuran Ini
                </button>
              </div>
            )}

            {config.rollPreset !== 'custom' && (
              <button
                type="button"
                onClick={() => setRollConfirmed(true)}
                className="mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-blue-700"
              >
                <Check className="h-3.5 w-3.5" />
                Lanjut Upload ({config.rollWidthCm} cm • area cetak{' '}
                {printableWidthCm} cm)
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <label
              htmlFor={inputId}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              className={`flex cursor-pointer items-center gap-3 rounded-lg border-2 border-dashed px-3 py-2.5 transition ${
                isDragging
                  ? 'border-blue-500 bg-blue-50'
                  : 'border-slate-300 bg-slate-50/70 hover:border-blue-400 hover:bg-blue-50/30'
              }`}
            >
              <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 shadow-2xs">
                <Upload className="h-3.5 w-3.5 text-blue-600" />
                Choose files
              </span>
              <span className="truncate text-xs text-slate-500">
                {isProcessingFiles
                  ? processingMessage || 'Memproses & auto-trim gambar...'
                  : items.length > 0
                    ? 'Klik atau drag & drop PDF (CMYK) / PNG / SVG / CDR'
                    : `Roll ${config.rollWidthCm} cm siap • Drag & drop PDF / PNG / SVG / CDR`}
              </span>
              <input
                id={inputId}
                type="file"
                accept=".pdf,.png,.svg,.cdr,application/pdf,image/png,image/svg+xml"
                multiple
                className="sr-only"
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    onFilesSelected(e.target.files);
                    e.target.value = '';
                  }
                }}
              />
            </label>

            {onJsonFileSelected && (
              <label
                htmlFor={jsonInputId}
                className="flex cursor-pointer items-center gap-3 rounded-lg border border-dashed border-emerald-300 bg-emerald-50/50 px-3 py-2 transition hover:border-emerald-500 hover:bg-emerald-50"
              >
                <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-emerald-300 bg-white px-2.5 py-1 text-xs font-semibold text-emerald-700 shadow-2xs">
                  <FileJson className="h-3.5 w-3.5 text-emerald-600" />
                  Import JSON (AJT)
                </span>
                <span className="truncate text-xs text-emerald-700/80">
                  Upload .json dari ERP AJT (otomatis tarik CDR, baca QR, hapus QR &amp; isi Qty)
                </span>
                <input
                  id={jsonInputId}
                  type="file"
                  accept=".json,application/json"
                  className="sr-only"
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      onJsonFileSelected(e.target.files[0]);
                      e.target.value = '';
                    }
                  }}
                />
              </label>
            )}
          </div>
        )}

        <div className="mt-2 flex items-start gap-2 rounded-lg bg-slate-50 px-2.5 py-2 text-[11px] leading-snug text-slate-500">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-500" />
          <p>
            Area transparan dipotong otomatis.{' '}
            <strong className="font-medium text-slate-700">Lebar jadi</strong>{' '}
            = ukuran cetak desain (mis. logo dada 9 cm, punggung 28 cm).
            Kosongkan untuk ukuran asli 300 DPI.
          </p>
        </div>

        {uploadError && (
          <div className="mt-2.5 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{uploadError}</span>
          </div>
        )}

        {/* Table-style Design List */}
        <div className="mt-3">
          {items.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 py-5 text-center text-xs text-slate-400">
              Belum ada desain yang diunggah.
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-slate-200">
              {/* Sticky Table Header */}
              <div className="grid grid-cols-[minmax(0,1fr)_88px_56px_114px] items-center gap-1.5 border-b border-slate-200 bg-slate-50 px-2.5 py-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                <div>Desain</div>
                <div>Lebar Jadi</div>
                <div>Jumlah</div>
                <div className="text-right">Aksi</div>
              </div>

              {/* Scrollable Table Body so Section 2 & 3 stay accessible */}
              <div className="max-h-[340px] divide-y divide-slate-200 overflow-y-auto bg-white">
                {items.map((item) => {
                  const default300W = pxToCmAtDpi(
                    item.trimmedPx.w,
                    DEFAULT_DPI
                  );
                  const widthVal =
                    widthDrafts[item.id] !== undefined
                      ? widthDrafts[item.id]
                      : String(item.targetCm.w);
                  const qtyVal =
                    qtyDrafts[item.id] !== undefined
                      ? qtyDrafts[item.id]
                      : String(item.qty);

                  return (
                    <div
                      key={item.id}
                      className={`px-2.5 py-2 transition ${
                        item.exceedsWidthError ? 'bg-red-50/40' : ''
                      } ${item.enabled === false ? 'opacity-50' : ''}`}
                    >
                      <div className="grid grid-cols-[minmax(0,1fr)_88px_56px_114px] items-center gap-1.5">
                        {/* Col 1: Checkbox + Thumbnail + Name + Clean px + Auto Height */}
                        <div className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={item.enabled !== false}
                            onChange={() => onToggleItemEnabled(item.id)}
                            title={
                              item.enabled !== false
                                ? 'Ikut disusun (hapus centang untuk lewati saat re-print/tambalan)'
                                : 'Dilewati (centang untuk ikut disusun kembali)'
                            }
                            className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                          />
                          <div
                            className="h-10 w-10 shrink-0 overflow-hidden rounded border border-slate-200"
                            style={{
                              backgroundImage:
                                'linear-gradient(45deg, #e2e8f0 25%, transparent 25%), linear-gradient(-45deg, #e2e8f0 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #e2e8f0 75%), linear-gradient(-45deg, transparent 75%, #e2e8f0 75%)',
                              backgroundSize: '8px 8px',
                              backgroundPosition:
                                '0 0, 0 4px, 4px -4px, -4px 0px',
                            }}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={item.objectUrl}
                              alt={item.fileName}
                              style={
                                item.manualRotationDeg &&
                                item.manualRotationDeg % 90 === 0
                                  ? {
                                      transform: `rotate(${item.manualRotationDeg}deg)`,
                                    }
                                  : undefined
                              }
                              className="h-full w-full object-contain transition-transform"
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1">
                              <p
                                className="truncate text-xs font-semibold text-slate-800"
                                title={item.fileName}
                              >
                                {item.fileName}
                              </p>
                              {item.pdfSource ? (
                                <span className="shrink-0 rounded bg-purple-100 px-1 py-0.5 text-[9px] font-bold uppercase text-purple-700">
                                  PDF CMYK
                                </span>
                              ) : item.isVector ? (
                                <span className="shrink-0 rounded bg-emerald-100 px-1 py-0.5 text-[9px] font-bold uppercase text-emerald-700">
                                  Vektor
                                </span>
                              ) : null}
                              {markerMode && onUpdateItemSizeGroup && (
                                <select
                                  value={
                                    item.sizeGroup ||
                                    item.fileName
                                      .match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]
                                      ?.toUpperCase() ||
                                    ""
                                  }
                                  onChange={(e) =>
                                    onUpdateItemSizeGroup(item.id, e.target.value)
                                  }
                                  title="Kelompok Ukuran (Mode Pola Potong)"
                                  className="shrink-0 rounded border border-indigo-200 bg-indigo-50 px-1 py-0.5 text-[9px] font-semibold text-indigo-800 focus:border-indigo-500 focus:outline-none"
                                >
                                  <option value="">Ukuran</option>
                                  <option value="S">S</option>
                                  <option value="M">M</option>
                                  <option value="L">L</option>
                                  <option value="XL">XL</option>
                                  <option value="XXL">XXL</option>
                                  <option value="3XL">3XL</option>
                                </select>
                              )}
                            </div>
                            <p className="truncate text-[10px] tabular-nums text-slate-500">
                              {item.trimmedPx.w}×{item.trimmedPx.h}px • T:{' '}
                              {item.targetCm.h.toFixed(1)}cm
                            </p>
                          </div>
                        </div>

                        {/* Col 2: Lebar Desain Jadi (cm) */}
                        <div className="relative">
                          <input
                            type="number"
                            min={0.5}
                            max={200}
                            step={0.1}
                            placeholder={String(default300W)}
                            value={widthVal}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setWidthDrafts((prev) => ({
                                ...prev,
                                [item.id]: raw,
                              }));
                              if (raw.trim() === '') {
                                onResetItemWidthTo300Dpi(item.id);
                                return;
                              }
                              const parsed = parseFloat(raw);
                              if (!Number.isNaN(parsed) && parsed >= 0.5) {
                                onUpdateItemWidth(item.id, parsed);
                              }
                            }}
                            onBlur={() => {
                              setWidthDrafts((prev) => {
                                const next = { ...prev };
                                if (next[item.id]?.trim() === '') {
                                  return next;
                                }
                                delete next[item.id];
                                return next;
                              });
                            }}
                            className="h-8 w-full rounded-md border border-slate-300 bg-white pl-2 pr-7 text-xs font-medium tabular-nums text-slate-900 focus:border-blue-500 focus:outline-none"
                          />
                          <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-slate-400">
                            cm
                          </span>
                        </div>

                        {/* Col 3: Jumlah (Qty) */}
                        <div>
                          <input
                            type="number"
                            min={1}
                            max={500}
                            step={1}
                            value={qtyVal}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setQtyDrafts((prev) => ({
                                ...prev,
                                [item.id]: raw,
                              }));
                              const parsed = parseInt(raw, 10);
                              if (!Number.isNaN(parsed) && parsed >= 1) {
                                onUpdateItemQty(
                                  item.id,
                                  Math.min(500, Math.max(1, parsed))
                                );
                              }
                            }}
                            onBlur={() => {
                              setQtyDrafts((prev) => {
                                const next = { ...prev };
                                delete next[item.id];
                                return next;
                              });
                            }}
                            className="h-8 w-full rounded-md border border-slate-300 bg-white px-2 text-xs font-medium tabular-nums text-slate-900 focus:border-blue-500 focus:outline-none"
                          />
                        </div>

                        {/* Col 4: Rotate, Crop/Pick Regions, Lock & Delete (X) */}
                        <div className="flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              setOpenRotateItemId((curr) =>
                                curr === item.id ? null : item.id
                              )
                            }
                            title={
                              item.manualRotationDeg
                                ? `Rotasi manual ${item.manualRotationDeg}° (klik untuk atur kelipatan 10° / 90°)`
                                : 'Atur rotasi manual per 10° / 90°'
                            }
                            className={`flex h-7 items-center justify-center rounded-md transition ${
                              item.manualRotationDeg || openRotateItemId === item.id
                                ? 'bg-indigo-600 px-1.5 text-[10px] font-bold text-white hover:bg-indigo-700'
                                : 'w-7 text-slate-500 hover:bg-indigo-50 hover:text-indigo-600'
                            }`}
                          >
                            {item.manualRotationDeg ? (
                              <span>{item.manualRotationDeg}°</span>
                            ) : (
                              <RotateCw className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenRegionPicker(item)}
                            title="Pilih / potong sebagian pola dari gambar ini"
                            className="flex h-7 w-7 items-center justify-center rounded-md bg-blue-50 text-blue-600 transition hover:bg-blue-600 hover:text-white"
                          >
                            <Scissors className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onToggleItemLock(item.id)}
                            title={
                              item.lockOrientation
                                ? 'Orientasi dikunci (tidak diputar 90°)'
                                : 'Orientasi bebas'
                            }
                            className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                              item.lockOrientation
                                ? 'bg-amber-100 text-amber-700'
                                : 'text-slate-400 hover:bg-slate-100 hover:text-slate-600'
                            }`}
                          >
                            {item.lockOrientation ? (
                              <Lock className="h-3.5 w-3.5" />
                            ) : (
                              <LockOpen className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setWidthDrafts((prev) => {
                                const next = { ...prev };
                                delete next[item.id];
                                return next;
                              });
                              setQtyDrafts((prev) => {
                                const next = { ...prev };
                                delete next[item.id];
                                return next;
                              });
                              onRemoveItem(item.id);
                            }}
                            title="Hapus desain"
                            className="flex h-7 w-7 items-center justify-center rounded-md bg-slate-100 text-slate-500 transition hover:bg-red-600 hover:text-white"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Inline Per-Item Rotation Controls (10° & 90° steps) */}
                      {openRotateItemId === item.id && (
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2 py-1.5 text-[11px]">
                          <div className="flex items-center gap-1">
                            <span className="font-semibold text-indigo-900">
                              Rotasi:
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                onSetItemRotation(
                                  item.id,
                                  (item.manualRotationDeg ?? 0) - 10
                                )
                              }
                              className="rounded border border-indigo-200 bg-white px-1.5 py-0.5 font-semibold text-indigo-700 hover:bg-indigo-100"
                            >
                              -10°
                            </button>
                            <span className="min-w-[34px] text-center font-bold tabular-nums text-indigo-900">
                              {item.manualRotationDeg ?? 0}°
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                onSetItemRotation(
                                  item.id,
                                  (item.manualRotationDeg ?? 0) + 10
                                )
                              }
                              className="rounded border border-indigo-200 bg-white px-1.5 py-0.5 font-semibold text-indigo-700 hover:bg-indigo-100"
                            >
                              +10°
                            </button>
                          </div>
                          <div className="flex items-center gap-1">
                            {[90, 180, 270, 0].map((deg) => (
                              <button
                                key={deg}
                                type="button"
                                onClick={() => onSetItemRotation(item.id, deg)}
                                className={`rounded px-1.5 py-0.5 font-semibold transition ${
                                  (item.manualRotationDeg ?? 0) === deg
                                    ? 'bg-indigo-600 text-white'
                                    : 'border border-indigo-200 bg-white text-indigo-700 hover:bg-indigo-100'
                                }`}
                              >
                                {deg === 0 ? 'Reset 0°' : `${deg}°`}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Warnings & Errors */}
                      {(item.dpiWarning || item.exceedsWidthError) && (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {item.dpiWarning && (
                            <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                              <AlertTriangle className="h-3 w-3 shrink-0" />
                              Resolusi rendah ({item.dpi} DPI), berisiko pecah
                            </span>
                          )}
                          {item.exceedsWidthError && (
                            <span className="inline-flex items-center gap-1 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700">
                              <XCircle className="h-3 w-3 shrink-0" />
                              {item.exceedsWidthError}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Section 2: Film / Roll */}
      <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[11px] font-bold text-white">
              2
            </span>
            <h2 className="text-sm font-semibold text-slate-900">
              Film / Roll
            </h2>
          </div>
          <span className="rounded-md bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700">
            Area cetak: {printableWidthCm} cm
          </span>
        </div>

        <div className="space-y-3">
          <div>
            <label className="block text-[11px] font-medium text-slate-600">
              Lebar Roll
            </label>
            <div className="mt-1 flex gap-2">
              <select
                value={config.rollPreset}
                onChange={(e) =>
                  handleRollPresetChange(e.target.value as RollPreset)
                }
                className="h-8 flex-1 rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none"
              >
                <option value="60">
                  60 cm (area cetak {Math.max(0, Number((60 - 2 * config.sideMarginCm).toFixed(2)))} cm)
                </option>
                <option value="30">
                  30 cm (area cetak {Math.max(0, Number((30 - 2 * config.sideMarginCm).toFixed(2)))} cm)
                </option>
                <option value="110">
                  110 cm (area cetak {Math.max(0, Number((110 - 2 * config.sideMarginCm).toFixed(2)))} cm)
                </option>
                <option value="160">
                  160 cm (area cetak {Math.max(0, Number((160 - 2 * config.sideMarginCm).toFixed(2)))} cm)
                </option>
                <option value="custom">Custom (cm)</option>
              </select>
              {config.rollPreset === 'custom' && (
                <div className="relative w-24">
                  <input
                    type="text"
                    inputMode="decimal"
                    value={rollWidthInputValue}
                    onChange={(e) => handleRollWidthChange(e.target.value)}
                    onBlur={handleRollWidthBlur}
                    className="h-8 w-full rounded-md border border-slate-300 pl-2.5 pr-7 text-xs tabular-nums text-slate-800 focus:border-blue-500 focus:outline-none"
                    placeholder="60"
                  />
                  <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-slate-400">
                    cm
                  </span>
                </div>
              )}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-600">
              Maks. Panjang per Halaman
            </label>
            <div className="mt-1 flex items-center gap-2">
              <div className="relative flex-1">
                <input
                  type="number"
                  min={0}
                  max={2000}
                  step={10}
                  value={config.maxSheetLengthCm}
                  onChange={(e) =>
                    onUpdateConfig({
                      maxSheetLengthCm: Math.max(
                        0,
                        parseFloat(e.target.value) || 0
                      ),
                    })
                  }
                  className="h-8 w-full rounded-md border border-slate-300 pl-2.5 pr-7 text-xs tabular-nums text-slate-800 focus:border-blue-500 focus:outline-none"
                  placeholder="250"
                />
                <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-slate-400">
                  cm
                </span>
              </div>
              <button
                type="button"
                onClick={() => onUpdateConfig({ maxSheetLengthCm: 250 })}
                className={`h-8 rounded-md border px-2 text-[11px] font-medium transition ${
                  config.maxSheetLengthCm === 250
                    ? 'border-blue-500 bg-blue-50 text-blue-700'
                    : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                250 cm
              </button>
              <button
                type="button"
                onClick={() => onUpdateConfig({ maxSheetLengthCm: 0 })}
                className={`h-8 rounded-md border px-2 text-[11px] font-medium transition ${
                  config.maxSheetLengthCm === 0
                    ? 'border-blue-500 bg-blue-50 text-blue-700'
                    : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                Tanpa Batas
              </button>
            </div>
            <p className="mt-1 text-[10px] text-slate-400">
              Default terkunci 250 cm khusus roll 60 cm; roll lain bebas (isi 0 untuk tanpa batas).
            </p>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="block truncate text-[11px] font-medium text-slate-600">
                Margin Samping
              </label>
              <div className="relative mt-1">
                <input
                  type="number"
                  min={0}
                  max={10}
                  step={0.1}
                  value={config.sideMarginCm}
                  onChange={(e) =>
                    onUpdateConfig({
                      sideMarginCm: Math.max(0, parseFloat(e.target.value) || 0),
                    })
                  }
                  className="h-8 w-full rounded-md border border-slate-300 pl-2 pr-6 text-xs tabular-nums text-slate-800 focus:border-blue-500 focus:outline-none"
                />
                <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-slate-400">
                  cm
                </span>
              </div>
            </div>

            <div>
              <label className="block truncate text-[11px] font-medium text-slate-600">
                Margin Atas/Bawah
              </label>
              <div className="relative mt-1">
                <input
                  type="number"
                  min={0}
                  max={10}
                  step={0.1}
                  value={config.topBottomMarginCm}
                  onChange={(e) =>
                    onUpdateConfig({
                      topBottomMarginCm: Math.max(
                        0,
                        parseFloat(e.target.value) || 0
                      ),
                    })
                  }
                  className="h-8 w-full rounded-md border border-slate-300 pl-2 pr-6 text-xs tabular-nums text-slate-800 focus:border-blue-500 focus:outline-none"
                />
                <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-slate-400">
                  cm
                </span>
              </div>
            </div>

            <div>
              <label className="block truncate text-[11px] font-medium text-slate-600">
                Jarak Desain
              </label>
              <div className="relative mt-1">
                <input
                  type="number"
                  min={0}
                  max={10}
                  step={0.1}
                  value={config.gapCm}
                  onChange={(e) =>
                    onUpdateConfig({
                      gapCm: Math.max(0, parseFloat(e.target.value) || 0),
                    })
                  }
                  className="h-8 w-full rounded-md border border-slate-300 pl-2 pr-6 text-xs tabular-nums text-slate-800 focus:border-blue-500 focus:outline-none"
                />
                <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-slate-400">
                  cm
                </span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-1.5 pt-0.5 sm:grid-cols-2">
            <label className="flex cursor-pointer items-center gap-2 rounded-md border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs text-slate-700 transition hover:bg-slate-100/70">
              <input
                type="checkbox"
                checked={config.showCutMarks}
                onChange={(e) =>
                  onUpdateConfig({ showCutMarks: e.target.checked })
                }
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Garis potong (cut marks)</span>
            </label>

            <label className="flex cursor-pointer items-center gap-2 rounded-md border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs text-slate-700 transition hover:bg-slate-100/70">
              <input
                type="checkbox"
                checked={config.mirrorExport}
                onChange={(e) =>
                  onUpdateConfig({ mirrorExport: e.target.checked })
                }
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Mirror horizontal (Polyflex)</span>
            </label>
          </div>

          {/* Mode Pola Potong (Tubular / Finish) — Pengaturan dikunci otomatis agar simpel untuk operator */}
          {onToggleMarkerMode && (
            <div className="rounded-lg border border-indigo-200 bg-indigo-50/50 p-2.5 space-y-2">
              <label className="flex cursor-pointer items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-indigo-950">
                    Mode Pola Potong (5–6 m &amp; Tumpukan)
                  </div>
                  <div className="text-[10px] text-indigo-700">
                    Pilih jenis kain: Tubular (Sarung) atau Finish (Terbuka)
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={markerMode}
                  onChange={(e) => onToggleMarkerMode(e.target.checked)}
                  className="h-4 w-4 rounded border-indigo-300 text-indigo-600 focus:ring-indigo-500"
                />
              </label>

              {markerMode && (
                <div className="space-y-2 border-t border-indigo-200/70 pt-2">
                  {/* Pilihan Jenis Kain: Tubular vs Finish */}
                  <div className="grid grid-cols-2 gap-1 rounded-md border border-indigo-200 bg-white p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => onToggleMarkerTubularMode?.(true)}
                      className={`rounded px-2 py-1 font-semibold transition ${
                        markerTubularMode
                          ? "bg-indigo-600 text-white shadow-xs"
                          : "text-slate-600 hover:bg-indigo-50 hover:text-indigo-900"
                      }`}
                    >
                      Kain Tubular (Sarung)
                    </button>
                    <button
                      type="button"
                      onClick={() => onToggleMarkerTubularMode?.(false)}
                      className={`rounded px-2 py-1 font-semibold transition ${
                        !markerTubularMode
                          ? "bg-indigo-600 text-white shadow-xs"
                          : "text-slate-600 hover:bg-indigo-50 hover:text-indigo-900"
                      }`}
                    >
                      Kain Finish (Terbuka)
                    </button>
                  </div>

                  {/* Mode Tumpukan Seragam dimatikan untuk Kain Tubular — selalu pakai Gelar Bertingkat (Zona) */}
                  {markerTubularMode && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-center text-[11px] font-semibold text-amber-900">
                      Gelar Bertingkat (Zona) · Aktif Otomatis
                    </div>
                  )}

                  {/* Ringkasan aturan yang dikunci sesuai jenis kain */}
                  {markerTubularMode ? (
                    <div className="flex flex-wrap items-center gap-1 rounded-md border border-indigo-200/80 bg-white/90 px-2 py-1.5 text-[10px] font-medium text-indigo-900">
                      <Lock className="h-3 w-3 shrink-0 text-indigo-600" />
                      <span>Terkunci:</span>
                      <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-indigo-800">
                        Tegak 0°/180°
                      </span>
                      <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-indigo-800">
                        2 Lapis/Gelaran
                      </span>
                      <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-indigo-800">
                        Auto Belah Tepi
                      </span>
                      <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-indigo-800">
                        {markerBatchStrategy === "stepped_zones"
                          ? "Zona Bertingkat (5–6 m)"
                          : "Wajib 1 Batch (5–6 m)"}
                      </span>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1 rounded-md border border-emerald-200/90 bg-white/90 px-2 py-1.5 text-[10px] font-medium text-emerald-900">
                      <Lock className="h-3 w-3 shrink-0 text-emerald-600" />
                      <span>Terkunci:</span>
                      <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-emerald-800">
                        Rotasi Bebas (DTF)
                      </span>
                      <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-emerald-800">
                        1 Lapis/Gelaran
                      </span>
                      <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-emerald-800">
                        Tanpa Belah Tepi
                      </span>
                      <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-emerald-800">
                        Wajib 1 Batch (5–6 m)
                      </span>
                    </div>
                  )}

                  {/* Pilihan cepat lebar kain sarung (khusus Tubular); untuk Finish lebar ikut input Roll / Payload */}
                  {markerTubularMode ? (
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-medium text-indigo-900">
                        Lebar Kain Sarung:
                      </span>
                      <div className="flex items-center gap-1">
                        {[108, 120].map((w) => (
                          <button
                            key={w}
                            type="button"
                            onClick={() =>
                              onUpdateConfig({
                                rollPreset: "custom",
                                rollWidthCm: w,
                                maxSheetLengthCm: 0,
                                sideMarginCm: 0,
                                topBottomMarginCm: 0,
                                gapCm: 0,
                              })
                            }
                            className={`rounded border px-2 py-0.5 text-[11px] font-semibold transition ${
                              config.rollWidthCm === w
                                ? "border-indigo-600 bg-indigo-600 text-white"
                                : "border-indigo-200 bg-white text-indigo-800 hover:bg-indigo-50"
                            }`}
                          >
                            {w} cm
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="rounded border border-emerald-200/80 bg-emerald-50/60 px-2 py-1 text-[10px] text-emerald-900">
                      Lebar kain aktif: <strong>{config.rollWidthCm} cm</strong> (mengikuti input <em>Lebar Roll</em> / payload AJT).
                    </div>
                  )}

                  {/* Cut Order Target cepat per Ukuran */}
                  {items.length > 0 && onBulkUpdateSizeQty && (
                    <div className="rounded border border-indigo-200 bg-white p-1.5 text-[10px]">
                      <div className="mb-1 font-semibold text-indigo-900">
                        Target Order per Ukuran (ubah serentak):
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {(() => {
                          const groupsMap = new Map<string, number>();
                          for (const it of items) {
                            const key =
                              it.sizeGroup?.trim().toUpperCase() ||
                              it.fileName
                                .match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]
                                ?.toUpperCase() ||
                              "SEMUA";
                            if (!groupsMap.has(key)) groupsMap.set(key, it.qty);
                          }
                          return Array.from(groupsMap.entries()).map(([sg, q]) => (
                            <label
                              key={sg}
                              className="flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5"
                            >
                              <span className="font-semibold text-slate-700">
                                {sg === "SEMUA" ? "Semua" : sg}:
                              </span>
                              <input
                                type="number"
                                min={1}
                                max={5000}
                                value={q}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  if (Number.isFinite(v) && v >= 1) {
                                    onBulkUpdateSizeQty(sg, v);
                                  }
                                }}
                                className="w-11 rounded border border-slate-200 bg-white px-1 py-0.5 text-right font-semibold text-slate-800"
                              />
                            </label>
                          ));
                        })()}
                      </div>
                    </div>
                  )}

                  {/* Input Order per Warna (Opsional, khusus Gelar Bertingkat — manual atau otomatis dari JSON AJT) */}
                  {items.length > 0 &&
                    markerTubularMode &&
                    markerBatchStrategy === "stepped_zones" &&
                    onChangeMarkerColorDemands && (
                      <div className="space-y-1.5 rounded border border-amber-200 bg-white p-1.5 text-[10px]">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-amber-900">
                            Order per Warna (Gelar & Sisa per Warna):
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const detectedSizes: string[] = [];
                              for (const it of items) {
                                const sg =
                                  it.sizeGroup?.trim().toUpperCase() ||
                                  it.fileName
                                    .match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]
                                    ?.toUpperCase() ||
                                  "ALL";
                                if (!detectedSizes.includes(sg)) {
                                  detectedSizes.push(sg);
                                }
                              }
                              const qtyBySize: Record<string, number> = {};
                              for (const sg of detectedSizes) qtyBySize[sg] = 0;
                              const defaults = ["PUTIH", "BIRU", "HITAM", "MERAH", "NAVY"];
                              const used = new Set(
                                markerColorDemands.map((r) => r.warna.toUpperCase()),
                              );
                              const nextName =
                                defaults.find((d) => !used.has(d)) ??
                                `WARNA ${markerColorDemands.length + 1}`;
                              onChangeMarkerColorDemands([
                                ...markerColorDemands,
                                {
                                  id: `clr_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                                  kodeProduk: "",
                                  warna: nextName,
                                  qtyBySize,
                                },
                              ]);
                            }}
                            className="inline-flex items-center gap-0.5 rounded bg-amber-600 px-1.5 py-0.5 text-[9.5px] font-semibold text-white hover:bg-amber-700"
                          >
                            <Plus className="h-2.5 w-2.5" />
                            Tambah Warna
                          </button>
                        </div>

                        {markerColorDemands.length === 0 ? (
                          <div className="text-[9.5px] text-slate-500">
                            Kosong = 1 warna saja. Tambah warna (Kode + Warna, mis. LSP + PUTIH) atau Import JSON AJT.
                          </div>
                        ) : (
                          <div className="space-y-1">
                            {(() => {
                              const detectedSizes: string[] = [];
                              for (const it of items) {
                                const sg =
                                  it.sizeGroup?.trim().toUpperCase() ||
                                  it.fileName
                                    .match(/^([A-Za-z0-9]+)_bagian\d+/i)?.[1]
                                    ?.toUpperCase() ||
                                  "ALL";
                                if (!detectedSizes.includes(sg)) {
                                  detectedSizes.push(sg);
                                }
                              }
                              return markerColorDemands.map((row) => (
                                <div
                                  key={row.id}
                                  className="flex flex-wrap items-center gap-1 rounded border border-amber-200/80 bg-amber-50/50 p-1"
                                >
                                  <input
                                    type="text"
                                    value={row.kodeProduk ?? ""}
                                    onChange={(e) =>
                                      onChangeMarkerColorDemands(
                                        markerColorDemands.map((r) =>
                                          r.id === row.id
                                            ? {
                                                ...r,
                                                kodeProduk: e.target.value.toUpperCase(),
                                              }
                                            : r,
                                        ),
                                      )
                                    }
                                    placeholder="KODE (LSP)"
                                    title="Kode produk / kain (mis. LSP, LSB, HB)"
                                    className="w-16 rounded border border-indigo-300 bg-white px-1 py-0.5 text-[10px] font-bold uppercase text-indigo-950"
                                  />
                                  <input
                                    type="text"
                                    value={row.warna}
                                    onChange={(e) =>
                                      onChangeMarkerColorDemands(
                                        markerColorDemands.map((r) =>
                                          r.id === row.id
                                            ? { ...r, warna: e.target.value.toUpperCase() }
                                            : r,
                                        ),
                                      )
                                    }
                                    placeholder="WARNA"
                                    className="w-16 rounded border border-amber-300 bg-white px-1 py-0.5 text-[10px] font-bold uppercase text-amber-950"
                                  />
                                  {detectedSizes.map((sg) => (
                                    <label
                                      key={sg}
                                      className="flex items-center gap-0.5 rounded border border-slate-200 bg-white px-1 py-0.5"
                                    >
                                      <span className="font-semibold text-slate-600">
                                        {sg}:
                                      </span>
                                      <input
                                        type="number"
                                        min={0}
                                        max={5000}
                                        value={row.qtyBySize[sg] ?? 0}
                                        onChange={(e) => {
                                          const v = Math.max(
                                            0,
                                            Math.round(Number(e.target.value) || 0),
                                          );
                                          onChangeMarkerColorDemands(
                                            markerColorDemands.map((r) =>
                                              r.id === row.id
                                                ? {
                                                    ...r,
                                                    qtyBySize: {
                                                      ...r.qtyBySize,
                                                      [sg]: v,
                                                    },
                                                  }
                                                : r,
                                            ),
                                          );
                                        }}
                                        className="w-10 rounded border border-slate-200 bg-slate-50 px-1 py-0 text-right font-semibold text-slate-800"
                                      />
                                    </label>
                                  ))}
                                  <button
                                    type="button"
                                    title="Hapus warna"
                                    onClick={() =>
                                      onChangeMarkerColorDemands(
                                        markerColorDemands.filter((r) => r.id !== row.id),
                                      )
                                    }
                                    className="ml-auto rounded p-0.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                                  >
                                    <X className="h-3 w-3" />
                                  </button>
                                </div>
                              ));
                            })()}
                          </div>
                        )}
                      </div>
                    )}

                  <button
                    type="button"
                    disabled={items.length === 0 || isPlanningMarker}
                    onClick={() => onRunMarkerPlan?.()}
                    className="w-full rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-indigo-300"
                  >
                    {isPlanningMarker
                      ? markerProgress || "Menghitung Pola Potong..."
                      : "Hitung Pola Potong & Tumpukan (5–6 m)"}
                  </button>

                  {markerPlan && markerPlan.batches.length > 0 && (
                    <div className="space-y-1.5 rounded-md border border-indigo-200 bg-white p-2 text-[11px]">
                      <div className="flex items-center justify-between font-semibold text-slate-800">
                        <span>
                          Total: {markerPlan.totalStacks}{" "}
                          {markerPlan.tubularMode
                            ? `gelaran (${markerPlan.totalFabricLayers ?? markerPlan.totalStacks * 2} lapis)`
                            : "tumpuk"}
                        </span>
                        <span className="text-indigo-700">
                          {(markerPlan.totalFabricCm / 100).toFixed(2)} m kain
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-500">
                        Target order: {markerPlan.baseSummaryText}
                      </div>
                      {markerPlan.batches.some((b) => b.splitItems.length > 0) && (
                        <div className="text-[10px] font-medium text-emerald-700">
                          Lipatan tepi: {markerPlan.batches[0].splitItems.join(", ")}
                        </div>
                      )}
                      <div className="space-y-1 pt-1">
                        {markerPlan.batches.map((b, idx) => {
                          const selected = idx === markerBatchIndex;
                          return (
                            <button
                              key={b.batchIndex}
                              type="button"
                              onClick={() => onSelectMarkerBatch?.(idx)}
                              className={`w-full rounded border px-2 py-1.5 text-left transition ${
                                selected
                                  ? "border-indigo-600 bg-indigo-50 text-indigo-950"
                                  : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                              }`}
                            >
                              <div className="flex items-center justify-between font-semibold">
                                <span>
                                  {b.batchTitle
                                    ? `Layout ${idx + 1} · ${b.batchTitle}`
                                    : `Batch ${idx + 1}`}
                                  : {b.stacks}{" "}
                                  {markerPlan.tubularMode
                                    ? `gelaran (${b.fabricLayers ?? b.stacks * 2} lapis)`
                                    : "tumpuk"}
                                </span>
                                <span>
                                  {b.lengthCm.toFixed(1)} cm (
                                  {(b.lengthCm / 100).toFixed(2)} m)
                                </span>
                              </div>
                              <div className="text-[10px] text-slate-600">
                                Isi 1 gelaran: {b.summaryText}
                              </div>
                              {b.productionReport && (
                                <div className="mt-1.5 grid grid-cols-3 gap-1 rounded border border-indigo-200 bg-indigo-50/70 p-1.5 text-[10px]">
                                  <div>
                                    <div className="text-[9px] font-semibold uppercase text-indigo-700">
                                      Pcs Jadi
                                    </div>
                                    <div className="font-bold text-indigo-950">
                                      {b.productionReport.pcsJadi} pcs
                                    </div>
                                    <div className="text-[9px] text-slate-600">
                                      {b.productionReport.pcsPerSize.join(" · ")}
                                    </div>
                                  </div>
                                  <div>
                                    <div className="text-[9px] font-semibold uppercase text-emerald-700">
                                      Bagian Jadi
                                    </div>
                                    <div className="font-bold text-emerald-950">
                                      {b.productionReport.bagianJadi} bagian
                                    </div>
                                    <div className="text-[9px] text-slate-600">
                                      Target: {b.productionReport.targetBagian}
                                    </div>
                                  </div>
                                  <div>
                                    <div className="text-[9px] font-semibold uppercase text-amber-700">
                                      Sisa (Bagian)
                                    </div>
                                    <div
                                      className={`font-bold ${
                                        b.productionReport.sisaBagian > 0
                                          ? "text-amber-800"
                                          : "text-emerald-700"
                                      }`}
                                    >
                                      {b.productionReport.sisaBagian > 0
                                        ? `+${b.productionReport.sisaBagian} bagian`
                                        : "0 (pas)"}
                                    </div>
                                    {b.productionReport.sisaDetail.length > 0 && (
                                      <div className="text-[9px] leading-tight text-amber-900">
                                        {b.productionReport.sisaDetail.join(", ")}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              )}
                              {b.efficiencySuggestion && (
                                <div className="mt-1.5 rounded border border-blue-300 bg-blue-50/90 p-1.5 text-[10px] text-blue-950">
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="font-bold text-blue-800">
                                      Saran Optimasi 100%:
                                    </span>
                                    {onApplyEfficiencySuggestion && (
                                      <span
                                        role="button"
                                        tabIndex={0}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onApplyEfficiencySuggestion(
                                            b.efficiencySuggestion!,
                                          );
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" || e.key === " ") {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            onApplyEfficiencySuggestion(
                                              b.efficiencySuggestion!,
                                            );
                                          }
                                        }}
                                        className="cursor-pointer rounded bg-blue-600 px-1.5 py-0.5 text-[9.5px] font-semibold text-white hover:bg-blue-700"
                                      >
                                        Terapkan Saran
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-0.5 font-medium text-blue-900">
                                    {b.efficiencySuggestion.summaryText}
                                  </div>
                                </div>
                              )}
                              {b.productionReport?.byColor &&
                                b.productionReport.byColor.length > 0 && (
                                  <div className="mt-1.5 space-y-1 rounded border border-purple-200 bg-purple-50/60 p-1.5 text-[10px]">
                                    <div className="font-semibold text-purple-900">
                                      Rincian Hasil & Sisa per Warna:
                                    </div>
                                    {b.productionReport.byColor.map((c) => (
                                      <div
                                        key={c.warna}
                                        className="rounded border border-purple-200/80 bg-white px-1.5 py-1 text-[9.5px]"
                                      >
                                        <div className="flex items-center justify-between font-bold text-purple-950">
                                          <span>{c.warna}</span>
                                          <span>
                                            {c.pcsJadi} pcs · {(c.totalFabricCm / 100).toFixed(2)} m
                                          </span>
                                        </div>
                                        <div className="text-slate-600">
                                          Jadi: {c.pcsPerSize.join(" · ") || "-"}
                                        </div>
                                        {(c.cadanganPcsDetail.length > 0 ||
                                          c.sisaLepasDetail.length > 0) && (
                                          <div className="text-amber-800">
                                            Sisa:{" "}
                                            {[
                                              ...c.cadanganPcsDetail.map(
                                                (x) => `Cadangan ${x}`,
                                              ),
                                              ...c.sisaLepasDetail,
                                            ].join(" · ")}
                                          </div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              {b.zones && b.zones.length > 0 && (
                                <div className="mt-1.5 space-y-1 border-t border-indigo-200/70 pt-1.5">
                                  <div className="text-[10px] font-semibold text-amber-800">
                                    Rincian Zona (Terbanyak → Terkecil):
                                  </div>
                                  {b.zones.map((z) => (
                                    <div
                                      key={z.zoneIndex}
                                      className="rounded border border-amber-200/80 bg-amber-50/70 px-1.5 py-1 text-[10px]"
                                    >
                                      <div className="flex items-center justify-between font-semibold text-amber-950">
                                        <span>
                                          Zona {z.zoneIndex}: {z.label}
                                        </span>
                                        <span className="text-amber-700">
                                          {z.stacks} gelaran ({z.fabricLayers} lapis)
                                        </span>
                                      </div>
                                      <div className="flex items-center justify-between text-slate-600">
                                        <span>
                                          {z.yStartCm.toFixed(0)}–{z.yEndCm.toFixed(0)} cm ({z.lengthCm.toFixed(1)} cm)
                                        </span>
                                        <span className="font-semibold text-emerald-700">
                                          {z.efficiencyPercent.toFixed(1)}%
                                        </span>
                                      </div>
                                      <div className="text-[9.5px] text-slate-500">
                                        {z.detailText} · Kain {(z.zoneFabricCm / 100).toFixed(2)} m
                                      </div>
                                    </div>
                                  ))}
                                  {b.spreadingSteps && b.spreadingSteps.length > 0 && (
                                    <div className="rounded border border-emerald-200 bg-emerald-50/70 px-1.5 py-1 text-[10px] text-emerald-950">
                                      <div className="font-semibold text-emerald-800">
                                        Panduan Gelar Tangga (Meja Potong):
                                      </div>
                                      <ol className="mt-0.5 list-decimal space-y-0.5 pl-3.5 text-[9.5px]">
                                        {b.spreadingSteps.map((step, sIdx) => (
                                          <li key={sIdx}>{step}</li>
                                        ))}
                                      </ol>
                                    </div>
                                  )}
                                </div>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Optional: Defect-Aware Nesting (Area Cacat / Kain Bolong) */}
          <div className="border-t border-slate-100 pt-2.5">
            <button
              type="button"
              onClick={() => setDefectOpen((v) => !v)}
              className="flex w-full items-center justify-between rounded-md border border-slate-200 bg-slate-50/80 px-2.5 py-1.5 text-left text-[11px] font-semibold text-slate-700 transition hover:bg-slate-100"
            >
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className={`h-3.5 w-3.5 ${obstacles.length > 0 ? 'text-red-500' : 'text-slate-400'}`} />
                Area Cacat / Kain Bolong
                {obstacles.length > 0 && (
                  <span className="rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-700">
                    {obstacles.length}
                  </span>
                )}
              </span>
              <span className="text-[10px] font-normal text-slate-500">
                {defectOpen ? 'Tutup' : 'Tambah'}
              </span>
            </button>

            {defectOpen && (
              <div className="mt-2 space-y-2 rounded-md border border-red-100 bg-red-50/30 p-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[10px] leading-snug text-slate-600">
                    Ukur dari pojok kiri-atas kain (cm) atau scan langsung dari foto meja.
                  </p>
                  <button
                    type="button"
                    onClick={() => setPhotoScanOpen(true)}
                    className="inline-flex shrink-0 items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[10px] font-semibold text-white transition hover:bg-slate-900"
                  >
                    <Camera className="h-3 w-3" />
                    Scan Foto Meja
                  </button>
                </div>
                <div className="grid grid-cols-5 gap-1.5">
                  <div>
                    <label className="block text-[10px] font-medium text-slate-600">X (cm)</label>
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      value={defectX}
                      onChange={(e) => setDefectX(e.target.value)}
                      placeholder="0"
                      className="mt-0.5 h-7 w-full rounded border border-slate-300 bg-white px-1.5 text-[11px] tabular-nums focus:border-red-400 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-medium text-slate-600">Y (cm)</label>
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      value={defectY}
                      onChange={(e) => setDefectY(e.target.value)}
                      placeholder="0"
                      className="mt-0.5 h-7 w-full rounded border border-slate-300 bg-white px-1.5 text-[11px] tabular-nums focus:border-red-400 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-medium text-slate-600">W (cm)</label>
                    <input
                      type="number"
                      min={0.5}
                      step={0.5}
                      value={defectW}
                      onChange={(e) => setDefectW(e.target.value)}
                      placeholder="5"
                      className="mt-0.5 h-7 w-full rounded border border-slate-300 bg-white px-1.5 text-[11px] tabular-nums focus:border-red-400 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-medium text-slate-600">H (cm)</label>
                    <input
                      type="number"
                      min={0.5}
                      step={0.5}
                      value={defectH}
                      onChange={(e) => setDefectH(e.target.value)}
                      placeholder="5"
                      className="mt-0.5 h-7 w-full rounded border border-slate-300 bg-white px-1.5 text-[11px] tabular-nums focus:border-red-400 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-medium text-slate-600">Pad</label>
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      value={defectPad}
                      onChange={(e) => setDefectPad(e.target.value)}
                      placeholder="1"
                      className="mt-0.5 h-7 w-full rounded border border-slate-300 bg-white px-1.5 text-[11px] tabular-nums focus:border-red-400 focus:outline-none"
                    />
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={defectLabel}
                    onChange={(e) => setDefectLabel(e.target.value)}
                    placeholder="Label (opsional, mis: Bolong #1)"
                    className="h-7 min-w-0 flex-1 rounded border border-slate-300 bg-white px-2 text-[11px] focus:border-red-400 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleAddDefect}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded bg-red-600 px-2.5 text-[11px] font-semibold text-white transition hover:bg-red-700"
                  >
                    <Plus className="h-3 w-3" />
                    Tambah
                  </button>
                </div>

                <div className="rounded border border-red-100 bg-white/80 px-2 py-1.5 text-[10px] leading-relaxed text-slate-600">
                  <div><strong>X</strong>: jarak dari tepi kiri kain • <strong>Y</strong>: jarak dari tepi atas kain</div>
                  <div><strong>W</strong>: lebar lubang • <strong>H</strong>: tinggi lubang • <strong>Pad</strong>: jarak aman di sekeliling lubang</div>
                  <div className="mt-0.5 text-slate-500">
                    Contoh: lubang 5×4 cm di X:45 Y:110 dengan Pad:1 → area aman jadi 7×6 cm (garis putus-putus merah).
                  </div>
                </div>

                {obstacles.length > 0 && (
                  <div className="space-y-1 pt-1">
                    {obstacles.map((o) => (
                      <div
                        key={o.id}
                        className="flex items-center justify-between rounded border border-red-200 bg-white px-2 py-1 text-[10px] text-slate-700"
                      >
                        <span className="truncate">
                          <strong className="text-red-700">{o.label}</strong> • X:{o.xCm} Y:{o.yCm} ({o.wCm}×{o.hCm} cm, +{o.paddingCm} cm)
                        </span>
                        <button
                          type="button"
                          onClick={() => handleRemoveDefect(o.id)}
                          title="Hapus area cacat"
                          className="ml-2 shrink-0 rounded p-0.5 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {photoScanOpen && (
        <TablePhotoModal
          rollWidthCm={config.rollWidthCm}
          existingCount={obstacles.length}
          onClose={() => setPhotoScanOpen(false)}
          onConfirm={(newObs) => {
            onUpdateConfig({ obstacles: [...obstacles, ...newObs] });
            setPhotoScanOpen(false);
          }}
        />
      )}
    </aside>
  );
}
