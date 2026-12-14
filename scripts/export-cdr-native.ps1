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

$refs = @($selected.VgDll, "Microsoft.CSharp")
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
    public string CdrPath;
    public int PageIndex;
    public int ShapeStaticId;
    public int RemoveSubStaticId;
    public string FallbackPngPath;
}

public static class CorelNativeCdrExporter {
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    private static void HideAppWindow(dynamic app) {
        try { app.Visible = false; } catch { }
        try {
            IntPtr hwnd = new IntPtr((long)app.AppWindow.Handle);
            if (hwnd != IntPtr.Zero) {
                ShowWindow(hwnd, 0); // SW_HIDE
            }
        } catch { }
    }

    private static dynamic FindShapeByStaticId(dynamic page, int staticId) {
        if (staticId <= 0) return null;
        int count = (int)page.Shapes.Count;
        for (int i = 1; i <= count; i++) {
            dynamic sh = page.Shapes[i];
            if ((int)sh.StaticID == staticId) return sh;
        }
        return null;
    }

    private static dynamic FindSubShapeByStaticId(dynamic parent, int staticId, int depth) {
        if (parent == null || staticId <= 0 || depth > 8) return null;
        if ((int)parent.StaticID == staticId) return parent;
        try {
            if ((int)parent.Type == (int)cdrShapeType.cdrGroupShape && parent.Shapes != null) {
                int c = (int)parent.Shapes.Count;
                for (int i = 1; i <= c; i++) {
                    dynamic sub = parent.Shapes[i];
                    if ((int)sub.StaticID == staticId) return sub;
                    dynamic found = FindSubShapeByStaticId(sub, staticId, depth + 1);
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
        CdrPlacementItem[] placements,
        string outputPath,
        bool wasRunning
    ) {
        dynamic app = null;
        dynamic outDoc = null;
        Dictionary<string, dynamic> srcDocs = new Dictionary<string, dynamic>(StringComparer.OrdinalIgnoreCase);
        int placedCount = 0;

        try {
            if (wasRunning) {
                try {
                    app = Marshal.GetActiveObject(progId);
                } catch {
                    try {
                        app = Marshal.GetActiveObject("CorelDRAW.Application");
                    } catch {
                        Type t = Type.GetTypeFromProgID(progId) ?? Type.GetTypeFromProgID("CorelDRAW.Application");
                        app = Activator.CreateInstance(t);
                    }
                }
            } else {
                Type t = Type.GetTypeFromProgID(progId) ?? Type.GetTypeFromProgID("CorelDRAW.Application");
                app = Activator.CreateInstance(t);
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
            Dictionary<string, dynamic> masterShapes = new Dictionary<string, dynamic>();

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
                int outPagesCount = (int)outDoc.Pages.Count;
                for (int pIdx = 1; pIdx <= outPagesCount; pIdx++) {
                    dynamic pg = outDoc.Pages[pIdx];
                    pg.Activate();

                    if (needWholePageOnFirst && (int)pg.Shapes.Count > 0) {
                        dynamic wholeGrp = ((int)pg.Shapes.Count > 1) ? pg.Shapes.All().Group() : pg.Shapes[1];
                        if (pIdx > 1) {
                            wholeGrp.MoveToLayer(outDoc.Pages[1].ActiveLayer);
                        }
                        try {
                            double origA = (double)wholeGrp.RotationAngle;
                            if (Math.Abs(origA) > 0.05 && Math.Abs(origA - 360.0) > 0.05) {
                                wholeGrp.RotationAngle = 0;
                            }
                        } catch { }
                        string mKey = firstCdrPath + "|" + pIdx + "|0";
                        masterShapes[mKey] = wholeGrp;
                        continue;
                    }

                    List<dynamic> toDelete = new List<dynamic>();
                    int pgShCount = (int)pg.Shapes.Count;
                    for (int sIdx = 1; sIdx <= pgShCount; sIdx++) {
                        dynamic sh = pg.Shapes[sIdx];
                        int shStaticId = (int)sh.StaticID;
                        if (neededStaticIdsOnFirst.Contains(shStaticId)) {
                            if (pIdx > 1) {
                                sh.MoveToLayer(outDoc.Pages[1].ActiveLayer);
                            }
                            try {
                                double origA = (double)sh.RotationAngle;
                                if (Math.Abs(origA) > 0.05 && Math.Abs(origA - 360.0) > 0.05) {
                                    sh.RotationAngle = 0;
                                }
                            } catch { }
                            int remSubId;
                            if (removeSubByStaticId.TryGetValue(shStaticId, out remSubId) && remSubId > 0 && remSubId != shStaticId) {
                                dynamic qrSub = FindSubShapeByStaticId(sh, remSubId, 0);
                                if (qrSub != null) {
                                    try { qrSub.Delete(); } catch { }
                                }
                            }
                            string mKey = firstCdrPath + "|" + pIdx + "|" + shStaticId;
                            masterShapes[mKey] = sh;
                        } else {
                            toDelete.Add(sh);
                        }
                    }
                    foreach (dynamic delSh in toDelete) {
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
            double pageLeft = (double)outDoc.ActivePage.LeftX;
            double pageTop = (double)outDoc.ActivePage.TopY;

            // Park master shapes off-page temporarily so they don't overlap the roll area
            foreach (KeyValuePair<string, dynamic> kv in masterShapes) {
                try { kv.Value.SetPosition(pageLeft - rollWidthCm - 100, pageTop + 100); } catch { }
            }

            foreach (CdrPlacementItem item in placements) {
                dynamic placedShape = null;
                bool hasCdr = !string.IsNullOrEmpty(item.CdrPath) && File.Exists(item.CdrPath);

                if (hasCdr) {
                    string masterKey = item.CdrPath + "|" + item.PageIndex + "|" + item.ShapeStaticId;
                    if (masterShapes.ContainsKey(masterKey)) {
                        outDoc.Activate();
                        placedShape = masterShapes[masterKey].Duplicate(0, 0);
                    } else {
                        dynamic srcDoc;
                        if (!srcDocs.TryGetValue(item.CdrPath, out srcDoc)) {
                            srcDoc = app.OpenDocument(item.CdrPath, 0);
                            if (!wasRunning) {
                                HideAppWindow(app);
                            }
                            srcDoc.Unit = cdrUnit.cdrCentimeter;
                            srcDocs[item.CdrPath] = srcDoc;
                        }

                        srcDoc.Activate();
                        int pIdx = Math.Max(1, Math.Min((int)srcDoc.Pages.Count, item.PageIndex));
                        dynamic srcPage = srcDoc.Pages[pIdx];
                        srcPage.Activate();

                        bool copied = false;
                        if (item.ShapeStaticId > 0) {
                            dynamic target = FindShapeByStaticId(srcPage, item.ShapeStaticId);
                            if (target != null) {
                                if (item.RemoveSubStaticId > 0 && item.RemoveSubStaticId != item.ShapeStaticId) {
                                    dynamic qrSub = FindSubShapeByStaticId(target, item.RemoveSubStaticId, 0);
                                    if (qrSub != null) {
                                        try { qrSub.Delete(); } catch { }
                                    }
                                }
                                target.Copy();
                                copied = true;
                            }
                        } else if ((int)srcPage.Shapes.Count > 0) {
                            srcPage.Shapes.All().Copy();
                            copied = true;
                        }

                        if (copied) {
                            outDoc.Activate();
                            outDoc.ActiveLayer.Paste();
                            dynamic sr = outDoc.SelectionRange;
                            if (sr != null && (int)sr.Count > 0) {
                                placedShape = ((int)sr.Count > 1) ? sr.Group() : sr[1];
                                try {
                                    double origA = (double)placedShape.RotationAngle;
                                    if (Math.Abs(origA) > 0.05 && Math.Abs(origA - 360.0) > 0.05) {
                                        placedShape.RotationAngle = 0;
                                    }
                                } catch { }
                                masterShapes[masterKey] = placedShape.Duplicate(0, 0);
                                masterShapes[masterKey].SetPosition(pageLeft - rollWidthCm - 100, pageTop + 100);
                            }
                        }
                    }
                }

                // Fallback to PNG import for non-CDR items (e.g. PNG/SVG mixed on same sheet)
                if (placedShape == null && !string.IsNullOrEmpty(item.FallbackPngPath) && File.Exists(item.FallbackPngPath)) {
                    outDoc.Activate();
                    outDoc.ActiveLayer.Import(item.FallbackPngPath, cdrFilter.cdrPNG, null);
                    dynamic sr = outDoc.SelectionRange;
                    if (sr != null && (int)sr.Count > 0) {
                        placedShape = ((int)sr.Count > 1) ? sr.Group() : sr[1];
                    }
                }

                if (placedShape == null) continue;

                outDoc.Activate();
                outDoc.ReferencePoint = cdrReferencePoint.cdrTopLeft;

                // Apply clockwise rotation (CorelDRAW Rotate() is counter-clockwise, so negate)
                if (Math.Abs(item.RotationDeg) > 0.01) {
                    placedShape.Rotate(-item.RotationDeg);
                }

                // Preserve 100% exact original CorelDRAW dimensions unless user explicitly resized the item (>0.15 cm diff)
                if (item.WCm > 0.01 && item.HCm > 0.01) {
                    double curW = (double)placedShape.SizeWidth;
                    double curH = (double)placedShape.SizeHeight;
                    if (Math.Abs(curW - item.WCm) > 0.15 || Math.Abs(curH - item.HCm) > 0.15) {
                        placedShape.SetSize(item.WCm, item.HCm);
                    }
                }

                double leftCm = pageLeft + (mirrorExport ? (rollWidthCm - (item.XCm + item.WCm)) : item.XCm);
                double topCm = pageTop - item.YCm;

                if (mirrorExport) {
                    placedShape.Flip(cdrFlipAxes.cdrFlipHorizontal);
                }

                placedShape.SetPosition(leftCm, topCm);
                placedCount++;

                if (showCutMarks) {
                    dynamic rect = outDoc.ActiveLayer.CreateRectangle(leftCm, topCm, leftCm + item.WCm, topCm - item.HCm);
                    rect.Fill.ApplyNoFill();
                    rect.Outline.SetProperties(0.02, null, null, null, null, cdrTriState.cdrFalse, cdrTriState.cdrFalse, cdrOutlineLineCaps.cdrOutlineButtLineCaps, cdrOutlineLineJoin.cdrOutlineMiterLineJoin, 0, 0, 0, 0, 0);
                }
            }

            // Delete off-page master clones used for fast duplication
            foreach (KeyValuePair<string, dynamic> kv in masterShapes) {
                try { kv.Value.Delete(); } catch { }
            }

            outDoc.ClearSelection();
            if (firstCdrPath != null) {
                outDoc.Save();
            } else {
                outDoc.SaveAs(outputPath, null);
            }
            return placedCount;
        } finally {
            foreach (KeyValuePair<string, dynamic> kv in srcDocs) {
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

try {
    Add-Type -TypeDefinition $csCode -ReferencedAssemblies $refs

    $placementObjs = New-Object System.Collections.Generic.List[CdrPlacementItem]
    foreach ($p in $manifest.placements) {
        $obj = New-Object CdrPlacementItem
        $obj.XCm = [double]$p.xCm
        $obj.YCm = [double]$p.yCm
        $obj.WCm = [double]$p.wCm
        $obj.HCm = [double]$p.hCm
        $obj.RotationDeg = [double]$p.rotationDeg
        $obj.CdrPath = if ($p.cdrPath) { [string]$p.cdrPath } else { "" }
        $obj.PageIndex = if ($p.pageIndex) { [int]$p.pageIndex } else { 1 }
        $obj.ShapeStaticId = if ($p.shapeStaticId) { [int]$p.shapeStaticId } else { 0 }
        $obj.RemoveSubStaticId = if ($p.removeSubStaticId) { [int]$p.removeSubStaticId } else { 0 }
        $obj.FallbackPngPath = if ($p.fallbackPngPath) { [string]$p.fallbackPngPath } else { "" }
        $placementObjs.Add($obj)
    }

    $count = [CorelNativeCdrExporter]::Export(
        $selected.ProgId,
        [double]$manifest.rollWidthCm,
        [double]$manifest.totalLengthCm,
        [bool]$manifest.showCutMarks,
        [bool]$manifest.mirrorExport,
        $placementObjs.ToArray(),
        $OutputPath,
        $wasRunning
    )

    if ((Test-Path $OutputPath) -and (Get-Item $OutputPath).Length -gt 0) {
        @{ ok = $true; placedCount = $count; outputPath = $OutputPath } | ConvertTo-Json -Compress
        exit 0
    } else {
        @{ ok = $false; error = "CorelDRAW gagal menyimpan file .cdr." } | ConvertTo-Json -Compress
        exit 1
    }
} catch {
    $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
    @{ ok = $false; error = "Export CDR Native error: $inner" } | ConvertTo-Json -Compress
    exit 1
}
