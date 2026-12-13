param(
    [Parameter(Mandatory = $true)]
    [string]$OutDir,
    [ValidateSet("merged", "separate")]
    [string]$Mode = "merged",
    [int]$Dpi = 300
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $OutDir)) {
    $null = New-Item -ItemType Directory -Path $OutDir -Force
}

$runningCorel = @(Get-Process -Name "CorelDRW" -ErrorAction SilentlyContinue)
if ($runningCorel.Count -eq 0) {
    @{ ok = $false; error = "CorelDRAW belum terbuka. Buka desain di CorelDRAW lalu seleksi objek yang ingin dicetak." } | ConvertTo-Json -Compress
    exit 1
}

# Discover installed CorelDRAW ProgIDs + VGCore Interop DLL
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
    @{ ok = $false; error = "CorelDRAW Interop tidak ditemukan di PC ini." } | ConvertTo-Json -Compress
    exit 1
}

$selected = $candidates | Select-Object -First 1
$refs = @($selected.VgDll)
if ($selected.CdDll) { $refs += $selected.CdDll }

$csCode = @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using Corel.Interop.VGCore;

public class ExportedSelectionItem {
    public string FileName;
    public string SvgFileName;
    public double WidthCm;
    public double HeightCm;
    public int ExportDpi;
}

public class SelectionExportResult {
    public string DocName;
    public ExportedSelectionItem[] Items;
}

public static class CorelSelectionExporter {
    private static string Sanitize(string s) {
        if (string.IsNullOrWhiteSpace(s)) return "corel_seleksi";
        string cleaned = Regex.Replace(s, @"[^a-zA-Z0-9._-]+", "_").Trim('_');
        return string.IsNullOrWhiteSpace(cleaned) ? "corel_seleksi" : cleaned;
    }

    private static int ComputeEffectiveDpi(double wCm, double hCm, int targetDpi) {
        const int MAX_EXPORT_PX = 6000;
        double maxCm = Math.Max(wCm, hCm);
        if (maxCm <= 0) return targetDpi;
        double estPx = (maxCm / 2.54) * targetDpi;
        if (estPx > MAX_EXPORT_PX) {
            return Math.Max(72, (int)Math.Floor((MAX_EXPORT_PX * 2.54) / maxCm));
        }
        return targetDpi;
    }

    private static void ExportCurrentSelection(IVGApplication app, IVGDocument doc, string outPath, int dpi) {
        StructExportOptions opt = app.CreateStructExportOptions();
        opt.ImageType = cdrImageType.cdrRGBColorImage;
        opt.ResolutionX = dpi;
        opt.ResolutionY = dpi;
        opt.SizeX = 0;
        opt.SizeY = 0;
        opt.AntiAliasingType = cdrAntiAliasingType.cdrNormalAntiAliasing;
        opt.Dithered = false;
        opt.Transparent = true;
        opt.UseColorProfile = true;
        opt.Overwrite = true;

        ExportFilter flt = doc.ExportEx(
            outPath,
            cdrFilter.cdrPNG,
            cdrExportRange.cdrSelection,
            opt,
            null
        );
        if (flt != null) {
            flt.Finish();
        }

        FileInfo fi = new FileInfo(outPath);
        if (!fi.Exists || fi.Length <= 8) {
            throw new Exception("Gagal mengekspor seleksi dari CorelDRAW.");
        }
        byte[] hdr = new byte[8];
        using (FileStream fs = File.OpenRead(outPath)) {
            fs.Read(hdr, 0, 8);
        }
        if (!(hdr[0] == 0x89 && hdr[1] == 0x50 && hdr[2] == 0x4E && hdr[3] == 0x47)) {
            throw new Exception("Output ekspor CorelDRAW bukan PNG valid.");
        }
    }

    private static string TryExportCurrentSelectionSvg(IVGApplication app, IVGDocument doc, string svgPath, string svgFileName) {
        try {
            StructExportOptions opt = app.CreateStructExportOptions();
            opt.Overwrite = true;
            ExportFilter flt = doc.ExportEx(
                svgPath,
                cdrFilter.cdrSVG,
                cdrExportRange.cdrSelection,
                opt,
                null
            );
            if (flt != null) {
                flt.Finish();
            }
            FileInfo fi = new FileInfo(svgPath);
            if (fi.Exists && fi.Length > 20) {
                return svgFileName;
            }
        } catch { }
        return null;
    }

