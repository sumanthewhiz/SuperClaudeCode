[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:USERPROFILE 'SuperClaudeCode'),
    [string]$Version = 'latest',
    [string]$ArchivePath,
    [string]$ChecksumPath,
    [switch]$NoPathUpdate,
    [switch]$SkipClaudeInstall
)

& {
param([bool]$InstallRootSpecified)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Show-Step([int]$Number, [string]$Message) {
    $bar = ('=' * $Number).PadRight(5, '.')
    Write-Host "  [$bar] $Number/5 $Message" -ForegroundColor Cyan
}

function Get-InstallDirectory([string]$Default, [bool]$Specified) {
    if (-not $Specified) {
        Write-Host "  Default installation folder: $Default" -ForegroundColor Cyan
    }
    while ($true) {
        $value = $Default
        if (-not $Specified) {
            try {
                $answer = Read-Host '  Press Enter to keep this folder, or enter a different folder'
            } catch [System.Management.Automation.PipelineStoppedException] { throw }
            catch {
                throw 'An installation folder must be confirmed. Run interactively, or supply -InstallRoot <path> for an unattended installation.'
            }
            if ($null -eq $answer) {
                throw 'No installation folder was confirmed. Supply -InstallRoot <path> for an unattended installation.'
            }
            if (-not [string]::IsNullOrWhiteSpace($answer)) { $value = $answer }
        }
        try {
            if ([string]::IsNullOrWhiteSpace($value)) { throw 'The installation folder cannot be empty.' }
            $value = $value.Trim()
            if ($value.Length -ge 2 -and $value[0] -eq $value[$value.Length - 1] -and
                $value[0] -in @([char]34, [char]39)) {
                $value = $value.Substring(1, $value.Length - 2)
            }
            if ([string]::IsNullOrWhiteSpace($value)) { throw 'The installation folder cannot be empty.' }
            $value = [Environment]::ExpandEnvironmentVariables($value)
            $provider = $null
            $drive = $null
            $resolved = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($value, [ref]$provider, [ref]$drive)
            if ($provider.Name -ne 'FileSystem') { throw 'Choose a filesystem folder.' }
            $resolved = [IO.Path]::GetFullPath($resolved)
            if (Test-Path -LiteralPath $resolved -PathType Leaf) { throw 'That path is an existing file, not a folder.' }
            return $resolved
        } catch {
            if ($Specified) { throw }
            Write-Host "  Invalid installation folder: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
}

function Get-Download([string]$Url, [string]$Destination) {
    if (-not $Url.StartsWith('https://', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Downloads must use HTTPS.'
    }
    $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $partial = "$Destination.partial"
    $lastError = ''
    try {
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            $methods = if ($curl) { @('curl', 'powershell') } else { @('powershell') }
            foreach ($method in $methods) {
                if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force }
                try {
                    if ($method -eq 'curl') {
                        $arguments = @(
                            '--disable', '--fail', '--location', '--silent', '--show-error',
                            '--proto', '=https', '--proto-redir', '=https', '--tlsv1.2',
                            '--connect-timeout', '20', '--max-time', '300',
                            '--user-agent', 'SuperClaudeCode-Installer',
                            '--output', $partial, $Url
                        )
                        $preference = $ErrorActionPreference
                        try {
                            $ErrorActionPreference = 'Continue'
                            $detail = (& $curl.Source @arguments 2>&1 | Out-String).Trim()
                            $code = $LASTEXITCODE
                        } finally { $ErrorActionPreference = $preference }
                        if ($code -eq 130 -or $code -eq -1073741510) {
                            throw [OperationCanceledException]::new('Download cancelled.')
                        }
                        if ($code -ne 0) { throw "curl exited with code ${code}: $detail" }
                    } else {
                        Invoke-WebRequest -Uri $Url -OutFile $partial -UseBasicParsing -TimeoutSec 120 -Headers @{
                            'User-Agent' = 'SuperClaudeCode-Installer'
                        } -ErrorAction Stop
                    }
                    if (-not (Test-Path -LiteralPath $partial -PathType Leaf) -or
                        (Get-Item -LiteralPath $partial).Length -eq 0) {
                        throw 'The download returned no data.'
                    }
                    Move-Item -LiteralPath $partial -Destination $Destination -Force
                    return
                } catch {
                    if ($_.Exception -is [OperationCanceledException] -or
                        $_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw }
                    $lastError = $_.Exception.Message
                }
            }
            if ($attempt -lt 3) {
                Write-Host "  Download interrupted; retrying ($($attempt + 1)/3)..." -ForegroundColor Yellow
                Start-Sleep -Seconds $attempt
            }
        }
        throw "Could not download $Url after 3 attempts. Nothing was activated. Last error: $lastError"
    } finally {
        if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force }
    }
}

function Assert-Checksum([string]$File, [string]$Expected) {
    if ($Expected -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid SHA-256 checksum.' }
    $stream = [IO.File]::OpenRead($File)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $actual = ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '') }
    finally { $stream.Dispose(); $sha.Dispose() }
    if ($actual -ne $Expected) {
        throw 'Download checksum did not match. Nothing was activated.'
    }
}

