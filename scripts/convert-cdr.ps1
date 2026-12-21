param(
    [Parameter(Mandatory = $true)]
    [string]$InputPath,
    [Parameter(Mandatory = $true)]
    [string]$OutDir,
    [string]$BaseName = "design",
    [int]$Dpi = 300
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $InputPath)) {
    @{ ok = $false; error = "File CDR tidak ditemukan." } | ConvertTo-Json -Compress
    exit 1
}

if (-not (Test-Path $OutDir)) {
    $null = New-Item -ItemType Directory -Path $OutDir -Force
}

$safeBase = ($BaseName -replace '[^a-zA-Z0-9._-]+', '_').Trim('_')
if ([string]::IsNullOrWhiteSpace($safeBase)) { $safeBase = "design" }

$exportedFiles = @()
$engineUsed = ""
$lastError = ""

# 1. Try CorelDRAW COM Automation via strongly-typed VGCore Interop (100% native fidelity)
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

if ($candidates.Count -gt 0) {
    $selected = $candidates | Select-Object -First 1
    $wasRunning = @(Get-Process -Name "CorelDRW" -ErrorAction SilentlyContinue).Count -gt 0

    try {
        $refs = @($selected.VgDll)
        if ($selected.CdDll) { $refs += $selected.CdDll }

        $csCode = @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using Corel.Interop.VGCore;

public class ExportedCdrGroup {
    public string Label;
    public double XNorm;
    public double YNorm;
    public double WNorm;
    public double HNorm;
}

public class ExportedCdrPage {
    public string FileName;
    public string SvgFileName;
    public double WidthCm;
    public double HeightCm;
    public int ExportDpi;
    public int PageIndex;
    public int ShapeStaticId;
    public ExportedCdrGroup[] Groups;
}

public static class CorelCdrExporter {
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

    private static bool IsValidCompletePng(string filePath) {
        try {
            FileInfo fi = new FileInfo(filePath);
            if (!fi.Exists || fi.Length < 64) return false;
            byte[] b = File.ReadAllBytes(filePath);
            if (b.Length < 64) return false;
            if (b[0] != 0x89 || b[1] != 0x50 || b[2] != 0x4E || b[3] != 0x47 ||
                b[4] != 0x0D || b[5] != 0x0A || b[6] != 0x1A || b[7] != 0x0A) {
                return false;
            }
            int offset = 8;
            bool hasIdat = false;
            bool hasIend = false;
            while (offset + 12 <= b.Length) {
                int len = (b[offset] << 24) | (b[offset + 1] << 16) | (b[offset + 2] << 8) | b[offset + 3];
                if (len < 0 || offset + 12 + (long)len > b.Length) return false;
                if (b[offset + 4] == (byte)'I' && b[offset + 5] == (byte)'D' && b[offset + 6] == (byte)'A' && b[offset + 7] == (byte)'T') {
                    hasIdat = true;
                } else if (b[offset + 4] == (byte)'I' && b[offset + 5] == (byte)'E' && b[offset + 6] == (byte)'N' && b[offset + 7] == (byte)'D') {
                    hasIend = true;
                }
                offset += 12 + len;
            }
            return hasIdat && hasIend;
        } catch {
            return false;
        }
    }

    private static bool TryExportPngWithRetry(IVGApplication app, IVGDocument doc, string outPath, cdrExportRange range, int dpi) {
        for (int attempt = 0; attempt < 2; attempt++) {
            StructExportOptions opt = null;
            ExportFilter flt = null;
            try {
                try { if (File.Exists(outPath)) File.Delete(outPath); } catch { }
                opt = app.CreateStructExportOptions();
                opt.ImageType = cdrImageType.cdrRGBColorImage;
                opt.ResolutionX = dpi;
                opt.ResolutionY = dpi;
                opt.SizeX = 0;
                opt.SizeY = 0;
                opt.AntiAliasingType = cdrAntiAliasingType.cdrNormalAntiAliasing;
                opt.Dithered = false;
                opt.Transparent = true;
                opt.UseColorProfile = (attempt == 0);
                opt.Overwrite = true;

                flt = doc.ExportEx(
                    outPath,
                    cdrFilter.cdrPNG,
                    range,
                    opt,
                    null
                );
                if (flt != null) {
                    flt.Finish();
                }
            } catch {
            } finally {
                if (flt != null) { try { Marshal.ReleaseComObject(flt); } catch { } }
                if (opt != null) { try { Marshal.ReleaseComObject(opt); } catch { } }
            }

            if (IsValidCompletePng(outPath)) {
                return true;
            }
            try { System.Threading.Thread.Sleep(60); } catch { }
        }
        return false;
    }

    private static string TryExportSvg(IVGApplication app, IVGDocument doc, string svgPath, string svgFileName, cdrExportRange range) {
        try {
            StructExportOptions sOpt = app.CreateStructExportOptions();
            sOpt.Overwrite = true;
            sOpt.UseColorProfile = true;
            ExportFilter sFlt = doc.ExportEx(
                svgPath,
                cdrFilter.cdrSVG,
                range,
                sOpt,
                null
            );
            if (sFlt != null) {
                sFlt.Finish();
            }
            FileInfo sFi = new FileInfo(svgPath);
            if (sFi.Exists && sFi.Length > 20) {
                return svgFileName;
            }
        } catch { }
        return null;
    }

    public static ExportedCdrPage[] Convert(string progId, string inputPath, string outDir, string safeBase, int dpi, bool wasRunning) {
        IVGApplication app = null;
        IVGDocument doc = null;
        List<ExportedCdrPage> results = new List<ExportedCdrPage>();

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

            doc = app.OpenDocument(inputPath, 0);
            if (!wasRunning) {
                HideAppWindow(app);
            }
            if (doc == null) {
                throw new Exception("CorelDRAW gagal membuka file .cdr.");
            }

            try { doc.Unit = cdrUnit.cdrCentimeter; } catch { }

            int pageCount = doc.Pages.Count;
            const int MAX_EXPORT_PX = 2400;

            for (int i = 1; i <= pageCount; i++) {
                Page page = doc.Pages[i];
                page.Activate();

                if (page.Shapes.Count == 0 && pageCount > 1) {
                    continue;
                }

                double wCm = 0;
                double hCm = 0;
                double allLeft = 0;
                double allTop = 0;
                List<ExportedCdrGroup> pageGroups = new List<ExportedCdrGroup>();
                try {
                    ShapeRange sr = page.Shapes.All();
                    if (sr != null && sr.Count > 0) {
                        wCm = sr.SizeWidth;
                        hCm = sr.SizeHeight;
                        allLeft = sr.LeftX;
                        allTop = sr.TopY;

                        int shapeCount = page.Shapes.Count;
                        if (wCm > 0 && hCm > 0 && shapeCount > 1) {
                            for (int sIdx = 1; sIdx <= shapeCount && pageGroups.Count < 100; sIdx++) {
                                Shape sh = page.Shapes[sIdx];
                                double sw = sh.SizeWidth;
                                double shH = sh.SizeHeight;
                                if (sw <= 0.05 || shH <= 0.05) continue;

                                double xNorm = Math.Max(0, Math.Min(1, (sh.LeftX - allLeft) / wCm));
                                double yNorm = Math.Max(0, Math.Min(1, (allTop - sh.TopY) / hCm));
                                double wNorm = Math.Max(0, Math.Min(1 - xNorm, sw / wCm));
                                double hNorm = Math.Max(0, Math.Min(1 - yNorm, shH / hCm));

                                // Skip full-canvas background rectangle if multiple objects exist
                                if (wNorm > 0.96 && hNorm > 0.96) continue;
                                if (wNorm * hNorm < 0.0003) continue;

                                string lbl = !string.IsNullOrWhiteSpace(sh.Name)
                                    ? sh.Name
                                    : ("Grup " + (pageGroups.Count + 1));

                                pageGroups.Add(new ExportedCdrGroup {
                                    Label = lbl,
                                    XNorm = Math.Round(xNorm, 5),
                                    YNorm = Math.Round(yNorm, 5),
                                    WNorm = Math.Round(wNorm, 5),
                                    HNorm = Math.Round(hNorm, 5)
                                });
                            }

                            // Sort top-to-bottom, left-to-right
                            pageGroups.Sort((a, b) => {
                                int rowDiff = ((int)Math.Floor(a.YNorm * 10)) - ((int)Math.Floor(b.YNorm * 10));
                                if (rowDiff != 0) return rowDiff;
                                return a.XNorm.CompareTo(b.XNorm);
                            });
                        }
                    }
                } catch { }

                int topShapeCount = page.Shapes.Count;

                // If the page has 2..80 top-level groups/objects (e.g. DTF batches or full team sublimation jersey sets),
                // export each group individually with its exact CorelDRAW cm size!
                List<Shape> splitShapes = new List<Shape>();
                if (wCm > 0 && hCm > 0 && topShapeCount >= 2 && topShapeCount <= 80) {
                    for (int sIdx = 1; sIdx <= topShapeCount; sIdx++) {
                        Shape sh = page.Shapes[sIdx];
                        double sw = sh.SizeWidth;
                        double shH = sh.SizeHeight;
                        if (sw < 0.3 || shH < 0.3) continue;
                        // Skip full-canvas background rectangle
                        if (sw > wCm * 0.96 && shH > hCm * 0.96) continue;
                        splitShapes.Add(sh);
                    }
                    // Sort top-to-bottom, left-to-right
                    splitShapes.Sort((a, b) => {
                        double ay = (allTop - a.TopY) / Math.Max(1, hCm);
                        double by = (allTop - b.TopY) / Math.Max(1, hCm);
                        int rowDiff = ((int)Math.Floor(ay * 6)) - ((int)Math.Floor(by * 6));
                        if (rowDiff != 0) return rowDiff;
                        return a.LeftX.CompareTo(b.LeftX);
                    });
                }

                if (splitShapes.Count >= 2) {
                    // Cap preview PNG to 2400px (~150 DPI) so heavy bitmaps/PowerClips export & decode fast
                    // (final CMYK 1:1 CDR export always copies native vectors directly from the source .cdr).
                    int groupMaxPx = MAX_EXPORT_PX;
                    int groupTargetDpi = Math.Min(dpi, 150);

                    for (int gIdx = 0; gIdx < splitShapes.Count; gIdx++) {
                        Shape sh = splitShapes[gIdx];
                        // Auto-straighten any rotated design from CorelDRAW back to 0°
                        try {
                            double rotAngle = sh.RotationAngle;
                            if (Math.Abs(rotAngle) > 0.05 && Math.Abs(rotAngle - 360.0) > 0.05) {
                                sh.RotationAngle = 0;
                            }
                        } catch { }
                        try { doc.ClearSelection(); } catch { }
                        sh.CreateSelection();

                        double sw = sh.SizeWidth;
                        double shH = sh.SizeHeight;
                        int effDpi = groupTargetDpi;
                        double maxDimCm = Math.Max(sw, shH);
                        if (maxDimCm > 0) {
                            double estPx = (maxDimCm / 2.54) * groupTargetDpi;
                            if (estPx > groupMaxPx) {
                                effDpi = Math.Max(72, (int)Math.Floor((groupMaxPx * 2.54) / maxDimCm));
                            }
                        }

                        string grpTag = (pageCount == 1)
                            ? (safeBase + "_grup" + (gIdx + 1) + ".png")
                            : (safeBase + "_hal" + i + "_grup" + (gIdx + 1) + ".png");
                        string grpSvgTag = (pageCount == 1)
                            ? (safeBase + "_grup" + (gIdx + 1) + ".svg")
                            : (safeBase + "_hal" + i + "_grup" + (gIdx + 1) + ".svg");
                        string grpOutPath = Path.Combine(outDir, grpTag);
                        string grpSvgPath = Path.Combine(outDir, grpSvgTag);

                        bool pngOk = TryExportPngWithRetry(app, doc, grpOutPath, cdrExportRange.cdrSelection, effDpi);
                        // Only fall back to SVG export if PNG export failed (avoids CorelDRAW dumping huge *_Images folders)
                        string exportedGrpSvg = pngOk ? null : TryExportSvg(app, doc, grpSvgPath, grpSvgTag, cdrExportRange.cdrSelection);
                        if (pngOk || exportedGrpSvg != null) {
                            results.Add(new ExportedCdrPage {
                                FileName = grpTag,
                                SvgFileName = exportedGrpSvg,
                                WidthCm = Math.Round(sw, 2),
                                HeightCm = Math.Round(shH, 2),
                                ExportDpi = effDpi,
                                PageIndex = i,
                                ShapeStaticId = sh.StaticID,
                                Groups = new ExportedCdrGroup[0]
                            });
                        }
                    }
                    continue;
                }

                // If single shape on page has a non-zero rotation angle, auto-straighten it to 0°
                if (topShapeCount == 1) {
                    try {
                        Shape singleSh = page.Shapes[1];
                        double singleRot = singleSh.RotationAngle;
                        if (Math.Abs(singleRot) > 0.05 && Math.Abs(singleRot - 360.0) > 0.05) {
                            singleSh.RotationAngle = 0;
                            wCm = singleSh.SizeWidth;
                            hCm = singleSh.SizeHeight;
                        }
                    } catch { }
                }

                int pageTargetDpi = Math.Min(dpi, 150);
                int pageMaxPx = MAX_EXPORT_PX;
                int effectiveDpi = pageTargetDpi;
                double maxCm = Math.Max(wCm, hCm);
                if (maxCm > 0) {
                    double estPx = (maxCm / 2.54) * pageTargetDpi;
                    if (estPx > pageMaxPx) {
                        effectiveDpi = Math.Max(72, (int)Math.Floor((pageMaxPx * 2.54) / maxCm));
                    }
                }

                string fileName = (pageCount == 1) ? (safeBase + ".png") : (safeBase + "_hal" + i + ".png");
                string svgFileName = (pageCount == 1) ? (safeBase + ".svg") : (safeBase + "_hal" + i + ".svg");
                string outPath = Path.Combine(outDir, fileName);
                string svgOutPath = Path.Combine(outDir, svgFileName);

                bool pagePngOk = TryExportPngWithRetry(app, doc, outPath, cdrExportRange.cdrCurrentPage, effectiveDpi);
                string exportedPageSvg = pagePngOk ? null : TryExportSvg(app, doc, svgOutPath, svgFileName, cdrExportRange.cdrCurrentPage);
                if (pagePngOk || exportedPageSvg != null) {
                    results.Add(new ExportedCdrPage {
                        FileName = fileName,
                        SvgFileName = exportedPageSvg,
                        WidthCm = Math.Round(wCm, 2),
                        HeightCm = Math.Round(hCm, 2),
                        ExportDpi = effectiveDpi,
                        PageIndex = i,
                        ShapeStaticId = 0,
                        Groups = pageGroups.ToArray()
                    });
                } else {
                    throw new Exception("CorelDRAW menghasilkan output bukan PNG valid.");
                }
            }
        } finally {
            if (doc != null) {
                try { doc.Close(); } catch { }
                try { Marshal.ReleaseComObject(doc); } catch { }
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

        return results.ToArray();
    }
}
"@

        Add-Type -TypeDefinition $csCode -ReferencedAssemblies $refs
        $exportedPages = [CorelCdrExporter]::Convert(
            $selected.ProgId,
            $InputPath,
            $OutDir,
            $safeBase,
            $Dpi,
            $wasRunning
        )

        foreach ($ep in $exportedPages) {
            $groupList = @()
            if ($ep.Groups) {
                foreach ($g in $ep.Groups) {
                    $groupList += @{
                        label = $g.Label
                        xNorm = $g.XNorm
                        yNorm = $g.YNorm
                        wNorm = $g.WNorm
                        hNorm = $g.HNorm
                    }
                }
            }
            $exportedFiles += @{
                fileName      = $ep.FileName
                path          = (Join-Path $OutDir $ep.FileName)
                svgPath       = if ($ep.SvgFileName) { Join-Path $OutDir $ep.SvgFileName } else { $null }
                widthCm       = $ep.WidthCm
                heightCm      = $ep.HeightCm
                exportDpi     = $ep.ExportDpi
                pageIndex     = $ep.PageIndex
                shapeStaticId = $ep.ShapeStaticId
                groups        = $groupList
            }
        }

        if ($exportedFiles.Count -gt 0) {
            $engineUsed = "CorelDRAW ($($selected.ProgId))"
        } else {
            $lastError = "File .cdr tidak memiliki objek untuk diekspor."
        }
    } catch {
        $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
        if ($inner -match 'E_NOINTERFACE|TYPE_E_CANTLOADLIBRARY|Unable to cast COM object') {
            try {
                $app = $null; $doc = $null
                if ($wasRunning) {
                    try { $app = [Runtime.InteropServices.Marshal]::GetActiveObject($selected.ProgId) } catch { }
                    if ($null -eq $app) { try { $app = [Runtime.InteropServices.Marshal]::GetActiveObject("CorelDRAW.Application") } catch { } }
                }
                if ($null -eq $app) {
                    try { $app = New-Object -ComObject $selected.ProgId } catch { $app = New-Object -ComObject "CorelDRAW.Application" }
                }
                if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
                try { $app.Optimization = $true } catch { }
                try { $app.EventsEnabled = $false } catch { }
                $doc = $app.OpenDocument($InputPath, 0)
                if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
                try { $doc.Unit = 4 } catch { }

                $pageCount = [int]$doc.Pages.Count
                for ($i = 1; $i -le $pageCount; $i++) {
                    $page = $doc.Pages.Item($i)
                    $page.Activate()
                    if ([int]$page.Shapes.Count -eq 0 -and $pageCount -gt 1) { continue }

                    $wCm = 0.0; $hCm = 0.0
                    try {
                        $sr = $page.Shapes.All()
                        if ($null -ne $sr -and [int]$sr.Count -gt 0) {
                            $wCm = [double]$sr.SizeWidth
                            $hCm = [double]$sr.SizeHeight
                        }
                    } catch { }

                    $topCount = [int]$page.Shapes.Count
                    $splitShapes = @()
                    if ($wCm -gt 0 -and $hCm -gt 0 -and $topCount -ge 2 -and $topCount -le 80) {
                        for ($sIdx = 1; $sIdx -le $topCount; $sIdx++) {
                            $sh = $page.Shapes.Item($sIdx)
                            $sw = [double]$sh.SizeWidth; $shH = [double]$sh.SizeHeight
                            if ($sw -lt 0.3 -or $shH -lt 0.3) { continue }
                            if ($sw -gt $wCm * 0.96 -and $shH -gt $hCm * 0.96) { continue }
                            $splitShapes += $sh
                        }
                    }

                    if ($splitShapes.Count -ge 2) {
                        $gMaxPx = 2400
                        $gTargetDpi = [math]::Min($Dpi, 150)
                        for ($gIdx = 0; $gIdx -lt $splitShapes.Count; $gIdx++) {
                            $sh = $splitShapes[$gIdx]
                            try {
                                $ra = [double]$sh.RotationAngle
                                if ([math]::Abs($ra) -gt 0.05 -and [math]::Abs($ra - 360.0) -gt 0.05) { $sh.RotationAngle = 0 }
                            } catch { }
                            $sh.CreateSelection()
                            $sw = [double]$sh.SizeWidth; $shH = [double]$sh.SizeHeight
                            $effDpi = $gTargetDpi
                            $maxDim = [math]::Max($sw, $shH)
                            if ($maxDim -gt 0 -and (($maxDim / 2.54) * $gTargetDpi) -gt $gMaxPx) {
                                $effDpi = [math]::Max(72, [int][math]::Floor(($gMaxPx * 2.54) / $maxDim))
                            }
                            $grpTag = if ($pageCount -eq 1) { "${safeBase}_grup$($gIdx + 1).png" } else { "${safeBase}_hal${i}_grup$($gIdx + 1).png" }
                            $grpOut = Join-Path $OutDir $grpTag
                            $opt = $app.CreateStructExportOptions()
                            $opt.ImageType = 4; $opt.ResolutionX = $effDpi; $opt.ResolutionY = $effDpi
                            $opt.SizeX = 0; $opt.SizeY = 0; $opt.AntiAliasingType = 1; $opt.Dithered = $false
                            $opt.Transparent = $true; $opt.UseColorProfile = $true; $opt.Overwrite = $true
                            $pal = $app.CreateStructPaletteOptions()
                            $flt = $doc.ExportEx($grpOut, 802, 2, $opt, $pal)
                            if ($null -ne $flt) { $flt.Finish() }
                            if ((Test-Path $grpOut) -and (Get-Item $grpOut).Length -gt 8) {
                                $exportedFiles += @{
                                    fileName      = $grpTag
                                    path          = $grpOut
                                    svgPath       = $null
                                    widthCm       = [math]::Round($sw, 2)
                                    heightCm      = [math]::Round($shH, 2)
                                    exportDpi     = $effDpi
                                    pageIndex     = $i
                                    shapeStaticId = [int]$sh.StaticID
                                    groups        = @()
                                }
                            }
                        }
                        continue
                    }

                    $effPageDpi = [math]::Min($Dpi, 150)
                    $maxCm = [math]::Max($wCm, $hCm)
                    if ($maxCm -gt 0 -and (($maxCm / 2.54) * $effPageDpi) -gt 2400) {
                        $effPageDpi = [math]::Max(72, [int][math]::Floor((2400 * 2.54) / $maxCm))
                    }
                    $fileName = if ($pageCount -eq 1) { "$safeBase.png" } else { "${safeBase}_hal${i}.png" }
                    $outPath = Join-Path $OutDir $fileName
                    $opt = $app.CreateStructExportOptions()
                    $opt.ImageType = 4; $opt.ResolutionX = $effPageDpi; $opt.ResolutionY = $effPageDpi
                    $opt.SizeX = 0; $opt.SizeY = 0; $opt.AntiAliasingType = 1; $opt.Dithered = $false
                    $opt.Transparent = $true; $opt.UseColorProfile = $true; $opt.Overwrite = $true
                    $pal = $app.CreateStructPaletteOptions()
                    $flt = $doc.ExportEx($outPath, 802, 1, $opt, $pal)
                    if ($null -ne $flt) { $flt.Finish() }
                    if ((Test-Path $outPath) -and (Get-Item $outPath).Length -gt 8) {
                        $exportedFiles += @{
                            fileName      = $fileName
                            path          = $outPath
                            svgPath       = $null
                            widthCm       = [math]::Round($wCm, 2)
                            heightCm      = [math]::Round($hCm, 2)
                            exportDpi     = $effPageDpi
                            pageIndex     = $i
                            shapeStaticId = 0
                            groups        = @()
                        }
                    }
                }

                if ($exportedFiles.Count -gt 0) {
                    $engineUsed = "CorelDRAW ($($selected.ProgId) IDispatch)"
                }
            } catch {
                $inner2 = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
                $lastError = "CorelDRAW IDispatch error: $inner2"
            } finally {
                if ($null -ne $doc) { try { $doc.Dirty = $false } catch { }; try { $doc.Close() } catch { } }
                if ($null -ne $app) {
                    try { $app.Optimization = $false } catch { }
                    try { $app.EventsEnabled = $true } catch { }
                    if (-not $wasRunning) { try { $app.Quit() } catch { } }
                }
            }
        } else {
            $lastError = "CorelDRAW COM error: $inner"
        }
    }
}

# 2. Fallback: Inkscape CLI (if CorelDRAW wasn't used or failed)
if ($exportedFiles.Count -eq 0) {
    $inkscapeCmd = Get-Command "inkscape" -ErrorAction SilentlyContinue
    $inkscapeExe = if ($inkscapeCmd) {
        $inkscapeCmd.Source
    } else {
        @(
            "C:\Program Files\Inkscape\bin\inkscape.exe",
            "C:\Program Files (x86)\Inkscape\bin\inkscape.exe"
        ) | Where-Object { Test-Path $_ } | Select-Object -First 1
    }

    if ($inkscapeExe) {
        try {
            $fileName = "$safeBase.png"
            $outPath = Join-Path $OutDir $fileName
            $proc = Start-Process -FilePath $inkscapeExe `
                -ArgumentList "`"$InputPath`"", "--export-type=png", "--export-dpi=$Dpi", "--export-area-drawing", "--export-background-opacity=0", "--export-filename=`"$outPath`"" `
                -NoNewWindow -Wait -PassThru

            if ($proc.ExitCode -eq 0 -and (Test-Path $outPath) -and (Get-Item $outPath).Length -gt 0) {
                $exportedFiles += @{ fileName = $fileName; path = $outPath }
                $engineUsed = "Inkscape"
            } else {
                $lastError = "Inkscape gagal mengonversi file .cdr (exit code $($proc.ExitCode))."
            }
        } catch {
            $lastError = "Inkscape error: $($_.Exception.Message)"
        }
    } elseif ([string]::IsNullOrWhiteSpace($lastError)) {
        $lastError = "CorelDRAW atau Inkscape tidak ditemukan di PC ini."
    }
}

if ($exportedFiles.Count -gt 0) {
    @{
        ok     = $true
        engine = $engineUsed
        files  = $exportedFiles
    } | ConvertTo-Json -Depth 4 -Compress
    exit 0
} else {
    @{
        ok    = $false
        error = $lastError
    } | ConvertTo-Json -Compress
    exit 1
}