    public static SelectionExportResult Export(string progId, string outDir, string mode, int dpi) {
        IVGApplication app = null;
        IVGDocument doc = null;
        cdrUnit origUnit = cdrUnit.cdrMillimeter;
        bool unitChanged = false;
        ShapeRange origSelection = null;

        try {
            try {
                app = (IVGApplication)Marshal.GetActiveObject(progId);
            } catch {
                Type t = Type.GetTypeFromProgID(progId);
                app = (IVGApplication)Activator.CreateInstance(t);
            }
            if (app == null) {
                throw new Exception("Tidak bisa terhubung ke CorelDRAW yang sedang aktif.");
            }

            doc = app.ActiveDocument;
            if (doc == null) {
                throw new Exception("Tidak ada dokumen yang sedang aktif di CorelDRAW.");
            }

            ShapeRange sel = doc.SelectionRange;
            if (sel == null || sel.Count == 0) {
                throw new Exception("Belum ada objek yang dipilih di CorelDRAW. Silakan blok/seleksi objek yang mau dicetak dulu.");
            }

            origSelection = sel;
            try {
                origUnit = doc.Unit;
                doc.Unit = cdrUnit.cdrCentimeter;
                unitChanged = true;
            } catch { }

            string rawDocName = Path.GetFileNameWithoutExtension(doc.Name ?? "corel_seleksi");
            string safeBase = Sanitize(rawDocName);
            List<ExportedSelectionItem> items = new List<ExportedSelectionItem>();

            if (mode == "separate" && sel.Count > 1) {
                List<Shape> shapes = new List<Shape>();
                for (int i = 1; i <= sel.Count; i++) {
                    shapes.Add(sel[i]);
                }

                for (int i = 0; i < shapes.Count; i++) {
                    Shape sh = shapes[i];
                    double origRot = 0;
                    bool rotReset = false;
                    try {
                        origRot = sh.RotationAngle;
                        if (Math.Abs(origRot) > 0.05 && Math.Abs(origRot - 360.0) > 0.05) {
                            sh.RotationAngle = 0;
                            rotReset = true;
                        }
                    } catch { }

                    try {
                        sh.CreateSelection();

                        double wCm = sh.SizeWidth;
                        double hCm = sh.SizeHeight;
                        if (wCm <= 0.01 || hCm <= 0.01) continue;

                        int effDpi = ComputeEffectiveDpi(wCm, hCm, dpi);
                        string shapeName = !string.IsNullOrWhiteSpace(sh.Name) ? Sanitize(sh.Name) : ("obj" + (i + 1));
                        string fileName = safeBase + "_" + shapeName + ".png";
                        string svgName = safeBase + "_" + shapeName + ".svg";
                        string outPath = Path.Combine(outDir, fileName);
                        string svgPath = Path.Combine(outDir, svgName);

                        ExportCurrentSelection(app, doc, outPath, effDpi);
                        string exportedSvg = TryExportCurrentSelectionSvg(app, doc, svgPath, svgName);
                        items.Add(new ExportedSelectionItem {
                            FileName = fileName,
                            SvgFileName = exportedSvg,
                            WidthCm = Math.Round(wCm, 2),
                            HeightCm = Math.Round(hCm, 2),
                            ExportDpi = effDpi
                        });
                    } finally {
                        if (rotReset) {
                            try { sh.RotationAngle = origRot; } catch { }
                        }
                    }
                }

                // Restore original user selection
                try { origSelection.CreateSelection(); } catch { }
            } else {
                double origRot = 0;
                bool rotReset = false;
                Shape singleSel = (sel.Count == 1) ? sel[1] : null;
                if (singleSel != null) {
                    try {
                        origRot = singleSel.RotationAngle;
                        if (Math.Abs(origRot) > 0.05 && Math.Abs(origRot - 360.0) > 0.05) {
                            singleSel.RotationAngle = 0;
                            rotReset = true;
                        }
                    } catch { }
                }
                try {
                    double wCm = (singleSel != null) ? singleSel.SizeWidth : sel.SizeWidth;
                    double hCm = (singleSel != null) ? singleSel.SizeHeight : sel.SizeHeight;
                    int effDpi = ComputeEffectiveDpi(wCm, hCm, dpi);
                    string fileName = safeBase + "_seleksi.png";
                    string svgName = safeBase + "_seleksi.svg";
                    string outPath = Path.Combine(outDir, fileName);
                    string svgPath = Path.Combine(outDir, svgName);

                    ExportCurrentSelection(app, doc, outPath, effDpi);
                    string exportedSvg = TryExportCurrentSelectionSvg(app, doc, svgPath, svgName);
                    items.Add(new ExportedSelectionItem {
                        FileName = fileName,
                        SvgFileName = exportedSvg,
                        WidthCm = Math.Round(wCm, 2),
                        HeightCm = Math.Round(hCm, 2),
                        ExportDpi = effDpi
                    });
                } finally {
                    if (rotReset && singleSel != null) {
                        try { singleSel.RotationAngle = origRot; } catch { }
                    }
                }
            }

            if (items.Count == 0) {
                throw new Exception("Tidak ada objek valid yang bisa diekspor dari seleksi CorelDRAW.");
            }

            return new SelectionExportResult {
                DocName = doc.Name ?? safeBase,
                Items = items.ToArray()
            };
        } finally {
            if (doc != null && unitChanged) {
                try { doc.Unit = origUnit; } catch { }
            }
            if (doc != null) {
                try { Marshal.ReleaseComObject(doc); } catch { }
            }
            if (app != null) {
                try { Marshal.ReleaseComObject(app); } catch { }
            }
        }
    }
}
"@

try {
    Add-Type -TypeDefinition $csCode -ReferencedAssemblies $refs
    $res = [CorelSelectionExporter]::Export($selected.ProgId, $OutDir, $Mode, $Dpi)

    $files = @()
    foreach ($it in $res.Items) {
        $files += @{
            fileName  = $it.FileName
            path      = (Join-Path $OutDir $it.FileName)
            svgPath   = if ($it.SvgFileName) { Join-Path $OutDir $it.SvgFileName } else { $null }
            widthCm   = $it.WidthCm
            heightCm  = $it.HeightCm
            exportDpi = $it.ExportDpi
        }
    }

    @{
        ok      = $true
        engine  = "CorelDRAW ($($selected.ProgId))"
        docName = $res.DocName
        files   = $files
    } | ConvertTo-Json -Depth 4 -Compress
    exit 0
} catch {
    $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
    @{
        ok    = $false
        error = $inner
    } | ConvertTo-Json -Compress
    exit 1
}
