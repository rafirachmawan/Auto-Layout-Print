param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("scan", "render", "tree")]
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

public class TreeNodeInfo {
    public int PageIndex;
    public int ParentStaticId;
    public int StaticId;
    public int Type;
    public string Name;
    public double WidthCm;
    public double HeightCm;
    public double Xcm;
    public double Ycm;
    public int ChildCount;
    public int Depth;
}

public static class CorelQrHelper {
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    private static void HideAppWindow(IVGApplication app) {
        try { app.Visible = false; } catch { }
        try {
            IntPtr hwnd = new IntPtr(app.AppWindow.Handle);
            if (hwnd != IntPtr.Zero) {
                ShowWindow(hwnd, 0);
            }
        } catch { }
    }

    private static IVGApplication GetApp(string progId, bool wasRunning) {
        IVGApplication app = null;
        if (wasRunning) {
            try {
                app = (IVGApplication)Marshal.GetActiveObject(progId);
            } catch {
                // Previous CorelDRW instance may still be shutting down; wait briefly before creating a new instance
                System.Threading.Thread.Sleep(1200);
                Type t = Type.GetTypeFromProgID(progId);
                app = (IVGApplication)Activator.CreateInstance(t);
                HideAppWindow(app);
            }
        } else {
            Type t = Type.GetTypeFromProgID(progId);
            app = (IVGApplication)Activator.CreateInstance(t);
            HideAppWindow(app);
        }
        return app;
    }

