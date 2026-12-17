Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
Name "RefShelf"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\RefShelf"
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

!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\RefShelf"
!define LINKKEY "Software\Classes\refshelf"
!define LINKCMD '"$INSTDIR\node.exe" --no-warnings "$INSTDIR\windows\host.mjs" --link "%1"'
!define MUI_ICON "${APP}/RefShelf.ico"
!define MUI_UNICON "${APP}/RefShelf.ico"
!define MUI_WELCOMEPAGE_TITLE "安装 RefShelf"
!define MUI_WELCOMEPAGE_TEXT "将为当前用户安装 RefShelf。$\r$\n$\r$\n更新前请先退出 RefShelf。已有文献库会保留。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\RefShelf.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "此版本需要 64 位 Windows。"
    Abort
  ${EndIf}
FunctionEnd

Section
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${APP}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\RefShelf.lnk" "$INSTDIR\RefShelf.exe" "" "$INSTDIR\RefShelf.ico"
  CreateShortCut "$DESKTOP\RefShelf.lnk" "$INSTDIR\RefShelf.exe" "" "$INSTDIR\RefShelf.ico"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "RefShelf"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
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
  Delete "$SMPROGRAMS\RefShelf.lnk"
  Delete "$DESKTOP\RefShelf.lnk"
  ReadRegStr $0 HKCU "${LINKKEY}\shell\open\command" ""
  ${If} $0 == '${LINKCMD}'
    DeleteRegKey HKCU "${LINKKEY}"
  ${EndIf}
  !include "${REMOVE_FILES}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNKEY}"
SectionEnd
