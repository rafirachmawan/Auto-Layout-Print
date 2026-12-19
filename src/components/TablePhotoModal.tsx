'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  Crosshair,
  Printer,
  QrCode,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { DefectObstacle } from '@/types/gangsheet';
import { openPrintableQrMarkersSheet } from '@/lib/qrMarkers';
import {
  autoCropFabricArea,
  autoDetectHolesByContrast,
  detectHoleAtClick,
  detectTableQrCorners,
  type DetectedHoleCm,
  type Pt2D,
  warpTablePhoto,
} from '@/lib/tablePhotoDetector';

interface TablePhotoModalProps {
  rollWidthCm: number;
  existingCount: number;
  onClose: () => void;
  onConfirm: (obstacles: DefectObstacle[]) => void;
}

const CORNER_LABELS = [
  '1. Kiri-Atas',
  '2. Kanan-Atas',
  '3. Kanan-Bawah',
  '4. Kiri-Bawah',
];

export function TablePhotoModal({
  rollWidthCm,
  existingCount,
  onClose,
  onConfirm,
}: TablePhotoModalProps) {
  const [step, setStep] = useState<'corners' | 'detect'>('corners');
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const srcCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const warpedCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [tableWidthCm, setTableWidthCm] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const saved = parseFloat(window.localStorage.getItem('table_qr_width_cm') || '');
      if (Number.isFinite(saved) && saved >= 10) return saved;
    }
    return rollWidthCm || 180;
  });
  const [tableHeightCm, setTableHeightCm] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const saved = parseFloat(window.localStorage.getItem('table_qr_height_cm') || '');
      if (Number.isFinite(saved) && saved >= 10) return saved;
    }
    return 200;
  });
  const [paddingCm, setPaddingCm] = useState<number>(1);
  const [sensitivity, setSensitivity] = useState<number>(68);
  const [qrStatusMsg, setQrStatusMsg] = useState<string | null>(null);

  // Persist table QR dimensions so operator only sets them once
  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('table_qr_width_cm', String(tableWidthCm));
      window.localStorage.setItem('table_qr_height_cm', String(tableHeightCm));
    }
  }, [tableWidthCm, tableHeightCm]);

  // 4 corners in natural image pixel coordinates [TL, TR, BR, BL]
  const [corners, setCorners] = useState<Pt2D[]>([]);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);

  const [warpedData, setWarpedData] = useState<ImageData | null>(null);
  const [activeWidthCm, setActiveWidthCm] = useState<number>(tableWidthCm);
  const [activeHeightCm, setActiveHeightCm] = useState<number>(tableHeightCm);
  const [holes, setHoles] = useState<DetectedHoleCm[]>([]);

  // Cleanup object URL on unmount
  useEffect(() => {
    return () => {
      if (photoUrl) URL.revokeObjectURL(photoUrl);
    };
  }, [photoUrl]);

  const handleFileChange = (file: File) => {
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      imgRef.current = img;
      setPhotoUrl(url);
      setWarpedData(null);
      setHoles([]);

      // Stage 1 Auto-Detection: scan for the 4 printed corner QR markers (`MEJA_TL`, `MEJA_TR`, `MEJA_BR`, `MEJA_BL`)
      const qrScan = detectTableQrCorners(img);
      if (
        qrScan.complete &&
        qrScan.corners[0] &&
        qrScan.corners[1] &&
        qrScan.corners[2] &&
        qrScan.corners[3]
      ) {
        const quad: [Pt2D, Pt2D, Pt2D, Pt2D] = [
          qrScan.corners[0],
          qrScan.corners[1],
          qrScan.corners[2],
          qrScan.corners[3],
        ];
        setCorners(quad);
        setQrStatusMsg('4 QR Sudut terdeteksi otomatis! Perspektif diluruskan tanpa klik manual.');

        const wCm = Math.max(10, tableWidthCm);
        const hCm = Math.max(10, tableHeightCm);
        const maxDim = 720;
        const scale = maxDim / Math.max(wCm, hCm);
        const outW = Math.max(120, Math.round(wCm * scale));
        const outH = Math.max(120, Math.round(hCm * scale));
        const warped = warpTablePhoto(img, quad, outW, outH);
        if (warped) {
          // Automatically detect & crop to the actual fabric edges inside the 4-QR frame
          const cropped = autoCropFabricArea(warped, wCm, hCm);
          setWarpedData(cropped.croppedData);
          setActiveWidthCm(cropped.fabricWidthCm);
          setActiveHeightCm(cropped.fabricHeightCm);
          setHoles(
            autoDetectHolesByContrast(
              cropped.croppedData,
              cropped.fabricWidthCm,
              cropped.fabricHeightCm,
              sensitivity,
            ),
          );
          setQrStatusMsg(
            cropped.didAutoCrop
              ? `4 QR Sudut terdeteksi! Area kain otomatis di-crop (${cropped.fabricWidthCm} × ${cropped.fabricHeightCm} cm) — (0,0) pas di pojok kain.`
              : cropped.note
                ? `4 QR Sudut terdeteksi! ${cropped.note}`
                : '4 QR Sudut terdeteksi otomatis! Perspektif diluruskan tanpa klik manual.',
          );
          setStep('detect');
          return;
        }
      } else if (qrScan.foundCount > 0) {
        setQrStatusMsg(
          `Terdeteksi ${qrScan.foundCount}/4 QR sudut. Silakan klik 4 pojok kain secara manual (atau pastikan 4 stiker QR terlihat jelas di foto).`,
        );
      } else {
        setQrStatusMsg(null);
      }

      setCorners([]);
      setStep('corners');
    };
    img.src = url;
  };

  // Draw Step 1: Source photo + 4-corner quad overlay
  useEffect(() => {
    if (step !== 'corners' || !photoUrl || !imgRef.current || !srcCanvasRef.current) {
      return;
    }
    const img = imgRef.current;
    const canvas = srcCanvasRef.current;
    const maxW = 760;
    const maxH = 480;
    const scale = Math.min(1, maxW / img.naturalWidth, maxH / img.naturalHeight);
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    if (corners.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2;
      ctx.beginPath();
      corners.forEach((pt, idx) => {
        const cx = pt.x * scale;
        const cy = pt.y * scale;
        if (idx === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      if (corners.length === 4) {
        ctx.closePath();
        ctx.fillStyle = 'rgba(239, 68, 68, 0.12)';
        ctx.fill();
      }
      ctx.stroke();

      corners.forEach((pt, idx) => {
        const cx = pt.x * scale;
        const cy = pt.y * scale;
        ctx.fillStyle = '#dc2626';
        ctx.beginPath();
        ctx.arc(cx, cy, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 10px ui-sans-serif, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(idx + 1), cx, cy);
      });
      ctx.restore();
    }
  }, [step, photoUrl, corners]);

  // Draw Step 2: Rectified top-down fabric + detected red hole boxes
  useEffect(() => {
    if (step !== 'detect' || !warpedData || !warpedCanvasRef.current) return;
    const canvas = warpedCanvasRef.current;
    canvas.width = warpedData.width;
    canvas.height = warpedData.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.putImageData(warpedData, 0, 0);

    const pxPerCmX = warpedData.width / Math.max(1, activeWidthCm);
    const pxPerCmY = warpedData.height / Math.max(1, activeHeightCm);

    // Draw subtle 20cm grid lines for visual verification
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1;
    for (let x = 20; x < activeWidthCm; x += 20) {
      const gx = x * pxPerCmX;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, warpedData.height);
      ctx.stroke();
    }
    for (let y = 20; y < activeHeightCm; y += 20) {
      const gy = y * pxPerCmY;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(warpedData.width, gy);
      ctx.stroke();
    }

    // Draw detected holes
    holes.forEach((h, idx) => {
      const rx = h.xCm * pxPerCmX;
      const ry = h.yCm * pxPerCmY;
      const rw = h.wCm * pxPerCmX;
      const rh = h.hCm * pxPerCmY;

      ctx.fillStyle = 'rgba(239, 68, 68, 0.28)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2;
      ctx.strokeRect(rx, ry, rw, rh);

      const tag = `#${idx + 1} (${h.wCm}×${h.hCm} cm)`;
      ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
      const tw = ctx.measureText(tag).width;
      ctx.fillStyle = 'rgba(185, 28, 28, 0.92)';
      ctx.fillRect(rx, Math.max(0, ry - 18), tw + 10, 17);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, rx + 5, Math.max(9, ry - 9));
    });
    ctx.restore();
  }, [step, warpedData, holes, activeWidthCm, activeHeightCm]);

  const getNaturalCoords = (
    e: React.MouseEvent<HTMLCanvasElement>,
    canvas: HTMLCanvasElement,
    naturalW: number,
    naturalH: number,
  ): Pt2D => {
    const rect = canvas.getBoundingClientRect();
    const rx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
    return {
      x: Math.max(0, Math.min(naturalW, rx * naturalW)),
      y: Math.max(0, Math.min(naturalH, ry * naturalH)),
    };
  };

  const handleSrcPointerDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = srcCanvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img) return;
    const pt = getNaturalCoords(e, canvas, img.naturalWidth, img.naturalHeight);

    // Check if grabbing an existing corner handle
    const hitRadius = Math.max(img.naturalWidth, img.naturalHeight) * 0.03;
    const hitIdx = corners.findIndex(
      (c) => Math.hypot(c.x - pt.x, c.y - pt.y) <= hitRadius,
    );
    if (hitIdx !== -1) {
      setDraggingCorner(hitIdx);
      return;
    }

    if (corners.length < 4) {
      setCorners((prev) => [...prev, pt]);
    }
  };

  const handleSrcPointerMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (draggingCorner === null) return;
    const canvas = srcCanvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img) return;
    const pt = getNaturalCoords(e, canvas, img.naturalWidth, img.naturalHeight);
    setCorners((prev) =>
      prev.map((c, idx) => (idx === draggingCorner ? pt : c)),
    );
  };

  const handleWarpAndDetect = () => {
    const img = imgRef.current;
    if (!img || corners.length !== 4) return;
    const wCm = Math.max(10, tableWidthCm);
    const hCm = Math.max(10, tableHeightCm);
    const maxDim = 720;
    const scale = maxDim / Math.max(wCm, hCm);
    const outW = Math.max(120, Math.round(wCm * scale));
    const outH = Math.max(120, Math.round(hCm * scale));

    const warped = warpTablePhoto(
      img,
      [corners[0], corners[1], corners[2], corners[3]],
      outW,
      outH,
    );
    if (!warped) return;
    setWarpedData(warped);
    setActiveWidthCm(wCm);
    setActiveHeightCm(hCm);
    const detected = autoDetectHolesByContrast(warped, wCm, hCm, sensitivity);
    setHoles(detected);
    setStep('detect');
  };

  const handleRerunAutoDetect = (nextSens: number) => {
    setSensitivity(nextSens);
    if (!warpedData) return;
    const detected = autoDetectHolesByContrast(
      warpedData,
      activeWidthCm,
      activeHeightCm,
      nextSens,
    );
    setHoles(detected);
  };

  const handleWarpedClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = warpedCanvasRef.current;
    if (!canvas || !warpedData) return;
    const pt = getNaturalCoords(e, canvas, warpedData.width, warpedData.height);
    const found = detectHoleAtClick(
      warpedData,
      pt.x,
      pt.y,
      activeWidthCm,
      activeHeightCm,
    );
    if (found) {
      setHoles((prev) => [
        ...prev,
        {
          ...found,
          label: `Bolong Scan #${existingCount + prev.length + 1}`,
        },
      ]);
    }
  };

  const handleApply = () => {
    const pad = Math.max(0, paddingCm || 0);
    const out: DefectObstacle[] = holes.map((h, idx) => ({
      id: `photo_${Date.now()}_${idx + 1}`,
      label: `Bolong Foto #${existingCount + idx + 1}`,
      xCm: h.xCm,
      yCm: h.yCm,
      wCm: h.wCm,
      hCm: h.hCm,
      paddingCm: pad,
    }));
    onConfirm(out);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs">
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-red-100 text-red-600">
              <Camera className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Scan Foto Meja — Deteksi Kain Bolong Otomatis
              </h3>
              <p className="text-[11px] text-slate-500">
                {step === 'corners'
                  ? 'Langkah 1/2: Upload foto meja lalu klik 4 pojok bentangan kain (Kiri-Atas → Kanan-Atas → Kanan-Bawah → Kiri-Bawah).'
                  : 'Langkah 2/2: Foto sudah diluruskan 1:1. Cek kotak merah atau klik langsung area lubang pada foto.'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={openPrintableQrMarkersSheet}
              title="Cetak 4 stiker QR sudut meja (MEJA_TL, MEJA_TR, MEJA_BR, MEJA_BL) agar foto HP terdeteksi otomatis tanpa klik pojok"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 shadow-2xs transition hover:bg-slate-50"
            >
              <Printer className="h-3.5 w-3.5 text-red-600" />
              Cetak 4 QR Sudut
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {!photoUrl ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5 font-medium text-slate-700">
                    Lebar Area QR / Kain (cm):
                    <input
                      type="number"
                      min={10}
                      max={500}
                      value={tableWidthCm}
                      onChange={(e) =>
                        setTableWidthCm(Math.max(10, parseFloat(e.target.value) || 180))
                      }
                      className="h-7 w-20 rounded border border-slate-300 bg-white px-2 text-xs tabular-nums"
                    />
                  </label>
                  <label className="flex items-center gap-1.5 font-medium text-slate-700">
                    Panjang Area QR / Foto (cm):
                    <input
                      type="number"
                      min={10}
                      max={1000}
                      value={tableHeightCm}
                      onChange={(e) =>
                        setTableHeightCm(Math.max(10, parseFloat(e.target.value) || 200))
                      }
                      className="h-7 w-20 rounded border border-slate-300 bg-white px-2 text-xs tabular-nums"
                    />
                  </label>
                </div>
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                  <QrCode className="h-3.5 w-3.5" />
                  Auto-detect 4 QR Sudut aktif
                </span>
              </div>

              <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-slate-300 bg-slate-50 px-6 py-12 text-center transition hover:border-red-400 hover:bg-red-50/30">
                <Upload className="mb-2 h-8 w-8 text-red-500" />
                <span className="text-sm font-semibold text-slate-800">
                  Pilih Foto Meja dari HP / Komputer
                </span>
                <span className="mt-1 text-xs text-slate-500">
                  Jika 4 stiker QR sudut terpasang di meja, pelurusan &amp; deteksi lubang berjalan otomatis!
                </span>
                <input
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleFileChange(f);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
          ) : step === 'corners' ? (
            <div className="space-y-3">
              {qrStatusMsg && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  {qrStatusMsg}
                </div>
              )}
              {/* Dimension controls */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5 font-medium text-slate-700">
                    Lebar Kain (cm):
                    <input
                      type="number"
                      min={10}
                      max={500}
                      value={tableWidthCm}
                      onChange={(e) =>
                        setTableWidthCm(Math.max(10, parseFloat(e.target.value) || 180))
                      }
                      className="h-7 w-20 rounded border border-slate-300 bg-white px-2 text-xs tabular-nums"
                    />
                  </label>
                  <label className="flex items-center gap-1.5 font-medium text-slate-700">
                    Panjang Area Foto (cm):
                    <input
                      type="number"
                      min={10}
                      max={1000}
                      value={tableHeightCm}
                      onChange={(e) =>
                        setTableHeightCm(Math.max(10, parseFloat(e.target.value) || 200))
                      }
                      className="h-7 w-20 rounded border border-slate-300 bg-white px-2 text-xs tabular-nums"
                    />
                  </label>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCorners([])}
                    className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Ulangi Titik
                  </button>
                  <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100">
                    <Upload className="h-3 w-3" />
                    Ganti Foto
                    <input
                      type="file"
                      accept="image/*"
                      className="sr-only"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleFileChange(f);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>
              </div>

              {/* Next corner prompt */}
              <div className="flex items-center gap-2 text-xs">
                <Crosshair className="h-4 w-4 text-red-600" />
                {corners.length < 4 ? (
                  <span className="font-semibold text-red-700">
                    Klik pojok: {CORNER_LABELS[corners.length]}
                  </span>
                ) : (
                  <span className="font-semibold text-emerald-700">
                    4 pojok lengkap! Kamu bisa geser titik merah untuk presisi, lalu klik &quot;Luruskan &amp; Deteksi Lubang&quot;.
                  </span>
                )}
              </div>

              <div className="flex justify-center rounded-lg border border-slate-200 bg-slate-900/95 p-2">
                <canvas
                  ref={srcCanvasRef}
                  onMouseDown={handleSrcPointerDown}
                  onMouseMove={handleSrcPointerMove}
                  onMouseUp={() => setDraggingCorner(null)}
                  onMouseLeave={() => setDraggingCorner(null)}
                  className="max-h-[480px] max-w-full cursor-crosshair rounded"
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_260px]">
              <div className="space-y-2">
                {qrStatusMsg && (
                  <div className="flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-800">
                    <QrCode className="h-3.5 w-3.5 shrink-0" />
                    {qrStatusMsg}
                  </div>
                )}
                <div className="flex items-center justify-between text-xs text-slate-600">
                  <span>
                    Hasil pelurusan 1:1 ({activeWidthCm} × {activeHeightCm} cm) — klik langsung di lubang jika ada yang belum tertangkap
                  </span>
                </div>
                <div className="flex justify-center rounded-lg border border-slate-200 bg-slate-900/95 p-2">
                  <canvas
                    ref={warpedCanvasRef}
                    onClick={handleWarpedClick}
                    className="max-h-[460px] max-w-full cursor-crosshair rounded"
                  />
                </div>
              </div>

              <div className="space-y-3">
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2.5">
                  <div>
                    <div className="flex items-center justify-between text-[11px] font-semibold text-slate-700">
                      <span>Sensitivitas Kontras</span>
                      <span className="tabular-nums text-slate-500">{sensitivity}</span>
                    </div>
                    <input
                      type="range"
                      min={25}
                      max={140}
                      step={2}
                      value={sensitivity}
                      onChange={(e) => handleRerunAutoDetect(Number(e.target.value))}
                      className="mt-1 w-full accent-red-600"
                    />
                    <p className="text-[10px] text-slate-500">
                      Geser kiri = lebih sensitif, geser kanan = hanya kontras tajam.
                    </p>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700">
                      Safety Padding (cm)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={10}
                      step={0.5}
                      value={paddingCm}
                      onChange={(e) =>
                        setPaddingCm(Math.max(0, parseFloat(e.target.value) || 0))
                      }
                      className="mt-1 h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs tabular-nums"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-800">
                      Lubang Terdeteksi ({holes.length})
                    </span>
                    {holes.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setHoles([])}
                        className="text-[11px] text-red-600 hover:underline"
                      >
                        Hapus semua
                      </button>
                    )}
                  </div>
                  {holes.length === 0 ? (
                    <p className="rounded border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-800">
                      Belum ada lubang terdeteksi. Coba geser slider sensitivitas ke kiri atau klik langsung di area lubang pada foto.
                    </p>
                  ) : (
                    <div className="max-h-56 space-y-1.5 overflow-y-auto">
                      {holes.map((h, idx) => (
                        <div
                          key={h.id}
                          className="flex items-center justify-between rounded border border-red-200 bg-red-50/40 px-2.5 py-1.5 text-[11px]"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-red-800">
                              Lubang #{idx + 1}
                            </div>
                            <div className="tabular-nums text-slate-600">
                              X:{h.xCm} Y:{h.yCm} • {h.wCm}×{h.hCm} cm
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setHoles((prev) => prev.filter((item) => item.id !== h.id))
                            }
                            className="rounded p-1 text-slate-400 hover:bg-red-100 hover:text-red-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-4 py-3">
          <div>
            {step === 'detect' && (
              <button
                type="button"
                onClick={() => setStep('corners')}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                ← Atur Ulang 4 Pojok
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              Batal
            </button>
            {step === 'corners' ? (
              <button
                type="button"
                disabled={corners.length !== 4}
                onClick={handleWarpAndDetect}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-red-700 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Luruskan &amp; Deteksi Lubang
              </button>
            ) : (
              <button
                type="button"
                disabled={holes.length === 0}
                onClick={handleApply}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                <Check className="h-3.5 w-3.5" />
                Masukkan {holes.length} Area Cacat ke Kanvas
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