    private static Shape FindShapeByStaticId(Page page, int staticId) {
        if (staticId <= 0) return null;
        int count = page.Shapes.Count;
        for (int i = 1; i <= count; i++) {
            Shape sh = page.Shapes[i];
            if (sh.StaticID == staticId) return sh;
            try {
                Shape found = FindSubShapeByStaticId(sh, staticId, 0);
                if (found != null) return found;
            } catch { }
        }
        return null;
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

    private static void CollectQrCandidates(Shape sh, int pageIdx, int topStaticId, string topName, int depth, List<Shape> outShapes) {
        if (sh == null || depth > 4 || outShapes.Count >= 16) return;
        double w = 0, h = 0;
        string shName = "";
        try {
            w = sh.SizeWidth;
            h = sh.SizeHeight;
        } catch { return; }
        try { shName = (sh.Name ?? "").ToLowerInvariant(); } catch { }

        bool nameHint = shName.Contains("qr") || shName.Contains("barcode") || shName.Contains("kode");
        if (depth >= 1 && (nameHint || (w >= 0.4 && h >= 0.4 && w <= 25.0 && h <= 25.0))) {
            double ratio = w / Math.Max(0.001, h);
            if (nameHint || (ratio >= 0.80 && ratio <= 1.25)) {
                if (nameHint || sh.Type == cdrShapeType.cdrBitmapShape || sh.Type == cdrShapeType.cdrGroupShape || (sh.Type == cdrShapeType.cdrCurveShape && ratio >= 0.85 && ratio <= 1.18)) {
                    outShapes.Add(sh);
                    if (sh.Type == cdrShapeType.cdrBitmapShape) return;
                    if (sh.Type == cdrShapeType.cdrGroupShape) {
                        try { if (sh.Shapes.Count > 25) return; } catch { }
                    }
                }
            }
        }

        if (depth < 4) {
            try {
                if (sh.Type == cdrShapeType.cdrGroupShape && sh.Shapes != null) {
                    int c = sh.Shapes.Count;
                    for (int i = 1; i <= c && outShapes.Count < 16; i++) {
                        CollectQrCandidates(sh.Shapes[i], pageIdx, topStaticId, topName, depth + 1, outShapes);
                    }
                }
            } catch { }
        }
    }

    public static QrCandidateInfo[] ScanCandidates(string progId, string inputPath, string outDir, bool wasRunning) {
        IVGApplication app = null;
        IVGDocument doc = null;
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

            for (int pIdx = 1; pIdx <= doc.Pages.Count; pIdx++) {
                Page page = doc.Pages[pIdx];
                page.Activate();

                for (int sIdx = 1; sIdx <= page.Shapes.Count; sIdx++) {
                    Shape topSh = page.Shapes[sIdx];
                    int topId = topSh.StaticID;
                    string topName = "";
                    try { topName = topSh.Name ?? ""; } catch { }

                    List<Shape> candidates = new List<Shape>();
                    CollectQrCandidates(topSh, pIdx, topId, topName, 0, candidates);

                    foreach (Shape cand in candidates) {
                        int subId = cand.StaticID;
                        string fileName = "qr_" + pIdx + "_" + topId + "_" + subId + ".png";
                        string pngPath = Path.Combine(outDir, fileName);

                        try {
                            doc.ClearSelection();
                            cand.CreateSelection();
                            StructExportOptions opt = app.CreateStructExportOptions();
                            opt.Overwrite = true;
                            opt.UseColorProfile = false;
                            opt.Transparent = false;
                            opt.AntiAliasingType = cdrAntiAliasingType.cdrNoAntiAliasing;
                            opt.ImageType = cdrImageType.cdrRGBColorImage;
                            opt.SizeX = 280;
                            opt.SizeY = 280;
                            ExportFilter flt = doc.ExportEx(pngPath, cdrFilter.cdrPNG, cdrExportRange.cdrSelection, opt, null);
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

    private static void CollectTreeNodes(Shape sh, int pageIdx, int parentId, int depth, List<TreeNodeInfo> outNodes) {
        if (sh == null || depth > 10) return;
        TreeNodeInfo node = new TreeNodeInfo();
        node.PageIndex = pageIdx;
        node.ParentStaticId = parentId;
        node.Depth = depth;
        try { node.StaticId = sh.StaticID; } catch { node.StaticId = -1; }
        try { node.Type = (int)sh.Type; } catch { node.Type = -1; }
        try { node.Name = sh.Name ?? ""; } catch { node.Name = ""; }
        try {
            node.WidthCm = Math.Round(sh.SizeWidth, 2);
            node.HeightCm = Math.Round(sh.SizeHeight, 2);
            node.Xcm = Math.Round(sh.PositionX, 2);
            node.Ycm = Math.Round(sh.PositionY, 2);
        } catch { }
        int childCount = 0;
        try { if (node.Type == (int)cdrShapeType.cdrGroupShape) childCount = sh.Shapes.Count; } catch { }
        node.ChildCount = childCount;
        outNodes.Add(node);
        if (childCount > 0) {
            for (int i = 1; i <= childCount; i++) {
                try { CollectTreeNodes(sh.Shapes[i], pageIdx, node.StaticId, depth + 1, outNodes); } catch { }
            }
        }
    }

    public static TreeNodeInfo[] DumpTree(string progId, string inputPath, bool wasRunning) {
        IVGApplication app = null;
        IVGDocument doc = null;
        List<TreeNodeInfo> nodes = new List<TreeNodeInfo>();

        try {
            app = GetApp(progId, wasRunning);
            if (app == null) throw new Exception("Gagal menginisialisasi CorelDRAW.");
            try { app.Optimization = true; } catch { }
            try { app.EventsEnabled = false; } catch { }

            doc = app.OpenDocument(inputPath, 0);
            if (!wasRunning) HideAppWindow(app);
            if (doc == null) throw new Exception("CorelDRAW gagal membuka file .cdr.");
            try { doc.Unit = cdrUnit.cdrCentimeter; } catch { }

            for (int pIdx = 1; pIdx <= doc.Pages.Count; pIdx++) {
                Page page = doc.Pages[pIdx];
                page.Activate();
                for (int sIdx = 1; sIdx <= page.Shapes.Count; sIdx++) {
                    try { CollectTreeNodes(page.Shapes[sIdx], pIdx, 0, 0, nodes); } catch { }
                }
            }
            return nodes.ToArray();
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
        IVGApplication app = null;
        IVGDocument doc = null;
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

            foreach (RenderTargetItem t in targets) {
                if (t.PageIndex < 1 || t.PageIndex > doc.Pages.Count) continue;
                Page page = doc.Pages[t.PageIndex];
                page.Activate();

                Shape topSh = FindShapeByStaticId(page, t.TopStaticId);
                if (topSh == null) continue;

                // Remove QR sub-shape in memory (document is never saved) so preview & bounding box exclude QR
                if (t.QrStaticId > 0 && t.QrStaticId != t.TopStaticId) {
                    Shape qrSh = FindSubShapeByStaticId(topSh, t.QrStaticId, 0);
                    if (qrSh != null) {
                        try { qrSh.Delete(); } catch { }
                    }
                }

                double wCm = 0, hCm = 0;
                try {
                    wCm = topSh.SizeWidth;
                    hCm = topSh.SizeHeight;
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

                StructExportOptions opt = app.CreateStructExportOptions();
                opt.Overwrite = true;
                opt.UseColorProfile = true;
                opt.Transparent = true;
                opt.AntiAliasingType = cdrAntiAliasingType.cdrNormalAntiAliasing;
                opt.ImageType = cdrImageType.cdrRGBColorImage;
                opt.ResolutionX = dpi;
                opt.ResolutionY = dpi;
                opt.SizeX = pxW;
                opt.SizeY = pxH;

                ExportFilter flt = doc.ExportEx(pngPath, cdrFilter.cdrPNG, cdrExportRange.cdrSelection, opt, null);
                if (flt != null) flt.Finish();

                if (File.Exists(pngPath) && new FileInfo(pngPath).Length > 0) {
                    results.Add(new RenderedTargetResult {
                        PageIndex = t.PageIndex,
                        TopStaticId = t.TopStaticId,
                        OutPng = t.OutPng,
                        WidthCm = Math.Round(wCm, 3),
                        HeightCm = Math.Round(hCm, 3),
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

function Get-CorelIdispatchApp([string]$progId, [bool]$wasRunning) {
    if ($wasRunning) {
        try { return [Runtime.InteropServices.Marshal]::GetActiveObject($progId) } catch { }
        try { return [Runtime.InteropServices.Marshal]::GetActiveObject("CorelDRAW.Application") } catch { }
        Start-Sleep -Milliseconds 1200
    }
    try { return (New-Object -ComObject $progId) } catch { return (New-Object -ComObject "CorelDRAW.Application") }
}

function Find-ShapeIdispatch($page, [int]$staticId) {
    if ($staticId -le 0) { return $null }
    $cnt = [int]$page.Shapes.Count
    for ($i = 1; $i -le $cnt; $i++) {
        $sh = $page.Shapes.Item($i)
        if ([int]$sh.StaticID -eq $staticId) { return $sh }
    }
    return $null
}

function Find-SubShapeIdispatch($parent, [int]$staticId, [int]$depth) {
    if ($null -eq $parent -or $staticId -le 0 -or $depth -gt 8) { return $null }
    if ([int]$parent.StaticID -eq $staticId) { return $parent }
    try {
        if ([int]$parent.Type -eq 7 -and $null -ne $parent.Shapes) {
            $c = [int]$parent.Shapes.Count
            for ($i = 1; $i -le $c; $i++) {
                $sub = $parent.Shapes.Item($i)
                if ([int]$sub.StaticID -eq $staticId) { return $sub }
                $found = Find-SubShapeIdispatch $sub $staticId ($depth + 1)
                if ($null -ne $found) { return $found }
            }
        }
    } catch { }
    return $null
}

function Collect-QrCandidatesIdispatch($sh, [int]$depth, $outList) {
    if ($null -eq $sh -or $depth -gt 4 -or $outList.Count -ge 16) { return }
    $w = 0.0; $h = 0.0; $shName = ""
    try {
        $w = [double]$sh.SizeWidth
        $h = [double]$sh.SizeHeight
    } catch { return }
    try { $shName = ([string]$sh.Name).ToLowerInvariant() } catch { }

    $shType = 0
    try { $shType = [int]$sh.Type } catch { }

    $nameHint = $shName.Contains("qr") -or $shName.Contains("barcode") -or $shName.Contains("kode")
    if ($depth -ge 1 -and ($nameHint -or ($w -ge 0.4 -and $h -ge 0.4 -and $w -le 25.0 -and $h -le 25.0))) {
        $ratio = $w / [math]::Max(0.001, $h)
        if ($nameHint -or ($ratio -ge 0.80 -and $ratio -le 1.25)) {
            if ($nameHint -or $shType -eq 5 -or $shType -eq 7 -or ($shType -eq 3 -and $ratio -ge 0.85 -and $ratio -le 1.18)) {
                [void]$outList.Add($sh)
                if ($shType -eq 5) { return }
                if ($shType -eq 7) {
                    try { if ([int]$sh.Shapes.Count -gt 25) { return } } catch { }
                }
            }
        }
    }

    if ($depth -lt 4) {
        try {
            if ($shType -eq 7 -and $null -ne $sh.Shapes) {
                $c = [int]$sh.Shapes.Count
                for ($i = 1; $i -le $c -and $outList.Count -lt 16; $i++) {
                    Collect-QrCandidatesIdispatch $sh.Shapes.Item($i) ($depth + 1) $outList
                }
            }
        } catch { }
    }
}

function Invoke-QrIdispatch([string]$mode, [string]$progId, [string]$inputPath, [string]$outDir, $parsedTargets, [bool]$wasRunning) {
    $app = $null; $doc = $null
    try {
        $app = Get-CorelIdispatchApp $progId $wasRunning
        if ($null -eq $app) { throw "Gagal menginisialisasi CorelDRAW (IDispatch)." }
        if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
        try { $app.Optimization = $true } catch { }
        try { $app.EventsEnabled = $false } catch { }

        $doc = $app.OpenDocument($inputPath, 0)
        if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
        if ($null -eq $doc) { throw "CorelDRAW gagal membuka file .cdr." }
        try { $doc.Unit = 4 } catch { } # cdrCentimeter

        if ($mode -eq "scan") {
            $items = @()
            $pCount = [int]$doc.Pages.Count
            for ($pIdx = 1; $pIdx -le $pCount; $pIdx++) {
                $page = $doc.Pages.Item($pIdx)
                $page.Activate()
                $sCount = [int]$page.Shapes.Count
                for ($sIdx = 1; $sIdx -le $sCount; $sIdx++) {
                    $topSh = $page.Shapes.Item($sIdx)
                    $topId = [int]$topSh.StaticID
                    $topName = ""
                    try { $topName = [string]$topSh.Name } catch { }
                    $cands = New-Object System.Collections.ArrayList
                    Collect-QrCandidatesIdispatch $topSh 0 $cands
                    foreach ($cand in $cands) {
                        $subId = [int]$cand.StaticID
                        $fileName = "qr_${pIdx}_${topId}_${subId}.png"
                        $pngPath = Join-Path $outDir $fileName
                        try {
                            $doc.ClearSelection()
                            $cand.CreateSelection()
                            $opt = $app.CreateStructExportOptions()
                            $opt.Overwrite = $true
                            $opt.UseColorProfile = $false
                            $opt.Transparent = $false
                            $opt.AntiAliasingType = 0
                            $opt.ImageType = 4
                            $opt.SizeX = 280
                            $opt.SizeY = 280
                            $pal = $app.CreateStructPaletteOptions()
$flt = $doc.ExportEx($pngPath, 802, 2, $opt, $pal)
                            if ($null -ne $flt) { $flt.Finish() }
                            if ((Test-Path $pngPath) -and (Get-Item $pngPath).Length -gt 0) {
                                $items += [PSCustomObject]@{
                                    PageIndex   = $pIdx
                                    TopStaticId = $topId
                                    SubStaticId = $subId
                                    TopName     = $topName
                                    QrPng       = $fileName
                                }
                            }
                        } catch { }
                    }
                }
            }
            $doc.ClearSelection()
            return @{ ok = $true; candidates = @($items) }
        } else {
            $rendered = @()
            $pCount = [int]$doc.Pages.Count
            foreach ($t in $parsedTargets) {
                $pIdx = [int]$t.pageIndex
                if ($pIdx -lt 1 -or $pIdx -gt $pCount) { continue }
                $page = $doc.Pages.Item($pIdx)
                $page.Activate()
                $topId = [int]$t.topStaticId
                $qrId = if ($t.qrStaticId) { [int]$t.qrStaticId } else { 0 }
                $topSh = Find-ShapeIdispatch $page $topId
                if ($null -eq $topSh) { continue }
                if ($qrId -gt 0 -and $qrId -ne $topId) {
                    $qrSh = Find-SubShapeIdispatch $topSh $qrId 0
                    if ($null -ne $qrSh) { try { $qrSh.Delete() } catch { } }
                }
                $wCm = [double]$topSh.SizeWidth
                $hCm = [double]$topSh.SizeHeight
                if ($wCm -le 0.01 -or $hCm -le 0.01) { continue }

                $dpi = 150
                $maxDimCm = [math]::Max($wCm, $hCm)
                if (($maxDimCm / 2.54) * $dpi -gt 2200) {
                    $dpi = [math]::Max(48, [int][math]::Floor((2200 * 2.54) / $maxDimCm))
                }
                $pxW = [math]::Max(16, [int][math]::Round(($wCm / 2.54) * $dpi))
                $pxH = [math]::Max(16, [int][math]::Round(($hCm / 2.54) * $dpi))

                $pngPath = Join-Path $outDir ([string]$t.outPng)
                $doc.ClearSelection()
                $topSh.CreateSelection()
                $opt = $app.CreateStructExportOptions()
                $opt.Overwrite = $true
                $opt.UseColorProfile = $true
                $opt.Transparent = $true
                $opt.AntiAliasingType = 1
                $opt.ImageType = 4
                $opt.ResolutionX = $dpi
                $opt.ResolutionY = $dpi
                $opt.SizeX = $pxW
                $opt.SizeY = $pxH
                $pal = $app.CreateStructPaletteOptions()
$flt = $doc.ExportEx($pngPath, 802, 2, $opt, $pal)
                if ($null -ne $flt) { $flt.Finish() }
                if ((Test-Path $pngPath) -and (Get-Item $pngPath).Length -gt 0) {
                    $rendered += [PSCustomObject]@{
                        PageIndex   = $pIdx
                        TopStaticId = $topId
                        OutPng      = [string]$t.outPng
                        WidthCm     = [math]::Round($wCm, 3)
                        HeightCm    = [math]::Round($hCm, 3)
                        ExportDpi   = $dpi
                    }
                }
            }
            $doc.ClearSelection()
            return @{ ok = $true; rendered = @($rendered) }
        }
    } finally {
        if ($null -ne $doc) {
            try { $doc.Dirty = $false } catch { }
            try { $doc.Close() } catch { }
        }
        if ($null -ne $app) {
            try { $app.Optimization = $false } catch { }
            try { $app.EventsEnabled = $true } catch { }
            if (-not $wasRunning) { try { $app.Quit() } catch { } }
        }
    }
}

function Add-TreeNodesIdispatch($sh, [int]$pageIdx, [int]$parentId, [int]$depth, $list) {
    if ($null -eq $sh -or $depth -gt 10) { return }
    $sid = -1; $t = -1; $name = ""; $w = 0.0; $h = 0.0; $x = 0.0; $y = 0.0; $cc = 0
    try { $sid = [int]$sh.StaticID } catch { }
    try { $t = [int]$sh.Type } catch { }
    try { $name = [string]$sh.Name } catch { }
    try {
        $w = [math]::Round([double]$sh.SizeWidth, 2)
        $h = [math]::Round([double]$sh.SizeHeight, 2)
        $x = [math]::Round([double]$sh.PositionX, 2)
        $y = [math]::Round([double]$sh.PositionY, 2)
    } catch { }
    if ($t -eq 7) { try { $cc = [int]$sh.Shapes.Count } catch { } }
    [void]$list.Add([PSCustomObject]@{
        PageIndex = $pageIdx; ParentStaticId = $parentId; StaticId = $sid; Type = $t
        Name = $name; WidthCm = $w; HeightCm = $h; Xcm = $x; Ycm = $y
        ChildCount = $cc; Depth = $depth
    })
    if ($cc -gt 0) {
        for ($i = 1; $i -le $cc; $i++) {
            try { Add-TreeNodesIdispatch $sh.Shapes.Item($i) $pageIdx $sid ($depth + 1) $list } catch { }
        }
    }
}

function Dump-TreeIdispatch([string]$progId, [string]$inputPath, [bool]$wasRunning) {
    $app = $null; $doc = $null
    try {
        $app = Get-CorelIdispatchApp $progId $wasRunning
        if ($null -eq $app) { throw "Gagal menginisialisasi CorelDRAW (IDispatch)." }
        if (-not $wasRunning) { try { $app.Visible = $false } catch { } }
        try { $app.Optimization = $true } catch { }
        try { $app.EventsEnabled = $false } catch { }
        $doc = $app.OpenDocument($inputPath, 0)
        if ($null -eq $doc) { throw "CorelDRAW gagal membuka file .cdr." }
        try { $doc.Unit = 4 } catch { }
        $list = New-Object System.Collections.ArrayList
        $pCount = [int]$doc.Pages.Count
        for ($pIdx = 1; $pIdx -le $pCount; $pIdx++) {
            $page = $doc.Pages.Item($pIdx)
            $page.Activate()
            $sCount = [int]$page.Shapes.Count
            for ($sIdx = 1; $sIdx -le $sCount; $sIdx++) {
                Add-TreeNodesIdispatch $page.Shapes.Item($sIdx) $pIdx 0 0 $list
            }
        }
        return @{ ok = $true; nodes = @($list) }
    } finally {
        if ($null -ne $doc) { try { $doc.Dirty = $false } catch { }; try { $doc.Close() } catch { } }
        if ($null -ne $app) {
            try { $app.Optimization = $false } catch { }
            try { $app.EventsEnabled = $true } catch { }
            if (-not $wasRunning) { try { $app.Quit() } catch { } }
        }
    }
}

try {
    Add-Type -TypeDefinition $csCode -ReferencedAssemblies @($selected.VgDll)

    if ($Mode -eq "tree") {
        $nodes = [CorelQrHelper]::DumpTree($selected.ProgId, $InputPath, $wasRunning)
        @{ ok = $true; nodes = @($nodes) } | ConvertTo-Json -Depth 6 -Compress
    } elseif ($Mode -eq "scan") {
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
    if ($inner -match 'E_NOINTERFACE|TYPE_E_CANTLOADLIBRARY|Unable to cast COM object') {
        try {
            $rawJson = if ($TargetsPath -and (Test-Path $TargetsPath)) { Get-Content -Raw -Path $TargetsPath } else { "[]" }
            $rawTargets = $rawJson | ConvertFrom-Json
            $parsedTargets = if ($rawTargets -is [System.Array]) { $rawTargets } elseif ($null -eq $rawTargets) { @() } else { @($rawTargets) }
            $fbRes = if ($Mode -eq "tree") {
                Dump-TreeIdispatch $selected.ProgId $InputPath $wasRunning
            } else {
                Invoke-QrIdispatch $Mode $selected.ProgId $InputPath $OutDir $parsedTargets $wasRunning
            }
            $fbRes | ConvertTo-Json -Depth 6 -Compress
            exit 0
        } catch {
            $inner2 = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
            @{ ok = $false; error = "CorelDRAW QR helper error (IDispatch): $inner2" } | ConvertTo-Json -Compress
            exit 1
        }
    }
    @{ ok = $false; error = "CorelDRAW QR helper error: $inner" } | ConvertTo-Json -Compress
    exit 1
}