function Expand-SafeZip([string]$File, [string]$Destination) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($File)
    try {
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName.Replace('\', '/')
            if ($name.StartsWith('/') -or $name.Contains(':') -or ($name.Split('/') -contains '..')) {
                throw 'Archive contains an unsafe path.'
            }
            if ((($entry.ExternalAttributes -shr 16) -band 61440) -eq 40960) {
                throw 'Archive contains a symbolic link.'
            }
        }
    } finally { $archive.Dispose() }
    [IO.Compression.ZipFile]::ExtractToDirectory($File, $Destination)
}

function Find-Node {
    $command = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) {
        $value = & $command.Source --version
        if ($LASTEXITCODE -eq 0 -and $value -match '^v(\d+)\.(\d+)\.') {
            if ([int]$Matches[1] -gt 22 -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -ge 13)) {
                return $command.Source
            }
        }
    }
    return $null
}

function Find-Claude {
    $candidates = @(
        (Join-Path $env:USERPROFILE '.local\bin\claude.exe')
        (Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
        (Join-Path $env:USERPROFILE '.claude-cli\CurrentVersion\claude.exe')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique
    foreach ($candidate in $candidates) {
        $versionText = & $candidate --version 2>$null
        if ($LASTEXITCODE -eq 0 -and $versionText -match '^\s*(\d+\.\d+\.\d+)') {
            if ([version]$Matches[1] -ge [version]'2.1.333') { return $candidate }
        }
    }
    return $null
}

$staging = $null
$previousTls = [Net.ServicePointManager]::SecurityProtocol
Write-Host @'

          ___________________
         /  _______________  \
        /  /  ___________  \  \
        \  \_____   _____/ /  /
         \      /  /      /
          \    /__/      /
           \     S      /
            \__________/

         Super Claude Code
             by Suman

'@ -ForegroundColor Cyan

$root = Get-InstallDirectory $InstallRoot $InstallRootSpecified
Write-Host "  Installation folder: $root`n" -ForegroundColor Cyan
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('superclaude-install-' + [guid]::NewGuid().ToString('N'))
try {
    [IO.Directory]::CreateDirectory($temporary) | Out-Null
    if ([int]$previousTls -ne 0) {
        [Net.ServicePointManager]::SecurityProtocol = $previousTls -bor [Net.SecurityProtocolType]::Tls12
    }
    Show-Step 1 'Getting the verified release'
    if ($ArchivePath) {
        if (-not $ChecksumPath) { throw '-ArchivePath requires -ChecksumPath.' }
        $archiveFile = [IO.Path]::GetFullPath($ArchivePath)
        $checksumFile = [IO.Path]::GetFullPath($ChecksumPath)
    } else {
        $api = 'https://api.github.com/repos/sumanthewhiz/SuperClaudeCode/releases'
        $releaseUrl = if ($Version -eq 'latest') { "$api/latest" } else { "$api/tags/$Version" }
        $releaseFile = Join-Path $temporary 'release-metadata.json'
        Get-Download $releaseUrl $releaseFile
        $release = [IO.File]::ReadAllText($releaseFile) | ConvertFrom-Json
        $asset = @($release.assets | Where-Object { $_.name -eq 'SuperClaudeCode-windows.zip' })
        $checksum = @($release.assets | Where-Object { $_.name -eq 'SuperClaudeCode-windows.zip.sha256' })
        if ($asset.Count -ne 1 -or $checksum.Count -ne 1) { throw 'This release has no Windows installer bundle.' }
        $archiveFile = Join-Path $temporary 'SuperClaudeCode-windows.zip'
        $checksumFile = Join-Path $temporary 'SuperClaudeCode-windows.zip.sha256'
        Get-Download $asset[0].browser_download_url $archiveFile
        Get-Download $checksum[0].browser_download_url $checksumFile
    }
    $expected = ([IO.File]::ReadAllText($checksumFile).Trim() -split '\s+')[0]
    Assert-Checksum $archiveFile $expected

    Show-Step 2 'Preparing the application'
    $staging = Join-Path $root ('staging-' + [guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($root) | Out-Null
    Expand-SafeZip $archiveFile $staging
    $manifest = [IO.File]::ReadAllText((Join-Path $staging 'release.json')) | ConvertFrom-Json
    $knownEntries = @(
        'node_modules/superclaudecode/dist/cli.js',
        'node_modules/superclaude-code/dist/cli.js'
    )
    if ($manifest.format -ne 1 -or $manifest.version -notmatch '^\d+\.\d+\.\d+$' -or
        $manifest.entry -notin $knownEntries) {
        throw 'Release manifest is invalid.'
    }
    $versions = Join-Path $root 'versions'
    [IO.Directory]::CreateDirectory($versions) | Out-Null
    $destination = Join-Path $versions ($manifest.version + '-' + $expected.Substring(0, 12).ToLowerInvariant())
    if (-not (Test-Path -LiteralPath $destination)) {
        Move-Item -LiteralPath $staging -Destination $destination
        $staging = $null
    }
    $entryPoint = Join-Path $destination $manifest.entry.Replace('/', '\')
    if (-not (Test-Path -LiteralPath $entryPoint)) { throw 'The release entry point is missing.' }

    Show-Step 3 'Checking Node.js'
    $node = Find-Node
    if (-not $node) {
        $architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
        $nodeArch = if ($architecture -eq 'Arm64') { 'arm64' } elseif ($architecture -eq 'X64') { 'x64' } else { throw 'A 64-bit Windows system is required.' }
        $nodeIndex = Join-Path $temporary 'node-releases.json'
        Get-Download 'https://nodejs.org/dist/index.json' $nodeIndex
        $releases = [IO.File]::ReadAllText($nodeIndex) | ConvertFrom-Json
        $selected = $releases | Where-Object { $_.lts -and [int](($_.version -replace '^v', '').Split('.')[0]) -ge 22 } | Select-Object -First 1
        if (-not $selected) { throw 'No supported Node.js LTS version was found.' }
        $nodeName = "node-$($selected.version)-win-$nodeArch"
        $nodeZip = Join-Path $temporary "$nodeName.zip"
        $sumsFile = Join-Path $temporary 'SHASUMS256.txt'
        Get-Download "https://nodejs.org/dist/$($selected.version)/$nodeName.zip" $nodeZip
        Get-Download "https://nodejs.org/dist/$($selected.version)/SHASUMS256.txt" $sumsFile
        $sumLine = Get-Content -LiteralPath $sumsFile | Where-Object { $_ -match ([regex]::Escape("$nodeName.zip") + '$') } | Select-Object -First 1
        if (-not $sumLine) { throw 'Node.js checksum was not found.' }
        Assert-Checksum $nodeZip (($sumLine.Trim() -split '\s+')[0])
        $runtime = Join-Path $root 'runtime'
        [IO.Directory]::CreateDirectory($runtime) | Out-Null
        $node = Join-Path $runtime "$nodeName\node.exe"
        if (-not (Test-Path -LiteralPath $node)) { Expand-SafeZip $nodeZip $runtime }
    }

    Show-Step 4 'Checking Claude Code'
    $claude = Find-Claude
    if (-not $claude) {
        if ($SkipClaudeInstall) {
            Write-Host '  Claude Code 2.1.333+ is required; install and sign in before starting a conversation.' -ForegroundColor Yellow
        } else {
            Write-Host '  Installing the latest Claude Code from its official distribution...' -ForegroundColor DarkCyan
            $bootstrapFile = Join-Path $temporary 'install-claude.ps1'
            Get-Download 'https://claude.ai/install.ps1' $bootstrapFile
            $script = [IO.File]::ReadAllText($bootstrapFile)
            & ([scriptblock]::Create($script)) latest
            $claude = Find-Claude
            if (-not $claude) {
                throw 'Claude Code installation did not provide the required version (2.1.333+).'
            }
        }
    }

    Show-Step 5 'Activating SuperClaudeCode'
    $reported = & $node $entryPoint --version
    if ($LASTEXITCODE -ne 0 -or $reported.Trim() -ne $manifest.version) { throw 'The installed CLI failed its startup check.' }
    $bin = Join-Path $root 'bin'
    [IO.Directory]::CreateDirectory($bin) | Out-Null
    $configuration = @{ node = $node; entry = $entryPoint; version = $manifest.version; claude = $claude } | ConvertTo-Json
    $newConfig = Join-Path $root ('current-' + [guid]::NewGuid().ToString('N') + '.json')
    [IO.File]::WriteAllText($newConfig, $configuration, $utf8)
    Move-Item -LiteralPath $newConfig -Destination (Join-Path $root 'current.json') -Force
    $bootstrap = @'
const fs = require('node:fs'), path = require('node:path'), { pathToFileURL } = require('node:url');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'current.json'), 'utf8'));
if (config.claude && !process.env.SUPERCLAUDE_BIN) process.env.SUPERCLAUDE_BIN = config.claude;
import(pathToFileURL(config.entry).href).catch(error => { console.error(error.message); process.exitCode = 1; });
'@
    [IO.File]::WriteAllText((Join-Path $bin 'bootstrap.cjs'), $bootstrap, $utf8)
    $shim = @'
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\current.json') -Raw | ConvertFrom-Json
$entry = Join-Path $PSScriptRoot 'bootstrap.cjs'
if ($MyInvocation.ExpectingInput) { $input | & $config.node $entry @args } else { & $config.node $entry @args }
exit $LASTEXITCODE
'@
    foreach ($name in @('scc', 'superclaude')) {
        [IO.File]::WriteAllText((Join-Path $bin "$name.ps1"), $shim, $utf8)
        [IO.File]::WriteAllText((Join-Path $bin "$name.cmd"), "@echo off`r`n`"$node`" `"%~dp0bootstrap.cjs`" %*`r`n", $utf8)
    }
    if (-not $NoPathUpdate) {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        $parts = @($userPath -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ine $bin.TrimEnd('\') })
        $preferredPath = (@($bin) + $parts) -join ';'
        if ($userPath -cne $preferredPath) {
            [Environment]::SetEnvironmentVariable('Path', $preferredPath, 'User')
        }
        $remaining = @($env:Path -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ine $bin.TrimEnd('\') })
        $env:Path = (@($bin) + $remaining) -join ';'
    }
    Write-Host "`n  [=====] Installed SuperClaudeCode $($manifest.version)" -ForegroundColor Green
    Write-Host "  Type scc to start. Use scc auth login if Claude needs sign-in.`n"
} finally {
    [Net.ServicePointManager]::SecurityProtocol = $previousTls
    if ($staging -and (Test-Path -LiteralPath $staging)) { Remove-Item -LiteralPath $staging -Recurse -Force }
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force }
}
} ($PSBoundParameters.ContainsKey('InstallRoot'))
