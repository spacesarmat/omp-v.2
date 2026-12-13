#Requires -Version 7
# Cross-build the omp-ffi cdylib for aarch64-linux-android (plan Phase 4,
# Task 4). WINDOWS HOST REQUIRED: the script resolves the NDK's
# windows-x86_64 prebuilt toolchain layout and clang.cmd; on Linux/macOS the
# NDK layout differs and this script does not apply (CodeRabbit PR #25,
# thread 8). NDK is resolved from ANDROID_NDK_HOME or ANDROID_HOME/<sdk>/ndk/
# <NdkVersion> (same convention as the Phase 3 spike script
# spikes/rqbit-android/build-android.ps1).
#
# Usage:
#   pwsh -File build-android-ffi.ps1 [-NdkVersion 28.2.13676358] [-ApiLevel 24] [-DebugBuild] [-Librqbit]
#
# -Librqbit (plan Task 14, R14-2): enables the omp-ffi `librqbit` feature
# (passthrough to omp-engine/librqbit — the production rust-local backend,
# librqbit 9.1.0/tokio). Without it the cdylib builds the feature-off
# StubEngine configuration (~0.67 MB baseline). The artifact name is the
# same either way; the configuration is a build-time decision (record which
# one produced a packaged .so in the task report).
#
# Artifact (release): target/aarch64-linux-android/release/libomp_ffi.so
# The target dir is pinned via --target-dir so the reported artifact path
# always matches Cargo's actual output, even when CARGO_TARGET_DIR is set
# (CodeRabbit PR #25, thread 9).
# This script is the reproducible build command referenced by
# core/rust/bindings/README.md and the R1 doc (plan Task 7).
[CmdletBinding()]
param(
    [string]$NdkVersion = "28.2.13676358",
    [string]$ApiLevel = "24",
    [switch]$DebugBuild,
    [switch]$Librqbit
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
# Pin the target dir so the artifact check below always inspects the
# directory Cargo actually builds into (CARGO_TARGET_DIR is overridden
# deliberately: the documented artifact path is part of the contract).
$targetRoot = Join-Path $PSScriptRoot "target"
$profileDir = if ($DebugBuild) { "debug" } else { "release" }
$targetDir = Join-Path $targetRoot "aarch64-linux-android" $profileDir
$cargoArgs = @(
    "build", "-p", "omp-ffi",
    "--target", "aarch64-linux-android",
    "--target-dir", $targetRoot
)
if (-not $DebugBuild) { $cargoArgs += "--release" }
if ($Librqbit) { $cargoArgs += @("--features", "librqbit") }

$config = if ($Librqbit) { "librqbit ON (production rust-local backend)" } else { "librqbit OFF (StubEngine)" }
Write-Host "cargo $($cargoArgs -join ' ') (clang: $clang) [config: $config]"
cargo @cargoArgs
if ($LASTEXITCODE -ne 0) { throw "cargo build failed (exit $LASTEXITCODE)" }

# cdylib artifact: libomp_ffi.so (Android/ELF naming, no host .exe suffix).
$so = Join-Path $targetDir "libomp_ffi.so"
if (-not (Test-Path $so)) { throw "built library not found: $so" }

$size = [math]::Round((Get-Item $so).Length / 1MB, 2)
Write-Host "built: $((Get-Item $so).FullName) ($size MB) [config: $config]"