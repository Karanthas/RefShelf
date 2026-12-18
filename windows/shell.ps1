$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if (-not $request -or -not ($request.action -is [string])) { throw 'Invalid shell request' }

    if ($request.action -in @('openFiles', 'openFolder', 'saveFile', 'confirmMigration', 'confirmUpdate')) {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.Application]::EnableVisualStyles()
    }

    $result = $null
    switch ($request.action) {
        'confirmUpdate' {
            $message = "下载并校验 RefShelf $($request.version) 的 Windows x64 安装包？成功后将退出 RefShelf 并启动安装程序。请先保存工作并退出 Agent。"
            $result = [System.Windows.Forms.MessageBox]::Show($message, '安装更新', 'OKCancel', 'Question', 'Button2') -eq [System.Windows.Forms.DialogResult]::OK
        }
        'confirmMigration' {
            $message = "来源：$($request.source)`n目标：$($request.target)`n`n复制完成并校验后，今后的修改只写入新位置。原库会保留，仍占用原磁盘空间。`n`n请在新库重新绑定项目书目自动更新。"
            $result = [System.Windows.Forms.MessageBox]::Show($message, '迁移当前库', 'OKCancel', 'Warning', 'Button2') -eq [System.Windows.Forms.DialogResult]::OK
        }
        'openFiles' {
            $dialog = [System.Windows.Forms.OpenFileDialog]::new()
            $dialog.Title = [string]$request.title
            $dialog.Filter = [string]$request.filter
            $dialog.Multiselect = $request.multiple -eq $true
            $dialog.CheckFileExists = $true
            $dialog.CheckPathExists = $true
            $dialog.DereferenceLinks = $true
            if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $result = @($dialog.FileNames) }
            else { $result = @() }
            $dialog.Dispose()
        }
        'openFolder' {
            $dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
            $dialog.Description = [string]$request.title
            $dialog.ShowNewFolderButton = $request.create -eq $true
            if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $result = [string]$dialog.SelectedPath }
            $dialog.Dispose()
        }
        'saveFile' {
            $dialog = [System.Windows.Forms.SaveFileDialog]::new()
            $dialog.Title = [string]$request.title
            $dialog.Filter = [string]$request.filter
            $dialog.FileName = [string]$request.name
            $dialog.AddExtension = $true
            $dialog.OverwritePrompt = $request.overwrite -ne $false
            $dialog.CheckPathExists = $true
            if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $result = [string]$dialog.FileName }
            $dialog.Dispose()
        }
        'copy' {
            Add-Type -AssemblyName System.Windows.Forms
            [System.Windows.Forms.Clipboard]::SetText([string]$request.text)
            $result = $true
        }
        'openSource' {
            $url = [Uri]$request.url
            if (-not $url.IsAbsoluteUri -or $url.Scheme -ne 'https' -or $url.UserInfo) { throw 'Invalid source URL' }
            Start-Process -FilePath $url.AbsoluteUri
            $result = $true
        }
        'open' {
            $target = [string]$request.path
            if (-not [System.IO.Path]::IsPathRooted($target)) { throw 'Invalid managed file path' }
            $target = [System.IO.Path]::GetFullPath($target)
            Start-Process -FilePath $target
            $result = $true
        }
        'reveal' {
            $target = [string]$request.path
            if (-not [System.IO.Path]::IsPathRooted($target)) { throw 'Invalid managed file path' }
            $target = [System.IO.Path]::GetFullPath($target)
            Start-Process -FilePath 'explorer.exe' -ArgumentList @('/select,', ('"' + $target + '"'))
            $result = $true
        }
        'openFolderPath' {
            $target = [string]$request.path
            if (-not [System.IO.Path]::IsPathRooted($target)) { throw 'Invalid managed folder path' }
            $target = [System.IO.Path]::GetFullPath($target)
            if (-not [System.IO.Directory]::Exists($target)) { throw 'Managed folder is unavailable' }
            Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $target + '"')
            $result = $true
        }
        default { throw 'Unknown shell operation' }
    }
    [Console]::Out.Write((ConvertTo-Json -InputObject $result -Compress -Depth 8))
} catch {
    [Console]::Error.Write($_.Exception.Message)
    exit 1
}
