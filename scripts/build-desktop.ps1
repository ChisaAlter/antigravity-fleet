param(
    [switch]$SkipUi,
    [switch]$Console,
    [string]$OutPath
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$DesktopDir = Join-Path $RepoRoot 'desktop'
$DistUiDir = Join-Path $RepoRoot 'dist\ui'
$DistUiHtml = Join-Path $DistUiDir 'index.html'
$CmdDir = Join-Path $DesktopDir 'cmd\captain-desktop'
$EmbedDir = Join-Path $CmdDir 'ui_embed'
$IconAsset = Join-Path $CmdDir 'assets\icon.png'
$DistDir = Join-Path $RepoRoot 'dist'
$OutExe = if ([string]::IsNullOrWhiteSpace($OutPath)) {
    Join-Path $DistDir 'captain-desktop.exe'
} else {
    $OutPath
}

if (-not $SkipUi) {
    Write-Host '[1/5] Building offline frontend UI (npm run build:ui)...'
    Push-Location $RepoRoot
    try {
        npm run build:ui
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path -LiteralPath $DistUiHtml -PathType Leaf)) {
    Write-Error "Missing frontend bundle at $DistUiHtml"
    exit 1
}

if (-not (Test-Path -LiteralPath $IconAsset -PathType Leaf)) {
    Write-Error "Missing embedded icon asset at $IconAsset"
    exit 1
}

function Get-DirectoryManifest {
    param([string]$RootDir)
    $map = [System.Collections.Generic.SortedDictionary[string, string]]::new([System.StringComparer]::Ordinal)
    if (-not (Test-Path -LiteralPath $RootDir -PathType Container)) {
        return $map
    }
    $resolvedRoot = (Resolve-Path -LiteralPath $RootDir).Path.TrimEnd('\', '/')
    $prefixLen = $resolvedRoot.Length + 1
    Get-ChildItem -LiteralPath $resolvedRoot -Recurse -File -Force | ForEach-Object {
        $rel = $_.FullName.Substring($prefixLen).Replace('\', '/')
        if ($rel -eq '.gitkeep') { return }
        $hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
        $map[$rel] = $hash
    }
    return $map
}

function Test-ManifestEqual {
    param($Left, $Right)
    if ($Left.Count -ne $Right.Count) {
        return $false
    }
    foreach ($key in $Left.Keys) {
        if (-not $Right.ContainsKey($key) -or $Right[$key] -ne $Left[$key]) {
            return $false
        }
    }
    return $true
}

Write-Host '[2/5] Building single-file Pi Runtime Host bundle (npm run build:pi-host)...'
Push-Location $RepoRoot
try {
    node scripts/build-pi-host.mjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host '[3/5] Mirroring dist/ui/ into cmd/captain-desktop/ui_embed/...'
if (-not (Test-Path -LiteralPath $EmbedDir -PathType Container)) {
    New-Item -ItemType Directory -Path $EmbedDir -Force | Out-Null
}

$srcManifest = Get-DirectoryManifest -RootDir $DistUiDir
if ($srcManifest.Count -eq 0 -or -not $srcManifest.ContainsKey('index.html')) {
    Write-Error "Frontend build directory $DistUiDir is empty or missing index.html (possibly mid-rebuild); aborting before modifying $EmbedDir."
    exit 1
}
$dstManifest = Get-DirectoryManifest -RootDir $EmbedDir

if (Test-ManifestEqual -Left $srcManifest -Right $dstManifest) {
    Write-Host "  ui_embed/ is already up to date ($($srcManifest.Count) files, preserving Go build cache)."
} else {
    $resolvedEmbedRoot = (Resolve-Path -LiteralPath $EmbedDir).Path.TrimEnd('\', '/')
    # Remove stale files (e.g. old hashed chunks) that are no longer in dist/ui.
    foreach ($oldRel in @($dstManifest.Keys)) {
        if (-not $srcManifest.ContainsKey($oldRel)) {
            $oldFull = [System.IO.Path]::GetFullPath((Join-Path $resolvedEmbedRoot ($oldRel.Replace('/', '\'))))
            if ($oldFull.StartsWith($resolvedEmbedRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
                Remove-Item -LiteralPath $oldFull -Force
            }
        }
    }
    # Copy new or modified files without touching unchanged assets.
    $copiedCount = 0
    foreach ($rel in $srcManifest.Keys) {
        if ($dstManifest.ContainsKey($rel) -and $dstManifest[$rel] -eq $srcManifest[$rel]) {
            continue
        }
        $srcFile = Join-Path $DistUiDir ($rel.Replace('/', '\'))
        $dstFile = Join-Path $EmbedDir ($rel.Replace('/', '\'))
        $dstParent = Split-Path -Parent $dstFile
        if (-not (Test-Path -LiteralPath $dstParent -PathType Container)) {
            New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
        }
        Copy-Item -LiteralPath $srcFile -Destination $dstFile -Force
        $copiedCount++
    }
    # Prune any empty subdirectories left behind after removing stale hashed chunks.
    Get-ChildItem -LiteralPath $resolvedEmbedRoot -Recurse -Directory -Force |
        Sort-Object { $_.FullName.Length } -Descending |
        ForEach-Object {
            if (@(Get-ChildItem -LiteralPath $_.FullName -Force).Count -eq 0) {
                Remove-Item -LiteralPath $_.FullName -Force
            }
        }
    Write-Host "  Synced ui_embed/ ($($srcManifest.Count) total files, $copiedCount updated)."
}

Write-Host '[4/5] Loading Go/MyGo build environment...'
if (-not [string]::IsNullOrWhiteSpace($env:CAPTAIN_GO_ENV_SCRIPT)) {
    if (-not (Test-Path -LiteralPath $env:CAPTAIN_GO_ENV_SCRIPT)) {
        Write-Error "CAPTAIN_GO_ENV_SCRIPT not found: $($env:CAPTAIN_GO_ENV_SCRIPT)"
        exit 1
    }
    $global:LASTEXITCODE = 0
    . $env:CAPTAIN_GO_ENV_SCRIPT
    if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
$env:CGO_ENABLED = '0'

$OutDir = Split-Path -Parent $OutExe
if (-not [string]::IsNullOrWhiteSpace($OutDir) -and -not (Test-Path $OutDir)) {
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

$ldflags = '-s -w -H=windowsgui'
if ($Console) {
    $ldflags = '-s -w'
}

Write-Host "[5/5] Building $OutExe (ldflags: $ldflags)..."
Push-Location $DesktopDir
try {
    go build -ldflags="$ldflags" -o $OutExe ./cmd/captain-desktop
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "Build succeeded: $OutExe"
