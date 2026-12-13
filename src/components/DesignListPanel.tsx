'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  Info,
  Lock,
  LockOpen,
  RotateCcw,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { DesignItem, GangSheetConfig, RollPreset } from '@/types/gangsheet';
import { DEFAULT_DPI, pxToCmAtDpi } from '@/lib/units';

interface DesignListPanelProps {
  items: DesignItem[];
  config: GangSheetConfig;
  isProcessingFiles: boolean;
  uploadError: string | null;
  onFilesSelected: (files: FileList | File[]) => void;
  onUpdateItemWidth: (id: string, widthCm: number) => void;
  onResetItemWidthTo300Dpi: (id: string) => void;
  onUpdateItemQty: (id: string, qty: number) => void;
  onToggleItemLock: (id: string) => void;
  onRemoveItem: (id: string) => void;
  onResetAll: () => void;
  onUpdateConfig: (patch: Partial<GangSheetConfig>) => void;
}

export function DesignListPanel({
  items,
  config,
  isProcessingFiles,
  uploadError,
  onFilesSelected,
  onUpdateItemWidth,
  onResetItemWidthTo300Dpi,
  onUpdateItemQty,
  onToggleItemLock,
  onRemoveItem,
  onResetAll,
  onUpdateConfig,
}: DesignListPanelProps) {
  const inputId = 'gangsheet-png-upload';
  const [isDragging, setIsDragging] = useState(false);
  const [widthDrafts, setWidthDrafts] = useState<Record<string, string>>({});
  const [qtyDrafts, setQtyDrafts] = useState<Record<string, string>>({});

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
    if (preset === '60') {
      onUpdateConfig({ rollPreset: '60', rollWidthCm: 60, sideMarginCm: 1 });
    } else if (preset === '30') {
      onUpdateConfig({ rollPreset: '30', rollWidthCm: 30, sideMarginCm: 1 });
    } else {
      onUpdateConfig({ rollPreset: 'custom' });
    }
  };

  return (
    <aside className="flex h-full flex-col overflow-y-auto border-b border-slate-200 bg-slate-50/60 p-3.5 pb-6 space-y-3.5 lg:border-b-0 lg:border-r">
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
                onResetAll();
              }}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset Semua
            </button>
          )}
        </div>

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
              ? 'Memproses & auto-trim gambar...'
              : items.length > 0
                ? 'Klik atau drag & drop PNG lagi untuk menambah'
                : 'Drag & drop PNG di sini (maks 50 MB/file)'}
          </span>
          <input
            id={inputId}
            type="file"
            accept=".png,image/png"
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
              <div className="grid grid-cols-[minmax(0,1fr)_108px_68px_58px] items-center gap-2 border-b border-slate-200 bg-slate-50 px-2.5 py-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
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
                      }`}
                    >
                      <div className="grid grid-cols-[minmax(0,1fr)_108px_68px_58px] items-center gap-2">
                        {/* Col 1: Thumbnail + Name + Clean px + Auto Height */}
                        <div className="flex min-w-0 items-center gap-2">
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
                              className="h-full w-full object-contain"
                            />
                          </div>
                          <div className="min-w-0">
                            <p
                              className="truncate text-xs font-semibold text-slate-800"
                              title={item.fileName}
                            >
                              {item.fileName}
                            </p>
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

                        {/* Col 4: Lock & Delete (X) */}
                        <div className="flex items-center justify-end gap-1">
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
                <option value="60">60 cm (area cetak 58 cm)</option>
                <option value="30">30 cm (area cetak 28 cm)</option>
                <option value="custom">Custom (cm)</option>
              </select>
              {config.rollPreset === 'custom' && (
                <div className="relative w-24">
                  <input
                    type="number"
                    min={10}
                    max={200}
                    step={1}
                    value={config.rollWidthCm}
                    onChange={(e) =>
                      onUpdateConfig({
                        rollWidthCm: Math.max(
                          10,
                          parseFloat(e.target.value) || 60
                        ),
                      })
                    }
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
                checked={config.allowRotation}
                onChange={(e) =>
                  onUpdateConfig({ allowRotation: e.target.checked })
                }
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Putar 90° otomatis</span>
            </label>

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
          </div>
        </div>
      </div>

      {/* Section 3: Info Klien & Harga (Opsional) */}
      <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
        <div className="mb-3 flex items-center gap-2">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[11px] font-bold text-white">
            3
          </span>
          <h2 className="text-sm font-semibold text-slate-900">
            Info Klien &amp; Harga (Opsional)
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div>
            <label className="block text-[11px] font-medium text-slate-600">
              Nama Klien / Order
            </label>
            <input
              type="text"
              placeholder="cth: Vendor Baju - 8-3"
              value={config.clientName}
              onChange={(e) => onUpdateConfig({ clientName: e.target.value })}
              className="mt-1 h-8 w-full rounded-md border border-slate-300 px-2.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-600">
              No. WhatsApp
            </label>
            <input
              type="text"
              placeholder="6281234567890"
              value={config.clientWhatsapp}
              onChange={(e) =>
                onUpdateConfig({ clientWhatsapp: e.target.value })
              }
              className="mt-1 h-8 w-full rounded-md border border-slate-300 px-2.5 text-xs tabular-nums text-slate-800 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="block text-[11px] font-medium text-slate-600">
              Harga per Meter
            </label>
            <div className="relative mt-1">
              <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-medium text-slate-400">
                Rp
              </span>
              <input
                type="number"
                min={0}
                step={1000}
                value={config.pricePerMeter}
                onChange={(e) =>
                  onUpdateConfig({
                    pricePerMeter: Math.max(
                      0,
                      parseInt(e.target.value, 10) || 0
                    ),
                  })
                }
                className="h-8 w-full rounded-md border border-slate-300 pl-8 pr-2.5 text-xs tabular-nums text-slate-800 focus:border-blue-500 focus:outline-none"
              />
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
