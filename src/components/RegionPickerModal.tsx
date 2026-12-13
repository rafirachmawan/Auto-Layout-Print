'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckSquare,
  Layers,
  Moon,
  Scissors,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { DesignItem } from '@/types/gangsheet';
import { detectImageRegions, ImageRegion } from '@/lib/regionDetector';

interface RegionPickerModalProps {
  item: DesignItem;
  onClose: () => void;
  onConfirm: (
    item: DesignItem,
    selectedRegions: ImageRegion[],
    replaceOriginal: boolean
  ) => Promise<void>;
}

export function RegionPickerModal({
  item,
  onClose,
  onConfirm,
}: RegionPickerModalProps) {
  const [regions, setRegions] = useState<ImageRegion[]>([]);
  const [ignoreWhiteBg, setIgnoreWhiteBg] = useState(false);
  const [darkBg, setDarkBg] = useState(false);
  const [replaceOriginal, setReplaceOriginal] = useState(true);
  const [isDetecting, setIsDetecting] = useState(false);
  const [isApplying, setIsApplying] = useState(false);

  // Drag-to-draw state (in source image pixel coordinates)
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const [draftBox, setDraftBox] = useState<{
    startX: number;
    startY: number;
    currX: number;
    currY: number;
  } | null>(null);

  const imgW = item.trimmedPx.w;
  const imgH = item.trimmedPx.h;
  const cmPerPxX = item.targetCm.w / Math.max(1, imgW);
  const cmPerPxY = item.targetCm.h / Math.max(1, imgH);

  const runAutoDetect = useCallback(
    async (ignoreWhite: boolean) => {
      setIsDetecting(true);
      try {
        const res = await detectImageRegions(item.trimmedBlob, {
          ignoreWhiteBg: ignoreWhite,
        });
        setRegions(res.regions);
      } catch (err) {
        console.error('Auto-detect regions failed:', err);
      } finally {
        setIsDetecting(false);
      }
    },
    [item.trimmedBlob]
  );

  const loadPresetGroups = useCallback(() => {
    if (!item.presetRegions || item.presetRegions.length === 0) return;
    setRegions(
      item.presetRegions.map((p, i) => ({
        id: `reg_grp_${Date.now()}_${i}`,
        label: p.label,
        x: p.x,
        y: p.y,
        w: p.w,
        h: p.h,
        selected: true,
      }))
    );
  }, [item.presetRegions]);

  // Prefer exact CorelDRAW/SVG groups when available; otherwise auto-detect via pixel islands
  useEffect(() => {
    if (item.presetRegions && item.presetRegions.length > 0) {
      loadPresetGroups();
    } else {
      runAutoDetect(false);
    }
  }, [item.presetRegions, loadPresetGroups, runAutoDetect]);

  const clientToImageCoords = (clientX: number, clientY: number) => {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return {
      x: Math.round(rx * imgW),
      y: Math.round(ry * imgH),
    };
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Ignore clicks on existing region controls
    if ((e.target as HTMLElement).closest('[data-region-box="true"]')) {
      return;
    }
    const pt = clientToImageCoords(e.clientX, e.clientY);
    setDraftBox({ startX: pt.x, startY: pt.y, currX: pt.x, currY: pt.y });
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!draftBox) return;
    const pt = clientToImageCoords(e.clientX, e.clientY);
    setDraftBox((prev) =>
      prev ? { ...prev, currX: pt.x, currY: pt.y } : null
    );
  };

  const handleMouseUp = () => {
    if (!draftBox) return;
    const x = Math.min(draftBox.startX, draftBox.currX);
    const y = Math.min(draftBox.startY, draftBox.currY);
    const w = Math.abs(draftBox.currX - draftBox.startX);
    const h = Math.abs(draftBox.currY - draftBox.startY);
    setDraftBox(null);

    // Ignore tiny accidental clicks
    if (w < Math.max(8, imgW * 0.01) || h < Math.max(8, imgH * 0.01)) {
      return;
    }

    setRegions((prev) => [
      ...prev,
      {
        id: `reg_manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        label: `Bagian ${prev.length + 1}`,
        x,
        y,
        w,
        h,
        selected: true,
      },
    ]);
  };

  const toggleRegion = (id: string) => {
    setRegions((prev) =>
      prev.map((r) => (r.id === id ? { ...r, selected: !r.selected } : r))
    );
  };

  const removeRegion = (id: string) => {
    setRegions((prev) => prev.filter((r) => r.id !== id));
  };

  const selectedRegions = regions.filter((r) => r.selected);

  const handleConfirmClick = async () => {
    if (selectedRegions.length === 0) return;
    setIsApplying(true);
    try {
      await onConfirm(item, selectedRegions, replaceOriginal);
      onClose();
    } finally {
      setIsApplying(false);
    }
  };

  const draftRect = draftBox
    ? {
        x: Math.min(draftBox.startX, draftBox.currX),
        y: Math.min(draftBox.startY, draftBox.currY),
        w: Math.abs(draftBox.currX - draftBox.startX),
        h: Math.abs(draftBox.currY - draftBox.startY),
      }
    : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/65 p-3 backdrop-blur-xs sm:p-5">
      <div className="flex h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Modal Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-white">
              <Scissors className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-bold text-slate-900">
                Pilih Bagian Desain — {item.fileName}
              </h2>
              <p className="text-[11px] text-slate-500">
                Klik kotak untuk pilih/batal, atau <strong>drag langsung di gambar</strong> untuk membuat kotak potong baru.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2">
          <div className="flex flex-wrap items-center gap-2">
            {item.presetRegions && item.presetRegions.length > 0 && (
              <button
                type="button"
                onClick={loadPresetGroups}
                className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-700"
              >
                <Layers className="h-3.5 w-3.5" />
                Grup Corel/SVG ({item.presetRegions.length})
              </button>
            )}

            <button
              type="button"
              disabled={isDetecting}
              onClick={() => runAutoDetect(ignoreWhiteBg)}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-blue-700 disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {isDetecting ? 'Mendeteksi...' : 'Deteksi Pixel'}
            </button>

            <label className="flex cursor-pointer items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 select-none">
              <input
                type="checkbox"
                checked={ignoreWhiteBg}
                onChange={(e) => {
                  const next = e.target.checked;
                  setIgnoreWhiteBg(next);
                  runAutoDetect(next);
                }}
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Abaikan latar putih (Sublim)</span>
            </label>

            <button
              type="button"
              onClick={() =>
                setRegions((prev) => prev.map((r) => ({ ...r, selected: true })))
              }
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100"
            >
              <CheckSquare className="h-3.5 w-3.5" />
              Pilih Semua
            </button>

            <button
              type="button"
              onClick={() => setRegions([])}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs font-medium text-slate-600 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Hapus Semua
            </button>
          </div>

          <button
            type="button"
            onClick={() => setDarkBg((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
              darkBg
                ? 'border-slate-700 bg-slate-800 text-amber-300'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'
            }`}
          >
            {darkBg ? (
              <>
                <Sun className="h-3.5 w-3.5" />
                Latar Terang
              </>
            ) : (
              <>
                <Moon className="h-3.5 w-3.5" />
                Latar Gelap
              </>
            )}
          </button>
        </div>

        {/* Main Content: Canvas + Selected List */}
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_270px]">
          {/* Interactive Image Area */}
          <div className="flex min-h-0 items-center justify-center overflow-auto bg-slate-200/80 p-4 select-none">
            <div
              ref={overlayRef}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
              className="relative inline-block max-h-full max-w-full cursor-crosshair shadow-md"
              style={{
                backgroundColor: darkBg ? '#1e293b' : '#ffffff',
                backgroundImage: darkBg
                  ? 'linear-gradient(45deg, #334155 25%, transparent 25%), linear-gradient(-45deg, #334155 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #334155 75%), linear-gradient(-45deg, transparent 75%, #334155 75%)'
                  : 'linear-gradient(45deg, #e2e8f0 25%, transparent 25%), linear-gradient(-45deg, #e2e8f0 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #e2e8f0 75%), linear-gradient(-45deg, transparent 75%, #e2e8f0 75%)',
                backgroundSize: '16px 16px',
                backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={item.objectUrl}
                alt={item.fileName}
                draggable={false}
                className="block max-h-[65vh] max-w-full object-contain pointer-events-none"
              />

              {/* Existing Region Boxes */}
              {regions.map((r, idx) => {
                const leftPct = (r.x / imgW) * 100;
                const topPct = (r.y / imgH) * 100;
                const widthPct = (r.w / imgW) * 100;
                const heightPct = (r.h / imgH) * 100;
                const wCm = (r.w * cmPerPxX).toFixed(1);
                const hCm = (r.h * cmPerPxY).toFixed(1);

                return (
                  <div
                    key={r.id}
                    data-region-box="true"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleRegion(r.id);
                    }}
                    style={{
                      left: `${leftPct}%`,
                      top: `${topPct}%`,
                      width: `${widthPct}%`,
                      height: `${heightPct}%`,
                    }}
                    title={`${r.label} (${wCm} × ${hCm} cm) — klik untuk pilih/batal`}
                    className={`absolute cursor-pointer transition ${
                      r.selected
                        ? 'border-2 border-emerald-500 bg-emerald-500/15'
                        : 'border-2 border-dashed border-slate-400 bg-slate-500/10 opacity-60 hover:opacity-90'
                    }`}
                  >
                    <div
                      className={`absolute -top-5 left-0 flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-bold whitespace-nowrap shadow-xs ${
                        r.selected
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-600 text-white'
                      }`}
                    >
                      <span>#{idx + 1}</span>
                      <span className="font-normal opacity-90">
                        {wCm}×{hCm}cm
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          removeRegion(r.id);
                        }}
                        className="ml-0.5 rounded hover:bg-black/20"
                        title="Hapus kotak ini"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}

              {/* Live Draft Box while Dragging */}
              {draftRect && draftRect.w > 2 && draftRect.h > 2 && (
                <div
                  style={{
                    left: `${(draftRect.x / imgW) * 100}%`,
                    top: `${(draftRect.y / imgH) * 100}%`,
                    width: `${(draftRect.w / imgW) * 100}%`,
                    height: `${(draftRect.h / imgH) * 100}%`,
                  }}
                  className="pointer-events-none absolute border-2 border-blue-600 bg-blue-500/20"
                >
                  <div className="absolute -top-5 left-0 rounded bg-blue-600 px-1.5 py-0.5 text-[10px] font-semibold text-white whitespace-nowrap">
                    {(draftRect.w * cmPerPxX).toFixed(1)}×
                    {(draftRect.h * cmPerPxY).toFixed(1)}cm
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right Sidebar: Region Checklist */}
          <div className="flex min-h-0 flex-col border-t border-slate-200 bg-white lg:border-t-0 lg:border-l">
            <div className="border-b border-slate-200 px-3.5 py-2.5">
              <p className="text-xs font-semibold text-slate-800">
                Daftar Bagian ({selectedRegions.length}/{regions.length} dipilih)
              </p>
            </div>

            <div className="flex-1 divide-y divide-slate-100 overflow-y-auto px-2 py-1">
              {regions.length === 0 ? (
                <div className="px-2 py-6 text-center text-xs text-slate-400">
                  Belum ada kotak. Klik <strong>Deteksi Otomatis</strong> atau{' '}
                  <strong>drag langsung</strong> di atas gambar.
                </div>
              ) : (
                regions.map((r, idx) => {
                  const wCm = (r.w * cmPerPxX).toFixed(1);
                  const hCm = (r.h * cmPerPxY).toFixed(1);
                  return (
                    <div
                      key={r.id}
                      className="flex items-center justify-between gap-2 px-1.5 py-2"
                    >
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={r.selected}
                          onChange={() => toggleRegion(r.id)}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                        />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-slate-800">
                            #{idx + 1} {r.label}
                          </p>
                          <p className="text-[10px] tabular-nums text-slate-500">
                            {wCm} × {hCm} cm
                          </p>
                        </div>
                      </label>
                      <button
                        type="button"
                        onClick={() => removeRegion(r.id)}
                        className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                        title="Hapus"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="space-y-2.5 border-t border-slate-200 bg-slate-50 p-3">
              <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-700">
                <input
                  type="checkbox"
                  checked={replaceOriginal}
                  onChange={(e) => setReplaceOriginal(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <span>Hapus gambar penuh setelah dipotong</span>
              </label>

              <button
                type="button"
                disabled={selectedRegions.length === 0 || isApplying}
                onClick={handleConfirmClick}
                className="w-full rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {isApplying
                  ? 'Memotong & Memasukkan...'
                  : `Masukkan ${selectedRegions.length} Bagian ke Kanvas`}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
