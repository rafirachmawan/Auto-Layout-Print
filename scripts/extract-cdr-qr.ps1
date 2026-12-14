param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("scan", "render")]
    [string]$Mode,
    [Parameter(Mandatory = $true)]
    [string]$InputPath,
    [Parameter(Mandatory = $true)]
    [string]$OutDir,
    [string]$TargetsPath = ""
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $InputPath)) {
    @{ ok = $false; error = "File .cdr tidak ditemukan: $InputPath" } | ConvertTo-Json -Compress
    exit 1
}

if (-not (Test-Path $OutDir)) {
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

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
        if (-not (Test-Path $vgDll)) { continue }

        $verNum = 0
        if ($progId -match '\.(\d+)$') { $verNum = [int]$Matches[1] }
        $candidates += [PSCustomObject]@{
            ProgId = $progId
            Ver    = $verNum
            Is64   = [bool]$ls64
            VgDll  = $vgDll
        }
    } catch { }
}

$candidates = @($candidates |
    Sort-Object @{ Expression = { $_.Is64 }; Descending = $true }, @{ Expression = { $_.Ver }; Descending = $true })

if ($candidates.Count -eq 0) {
    @{ ok = $false; error = "CorelDRAW tidak ditemukan di PC ini." } | ConvertTo-Json -Compress
    exit 1
}

$selected = $candidates | Select-Object -First 1
$wasRunning = @(Get-Process -Name "CorelDRW" -ErrorAction SilentlyContinue).Count -gt 0

$csCode = @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using Corel.Interop.VGCore;

public class QrCandidateInfo {
    public int PageIndex;
    public int TopStaticId;
    public int SubStaticId;
    public string TopName;
    public string QrPng;
}

public class RenderTargetItem {
    public int PageIndex;
    public int TopStaticId;
    public int QrStaticId;
    public string OutPng;
}

public class RenderedTargetResult {
    public int PageIndex;
    public int TopStaticId;
    public string OutPng;
    public double WidthCm;
    public double HeightCm;
    public int ExportDpi;
}

public static class CorelQrHelper {
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    private static void HideAppWindow(dynamic app) {
        try { app.Visible = false; } catch { }
        try {
            IntPtr hwnd = new IntPtr((long)app.AppWindow.Handle);
            if (hwnd != IntPtr.Zero) {
                ShowWindow(hwnd, 0);
            }
        } catch { }
    }

