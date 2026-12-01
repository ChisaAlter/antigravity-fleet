param(
    [switch]$SkipUi,
    [switch]$Console,
    [string]$OutPath
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$DesktopDir = Join-Path $RepoRoot 'desktop'
$DistUiHtml = Join-Path $RepoRoot 'dist\ui\index.html'
$CmdDir = Join-Path $DesktopDir 'cmd\captain-desktop'
$EmbedDir = Join-Path $CmdDir 'ui_embed'
$EmbedHtml = Join-Path $EmbedDir 'index.html'
$IconAsset = Join-Path $CmdDir 'assets\icon.png'
$DistDir = Join-Path $RepoRoot 'dist'
$OutExe = if ([string]::IsNullOrWhiteSpace($OutPath)) {
    Join-Path $DistDir 'captain-desktop.exe'
} else {
    $OutPath
}

if (-not $SkipUi) {
    Write-Host '[1/4] Building single-file frontend UI (npm run build:ui)...'
    Push-Location $RepoRoot
    try {
        npm run build:ui
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path $DistUiHtml)) {
    Write-Error "Missing frontend bundle at $DistUiHtml"
    exit 1
}

if (-not (Test-Path $IconAsset)) {
    Write-Error "Missing embedded icon asset at $IconAsset"
    exit 1
}

Write-Host '[2/4] Syncing dist/ui/index.html into cmd/captain-desktop/ui_embed/index.html...'
if (-not (Test-Path $EmbedDir)) {
    New-Item -ItemType Directory -Path $EmbedDir -Force | Out-Null
}
$needCopy = $true
if (Test-Path $EmbedHtml) {
    $srcHash = (Get-FileHash -Path $DistUiHtml -Algorithm SHA256).Hash
    $dstHash = (Get-FileHash -Path $EmbedHtml -Algorithm SHA256).Hash
    if ($srcHash -eq $dstHash) {
        $needCopy = $false
        Write-Host '  ui_embed/index.html is already up to date (preserving Go build cache).'
    }
}
if ($needCopy) {
    Copy-Item -Path $DistUiHtml -Destination $EmbedHtml -Force
}

Write-Host '[3/4] Loading Go/MyGo build environment...'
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

Write-Host "[4/4] Building $OutExe (ldflags: $ldflags)..."
Push-Location $DesktopDir
try {
    go build -ldflags="$ldflags" -o $OutExe ./cmd/captain-desktop
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "Build succeeded: $OutExe"
