param(
    [Parameter(Mandatory = $true)]
    [string]$ManifestPath,
    [Parameter(Mandatory = $true)]
    [string]$OutputPath
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $ManifestPath)) {
    @{ ok = $false; error = "Manifest export CDR tidak ditemukan." } | ConvertTo-Json -Compress
    exit 1
}

$manifest = Get-Content -Raw -Path $ManifestPath | ConvertFrom-Json

# Discover installed CorelDRAW 64-bit ProgID + VGCore Interop DLL
$candidates = @()
$progIdsToProbe = @()
for ($v = 30; $v -ge 14; $v--) {
    $progIdsToProbe += "CorelDRAW.Application.$v"
}
$progIdsToProbe += "CorelDRAW.Application"

foreach ($progId in $progIdsToProbe) {
    try {
        $clsidKey = "Registry::HKEY_CLASSES_ROOT\$progId\CLSID"
        if (-not (Test-Path $clsidKey)) { continue }
        $clsid = (Get-ItemProperty $clsidKey -ErrorAction SilentlyContinue).'(default)'
        if (-not $clsid) { continue }

        $ls64 = (Get-ItemProperty "Registry::HKEY_CLASSES_ROOT\CLSID\$clsid\LocalServer32" -ErrorAction SilentlyContinue).'(default)'
        $ls32 = (Get-ItemProperty "Registry::HKEY_CLASSES_ROOT\WOW6432Node\CLSID\$clsid\LocalServer32" -ErrorAction SilentlyContinue).'(default)'
        $serverCmd = if ($ls64) { $ls64 } else { $ls32 }
        if (-not $serverCmd) { continue }

        $exePath = $null
        if ($serverCmd -match '^"([^"]+)"') {
            $exePath = $Matches[1]
        } elseif ($serverCmd -match '^(\S+)') {
            $exePath = $Matches[1]
        }
        if (-not $exePath -or -not (Test-Path $exePath)) { continue }

        $exeDir = Split-Path -Parent $exePath
        $vgDll = Join-Path $exeDir "Assemblies\Corel.Interop.VGCore.dll"
        $cdDll = Join-Path $exeDir "Assemblies\Corel.Interop.CorelDRAW.dll"
        if (-not (Test-Path $vgDll)) { continue }

        $verNum = 0
        if ($progId -match '\.(\d+)$') { $verNum = [int]$Matches[1] }
        $candidates += [PSCustomObject]@{
            ProgId = $progId
            Ver    = $verNum
            Is64   = [bool]$ls64
            VgDll  = $vgDll
            CdDll  = if (Test-Path $cdDll) { $cdDll } else { $null }
        }
    } catch { }
}

$candidates = @($candidates |
    Sort-Object @{ Expression = { $_.Is64 }; Descending = $true }, @{ Expression = { $_.Ver }; Descending = $true })

if ($candidates.Count -eq 0) {
    @{ ok = $false; error = "CorelDRAW tidak ditemukan di PC ini. Export CDR CMYK native memerlukan CorelDRAW terinstall di Windows." } | ConvertTo-Json -Compress
    exit 1
}

$selected = $candidates | Select-Object -First 1
$wasRunning = @(Get-Process -Name "CorelDRW" -ErrorAction SilentlyContinue).Count -gt 0

$refs = @($selected.VgDll)
if ($selected.CdDll) { $refs += $selected.CdDll }

$csCode = @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using Corel.Interop.VGCore;

public class CdrPlacementItem {
    public double XCm;
    public double YCm;
    public double WCm;
    public double HCm;
    public double RotationDeg;
    public double OrigWCm;
    public double OrigHCm;
    public bool HasCenterOffset;
    public double CenterOffsetXCm;
    public double CenterOffsetYCm;
    public double TrimOffsetXNorm;
    public double TrimOffsetYNorm;
    public bool AllowResize;
    public string CdrPath;
    public int PageIndex;
    public int ShapeStaticId;
    public int RemoveSubStaticId;
    public string ClipHalf;
    public bool ResetMasterRotation;
    public string FallbackPngPath;
}

public static class CorelNativeCdrExporter {
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    private static void HideAppWindow(IVGApplication app) {
        try { app.Visible = false; } catch { }
        try {
            IntPtr hwnd = new IntPtr(app.AppWindow.Handle);
            if (hwnd != IntPtr.Zero) {
                ShowWindow(hwnd, 0); // SW_HIDE
            }
        } catch { }
    }

    private static Shape FindShapeByStaticId(Page page, int staticId) {
        if (staticId <= 0) return null;
        int count = page.Shapes.Count;
        for (int i = 1; i <= count; i++) {
            Shape sh = page.Shapes[i];
            if (sh.StaticID == staticId) return sh;
        }
        // Fallback: cari di dalam grup container (format pola AJT baru)
        for (int i = 1; i <= count; i++) {
            Shape found = FindSubShapeByStaticId(page.Shapes[i], staticId, 0);
            if (found != null) return found;
        }
        return null;
    }

    private static bool ContainsNeededChild(Shape parent, HashSet<int> neededIds, int depth) {
        if (parent == null || depth > 8) return false;
        try {
            if (parent.Type == cdrShapeType.cdrGroupShape && parent.Shapes != null) {
                int c = parent.Shapes.Count;
                for (int i = 1; i <= c; i++) {
                    Shape sub = parent.Shapes[i];
                    if (neededIds.Contains(sub.StaticID)) return true;
                    if (ContainsNeededChild(sub, neededIds, depth + 1)) return true;
                }
            }
        } catch { }
        return false;
    }

    // Lepas grup container terluar bila bagian yang dibutuhkan berada di dalamnya (jangan ungroup bagian itu sendiri!)
    private static void ExposeNeededShapesOnPage(Page pg, HashSet<int> neededIds) {
        if (neededIds == null || neededIds.Count == 0) return;
        for (int pass = 0; pass < 10; pass++) {
            List<Shape> toUngroup = new List<Shape>();
            int cnt = pg.Shapes.Count;
            for (int i = 1; i <= cnt; i++) {
                Shape sh = pg.Shapes[i];
                if (neededIds.Contains(sh.StaticID)) continue;
                if (sh.Type == cdrShapeType.cdrGroupShape && ContainsNeededChild(sh, neededIds, 0)) {
                    toUngroup.Add(sh);
                }
            }
            if (toUngroup.Count == 0) break;
            foreach (Shape grp in toUngroup) {
                try { grp.Ungroup(); } catch { }
            }
        }
    }

    private static Shape FindSubShapeByStaticId(Shape parent, int staticId, int depth) {
        if (parent == null || staticId <= 0 || depth > 8) return null;
        if (parent.StaticID == staticId) return parent;
        try {
            if (parent.Type == cdrShapeType.cdrGroupShape && parent.Shapes != null) {
                int c = parent.Shapes.Count;
                for (int i = 1; i <= c; i++) {
                    Shape sub = parent.Shapes[i];
                    if (sub.StaticID == staticId) return sub;
                    Shape found = FindSubShapeByStaticId(sub, staticId, depth + 1);
                    if (found != null) return found;
                }
            }
        } catch { }
        return null;
    }

