#Requires -Version 5.1
<#
.SYNOPSIS
    Installs gac (git-auto-commit) as a self-contained Windows binary.

.DESCRIPTION
    Downloads the latest release binary for Windows, verifies its SHA-256 checksum
    when the release publishes one, installs it to
    %LOCALAPPDATA%\Programs\gac and adds that directory to the user PATH.

.PARAMETER Version
    Release tag to install, for example v0.3.0. Defaults to the latest release.

.PARAMETER Dir
    Install directory. Defaults to %LOCALAPPDATA%\Programs\gac.

.PARAMETER NoPathUpdate
    Do not modify the user PATH. The script then only prints how to add it.

.EXAMPLE
    iwr -useb https://raw.githubusercontent.com/lazhenyi/git-auto-commit/main/install.ps1 | iex

.EXAMPLE
    .\install.ps1 -Version v0.3.0 -Dir C:\tools\gac
#>
[CmdletBinding()]
param(
    [string] $Version = $env:GAC_VERSION,
    [string] $Dir = $env:GAC_INSTALL_DIR,
    [switch] $NoPathUpdate
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repo = if ($env:GAC_REPO) { $env:GAC_REPO } else { 'lazhenyi/git-auto-commit' }

function Fail {
    param([Parameter(Mandatory)][string] $Message)
    throw $Message
}

$architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
switch ($architecture) {
    'X64' { $asset = 'gac-windows-x64.exe' }
    'Arm64' { Fail 'Windows arm64 has no native build yet. Use the x64 binary under emulation, or build from source: npm run build:bin' }
    default { Fail "Unsupported architecture '$architecture'." }
}

if ($Version) {
    $tag = $Version -replace '^v', ''
    $base = "https://github.com/$repo/releases/download/v$tag"
    $label = "v$tag"
}
else {
    $base = "https://github.com/$repo/releases/latest/download"
    $label = 'latest'
}

if (-not $Dir) { $Dir = Join-Path $env:LOCALAPPDATA 'Programs\gac' }
$Dir = [System.IO.Path]::GetFullPath($Dir)
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$target = Join-Path $Dir 'gac.exe'

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ([System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

try {
    Write-Host "Downloading $asset ($label)..."
    $download = Join-Path $tmp $asset
    try {
        Invoke-WebRequest -Uri "$base/$asset" -OutFile $download -UseBasicParsing
    }
    catch {
        Fail "Could not download $asset for $label. See https://github.com/$repo/releases"
    }

    $expected = $null
    try {
        $sumsPath = Join-Path $tmp 'SHA256SUMS'
        Invoke-WebRequest -Uri "$base/SHA256SUMS" -OutFile $sumsPath -UseBasicParsing
        $match = Select-String -Path $sumsPath -Pattern ([regex]::Escape($asset) + '$') | Select-Object -First 1
        if ($match) { $expected = ($match.Line -split '\s+')[0].ToLowerInvariant() }
    }
    catch {
        Write-Warning 'SHA256SUMS is unavailable; installing without checksum verification.'
    }

    if ($expected) {
        $actual = (Get-FileHash -Path $download -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expected) { Fail "Checksum mismatch for $asset." }
    }

    Copy-Item -Path $download -Destination $target -Force
    $installed = & $target --version
    Write-Host "Installed $target ($installed)"

    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @($userPath -split ';' | Where-Object { $_ })
    $onPath = ($entries | Where-Object { $_.TrimEnd('\') -ieq $Dir.TrimEnd('\') }).Count -gt 0
    if (-not $onPath) {
        if ($NoPathUpdate) {
            Write-Warning "$Dir is not on your PATH. Add it with: [Environment]::SetEnvironmentVariable('Path', `"$Dir;`$env:Path`", 'User')"
        }
        else {
            $updated = (@($entries) + $Dir) -join ';'
            [Environment]::SetEnvironmentVariable('Path', $updated, 'User')
            Write-Host "Added $Dir to your user PATH. Open a new terminal to pick it up."
        }
    }

    if (-not $env:GAC_API_KEY -and -not $env:OPENAI_API_KEY -and -not $env:ANTHROPIC_API_KEY) {
        Write-Host ''
        Write-Host 'Next steps:'
        Write-Host '  $env:GAC_API_KEY = "sk-..."   # or OPENAI_API_KEY / ANTHROPIC_API_KEY'
        Write-Host '  gac --dry-run                # preview the commit message'
        Write-Host '  gac -y                       # commit without asking'
    }
}
finally {
    Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
