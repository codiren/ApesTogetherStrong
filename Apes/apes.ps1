#requires -Version 5.1
<#
  Apes Mod Launcher for DinoSystem
  ---------------------------------
  Patches YOUR copy of the game on YOUR computer: it keeps an untouched backup of
  www\assets.dat, then rebuilds assets.dat from that backup + the in-game loader.
  The loader reads Apes\mods\ and Apes\config.json from disk every time the game starts, so
  adding, editing or toggling mods needs no rebuild - only a game update or a loader update does.
  (A snapshot of the enabled mods is baked in too, used if the disk can't be read - e.g. a game installed under
  Program Files, the default Steam library. Play rebuilds when that snapshot is out of date.)
  No game files are shipped with Apes or with mods.

  Usage (normally via "Apes Mod Launcher.bat"):
    apes.ps1            interactive menu
    apes.ps1 -Play      install/update the loader if needed and start the game
    apes.ps1 -Build     (re)install the loader now
    apes.ps1 -Restore   put the original (unmodded) game back
#>
param([switch]$Play, [switch]$Build, [switch]$Restore)

$ErrorActionPreference = 'Stop'
$ApesVersion = '0.2.0'

$ApesDir     = $PSScriptRoot
$GameDir     = Split-Path $ApesDir -Parent
$GameExe     = Join-Path $GameDir 'DinoSystem.exe'
$Assets      = Join-Path $GameDir 'www\assets.dat'
$PackageJson = Join-Path $GameDir 'package.json'
$BackupDir   = Join-Path $ApesDir 'backup'
$Backup      = Join-Path $BackupDir 'assets.dat'
$BackupInfo  = Join-Path $BackupDir 'backup.json'
$PackageBackup = Join-Path $BackupDir 'package.json'
$ModsDir     = Join-Path $ApesDir 'mods'
$ConfigFile  = Join-Path $ApesDir 'config.json'
$LoaderFile  = Join-Path $ApesDir 'loader\apes-loader.js'
$EarlyFile   = Join-Path $ApesDir 'loader\apes-early.js'

$LoaderName  = 'apes/apes-loader.js'   # marker: a bundle containing this file is patched
$EntryTag    = '<script src="scripts/main.js" type="module"></script>'
$LoaderTag   = '<script src="apes/apes-loader.js" type="module"></script>'
$EarlyName   = 'apes/apes-early.js'    # classic script that must run before the game's scripts
$EarlyTag    = '<script src="apes/apes-early.js"></script>'
$Utf8        = New-Object System.Text.UTF8Encoding $false
$Ascii       = [System.Text.Encoding]::ASCII

# ---------------------------------------------------------------- bundle format
# Construct 3 WebView2 asset bundle (big-endian):
#   "c3ab" u64 | "fdir" u64 dirLen | u32 count, count x {u64 0, u64 offset, u64 size, u64 size, u8 flag, u32 nameLen, name}
#   | "blob" u64 blobLen | file data (offsets are relative to the start of the data)

function Read-Exact($stream, [int]$count) {
    $buf = New-Object byte[] $count; $got = 0
    while ($got -lt $count) {
        $n = $stream.Read($buf, $got, $count - $got)
        if ($n -le 0) { throw 'Unexpected end of file.' }
        $got += $n
    }
    , $buf
}

function Get-BE([byte[]]$b, [int]$pos, [int]$len) {
    [long]$v = 0
    for ($i = 0; $i -lt $len; $i++) { $v = ($v -shl 8) -bor $b[$pos + $i] }
    $v
}

function Write-BE($stream, [long]$value, [int]$len) {
    $b = New-Object byte[] $len
    for ($i = $len - 1; $i -ge 0; $i--) { $b[$i] = [byte]($value -band 0xff); $value = $value -shr 8 }
    $stream.Write($b, 0, $len)
}

