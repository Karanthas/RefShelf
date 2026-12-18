Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
Name "RefShelf"
OutFile "${OUTPUT}"
Var PreviousDir
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32
BrandingText "RefShelf  ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "ProductName" "RefShelf"
VIAddVersionKey "FileDescription" "RefShelf Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "RefShelf"

!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\RefShelfNative"
!define LINKKEY "Software\Classes\refshelf"
!define LINKCMD '"$INSTDIR\RefShelf.exe" --link "%1"'
!define MUI_ICON "${APP}/RefShelf.ico"
!define MUI_UNICON "${APP}/RefShelf.ico"
!define MUI_WELCOMEPAGE_TITLE "安装 RefShelf"
!define MUI_WELCOMEPAGE_TEXT "将为当前用户安装 RefShelf。$\r$\n$\r$\n请先备份文献库并退出旧版及 Agent。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\RefShelf.exe"
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_TEXT_TOP "这里只安装程序。论文和笔记的位置可在设置中单独选择。"
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckDirectory
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ReadRegStr $PreviousDir HKCU "${UNKEY}" "InstallLocation"
  ${If} $PreviousDir == ""
    ReadRegStr $0 HKCU "${UNKEY}" "UninstallString"
    StrCpy $1 $0 1
    ${If} $1 == '"'
      StrCpy $0 $0 -1 1
    ${EndIf}
    ${If} $0 != ""
      ${GetParent} "$0" $PreviousDir
    ${EndIf}
  ${EndIf}
  ; NSIS already populated $INSTDIR if the caller supplied /D=.
  ${If} $INSTDIR == ""
    StrCpy $INSTDIR "$PreviousDir"
    ${If} $INSTDIR == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\RefShelf Native"
    ${EndIf}
  ${EndIf}
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "此版本需要 64 位 Windows。"
    Abort
  ${EndIf}
  ; NSIS uses the 32-bit registry view of HKLM on x64.
  !define WVKEY "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
  ReadRegStr $0 HKLM "${WVKEY}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "${WVKEY}" "pv"
    ${If} $0 == ""
    ${OrIf} $0 == "0.0.0.0"
      MessageBox MB_YESNO|MB_ICONINFORMATION "请先安装 Microsoft Edge WebView2 Runtime。打开微软下载页？" /SD IDNO IDNO +2
      ExecShell "open" "https://developer.microsoft.com/microsoft-edge/webview2/#download-section"
      Abort
    ${EndIf}
  ${EndIf}
FunctionEnd

Function CheckDirectory
  GetFullPathName $INSTDIR "$INSTDIR"
  ${If} $PreviousDir != ""
  ${AndIf} $INSTDIR != $PreviousDir
    MessageBox MB_ICONSTOP "请先卸载原程序，再选择新目录安装。换盘后请更新 MCP 的 refshelf-agent.exe 路径，保留 --mcp。" /SD IDOK
    Abort
  ${EndIf}
  InitPluginsDir
  File "/oname=$PLUGINSDIR\check-install.ps1" "check-install.ps1"
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\check-install.ps1" "$INSTDIR\." "$PreviousDir"'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "请选择可写的空文件夹或原安装目录。请避开磁盘根目录、文献库及其上下级目录。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Section
  ${If} ${Silent}
    Call CheckDirectory
  ${EndIf}
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${APP}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\RefShelf Native.lnk" "$INSTDIR\RefShelf.exe" "" "$INSTDIR\RefShelf.ico"
  CreateShortCut "$DESKTOP\RefShelf Native.lnk" "$INSTDIR\RefShelf.exe" "" "$INSTDIR\RefShelf.ico"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "RefShelf Native"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\RefShelf.exe"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
  WriteRegStr HKCU "${LINKKEY}" "" "URL:RefShelf"
  WriteRegStr HKCU "${LINKKEY}" "URL Protocol" ""
  WriteRegStr HKCU "${LINKKEY}\DefaultIcon" "" '"$INSTDIR\RefShelf.exe",0'
  WriteRegStr HKCU "${LINKKEY}\shell\open\command" "" '${LINKCMD}'
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\RefShelf Native.lnk"
  Delete "$DESKTOP\RefShelf Native.lnk"
  ReadRegStr $0 HKCU "${LINKKEY}\shell\open\command" ""
  ${If} $0 == '${LINKCMD}'
    DeleteRegKey HKCU "${LINKKEY}"
  ${EndIf}
  !include "${REMOVE_FILES}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNKEY}"
SectionEnd
