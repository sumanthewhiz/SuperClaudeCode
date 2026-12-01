param(
    [string]$Installer,
    [string]$Directory,
    [ValidateSet('retry', 'curl', 'fallback', 'exhausted', 'cancel')]
    [string]$Scenario
)

$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$definition = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-Download'
}, $true)
if (-not $definition) { throw 'Download function not found.' }
. ([scriptblock]::Create($definition.Extent.Text))

$script:curlCalls = 0
$script:webCalls = 0
$script:pauses = 0
$destination = Join-Path $Directory 'download.bin'
[IO.File]::WriteAllText($destination, 'previous')

function Get-Command {
    param($Name, $CommandType, $ErrorAction)
    if ($Name -ne 'curl.exe') { throw 'Unexpected command discovery.' }
    if ($Scenario -ne 'retry') { [pscustomobject]@{ Source = 'Invoke-FakeCurl' } }
}

function Invoke-FakeCurl {
    $script:curlCalls++
    $output = $args[[Array]::IndexOf($args, '--output') + 1]
    if (Test-Path -LiteralPath $output) { throw 'A previous partial download was reused.' }
    if ($Scenario -eq 'curl') {
        [IO.File]::WriteAllText($output, 'complete')
        $global:LASTEXITCODE = 0
    } else {
        [IO.File]::WriteAllText($output, 'partial')
        $global:LASTEXITCODE = if ($Scenario -eq 'cancel') { 130 } else { 56 }
        Write-Error 'Unable to read data from the transport connection: connection forcibly closed.'
    }
}

function Invoke-WebRequest {
    [CmdletBinding()]
    param($Uri, $OutFile, [switch]$UseBasicParsing, $TimeoutSec, $Headers)
    $script:webCalls++
    if (Test-Path -LiteralPath $OutFile) { throw 'A previous partial download was reused.' }
    if ($Scenario -eq 'exhausted' -or ($Scenario -eq 'retry' -and $script:webCalls -eq 1)) {
        [IO.File]::WriteAllText($OutFile, 'partial')
        throw [IO.IOException]::new('An existing connection was forcibly closed by the remote host.')
    }
    [IO.File]::WriteAllText($OutFile, 'complete')
}

function Start-Sleep {
    param($Seconds)
    $script:pauses++
}

$failure = $null
$cancelled = $false
try { Get-Download 'https://example.invalid/release.zip' $destination }
catch {
    $failure = $_.Exception.Message
    $cancelled = $_.Exception -is [OperationCanceledException]
}
[pscustomobject]@{
    curlCalls = $script:curlCalls
    webCalls = $script:webCalls
    pauses = $script:pauses
    failure = $failure
    cancelled = $cancelled
    content = [IO.File]::ReadAllText($destination)
    partialRemains = Test-Path -LiteralPath "$destination.partial"
    preference = $ErrorActionPreference.ToString()
} | ConvertTo-Json -Compress
exit 0
