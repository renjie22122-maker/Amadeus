@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0desktop\Install-Launcher.ps1" -Shortcut
if errorlevel 1 (
    pause
    exit /b 1
)
start "" "%~dp0.desktop-runtime\AmadeusLauncher.exe" --repair
