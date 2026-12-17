Unicode true
Name "RefShelf"
OutFile "${APP}/RefShelf.exe"
Icon "${APP}/RefShelf.ico"
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "ProductName" "RefShelf"
VIAddVersionKey "FileDescription" "RefShelf"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "RefShelf"

Section
  SetOutPath "$EXEDIR"
  IfFileExists "$EXEDIR\node.exe" 0 fail
  IfFileExists "$EXEDIR\windows\host.mjs" 0 fail
  nsExec::Exec '"$EXEDIR\node.exe" --no-warnings "$EXEDIR\windows\host.mjs"'
  Pop $0
  StrCmp $0 "0" end
  fail:
    MessageBox MB_ICONSTOP|MB_OK "无法启动 RefShelf。请检查 Microsoft Edge 和应用文件是否完整。"
    SetErrorLevel 1
  end:
SectionEnd
