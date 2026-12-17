$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if (-not $request -or -not ($request.action -is [string])) { throw 'Invalid agent request' }
    $result = $null
    switch ($request.action) {
        'approve' {
            Add-Type -AssemblyName System.Windows.Forms
            Add-Type -AssemblyName System.Drawing
            [System.Windows.Forms.Application]::EnableVisualStyles()
            function Safe-Line([object]$value) {
                $text = [string]$value
                return [System.Text.RegularExpressions.Regex]::Replace($text, '[\x00-\x1F\x7F]', '�')
            }
            $process = Get-Process -Id ([int]$request.processID) -ErrorAction Stop
            $identity = (Safe-Line $process.ProcessName) + ' (PID ' + [string]$process.Id + ')'
            $paperTitles = @{}
            foreach ($paper in @($request.papers)) { $paperTitles[[string]$paper.id] = Safe-Line $paper.title }
            $details = [System.Collections.Generic.List[string]]::new()
            foreach ($paper in @($request.papers)) {
                $details.Add('文献 · ' + (Safe-Line $paper.title))
                $details.Add('ID · ' + (Safe-Line $paper.id))
                $details.Add('')
            }
            foreach ($source in @($request.sources)) { $details.Add('PDF · ' + (Safe-Line $source)); $details.Add('') }
            foreach ($merge in @($request.merges)) {
                $details.Add('保留 · ' + $paperTitles[[string]$merge.target])
                $details.Add('ID · ' + (Safe-Line $merge.target))
                $details.Add('← 合入 · ' + $paperTitles[[string]$merge.source])
                $details.Add('ID · ' + (Safe-Line $merge.source))
                $details.Add('')
            }
            $permissionLabels = @{
                metadata='查阅书目'; evidence='读取原文和位置'; fulltext='导出全文'; bib='导出引用';
                year='补空缺年份、查看记录和撤销'; import='收录指定 PDF、查看记录和撤销'; merge='合并指定文献、查看差异和撤销'
            }
            $permissions = @($request.permissions | ForEach-Object { Safe-Line $permissionLabels[[string]$_] }) -join '、'
            $contentNotice = if (@($request.permissions) -contains 'evidence' -or @($request.permissions) -contains 'fulltext') {
                "`r`n所选原文可能会发送给请求任务使用的模型。"
            } else { '' }
            $form = [System.Windows.Forms.Form]::new()
            $form.Text = 'RefShelf 本地任务授权'
            $form.StartPosition = 'CenterScreen'
            $form.Size = [System.Drawing.Size]::new(560, 530)
            $form.MinimizeBox = $false
            $form.MaximizeBox = $false
            $form.ShowIcon = $false
            $summary = [System.Windows.Forms.Label]::new()
            $summary.Location = [System.Drawing.Point]::new(18, 16)
            $summary.Size = [System.Drawing.Size]::new(510, 76)
            $summary.Text = "允许本次文献任务？`r`n请求进程 · $identity`r`n有效期 · 最多 10 分钟，可在文献库菜单结束授权$contentNotice"
            $details.Insert(0, "文献库 · $(Safe-Line $request.library)`r`n项目 · $(Safe-Line $request.project)`r`n权限 · $permissions`r`n")
            $box = [System.Windows.Forms.TextBox]::new()
            $box.Location = [System.Drawing.Point]::new(18, 98)
            $box.Size = [System.Drawing.Size]::new(510, 332)
            $box.Multiline = $true
            $box.ReadOnly = $true
            $box.ScrollBars = 'Vertical'
            $box.WordWrap = $true
            $box.Text = $details -join "`r`n"
            $deny = [System.Windows.Forms.Button]::new()
            $deny.Text = '拒绝'
            $deny.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
            $deny.Location = [System.Drawing.Point]::new(342, 446)
            $allow = [System.Windows.Forms.Button]::new()
            $allow.Text = '允许本次任务'
            $allow.DialogResult = [System.Windows.Forms.DialogResult]::OK
            $allow.Location = [System.Drawing.Point]::new(430, 446)
            $allow.Size = [System.Drawing.Size]::new(98, 28)
            $form.Controls.AddRange(@($summary, $box, $deny, $allow))
            $form.CancelButton = $deny
            $form.ActiveControl = $deny
            $result = $form.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK
            $form.Dispose()
        }
        default { throw 'Unknown agent request' }
    }
    [Console]::Out.Write((ConvertTo-Json -InputObject $result -Compress -Depth 8))
} catch {
    [Console]::Error.Write($_.Exception.Message)
    exit 1
}