    public static int Export(
        string progId,
        double rollWidthCm,
        double totalLengthCm,
        bool showCutMarks,
        bool mirrorExport,
        bool drawPageBorder,
        CdrPlacementItem[] placements,
        string outputPath,
        bool wasRunning
    ) {
        IVGApplication app = null;
        IVGDocument outDoc = null;
        Dictionary<string, IVGDocument> srcDocs = new Dictionary<string, IVGDocument>(StringComparer.OrdinalIgnoreCase);
        int placedCount = 0;

        try {
            if (wasRunning) {
                try {
                    app = (IVGApplication)Marshal.GetActiveObject(progId);
                } catch {
                    Type t = Type.GetTypeFromProgID(progId);
                    app = (IVGApplication)Activator.CreateInstance(t);
                }
            } else {
                Type t = Type.GetTypeFromProgID(progId);
                app = (IVGApplication)Activator.CreateInstance(t);
                HideAppWindow(app);
            }

            if (app == null) {
                throw new Exception("Gagal menginisialisasi CorelDRAW.");
            }

            try { app.Optimization = true; } catch { }
            try { app.EventsEnabled = false; } catch { }

            // Find the first source .cdr to clone as our output base document.
            // Opening a copy of the master .cdr preserves its EXACT CMYK ICC color profile,
            // rendering intent, and color settings (so C:16 M:100 Y:100 K:0 NEVER shifts to C:26!).
            string firstCdrPath = null;
            foreach (CdrPlacementItem p in placements) {
                if (!string.IsNullOrEmpty(p.CdrPath) && File.Exists(p.CdrPath)) {
                    firstCdrPath = p.CdrPath;
                    break;
                }
            }

            // Cache each unique master shape inside outDoc so duplicates use fast Duplicate()
            Dictionary<string, Shape> masterShapes = new Dictionary<string, Shape>();

            if (firstCdrPath != null) {
                File.Copy(firstCdrPath, outputPath, true);
                outDoc = app.OpenDocument(outputPath, 0);
                if (!wasRunning) {
                    HideAppWindow(app);
                }
                outDoc.Unit = cdrUnit.cdrCentimeter;
                outDoc.ReferencePoint = cdrReferencePoint.cdrTopLeft;

                // Move needed master shapes from firstCdrPath directly inside outDoc (ZERO clipboard color conversion!)
                HashSet<int> neededStaticIdsOnFirst = new HashSet<int>();
                Dictionary<int, int> removeSubByStaticId = new Dictionary<int, int>();
                bool needWholePageOnFirst = false;
                foreach (CdrPlacementItem p in placements) {
                    if (string.Equals(p.CdrPath, firstCdrPath, StringComparison.OrdinalIgnoreCase)) {
                        if (p.ShapeStaticId > 0) {
                            neededStaticIdsOnFirst.Add(p.ShapeStaticId);
                            if (p.RemoveSubStaticId > 0) {
                                removeSubByStaticId[p.ShapeStaticId] = p.RemoveSubStaticId;
                            }
                        } else {
                            needWholePageOnFirst = true;
                        }
                    }
                }

                // Collect masters from firstCdrPath pages and move them off-page temporarily
                for (int pIdx = 1; pIdx <= outDoc.Pages.Count; pIdx++) {
                    Page pg = outDoc.Pages[pIdx];
                    pg.Activate();

                    if (needWholePageOnFirst && pg.Shapes.Count > 0) {
                        Shape wholeGrp = (pg.Shapes.Count > 1) ? pg.Shapes.All().Group() : pg.Shapes[1];
                        if (pIdx > 1) {
                            wholeGrp.MoveToLayer(outDoc.Pages[1].ActiveLayer);
                        }
                        try {
                            double origA = wholeGrp.RotationAngle;
                            if (Math.Abs(origA) > 0.05 && Math.Abs(origA - 360.0) > 0.05) {
                                wholeGrp.RotationAngle = 0;
                            }
                        } catch { }
                        string mKey = firstCdrPath + "|" + pIdx + "|0";
                        masterShapes[mKey] = wholeGrp;
                        continue;
                    }

                    if (!needWholePageOnFirst && neededStaticIdsOnFirst.Count > 0) {
                        ExposeNeededShapesOnPage(pg, neededStaticIdsOnFirst);
                    }

                    List<Shape> toDelete = new List<Shape>();
                    for (int sIdx = 1; sIdx <= pg.Shapes.Count; sIdx++) {
                        Shape sh = pg.Shapes[sIdx];
                        if (neededStaticIdsOnFirst.Contains(sh.StaticID)) {
                            if (pIdx > 1) {
                                sh.MoveToLayer(outDoc.Pages[1].ActiveLayer);
                            }
                            int remSubId;
                            if (removeSubByStaticId.TryGetValue(sh.StaticID, out remSubId) && remSubId > 0 && remSubId != sh.StaticID) {
                                Shape qrSub = FindSubShapeByStaticId(sh, remSubId, 0);
                                if (qrSub != null) {
                                    try { qrSub.Delete(); } catch { }
                                }
                            }
                            string mKey = firstCdrPath + "|" + pIdx + "|" + sh.StaticID;
                            masterShapes[mKey] = sh;
                        } else {
                            toDelete.Add(sh);
                        }
                    }
                    foreach (Shape delSh in toDelete) {
                        try { delSh.Delete(); } catch { }
                    }
                }

                // Remove extra pages so output is a single clean 1:1 roll page
                while (outDoc.Pages.Count > 1) {
                    try { outDoc.Pages[outDoc.Pages.Count].Delete(); } catch { break; }
                }
                outDoc.Pages[1].Activate();
            } else {
                // Fallback when no .cdr source (PNG-only sheet)
                outDoc = app.CreateDocument();
                if (!wasRunning) {
                    HideAppWindow(app);
                }
                outDoc.Unit = cdrUnit.cdrCentimeter;
                outDoc.ReferencePoint = cdrReferencePoint.cdrTopLeft;
            }

            outDoc.ActivePage.SetSize(rollWidthCm, totalLengthCm);
            double pageLeft = outDoc.ActivePage.LeftX;
            double pageTop = outDoc.ActivePage.TopY;

            // Park master shapes off-page temporarily so they don't overlap the roll area
            foreach (KeyValuePair<string, Shape> kv in masterShapes) {
                try { kv.Value.SetPosition(pageLeft - rollWidthCm - 100, pageTop + 100); } catch { }
            }

            // Pre-import all needed masters from any OTHER source .cdr files in a single pass,
            // then close each source .cdr immediately so placement runs with ZERO document switching!
            HashSet<string> preloadedKeys = new HashSet<string>(masterShapes.Keys);
            Dictionary<string, List<CdrPlacementItem>> neededByOtherCdr = new Dictionary<string, List<CdrPlacementItem>>(StringComparer.OrdinalIgnoreCase);
            foreach (CdrPlacementItem item in placements) {
                if (!string.IsNullOrEmpty(item.CdrPath) && File.Exists(item.CdrPath)) {
                    string mKey = item.CdrPath + "|" + item.PageIndex + "|" + item.ShapeStaticId;
                    if (!preloadedKeys.Contains(mKey)) {
                        preloadedKeys.Add(mKey);
                        List<CdrPlacementItem> list;
                        if (!neededByOtherCdr.TryGetValue(item.CdrPath, out list)) {
                            list = new List<CdrPlacementItem>();
                            neededByOtherCdr[item.CdrPath] = list;
                        }
                        list.Add(item);
                    }
                }
            }

            foreach (KeyValuePair<string, List<CdrPlacementItem>> kv in neededByOtherCdr) {
                IVGDocument srcDoc = null;
                try {
                    srcDoc = app.OpenDocument(kv.Key, 0);
                    if (!wasRunning) {
                        HideAppWindow(app);
                    }
                    srcDoc.Unit = cdrUnit.cdrCentimeter;

                    foreach (CdrPlacementItem req in kv.Value) {
                        srcDoc.Activate();
                        int pIdx = Math.Max(1, Math.Min(srcDoc.Pages.Count, req.PageIndex));
                        Page srcPage = srcDoc.Pages[pIdx];
                        srcPage.Activate();

                        bool copied = false;
                        if (req.ShapeStaticId > 0) {
                            Shape target = FindShapeByStaticId(srcPage, req.ShapeStaticId);
                            if (target != null) {
                                if (req.RemoveSubStaticId > 0 && req.RemoveSubStaticId != req.ShapeStaticId) {
                                    Shape qrSub = FindSubShapeByStaticId(target, req.RemoveSubStaticId, 0);
                                    if (qrSub != null) {
                                        try { qrSub.Delete(); } catch { }
                                    }
                                }
                                target.Copy();
                                copied = true;
                            }
                        } else if (srcPage.Shapes.Count > 0) {
                            srcPage.Shapes.All().Copy();
                            copied = true;
                        }

                        if (copied) {
                            outDoc.Activate();
                            outDoc.ActiveLayer.Paste();
                            ShapeRange sr = outDoc.SelectionRange;
                            if (sr != null && sr.Count > 0) {
                                Shape mShape = (sr.Count > 1) ? sr.Group() : sr[1];
                                string mKey = req.CdrPath + "|" + req.PageIndex + "|" + req.ShapeStaticId;
                                masterShapes[mKey] = mShape;
                                mShape.SetPosition(pageLeft - rollWidthCm - 100, pageTop + 100);
                            }
                        }
                    }
                } finally {
                    if (srcDoc != null) {
                        try { srcDoc.Dirty = false; } catch { }
                        try { srcDoc.Close(); } catch { }
                        try { Marshal.ReleaseComObject(srcDoc); } catch { }
                    }
                }
            }

            // Activate outDoc & set ReferencePoint ONCE before placement, and batch all operations
            // inside a single CommandGroup so CorelDRAW skips per-item Undo snapshots (2-4x faster!).
            outDoc.Activate();
            outDoc.ReferencePoint = cdrReferencePoint.cdrTopLeft;
            Dictionary<string, int> rotKeyCounts = new Dictionary<string, int>();
            foreach (CdrPlacementItem it in placements) {
                if (!it.AllowResize && !string.IsNullOrEmpty(it.CdrPath)) {
                    string cTag = string.IsNullOrEmpty(it.ClipHalf) ? "" : ("|" + it.ClipHalf);
                    string rTag = it.ResetMasterRotation ? "|R" : "";
                    string rk = it.CdrPath + "|" + it.PageIndex + "|" + it.ShapeStaticId + cTag + rTag + "|" + Math.Round(it.RotationDeg, 2).ToString(System.Globalization.CultureInfo.InvariantCulture) + "|" + (mirrorExport ? "M" : "N");
                    int c;
                    rotKeyCounts.TryGetValue(rk, out c);
                    rotKeyCounts[rk] = c + 1;
                }
            }
            Dictionary<string, Shape> rotatedMasters = new Dictionary<string, Shape>();
            Dictionary<string, double[]> rotatedPivotOffsets = new Dictionary<string, double[]>();
            bool cmdGroupStarted = false;
            try {
                outDoc.BeginCommandGroup("AutoLayoutExport");
                cmdGroupStarted = true;
            } catch { }

            try {
                foreach (CdrPlacementItem item in placements) {
                    Shape placedShape = null;
                    bool hasCdr = !string.IsNullOrEmpty(item.CdrPath) && File.Exists(item.CdrPath);
                    bool alreadyTransformed = false;
                    double unrotShapeW = 0.0;
                    double unrotShapeH = 0.0;
                    bool hasPivotOffset = false;
                    double pivotToLeft = 0.0;
                    double pivotToTop = 0.0;

                    if (hasCdr) {
                        string masterKey = item.CdrPath + "|" + item.PageIndex + "|" + item.ShapeStaticId;
                        if (masterShapes.ContainsKey(masterKey)) {
                            unrotShapeW = masterShapes[masterKey].SizeWidth;
                            unrotShapeH = masterShapes[masterKey].SizeHeight;
                            // Cache pre-rotated/pre-flipped master per (shape, angle) ONLY when used > 1 time!
                            string clipTag = string.IsNullOrEmpty(item.ClipHalf) ? "" : ("|" + item.ClipHalf);
                            string resetTag = item.ResetMasterRotation ? "|R" : "";
                            string rotKey = masterKey + clipTag + resetTag + "|" + Math.Round(item.RotationDeg, 2).ToString(System.Globalization.CultureInfo.InvariantCulture) + "|" + (mirrorExport ? "M" : "N");
                            if (!item.AllowResize && rotatedMasters.ContainsKey(rotKey)) {
                                placedShape = rotatedMasters[rotKey].Duplicate(0, 0);
                                double[] cachedOff;
                                if (rotatedPivotOffsets.TryGetValue(rotKey, out cachedOff)) {
                                    pivotToLeft = cachedOff[0];
                                    pivotToTop = cachedOff[1];
                                    hasPivotOffset = true;
                                }
                                alreadyTransformed = true;
                            } else {
                                placedShape = masterShapes[masterKey].Duplicate(0, 0);
                                if (item.ResetMasterRotation) {
                                    try {
                                        double origAngle = placedShape.RotationAngle;
                                        if (Math.Abs(origAngle) > 0.05 && Math.Abs(origAngle - 360.0) > 0.05) {
                                            placedShape.RotationAngle = 0;
                                            unrotShapeW = placedShape.SizeWidth;
                                            unrotShapeH = placedShape.SizeHeight;
                                        }
                                    } catch { }
                                }
                                bool isClipLeft = string.Equals(item.ClipHalf, "left", StringComparison.OrdinalIgnoreCase);
                                bool isClipRight = string.Equals(item.ClipHalf, "right", StringComparison.OrdinalIgnoreCase);
                                bool hasClip = isClipLeft || isClipRight;

                                // Scale uniformly BEFORE rotating so 90°/270° and diagonal bounding boxes don't distort target size
                                if (item.AllowResize && item.WCm > 0.01 && item.HCm > 0.01) {
                                    double normRot = ((item.RotationDeg % 360.0) + 360.0) % 360.0;
                                    bool isRightAngleSwap = Math.Abs(normRot - 90.0) < 0.1 || Math.Abs(normRot - 270.0) < 0.1;
                                    double targetUnrotW = hasClip
                                        ? (item.WCm * 2.0)
                                        : (item.OrigWCm > 0.01
                                            ? item.OrigWCm
                                            : (isRightAngleSwap ? item.HCm : item.WCm));
                                    double curW = placedShape.SizeWidth;
                                    double curH = placedShape.SizeHeight;
                                    if (curW > 0.01 && curH > 0.01 && Math.Abs(curW - targetUnrotW) > 0.15) {
                                        double scale = targetUnrotW / curW;
                                        placedShape.SetSize(curW * scale, curH * scale);
                                        unrotShapeW = curW * scale;
                                        unrotShapeH = curH * scale;
                                    }
                                }
                                double preRotCX = placedShape.CenterX;
                                double preRotCY = placedShape.CenterY;
                                if (Math.Abs(item.RotationDeg) > 0.01) {
                                    try {
                                        placedShape.RotationCenterX = preRotCX;
                                        placedShape.RotationCenterY = preRotCY;
                                    } catch { }
                                    placedShape.Rotate(-item.RotationDeg);
                                }
                                double pivotX = preRotCX;
                                double pivotY = preRotCY;
                                if (mirrorExport) {
                                    double curCX = placedShape.CenterX;
                                    placedShape.Flip(cdrFlipAxes.cdrFlipHorizontal);
                                    pivotX = 2.0 * curCX - preRotCX;
                                }

                                // Belah 2 vertikal (kiri / kanan) SETELAH rotasi & mirror agar 100% akurat
                                // tanpa bergantung pada setting "Lock Contents to PowerClip" di CorelDRAW!
                                if (hasClip) {
                                    try {
                                        double sx = placedShape.LeftX;
                                        double sy = placedShape.TopY;
                                        double sw = placedShape.SizeWidth;
                                        double sh = placedShape.SizeHeight;
                                        if (sw > 0.2 && sh > 0.2) {
                                            double halfW = sw * 0.5;
                                            bool rotIs180 = Math.Abs((((item.RotationDeg % 360.0) + 360.0) % 360.0) - 180.0) < 1.0;
                                            bool keepLeft = isClipLeft;
                                            if (rotIs180) keepLeft = !keepLeft;
                                            if (mirrorExport) keepLeft = !keepLeft;
                                            double rx = keepLeft ? sx : (sx + halfW);
                                            Shape clipRect = outDoc.ActiveLayer.CreateRectangle(rx, sy, rx + halfW, sy - sh);
                                            clipRect.Fill.ApplyNoFill();
                                            clipRect.Outline.SetNoOutline();
                                            placedShape.AddToPowerClip(clipRect, cdrTriState.cdrFalse);
                                            placedShape = clipRect;
                                            unrotShapeW = halfW;
                                            unrotShapeH = sh;
                                            pivotX = placedShape.CenterX;
                                            pivotY = placedShape.CenterY;
                                        }
                                    } catch { }
                                }

                                pivotToLeft = placedShape.LeftX - pivotX;
                                pivotToTop = placedShape.TopY - pivotY;
                                hasPivotOffset = true;
                                alreadyTransformed = true;
                                int useCount;
                                if (!item.AllowResize && rotKeyCounts.TryGetValue(rotKey, out useCount) && useCount > 1) {
                                    Shape rotCache = placedShape.Duplicate(0, 0);
                                    rotCache.SetPosition(pageLeft - rollWidthCm - 100, pageTop + 100);
                                    rotatedMasters[rotKey] = rotCache;
                                    rotatedPivotOffsets[rotKey] = new double[] { pivotToLeft, pivotToTop };
                                }
                            }
                        }
                    }

                    // Fallback to PNG import for non-CDR items (e.g. PNG/SVG mixed on same sheet)
                    if (placedShape == null && !string.IsNullOrEmpty(item.FallbackPngPath) && File.Exists(item.FallbackPngPath)) {
                        outDoc.ActiveLayer.Import(item.FallbackPngPath, cdrFilter.cdrPNG, null);
                        ShapeRange sr = outDoc.SelectionRange;
                        if (sr != null && sr.Count > 0) {
                            placedShape = (sr.Count > 1) ? sr.Group() : sr[1];
                        }
                    }

                    if (placedShape == null) continue;

                    if (!alreadyTransformed) {
                        // Resize fallback PNG items BEFORE rotating so 90°/270° and diagonal angles keep exact aspect ratio!
                        if (!hasCdr && item.WCm > 0.01 && item.HCm > 0.01) {
                            double normRot = ((item.RotationDeg % 360.0) + 360.0) % 360.0;
                            bool isRightAngleSwap = Math.Abs(normRot - 90.0) < 0.1 || Math.Abs(normRot - 270.0) < 0.1;
                            if (item.OrigWCm > 0.01 && item.OrigHCm > 0.01) {
                                placedShape.SetSize(item.OrigWCm, item.OrigHCm);
                            } else if (isRightAngleSwap) {
                                placedShape.SetSize(item.HCm, item.WCm);
                            } else {
                                placedShape.SetSize(item.WCm, item.HCm);
                            }
                        }
                        // Apply clockwise rotation (CorelDRAW Rotate() is counter-clockwise, so negate)
                        if (Math.Abs(item.RotationDeg) > 0.01) {
                            placedShape.Rotate(-item.RotationDeg);
                        }
                    }

                    double boxLeftCm = pageLeft + (mirrorExport ? (rollWidthCm - (item.XCm + item.WCm)) : item.XCm);
                    double boxTopCm = pageTop - item.YCm;
                    double leftCm = boxLeftCm;
                    double topCm = boxTopCm;

                    if (!alreadyTransformed && mirrorExport) {
                        placedShape.Flip(cdrFlipAxes.cdrFlipHorizontal);
                    }

                    // Align native CDR shapes by exact visible artwork center for ALL rotations (0°, 90°, 180°, 270°, diagonal),
                    // compensating for any asymmetric transparent margin trimmed off during PNG auto-trim!
                    double normMod90 = Math.Abs(item.RotationDeg % 90.0);
                    bool isDiagonal = normMod90 > 0.1 && normMod90 < 89.9;
                    bool hasTrimOffset = Math.Abs(item.TrimOffsetXNorm) > 0.001 || Math.Abs(item.TrimOffsetYNorm) > 0.001;
                    if (hasCdr && item.WCm > 0.01 && item.HCm > 0.01 && (item.HasCenterOffset || hasTrimOffset || isDiagonal)) {
                        double actualW = placedShape.SizeWidth;
                        double actualH = placedShape.SizeHeight;
                        if (item.HasCenterOffset || hasTrimOffset) {
                            double visOffX = item.HasCenterOffset ? item.CenterOffsetXCm : item.WCm * 0.5;
                            double visOffY = item.HasCenterOffset ? item.CenterOffsetYCm : item.HCm * 0.5;
                            double visCenterX = pageLeft + (mirrorExport ? (rollWidthCm - (item.XCm + visOffX)) : (item.XCm + visOffX));
                            double visCenterY = pageTop - (item.YCm + visOffY);

                            double dx0 = item.TrimOffsetXNorm * unrotShapeW;
                            double dy0 = item.TrimOffsetYNorm * unrotShapeH;
                            double rad = item.RotationDeg * Math.PI / 180.0;
                            double cosR = Math.Cos(rad);
                            double sinR = Math.Sin(rad);
                            double dxRot = dx0 * cosR - dy0 * sinR;
                            double dyRot = dx0 * sinR + dy0 * cosR;
                            if (mirrorExport) {
                                dxRot = -dxRot;
                            }

                            double shapeCenterX = visCenterX - dxRot;
                            double shapeCenterY = visCenterY + dyRot;
                            if (hasPivotOffset) {
                                leftCm = shapeCenterX + pivotToLeft;
                                topCm = shapeCenterY + pivotToTop;
                            } else {
                                leftCm = shapeCenterX - actualW * 0.5;
                                topCm = shapeCenterY + actualH * 0.5;
                            }
                        } else {
                            if (actualW > item.WCm + 0.2) {
                                leftCm -= (actualW - item.WCm) * 0.5;
                            }
                            if (actualH > item.HCm + 0.2) {
                                topCm += (actualH - item.HCm) * 0.5;
                            }
                        }
                    }

                    double placedW = placedShape.SizeWidth;
                    if (placedW <= rollWidthCm + 0.001) {
                        if (leftCm < pageLeft) leftCm = pageLeft;
                        if (leftCm + placedW > pageLeft + rollWidthCm) {
                            leftCm = pageLeft + rollWidthCm - placedW;
                        }
                    }

                    placedShape.SetPosition(leftCm, topCm);
                    placedCount++;

                    if (showCutMarks) {
                        Shape rect = outDoc.ActiveLayer.CreateRectangle(boxLeftCm, boxTopCm, boxLeftCm + item.WCm, boxTopCm - item.HCm);
                        rect.Fill.ApplyNoFill();
                        rect.Outline.SetProperties(0.02, null, null, null, null, cdrTriState.cdrFalse, cdrTriState.cdrFalse, cdrOutlineLineCaps.cdrOutlineButtLineCaps, cdrOutlineLineJoin.cdrOutlineMiterLineJoin, 0, 0, 0, 0, 0);
                    }
                }

                if (drawPageBorder && rollWidthCm > 0.1 && totalLengthCm > 0.1) {
                    try {
                        double borderCm = 0.035;
                        Shape borderRect = outDoc.ActiveLayer.CreateRectangle(
                            pageLeft,
                            pageTop,
                            pageLeft + rollWidthCm,
                            pageTop - totalLengthCm
                        );
                        borderRect.Fill.ApplyNoFill();
                        Color blackColor = app.CreateCMYKColor(0, 0, 0, 100);
                        borderRect.Outline.SetProperties(
                            borderCm,
                            null,
                            blackColor,
                            null,
                            null,
                            cdrTriState.cdrFalse,
                            cdrTriState.cdrFalse,
                            cdrOutlineLineCaps.cdrOutlineButtLineCaps,
                            cdrOutlineLineJoin.cdrOutlineMiterLineJoin,
                            0,
                            0,
                            0,
                            0,
                            0
                        );
                        borderRect.Name = "GarisTepiMarker";
                    } catch { }
                }

                // Delete off-page master & rotated-master clones used for fast duplication
                foreach (KeyValuePair<string, Shape> kv in rotatedMasters) {
                    try { kv.Value.Delete(); } catch { }
                }
                foreach (KeyValuePair<string, Shape> kv in masterShapes) {
                    try { kv.Value.Delete(); } catch { }
                }
            } finally {
                if (cmdGroupStarted) {
                    try { outDoc.EndCommandGroup(); } catch { }
                }
            }

            outDoc.ClearSelection();
            try { app.Optimization = false; } catch { }
            try { app.EventsEnabled = true; } catch { }
            try {
                outDoc.Unit = cdrUnit.cdrMillimeter;
                outDoc.Rulers.HUnits = cdrUnit.cdrMillimeter;
                outDoc.Rulers.VUnits = cdrUnit.cdrMillimeter;
            } catch { }
            if (firstCdrPath != null) {
                try {
                    outDoc.Save();
                } catch {
                    string tmpSave = outputPath + ".tmp.cdr";
                    outDoc.SaveAs(tmpSave, null);
                    try { outDoc.Close(); } catch { }
                    try { Marshal.ReleaseComObject(outDoc); } catch { }
                    outDoc = null;
                    File.Copy(tmpSave, outputPath, true);
                    try { File.Delete(tmpSave); } catch { }
                }
            } else {
                outDoc.SaveAs(outputPath, null);
            }
            return placedCount;
        } finally {
            foreach (KeyValuePair<string, IVGDocument> kv in srcDocs) {
                try { kv.Value.Dirty = false; } catch { }
                try { kv.Value.Close(); } catch { }
                try { Marshal.ReleaseComObject(kv.Value); } catch { }
            }
            if (outDoc != null) {
                try { outDoc.Close(); } catch { }
                try { Marshal.ReleaseComObject(outDoc); } catch { }
            }
            if (app != null) {
                try { app.Optimization = false; } catch { }
                try { app.EventsEnabled = true; } catch { }
                if (!wasRunning) {
                    try { app.Quit(); } catch { }
                } else {
                    try { app.Refresh(); } catch { }
                }
                try { Marshal.ReleaseComObject(app); } catch { }
            }
        }
    }
}
"@

