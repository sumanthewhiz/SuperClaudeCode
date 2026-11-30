$entryPoint = Join-Path $PSScriptRoot 'dist\cli.js'
if (-not (Test-Path -LiteralPath $entryPoint)) {
    Write-Error 'Build the project first: npm install; npm run build'
    exit 1
}

if ($MyInvocation.ExpectingInput) {
    $input | & node $entryPoint @args
} else {
    & node $entryPoint @args
}
exit $LASTEXITCODE