function Read-BundleDir([string]$path) {
    $fs = [System.IO.File]::OpenRead($path)
    try {
        $head = Read-Exact $fs 0x1c
        if ($Ascii.GetString($head, 0, 4) -ne 'c3ab' -or $Ascii.GetString($head, 0x10, 4) -ne 'fdir') {
            throw "$path is not a Construct asset bundle."
        }
        [long]$dirLen = Get-BE $head 0x14 8
        $d = Read-Exact $fs ([int]$dirLen + 12)            # directory + "blob" tag + blob length
        $count = Get-BE $d 0 4; $p = 4
        $entries = New-Object System.Collections.Generic.List[object]
        for ($i = 0; $i -lt $count; $i++) {
            $nameLen = [int](Get-BE $d ($p + 33) 4)
            $entries.Add([pscustomobject]@{
                Name   = $Utf8.GetString($d, $p + 37, $nameLen)
                Offset = (Get-BE $d ($p + 8) 8)
                Size   = (Get-BE $d ($p + 16) 8)
                Flag   = $d[$p + 32]
            })
            $p += 37 + $nameLen
        }
        if ($p -ne $dirLen -or $Ascii.GetString($d, $p, 4) -ne 'blob') { throw "Unexpected layout in $path." }
        [long]$dataStart = 0x1c + $dirLen + 12
        foreach ($e in $entries) { $e.Offset += $dataStart }
        [pscustomobject]@{ Path = $path; Header = [byte[]]$head[0..15]; Entries = $entries }
    } finally { $fs.Dispose() }
}

function Read-BundleFile($bundle, [string]$name) {
    $e = $bundle.Entries | Where-Object { $_.Name -eq $name } | Select-Object -First 1
    if (-not $e) { throw "$name not found in $($bundle.Path)." }
    $fs = [System.IO.File]::OpenRead($bundle.Path)
    try { $fs.Position = $e.Offset; , (Read-Exact $fs ([int]$e.Size)) } finally { $fs.Dispose() }
}

# Writes a new bundle: every file of $bundle (with $replace[name] swapped in) followed by $extra files.
function Write-Bundle($bundle, [hashtable]$replace, $extra, [string]$outPath) {
    $items = New-Object System.Collections.Generic.List[object]
    foreach ($e in $bundle.Entries) {
        if ($replace.ContainsKey($e.Name)) { $data = $replace[$e.Name]; $items.Add([pscustomobject]@{ Name = $e.Name; Flag = $e.Flag; Data = $data; Size = [long]$data.Length; Src = -1 }) }
        else { $items.Add([pscustomobject]@{ Name = $e.Name; Flag = $e.Flag; Data = $null; Size = $e.Size; Src = $e.Offset }) }
    }
    foreach ($x in $extra) { $items.Add([pscustomobject]@{ Name = $x.Name; Flag = 0; Data = $x.Data; Size = [long]$x.Data.Length; Src = -1 }) }

    $dir = New-Object System.IO.MemoryStream
    Write-BE $dir $items.Count 4
    [long]$offset = 0
    foreach ($it in $items) {
        $nb = $Utf8.GetBytes($it.Name)
        Write-BE $dir 0 8; Write-BE $dir $offset 8; Write-BE $dir $it.Size 8; Write-BE $dir $it.Size 8
        $dir.WriteByte($it.Flag); Write-BE $dir $nb.Length 4; $dir.Write($nb, 0, $nb.Length)
        $offset += $it.Size
    }

    $in = [System.IO.File]::OpenRead($bundle.Path)
    $out = [System.IO.File]::Create($outPath)
    try {
        $out.Write($bundle.Header, 0, 16)
        $out.Write($Ascii.GetBytes('fdir'), 0, 4); Write-BE $out $dir.Length 8; $dir.WriteTo($out)
        $out.Write($Ascii.GetBytes('blob'), 0, 4); Write-BE $out $offset 8
        $buf = New-Object byte[] (1MB)
        foreach ($it in $items) {
            if ($null -ne $it.Data) { $out.Write($it.Data, 0, $it.Data.Length); continue }
            $in.Position = $it.Src; [long]$left = $it.Size
            while ($left -gt 0) {
                $n = $in.Read($buf, 0, [int][Math]::Min($buf.Length, $left))
                if ($n -le 0) { throw 'Unexpected end of the backup bundle.' }
                $out.Write($buf, 0, $n); $left -= $n
            }
        }
    } finally { $in.Dispose(); $out.Dispose() }
}

# ---------------------------------------------------------------- game / backup

function Get-GameVersion { (Get-Content $PackageJson -Raw -Encoding UTF8 | ConvertFrom-Json).'project-details'.version }

function Assert-GameClosed {
    if (Get-Process -Name 'DinoSystem' -ErrorAction SilentlyContinue) { throw 'DinoSystem is running - close the game first.' }
}

