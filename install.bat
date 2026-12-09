@echo off
rem Apes Together Strong installer: finds DinoSystem, copies the Apes mod launcher into it and patches the game.
rem Readable PowerShell script: Apes\install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Apes\install.ps1" %*
pause
