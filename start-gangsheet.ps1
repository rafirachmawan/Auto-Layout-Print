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

$serverProc = $null

if (-not (Test-PortOpen -Port $port)) {
    $serverScript = Join-Path $PSScriptRoot "static-server.ps1"
    $serverProc = Start-Process -FilePath "powershell.exe" `
        -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", "`"$serverScript`"", "-Port", "$port" `
        -WorkingDirectory $PSScriptRoot `
        -WindowStyle Hidden `
        -PassThru

    for ($i = 0; $i -lt 40; $i++) {
        if (Test-PortOpen -Port $port) {
            break
        }
        Start-Sleep -Milliseconds 150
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
        # Dedicated profile ensures the app runs in its own process so we can detect when it closes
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
