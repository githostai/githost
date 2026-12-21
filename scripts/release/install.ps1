# Installs githost-runner on Windows, for this account only, with no administrator:
#
#   irm https://raw.githubusercontent.com/githostai/githost/main/scripts/release/install.ps1 | iex
#
# It takes the newest githost-runner release from github.com/githostai/githost, checks the zip against
# the release's SHA256SUMS, and puts githost-runner.exe in %LOCALAPPDATA%\Programs\githost-runner, which
# it adds to this account's PATH. Run again, it installs the newest over what's there, even while
# githost-runner runs: the running one sees the new version and goes on with it. To remove it, delete
# that folder and take it out of PATH (the guide says how).
#
# $env:GITHOST_RUNNER_VERSION = '0.1.0' installs that version instead of the newest.
# $env:GITHOST_RUNNER_FROM = a folder holding the zips and SHA256SUMS installs from there instead, with
# GITHOST_RUNNER_VERSION saying which (release.yml's trial installs what it built this way).
#
# It's PowerShell, not TypeScript as githost's other scripts are, because it's what every Windows has.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Program = 'githost-runner'
$Repo = 'githostai/githost'
$Folder = Join-Path $env:LOCALAPPDATA "Programs\$Program"

function Get-Target {
    # The machine's own kind, not this PowerShell's: a 64-bit Arm Windows also runs x64 PowerShell.
    $arch = (Get-CimInstance Win32_Processor | Select-Object -First 1).Architecture
    switch ($arch) {
        9 { 'x86_64-pc-windows-msvc' }
        12 { 'aarch64-pc-windows-msvc' }
        default { throw "$Program runs on 64-bit Windows, x64 or Arm, and this computer is neither." }
    }
}

function Get-Release {
    $headers = @{ 'User-Agent' = "$Program-install"; 'Accept' = 'application/vnd.github+json' }
    if ($env:GITHOST_RUNNER_VERSION) {
        return Invoke-RestMethod -Headers $headers "https://api.github.com/repos/$Repo/releases/tags/runner-v$($env:GITHOST_RUNNER_VERSION)"
    }
    # githost's server has releases of its own (v*), so the newest of githost-runner's is looked for by its tag.
    $all = Invoke-RestMethod -Headers $headers "https://api.github.com/repos/$Repo/releases?per_page=100"
    $mine = $all | Where-Object { $_.tag_name -like 'runner-v*' -and -not $_.draft -and -not $_.prerelease }
    if (-not $mine) { throw "No release of $Program was found on github.com/$Repo." }
    return $mine | Sort-Object { [version]($_.tag_name -replace '^runner-v', '') } -Descending | Select-Object -First 1
}

$target = Get-Target
if ($env:GITHOST_RUNNER_FROM) {
    if (-not $env:GITHOST_RUNNER_VERSION) { throw 'GITHOST_RUNNER_FROM needs GITHOST_RUNNER_VERSION.' }
    $version = $env:GITHOST_RUNNER_VERSION
    $zipName = "$Program-$version-$target.zip"
    $zipUrl = ([uri](Join-Path $env:GITHOST_RUNNER_FROM $zipName)).AbsoluteUri
    $sumsUrl = ([uri](Join-Path $env:GITHOST_RUNNER_FROM 'SHA256SUMS')).AbsoluteUri
} else {
    $release = Get-Release
    $version = $release.tag_name -replace '^runner-v', ''
    $zipName = "$Program-$version-$target.zip"
    $zipUrl = ($release.assets | Where-Object { $_.name -eq $zipName }).browser_download_url
    $sumsUrl = ($release.assets | Where-Object { $_.name -eq 'SHA256SUMS' }).browser_download_url
    if (-not $zipUrl -or -not $sumsUrl) { throw "$Program $version has no $zipName or SHA256SUMS." }
}

$work = Join-Path ([System.IO.Path]::GetTempPath()) "$Program-install-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $work | Out-Null
try {
    Write-Host "Downloading $Program $version for $target"
    $zip = Join-Path $work $zipName
    $sumsFile = Join-Path $work 'SHA256SUMS'
    # file:// for a folder, as well as https://.
    (New-Object System.Net.WebClient).DownloadFile($zipUrl, $zip)
    (New-Object System.Net.WebClient).DownloadFile($sumsUrl, $sumsFile)
    $sums = Get-Content -Raw $sumsFile
    $want = ($sums -split "`n" | Where-Object { $_ -match "^([0-9a-f]{64})\s+\*?$([regex]::Escape($zipName))\s*$" } | ForEach-Object { $Matches[1] }) | Select-Object -First 1
    $have = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLowerInvariant()
    if (-not $want -or $want -ne $have) { throw "$zipName doesn't match its sum in SHA256SUMS: not installing it." }

    $unpacked = Join-Path $work 'unpacked'
    Expand-Archive -Path $zip -DestinationPath $unpacked
    New-Item -ItemType Directory -Force -Path $Folder | Out-Null
    $exe = Join-Path $Folder "$Program.exe"
    # A running program can't be written over on Windows, but it can be renamed: the one running keeps
    # running from its new name, and the next install removes it.
    Get-ChildItem -Path $Folder -Filter "$Program.exe.old-*" -ErrorAction SilentlyContinue | ForEach-Object {
        Remove-Item -Force $_.FullName -ErrorAction SilentlyContinue
    }
    if (Test-Path $exe) {
        Rename-Item -Path $exe -NewName "$Program.exe.old-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
    }
    Copy-Item (Join-Path $unpacked "$Program.exe") $exe
    Copy-Item (Join-Path $unpacked 'LICENSE') (Join-Path $Folder 'LICENSE') -Force
    # Downloaded by this script, not a browser: nothing to mark, but a copy from a marked zip would carry it.
    Unblock-File -Path $exe
} finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($userPath -split ';' | Where-Object { $_ -ne '' })
if ($parts -notcontains $Folder) {
    [Environment]::SetEnvironmentVariable('Path', (($parts + $Folder) -join ';'), 'User')
    Write-Host "Added $Folder to your PATH. Open a new terminal for it to take."
}
if (($env:Path -split ';') -notcontains $Folder) { $env:Path = "$env:Path;$Folder" }

& $exe --version
Write-Host "Installed. Next: $Program join"
