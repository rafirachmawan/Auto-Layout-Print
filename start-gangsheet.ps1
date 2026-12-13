$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

$port = 3838
$url = "http://localhost:$port"

function Test-PortOpen {
    param([int]$Port)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
        $wait = $async.AsyncWaitHandle.WaitOne(200, $false)
        if ($wait -and $client.Connected) {
            $client.EndConnect($async)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

$localNode = Join-Path $PSScriptRoot "node.exe"
$nodeExe = if (Test-Path $localNode) {
    $localNode
} else {
    $cmd = Get-Command "node.exe" -ErrorAction SilentlyContinue
    if ($cmd) { $cmd.Source } else { $null }
}

if (-not $nodeExe) {
    # Auto-download portable node.exe (Windows x64) if missing
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $nodeUrl = "https://nodejs.org/dist/v22.14.0/win-x64/node.exe"
        Invoke-WebRequest -Uri $nodeUrl -OutFile $localNode -UseBasicParsing
        if (Test-Path $localNode) {
            $nodeExe = $localNode
        }
    } catch {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show(
            "node.exe tidak ditemukan dan gagal mengunduh otomatis. Pastikan koneksi internet aktif atau salin node.exe ke folder ini.",
            "Auto Gang Sheet Builder",
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Error
        ) | Out-Null
        exit 1
    }
}

$standaloneServer = Join-Path $PSScriptRoot "server.js"
$nextBin = Join-Path $PSScriptRoot "node_modules\next\dist\bin\next"
$buildId = Join-Path $PSScriptRoot ".next\BUILD_ID"

$serverArgs = $null
if (Test-Path $standaloneServer) {
    $serverArgs = "`"$standaloneServer`""
} elseif ((Test-Path $nextBin) -and (Test-Path $buildId)) {
    $serverArgs = "`"$nextBin`" start -p $port"
} else {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show(
        "File aplikasi (server.js / .next) tidak ditemukan. Jalankan npm run build terlebih dahulu.",
        "Auto Gang Sheet Builder",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
    exit 1
}

$serverProc = $null

if (-not (Test-PortOpen -Port $port)) {
    $env:PORT = "$port"
    $env:HOSTNAME = "127.0.0.1"

    $serverProc = Start-Process -FilePath $nodeExe `
        -ArgumentList $serverArgs `
        -WorkingDirectory $PSScriptRoot `
        -WindowStyle Hidden `
        -PassThru

    for ($i = 0; $i -lt 60; $i++) {
        if (Test-PortOpen -Port $port) {
            break
        }
        Start-Sleep -Milliseconds 250
    }
}

$edgePaths = @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
)
$chromePaths = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
)

$browser = ($chromePaths + $edgePaths) | Where-Object { Test-Path $_ } | Select-Object -First 1

try {
    if ($browser) {
        $profileDir = Join-Path $env:LOCALAPPDATA "AutoGangSheetProfile"
        $browserProc = Start-Process -FilePath $browser `
            -ArgumentList "--app=$url", "--user-data-dir=`"$profileDir`"", "--no-first-run", "--no-default-browser-check" `
            -PassThru
        if ($browserProc) {
            $browserProc.WaitForExit()
        }
    } else {
        Start-Process $url
    }
} finally {
    if ($serverProc -and -not $serverProc.HasExited) {
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
}