function Test-Patched { [bool]((Read-BundleDir $Assets).Entries | Where-Object { $_.Name -eq $LoaderName }) }

# Returns the untouched game bundle. A vanilla assets.dat (first run, after Restore, or after a
# game update) always becomes the new backup, so a game update never gets rolled back.
function Get-VanillaBundle {
    $gameVersion = Get-GameVersion
    if (-not (Test-Patched)) {
        New-Item -ItemType Directory -Force $BackupDir | Out-Null
        Copy-Item $Assets $Backup -Force
        $info = [ordered]@{ gameVersion = $gameVersion; size = (Get-Item $Backup).Length; date = (Get-Date).ToString('s') }
        [System.IO.File]::WriteAllText($BackupInfo, ($info | ConvertTo-Json), $Utf8)
    } elseif (-not (Test-Path $Backup)) {
        throw "assets.dat is modded but the Apes backup is missing. Reinstall the game (or verify files) and run Apes again."
    } else {
        $info = Get-Content $BackupInfo -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($info.gameVersion -ne $gameVersion) {
            Write-Host "Warning: backup is from DinoSystem $($info.gameVersion) but package.json says $gameVersion." -ForegroundColor Yellow
        }
    }
    Read-BundleDir $Backup
}

# ---------------------------------------------------------------- mods

function Get-Config {
    if (Test-Path $ConfigFile) { $c = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json; if ($c.disabled) { return @($c.disabled) } }
    @()
}
function Save-Config([string[]]$disabled) {
    [System.IO.File]::WriteAllText($ConfigFile, (@{ disabled = @($disabled) } | ConvertTo-Json), $Utf8)
}