function Find-ExportShapeIdispatch($page, [int]$staticId) {
    if ($staticId -le 0) { return $null }
    $cnt = [int]$page.Shapes.Count
    for ($i = 1; $i -le $cnt; $i++) {
        $sh = $page.Shapes.Item($i)
        if ([int]$sh.StaticID -eq $staticId) { return $sh }
    }
    for ($i = 1; $i -le $cnt; $i++) {
        $found = Find-ExportSubShapeIdispatch $page.Shapes.Item($i) $staticId 0
        if ($null -ne $found) { return $found }
    }
    return $null
}

function Test-ContainsNeededChildIdispatch($parent, $neededIds, [int]$depth) {
    if ($null -eq $parent -or $depth -gt 8) { return $false }
    try {
        if ([int]$parent.Type -eq 7 -and $null -ne $parent.Shapes) {
            $c = [int]$parent.Shapes.Count
            for ($i = 1; $i -le $c; $i++) {
                $sub = $parent.Shapes.Item($i)
                if ($neededIds.ContainsKey([int]$sub.StaticID)) { return $true }
                if (Test-ContainsNeededChildIdispatch $sub $neededIds ($depth + 1)) { return $true }
            }
        }
    } catch { }
    return $false
}

function Expose-NeededShapesOnPageIdispatch($pg, $neededIds) {
    if ($null -eq $neededIds -or $neededIds.Count -eq 0) { return }
    for ($pass = 0; $pass -lt 10; $pass++) {
        $toUngroup = @()
        $cnt = [int]$pg.Shapes.Count
        for ($i = 1; $i -le $cnt; $i++) {
            $sh = $pg.Shapes.Item($i)
            $sid = [int]$sh.StaticID
            if ($neededIds.ContainsKey($sid)) { continue }
            if ([int]$sh.Type -eq 7 -and (Test-ContainsNeededChildIdispatch $sh $neededIds 0)) {
                $toUngroup += $sh
            }
        }
        if ($toUngroup.Count -eq 0) { break }
        foreach ($grp in $toUngroup) { try { $grp.Ungroup() } catch { } }
    }
}

