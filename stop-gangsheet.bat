@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$conn = Get-NetTCPConnection -LocalPort 3838 -State Listen -ErrorAction SilentlyContinue; if ($conn) { Stop-Process -Id $conn.OwningProcess -Force; Write-Host 'Server Auto Gang Sheet (port 3838) dihentikan.' } else { Write-Host 'Server tidak sedang berjalan.' }"
timeout /t 2 >nul