function Get-Mods {
    $disabled = Get-Config
    $mods = @()
    if (-not (Test-Path $ModsDir)) { return $mods }
    foreach ($dir in Get-ChildItem $ModsDir -Directory | Sort-Object Name) {
        $file = Join-Path $dir.FullName 'mod.json'
        if (-not (Test-Path $file)) { continue }
        try { $m = Get-Content $file -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { Write-Host "Skipping $($dir.Name): mod.json is not valid JSON." -ForegroundColor Red; continue }
        $missing = @('id', 'name', 'version', 'gameVersion', 'entry') | Where-Object { -not $m.$_ }
        if ($missing) { Write-Host "Skipping $($dir.Name): mod.json is missing $($missing -join ', ')." -ForegroundColor Red; continue }
        if ($m.id -notmatch '^[a-z0-9][a-z0-9._-]*$') { Write-Host "Skipping $($dir.Name): id must be lowercase letters, digits, - _ ." -ForegroundColor Red; continue }
        if (-not (Test-Path (Join-Path $dir.FullName $m.entry))) { Write-Host "Skipping $($dir.Name): entry file $($m.entry) not found." -ForegroundColor Red; continue }
        $mods += [pscustomobject]@{ Info = $m; Dir = $dir.FullName; Enabled = ($disabled -notcontains $m.id) }
    }
    $mods
}

function Invoke-Build {
    Assert-GameClosed
    $gameVersion = Get-GameVersion
    $vanilla = Get-VanillaBundle

    $html = $Utf8.GetString((Read-BundleFile $vanilla 'index.html'))
    if (-not $html.Contains($EntryTag)) { throw 'This game version has a different index.html - Apes needs an update.' }
    $replace = @{ 'index.html' = $Utf8.GetBytes($html.Replace($EntryTag, "$EarlyTag`n`t$EntryTag`n`t$LoaderTag")) }

    $extra = New-Object System.Collections.Generic.List[object]
    $extra.Add(@{ Name = $EarlyName; Data = [System.IO.File]::ReadAllBytes($EarlyFile) })
    $extra.Add(@{ Name = $LoaderName; Data = [System.IO.File]::ReadAllBytes($LoaderFile) })
    $manifestMods = @()
    foreach ($mod in Get-Mods | Where-Object Enabled) {
        $id = $mod.Info.id
        foreach ($f in Get-ChildItem $mod.Dir -Recurse -File) {
            $rel = $f.FullName.Substring($mod.Dir.Length + 1).Replace('\', '/')
            $extra.Add(@{ Name = "apes/mods/$id/$rel"; Data = [System.IO.File]::ReadAllBytes($f.FullName) })
        }
        $manifestMods += [ordered]@{
            id = $id; name = $mod.Info.name; version = $mod.Info.version; gameVersion = $mod.Info.gameVersion
            author = $mod.Info.author; description = $mod.Info.description; entry = "apes/mods/$id/$($mod.Info.entry)"
        }
    }
    $manifest = [ordered]@{ apesVersion = $ApesVersion; gameVersion = $gameVersion; mods = @($manifestMods) }
    $extra.Add(@{ Name = 'apes/mods.json'; Data = $Utf8.GetBytes(($manifest | ConvertTo-Json -Depth 5)) })

    $tmp = "$Assets.apes-tmp"
    Write-Bundle $vanilla $replace $extra $tmp
    Move-Item $tmp $Assets -Force
    Write-Host "Installed the Apes loader in DinoSystem $gameVersion ($($manifestMods.Count) mod(s) enabled; mods are read from Apes\mods each launch)." -ForegroundColor Green
}

# Why the installed game needs a (re)build, or $null if it's up to date. Mod changes never need one.
function Get-BuildReason {
    $bundle = Read-BundleDir $Assets
    $names = $bundle.Entries.Name
    if ($names -notcontains $LoaderName) { return 'the loader is not installed (first run, restore or game update)' }
    if ($names -notcontains $EarlyName) { return 'the installed loader is from an older Apes' }
    foreach ($pair in @(@($LoaderName, $LoaderFile), @($EarlyName, $EarlyFile))) {
        $installed = Read-BundleFile $bundle $pair[0]
        $current = [System.IO.File]::ReadAllBytes($pair[1])
        if ($installed.Length -ne $current.Length -or [Convert]::ToBase64String($installed) -ne [Convert]::ToBase64String($current)) { return 'the loader was updated' }
    }
    if (Test-Path $BackupInfo) {
        $info = Get-Content $BackupInfo -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($info.gameVersion -ne (Get-GameVersion)) { return 'the game version changed' }
    }
    # The game can't read Apes\mods when it's installed in a protected folder (Program Files - e.g. the default
    # Steam library), so it uses the copy baked into assets.dat: keep that copy in sync with the enabled mods.
    $expected = @{}
    foreach ($mod in Get-Mods | Where-Object Enabled) {
        foreach ($f in Get-ChildItem $mod.Dir -Recurse -File) {
            $expected["apes/mods/$($mod.Info.id)/$($f.FullName.Substring($mod.Dir.Length + 1).Replace('\', '/'))"] = $f.FullName
        }
    }
    $baked = @($names | Where-Object { $_ -like 'apes/mods/*' })
    if ($baked.Count -ne $expected.Count) { return 'the mods changed' }
    foreach ($name in $baked) {
        if (-not $expected.ContainsKey($name)) { return 'the mods changed' }
        $installed = Read-BundleFile $bundle $name
        $current = [System.IO.File]::ReadAllBytes($expected[$name])
        if ($installed.Length -ne $current.Length -or [Convert]::ToBase64String($installed) -ne [Convert]::ToBase64String($current)) { return 'the mods changed' }
    }
    $null
}

# package.json settings the exe reads at startup (Steam's copy is borderless 720x460 and blocks LAN):
# a normal resizable window with a title bar, and --allow-running-insecure-content so multiplayer can reach ws:// on
# other PCs. The game can't change this file itself under Program Files, so the launcher does it on every Play.
$LanFlag = '--allow-running-insecure-content'
function Update-PackageJson {
    $text = [System.IO.File]::ReadAllText($PackageJson, $Utf8)
    $new = $text
    $new = [regex]::Replace($new, '("caption"\s*:\s*)false', '${1}true')
    $new = [regex]::Replace($new, '("resizable"\s*:\s*)false', '${1}true')
    $new = [regex]::Replace($new, '("width"\s*:\s*)720(\s*,\s*"height"\s*:\s*)460\b', '${1}1080${2}690')
    if ($new -notmatch [regex]::Escape($LanFlag)) { $new = [regex]::Replace($new, '("chromium-args"\s*:\s*")([^"]*)"', "`${1}`${2} $LanFlag`"") }
    if ($new -eq $text) { return }
    Assert-GameClosed
    New-Item -ItemType Directory -Force $BackupDir | Out-Null
    [System.IO.File]::WriteAllText($PackageBackup, $text, $Utf8)  # unpatched = Steam's current copy (also after a game update)
    [System.IO.File]::WriteAllText($PackageJson, $new, $Utf8)
    Write-Host 'Set the game to a resizable window and allowed multiplayer to reach other PCs (package.json).' -ForegroundColor Green
}

function Invoke-PlayBuild {
    Update-PackageJson
    $reason = Get-BuildReason
    if ($reason) { Write-Host "Installing loader: $reason." -ForegroundColor Yellow; Invoke-Build }
    else { Write-Host 'Loader is up to date - mods are read from Apes\mods when the game starts.' -ForegroundColor Green }
}

function Invoke-Restore {
    Assert-GameClosed
    if (-not (Test-Patched)) { Write-Host 'The game is already unmodded.' -ForegroundColor Green; return }
    if (-not (Test-Path $Backup)) { throw 'No Apes backup found - reinstall the game (or verify files) to restore it.' }
    Copy-Item $Backup $Assets -Force
    if (Test-Path $PackageBackup) { Copy-Item $PackageBackup $PackageJson -Force; Remove-Item $PackageBackup }
    Write-Host 'Original game restored (mods removed).' -ForegroundColor Green
}

function Start-Game { Start-Process -FilePath $GameExe -WorkingDirectory $GameDir }

# ---------------------------------------------------------------- menu

function Show-Menu {
    while ($true) {
        Clear-Host
        $gameVersion = Get-GameVersion
        $mods = @(Get-Mods)
        Write-Host "  Apes Mod Launcher v$ApesVersion" -ForegroundColor Yellow
        $reason = Get-BuildReason
        Write-Host "  DinoSystem $gameVersion  -  $(if (-not $reason) { 'loader installed' } else { "loader needs installing: $reason (press P)" })"
        Write-Host '  Mods are read from Apes\mods every time the game starts (under Program Files: press P after changing them).' -ForegroundColor DarkGray
        Write-Host ''
        if (-not $mods.Count) { Write-Host '  No mods installed. Put mod folders in Apes\mods\' -ForegroundColor DarkGray }
        for ($i = 0; $i -lt $mods.Count; $i++) {
            $m = $mods[$i].Info
            $box = if ($mods[$i].Enabled) { '[x]' } else { '[ ]' }
            Write-Host ("  {0}. {1} {2} v{3}" -f ($i + 1), $box, $m.name, $m.version) -NoNewline
            if ($m.gameVersion -eq $gameVersion) { Write-Host "  (made for $($m.gameVersion))" -ForegroundColor DarkGray }
            else { Write-Host "  (made for $($m.gameVersion) - you have $gameVersion, may not work)" -ForegroundColor Yellow }
        }
        Write-Host ''
        Write-Host '  [P] Play with mods   [1-9] turn a mod on/off   [O] open mods folder'
        Write-Host '  [R] restore original game   [Q] quit'
        $choice = (Read-Host '  Choose').Trim().ToUpper()
        try {
            switch -Regex ($choice) {
                '^P$' { Invoke-PlayBuild; Start-Game; return }
                '^R$' { Invoke-Restore; Read-Host '  Press Enter' | Out-Null }
                '^O$' { New-Item -ItemType Directory -Force $ModsDir | Out-Null; Invoke-Item $ModsDir }
                '^Q$' { return }
                '^\d+$' {
                    $n = [int]$choice - 1
                    if ($n -ge 0 -and $n -lt $mods.Count) {
                        $id = $mods[$n].Info.id
                        $disabled = @(Get-Config)
                        if ($disabled -contains $id) { $disabled = @($disabled | Where-Object { $_ -ne $id }) } else { $disabled += $id }
                        Save-Config $disabled
                    }
                }
            }
        } catch { Write-Host "  Error: $($_.Exception.Message)" -ForegroundColor Red; Read-Host '  Press Enter' | Out-Null }
    }
}

try {
    if (-not (Test-Path $Assets) -or -not (Test-Path $GameExe)) { throw "Apes folder must be inside the DinoSystem folder (next to DinoSystem.exe). Looked in: $GameDir" }
    if ($Restore) { Invoke-Restore }
    elseif ($Build) { Update-PackageJson; Invoke-Build }
    elseif ($Play) { Invoke-PlayBuild; Start-Game }
    else { Show-Menu }
} catch {
    Write-Host "Error: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
