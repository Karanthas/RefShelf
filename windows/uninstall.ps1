# Embedded by the Rust host. Only the host can grant the second step after
# it has closed SQLite and validated every library again.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$done = @()
$started = $false

function Assert-Local([string]$path, [bool]$recycle = $true) {
    if ($path -notmatch '^[a-z]:\\' -or ($recycle -and ([IO.DriveInfo]::new($path)).DriveType -ne 'Fixed')) {
        throw "此位置无法安全回收，请手动处理 $path"
    }
    for ($dir = [IO.DirectoryInfo]::new($path); $dir; $dir = $dir.Parent) {
        if (!$dir.Exists -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "目录缺失或包含链接 $path"
        }
    }
}

function Get-Tree([IO.DirectoryInfo]$dir) {
    foreach ($entry in $dir.EnumerateFileSystemInfos()) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "发现重解析点 $entry" }
        $entry
        if ($entry -is [IO.DirectoryInfo]) { Get-Tree $entry }
    }
}

function Test-App {
    Assert-Local $app $portable
    if (!(Test-Path -LiteralPath "$app\RefShelf.exe" -PathType Leaf)) { throw '应用位置已变化' }
    foreach ($proc in Get-Process -Name 'refshelf-agent','RefShelf' -ErrorAction SilentlyContinue) {
        if ($proc.Id -ne $request.parent -and $proc.Path -in @("$app\RefShelf.exe","$app\refshelf-agent.exe")) {
            throw '请先退出其他 RefShelf 窗口及 Agent'
        }
    }
    $reg = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\RefShelfNative' -ErrorAction SilentlyContinue
    $items = @(Get-Tree $app)
    if ($items.Name -contains 'library.sqlite') { throw '程序目录中有文献库，已停止卸载' }
    if (!$portable) {
        if ($reg.InstallLocation -ne $app -or $reg.DisplayVersion -ne $request.version -or
            $reg.UninstallString -ne ('"' + $uninstaller + '"') -or
            $reg.UninstallSHA256 -ne (Get-FileHash -LiteralPath $uninstaller -Algorithm SHA256).Hash) {
            throw '无法验证安装记录和卸载程序，请使用原安装包修复后重试'
        }
        return
    }
    if ($reg.InstallLocation -eq $app -or (Split-Path -Leaf $app) -cne 'RefShelf' -or
        ![IO.File]::Exists($manifest) -or (Get-FileHash -LiteralPath $manifest).Hash -ne $manifestHash) {
        throw "无法核对便携版目录。请恢复原目录名 RefShelf 或退出后手动移除程序文件。$app"
    }
    $package = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    $files = $package.files.PSObject.Properties
    # Old manifests always shipped the Agent. A desktop-only exception also
    # requires the compiled host to identify itself as desktop-only.
    $desktopOnly = $package.agentEnabled -is [bool] -and !$package.agentEnabled
    if ($desktopOnly -eq $request.agentEnabled -or
        ($desktopOnly -and ($files['refshelf-agent.exe'] -or $files['windows\approval.ps1'])) -or
        (!$desktopOnly -and (!$files['refshelf-agent.exe'] -or !$files['windows\approval.ps1']))) {
        throw '便携版组件与程序不符'
    }
    if ($package.version -ne $request.version -or !$files['RefShelf.exe'] -or
        !$files['web\index.html']) { throw '便携版文件清单无效' }
    $count = 0
    $dirs = [Collections.Generic.HashSet[string]]::new()
    foreach ($item in $items) {
        if ($item -is [IO.DirectoryInfo] -or $item.FullName -eq $manifest) { continue }
        $name = $item.FullName.Substring($app.Length + 1)
        if (!$files[$name] -or $files[$name].Value -ne (Get-FileHash -LiteralPath $item.FullName).Hash) {
            throw "便携版有额外文件或文件已变化，请手动核对 $name"
        }
        for ($p = $item.Directory; $p.FullName -ne $app; $p = $p.Parent) { [void]$dirs.Add($p.FullName) }
        $count++
    }
    if ($count -ne @($files | ForEach-Object { $_.Name }).Count -or
        $dirs.Count -ne @($items | Where-Object { $_ -is [IO.DirectoryInfo] }).Count) {
        throw '便携版目录与清单不符，请手动核对'
    }
}

