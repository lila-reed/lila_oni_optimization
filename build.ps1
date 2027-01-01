param(
    [string]$GameDir = $env:ONI_GAME_DIR,
    [switch]$Install,
    [switch]$Development,
    [string]$ModsDir = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Klei\OxygenNotIncluded\mods')
)
$ErrorActionPreference = 'Stop'
if (!$GameDir) {
    $steam = (Get-ItemProperty -LiteralPath 'HKCU:\Software\Valve\Steam').SteamPath
    $GameDir = Join-Path $steam 'steamapps\common\OxygenNotIncluded'
}
$managed = Join-Path $GameDir 'OxygenNotIncluded_Data\Managed'
if (!(Test-Path -LiteralPath (Join-Path $managed 'Assembly-CSharp.dll') -PathType Leaf)) {
    throw "Cannot find game assemblies under $managed. Pass -GameDir with the OxygenNotIncluded installation folder."
}
dotnet build (Join-Path $PSScriptRoot 'oni_optimization.csproj') -c Release "-p:OniManaged=$managed"
if ($LASTEXITCODE -ne 0) { throw 'Optimization mod build failed.' }

$output = Join-Path $PSScriptRoot 'bin\Release\net48'
$files = @('Lila.OniOptimization.dll', 'mod.yaml', 'mod_info.yaml') | ForEach-Object { Join-Path $output $_ }
$archive = Join-Path $PSScriptRoot 'bin\Lila.OniOptimization.zip'
Compress-Archive -LiteralPath $files -DestinationPath $archive -Force
Write-Host "Packaged $archive"
if ($Development) {
    foreach ($project in 'test/checks/fixture.csproj', 'test/probe/probe.csproj') {
        dotnet build (Join-Path $PSScriptRoot $project) -c Release "-p:OniManaged=$managed"
        if ($LASTEXITCODE -ne 0) { throw "Build failed: $project" }
    }
}
if ($Install) {
    if (Get-Process -Name OxygenNotIncluded -ErrorAction SilentlyContinue | Where-Object { !$_.HasExited -and $_.Threads.Count -gt 0 }) {
        throw 'Exit Oxygen Not Included before installing.'
    }
    $target = Join-Path $ModsDir 'Local\Lila.OniOptimization'
    New-Item -ItemType Directory -Path $target -Force | Out-Null
    Copy-Item -LiteralPath $files -Destination $target -Force
    Write-Host "Installed $target"
}
