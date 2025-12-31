Param(
    [Parameter(Mandatory = $true)]
    [int] $Pid,

    [Parameter(Mandatory = $true)]
    [string] $HexPattern
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Write-Host "[*] Using PID:" $Pid
Write-Host "[*] Pattern :" $HexPattern

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $repoRoot

$python = Join-Path $repoRoot ".venv\Scripts\python.exe"
if (-not (Test-Path $python)) {
    $python = "python"
}

Push-Location $repoRoot
try {
    & $python -m ttd_memscan.scan_workflow --pid $Pid --pattern $HexPattern
} finally {
    Pop-Location
}

