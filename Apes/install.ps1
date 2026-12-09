#requires -Version 5.1
<#
  Apes Together Strong - installer (run by install.bat in the downloaded folder)
  1. finds DinoSystem: every Steam library (Steam's libraryfolders.vdf), else asks you to pick DinoSystem.exe
  2. copies "Apes" + "Apes Mod Launcher.bat" into the game folder (keeps your backup, settings and other mods)
  3. patches the game (Apes\apes.ps1 -Build). Then just start DinoSystem from Steam.
#>
param([string]$GameDir, [switch]$Elevated)

$ErrorActionPreference = 'Stop'
trap {
    Write-Host "Error: $($_.Exception.Message)" -ForegroundColor Red
    if ($Elevated) { Read-Host 'Press Enter to close' | Out-Null }
    exit 1
}
$Src = Split-Path $PSScriptRoot -Parent   # the downloaded folder (has install.bat, Apes\, Apes Mod Launcher.bat)

function Test-GameDir([string]$dir) { $dir -and (Test-Path (Join-Path $dir 'DinoSystem.exe')) -and (Test-Path (Join-Path $dir 'www\assets.dat')) }

function Find-SteamGame {
    $steamRoots = @()
    foreach ($key in 'HKCU:\Software\Valve\Steam', 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam', 'HKLM:\SOFTWARE\Valve\Steam') {
        $p = Get-ItemProperty $key -ErrorAction SilentlyContinue
        if ($p.SteamPath) { $steamRoots += $p.SteamPath }
        if ($p.InstallPath) { $steamRoots += $p.InstallPath }
    }
    $steamRoots += "${env:ProgramFiles(x86)}\Steam", "$env:ProgramFiles\Steam"
    $libraries = @()
    foreach ($root in $steamRoots | Select-Object -Unique) {
        $root = $root -replace '/', '\'
        $libraries += $root
        $vdf = Join-Path $root 'steamapps\libraryfolders.vdf'
        if (Test-Path $vdf) {
            foreach ($m in [regex]::Matches((Get-Content $vdf -Raw), '"path"\s+"([^"]+)"')) { $libraries += $m.Groups[1].Value -replace '\\\\', '\' }
        }
    }
    foreach ($lib in $libraries | Select-Object -Unique) {
        $dir = Join-Path $lib 'steamapps\common\DinoSystem'
        if (Test-GameDir $dir) { return (Resolve-Path $dir).Path }
    }
    $null
}

function Ask-GameDir {
    Write-Host "Couldn't find DinoSystem in your Steam libraries. Pick DinoSystem.exe in the window that opens..." -ForegroundColor Yellow
    try {
        Add-Type -AssemblyName System.Windows.Forms
        $dlg = New-Object System.Windows.Forms.OpenFileDialog
        $dlg.Title = 'Where is DinoSystem.exe?'
        $dlg.Filter = 'DinoSystem.exe|DinoSystem.exe|Programs (*.exe)|*.exe'
        $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
        if ($dlg.ShowDialog($owner) -eq 'OK') { return Split-Path $dlg.FileName -Parent }
    } catch {
        return (Read-Host 'Type the folder that has DinoSystem.exe in it').Trim('"', ' ')
    }
    $null
}

Write-Host ''
Write-Host '  Apes Together Strong - installer' -ForegroundColor Yellow
Write-Host ''

if (-not (Test-GameDir $GameDir)) {
    $GameDir = Find-SteamGame
    if ($GameDir) { Write-Host "Found DinoSystem: $GameDir" -ForegroundColor Green }
    else {
        $GameDir = Ask-GameDir
        if (-not (Test-GameDir $GameDir)) { throw "That isn't the DinoSystem folder (no DinoSystem.exe + www\assets.dat in '$GameDir'). Nothing was changed." }
    }
}

if (Get-Process -Name 'DinoSystem' -ErrorAction SilentlyContinue) {
    Write-Host 'DinoSystem is running - close the game, then press Enter.' -ForegroundColor Yellow
    Read-Host | Out-Null
    if (Get-Process -Name 'DinoSystem' -ErrorAction SilentlyContinue) { throw 'DinoSystem is still running. Close it and run install.bat again.' }
}

# Game folders under Program Files may need admin rights to write: re-run elevated if so.
$probe = Join-Path $GameDir '.apes-write-test'
try { [System.IO.File]::WriteAllText($probe, 'x'); Remove-Item $probe -Force }
catch {
    Write-Host 'Windows needs administrator permission to change the game folder - click Yes in the next window.' -ForegroundColor Yellow
    $p = Start-Process powershell -Verb RunAs -Wait -PassThru -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-GameDir', "`"$GameDir`"", '-Elevated')
    exit $p.ExitCode
}

$same = (Resolve-Path $Src).Path.TrimEnd('\') -eq (Resolve-Path $GameDir).Path.TrimEnd('\')
if (-not $same) {
    Write-Host 'Copying the Apes mod launcher into the game folder...'
    $dst = Join-Path $GameDir 'Apes'
    New-Item -ItemType Directory -Force $dst | Out-Null
    # Merge: keeps Apes\backup (the untouched game copy), Apes\config.json and any other mods already there.
    Copy-Item (Join-Path $Src 'Apes\*') $dst -Recurse -Force
    Copy-Item (Join-Path $Src 'Apes Mod Launcher.bat') $GameDir -Force
    # Downloaded ZIPs mark every file as "from the internet"; clear that on the copies.
    Get-ChildItem $dst -Recurse -File | Unblock-File
    Unblock-File (Join-Path $GameDir 'Apes Mod Launcher.bat')
}

Write-Host 'Patching the game...'
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $GameDir 'Apes\apes.ps1') -Build
if ($LASTEXITCODE) { throw 'Patching failed (see the message above).' }

Write-Host ''
Write-Host '  Done! Start DinoSystem from Steam and click Multiplayer in the main menu.' -ForegroundColor Green
Write-Host '  After a DinoSystem update, run install.bat (or "Apes Mod Launcher.bat" in the game folder) again.' -ForegroundColor DarkGray
Write-Host ''
if ($Elevated) { Read-Host 'Press Enter to close' | Out-Null }
