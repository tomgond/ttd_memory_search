Param(
    [string] $Configuration = "Release"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $repoRoot
Set-Location $repoRoot

function Get-VcVarsPath {
    $vswhere = Join-Path ${Env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path $vswhere) {
        $vcvars = & $vswhere -latest -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find "VC\Auxiliary\Build\vcvars64.bat"
        if ($vcvars) {
            return $vcvars | Select-Object -First 1
        }
    }

    $fallbacks = @(
        "${Env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat",
        "${Env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat",
        "${Env:ProgramFiles(x86)}\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
    )

    foreach ($candidate in $fallbacks) {
        if (Test-Path $candidate) {
            return $candidate
        }
    }

    throw "Unable to locate vcvars64.bat. Install the Visual C++ build tools."
}

$vcvars = Get-VcVarsPath

if (-not (Test-Path "build")) {
    New-Item -ItemType Directory -Path "build" | Out-Null
}

$compileFlags = @(
    "/nologo",
    "/Zi",
    "/W4",
    "/EHsc",
    "/Fe:build\ttd_memscan_demo.exe",
    "src\ttd_memscan_demo.c"
)

$cmd = "call `"$vcvars`" && cl $($compileFlags -join ' ')"

Write-Host "[*] Invoking cl via $vcvars"
Write-Host $cmd

& cmd.exe /d /s /c $cmd
$exitCode = $LASTEXITCODE
if ($exitCode -ne 0) {
    throw "Compilation failed with exit code $exitCode."
}

Write-Host "[+] Build completed: build\ttd_memscan_demo.exe"
