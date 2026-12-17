$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Await-WinRT($operation, [Type]$resultType) {
    $method = [System.WindowsRuntimeSystemExtensions].GetMethods() |
        Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } |
        Select-Object -First 1
    $task = $method.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.Wait()
    return $task.Result
}

try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if (-not $request -or -not ($request.action -is [string])) { throw 'Invalid shell request' }

    if ($request.action -in @('openFiles', 'openFolder', 'saveFile')) {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.Application]::EnableVisualStyles()
    }

    $result = $null
    switch ($request.action) {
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
        'ocrPage' {
            $target = [string]$request.path
            if (-not [System.IO.Path]::IsPathRooted($target)) { throw 'Invalid OCR image path' }
            $target = [System.IO.Path]::GetFullPath($target)
            Add-Type -AssemblyName System.Runtime.WindowsRuntime
            [void][Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
            [void][Windows.Storage.Streams.IRandomAccessStreamWithContentType,Windows.Storage.Streams,ContentType=WindowsRuntime]
            [void][Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
            [void][Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
            [void][Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime]
            [void][Windows.Media.Ocr.OcrResult,Windows.Media.Ocr,ContentType=WindowsRuntime]

            $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($target)) ([Windows.Storage.StorageFile])
            $stream = Await-WinRT ($file.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
            try {
                $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
                $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
                try {
                    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
                    if ($null -eq $engine) { throw 'No Windows OCR language is installed' }
                    $ocr = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
                    $width = [double]$decoder.PixelWidth
                    $height = [double]$decoder.PixelHeight
                    $blocks = @()
                    foreach ($line in $ocr.Lines) {
                        $words = @($line.Words)
                        if ($words.Count -eq 0) { continue }
                        $left = ($words | ForEach-Object { $_.BoundingRect.X } | Measure-Object -Minimum).Minimum
                        $top = ($words | ForEach-Object { $_.BoundingRect.Y } | Measure-Object -Minimum).Minimum
                        $right = ($words | ForEach-Object { $_.BoundingRect.X + $_.BoundingRect.Width } | Measure-Object -Maximum).Maximum
                        $bottom = ($words | ForEach-Object { $_.BoundingRect.Y + $_.BoundingRect.Height } | Measure-Object -Maximum).Maximum
                        $positions = @(foreach ($word in $words) {
                            $rect = $word.BoundingRect
                            if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
                                @{text=[string]$word.Text; box=@(($rect.X/$width), ($rect.Y/$height), ($rect.Width/$width), ($rect.Height/$height))}
                            }
                        })
                        $blocks += @{ text=[string]$line.Text; words=$positions; box=@(($left/$width), ($top/$height), (($right-$left)/$width), (($bottom-$top)/$height)) }
                    }
                    $result = @{ blocks=$blocks }
                } finally { if ($null -ne $bitmap) { $bitmap.Dispose() } }
            } finally { if ($null -ne $stream) { $stream.Dispose() } }
        }
        default { throw 'Unknown shell operation' }
    }
    [Console]::Out.Write((ConvertTo-Json -InputObject $result -Compress -Depth 8))
} catch {
    [Console]::Error.Write($_.Exception.Message)
    exit 1
}
