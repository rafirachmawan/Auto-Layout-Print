param(
    [int]$Port = 3838,
    [string]$OutDir = (Join-Path $PSScriptRoot "out")
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $OutDir)) {
    exit 1
}

$outFull = [System.IO.Path]::GetFullPath($OutDir)

$mimeTypes = @{
    ".html" = "text/html; charset=utf-8"
    ".js"   = "application/javascript; charset=utf-8"
    ".mjs"  = "application/javascript; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".json" = "application/json; charset=utf-8"
    ".svg"  = "image/svg+xml"
    ".png"  = "image/png"
    ".jpg"  = "image/jpeg"
    ".jpeg" = "image/jpeg"
    ".ico"  = "image/x-icon"
    ".woff" = "font/woff"
    ".woff2"= "font/woff2"
    ".wasm" = "application/wasm"
    ".txt"  = "text/plain; charset=utf-8"
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()

try {
    while ($listener.IsListening) {
        $context = $listener.GetContext()
        $request = $context.Request
        $response = $context.Response

        try {
            $rawPath = [System.Uri]::UnescapeDataString($request.Url.AbsolutePath).TrimStart('/')
            if ([string]::IsNullOrWhiteSpace($rawPath)) {
                $rawPath = "index.html"
            }

            $relPath = $rawPath -replace '/', '\'
            $candidate = [System.IO.Path]::GetFullPath((Join-Path $outFull $relPath))

            if (-not $candidate.StartsWith($outFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                $response.StatusCode = 403
                $response.Close()
                continue
            }

            if (Test-Path $candidate -PathType Container) {
                $candidate = Join-Path $candidate "index.html"
            } elseif (-not (Test-Path $candidate -PathType Leaf)) {
                $htmlFallback = "$candidate.html"
                if (Test-Path $htmlFallback -PathType Leaf) {
                    $candidate = $htmlFallback
                } else {
                    $candidate = Join-Path $outFull "404.html"
                }
            }

            if (Test-Path $candidate -PathType Leaf) {
                $ext = [System.IO.Path]::GetExtension($candidate).ToLowerInvariant()
                $contentType = if ($mimeTypes.ContainsKey($ext)) { $mimeTypes[$ext] } else { "application/octet-stream" }
                $bytes = [System.IO.File]::ReadAllBytes($candidate)

                $response.StatusCode = if ($candidate.EndsWith("404.html") -and $rawPath -ne "404.html") { 404 } else { 200 }
                $response.ContentType = $contentType
                $response.ContentLength64 = $bytes.Length
                if ($request.HttpMethod -ne "HEAD") {
                    $response.OutputStream.Write($bytes, 0, $bytes.Length)
                }
            } else {
                $response.StatusCode = 404
            }
        } catch {
            $response.StatusCode = 500
        } finally {
            $response.Close()
        }
    }
} finally {
    $listener.Stop()
}
