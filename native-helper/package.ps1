[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $LlamaDir,
    [Parameter(Mandatory)][string] $LlamaSource,
    [string] $OutputDir = (Join-Path $PSScriptRoot '../dist/native-helper'),
    [string] $DotNet = (Join-Path $env:LOCALAPPDATA 'Microsoft/dotnet/dotnet.exe'),
    [string] $Vpk = 'vpk'
)

$ErrorActionPreference = 'Stop'
$llamaTag = 'b12144'
$llamaCommit = '69ee2ecc0'
$llamaDirPath = (Resolve-Path -LiteralPath $LlamaDir).Path
$llamaSourcePath = (Resolve-Path -LiteralPath $LlamaSource).Path
$sdk = (Get-Command $DotNet -ErrorAction Stop).Source
$vpkPath = (Get-Command $Vpk -ErrorAction Stop).Source
$llvmLicense = Join-Path $llamaDirPath 'LICENSE-LLVM-OpenMP'
$env:DOTNET_ROOT = Split-Path -Parent $sdk

$vsInstaller = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer'
if (Test-Path -LiteralPath (Join-Path $vsInstaller 'vswhere.exe')) {
    $env:PATH = "$vsInstaller;$env:PATH"
}
$sdkVersion = & $sdk --version
if ($LASTEXITCODE -ne 0 -or $sdkVersion -notmatch '^10\.') {
    throw '.NET 10 SDK を指定してください。'
}
$vpkVersion = & $vpkPath --help
if ($LASTEXITCODE -ne 0 -or ($vpkVersion -join ' ') -notmatch '\b1\.2\.161\b') {
    throw 'Velopack CLI 1.2.161 を指定してください。'
}
$tagCommit = & git -C $llamaSourcePath rev-parse --short=9 "$llamaTag^{commit}"
if ($LASTEXITCODE -ne 0 -or $tagCommit -ne $llamaCommit) {
    throw "llama.cpp $llamaTag のソースを指定してください。"
}
$prevErrorAction = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$nativeVersion = & (Join-Path $llamaDirPath 'llama-server.exe') --version 2>&1
$ErrorActionPreference = $prevErrorAction
if ($LASTEXITCODE -ne 0 -or ($nativeVersion -join ' ') -notmatch "build 12144, commit $llamaCommit") {
    throw "llama-server $llamaTag の Windows Vulkan ビルドを指定してください。"
}

$props = [xml](Get-Content -Raw (Join-Path $PSScriptRoot 'Directory.Build.props'))
$version = $props.Project.PropertyGroup.Version
$out = (New-Item -ItemType Directory -Path $OutputDir -Force).FullName
if (Test-Path -LiteralPath (Join-Path $out "MockingwordHelper-$version-full.nupkg")) {
    throw "この出力先にはバージョン $version のパッケージがあります。"
}

$stage = Join-Path $out ("staging-" + [Guid]::NewGuid().ToString('N'))
$app = Join-Path $stage 'app'
try {
    New-Item -ItemType Directory -Path $app | Out-Null
    foreach ($project in 'Hosting', 'Installer') {
        $publish = Join-Path $stage $project
        & $sdk publish (Join-Path $PSScriptRoot "Mockingword.$project") -c Release -r win-x64 -p:PublishAot=true -o $publish
        if ($LASTEXITCODE -ne 0) { throw "Mockingword.$project の発行に失敗しました。" }
        $exe = if ($project -eq 'Hosting') { 'MockingwordHelper.exe' } else { 'MockingwordUpdater.exe' }
        Copy-Item -LiteralPath (Join-Path $publish $exe) -Destination $app
    }

    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../LICENSE') -Destination (Join-Path $app 'LICENSE')
    $licenses = (New-Item -ItemType Directory -Path (Join-Path $app 'licenses')).FullName
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'licenses/Velopack.txt') -Destination $licenses
    Copy-Item -LiteralPath (Join-Path $env:DOTNET_ROOT 'LICENSE.txt') -Destination (Join-Path $licenses 'dotnet-LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $env:DOTNET_ROOT 'ThirdPartyNotices.txt') -Destination (Join-Path $licenses 'dotnet-ThirdPartyNotices.txt')

    $llama = (New-Item -ItemType Directory -Path (Join-Path $app 'llama')).FullName
    $files = @(
        'llama-server.exe', 'llama-server-impl.dll', 'llama-common.dll', 'llama.dll', 'mtmd.dll',
        'ggml.dll', 'ggml-base.dll', 'ggml-vulkan.dll', 'ggml-cpu-x64.dll', 'libomp.dll'
    )
    $cpuVariants = Get-ChildItem -LiteralPath $llamaDirPath -Filter 'ggml-cpu-*.dll' -File
    $files += @($cpuVariants.Name | Where-Object { $_ -ne 'ggml-cpu-x64.dll' })
    foreach ($name in $files) {
        Copy-Item -LiteralPath (Join-Path $llamaDirPath $name) -Destination $llama
    }

    foreach ($source in 'LICENSE', 'licenses/LICENSE-jsonhpp') {
        $license = & git -C $llamaSourcePath show "${llamaTag}:$source"
        if ($LASTEXITCODE -ne 0) { throw "ライセンスを取得できませんでした: $source" }
        $target = Join-Path $llama (Split-Path -Leaf $source)
        [IO.File]::WriteAllLines($target, [string[]]$license)
    }
    Copy-Item -LiteralPath $llvmLicense -Destination $llama
    $checksums = Get-ChildItem -LiteralPath $llama -File | Sort-Object Name | ForEach-Object {
        "$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant())  $($_.Name)"
    }
    [IO.File]::WriteAllLines((Join-Path $llama 'SHA256SUMS.txt'), [string[]](@("# llama.cpp $llamaTag ($llamaCommit)") + $checksums))
    & $vpkPath --skip-updates pack --packId MockingwordHelper --packTitle 'Mockingword のネイティブヘルパー' --packVersion $version `
        --mainExe MockingwordUpdater.exe --runtime win-x64 --instLocation PerUser --framework vcredist143-x64 `
        --channel win --packDir $app --outputDir $out
    if ($LASTEXITCODE -ne 0) { throw 'Velopack の梱包に失敗しました。' }

    Get-ChildItem -LiteralPath $out -File | Where-Object { $_.Extension -in '.exe', '.nupkg', '.zip' } |
        ForEach-Object {
            $hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
            [IO.File]::WriteAllText(($_.FullName + '.sha256'), "$hash  $($_.Name)" + [Environment]::NewLine)
        }
} finally {
    $resolved = Resolve-Path -LiteralPath $stage -ErrorAction SilentlyContinue
    if ($resolved -and (Split-Path -Parent $resolved.Path) -eq $out -and
        (Split-Path -Leaf $resolved.Path) -match '^staging-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $resolved.Path -Recurse -Force
    }
}