function Find-ExportSubShapeIdispatch($parent, [int]$staticId, [int]$depth) {
    if ($null -eq $parent -or $staticId -le 0 -or $depth -gt 8) { return $null }
    if ([int]$parent.StaticID -eq $staticId) { return $parent }
    try {
        if ([int]$parent.Type -eq 7 -and $null -ne $parent.Shapes) {
            $c = [int]$parent.Shapes.Count
            for ($i = 1; $i -le $c; $i++) {
                $sub = $parent.Shapes.Item($i)
                if ([int]$sub.StaticID -eq $staticId) { return $sub }
                $found = Find-ExportSubShapeIdispatch $sub $staticId ($depth + 1)
                if ($null -ne $found) { return $found }
            }
        }
    } catch { }
    return $null
}

function Invoke-ExportCdrIdispatch([string]$progId, [double]$rollWidthCm, [double]$totalLengthCm, [bool]$showCutMarks, [bool]$mirrorExport, [bool]$drawPageBorder, $placements, [string]$outputPath, [bool]$wasRunning) {
    $app = $null; $outDoc = $null; $srcDocs = @{}
    $placedCount = 0
    try {
        if ($wasRunning) {
            try { $app = [Runtime.InteropServices.Marshal]::GetActiveObject($progId) } catch { }
            if ($null -eq $app) { try { $app = [Runtime.InteropServices.Marshal]::GetActiveObject("CorelDRAW.Application") } catch { } }
        }
        if ($null -eq $app) {
            try { $app = New-Object -ComObject $progId } catch { $app = New-Object -ComObject "CorelDRAW.Application" }
        }
        if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
        try { $app.Optimization = $true } catch { }
        try { $app.EventsEnabled = $false } catch { }

        $firstCdrPath = $null
        foreach ($p in $placements) {
            if ($p.CdrPath -and (Test-Path $p.CdrPath)) { $firstCdrPath = $p.CdrPath; break }
        }

        $masterShapes = @{}
        if ($firstCdrPath) {
            Copy-Item -Path $firstCdrPath -Destination $outputPath -Force
            $outDoc = $app.OpenDocument($outputPath, 0)
            if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
            $outDoc.Unit = 4
            $outDoc.ReferencePoint = 3

            $neededIds = @{}
            $remSubMap = @{}
            $needWhole = $false
            foreach ($p in $placements) {
                if ([string]::Equals($p.CdrPath, $firstCdrPath, [StringComparison]::OrdinalIgnoreCase)) {
                    if ($p.ShapeStaticId -gt 0) {
                        $neededIds[$p.ShapeStaticId] = $true
                        if ($p.RemoveSubStaticId -gt 0) { $remSubMap[$p.ShapeStaticId] = $p.RemoveSubStaticId }
                    } else { $needWhole = $true }
                }
            }

            $outPageCount = [int]$outDoc.Pages.Count
            for ($pIdx = 1; $pIdx -le $outPageCount; $pIdx++) {
                $pg = $outDoc.Pages.Item($pIdx)
                $pg.Activate()
                if ($needWhole -and [int]$pg.Shapes.Count -gt 0) {
                    $wholeGrp = if ([int]$pg.Shapes.Count -gt 1) { $pg.Shapes.All().Group() } else { $pg.Shapes.Item(1) }
                    if ($pIdx -gt 1) { $wholeGrp.MoveToLayer($outDoc.Pages.Item(1).ActiveLayer) }
                    try {
                        $oa = [double]$wholeGrp.RotationAngle
                        if ([math]::Abs($oa) -gt 0.05 -and [math]::Abs($oa - 360.0) -gt 0.05) { $wholeGrp.RotationAngle = 0 }
                    } catch { }
                    $masterShapes["$firstCdrPath|$pIdx|0"] = $wholeGrp
                    continue
                }
                if (-not $needWhole -and $neededIds.Count -gt 0) {
                    Expose-NeededShapesOnPageIdispatch $pg $neededIds
                }
                $toDel = @()
                $sc = [int]$pg.Shapes.Count
                for ($sIdx = 1; $sIdx -le $sc; $sIdx++) {
                    $sh = $pg.Shapes.Item($sIdx)
                    $sid = [int]$sh.StaticID
                    if ($neededIds.ContainsKey($sid)) {
                        if ($pIdx -gt 1) { $sh.MoveToLayer($outDoc.Pages.Item(1).ActiveLayer) }
                        if ($remSubMap.ContainsKey($sid)) {
                            $qrSub = Find-ExportSubShapeIdispatch $sh ([int]$remSubMap[$sid]) 0
                            if ($null -ne $qrSub) { try { $qrSub.Delete() } catch { } }
                        }
                        $masterShapes["$firstCdrPath|$pIdx|$sid"] = $sh
                    } else { $toDel += $sh }
                }
                foreach ($d in $toDel) { try { $d.Delete() } catch { } }
            }
            while ([int]$outDoc.Pages.Count -gt 1) {
                try { $outDoc.Pages.Item([int]$outDoc.Pages.Count).Delete() } catch { break }
            }
            $outDoc.Pages.Item(1).Activate()
        } else {
            $outDoc = $app.CreateDocument()
            if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
            $outDoc.Unit = 4
            $outDoc.ReferencePoint = 3
        }

        $outDoc.ActivePage.SetSize($rollWidthCm, $totalLengthCm)
        $pageLeft = [double]$outDoc.ActivePage.LeftX
        $pageTop = [double]$outDoc.ActivePage.TopY

        foreach ($kv in $masterShapes.GetEnumerator()) {
            try { $kv.Value.SetPosition($pageLeft - $rollWidthCm - 100, $pageTop + 100) } catch { }
        }

        foreach ($item in $placements) {
            $placedShape = $null
            $hasCdr = $item.CdrPath -and (Test-Path $item.CdrPath)
            if ($hasCdr) {
                $mKey = "$($item.CdrPath)|$($item.PageIndex)|$($item.ShapeStaticId)"
                if ($masterShapes.ContainsKey($mKey)) {
                    $outDoc.Activate()
                    $placedShape = $masterShapes[$mKey].Duplicate(0, 0)
                } else {
                    if (-not $srcDocs.ContainsKey($item.CdrPath)) {
                        $sd = $app.OpenDocument($item.CdrPath, 0)
                        if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
                        $sd.Unit = 4
                        $srcDocs[$item.CdrPath] = $sd
                    }
                    $sd = $srcDocs[$item.CdrPath]
                    $sd.Activate()
                    $pIdx = [math]::Max(1, [math]::Min([int]$sd.Pages.Count, [int]$item.PageIndex))
                    $srcPage = $sd.Pages.Item($pIdx)
                    $srcPage.Activate()
                    $copied = $false
                    if ($item.ShapeStaticId -gt 0) {
                        $target = Find-ExportShapeIdispatch $srcPage $item.ShapeStaticId
                        if ($null -ne $target) {
                            if ($item.RemoveSubStaticId -gt 0 -and $item.RemoveSubStaticId -ne $item.ShapeStaticId) {
                                $qrSub = Find-ExportSubShapeIdispatch $target $item.RemoveSubStaticId 0
                                if ($null -ne $qrSub) { try { $qrSub.Delete() } catch { } }
                            }
                            $target.Copy(); $copied = $true
                        }
                    } elseif ([int]$srcPage.Shapes.Count -gt 0) {
                        $srcPage.Shapes.All().Copy(); $copied = $true
                    }
                    if ($copied) {
                        $outDoc.Activate()
                        $outDoc.ActiveLayer.Paste()
                        $sr = $outDoc.SelectionRange
                        if ($null -ne $sr -and [int]$sr.Count -gt 0) {
                            $placedShape = if ([int]$sr.Count -gt 1) { $sr.Group() } else { $sr.Item(1) }
                            $clone = $placedShape.Duplicate(0, 0)
                            $clone.SetPosition($pageLeft - $rollWidthCm - 100, $pageTop + 100)
                            $masterShapes[$mKey] = $clone
                        }
                    }
                }
            }
            if ($null -eq $placedShape -and $item.FallbackPngPath -and (Test-Path $item.FallbackPngPath)) {
                $outDoc.Activate()
                $impOpt = $app.CreateStructImportOptions()
                $outDoc.ActiveLayer.Import($item.FallbackPngPath, 802, $impOpt)
                $sr = $outDoc.SelectionRange
                if ($null -ne $sr -and [int]$sr.Count -gt 0) {
                    $placedShape = if ([int]$sr.Count -gt 1) { $sr.Group() } else { $sr.Item(1) }
                }
            }
            if ($null -eq $placedShape) { continue }

            $outDoc.Activate()
            $outDoc.ReferencePoint = 3
            if ($hasCdr -and $item.ResetMasterRotation) {
                try {
                    $origAngle = [double]$placedShape.RotationAngle
                    if ([math]::Abs($origAngle) -gt 0.05 -and [math]::Abs($origAngle - 360.0) -gt 0.05) {
                        $placedShape.RotationAngle = 0
                    }
                } catch { }
            }
            $unrotW = [double]$placedShape.SizeWidth
            $unrotH = [double]$placedShape.SizeHeight
            $isClipLeft = [string]::Equals([string]$item.ClipHalf, "left", [StringComparison]::OrdinalIgnoreCase)
            $isClipRight = [string]::Equals([string]$item.ClipHalf, "right", [StringComparison]::OrdinalIgnoreCase)
            $hasClip = $isClipLeft -or $isClipRight
            $normRot = (($item.RotationDeg % 360.0) + 360.0) % 360.0
            $isRightAngleSwap = ([math]::Abs($normRot - 90.0) -lt 0.1) -or ([math]::Abs($normRot - 270.0) -lt 0.1)
            if ($hasCdr -and $item.AllowResize -and $item.WCm -gt 0.01 -and $item.HCm -gt 0.01) {
                $targetUnrotW = if ($hasClip) {
                    $item.WCm * 2.0
                } elseif ($item.OrigWCm -gt 0.01) {
                    $item.OrigWCm
                } elseif ($isRightAngleSwap) {
                    $item.HCm
                } else {
                    $item.WCm
                }
                if ($unrotW -gt 0.01 -and $unrotH -gt 0.01 -and [math]::Abs($unrotW - $targetUnrotW) -gt 0.15) {
                    $sc = $targetUnrotW / $unrotW
                    $placedShape.SetSize($unrotW * $sc, $unrotH * $sc)
                    $unrotW = $unrotW * $sc
                    $unrotH = $unrotH * $sc
                }
            }
            if (-not $hasCdr -and $item.WCm -gt 0.01 -and $item.HCm -gt 0.01) {
                if ($item.OrigWCm -gt 0.01 -and $item.OrigHCm -gt 0.01) {
                    $placedShape.SetSize($item.OrigWCm, $item.OrigHCm)
                } elseif ($isRightAngleSwap) {
                    $placedShape.SetSize($item.HCm, $item.WCm)
                } else {
                    $placedShape.SetSize($item.WCm, $item.HCm)
                }
            }
            $preRotCX = [double]$placedShape.CenterX
            $preRotCY = [double]$placedShape.CenterY
            if ([math]::Abs($item.RotationDeg) -gt 0.01) {
                try {
                    $placedShape.RotationCenterX = $preRotCX
                    $placedShape.RotationCenterY = $preRotCY
                } catch { }
                $placedShape.Rotate(-$item.RotationDeg)
            }

            $boxLeftCm = $pageLeft + $(if ($mirrorExport) { $rollWidthCm - ($item.XCm + $item.WCm) } else { $item.XCm })
            $boxTopCm = $pageTop - $item.YCm
            $leftCm = $boxLeftCm
            $topCm = $boxTopCm
            $pivotX = $preRotCX
            $pivotY = $preRotCY
            if ($mirrorExport) {
                $curCX = [double]$placedShape.CenterX
                $placedShape.Flip(1)
                $pivotX = 2.0 * $curCX - $preRotCX
            }
            if ($hasCdr -and $hasClip) {
                try {
                    $sx = [double]$placedShape.LeftX
                    $sy = [double]$placedShape.TopY
                    $sw = [double]$placedShape.SizeWidth
                    $sh = [double]$placedShape.SizeHeight
                    if ($sw -gt 0.2 -and $sh -gt 0.2) {
                        $halfW = $sw * 0.5
                        $rotIs180 = [math]::Abs($normRot - 180.0) -lt 1.0
                        $keepLeft = $isClipLeft
                        if ($rotIs180) { $keepLeft = -not $keepLeft }
                        if ($mirrorExport) { $keepLeft = -not $keepLeft }
                        $rx = if ($keepLeft) { $sx } else { $sx + $halfW }
                        $clipRect = $outDoc.ActiveLayer.CreateRectangle($rx, $sy, $rx + $halfW, $sy - $sh)
                        $clipRect.Fill.ApplyNoFill()
                        $clipRect.Outline.SetNoOutline()
                        $placedShape.AddToPowerClip($clipRect, 0)
                        $placedShape = $clipRect
                        $unrotW = $halfW
                        $unrotH = $sh
                        $pivotX = [double]$placedShape.CenterX
                        $pivotY = [double]$placedShape.CenterY
                    }
                } catch { }
            }
            $pivotToLeft = [double]$placedShape.LeftX - $pivotX
            $pivotToTop = [double]$placedShape.TopY - $pivotY
            $mod90 = [math]::Abs($item.RotationDeg % 90.0)
            $isDiag = ($mod90 -gt 0.1 -and $mod90 -lt 89.9)
            $hasTrimOff = ([math]::Abs($item.TrimOffsetXNorm) -gt 0.001 -or [math]::Abs($item.TrimOffsetYNorm) -gt 0.001)
            if ($hasCdr -and $item.WCm -gt 0.01 -and $item.HCm -gt 0.01 -and ($item.HasCenterOffset -or $hasTrimOff -or $isDiag)) {
                $aw = [double]$placedShape.SizeWidth; $ah = [double]$placedShape.SizeHeight
                if ($item.HasCenterOffset -or $hasTrimOff) {
                    $visOffX = if ($item.HasCenterOffset) { $item.CenterOffsetXCm } else { $item.WCm * 0.5 }
                    $visOffY = if ($item.HasCenterOffset) { $item.CenterOffsetYCm } else { $item.HCm * 0.5 }
                    $visCenterX = $pageLeft + $(if ($mirrorExport) { $rollWidthCm - ($item.XCm + $visOffX) } else { $item.XCm + $visOffX })
                    $visCenterY = $pageTop - ($item.YCm + $visOffY)

                    $dx0 = $item.TrimOffsetXNorm * $unrotW
                    $dy0 = $item.TrimOffsetYNorm * $unrotH
                    $rad = $item.RotationDeg * [math]::PI / 180.0
                    $cosR = [math]::Cos($rad)
                    $sinR = [math]::Sin($rad)
                    $dxRot = $dx0 * $cosR - $dy0 * $sinR
                    $dyRot = $dx0 * $sinR + $dy0 * $cosR
                    if ($mirrorExport) { $dxRot = -$dxRot }

                    $leftCm = ($visCenterX - $dxRot) + $pivotToLeft
                    $topCm = ($visCenterY + $dyRot) + $pivotToTop
                } else {
                    if ($aw -gt ($item.WCm + 0.2)) { $leftCm -= ($aw - $item.WCm) * 0.5 }
                    if ($ah -gt ($item.HCm + 0.2)) { $topCm += ($ah - $item.HCm) * 0.5 }
                }
            }
            $placedW = [double]$placedShape.SizeWidth
            if ($placedW -le ($rollWidthCm + 0.001)) {
                if ($leftCm -lt $pageLeft) { $leftCm = $pageLeft }
                if (($leftCm + $placedW) -gt ($pageLeft + $rollWidthCm)) {
                    $leftCm = $pageLeft + $rollWidthCm - $placedW
                }
            }
            $placedShape.SetPosition($leftCm, $topCm)
            $placedCount++

            if ($showCutMarks) {
                $rect = $outDoc.ActiveLayer.CreateRectangle($boxLeftCm, $boxTopCm, $boxLeftCm + $item.WCm, $boxTopCm - $item.HCm)
                $rect.Fill.ApplyNoFill()
            }
        }

        if ($drawPageBorder -and $rollWidthCm -gt 0.1 -and $totalLengthCm -gt 0.1) {
            try {
                $borderCm = 0.035
                $borderRect = $outDoc.ActiveLayer.CreateRectangle($pageLeft, $pageTop, $pageLeft + $rollWidthCm, $pageTop - $totalLengthCm)
                $borderRect.Fill.ApplyNoFill()
                $blackColor = $app.CreateCMYKColor(0, 0, 0, 100)
                $borderRect.Outline.Width = $borderCm
                $borderRect.Outline.Color = $blackColor
                $borderRect.Name = "GarisTepiMarker"
            } catch { }
        }

        foreach ($kv in $masterShapes.GetEnumerator()) { try { $kv.Value.Delete() } catch { } }
        $outDoc.ClearSelection()
        try { $app.Optimization = $false } catch { }
        try { $app.EventsEnabled = $true } catch { }
        try {
            $outDoc.Unit = 3
            $outDoc.Rulers.HUnits = 3
            $outDoc.Rulers.VUnits = 3
        } catch { }
        if ($firstCdrPath) {
            try {
                $outDoc.Save()
            } catch {
                $tmpSave = "$outputPath.tmp.cdr"
                $saOpt = $app.CreateStructSaveAsOptions()
                $outDoc.SaveAs($tmpSave, $saOpt)
                try { $outDoc.Close() } catch { }
                $outDoc = $null
                Copy-Item -Path $tmpSave -Destination $outputPath -Force
                Remove-Item -Path $tmpSave -Force -ErrorAction SilentlyContinue
            }
        } else {
            $saOpt = $app.CreateStructSaveAsOptions()
            $outDoc.SaveAs($outputPath, $saOpt)
        }
        return $placedCount
    } finally {
        foreach ($kv in $srcDocs.GetEnumerator()) {
            try { $kv.Value.Dirty = $false } catch { }
            try { $kv.Value.Close() } catch { }
        }
        if ($null -ne $outDoc) { try { $outDoc.Close() } catch { } }
        if ($null -ne $app) {
            try { $app.Optimization = $false } catch { }
            try { $app.EventsEnabled = $true } catch { }
            if (-not $wasRunning) { try { $app.Quit() } catch { } } else { try { $app.Refresh() } catch { } }
        }
    }
}

