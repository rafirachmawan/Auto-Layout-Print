'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Download,
  FileJson,
  ImageDown,
  Layers,
  Loader2,
  Maximize2,
  Moon,
  Sun,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { computePaddedDefectRect } from '@/lib/defects';
import type { MarkerPreviewSummary } from '@/lib/exporters';
import {
  DesignItem,
  GangSheetConfig,
  MarkerBatch,
  MarkerZone,
  PackingResult,
} from '@/types/gangsheet';

interface PreviewCanvasPanelProps {
  items: DesignItem[];
  config: GangSheetConfig;
  result: PackingResult;
  markerSummary?: MarkerPreviewSummary | null;
  markerZones?: MarkerZone[];
  markerSpreadingSteps?: string[];
  markerBatches?: MarkerBatch[];
  markerBatchIndex?: number;
  onSelectMarkerBatch?: (idx: number) => void;
  isLoading?: boolean;
  loadingText?: string | null;
  isExportingPdf: boolean;
  isExportingCdr: boolean;
  isExportingPreview: boolean;
  exportError: string | null;
  namaLayout: string;
  onExportPdf: () => void;
  onExportCdr: () => void;
  onExportJson: () => void;
  onExportPreview: (darkBg: boolean) => void;
}

const RULER_SIZE = 28; // px for top and left cm rulers

