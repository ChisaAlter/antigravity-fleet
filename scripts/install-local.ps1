param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Whitehole'),
    [switch]$SkipBuild,
    [switch]$NoDesktopShortcut,
    [switch]$NoStartMenuShortcut
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$BuildScript = Join-Path $PSScriptRoot 'build-desktop.ps1'
$SourceExe = Join-Path $RepoRoot 'dist\captain-desktop.exe'
$SourcePiHostDir = Join-Path $RepoRoot 'dist\pi-host'
$SourceIconPng = Join-Path $RepoRoot 'desktop\cmd\captain-desktop\assets\icon.png'

if (-not $SkipBuild) {
    Write-Host '[1/4] Building captain-desktop.exe...'
    & $BuildScript
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if (-not (Test-Path -LiteralPath $SourceExe)) {
    Write-Error "Missing desktop executable at $SourceExe (run without -SkipBuild first)."
    exit 1
}
if (-not (Test-Path -LiteralPath $SourceIconPng)) {
    Write-Error "Missing PNG icon asset at $SourceIconPng"
    exit 1
}

$ResolvedInstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$TargetExe = Join-Path $ResolvedInstallDir 'captain-desktop.exe'
$TargetPiHostDir = Join-Path $ResolvedInstallDir 'pi-host'
$TargetIco = Join-Path $ResolvedInstallDir 'app.ico'

Write-Host "[2/4] Installing binaries and assets to $ResolvedInstallDir..."
New-Item -ItemType Directory -Path $ResolvedInstallDir -Force | Out-Null
Copy-Item -LiteralPath $SourceExe -Destination $TargetExe -Force

$installedPiHostBundle = $null
$SourcePiHostBundle = Join-Path $SourcePiHostDir 'pi-host.bundle.mjs'
if (Test-Path -LiteralPath $SourcePiHostBundle -PathType Leaf) {
    New-Item -ItemType Directory -Path $TargetPiHostDir -Force | Out-Null
    Get-ChildItem -LiteralPath $SourcePiHostDir -File -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $TargetPiHostDir $_.Name) -Force
    }
    $installedPiHostBundle = Join-Path $TargetPiHostDir 'pi-host.bundle.mjs'
}

# Wrap the 256x256 PNG asset into a standard Vista+ PNG-in-ICO container (6B ICONDIR + 16B ICONDIRENTRY + raw PNG).
$pngBytes = [System.IO.File]::ReadAllBytes($SourceIconPng)
$pngMagic = [byte[]](0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
if ($pngBytes.Length -lt 24) {
    Write-Error "Invalid PNG file (too small): $SourceIconPng"
    exit 1
}
for ($i = 0; $i -lt $pngMagic.Length; $i++) {
    if ($pngBytes[$i] -ne $pngMagic[$i]) {
        Write-Error "Asset is not a valid PNG: $SourceIconPng"
        exit 1
    }
}

$sizeBytes = [System.BitConverter]::GetBytes([uint32]$pngBytes.Length)
if (-not [System.BitConverter]::IsLittleEndian) {
    [Array]::Reverse($sizeBytes)
}
$icoHeader = [byte[]](
    0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00,
    $sizeBytes[0], $sizeBytes[1], $sizeBytes[2], $sizeBytes[3],
    0x16, 0x00, 0x00, 0x00
)
$icoBytes = New-Object byte[] ($icoHeader.Length + $pngBytes.Length)
[Buffer]::BlockCopy($icoHeader, 0, $icoBytes, 0, $icoHeader.Length)
[Buffer]::BlockCopy($pngBytes, 0, $icoBytes, $icoHeader.Length, $pngBytes.Length)
[System.IO.File]::WriteAllBytes($TargetIco, $icoBytes)

function New-AppShortcut {
    param(
        [string]$ShortcutPath,
        [string]$ExePath,
        [string]$WorkDir,
        [string]$IconPath
    )
    $parentDir = Split-Path -Parent $ShortcutPath
    if (-not (Test-Path -LiteralPath $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($ShortcutPath)
    $sc.TargetPath = $ExePath
    $sc.WorkingDirectory = $WorkDir
    $sc.IconLocation = "$IconPath,0"
    $sc.Description = 'Whitehole Desktop Workbench'
    $sc.Save()
}

function Remove-LegacyShortcutIfOwned {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ShortcutPath,
        [Parameter(Mandatory = $true)]
        [string[]]$OwnedExePaths
    )
    if (-not (Test-Path -LiteralPath $ShortcutPath)) {
        return
    }
    $normalizedOwned = @()
    foreach ($p in $OwnedExePaths) {
        if (-not [string]::IsNullOrWhiteSpace($p)) {
            $normalizedOwned += [System.IO.Path]::GetFullPath($p)
        }
    }
    $wsh = New-Object -ComObject WScript.Shell
    try {
        $sc = $wsh.CreateShortcut($ShortcutPath)
        $target = [string]$sc.TargetPath
        if ([string]::IsNullOrWhiteSpace($target)) {
            return
        }
        $resolvedTarget = [System.IO.Path]::GetFullPath($target)
        foreach ($ownedExe in $normalizedOwned) {
            if ([string]::Equals($resolvedTarget, $ownedExe, [System.StringComparison]::OrdinalIgnoreCase)) {
                Remove-Item -LiteralPath $ShortcutPath -Force -ErrorAction SilentlyContinue
                break
            }
        }
    } finally {
        if ($wsh) {
            [System.Runtime.InteropServices.Marshal]::ReleaseComObject($wsh) | Out-Null
        }
    }
}

Write-Host '[3/4] Creating Windows shortcuts...'
$createdShortcuts = @()
$ownedLegacyExePaths = @(
    $TargetExe,
    (Join-Path $ResolvedInstallDir 'captain-desktop.exe')
)
if (-not $NoDesktopShortcut) {
    $desktopDir = [Environment]::GetFolderPath('Desktop')
    if ([string]::IsNullOrWhiteSpace($desktopDir)) {
        $desktopDir = Join-Path $env:USERPROFILE 'Desktop'
    }
    $desktopLnk = Join-Path $desktopDir 'Whitehole.lnk'
    New-AppShortcut -ShortcutPath $desktopLnk -ExePath $TargetExe -WorkDir $ResolvedInstallDir -IconPath $TargetIco
    $createdShortcuts += $desktopLnk
    Remove-LegacyShortcutIfOwned -ShortcutPath (Join-Path $desktopDir '白洞.lnk') -OwnedExePaths $ownedLegacyExePaths
}
if (-not $NoStartMenuShortcut) {
    $programsDir = [Environment]::GetFolderPath('Programs')
    if ([string]::IsNullOrWhiteSpace($programsDir)) {
        $programsDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
    }
    $startLnk = Join-Path $programsDir 'Whitehole.lnk'
    New-AppShortcut -ShortcutPath $startLnk -ExePath $TargetExe -WorkDir $ResolvedInstallDir -IconPath $TargetIco
    $createdShortcuts += $startLnk
    Remove-LegacyShortcutIfOwned -ShortcutPath (Join-Path $programsDir '白洞.lnk') -OwnedExePaths $ownedLegacyExePaths
}

Write-Host '[4/4] Install completed:'
Write-Host "  Executable : $TargetExe"
Write-Host "  App Icon   : $TargetIco"
if ($installedPiHostBundle) {
    Write-Host "  Pi Host    : $installedPiHostBundle"
}
foreach ($lnk in $createdShortcuts) {
    Write-Host "  Shortcut   : $lnk"
}
