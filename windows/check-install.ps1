param([string]$Path, [string]$Previous, [switch]$Uninstall, [switch]$Digest)
$ErrorActionPreference = 'Stop'
$target = [IO.DirectoryInfo]::new($Path)
if (!$target.Parent -or $target.FullName -notmatch '^[A-Za-z]:\\') { exit 1 }
if ($Digest) {
    $hash = (Get-FileHash -LiteralPath (Join-Path $target.FullName 'Uninstall.exe') -Algorithm SHA256).Hash
    if ($hash -notmatch '^[a-f0-9]{64}$') { exit 1 }
    [Console]::Write($hash)
    exit 0
}

# Do not follow junctions into a library, including during an in-place upgrade.
for ($dir = $target; $dir; $dir = $dir.Parent) {
    if ($dir.Exists -and (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.File]::Exists((Join-Path $dir.FullName 'library.sqlite')))) { exit 1 }
}
$base = Join-Path $env:LOCALAPPDATA 'RefShelf'
$prefs = Join-Path $base 'Preferences\host.json'
$roots = @(Join-Path $base 'Library')
if (!$Uninstall -and [IO.File]::Exists($prefs)) {
    $hostPrefs = [IO.File]::ReadAllText($prefs) | ConvertFrom-Json
    $roots += $hostPrefs.library, $hostPrefs.previous, $hostPrefs.backup
    $roots += @($hostPrefs.libraryHistory.PSObject.Properties.Name)
    $roots += @($hostPrefs.backupHistory.PSObject.Properties.Name)
}
$install = $target.FullName.TrimEnd('\') + '\'
foreach ($root in $roots) {
    if (!$root) { continue }
    $library = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
    if ($install.StartsWith($library, 'OrdinalIgnoreCase') -or
        $library.StartsWith($install, 'OrdinalIgnoreCase')) { exit 1 }
}

if ($target.Exists -and ($target.EnumerateFileSystemInfos() | Select-Object -First 1)) {
    if (!$Previous -or ![IO.File]::Exists($install + 'RefShelf.exe') -or
        ![IO.File]::Exists($install + 'Uninstall.exe')) { exit 1 }
    foreach ($entry in Get-ChildItem -LiteralPath $install -Force -Recurse) {
        if ($entry.Name -eq 'library.sqlite' -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }
    }
}
if ($Uninstall) {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($folder in 'Programs','Desktop') {
        $link = Join-Path ([Environment]::GetFolderPath($folder)) 'RefShelf Native.lnk'
        if ([IO.File]::Exists($link) -and $shell.CreateShortcut($link).TargetPath -eq ($install + 'RefShelf.exe')) {
            [IO.File]::Delete($link)
        }
    }
    exit 0
}
$target.Create()
$probe = [IO.FileStream]::new(($install + [IO.Path]::GetRandomFileName()), 'CreateNew', 'Write', 'None', 4096, 'DeleteOnClose')
$probe.Dispose()
