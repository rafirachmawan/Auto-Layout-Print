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

function Ensure-AppShortcuts {
    if (-not (Test-Path $standaloneServer)) { return }
    try {
        $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
        if (-not (Test-Path $psExe)) { $psExe = "powershell.exe" }
        $scriptFile = Join-Path $PSScriptRoot "start-gangsheet.ps1"
        $iconFile = Join-Path $PSScriptRoot "app.ico"
        $iconLoc = if (Test-Path $iconFile) { "$iconFile,0" } else { "$psExe,0" }
        $argsStr = "-NoProfile -ExecutionPolicy Bypass -File `"$scriptFile`""

        $targets = @()
        $desktopDir = [Environment]::GetFolderPath("Desktop")
        if ($desktopDir) {
            $targets += (Join-Path $desktopDir "Auto Gang Sheet Builder.lnk")
        }
        $programsDir = [Environment]::GetFolderPath("Programs")
        if ($programsDir) {
            $targets += (Join-Path $programsDir "Auto Gang Sheet Builder.lnk")
        }

        if ($targets.Count -eq 0) { return }
        $wsh = New-Object -ComObject WScript.Shell
        foreach ($lnkPath in $targets) {
            $parentDir = Split-Path -Parent $lnkPath
            if (-not (Test-Path $parentDir)) {
                $null = New-Item -ItemType Directory -Path $parentDir -Force
            }
            $needsUpdate = $true
            if (Test-Path $lnkPath) {
                try {
                    $existing = $wsh.CreateShortcut($lnkPath)
                    if ($existing.TargetPath -eq $psExe -and $existing.Arguments -eq $argsStr -and $existing.WorkingDirectory -eq $PSScriptRoot -and $existing.IconLocation -eq $iconLoc) {
                        $needsUpdate = $false
                    }
                } catch {
                    $needsUpdate = $true
                }
            }
            if ($needsUpdate) {
                $sc = $wsh.CreateShortcut($lnkPath)
                $sc.TargetPath = $psExe
                $sc.Arguments = $argsStr
                $sc.WorkingDirectory = $PSScriptRoot
                $sc.Description = "Auto Gang Sheet Builder"
                $sc.WindowStyle = 1
                $sc.IconLocation = $iconLoc
                $sc.Save()
            }
        }
    } catch {
        # Ignore shortcut errors so app launch is never blocked
    }
}

Ensure-AppShortcuts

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
$logOut = Join-Path $PSScriptRoot "server.log"
$logErr = Join-Path $PSScriptRoot "server-error.log"

if (Test-PortOpen -Port $port) {
    try {
        $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($conn -and $conn.OwningProcess -gt 0) {
            $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $($conn.OwningProcess)" -ErrorAction SilentlyContinue
            if ($procInfo -and $procInfo.CommandLine -match 'server\.js|AutoGangSheet|Auto-Gang-Sheet') {
                Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
                Start-Sleep -Milliseconds 400
            }
        }
    } catch { }
}

if (-not (Test-PortOpen -Port $port)) {
    $env:PORT = "$port"
    $env:HOSTNAME = "127.0.0.1"

    Write-Host "============================================" -ForegroundColor Cyan
    Write-Host "  Auto Gang Sheet Builder - Server Log" -ForegroundColor Cyan
    Write-Host "  URL: $url" -ForegroundColor Green
    Write-Host "============================================" -ForegroundColor Cyan
    Write-Host "Menyalakan server..."

    $serverProc = Start-Process -FilePath $nodeExe `
        -ArgumentList $serverArgs `
        -WorkingDirectory $PSScriptRoot `
        -NoNewWindow `
        -PassThru

    for ($i = 0; $i -lt 60; $i++) {
        if (Test-PortOpen -Port $port) {
            break
        }
        Start-Sleep -Milliseconds 250
    }
    Write-Host "Server aktif di $url (biarkan jendela ini terbuka untuk melihat log)." -ForegroundColor Green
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

$shouldStopServer = $false
try {
    if ($browser) {
        $profileDir = Join-Path $env:LOCALAPPDATA "AutoGangSheetProfile"
        $launchAt = Get-Date
        $browserProc = Start-Process -FilePath $browser `
            -ArgumentList "--app=$url", "--user-data-dir=`"$profileDir`"", "--no-first-run", "--no-default-browser-check" `
            -PassThru
        if ($browserProc) {
            $browserProc.WaitForExit()
            if (((Get-Date) - $launchAt).TotalSeconds -ge 3) {
                $shouldStopServer = $true
            }
        }
    } else {
        Start-Process $url
    }
} finally {
    if ($shouldStopServer -and $serverProc -and -not $serverProc.HasExited) {
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
}