    private static dynamic GetApp(string progId, bool wasRunning) {
        dynamic app = null;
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
        return app;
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

    private static void CollectQrCandidates(dynamic sh, int pageIdx, int topStaticId, string topName, int depth, List<dynamic> outShapes) {
        if (sh == null || depth > 5) return;
        double w = 0, h = 0;
        try {
            w = (double)sh.SizeWidth;
            h = (double)sh.SizeHeight;
        } catch { return; }

        if (w >= 0.2 && h >= 0.2 && w <= 6.5 && h <= 6.5) {
            double ratio = w / Math.Max(0.001, h);
            if (ratio >= 0.65 && ratio <= 1.5) {
                outShapes.Add(sh);
                // If this is already a small square group/bitmap, no need to recurse deeper into individual QR modules
                if (w <= 4.5 && h <= 4.5) {
                    return;
                }
            }
        }

        try {
            if ((int)sh.Type == (int)cdrShapeType.cdrGroupShape && sh.Shapes != null) {
                int c = (int)sh.Shapes.Count;
                for (int i = 1; i <= c; i++) {
                    CollectQrCandidates(sh.Shapes[i], pageIdx, topStaticId, topName, depth + 1, outShapes);
                }
            }
        } catch { }
    }

    public static QrCandidateInfo[] ScanCandidates(string progId, string inputPath, string outDir, bool wasRunning) {
        dynamic app = null;
        dynamic doc = null;
        List<QrCandidateInfo> results = new List<QrCandidateInfo>();

        try {
            app = GetApp(progId, wasRunning);
            if (app == null) throw new Exception("Gagal menginisialisasi CorelDRAW.");
            try { app.Optimization = true; } catch { }
            try { app.EventsEnabled = false; } catch { }

            doc = app.OpenDocument(inputPath, 0);
            if (!wasRunning) HideAppWindow(app);
            if (doc == null) throw new Exception("CorelDRAW gagal membuka file .cdr.");
            try { doc.Unit = cdrUnit.cdrCentimeter; } catch { }

            int pCount = (int)doc.Pages.Count;
            for (int pIdx = 1; pIdx <= pCount; pIdx++) {
                dynamic page = doc.Pages[pIdx];
                page.Activate();

                int sCount = (int)page.Shapes.Count;
                for (int sIdx = 1; sIdx <= sCount; sIdx++) {
                    dynamic topSh = page.Shapes[sIdx];
                    int topId = (int)topSh.StaticID;
                    string topName = "";
                    try { topName = (string)topSh.Name ?? ""; } catch { }

                    List<dynamic> candidates = new List<dynamic>();
                    CollectQrCandidates(topSh, pIdx, topId, topName, 0, candidates);

                    foreach (dynamic cand in candidates) {
                        int subId = (int)cand.StaticID;
                        string fileName = "qr_" + pIdx + "_" + topId + "_" + subId + ".png";
                        string pngPath = Path.Combine(outDir, fileName);

                        try {
                            doc.ClearSelection();
                            cand.CreateSelection();
                            dynamic opt = app.CreateStructExportOptions();
                            opt.Overwrite = true;
                            opt.UseColorProfile = false;
                            opt.Transparent = false;
                            opt.AntiAliasingType = cdrAntiAliasingType.cdrNoAntiAliasing;
                            opt.ImageType = cdrImageType.cdrRGBColorImage;
                            opt.SizeX = 280;
                            opt.SizeY = 280;
                            dynamic flt = doc.ExportEx(pngPath, cdrFilter.cdrPNG, cdrExportRange.cdrSelection, opt, null);
                            if (flt != null) flt.Finish();

                            if (File.Exists(pngPath) && new FileInfo(pngPath).Length > 0) {
                                results.Add(new QrCandidateInfo {
                                    PageIndex = pIdx,
                                    TopStaticId = topId,
                                    SubStaticId = subId,
                                    TopName = topName,
                                    QrPng = fileName
                                });
                            }
                        } catch { }
                    }
                }
            }
            doc.ClearSelection();
            return results.ToArray();
        } finally {
            if (doc != null) {
                try { doc.Dirty = false; } catch { }
                try { doc.Close(); } catch { }
                try { Marshal.ReleaseComObject(doc); } catch { }
            }
            if (app != null) {
                try { app.Optimization = false; } catch { }
                try { app.EventsEnabled = true; } catch { }
                if (!wasRunning) { try { app.Quit(); } catch { } }
                try { Marshal.ReleaseComObject(app); } catch { }
            }
        }
    }

    public static RenderedTargetResult[] RenderTargets(string progId, string inputPath, string outDir, RenderTargetItem[] targets, bool wasRunning) {
        dynamic app = null;
        dynamic doc = null;
        List<RenderedTargetResult> results = new List<RenderedTargetResult>();

        try {
            app = GetApp(progId, wasRunning);
            if (app == null) throw new Exception("Gagal menginisialisasi CorelDRAW.");
            try { app.Optimization = true; } catch { }
            try { app.EventsEnabled = false; } catch { }

            doc = app.OpenDocument(inputPath, 0);
            if (!wasRunning) HideAppWindow(app);
            if (doc == null) throw new Exception("CorelDRAW gagal membuka file .cdr.");
            try { doc.Unit = cdrUnit.cdrCentimeter; } catch { }

            int pCount = (int)doc.Pages.Count;
            foreach (RenderTargetItem t in targets) {
                if (t.PageIndex < 1 || t.PageIndex > pCount) continue;
                dynamic page = doc.Pages[t.PageIndex];
                page.Activate();

                dynamic topSh = FindShapeByStaticId(page, t.TopStaticId);
                if (topSh == null) continue;

                // Remove QR sub-shape in memory (document is never saved) so preview & bounding box exclude QR
                if (t.QrStaticId > 0 && t.QrStaticId != t.TopStaticId) {
                    dynamic qrSh = FindSubShapeByStaticId(topSh, t.QrStaticId, 0);
                    if (qrSh != null) {
                        try { qrSh.Delete(); } catch { }
                    }
                }

                double wCm = 0, hCm = 0;
                try {
                    wCm = (double)topSh.SizeWidth;
                    hCm = (double)topSh.SizeHeight;
                } catch { }
                if (wCm <= 0.01 || hCm <= 0.01) continue;

                int dpi = 150;
                double maxDimCm = Math.Max(wCm, hCm);
                int maxPx = 2200;
                if ((maxDimCm / 2.54) * dpi > maxPx) {
                    dpi = Math.Max(48, (int)Math.Floor((maxPx * 2.54) / maxDimCm));
                }

                int pxW = Math.Max(16, (int)Math.Round((wCm / 2.54) * dpi));
                int pxH = Math.Max(16, (int)Math.Round((hCm / 2.54) * dpi));

                string pngPath = Path.Combine(outDir, t.OutPng);
                doc.ClearSelection();
                topSh.CreateSelection();

                dynamic opt = app.CreateStructExportOptions();
                opt.Overwrite = true;
                opt.UseColorProfile = true;
                opt.Transparent = true;
                opt.AntiAliasingType = cdrAntiAliasingType.cdrNormalAntiAliasing;
                opt.ImageType = cdrImageType.cdrRGBColorImage;
                opt.ResolutionX = dpi;
                opt.ResolutionY = dpi;
                opt.SizeX = pxW;
                opt.SizeY = pxH;

                dynamic flt = doc.ExportEx(pngPath, cdrFilter.cdrPNG, cdrExportRange.cdrSelection, opt, null);
                if (flt != null) flt.Finish();

                if (File.Exists(pngPath) && new FileInfo(pngPath).Length > 0) {
                    results.Add(new RenderedTargetResult {
                        PageIndex = t.PageIndex,
                        TopStaticId = t.TopStaticId,
                        OutPng = t.OutPng,
                        WidthCm = Math.Round(wCm, 2),
                        HeightCm = Math.Round(hCm, 2),
                        ExportDpi = dpi
                    });
                }
            }

            doc.ClearSelection();
            return results.ToArray();
        } finally {
            if (doc != null) {
                try { doc.Dirty = false; } catch { }
                try { doc.Close(); } catch { }
                try { Marshal.ReleaseComObject(doc); } catch { }
            }
            if (app != null) {
                try { app.Optimization = false; } catch { }
                try { app.EventsEnabled = true; } catch { }
                if (!wasRunning) { try { app.Quit(); } catch { } }
                try { Marshal.ReleaseComObject(app); } catch { }
            }
        }
    }
}
"@

try {
    Add-Type -TypeDefinition $csCode -ReferencedAssemblies @($selected.VgDll, "Microsoft.CSharp")

    if ($Mode -eq "scan") {
        $items = [CorelQrHelper]::ScanCandidates($selected.ProgId, $InputPath, $OutDir, $wasRunning)
        @{ ok = $true; candidates = @($items) } | ConvertTo-Json -Depth 5 -Compress
    } else {
        $rawJson = if ($TargetsPath -and (Test-Path $TargetsPath)) { Get-Content -Raw -Path $TargetsPath } else { "[]" }
        $rawTargets = $rawJson | ConvertFrom-Json
        $parsedTargets = if ($rawTargets -is [System.Array]) { $rawTargets } elseif ($null -eq $rawTargets) { @() } else { @($rawTargets) }
        $targetList = New-Object System.Collections.Generic.List[RenderTargetItem]
        foreach ($pt in $parsedTargets) {
            $rt = New-Object RenderTargetItem
            $rt.PageIndex = [int]$pt.pageIndex
            $rt.TopStaticId = [int]$pt.topStaticId
            $rt.QrStaticId = if ($pt.qrStaticId) { [int]$pt.qrStaticId } else { 0 }
            $rt.OutPng = [string]$pt.outPng
            $targetList.Add($rt)
        }
        $rendered = [CorelQrHelper]::RenderTargets($selected.ProgId, $InputPath, $OutDir, $targetList.ToArray(), $wasRunning)
        @{ ok = $true; rendered = @($rendered) } | ConvertTo-Json -Depth 5 -Compress
    }
    exit 0
} catch {
    $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
    @{ ok = $false; error = "CorelDRAW QR helper error: $inner" } | ConvertTo-Json -Compress
    exit 1
}
