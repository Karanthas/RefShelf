$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$wdMainTextStory = 1
$wdFieldQuote = 35
$wdNoProtection = -1
$codePattern = '^RS1_[A-Za-z0-9_-]{1,23996}$'

function Release-Com([object]$value) {
    if ($null -ne $value -and [System.Runtime.InteropServices.Marshal]::IsComObject($value)) {
        [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($value)
    }
}

function Require-Code([object]$value) {
    if ($null -eq $value -or $value -isnot [string]) { throw 'Invalid RefShelf Word field code' }
    $code = [string]$value
    if ($code -cnotmatch $codePattern) { throw 'Invalid RefShelf Word field code' }
    return $code
}

function Require-Text([object]$value) {
    if ($null -eq $value -or $value -isnot [string]) { throw 'Invalid RefShelf Word field text' }
    $text = [string]$value
    if ($text.Length -eq 0 -or $text.Length -gt 8388608 -or $text.IndexOf([char]0) -ge 0) { throw 'Invalid RefShelf Word field text' }
    foreach ($character in $text.ToCharArray()) {
        if ([char]::IsControl($character) -and $character -notin @("`r", "`n", "`t")) {
            throw 'Invalid RefShelf Word field text'
        }
    }
    return $text.Replace("`r`n", "`r").Replace("`n", "`r")
}

function Own-Field([object]$field) {
    $raw = [string]$field.Code.Text
    if ($raw -cmatch '^ ADDIN (RS1_[A-Za-z0-9_-]{1,23996}) $') { return $Matches[1] }
    return $null
}

function Damaged-RefShelfField([object]$field) {
    $raw = [string]$field.Code.Text
    return $raw -cmatch '^\s*ADDIN\s+RS1_' -and $raw -cnotmatch '^ ADDIN RS1_[A-Za-z0-9_-]{1,23996} $'
}

function Require-SafeFields([object]$document) {
    for ($index = 1; $index -le [int]$document.Fields.Count; $index++) {
        $field = $document.Fields.Item($index)
        try {
            if (Damaged-RefShelfField $field) { throw '发现损坏的 RefShelf 引文，已保留原文' }
        } finally { Release-Com $field }
    }
}

function Local-SavedDocx([object]$document) {
    if (-not [bool]$document.Saved -or [string]::IsNullOrWhiteSpace([string]$document.Path)) { return $false }
    try {
        $source = [IO.Path]::GetFullPath([string]$document.FullName)
        if ([IO.Path]::GetExtension($source).ToLowerInvariant() -ne '.docx' -or -not [IO.File]::Exists($source)) { return $false }
        if ($source.StartsWith('\\')) { return $false }
        $root = [IO.Path]::GetPathRoot($source)
        return [IO.DriveInfo]::new($root).DriveType -ne [IO.DriveType]::Network
    } catch { return $false }
}

function Document-End([object]$document) {
    $content = $document.Content
    try { return [int]$content.End } finally { Release-Com $content }
}

function Word-State([object]$document, [object]$selection) {
    $items = [System.Collections.Generic.List[object]]::new()
    $digest = [System.Text.StringBuilder]::new()
    [void]$digest.Append([string]$document.FullName).Append("`n")
    [void]$digest.Append([int]$selection.Start).Append(':').Append([int]$selection.End).Append("`n")
    $content = $document.Content
    try { [void]$digest.Append([string]$content.Text).Append("`n") }
    finally { Release-Com $content }
    for ($index = 1; $index -le [int]$document.Fields.Count; $index++) {
        $field = $document.Fields.Item($index)
        try {
            $code = Own-Field $field
            if ($null -eq $code) { continue }
            $text = [string]$field.Result.Text
            $start = [int]$field.Code.Start - 1
            $end = [int]$field.Result.End + 1
            $items.Add(@{ index=$index; code=$code; text=$text; start=$start; end=$end })
            [void]$digest.Append($index).Append(':').Append($code).Append(':').Append($start).Append(':').Append($end).Append(':').Append($text).Append("`n")
        } finally { Release-Com $field }
    }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($digest.ToString())
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $token = [Convert]::ToBase64String($sha.ComputeHash($bytes)).TrimEnd('=').Replace('+','-').Replace('/','_') }
    finally { $sha.Dispose() }
    return @{ token=$token; name=[string]$document.Name; fields=@($items); cursor=[int]$selection.Start;
        selectionEnd=[int]$selection.End; saved=(Local-SavedDocx $document) }
}

function Require-Editable([object]$document, [object]$selection) {
    if ([bool]$document.ReadOnly) { throw 'Word 文稿为只读' }
    if ([int]$document.ProtectionType -ne $wdNoProtection) { throw 'Word 文稿已受保护' }
    if ([bool]$document.TrackRevisions) { throw '请先关闭 Word 的修订模式' }
    if ([int]$selection.StoryType -ne $wdMainTextStory) { throw 'Place the cursor in the main document text' }
}