try {
    # Cache compiled C# exporter assembly by content+refs hash to skip 2-3s csc.exe compile on every sheet!
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($csCode + "|" + ($refs -join ";")))
    $codeHash = ([System.BitConverter]::ToString($hashBytes) -replace "-", "").Substring(0, 16)
    $dllCacheDir = Join-Path ([System.IO.Path]::GetTempPath()) "gangsheet-cdr-dll"
    $cachedDll = Join-Path $dllCacheDir "CorelNativeCdrExporter_$codeHash.dll"
    if (Test-Path $cachedDll) {
        try {
            Add-Type -Path $cachedDll
        } catch {
            Add-Type -TypeDefinition $csCode -ReferencedAssemblies $refs
        }
    } else {
        try {
            New-Item -ItemType Directory -Path $dllCacheDir -Force | Out-Null
            Add-Type -TypeDefinition $csCode -ReferencedAssemblies $refs -OutputAssembly $cachedDll -OutputType Library
            Add-Type -Path $cachedDll
        } catch {
            Add-Type -TypeDefinition $csCode -ReferencedAssemblies $refs
        }
    }

    $placementObjs = New-Object System.Collections.Generic.List[CdrPlacementItem]
    foreach ($p in $manifest.placements) {
        $obj = New-Object CdrPlacementItem
        $obj.XCm = [double]$p.xCm
        $obj.YCm = [double]$p.yCm
        $obj.WCm = [double]$p.wCm
        $obj.HCm = [double]$p.hCm
        $obj.RotationDeg = [double]$p.rotationDeg
        $obj.OrigWCm = if ($p.origWCm) { [double]$p.origWCm } else { 0.0 }
        $obj.OrigHCm = if ($p.origHCm) { [double]$p.origHCm } else { 0.0 }
        $obj.HasCenterOffset = [bool]$p.hasCenterOffset
        $obj.CenterOffsetXCm = if ($null -ne $p.centerOffsetXCm) { [double]$p.centerOffsetXCm } else { 0.0 }
        $obj.CenterOffsetYCm = if ($null -ne $p.centerOffsetYCm) { [double]$p.centerOffsetYCm } else { 0.0 }
        $obj.TrimOffsetXNorm = if ($null -ne $p.trimOffsetXNorm) { [double]$p.trimOffsetXNorm } else { 0.0 }
        $obj.TrimOffsetYNorm = if ($null -ne $p.trimOffsetYNorm) { [double]$p.trimOffsetYNorm } else { 0.0 }
        $obj.AllowResize = [bool]$p.allowResize
        $obj.CdrPath = if ($p.cdrPath) { [string]$p.cdrPath } else { "" }
        $obj.PageIndex = if ($p.pageIndex) { [int]$p.pageIndex } else { 1 }
        $obj.ShapeStaticId = if ($p.shapeStaticId) { [int]$p.shapeStaticId } else { 0 }
        $obj.RemoveSubStaticId = if ($p.removeSubStaticId) { [int]$p.removeSubStaticId } else { 0 }
        $obj.ClipHalf = if ($p.clipHalf) { [string]$p.clipHalf } else { "" }
        $obj.ResetMasterRotation = [bool]$p.resetMasterRotation
        $obj.FallbackPngPath = if ($p.fallbackPngPath) { [string]$p.fallbackPngPath } else { "" }
        $placementObjs.Add($obj)
    }

    try {
        $count = [CorelNativeCdrExporter]::Export(
            $selected.ProgId,
            [double]$manifest.rollWidthCm,
            [double]$manifest.totalLengthCm,
            [bool]$manifest.showCutMarks,
            [bool]$manifest.mirrorExport,
            [bool]$manifest.drawPageBorder,
            $placementObjs.ToArray(),
            $OutputPath,
            $wasRunning
        )
    } catch {
        $exMsg = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
        if ($exMsg -match 'E_NOINTERFACE|TYPE_E_CANTLOADLIBRARY|Unable to cast COM object|E_UNEXPECTED|Unexpected error') {
            $count = Invoke-ExportCdrIdispatch $selected.ProgId ([double]$manifest.rollWidthCm) ([double]$manifest.totalLengthCm) ([bool]$manifest.showCutMarks) ([bool]$manifest.mirrorExport) ([bool]$manifest.drawPageBorder) $placementObjs $OutputPath $wasRunning
        } else {
            throw
        }
    }

    if ((Test-Path $OutputPath) -and (Get-Item $OutputPath).Length -gt 0) {
        @{ ok = $true; placedCount = $count; outputPath = $OutputPath } | ConvertTo-Json -Compress
        exit 0
    } else {
        @{ ok = $false; error = "CorelDRAW gagal menyimpan file .cdr." } | ConvertTo-Json -Compress
        exit 1
    }
} catch {
    $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
    $lineNo = $_.InvocationInfo.ScriptLineNumber
    @{ ok = $false; error = "Export CDR Native error (baris $lineNo): $inner" } | ConvertTo-Json -Compress
    exit 1
}