try {
    Add-Type -AssemblyName System.Windows.Forms
    $request = [Console]::ReadLine() | ConvertFrom-Json
    $parent = Get-Process -Id $request.parent
    $app = $request.app
    $manifest = "$app\.refshelf-portable.json"
    $uninstaller = "$app\Uninstall.exe"
    $portable = ![IO.File]::Exists($uninstaller)
    if ($portable -and [IO.File]::Exists($manifest)) { $manifestHash = (Get-FileHash -LiteralPath $manifest).Hash }
    Test-App
    foreach ($path in $request.libraries) { Assert-Local $path }
    $text = "退出并卸载 RefShelf $($request.version)？" + [Environment]::NewLine + $app
    $text += [Environment]::NewLine + [Environment]::NewLine
    if ($request.libraries.Count) {
        $text += "以下文献库将移到系统回收站（包括库内 PDF 和笔记）" + [Environment]::NewLine + ($request.libraries -join [Environment]::NewLine)
    } else { $text += '保留全部文献库。' }
    $text += [Environment]::NewLine + '保留独立备份、库外原件和本机设置。'
    $form = [Windows.Forms.Form]::new()
    $form.Text = '确认卸载 RefShelf'
    $form.Width = 640
    $form.Height = 370
    $form.StartPosition = 'CenterScreen'
    $details = [Windows.Forms.TextBox]::new()
    $details.Multiline = $true
    $details.ReadOnly = $true
    $details.ScrollBars = 'Vertical'
    $details.Dock = 'Fill'
    $details.Text = $text
    $buttons = [Windows.Forms.FlowLayoutPanel]::new()
    $buttons.Dock = 'Bottom'
    $buttons.FlowDirection = 'RightToLeft'
    $buttons.Height = 42
    $cancel = [Windows.Forms.Button]::new()
    $cancel.Text = '取消'
    $cancel.DialogResult = 'Cancel'
    $ok = [Windows.Forms.Button]::new()
    $ok.Text = '确认卸载'
    $ok.DialogResult = 'OK'
    $buttons.Controls.AddRange(@($cancel, $ok))
    $form.Controls.AddRange(@($details,$buttons))
    $form.CancelButton = $form.AcceptButton = $cancel
    $form.ActiveControl = $cancel
    if ($form.ShowDialog() -ne 'OK') { [Console]::WriteLine('cancel'); exit }
    $form.Dispose()

    if ($portable -or $request.libraries.Count) {
        # Require the Shell's recycling transfer flag before each delete.
        # Abort a permanent delete, including fallback when the bin is full.
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("947AAB5F-0A5C-4C13-B4D6-4BF7836FC9F8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileOperation {
    void Advise(); void Unadvise(); void SetOperationFlags(uint flags);
    void SetProgressMessage(); void SetProgressDialog(); void SetProperties(); void SetOwnerWindow();
    void ApplyPropertiesToItem(); void ApplyPropertiesToItems(); void RenameItem(); void RenameItems();
    void MoveItem(); void MoveItems(); void CopyItem(); void CopyItems();
    void DeleteItem(IntPtr item, [MarshalAs(UnmanagedType.Interface)] IFileOperationProgressSink sink);
    void DeleteItems(); void NewItem(); void PerformOperations();
    [return: MarshalAs(UnmanagedType.Bool)] bool GetAnyOperationsAborted();
}
[Guid("04B0F1A7-9490-44BC-96E1-4296A31252E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComVisible(true)]
public interface IFileOperationProgressSink {
    void StartOperations(); void FinishOperations(int hr);
    void PreRenameItem(uint f,IntPtr i,IntPtr n); void PostRenameItem(uint f,IntPtr i,IntPtr n,int h,IntPtr r);
    void PreMoveItem(uint f,IntPtr i,IntPtr d,IntPtr n); void PostMoveItem(uint f,IntPtr i,IntPtr d,IntPtr n,int h,IntPtr r);
    void PreCopyItem(uint f,IntPtr i,IntPtr d,IntPtr n); void PostCopyItem(uint f,IntPtr i,IntPtr d,IntPtr n,int h,IntPtr r);
    void PreDeleteItem(uint flags,IntPtr item); void PostDeleteItem(uint flags,IntPtr item,int hr,IntPtr recycled);
    void PreNewItem(uint f,IntPtr d,IntPtr n); void PostNewItem(uint f,IntPtr d,IntPtr n,IntPtr t,uint a,int h,IntPtr r);
    void UpdateProgress(uint total,uint done); void ResetTimer(); void PauseTimer(); void ResumeTimer();
}
[ComVisible(true),ClassInterface(ClassInterfaceType.None)]
public class Recycle : IFileOperationProgressSink {
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int SHCreateItemFromParsingName(string path, IntPtr ctx, ref Guid iid, out IntPtr item);
    public static void Send(string path) {
        Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
        IntPtr item;
        var op=(IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("3AD05575-8857-4850-9277-11B85BDB8E09")));
        // FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE | FOF_NO_UI | FOF_NORECURSEREPARSE
        op.SetOperationFlags(0x00080000 | 0x00100000 | 0x0614 | 0x8000);
        Marshal.ThrowExceptionForHR(SHCreateItemFromParsingName(path,IntPtr.Zero,ref iid,out item));
        try { op.DeleteItem(item,new Recycle()); } finally { Marshal.Release(item); }
        op.PerformOperations();
        if(op.GetAnyOperationsAborted() || System.IO.Directory.Exists(path)) throw new Exception("无法回收 " + path);
    }
    public void PreDeleteItem(uint flags,IntPtr item) {
        if ((flags & 0x80)==0) throw new COMException("禁止永久删除", unchecked((int)0x800704C7));
    }
    public void PostDeleteItem(uint flags,IntPtr item,int hr,IntPtr recycled) { Marshal.ThrowExceptionForHR(hr); }
    public void StartOperations(){} public void FinishOperations(int hr){}
    public void PreRenameItem(uint f,IntPtr i,IntPtr n){} public void PostRenameItem(uint f,IntPtr i,IntPtr n,int h,IntPtr r){}
    public void PreMoveItem(uint f,IntPtr i,IntPtr d,IntPtr n){} public void PostMoveItem(uint f,IntPtr i,IntPtr d,IntPtr n,int h,IntPtr r){}
    public void PreCopyItem(uint f,IntPtr i,IntPtr d,IntPtr n){} public void PostCopyItem(uint f,IntPtr i,IntPtr d,IntPtr n,int h,IntPtr r){}
    public void PreNewItem(uint f,IntPtr d,IntPtr n){} public void PostNewItem(uint f,IntPtr d,IntPtr n,IntPtr t,uint a,int h,IntPtr r){}
    public void UpdateProgress(uint total,uint done){} public void ResetTimer(){} public void PauseTimer(){} public void ResumeTimer(){}
}
'@
    }
    [Console]::WriteLine('confirmed')
    if ([Console]::ReadLine() -ne 'proceed') { exit }
    # The host may have spent time verifying large libraries after confirmation.
    Test-App
    foreach ($path in $request.libraries) {
        Assert-Local $path
        [Recycle]::Send($path)
        $done += $path
    }
    if (!$portable) {
        Test-App
        Start-Process -FilePath $uninstaller -ArgumentList @('/S',"/WAITPID=$($request.parent)") -ErrorAction Stop
    }
    [Console]::WriteLine('started')
    $started = $true
    if ($portable) {
        if (!$parent.WaitForExit(30000)) { throw '应用未退出，请手动移除便携版目录' }
        Test-App
        [Recycle]::Send($app)
    }
} catch {
    $message = $_.Exception.Message -replace '[\r\n]+',' '
    if ($done.Count) { $message += "。已回收 $($done -join '、')" }
    if ($started) { [void][Windows.Forms.MessageBox]::Show($message, '未完成卸载') }
    else { [Console]::WriteLine("ERROR $message") }
    exit 1
}
