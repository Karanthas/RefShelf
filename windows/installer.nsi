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
!ifdef DESKTOP_ONLY
!define MUI_WELCOMEPAGE_TEXT "将为当前用户安装 RefShelf 纯桌面版。$\r$\n$\r$\n请先备份文献库并退出旧版。"
!else
!define MUI_WELCOMEPAGE_TEXT "将为当前用户安装 RefShelf。$\r$\n$\r$\n请先备份文献库并退出旧版及 Agent。"
!endif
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
    !ifdef DESKTOP_ONLY
    MessageBox MB_ICONSTOP "请先卸载原程序，再选择新目录安装。" /SD IDOK
    !else
    MessageBox MB_ICONSTOP "请先卸载原程序，再选择新目录安装。换盘后请更新 MCP 的 refshelf-agent.exe 路径，保留 --mcp。" /SD IDOK
    !endif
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
  ; Validate the new uninstaller before touching a working installation.
  WriteUninstaller "$PLUGINSDIR\Uninstall.exe"
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\check-install.ps1" "$PLUGINSDIR\." -Digest'
  Pop $0
  Pop $1
  StrLen $2 $1
  ${If} $0 != 0
  ${OrIf} $2 != 64
    Abort "无法校验卸载程序，安装已停止。"
  ${EndIf}
  SetOutPath "$INSTDIR"
  ClearErrors
  CopyFiles /SILENT "$PLUGINSDIR\Uninstall.exe" "$INSTDIR"
  IfErrors 0 +2
    Abort "无法写入卸载程序，请先退出 RefShelf 后重试。"
  File /r "${APP}/*"
  WriteRegStr HKCU "${UNKEY}" "UninstallSHA256" "$1"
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
  ; The in-app flow confirms once and passes its PID so we can release
  ; WebView2, the agent queue and SQLite before removing program files.
  ${GetParameters} $0
  ${GetOptions} $0 "/WAITPID=" $1
  ${If} $1 != ""
    System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r1) p.r2'
    ${If} $2 != 0
      System::Call 'kernel32::WaitForSingleObject(p r2, i 30000) i.r3'
      System::Call 'kernel32::CloseHandle(p r2)'
      ${If} $3 != 0
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ReadRegStr $0 HKCU "${UNKEY}" "InstallLocation"
  ${If} $0 != $INSTDIR
    Abort
  ${EndIf}
  InitPluginsDir
  File "/oname=$PLUGINSDIR\check-install.ps1" "check-install.ps1"
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\check-install.ps1" "$INSTDIR\." "$INSTDIR" -Uninstall'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "无法验证卸载目录，请检查目录中的链接或文献库。" /SD IDOK
    Abort
  ${EndIf}
  ReadRegStr $0 HKCU "${LINKKEY}\shell\open\command" ""
  ${If} $0 == '${LINKCMD}'
    DeleteRegKey HKCU "${LINKKEY}"
  ${EndIf}
  !include "${REMOVE_FILES}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNKEY}"
SectionEnd