function New-RefShelfField([object]$document, [object]$range, [string]$code, [string]$text) {
    # Word for Mac and Windows both need a field with a real result separator before conversion to ADDIN.
    $field = $null
    try {
        $field = $document.Fields.Add($range, $wdFieldQuote, 'X', $false)
        $field.Code.Text = ' ADDIN ' + $code + ' '
        $field.Result.Text = $text
        $field.Locked = $true
        return $field
    } catch {
        if ($null -ne $field) {
            try { $field.Locked = $false; $field.Delete() } catch {}
            Release-Com $field
        }
        throw
    }
}

$application = $null
$document = $null
$selection = $null
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($null -eq $request -or $request.action -isnot [string] -or $request.action -cnotin @('wordRead','wordApply','wordCopy')) {
        throw 'Invalid Word request'
    }
    try { $application = [System.Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application') }
    catch { throw '请先在 Microsoft Word 中打开文稿' }
    if ([int]$application.Documents.Count -lt 1) { throw '请先在 Word 中打开文稿' }
    $document = $application.ActiveDocument
    $selection = $application.Selection
    if ($null -eq $document -or $null -eq $selection) { throw '请先在 Word 中打开文稿' }
    if ([int]$selection.StoryType -ne $wdMainTextStory) { throw '请将光标放在 Word 正文中' }
    $state = Word-State $document $selection

    if ($request.action -ceq 'wordRead') {
        $result = $state
    } elseif ($request.action -ceq 'wordApply') {
        Require-Editable $document $selection
        Require-SafeFields $document
        if ([string]$request.token -cne [string]$state.token) { throw '文稿或光标已变化，请重新读取 Word' }
        $updates = @($request.updates)
        if ($updates.Count -gt 10000) { throw 'Too many Word citation updates' }
        if ($updates.Count -eq 0 -and $null -eq $request.insert -and $null -eq $request.bibliography) {
            throw 'Word update is empty'
        }
        $prepared = [System.Collections.Generic.List[object]]::new()
        $seen = [System.Collections.Generic.HashSet[int]]::new()
        foreach ($update in $updates) {
            if ($null -eq $update -or ($update.index -isnot [int] -and $update.index -isnot [long])) {
                throw 'Invalid Word citation update'
            }
            $index = [int]$update.index
            if ($index -lt 1 -or $index -gt [int]$document.Fields.Count) { throw 'Word citation no longer exists' }
            if (-not $seen.Add($index)) { throw 'Duplicate Word citation update' }
            $field = $document.Fields.Item($index)
            try {
                if ([int]$field.Code.StoryType -ne $wdMainTextStory) { throw 'Word citation is outside the main document text' }
                $current = Own-Field $field
                $code = Require-Code $update.code
                if ($null -eq $current) { throw 'Word citation no longer matches' }
                $prepared.Add(@{index=$index; start=([int]$field.Code.Start - 1); code=$code;
                    text=(Require-Text $update.text); oldCode=$current; oldText=[string]$field.Result.Text;
                    oldLocked=[bool]$field.Locked})
            } finally { Release-Com $field }
        }
        if ($null -ne $request.insert) {
            if ([int]$selection.Start -ne [int]$selection.End) { throw 'Collapse the Word selection before inserting a citation' }
            for ($fieldIndex = 1; $fieldIndex -le [int]$document.Fields.Count; $fieldIndex++) {
                $field = $document.Fields.Item($fieldIndex)
                try {
                    $fieldStart = [int]$field.Code.Start - 1
                    $fieldEnd = [int]$field.Result.End + 1
                    if ([int]$selection.Start -gt $fieldStart -and [int]$selection.Start -lt $fieldEnd) {
                        throw '请将 Word 光标放在正文的域外'
                    }
                } finally { Release-Com $field }
            }
            $insert = @{code=(Require-Code $request.insert.code); text=(Require-Text $request.insert.text)}
        }
        if ($null -ne $request.bibliography) {
            $bibliography = @{code=(Require-Code $request.bibliography.code); text=(Require-Text $request.bibliography.text)}
        }
        $insertedField = $null
        $bibliographyField = $null
        $bibliographyBreak = -1
        try {
            foreach ($item in @($prepared | Sort-Object start -Descending)) {
                $field = $document.Fields.Item([int]$item.index)
                try {
                    $field.Locked = $false
                    $field.Code.Text = ' ADDIN ' + [string]$item.code + ' '
                    $field.Result.Text = [string]$item.text
                    $field.Locked = $true
                }
                finally { Release-Com $field }
            }
            if ($null -ne $insert) {
                $range = $document.Range([int]$selection.Start, [int]$selection.Start)
                try { $insertedField = New-RefShelfField $document $range $insert.code $insert.text }
                finally { Release-Com $range }
            }
            if ($null -ne $bibliography) {
                $bibliographyBreak = (Document-End $document) - 1
                $range = $document.Range($bibliographyBreak, $bibliographyBreak)
                try {
                    $range.InsertBefore("`r")
                    $end = (Document-End $document) - 1
                    $range.SetRange($end, $end)
                    $bibliographyField = New-RefShelfField $document $range $bibliography.code $bibliography.text
                } finally { Release-Com $range }
            }
            if ($null -ne $insertedField) {
                $afterField = [int]$insertedField.Result.End + 1
                $selection.SetRange($afterField, $afterField)
            }
        } catch {
            if ($null -ne $bibliographyField) {
                try { $bibliographyField.Locked = $false; $bibliographyField.Delete() } catch {}
                finally { Release-Com $bibliographyField; $bibliographyField = $null }
            }
            if ($bibliographyBreak -ge 0) {
                $range = $null
                try {
                    $range = $document.Range($bibliographyBreak, $bibliographyBreak + 1)
                    $range.Delete()
                } catch {} finally { Release-Com $range }
            }
            if ($null -ne $insertedField) {
                try { $insertedField.Locked = $false; $insertedField.Delete() } catch {}
                finally { Release-Com $insertedField; $insertedField = $null }
            }
            foreach ($item in @($prepared | Sort-Object start -Descending)) {
                $field = $null
                try {
                    $field = $document.Fields.Item([int]$item.index)
                    $field.Locked = $false
                    $field.Code.Text = ' ADDIN ' + [string]$item.oldCode + ' '
                    $field.Result.Text = [string]$item.oldText
                    $field.Locked = [bool]$item.oldLocked
                } catch {} finally { Release-Com $field }
            }
            throw
        }
        Release-Com $bibliographyField
        Release-Com $insertedField
        $result = $null
    } else {
        if ([string]$request.token -cne [string]$state.token) { throw '文稿或光标已变化，请重新读取 Word' }
        Require-SafeFields $document
        if ($state.fields.Count -eq 0) { throw '请先插入引文' }
        if (-not [bool]$state.saved) { throw 'Save the original as a local DOCX file before creating a submission copy' }
        $revisions = $document.Revisions
        try { $hasRevisions = [int]$revisions.Count -gt 0 } finally { Release-Com $revisions }
        if ([bool]$document.TrackRevisions -or $hasRevisions) {
            throw '请先处理 Word 中的修订记录'
        }
        $source = [IO.Path]::GetFullPath([string]$document.FullName)
        Add-Type -AssemblyName System.Windows.Forms
        $dialog = [System.Windows.Forms.SaveFileDialog]::new()
        $dialog.Title = '保存静态投稿副本'
        $dialog.Filter = 'Word 文档 (*.docx)|*.docx'
        $dialog.DefaultExt = 'docx'
        $dialog.FileName = [IO.Path]::GetFileNameWithoutExtension([string]$document.Name) + '-投稿副本.docx'
        $dialog.AddExtension = $true
        $dialog.OverwritePrompt = $false
        $dialog.CheckPathExists = $true
        try {
            if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { $result = $null }
            else {
                $target = [IO.Path]::GetFullPath([string]$dialog.FileName)
                if ([IO.Path]::GetExtension($target).ToLowerInvariant() -ne '.docx' -or $source -ieq $target -or [IO.File]::Exists($target)) {
                    throw '请选择新的 .docx 文件名，已有文件不会被覆盖'
                }
                $current = Word-State $application.ActiveDocument $application.Selection
                if (-not $current.saved -or $state.token -cne $current.token) { throw '文稿已更改，请重新读取' }
                $copy = $null
                $createdCopy = $false
                try {
                    [IO.File]::Copy($source, $target, $false)
                    $createdCopy = $true
                    $copy = $application.Documents.Open($target, $false, $false)
                    if ($copy.ReadOnly -or $copy.FullName -ine $target) { throw '无法核对投稿副本' }
                    $remaining = $state.fields.Count
                    for ($index = [int]$copy.Fields.Count; $index -ge 1; $index--) {
                        $field = $copy.Fields.Item($index)
                        try {
                            $code = Own-Field $field
                            if ($null -ne $code) {
                                if ($remaining -lt 1 -or $state.fields[$remaining - 1].code -cne $code) { throw '副本中的引文已变化' }
                                $field.Locked = $false
                                [void]$field.Unlink()
                                $remaining--
                            }
                        } finally { Release-Com $field }
                    }
                    if ($remaining -ne 0) { throw '副本中缺少引文' }
                    $copy.Save()
                    $copy.Close($false)
                    Release-Com $copy
                    $copy = $null
                    $document.Activate()
                    $result = [IO.Path]::GetFileName($target)
                } catch {
                    if ($null -ne $copy) { try { $copy.Close($false) } catch {}; Release-Com $copy }
                    if ($createdCopy -and [IO.File]::Exists($target)) { [IO.File]::Delete($target) }
                    throw
                }
            }
        } finally { $dialog.Dispose() }
    }
    [Console]::Out.Write((ConvertTo-Json -InputObject $result -Compress -Depth 8))
} catch {
    [Console]::Error.Write($_.Exception.Message)
    exit 1
} finally {
    Release-Com $selection
    Release-Com $document
    Release-Com $application
}
