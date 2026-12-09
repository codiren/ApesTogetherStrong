@echo off
rem Apes Mod Launcher for DinoSystem - runs Apes\apes.ps1 (readable PowerShell script, no install needed).
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "Apes\apes.ps1" %*
if errorlevel 1 pause
