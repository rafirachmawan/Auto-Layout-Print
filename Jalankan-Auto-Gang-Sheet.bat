@echo off
title Auto Gang Sheet Builder - Log
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-gangsheet.ps1"
if errorlevel 1 pause
