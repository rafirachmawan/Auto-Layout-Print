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
        $refs = @($selected.VgDll, "Microsoft.CSharp")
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

    private static void HideAppWindow(dynamic app) {
        try { app.Visible = false; } catch { }
        try {
            IntPtr hwnd = new IntPtr((long)app.AppWindow.Handle);
            if (hwnd != IntPtr.Zero) {
                ShowWindow(hwnd, 0); // SW_HIDE
            }
        } catch { }
    }

    private static string TryExportSvg(dynamic app, dynamic doc, string svgPath, string svgFileName, cdrExportRange range) {
        try {
            dynamic sOpt = app.CreateStructExportOptions();
            sOpt.Overwrite = true;
            sOpt.UseColorProfile = true;
            dynamic sFlt = doc.ExportEx(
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
        dynamic app = null;
        dynamic doc = null;
        List<ExportedCdrPage> results = new List<ExportedCdrPage>();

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

            doc = app.OpenDocument(inputPath, 0);
            if (!wasRunning) {
                HideAppWindow(app);
            }
            if (doc == null) {
                throw new Exception("CorelDRAW gagal membuka file .cdr.");
            }

            try { doc.Unit = cdrUnit.cdrCentimeter; } catch { }

            int pageCount = doc.Pages.Count;
            const int MAX_EXPORT_PX = 6000;

            for (int i = 1; i <= pageCount; i++) {
                dynamic page = doc.Pages[i];
                page.Activate();

                if ((int)page.Shapes.Count == 0 && pageCount > 1) {
                    continue;
                }

                double wCm = 0;
                double hCm = 0;
                double allLeft = 0;
                double allTop = 0;
                List<ExportedCdrGroup> pageGroups = new List<ExportedCdrGroup>();
                try {
                    dynamic sr = page.Shapes.All();
                    if (sr != null && (int)sr.Count > 0) {
                        wCm = (double)sr.SizeWidth;
                        hCm = (double)sr.SizeHeight;
                        allLeft = (double)sr.LeftX;
                        allTop = (double)sr.TopY;

                        int shapeCount = (int)page.Shapes.Count;
                        if (wCm > 0 && hCm > 0 && shapeCount > 1) {
                            for (int sIdx = 1; sIdx <= shapeCount && pageGroups.Count < 100; sIdx++) {
                                dynamic sh = page.Shapes[sIdx];
                                double sw = (double)sh.SizeWidth;
                                double shH = (double)sh.SizeHeight;
                                if (sw <= 0.05 || shH <= 0.05) continue;

                                double xNorm = Math.Max(0, Math.Min(1, ((double)sh.LeftX - allLeft) / wCm));
                                double yNorm = Math.Max(0, Math.Min(1, (allTop - (double)sh.TopY) / hCm));
                                double wNorm = Math.Max(0, Math.Min(1 - xNorm, sw / wCm));
                                double hNorm = Math.Max(0, Math.Min(1 - yNorm, shH / hCm));

                                // Skip full-canvas background rectangle if multiple objects exist
                                if (wNorm > 0.96 && hNorm > 0.96) continue;
                                if (wNorm * hNorm < 0.0003) continue;

                                string shName = (string)sh.Name;
                                string lbl = !string.IsNullOrWhiteSpace(shName)
                                    ? shName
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
                List<dynamic> splitShapes = new List<dynamic>();
                if (wCm > 0 && hCm > 0 && topShapeCount >= 2 && topShapeCount <= 80) {
                    for (int sIdx = 1; sIdx <= topShapeCount; sIdx++) {
                        dynamic sh = page.Shapes[sIdx];
                        double sw = (double)sh.SizeWidth;
                        double shH = (double)sh.SizeHeight;
                        if (sw < 0.3 || shH < 0.3) continue;
                        // Skip full-canvas background rectangle
                        if (sw > wCm * 0.96 && shH > hCm * 0.96) continue;
                        splitShapes.Add(sh);
                    }
                    // Sort top-to-bottom, left-to-right
                    splitShapes.Sort((a, b) => {
                        double ay = (allTop - (double)a.TopY) / Math.Max(1, hCm);
                        double by = (allTop - (double)b.TopY) / Math.Max(1, hCm);
                        int rowDiff = ((int)Math.Floor(ay * 6)) - ((int)Math.Floor(by * 6));
                        if (rowDiff != 0) return rowDiff;
                        return ((double)a.LeftX).CompareTo((double)b.LeftX);
                    });
                }

                if (splitShapes.Count >= 2) {
                    // For large sublimation jersey batches (>15 pieces), cap pixel size to 2400px (~150 DPI)
                    // so 25-60 pieces transfer & decode smoothly without hitting browser memory limits.
                    int groupMaxPx = (splitShapes.Count > 15) ? 2400 : MAX_EXPORT_PX;
                    int groupTargetDpi = (splitShapes.Count > 15) ? Math.Min(dpi, 150) : dpi;

                    for (int gIdx = 0; gIdx < splitShapes.Count; gIdx++) {
                        dynamic sh = splitShapes[gIdx];
                        // Auto-straighten any rotated design from CorelDRAW back to 0°
                        try {
                            double rotAngle = sh.RotationAngle;
                            if (Math.Abs(rotAngle) > 0.05 && Math.Abs(rotAngle - 360.0) > 0.05) {
                                sh.RotationAngle = 0;
                            }
                        } catch { }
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

                        dynamic gOpt = app.CreateStructExportOptions();
                        gOpt.ImageType = cdrImageType.cdrRGBColorImage;
                        gOpt.ResolutionX = effDpi;
                        gOpt.ResolutionY = effDpi;
                        gOpt.SizeX = 0;
                        gOpt.SizeY = 0;
                        gOpt.AntiAliasingType = cdrAntiAliasingType.cdrNormalAntiAliasing;
                        gOpt.Dithered = false;
                        gOpt.Transparent = true;
                        gOpt.UseColorProfile = true;
                        gOpt.Overwrite = true;

                        dynamic gFlt = doc.ExportEx(
                            grpOutPath,
                            cdrFilter.cdrPNG,
                            cdrExportRange.cdrSelection,
                            gOpt,
                            null
                        );
                        if (gFlt != null) {
                            gFlt.Finish();
                        }

                        FileInfo gFi = new FileInfo(grpOutPath);
                        if (gFi.Exists && gFi.Length > 8) {
                            byte[] gHdr = new byte[8];
                            using (FileStream gFs = File.OpenRead(grpOutPath)) {
                                gFs.Read(gHdr, 0, 8);
                            }
                            if (gHdr[0] == 0x89 && gHdr[1] == 0x50 && gHdr[2] == 0x4E && gHdr[3] == 0x47) {
                                string exportedGrpSvg = TryExportSvg(app, doc, grpSvgPath, grpSvgTag, cdrExportRange.cdrSelection);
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
                    }
                    continue;
                }

                // If single shape on page has a non-zero rotation angle, auto-straighten it to 0°
                if (topShapeCount == 1) {
                    try {
                        dynamic singleSh = page.Shapes[1];
                        double singleRot = (double)singleSh.RotationAngle;
                        if (Math.Abs(singleRot) > 0.05 && Math.Abs(singleRot - 360.0) > 0.05) {
                            singleSh.RotationAngle = 0;
                            wCm = (double)singleSh.SizeWidth;
                            hCm = (double)singleSh.SizeHeight;
                        }
                    } catch { }
                }

                int effectiveDpi = dpi;
                double maxCm = Math.Max(wCm, hCm);
                if (maxCm > 0) {
                    double estPx = (maxCm / 2.54) * dpi;
                    if (estPx > MAX_EXPORT_PX) {
                        effectiveDpi = Math.Max(72, (int)Math.Floor((MAX_EXPORT_PX * 2.54) / maxCm));
                    }
                }

                string fileName = (pageCount == 1) ? (safeBase + ".png") : (safeBase + "_hal" + i + ".png");
                string svgFileName = (pageCount == 1) ? (safeBase + ".svg") : (safeBase + "_hal" + i + ".svg");
                string outPath = Path.Combine(outDir, fileName);
                string svgOutPath = Path.Combine(outDir, svgFileName);

                dynamic opt = app.CreateStructExportOptions();
                opt.ImageType = cdrImageType.cdrRGBColorImage;
                opt.ResolutionX = effectiveDpi;
                opt.ResolutionY = effectiveDpi;
                opt.SizeX = 0;
                opt.SizeY = 0;
                opt.AntiAliasingType = cdrAntiAliasingType.cdrNormalAntiAliasing;
                opt.Dithered = false;
                opt.Transparent = true;
                opt.UseColorProfile = true;
                opt.Overwrite = true;

                dynamic flt = doc.ExportEx(
                    outPath,
                    cdrFilter.cdrPNG,
                    cdrExportRange.cdrCurrentPage,
                    opt,
                    null
                );
                if (flt != null) {
                    flt.Finish();
                }

                FileInfo fi = new FileInfo(outPath);
                if (fi.Exists && fi.Length > 8) {
                    byte[] hdr = new byte[8];
                    using (FileStream fs = File.OpenRead(outPath)) {
                        fs.Read(hdr, 0, 8);
                    }
                    bool isPng = hdr[0] == 0x89 && hdr[1] == 0x50 && hdr[2] == 0x4E && hdr[3] == 0x47;
                    if (!isPng) {
                        throw new Exception("CorelDRAW menghasilkan output bukan PNG valid.");
                    }
                    string exportedPageSvg = TryExportSvg(app, doc, svgOutPath, svgFileName, cdrExportRange.cdrCurrentPage);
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
        $lastError = "CorelDRAW COM error: $inner"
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
