'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileCode2,
  FileImage,
  Maximize2,
  Moon,
  Sun,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { DesignItem, GangSheetConfig, PackingResult } from '@/types/gangsheet';
import { formatRupiah } from '@/lib/units';
import { MAX_CLIENT_PNG_LENGTH_CM } from '@/lib/exporters';

interface PreviewCanvasPanelProps {
  items: DesignItem[];
  config: GangSheetConfig;
  result: PackingResult;
  isExportingPdf: boolean;
  isExportingPng: boolean;
  isExportingSvg: boolean;
  exportError: string | null;
  onExportPdf: () => void;
  onExportPng: () => void;
  onExportSvg: () => void;
  onCopyWhatsapp: () => Promise<boolean>;
}

const RULER_SIZE = 28; // px for top and left cm rulers

export function PreviewCanvasPanel({
  items,
  config,
  result,
  isExportingPdf,
  isExportingPng,
  isExportingSvg,
  exportError,
  onExportPdf,
  onExportPng,
  onExportSvg,
  onCopyWhatsapp,
}: PreviewCanvasPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const [imagesVersion, setImagesVersion] = useState(0);

  // px per cm at zoom = 1
  const [pxPerCm, setPxPerCm] = useState<number>(8);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 24, y: 24 });
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef<{ x: number; y: number; panX: number; panY: number }>({
    x: 0,
    y: 0,
    panX: 0,
    panY: 0,
  });
  const [copiedWa, setCopiedWa] = useState(false);
  const [darkSheetBg, setDarkSheetBg] = useState(false);

  // Load images for preview canvas into cache
  useEffect(() => {
    const cache = imageCacheRef.current;
    const activeIds = new Set(items.map((i) => i.id));

    // Remove deleted items from cache
    for (const key of cache.keys()) {
      if (!activeIds.has(key)) {
        cache.delete(key);
      }
    }

    for (const item of items) {
      const existing = cache.get(item.id);
      if (existing && existing.src === item.objectUrl) continue;

      const img = new Image();
      img.onload = () => {
        setImagesVersion((v) => v + 1);
      };
      img.src = item.objectUrl;
      cache.set(item.id, img);
    }
  }, [items]);

  const handleFitToWidth = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const availW = Math.max(200, container.clientWidth - RULER_SIZE - 48);
    const fitScale = Math.max(2, Math.min(24, availW / config.rollWidthCm));
    setPxPerCm(Number(fitScale.toFixed(2)));
    setPan({ x: 24, y: 20 });
  }, [config.rollWidthCm]);

  // Fit on initial mount or roll width change
  useEffect(() => {
    handleFitToWidth();
  }, [handleFitToWidth]);

  // Draw canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const dpr = window.devicePixelRatio || 1;
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (width <= 0 || height <= 0) return;

    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    // Workspace background
    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(0, 0, width, height);

    const sheetW = config.rollWidthCm * pxPerCm;
    const displayLenCm = Math.max(
      result.totalLengthCm,
      config.rollWidthCm * 0.6
    );
    const sheetH = displayLenCm * pxPerCm;

    const originX = RULER_SIZE + pan.x;
    const originY = RULER_SIZE + pan.y;

    // Clip to sheet area below rulers
    ctx.save();
    ctx.beginPath();
    ctx.rect(RULER_SIZE, RULER_SIZE, width - RULER_SIZE, height - RULER_SIZE);
    ctx.clip();

    // Sheet drop shadow
    ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
    ctx.fillRect(originX + 4, originY + 4, sheetW, sheetH);

    // Checkerboard inside PET film sheet
    ctx.save();
    ctx.beginPath();
    ctx.rect(originX, originY, sheetW, sheetH);
    ctx.clip();

    ctx.fillStyle = darkSheetBg ? '#1e293b' : '#ffffff';
    ctx.fillRect(originX, originY, sheetW, sheetH);

    const tile = 10;
    ctx.fillStyle = darkSheetBg ? '#334155' : '#f1f5f9';
    const startCol = Math.max(0, Math.floor((RULER_SIZE - originX) / tile));
    const endCol = Math.min(
      Math.ceil(sheetW / tile),
      Math.ceil((width - originX) / tile)
    );
    const startRow = Math.max(0, Math.floor((RULER_SIZE - originY) / tile));
    const endRow = Math.min(
      Math.ceil(sheetH / tile),
      Math.ceil((height - originY) / tile)
    );
    for (let r = startRow; r < endRow; r++) {
      for (let c = startCol; c < endCol; c++) {
        if ((r + c) % 2 === 1) {
          ctx.fillRect(originX + c * tile, originY + r * tile, tile, tile);
        }
      }
    }

    // Printable margin boundaries
    const marginPx = config.sideMarginCm * pxPerCm;
    const topMarginPx = config.topBottomMarginCm * pxPerCm;
    ctx.save();
    ctx.strokeStyle = 'rgba(14, 165, 233, 0.55)';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(
      originX + marginPx,
      originY + topMarginPx,
      Math.max(0, sheetW - 2 * marginPx),
      Math.max(0, sheetH - 2 * topMarginPx)
    );
    ctx.restore();

    // Draw placed items (apply horizontal mirror if mirrorExport is enabled)
    ctx.save();
    if (config.mirrorExport) {
      ctx.translate(originX + sheetW, 0);
      ctx.scale(-1, 1);
      ctx.translate(-originX, 0);
    }
    for (const placed of result.placedItems) {
      const x = originX + placed.xCm * pxPerCm;
      const y = originY + placed.yCm * pxPerCm;
      const w = placed.wCm * pxPerCm;
      const h = placed.hCm * pxPerCm;

      // Frustum cull (skip horizontal cull when mirrored)
      if (
        (!config.mirrorExport && (x + w < RULER_SIZE || x > width)) ||
        y + h < RULER_SIZE ||
        y > height
      ) {
        continue;
      }

      const img = imageCacheRef.current.get(placed.itemId);
      const rot = placed.rotationDeg ?? (placed.rotated ? 90 : 0);
      if (img && img.complete && img.naturalWidth > 0) {
        ctx.save();
        if (rot === 90) {
          ctx.translate(x + w, y);
          ctx.rotate(Math.PI / 2);
          ctx.drawImage(img, 0, 0, h, w);
        } else if (rot === 180) {
          ctx.translate(x + w, y + h);
          ctx.rotate(Math.PI);
          ctx.drawImage(img, 0, 0, w, h);
        } else if (rot === 270) {
          ctx.translate(x, y + h);
          ctx.rotate(-Math.PI / 2);
          ctx.drawImage(img, 0, 0, h, w);
        } else {
          ctx.drawImage(img, x, y, w, h);
        }
        ctx.restore();
      } else {
        ctx.fillStyle = 'rgba(59, 130, 246, 0.2)';
        ctx.fillRect(x, y, w, h);
      }

      // Bounding box / Cut marks (hide noisy overlapping boxes in shape mode unless cut marks enabled)
      if (config.showCutMarks || config.packingMode !== 'shape') {
        ctx.save();
        if (config.showCutMarks) {
          ctx.strokeStyle = 'rgba(30, 41, 59, 0.75)';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 3]);
        } else {
          ctx.strokeStyle = 'rgba(59, 130, 246, 0.35)';
          ctx.lineWidth = 0.75;
        }
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
      }
    }
    ctx.restore(); // end optional mirror transform

    // Actual used length line if items placed
    if (result.totalLengthCm > 0) {
      const usedEndY = originY + result.totalLengthCm * pxPerCm;
      ctx.save();
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(originX, usedEndY);
      ctx.lineTo(originX + sheetW, usedEndY);
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore(); // end sheet clip

    // Sheet outer border
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 1;
    ctx.strokeRect(originX, originY, sheetW, sheetH);

    ctx.restore(); // end viewport clip

    // Draw Top Ruler (cm)
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(RULER_SIZE, 0, width - RULER_SIZE, RULER_SIZE);
    ctx.strokeStyle = '#cbd5e1';
    ctx.beginPath();
    ctx.moveTo(RULER_SIZE, RULER_SIZE - 0.5);
    ctx.lineTo(width, RULER_SIZE - 0.5);
    ctx.stroke();

    const cmStep = pxPerCm >= 12 ? 1 : pxPerCm >= 4 ? 5 : 10;
    const minCmX = Math.floor((RULER_SIZE - originX) / pxPerCm);
    const maxCmX = Math.ceil((width - originX) / pxPerCm);

    ctx.fillStyle = '#475569';
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    for (
      let cm = Math.floor(minCmX / cmStep) * cmStep;
      cm <= maxCmX;
      cm += cmStep
    ) {
      const rx = originX + cm * pxPerCm;
      if (rx < RULER_SIZE || rx > width) continue;
      const isMajor = cm % (cmStep * 2) === 0 || cm === 0;
      ctx.strokeStyle = '#94a3b8';
      ctx.beginPath();
      ctx.moveTo(rx, isMajor ? RULER_SIZE - 10 : RULER_SIZE - 5);
      ctx.lineTo(rx, RULER_SIZE);
      ctx.stroke();
      if (isMajor) {
        ctx.fillText(`${cm}`, rx, 3);
      }
    }

    // Draw Left Ruler (cm)
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, RULER_SIZE, RULER_SIZE, height - RULER_SIZE);
    ctx.strokeStyle = '#cbd5e1';
    ctx.beginPath();
    ctx.moveTo(RULER_SIZE - 0.5, RULER_SIZE);
    ctx.lineTo(RULER_SIZE - 0.5, height);
    ctx.stroke();

    const minCmY = Math.floor((RULER_SIZE - originY) / pxPerCm);
    const maxCmY = Math.ceil((height - originY) / pxPerCm);

    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    for (
      let cm = Math.floor(minCmY / cmStep) * cmStep;
      cm <= maxCmY;
      cm += cmStep
    ) {
      const ry = originY + cm * pxPerCm;
      if (ry < RULER_SIZE || ry > height) continue;
      const isMajor = cm % (cmStep * 2) === 0 || cm === 0;
      ctx.strokeStyle = '#94a3b8';
      ctx.beginPath();
      ctx.moveTo(isMajor ? RULER_SIZE - 10 : RULER_SIZE - 5, ry);
      ctx.lineTo(RULER_SIZE, ry);
      ctx.stroke();
      if (isMajor) {
        ctx.save();
        ctx.translate(10, ry);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = 'center';
        ctx.fillText(`${cm}`, 0, 0);
        ctx.restore();
      }
    }

    // Top-left corner square
    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(0, 0, RULER_SIZE, RULER_SIZE);
    ctx.strokeStyle = '#cbd5e1';
    ctx.strokeRect(0, 0, RULER_SIZE, RULER_SIZE);
    ctx.fillStyle = '#64748b';
    ctx.font = '9px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('cm', RULER_SIZE / 2, RULER_SIZE / 2);
  }, [config, result, pxPerCm, pan, imagesVersion, darkSheetBg]);

  // Redraw on resize
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      setImagesVersion((v) => v + 1);
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    setPxPerCm((prev) =>
      Number(Math.max(1.5, Math.min(40, prev * factor)).toFixed(2))
    );
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    setIsPanning(true);
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      panX: pan.x,
      panY: pan.y,
    };
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isPanning) return;
    const dx = e.clientX - panStartRef.current.x;
    const dy = e.clientY - panStartRef.current.y;
    setPan({
      x: panStartRef.current.panX + dx,
      y: panStartRef.current.panY + dy,
    });
  };

  const handleMouseUp = () => {
    setIsPanning(false);
  };

  const handleCopyWaClick = async () => {
    const ok = await onCopyWhatsapp();
    if (ok) {
      setCopiedWa(true);
      setTimeout(() => setCopiedWa(false), 2000);
    }
  };

  const pngBlockedByLength = result.totalLengthCm > MAX_CLIENT_PNG_LENGTH_CM;

  return (
    <section className="flex h-full flex-col bg-slate-100">
      {/* Header Statistik */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-4 tabular-nums">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Total Panjang
            </p>
            <p className="text-sm font-bold text-slate-900">
              {result.totalLengthCm.toFixed(1)} cm{' '}
              <span className="text-xs font-normal text-slate-500">
                ({result.totalLengthMeter.toFixed(2)} m)
              </span>
            </p>
          </div>

          <div className="h-7 w-px bg-slate-200" />

          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Total Desain
            </p>
            <p className="text-sm font-bold text-slate-900">
              {result.totalItemsPlaced} pcs
            </p>
          </div>

          <div className="h-7 w-px bg-slate-200" />

          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Efisiensi Area
            </p>
            <p
              className={`text-sm font-bold ${
                result.efficiencyPercent >= 75
                  ? 'text-emerald-600'
                  : 'text-slate-900'
              }`}
            >
              {result.efficiencyPercent.toFixed(1)}%
            </p>
          </div>

          {config.pricePerMeter > 0 && (
            <>
              <div className="h-7 w-px bg-slate-200" />
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Estimasi Tagihan
                </p>
                <p className="text-sm font-bold text-blue-700">
                  {formatRupiah(result.estimatedPrice)}
                </p>
              </div>
            </>
          )}
        </div>

        {/* Zoom Controls */}
        <div className="flex items-center gap-2">
          {config.mirrorExport && (
            <span className="rounded-md bg-amber-100 px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-amber-800">
              Mirror Aktif
            </span>
          )}
          <button
            type="button"
            onClick={() => setDarkSheetBg((v) => !v)}
            title={
              darkSheetBg
                ? 'Ganti latar kanvas ke terang'
                : 'Ganti latar kanvas ke gelap (untuk desain putih / reflektif)'
            }
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition ${
              darkSheetBg
                ? 'border-slate-700 bg-slate-800 text-amber-300 hover:bg-slate-700'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            {darkSheetBg ? (
              <>
                <Sun className="h-3.5 w-3.5" />
                Terang
              </>
            ) : (
              <>
                <Moon className="h-3.5 w-3.5" />
                Gelap
              </>
            )}
          </button>
          <span className="hidden rounded-md bg-slate-100 px-2 py-1 text-[11px] font-medium tabular-nums text-slate-500 sm:inline-block">
            {result.computeTimeMs} ms
          </span>
          <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xs">
            <button
              type="button"
              onClick={() =>
                setPxPerCm((p) => Number(Math.max(1.5, p * 0.8).toFixed(2)))
              }
              title="Zoom Out"
              className="border-r border-slate-200 p-1.5 text-slate-600 transition hover:bg-slate-50"
            >
              <ZoomOut className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={handleFitToWidth}
              title="Fit Lebar Roll"
              className="inline-flex items-center gap-1 border-r border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
            >
              <Maximize2 className="h-3.5 w-3.5" />
              Fit
            </button>
            <button
              type="button"
              onClick={() =>
                setPxPerCm((p) => Number(Math.min(40, p * 1.25).toFixed(2)))
              }
              title="Zoom In"
              className="p-1.5 text-slate-600 transition hover:bg-slate-50"
            >
              <ZoomIn className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Area Kanvas Utama */}
      <div
        ref={containerRef}
        onWheel={handleWheel}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        className={`relative flex-1 overflow-hidden select-none ${
          isPanning ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        <canvas ref={canvasRef} className="block h-full w-full" />

        {items.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="rounded-lg border border-slate-200 bg-white/90 px-5 py-4 text-center shadow-sm backdrop-blur">
              <p className="text-sm font-medium text-slate-700">
                Kanvas Pratinjau Siap
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Unggah file PNG di panel kiri untuk menyusun gang sheet otomatis.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Footer Aksi */}
      <div className="border-t border-slate-200 bg-white px-4 py-3">
        {exportError && (
          <div className="mb-2.5 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {exportError}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={result.totalItemsPlaced === 0 || isExportingPdf}
              onClick={onExportPdf}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              <Download className="h-4 w-4" />
              {isExportingPdf
                ? 'Menyusun PDF...'
                : 'Download PDF Siap Cetak (1:1)'}
            </button>

            <button
              type="button"
              disabled={result.totalItemsPlaced === 0 || isExportingSvg}
              title="Ekspor SVG Vektor 1:1 (siap buka di CorelDRAW / mesin cutting Polyflex & Reflektif)"
              onClick={onExportSvg}
              className="inline-flex items-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-800 transition hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FileCode2 className="h-4 w-4" />
              {isExportingSvg ? 'Menyusun SVG...' : 'Download SVG Vektor (1:1)'}
            </button>

            <button
              type="button"
              disabled={
                result.totalItemsPlaced === 0 ||
                isExportingPng ||
                pngBlockedByLength
              }
              title={
                pngBlockedByLength
                  ? `Panjang > ${MAX_CLIENT_PNG_LENGTH_CM} cm, gunakan Download PDF 1:1`
                  : 'Ekspor PNG 300 DPI'
              }
              onClick={onExportPng}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FileImage className="h-4 w-4" />
              {isExportingPng ? 'Merender PNG...' : 'Download PNG 300 DPI'}
            </button>
          </div>

          <button
            type="button"
            disabled={result.totalItemsPlaced === 0}
            onClick={handleCopyWaClick}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {copiedWa ? (
              <>
                <Check className="h-4 w-4" />
                Tersalin!
              </>
            ) : (
              <>
                <Copy className="h-4 w-4" />
                Salin Rincian ke WhatsApp
              </>
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
