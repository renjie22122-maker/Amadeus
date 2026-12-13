@echo off
if exist "%~dp0.desktop-runtime\AmadeusLauncher.exe" (
    start "" "%~dp0.desktop-runtime\AmadeusLauncher.exe"
) else (
    start "" wscript.exe "%~dp0scripts\Launch-Hidden.vbs" desktop
)
exit /b
