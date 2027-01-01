#Requires -Version 7
# Phase 0 spike build for TinyASR (ADR-040). NOT part of the product build.
# Builds libtinyasr.a from vendored sources (core/rust/vendor/tinyasr) for
# aarch64-linux-android/API 24, then the JNI shim libomp_asr.so for the spike
# harness in core/rust/spikes/tinyasr-android. Artifacts are gitignored and
# not linked into apps/mobile.
#
# Usage:
#   pwsh -File build-android-asr.ps1 [-NdkVersion 28.2.13676358] [-ApiLevel 24] [-ModelsDir <dir>]
#
# -ModelsDir copies en-ru-uk.tzf.gz and silero_vad.onnx.gz into the spike
# assets dir (models are never committed).
[CmdletBinding()]
param(
    [string]$NdkVersion = "28.2.13676358",
    [string]$ApiLevel = "24",
    [string]$ModelsDir = ""
)

$ErrorActionPreference = "Stop"
$coreRust = $PSScriptRoot
$repoRoot = Split-Path (Split-Path $coreRust -Parent) -Parent
$vendor = Join-Path $coreRust "vendor\tinyasr"
$spike = Join-Path $coreRust "spikes\tinyasr-android"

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

# --- Build libtinyasr.a ------------------------------------------------------
# The vendored crate lives inside the core/rust Cargo workspace directory but
# is not a workspace member. Build from a temporary copy so the product
# workspace manifest (core/rust/Cargo.toml) is not touched.
# Unique staging dir per run: parallel builds never share or delete each other's copy.
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("omp-tinyasr-build-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $stage -Force | Out-Null
$targetRoot = Join-Path $coreRust "target"

try {
    Copy-Item -Recurse -Force (Join-Path $vendor "*") $stage
    # cargo reads rust-toolchain.toml from the current directory; keep the repository's
    # toolchain pin in the staging copy, which lies outside core/rust.
    Copy-Item -Force (Join-Path $coreRust "rust-toolchain.toml") (Join-Path $stage "rust-toolchain.toml")
    $env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $clang
    $env:CC_AARCH64_LINUX_ANDROID = $clang
    $env:AR_AARCH64_LINUX_ANDROID = $llvmAr

    Push-Location $stage
    try {
        cargo build --release --features c-api --target aarch64-linux-android --target-dir $targetRoot
        if ($LASTEXITCODE -ne 0) { throw "cargo build failed (exit $LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
    $staticLib = Join-Path $targetRoot "aarch64-linux-android\release\libtinyasr.a"
    if (-not (Test-Path $staticLib)) { throw "built library not found: $staticLib" }
} finally {
    if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
}

# --- Build JNI shim ----------------------------------------------------------
$jniShim = Join-Path $spike "native\omp_asr_jni.c"
$jniLibsDir = Join-Path $spike "app\src\main\jniLibs\arm64-v8a"
New-Item -ItemType Directory -Force -Path $jniLibsDir | Out-Null
$shimSo = Join-Path $jniLibsDir "libomp_asr.so"

# Use the NDK sysroot jni.h: the JDK win32 jni_md.h uses __declspec, which the
# aarch64-linux-android clang target rejects.
$jniInc = Join-Path $ndkHome "toolchains\llvm\prebuilt\windows-x86_64\sysroot\usr\include"
if (-not (Test-Path (Join-Path $jniInc "jni.h"))) { throw "jni.h not found under $jniInc" }

& $clang -shared -O2 -fPIC -std=c11 `
    "-I$jniInc" "-I$vendor\include" `
    $jniShim $staticLib -o $shimSo -lm
if ($LASTEXITCODE -ne 0) { throw "shim build failed (exit $LASTEXITCODE)" }

# --- Optional model assets ---------------------------------------------------
if ($ModelsDir) {
    $assetsDir = Join-Path $spike "app\src\main\assets\models"
    New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null
    foreach ($name in @("en-ru-uk.tzf.gz", "silero_vad.onnx.gz")) {
        $srcFile = Join-Path $ModelsDir $name
        if (-not (Test-Path $srcFile)) { throw "model not found: $srcFile" }
        Copy-Item -Force $srcFile (Join-Path $assetsDir $name)
    }
}

Write-Host "libtinyasr.a: $staticLib ($([math]::Round((Get-Item $staticLib).Length / 1MB, 2)) MB)"
Write-Host "libomp_asr.so: $shimSo ($([math]::Round((Get-Item $shimSo).Length / 1KB, 1)) KB)"