export function PreviewCanvasPanel({
  items,
  config,
  result,
  markerSummary = null,
  markerZones,
  markerSpreadingSteps,
  markerBatches,
  markerBatchIndex = 0,
  onSelectMarkerBatch,
  isLoading = false,
  loadingText = null,
  isExportingPdf,
  isExportingCdr,
  isExportingPreview,
  exportError,
  namaLayout,
  onExportPdf,
  onExportCdr,
  onExportJson,
  onExportPreview,
}: PreviewCanvasPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const patternCacheRef = useRef<{
    ctx: CanvasRenderingContext2D;
    dark: boolean;
    pattern: CanvasPattern | null;
  } | null>(null);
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
  const [darkSheetBg, setDarkSheetBg] = useState(true);
  const [showMarkerDetails, setShowMarkerDetails] = useState(false);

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

  const sheetCount = Math.max(1, result.sheets?.length ?? 0);
  const sheetGapCm = Math.max(8, Math.round(config.rollWidthCm * 0.15));

  const handleFitToWidth = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const availW = Math.max(200, container.clientWidth - RULER_SIZE - 48);
    const totalFitCm =
      sheetCount * config.rollWidthCm + (sheetCount - 1) * sheetGapCm;
    const fitScale = Math.max(1.5, Math.min(24, availW / totalFitCm));
    setPxPerCm(Number(fitScale.toFixed(2)));
    setPan({ x: 24, y: 24 });
  }, [config.rollWidthCm, sheetCount, sheetGapCm]);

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

    const targetW = Math.floor(width * dpr);
    const targetH = Math.floor(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    // Workspace background (matches CorelDRAW dark gray when darkSheetBg is active)
    ctx.fillStyle = darkSheetBg ? '#3f3f3f' : '#e2e8f0';
    ctx.fillRect(0, 0, width, height);

    const sheets =
      result.sheets && result.sheets.length > 0
        ? result.sheets
        : [
            {
              sheetIndex: 0,
              lengthCm: Math.max(
                result.totalLengthCm,
                config.rollWidthCm * 0.6
              ),
              itemsCount: result.totalItemsPlaced,
            },
          ];

    const sheetW = config.rollWidthCm * pxPerCm;
    const hasPerSheetZones = Boolean(
      (markerBatches && markerBatches.some((b) => (b.zones?.length ?? 0) > 0)) ||
        (markerZones && markerZones.length > 0),
    );
    const sheetGapPx =
      sheets.length > 1 && hasPerSheetZones
        ? Math.max(sheetGapCm * pxPerCm, 400)
        : sheetGapCm * pxPerCm;

    const originX = RULER_SIZE + pan.x;
    const originY = RULER_SIZE + pan.y;

    // Clip to sheet area below rulers
    ctx.save();
    ctx.beginPath();
    ctx.rect(RULER_SIZE, RULER_SIZE, width - RULER_SIZE, height - RULER_SIZE);
    ctx.clip();

    const marginPx = config.sideMarginCm * pxPerCm;
    const topMarginPx = config.topBottomMarginCm * pxPerCm;
    const tile = 10;

    let checkerPattern: CanvasPattern | null = null;
    const cachedPattern = patternCacheRef.current;
    if (
      cachedPattern &&
      cachedPattern.ctx === ctx &&
      cachedPattern.dark === darkSheetBg
    ) {
      checkerPattern = cachedPattern.pattern;
    } else {
      const pCanvas = document.createElement('canvas');
      pCanvas.width = tile * 2;
      pCanvas.height = tile * 2;
      const pCtx = pCanvas.getContext('2d');
      if (pCtx) {
        pCtx.fillStyle = darkSheetBg ? '#4a4a4a' : '#ffffff';
        pCtx.fillRect(0, 0, tile * 2, tile * 2);
        pCtx.fillStyle = darkSheetBg ? '#4a4a4a' : '#f1f5f9';
        pCtx.fillRect(tile, 0, tile, tile);
        pCtx.fillRect(0, tile, tile, tile);
        checkerPattern = ctx.createPattern(pCanvas, 'repeat');
      }
      patternCacheRef.current = {
        ctx,
        dark: darkSheetBg,
        pattern: checkerPattern,
      };
    }

    for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
      const s = sheets[sIdx];
      const sOriginX = originX + sIdx * (sheetW + sheetGapPx);
      const sOriginY = originY;
      const sH = s.lengthCm * pxPerCm;

      // Sheet drop shadow
      ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
      ctx.fillRect(sOriginX + 4, sOriginY + 4, sheetW, sH);

      // Checkerboard inside PET film sheet
      ctx.save();
      ctx.beginPath();
      ctx.rect(sOriginX, sOriginY, sheetW, sH);
      ctx.clip();

      if (checkerPattern) {
        ctx.save();
        ctx.translate(sOriginX, sOriginY);
        ctx.fillStyle = checkerPattern;
        ctx.fillRect(0, 0, sheetW, sH);
        ctx.restore();
      } else {
        ctx.fillStyle = darkSheetBg ? '#4a4a4a' : '#ffffff';
        ctx.fillRect(sOriginX, sOriginY, sheetW, sH);
      }

      // Printable margin boundaries
      ctx.save();
      ctx.strokeStyle = 'rgba(14, 165, 233, 0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(
        sOriginX + marginPx,
        sOriginY + topMarginPx,
        Math.max(0, sheetW - 2 * marginPx),
        Math.max(0, sH - 2 * topMarginPx)
      );
      ctx.restore();

      // Draw placed items for this sheet (apply horizontal mirror if mirrorExport is enabled)
      ctx.save();
      if (config.mirrorExport) {
        ctx.translate(sOriginX + sheetW, 0);
        ctx.scale(-1, 1);
        ctx.translate(-sOriginX, 0);
      }
      for (const placed of result.placedItems) {
        if ((placed.sheetIndex ?? 0) !== s.sheetIndex) continue;

        const x = sOriginX + placed.xCm * pxPerCm;
        const y = sOriginY + placed.yCm * pxPerCm;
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
          if (rot % 90 !== 0 && placed.origWCm && placed.origHCm) {
            const cx = x + (placed.centerOffsetXCm ?? placed.wCm / 2) * pxPerCm;
            const cy = y + (placed.centerOffsetYCm ?? placed.hCm / 2) * pxPerCm;
            const ow = placed.origWCm * pxPerCm;
            const oh = placed.origHCm * pxPerCm;
            ctx.translate(cx, cy);
            ctx.rotate((rot * Math.PI) / 180);
            ctx.drawImage(img, -ow / 2, -oh / 2, ow, oh);
          } else if (rot === 90) {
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

        // Bounding box / Cut marks (hide noisy overlapping boxes in shape/ultra mode unless cut marks enabled)
        if (config.showCutMarks || config.packingMode === 'rect') {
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

      // Actual used length line if items placed on this sheet
      if (result.totalLengthCm > 0) {
        const usedEndY = sOriginY + s.lengthCm * pxPerCm;
        ctx.save();
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(sOriginX, usedEndY);
        ctx.lineTo(sOriginX + sheetW, usedEndY);
        ctx.stroke();
        ctx.restore();
      }

      // Optional: Draw defect / hole obstacle zones (padded safety border + inner defect box)
      if (config.obstacles && config.obstacles.length > 0 && sIdx === 0) {
        for (const d of config.obstacles) {
          const rect = computePaddedDefectRect(d, config.rollWidthCm);
          if (rect.wCm <= 0 || rect.hCm <= 0) continue;

          const px = sOriginX + rect.xCm * pxPerCm;
          const py = sOriginY + rect.yCm * pxPerCm;
          const pw = rect.wCm * pxPerCm;
          const ph = rect.hCm * pxPerCm;

          ctx.save();
          // Outer safety padding area (semi-transparent red + dashed border)
          ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
          ctx.fillRect(px, py, pw, ph);
          ctx.strokeStyle = '#dc2626';
          ctx.lineWidth = 1.25;
          ctx.setLineDash([5, 3]);
          ctx.strokeRect(px, py, pw, ph);

          // Inner raw defect hole
          const rx = sOriginX + rect.rawXCm * pxPerCm;
          const ry = sOriginY + rect.rawYCm * pxPerCm;
          const rw = rect.rawWCm * pxPerCm;
          const rh = rect.rawHCm * pxPerCm;
          ctx.setLineDash([]);
          ctx.fillStyle = 'rgba(220, 38, 38, 0.35)';
          ctx.fillRect(rx, ry, rw, rh);
          ctx.strokeStyle = '#991b1b';
          ctx.lineWidth = 1;
          ctx.strokeRect(rx, ry, rw, rh);

          // Diagonal X cross inside raw defect
          ctx.beginPath();
          ctx.moveTo(rx, ry);
          ctx.lineTo(rx + rw, ry + rh);
          ctx.moveTo(rx + rw, ry);
          ctx.lineTo(rx, ry + rh);
          ctx.stroke();

          // Label pill
          ctx.font = 'bold 10px ui-sans-serif, system-ui, sans-serif';
          const tw = ctx.measureText(rect.label).width;
          ctx.fillStyle = 'rgba(185, 28, 28, 0.92)';
          ctx.fillRect(px, Math.max(sOriginY, py - 15), tw + 8, 14);
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(rect.label, px + 4, Math.max(sOriginY + 7, py - 8));
          ctx.restore();
        }
      }

      ctx.restore(); // end sheet clip

      // Sheet outer border
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 1;
      ctx.strokeRect(sOriginX, sOriginY, sheetW, sH);

      // Stepped-Zone dividers & right-side labels (khusus mode Gelar Bertingkat)
      const sheetZones =
        markerBatches && markerBatches[sIdx]?.zones?.length
          ? markerBatches[sIdx].zones
          : sIdx === 0
            ? markerZones
            : undefined;
      if (sheetZones && sheetZones.length > 0) {
        const isCompSheet = markerBatches?.[sIdx]?.batchKind === 'complement';
        for (const z of sheetZones) {
          const y0 = sOriginY + z.yStartCm * pxPerCm;
          const y1 = sOriginY + z.yEndCm * pxPerCm;
          const midY = (y0 + y1) / 2;

          // Garis batas horizontal antar zona
          if (z.zoneIndex > 1) {
            ctx.save();
            ctx.strokeStyle = isCompSheet ? '#10b981' : '#f59e0b';
            ctx.lineWidth = 2;
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            ctx.moveTo(sOriginX, y0);
            ctx.lineTo(sOriginX + sheetW + 10, y0);
            ctx.stroke();
            ctx.restore();
          }

          // Bracket tipis & label di sisi kanan luar kain agar tidak menutupi pola
          ctx.save();
          const bracketX = sOriginX + sheetW + 6;
          ctx.strokeStyle = isCompSheet ? '#059669' : '#d97706';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(bracketX, y0 + 2);
          ctx.lineTo(bracketX + 5, y0 + 2);
          ctx.lineTo(bracketX + 5, y1 - 2);
          ctx.lineTo(bracketX, y1 - 2);
          ctx.stroke();

          const badgeText = `ZONA ${z.zoneIndex} · ${z.lengthCm.toFixed(1)} cm (${z.yStartCm.toFixed(1)}–${z.yEndCm.toFixed(1)} cm) · ${z.stacks} gelaran (${z.fabricLayers} lapis) · ${z.label} · ${z.efficiencyPercent.toFixed(1)}%`;
          ctx.font = 'bold 10px ui-sans-serif, system-ui, sans-serif';
          const tw = ctx.measureText(badgeText).width;
          const bx = bracketX + 10;
          const bh = 18;
          const by = midY - bh / 2;
          ctx.fillStyle = isCompSheet
            ? 'rgba(4, 120, 87, 0.92)'
            : 'rgba(180, 83, 9, 0.92)';
          ctx.fillRect(bx, by, tw + 12, bh);
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(badgeText, bx + 6, midY);
          ctx.restore();
        }
      }

      // Canvas badge above/top-left when multiple layouts exist in 1 canvas
      if (sheets.length > 1) {
        const batchMeta = markerBatches?.[sIdx];
        const label = batchMeta?.batchTitle
          ? `Layout ${sIdx + 1} · ${batchMeta.batchTitle} (${s.lengthCm.toFixed(1)} cm · ${batchMeta.stacks} glr)`
          : `Kanvas ${sIdx + 1} (${s.lengthCm.toFixed(1)} cm)`;
        ctx.save();
        ctx.font = 'bold 10px ui-sans-serif, system-ui, sans-serif';
        const textW = ctx.measureText(label).width;
        const pillW = textW + 12;
        const pillH = 18;
        const pillY = Math.max(RULER_SIZE + 2, sOriginY - pillH - 4);
        ctx.fillStyle = 'rgba(37, 99, 235, 0.92)';
        ctx.fillRect(sOriginX, pillY, pillW, pillH);
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, sOriginX + 6, pillY + pillH / 2);
        ctx.restore();
      }
    }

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
  }, [config, result, pxPerCm, pan, imagesVersion, darkSheetBg, markerZones, markerBatches]);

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
              {result.sheets && result.sheets.length > 1 && (
                <span className="ml-1.5 rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700">
                  {result.sheets.length} Hal
                </span>
              )}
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

          {markerSummary && (
            <>
              <div className="h-7 w-px bg-slate-200" />
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-wider text-indigo-400">
                  Tumpukan
                </p>
                <p className="text-sm font-bold text-indigo-900">
                  {markerSummary.tubularMode
                    ? `${markerSummary.stacks} gelaran`
                    : `${markerSummary.stacks} lapis`}
                  {markerSummary.tubularMode && (
                    <span className="ml-1 text-xs font-normal text-indigo-600">
                      ({markerSummary.fabricLayers} lapis)
                    </span>
                  )}
                </p>
              </div>

              <div className="h-7 w-px bg-slate-200" />
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-wider text-indigo-400">
                  Total Kain
                </p>
                <p
                  className="text-sm font-bold text-indigo-900"
                  title="Total panjang kain yang dibutuhkan untuk seluruh gelaran"
                >
                  {markerSummary.totalFabricMeter.toFixed(2)} m
                </p>
              </div>

              {markerSummary.producedSummary && (
                <>
                  <div className="h-7 w-px bg-slate-200" />
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-indigo-400">
                      Hasil / Lebih
                    </p>
                    <p className="text-sm font-bold text-emerald-700">
                      {markerSummary.producedSummary}
                    </p>
                  </div>
                </>
              )}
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
          <span className="hidden items-center gap-1.5 rounded-md bg-slate-100 px-2 py-1 text-[11px] font-medium tabular-nums text-slate-500 sm:inline-flex">
            {isLoading ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin text-blue-600" />
                Memproses...
              </>
            ) : (
              `${result.computeTimeMs} ms`
            )}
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

      {(markerSummary || (markerBatches && markerBatches.length > 1)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-200/80 bg-indigo-50/70 px-4 py-1.5 text-[11px] text-indigo-950">
          <div className="flex flex-wrap items-center gap-1.5">
            {markerBatches && markerBatches.length > 1 ? (
              markerBatches.map((b, idx) => {
                const active = idx === markerBatchIndex;
                const isComp = b.batchKind === 'complement';
                const title = b.batchTitle
                  ? `Layout ${idx + 1} · ${b.batchTitle}`
                  : `Layout ${idx + 1}`;
                return (
                  <button
                    key={b.batchIndex}
                    type="button"
                    onClick={() => onSelectMarkerBatch?.(idx)}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold transition ${
                      active
                        ? isComp
                          ? 'border-emerald-600 bg-emerald-600 text-white shadow-2xs'
                          : 'border-indigo-600 bg-indigo-600 text-white shadow-2xs'
                        : isComp
                          ? 'border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                          : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <span>{title}</span>
                    <span
                      className={`rounded px-1 text-[10px] font-normal ${
                        active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {b.lengthCm.toFixed(1)} cm · {b.stacks} glr
                    </span>
                  </button>
                );
              })
            ) : markerSummary ? (
              <span className="rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                {markerSummary.batchLabel}
              </span>
            ) : null}

            {markerSummary && (
              <span className="ml-1 hidden text-[11px] text-indigo-900 md:inline">
                <strong>{markerSummary.batchDetail}</strong>
              </span>
            )}
          </div>

          {((markerZones && markerZones.length > 0) ||
            (markerSpreadingSteps && markerSpreadingSteps.length > 0)) && (
            <button
              type="button"
              onClick={() => setShowMarkerDetails((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-300 bg-white px-2.5 py-0.5 text-[11px] font-semibold text-indigo-800 shadow-2xs transition hover:bg-indigo-100"
            >
              <span>
                {showMarkerDetails
                  ? 'Sembunyikan Rincian'
                  : markerZones && markerZones.length > 0
                    ? `Rincian Zona & Gelar (${markerZones.length} Zona${markerSpreadingSteps?.length ? ` · ${markerSpreadingSteps.length} Langkah` : ''})`
                    : `Urutan Gelar (${markerSpreadingSteps?.length ?? 0} Langkah)`}
              </span>
              {showMarkerDetails ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          )}
        </div>
      )}

      {showMarkerDetails &&
        ((markerZones && markerZones.length > 0) ||
          (markerSpreadingSteps && markerSpreadingSteps.length > 0)) && (
        <div className="max-h-44 space-y-1.5 overflow-y-auto border-b border-amber-200 bg-amber-50/80 px-4 py-2 text-[11px] text-amber-950">
          {markerZones && markerZones.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {markerZones.map((z) => (
                <span
                  key={z.zoneIndex}
                  className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10.5px] tabular-nums shadow-2xs"
                >
                  <strong className="text-amber-800">Zona {z.zoneIndex}</strong>
                  <span className="text-slate-500">({z.label}):</span>
                  <strong className="text-slate-900">
                    0–{z.yEndCm.toFixed(1)} cm
                  </strong>
                  {z.zoneIndex > 1 && (
                    <span className="text-slate-500">
                      (segmen {z.lengthCm.toFixed(1)} cm)
                    </span>
                  )}
                  <span className="font-semibold text-indigo-700">
                    · {z.stacks} gelaran ({z.fabricLayers} lapis)
                  </span>
                  {z.colorStacks && z.colorStacks.length > 0 && (
                    <span className="rounded bg-slate-100 px-1 text-[10px] font-semibold text-slate-700">
                      {z.colorStacks.map((c) => `${c.warna} ${c.stacks}`).join(' + ')}
                    </span>
                  )}
                </span>
              ))}
            </div>
          )}
          {markerSummary?.hasilJadiSummary &&
            markerSummary.hasilJadiSummary.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 text-[10.5px] font-medium text-indigo-900">
                <strong className="text-indigo-700">Hasil Jadi:</strong>
                {markerSummary.hasilJadiSummary.map((hs, idx) => (
                  <span
                    key={idx}
                    className="rounded border border-indigo-300 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums"
                  >
                    {hs}
                  </span>
                ))}
              </div>
            )}
          {markerSpreadingSteps && markerSpreadingSteps.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-[10.5px] font-medium text-emerald-900">
              <strong className="text-emerald-700">Urutan Gelar:</strong>
              {markerSpreadingSteps.map((st, idx) => (
                <span
                  key={idx}
                  className="rounded border border-emerald-300 bg-emerald-50 px-1.5 py-0.5 text-[10px]"
                >
                  {idx + 1}. {st.replace(/^\d+\.\s*/, '')}
                </span>
              ))}
            </div>
          )}
          {markerSummary?.sisaDetail && markerSummary.sisaDetail.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-[10.5px] font-medium text-orange-900">
              <strong className="text-orange-700">Rincian Sisa:</strong>
              {markerSummary.sisaDetail.map((sd, idx) => (
                <span
                  key={idx}
                  className="rounded border border-orange-300 bg-orange-50 px-1.5 py-0.5 text-[10px]"
                >
                  {sd}
                </span>
              ))}
            </div>
          )}
          {markerSummary?.efficiencySuggestion && (
            <div className="flex flex-wrap items-center gap-1 text-[10.5px] font-medium text-blue-900">
              <strong className="text-blue-700">Saran 100%:</strong>
              <span className="rounded border border-blue-300 bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold">
                {markerSummary.efficiencySuggestion}
              </span>
            </div>
          )}
        </div>
      )}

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

        {items.length === 0 && !isLoading && (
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

        {isLoading && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-slate-900/10 backdrop-blur-[1px]">
            <div className="flex items-center gap-2.5 rounded-xl border border-blue-200 bg-white/95 px-4 py-3 shadow-lg">
              <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
              <div className="text-left">
                <p className="text-xs font-semibold text-slate-800">
                  Sedang Memproses Layout...
                </p>
                <p className="text-[11px] text-slate-500">
                  {loadingText ||
                    'Menghitung posisi desain paling optimal di canvas'}
                </p>
              </div>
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

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={result.totalItemsPlaced === 0 || isExportingPdf}
            title="Ekspor PDF Vektor CMYK 1:1 (100% warna CMYK & vektor utuh, jalan di VPS Linux tanpa CorelDRAW)"
            onClick={onExportPdf}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            <Download className="h-4 w-4" />
            {isExportingPdf
              ? 'Menyusun PDF CMYK...'
              : 'Download PDF Vektor CMYK (1:1)'}
          </button>

          {process.env.NEXT_PUBLIC_ENABLE_COREL_SELECTION !== 'false' && (
            <button
              type="button"
              disabled={
                result.totalItemsPlaced === 0 ||
                isExportingCdr ||
                !namaLayout.trim()
              }
              title={
                !namaLayout.trim()
                  ? 'Wajib isi Nama Layout di panel kiri terlebih dahulu'
                  : 'Ekspor file .cdr asli (100% warna CMYK, PowerClip & vektor utuh via CorelDRAW lokal)'
              }
              onClick={onExportCdr}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              <Layers className="h-4 w-4" />
              {isExportingCdr
                ? 'Menyusun CDR CMYK...'
                : 'Download CDR Asli (CMYK 1:1)'}
            </button>
          )}

          <button
            type="button"
            disabled={result.totalItemsPlaced === 0 || !namaLayout.trim()}
            title={
              !namaLayout.trim()
                ? 'Wajib isi Nama Layout di panel kiri terlebih dahulu'
                : 'Download file JSON berisi namaLayout, ukuran (total panjang cm), dan catatan'
            }
            onClick={onExportJson}
            className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-amber-700 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            <FileJson className="h-4 w-4" />
            Download JSON
          </button>

          <button
            type="button"
            disabled={
              result.totalItemsPlaced === 0 ||
              isExportingPreview ||
              !namaLayout.trim()
            }
            title={
              !namaLayout.trim()
                ? 'Wajib isi Nama Layout di panel kiri terlebih dahulu'
                : 'Download gambar preview keseluruhan area kanvas (semua halaman terlihat dalam 1 gambar)'
            }
            onClick={() => onExportPreview(darkSheetBg)}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
          >
            <ImageDown className="h-4 w-4 text-slate-600" />
            {isExportingPreview
              ? 'Menyusun Preview...'
              : 'Download Gambar Preview'}
          </button>
        </div>
      </div>
    </section>
  );
}
