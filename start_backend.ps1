param(
    [switch] $Check,
    [switch] $CheckDatabase
)

$ErrorActionPreference = 'Stop'
$pythonExe = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $pythonExe -PathType Leaf)) {
    Write-Host 'Project Python missing. Create .venv with Python 3.13 and install requirements.txt.' -ForegroundColor Red
    exit 1
}

Push-Location -LiteralPath $PSScriptRoot
try {
    $diagnosticArguments = @()
    if ($CheckDatabase) {
        $diagnosticArguments += '--check-db'
    }
    & $pythonExe -m backend.diagnostics @diagnosticArguments
    $result = $LASTEXITCODE
    if ($result -ne 0) {
        Write-Host 'Startup check failed. If .venv moved, recreate it and reinstall requirements.txt.' -ForegroundColor Red
    } elseif (-not ($Check -or $CheckDatabase)) {
        & $pythonExe -m backend.main
        $result = $LASTEXITCODE
    }
} finally {
    Pop-Location
}
exit $result
