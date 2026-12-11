# Build test APK: WebView host loading apps/client/dist from assets/www.
# Toolchain: Android SDK build-tools 36.0.0 (aapt2, d8, zipalign, apksigner)
# + platform android-34. No Gradle (test-only artifact).
$ErrorActionPreference = 'Stop'
# Repository root derived from this script's own location (test-app/..), so
# the build works from any checkout instead of the author's absolute path
# (CodeRabbit finding, PR #18).
$root = Split-Path -Parent $PSScriptRoot
$ta = Join-Path $root 'test-app'
$build = Join-Path $ta 'build'
$sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$bt = Join-Path $sdk 'build-tools\36.0.0'
$androidJar = Join-Path $sdk 'platforms\android-34\android.jar'
$keystore = Join-Path $env:USERPROFILE '.android\debug.keystore'

# 0. rebuild the web client first: this script only stages apps\client\dist,
#    so a stale dist silently ships an old bundle (hit this once on 2026-12-11
#    with the /3 base-url fix).
& pnpm --dir $root --filter @omp/client build 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { throw ("client build failed: exit $LASTEXITCODE") }

# clean build dir
if (Test-Path $build) { Remove-Item -Recurse -Force $build }
New-Item -ItemType Directory -Force -Path $build | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $build 'gen') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $build 'classes') | Out-Null

# 1. stage web dist as assets/www (aapt2 -A takes the parent of 'www')
$assetsRoot = Join-Path $build 'assets-root'
New-Item -ItemType Directory -Force -Path (Join-Path $assetsRoot 'www') | Out-Null
Copy-Item -Recurse -Force (Join-Path $root 'apps\client\dist\*') (Join-Path $assetsRoot 'www')
# WebView file:// origin is "null": Vite's crossorigin attribute on
# <script type="module">/<link rel=stylesheet> triggers a CORS check that
# fails for file URLs (ERR failed / blocked). Strip the attribute in the
# staged copy only - the dist itself is untouched.
$idx = Join-Path $assetsRoot 'www\index.html'
$html = Get-Content -Raw $idx
$html = $html -replace ' crossorigin', ''
Set-Content -NoNewline -Encoding utf8NoBOM $idx $html

# 2. aapt2 link -> base APK with assets baked in + R.java
$baseApk = Join-Path $build 'base.apk'
$linkOut = & (Join-Path $bt 'aapt2.exe') link -o $baseApk -I $androidJar `
  --manifest (Join-Path $ta 'app\src\main\AndroidManifest.xml') `
  -A $assetsRoot `
  --java (Join-Path $build 'gen') `
  --min-sdk-version 26 --target-sdk-version 34 2>&1
if (-not (Test-Path $baseApk)) { throw ("aapt2 link failed: " + ($linkOut | Out-String)) }

# 3. javac (R.java + MainActivity)
$srcs = @(
  (Join-Path $build 'gen\com\omp\testapp\R.java'),
  (Join-Path $ta 'app\src\main\java\com\omp\testapp\MainActivity.java')
)
$javacOut = & javac -nowarn -classpath $androidJar -d (Join-Path $build 'classes') $srcs 2>&1
if ($LASTEXITCODE -ne 0) { throw ("javac failed: " + ($javacOut | Out-String)) }

# 4. d8 -> classes.dex (all class files, incl. anonymous inner classes)
$dexDir = Join-Path $build 'dex-out'
New-Item -ItemType Directory -Force -Path $dexDir | Out-Null
$classFiles = Get-ChildItem -Recurse -Filter *.class (Join-Path $build 'classes') | ForEach-Object { $_.FullName }
$d8Out = & (Join-Path $bt 'd8.bat') --min-api 26 --output $dexDir @classFiles 2>&1
$dex = Join-Path $dexDir 'classes.dex'
if (-not (Test-Path $dex)) { throw ("d8 failed: " + ($d8Out | Out-String)) }

# 5. assemble APK: copy base.apk entries with FORWARD-SLASH names (aapt2 on
#    Windows wrote '\' asset paths -> Android ERR_FILE_NOT_FOUND), then add
#    classes.dex. Android asset paths MUST use '/'.
$unsigned = Join-Path $build 'unsigned.apk'
if (Test-Path $unsigned) { Remove-Item $unsigned -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$src = [System.IO.Compression.ZipFile]::OpenRead($baseApk)
$dst = [System.IO.Compression.ZipFile]::Open($unsigned, 'Create')
try {
  foreach ($e in $src.Entries) {
    $name = $e.FullName.Replace('\', '/')
    # resources.arsc MUST stay uncompressed + aligned (Android R+ install
    # rule); ZipFile.CreateEntry defaults to Deflate, so pin NoCompression
    # for .arsc explicitly.
    $lvl = [System.IO.Compression.CompressionLevel]::Optimal
    if ($name.EndsWith('.arsc')) { $lvl = [System.IO.Compression.CompressionLevel]::NoCompression }
    $e2 = $dst.CreateEntry($name, $lvl)
    $es = $e2.Open(); $ins = $e.Open()
    try { $ins.CopyTo($es) } finally { $ins.Dispose(); $es.Dispose() }
  }
  # classes.dex
  $e3 = $dst.CreateEntry('classes.dex')
  $es3 = $e3.Open()
  try { $es3.Write([System.IO.File]::ReadAllBytes($dex), 0, (Get-Item $dex).Length) } finally { $es3.Dispose() }
} finally { $src.Dispose(); $dst.Dispose() }

# 6. zipalign
$aligned = Join-Path $build 'aligned.apk'
$zaOut = & (Join-Path $bt 'zipalign.exe') -f -p -v 4 $unsigned $aligned 2>&1
if ($LASTEXITCODE -ne 0) { throw ("zipalign failed: " + ($zaOut | Out-String)) }

# 7. sign with debug keystore
$signed = Join-Path $build 'omp-test.apk'
$asOut = & (Join-Path $bt 'apksigner.bat') sign --ks $keystore --ks-pass pass:android --ks-key-alias AndroidDebugKey --key-pass pass:android --out $signed $aligned 2>&1
if ($LASTEXITCODE -ne 0) { throw ("apksigner failed: " + ($asOut | Out-String)) }
if (-not (Test-Path $signed)) { throw 'signing produced no APK' }
Write-Output ('OK ' + $signed + ' ' + (Get-Item $signed).Length + ' bytes')