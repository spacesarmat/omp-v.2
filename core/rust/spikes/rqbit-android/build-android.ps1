#Requires -Version 7
# Cross-build rqbit-android-spike for aarch64-linux-android (plan Phase 3).
# Machine-agnostic: NDK resolved from ANDROID_NDK_HOME or ANDROID_HOME/<sdk>/ndk/<NdkVersion>.
#
# Usage:
#   pwsh -File build-android.ps1 [-NdkVersion 28.2.13676358] [-ApiLevel 24] [-DebugBuild]
[CmdletBinding()]
param(
    [string]$NdkVersion = "28.2.13676358",
    [string]$ApiLevel = "24",
    [switch]$DebugBuild
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

# --- Resolve NDK -------------------------------------------------------------
$ndkHome = $env:ANDROID_NDK_HOME
if (-not $ndkHome) {
    $sdk = $env:ANDROID_HOME
    if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA "Android\Sdk" }
    $ndkHome = Join-Path $sdk "ndk\$NdkVersion"
}
if (-not (Test-Path $ndkHome)) { throw "NDK not found: $ndkHome (set ANDROID_NDK_HOME)" }

$llvmBin = Join-Path $ndkHome "toolchains\llvm\prebuilt\windows-x86_64\bin"
$clang = Join-Path $llvmBin "aarch64-linux-android${ApiLevel}-clang.cmd"
$llvmAr = Join-Path $llvmBin "llvm-ar.exe"
if (-not (Test-Path $clang)) { throw "clang not found: $clang" }
if (-not (Test-Path $llvmAr)) { throw "llvm-ar not found: $llvmAr" }

# --- Toolchain target --------------------------------------------------------
rustup target list --installed | ForEach-Object {
    if ($_ -eq "aarch64-linux-android") { $script:targetInstalled = $true }
}
if (-not $script:targetInstalled) {
    Write-Host "installing rust target aarch64-linux-android..."
    rustup target add aarch64-linux-android
    if ($LASTEXITCODE -ne 0) { throw "rustup target add failed" }
}

# --- Linker/compiler env (cargo env-var config, no committed .cargo/config) ---
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $clang
$env:CC_AARCH64_LINUX_ANDROID = $clang
$env:AR_AARCH64_LINUX_ANDROID = $llvmAr

# --- Build -------------------------------------------------------------------
$targetDir = if ($DebugBuild) { "target\aarch64-linux-android\debug" } else { "target\aarch64-linux-android\release" }
$cargoArgs = @("build", "--target", "aarch64-linux-android")
if (-not $DebugBuild) { $cargoArgs += "--release" }

Write-Host "cargo $($cargoArgs -join ' ') (clang: $clang)"
cargo @cargoArgs
if ($LASTEXITCODE -ne 0) { throw "cargo build failed (exit $LASTEXITCODE)" }

$bin = Join-Path $targetDir "rqbit-android-spike"
if (-not (Test-Path $bin)) { $bin += ".exe" }  # cargo may add .exe depending on host
if (-not (Test-Path $bin)) { throw "built binary not found in $targetDir" }

$size = [math]::Round((Get-Item $bin).Length / 1MB, 2)
Write-Host "built: $((Get-Item $bin).FullName) ($size MB)"
Write-Host "plan Phase 3 checklist: 'фиксируем фактические версии зависимостей' -> see Cargo.lock"