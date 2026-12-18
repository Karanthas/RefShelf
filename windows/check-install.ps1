param([string]$Path, [string]$Previous)
$ErrorActionPreference = 'Stop'
$target = [IO.DirectoryInfo]::new($Path)
if (!$target.Parent -or $target.FullName -notmatch '^[A-Za-z]:\\') { exit 1 }

# Do not follow junctions into a library, including during an in-place upgrade.
for ($dir = $target; $dir; $dir = $dir.Parent) {
    if ($dir.Exists -and (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.File]::Exists((Join-Path $dir.FullName 'library.sqlite')))) { exit 1 }
}
$base = Join-Path $env:LOCALAPPDATA 'RefShelf'
$prefs = Join-Path $base 'Preferences\host.json'
$roots = @(Join-Path $base 'Library')
if ([IO.File]::Exists($prefs)) {
    $hostPrefs = [IO.File]::ReadAllText($prefs) | ConvertFrom-Json
    $roots += $hostPrefs.library, $hostPrefs.backup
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
$target.Create()
$probe = [IO.FileStream]::new(($install + [IO.Path]::GetRandomFileName()), 'CreateNew', 'Write', 'None', 4096, 'DeleteOnClose')
$probe.Dispose()
