-- All manuscript data is passed as Apple event parameters, never as script source.
on ownedCode(f)
    tell application "Microsoft Word" to set rawCode to content of field code of f
    considering case
        if rawCode starts with " ADDIN RS1_" then
            if rawCode does not end with " " then error "RefShelf 引文域已损坏，已保留原文"
            return text 8 thru -2 of rawCode
        end if
    end considering
    return ""
end ownedCode

on snapshotword()
    tell application "Microsoft Word"
        if (count of documents) is 0 then error "请先在 Word 中打开文稿"
        set d to active document
        if story type of selection is not main text story then error "请将光标放在 Word 正文中"
        set sourcePath to ""
        try
            set sourcePath to posix full name of d
        end try
        set resultsList to {}
        repeat with i from 1 to count of fields of d
            set f to field i of d
            set fieldCode to my ownedCode(f)
            set shownText to ""
            if fieldCode is not "" then set shownText to content of result range of f
            set fieldStart to (start of content of field code of f) - 1
            set fieldEnd to (end of content of result range of f) + 1
            set end of resultsList to {i as integer, fieldCode, shownText, fieldStart, fieldEnd}
        end repeat
        return {name of d, sourcePath, selection start of selection, selection end of selection, end of content of text object of d, saved of d, resultsList}
    end tell
end snapshotword

on requireEditable(d)
    tell application "Microsoft Word"
        if (read only of d) or (protection type of d is not no document protection) then error "Word 文稿为只读或已受保护"
        if track revisions of d then error "请先关闭 Word 的修订模式"
    end tell
end requireEditable

on writeValue(f, newCode, newText)
    tell application "Microsoft Word"
        set locked of f to false
        set content of field code of f to " ADDIN " & newCode & " "
        set content of result range of f to newText
        set locked of f to true
    end tell
end writeValue

on changeword(docName, docPath, pointA, pointB, docSize, actionsList)
    tell application "Microsoft Word"
        set d to active document
        if (name of d is not docName) or (docPath is not "" and posix full name of d is not docPath) then error "请重新读取 Word 文稿"
        if (story type of selection is not main text story) or (selection start of selection is not pointA) or (selection end of selection is not pointB) or (end of content of text object of d is not docSize) then error "文稿或光标已变化，请重新读取"
        my requireEditable(d)
        set insertedIndex to 0
        repeat with a in actionsList
            set {kindValue, i, pos, oldCode, newCode, newText} to contents of a
            if kindValue is "edit" then
                set f to field i of d
                if my ownedCode(f) is not oldCode then error "引文已变化，请重新读取文稿"
                set oldText to content of result range of f
                try
                    my writeValue(f, newCode, newText)
                on error msg number n
                    try
                        my writeValue(f, oldCode, oldText)
                    end try
                    error msg number n
                end try
            else
                if kindValue is "bib" then
                    set r to create range d start pos end pos
                    set content of r to return
                    set pos to pos + 1
                end if
                set r to create range d start pos end pos
                -- An empty ADDIN lacks a result separator in Word for Mac. Seed it with QUOTE first.
                create new field text range r field type field quote field text "X" preserve formatting false
                if kindValue is "insert" then set insertedIndex to i
                set f to field i of d
                if (field type of f is not field quote) or (start of content of field code of f is not (pos + 1)) then error "请检查 Word 中的新引文位置"
                try
                    my writeValue(f, newCode, newText)
                on error msg number n
                    try
                        delete f
                    end try
                    error msg number n
                end try
            end if
        end repeat
        if insertedIndex > 0 then
            set afterField to (end of content of result range of field insertedIndex of d) + 1
            set selection start of selection to afterField
            set selection end of selection to afterField
        end if
    end tell
    return true
end changeword

on staticword(targetPath, targetName, expectedCodes)
    tell application "Microsoft Word"
        if exists document targetName then error "同名文稿已打开，请换一个文件名"
        open file name targetPath add to recent files false
        set d to document targetName
        if posix full name of d is not targetPath then error "无法确认投稿副本的路径"
        try
            my requireEditable(d)
            if (count of revisions of d) > 0 then error "请先处理 Word 中的修订记录"
            set n to count of expectedCodes
            repeat with i from (count of fields of d) to 1 by -1
                set f to field i of d
                set fieldCode to my ownedCode(f)
                if fieldCode is not "" then
                    if n < 1 or fieldCode is not item n of expectedCodes then error "副本中的引文已变化"
                    set locked of f to false
                    unlink f
                    set n to n - 1
                end if
            end repeat
            if n is not 0 then error "副本中缺少引文"
            repeat with i from 1 to count of fields of d
                if my ownedCode(field i of d) is not "" then error "副本中仍有动态引文"
            end repeat
            save d
        on error msg number errNumber
            close d saving no
            error msg number errNumber
        end try
        close d saving no
    end tell
    return true
end staticword
