# Installs githost-runner on Windows, for this account only, with no administrator:
#
#   irm https://raw.githubusercontent.com/githostai/githost/main/scripts/release/install.ps1 | iex
#
# It takes the newest githost-runner release from github.com/githostai/githost, checks the zip against
# the release's SHA256SUMS, and puts githost-runner.exe in %LOCALAPPDATA%\Programs\githost-runner, which
# it adds to this account's PATH. Run again, it installs the newest over what's there, even while
# githost-runner runs: the running one sees the new version and goes on with it. It lists githost-runner
# in Settings > Apps > Installed apps, whose Uninstall runs the uninstall.ps1 it leaves in that folder:
# that deletes the folder and takes it out of PATH, as brew uninstall does on a Mac. Like brew's, it
# doesn't take the computer off githost: githost-runner leave does, and is run first.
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
# Where Installed apps finds what this account installed.
$Key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$Program"

# Installed apps' Uninstall runs this, from the folder it then deletes: PowerShell has read all of a
# script before it runs, so the file can go. It's run in a window of its own that closes when it ends,
# so what goes wrong is said in a box, where it can be read.
$UninstallScript = @'
$ErrorActionPreference = 'Stop'
$Program = 'githost-runner'
$Folder = Join-Path $env:LOCALAPPDATA "Programs\$Program"
$Key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$Program"
function Stop-Uninstall([string]$text) {
    # For whoever runs it where nobody sees a box, such as release.yml's trial.
    [Console]::Error.WriteLine($text)
    Add-Type -AssemblyName PresentationFramework
    [System.Windows.MessageBox]::Show($text, "Uninstall $Program") | Out-Null
    exit 1
}
# Windows can hold a program's file for a moment after the program ends, as a virus scanner does with one just run.
# So neither what's running nor what can't be deleted is final at the first look.
Write-Host "Uninstalling $Program..."
$until = (Get-Date).AddSeconds(5)
# A copy renamed aside by an upgrade can still be running too.
function Get-Running {
    Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and $_.Path.StartsWith("$Folder\", [System.StringComparison]::OrdinalIgnoreCase)
    }
}
while (($running = @(Get-Running)) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 500 }
if ($running) {
    $which = ($running | ForEach-Object { "$($_.ProcessName) ($($_.Id))" }) -join ', '
    Stop-Uninstall "$Program is running: $which. Stop it with Ctrl-C where it runs, then uninstall it again."
}
Set-Location $env:TEMP
# The programs first, and this script with the folder at the end: while a program can't be deleted, Installed apps
# still has something to run.
$until = (Get-Date).AddSeconds(20)
while (Test-Path $Folder) {
    try {
        Get-ChildItem -Path $Folder -Filter "$Program.exe*" | Remove-Item -Force
        Remove-Item -Recurse -Force $Folder
    } catch {
        $why = $_
        # A program Windows still has in memory, though it has ended, can't be deleted, and can be renamed: out of the
        # folder, into the one for temporary files.
        Get-ChildItem -Path $Folder -Filter "$Program.exe*" -ErrorAction SilentlyContinue | ForEach-Object {
            $aside = Join-Path $env:TEMP "$Program-uninstalled-$([guid]::NewGuid().ToString('N')).exe"
            Move-Item -LiteralPath $_.FullName -Destination $aside -ErrorAction SilentlyContinue
        }
        if ((Get-Date) -ge $until) { Stop-Uninstall "Couldn't delete ${Folder}: $why" }
        Start-Sleep -Milliseconds 500
    }
}
$parts = @([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' | Where-Object { $_ -ne '' -and $_ -ne $Folder })
[Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')
Remove-Item -Recurse -Force $Key -ErrorAction SilentlyContinue
'@

function Get-Target {
    # The machine's own kind, not this PowerShell's: a 64-bit Arm Windows also runs x64 PowerShell.
    $arch = (Get-CimInstance Win32_Processor | Select-Object -First 1).Architecture
    switch ($arch) {
        9 { 'x86_64-pc-windows-msvc' }
        12 { 'aarch64-pc-windows-msvc' }
        default { throw "$Program runs on 64-bit Windows, x64 or Arm, and this computer is neither." }
    }
}

function Get-Newest {
    # As Homebrew's formula names it. GitHub's API would say too, but answers an address only 60 times an hour, and
    # everyone in an office or on a VPN may share one.
    $formula = (New-Object System.Net.WebClient).DownloadString("https://raw.githubusercontent.com/githostai/homebrew-tap/HEAD/Formula/$Program.rb")
    if ($formula -notmatch '(?m)^\s*version "([0-9][0-9.]*)"') { throw "Couldn't tell which $Program is the newest." }
    return $Matches[1]
}

$target = Get-Target
if ($env:GITHOST_RUNNER_FROM) {
    if (-not $env:GITHOST_RUNNER_VERSION) { throw 'GITHOST_RUNNER_FROM needs GITHOST_RUNNER_VERSION.' }
    $version = $env:GITHOST_RUNNER_VERSION
    $zipName = "$Program-$version-$target.zip"
    $zipUrl = ([uri](Join-Path $env:GITHOST_RUNNER_FROM $zipName)).AbsoluteUri
    $sumsUrl = ([uri](Join-Path $env:GITHOST_RUNNER_FROM 'SHA256SUMS')).AbsoluteUri
} else {
    $version = if ($env:GITHOST_RUNNER_VERSION) { $env:GITHOST_RUNNER_VERSION } else { Get-Newest }
    $zipName = "$Program-$version-$target.zip"
    $from = "https://github.com/$Repo/releases/download/runner-v$version"
    $zipUrl = "$from/$zipName"
    $sumsUrl = "$from/SHA256SUMS"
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

$uninstaller = Join-Path $Folder 'uninstall.ps1'
Set-Content -Path $uninstaller -Value $UninstallScript -Encoding utf8
if (-not (Test-Path $Key)) { New-Item -Path $Key -Force | Out-Null }
$entry = [ordered]@{
    DisplayName = $Program
    DisplayVersion = $version
    Publisher = 'githost'
    DisplayIcon = $exe
    InstallLocation = $Folder
    URLInfoAbout = 'https://githost.ai/docs/using/agents#set-up-a-computer-to-run-agents'
    UninstallString = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$uninstaller`""
}
foreach ($name in $entry.Keys) { New-ItemProperty -Path $Key -Name $name -Value $entry[$name] -PropertyType String -Force | Out-Null }
foreach ($name in 'NoModify', 'NoRepair') { New-ItemProperty -Path $Key -Name $name -Value 1 -PropertyType DWord -Force | Out-Null }

& $exe --version
Write-Host "Installed. Next: $Program join"
