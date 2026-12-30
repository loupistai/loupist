!define LOUPIST_DIR "$LOCALAPPDATA\Loupist\Desktop"
!define LOUPIST_UPDATE_EXIT_GRACE_MS 22000

; PROCESSENTRY32W below is laid out for the 32-bit installer electron-builder builds.
!if ${NSIS_PTR_SIZE} != 4
  !error "loupist-installer-hooks.nsh assumes a 32-bit NSIS (PROCESSENTRY32W is 556 bytes)"
!endif

; Sync %LOCALAPPDATA%\Loupist\install.lock with windowsInstallLockPath() in
; src/shared/remote-runtime/serve-supervisor/serve-bundle-coordination.ts.
!macro LOUPIST_WRITE_INSTALL_LOCK PID_REG
  Push $R4
  Push $R5
  Push $R6
  CreateDirectory "$LOCALAPPDATA\Loupist"
  StrCpy $R5 "$LOCALAPPDATA\Loupist\install.lock.${PID_REG}.tmp"
  StrCpy $R6 "$LOCALAPPDATA\Loupist\install.lock"
  ClearErrors
  FileOpen $R4 "$R5" w
  ${IfNot} ${Errors}
    FileWrite $R4 "${PID_REG}"
    FileClose $R4
    System::Call "kernel32::MoveFileExW(w R5, w R6, i 1) i .R4"
    ${If} $R4 == 0
      Sleep 50
      System::Call "kernel32::MoveFileExW(w R5, w R6, i 1) i .R4"
      ${If} $R4 == 0
        Delete "$R5"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ClearErrors
  Pop $R6
  Pop $R5
  Pop $R4
!macroend

!macro LOUPIST_REMOVE_INSTALL_LOCK
  Delete "$LOCALAPPDATA\Loupist\install.lock"
  ClearErrors
!macroend

; During an update, uninstallOldVersion runs this uninstaller while the outer installer still owns
; install.lock; never overwrite or delete the outer installer's lock.
; Preserve $R9: electron-builder's ${isUpdated} overwrites $R9 with "true"/"false".
!macro LOUPIST_ACQUIRE_OWNED_INSTALL_LOCK PID_REG
  !ifdef BUILD_UNINSTALLER
    Push $R9
    ${IfNot} ${isUpdated}
      !insertmacro LOUPIST_WRITE_INSTALL_LOCK ${PID_REG}
    ${EndIf}
    Pop $R9
  !else
    !insertmacro LOUPIST_WRITE_INSTALL_LOCK ${PID_REG}
  !endif
!macroend

!macro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
  !ifdef BUILD_UNINSTALLER
    Push $R9
    ${IfNot} ${isUpdated}
      !insertmacro LOUPIST_REMOVE_INSTALL_LOCK
    ${EndIf}
    Pop $R9
  !else
    !insertmacro LOUPIST_REMOVE_INSTALL_LOCK
  !endif
!macroend

; Set GRACE_REG to NOW_REG + grace when we own install.lock, or NOW_REG during uninstallOldVersion retries.
!macro LOUPIST_SET_BUSY_FILE_GRACE NOW_REG GRACE_REG
  !ifdef BUILD_UNINSTALLER
    Push $R9
    ${If} ${isUpdated}
      StrCpy ${GRACE_REG} ${NOW_REG}
    ${Else}
      IntOp ${GRACE_REG} ${NOW_REG} + ${LOUPIST_UPDATE_EXIT_GRACE_MS}
    ${EndIf}
    Pop $R9
  !else
    IntOp ${GRACE_REG} ${NOW_REG} + ${LOUPIST_UPDATE_EXIT_GRACE_MS}
  !endif
!macroend

; Keep the stock uninstaller and its recursive cleanup strictly inside the fixed per-user directory.
!macro customInit
  StrCpy $INSTDIR "${LOUPIST_DIR}"
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ReadRegStr $1 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  ${If} $0 != ""
  ${AndIf} $0 != "$INSTDIR"
    Abort "Unexpected Loupist install location"
  ${EndIf}
  ${If} $1 != ""
  ${AndIf} $1 != '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
    Abort "Unexpected Loupist uninstaller"
  ${EndIf}
!macroend

!macro customUnInit
  ${If} $INSTDIR != "${LOUPIST_DIR}"
  ${OrIfNot} ${FileExists} "$INSTDIR\Loupist.exe"
    Abort "Unexpected Loupist install location"
  ${EndIf}
!macroend

; Release only our owned install.lock on abort or failure exits.
!ifndef BUILD_UNINSTALLER
  Function .onInstFailed
    !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
  FunctionEnd

  Function .onUserAbort
    !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
  FunctionEnd
!else
  Function un.onUninstFailed
    !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
  FunctionEnd

  Function un.onUserAbort
    !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
  FunctionEnd
!endif

; The Store app and older releases share the executable name. Scan by full image path under $INSTDIR\ only.
!macro customCheckAppRunning
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  Push $R8
  System::Call "kernel32::GetCurrentProcessId() i .r6"
  !insertmacro LOUPIST_ACQUIRE_OWNED_INSTALL_LOCK $6
  System::Call "kernel32::GetTickCount() i .r3"
  !insertmacro LOUPIST_SET_BUSY_FILE_GRACE $3 $R8

  ${Do}
    System::Call "kernel32::GetTickCount() i .r3"
    IntOp $1 $3 - $R8
    StrCpy $R7 0
    System::Call "kernel32::CreateToolhelp32Snapshot(i 2, i 0) p .R0"
    System::Alloc 556
    Pop $R1
    ${If} $R1 = 0
      ${If} $R0 <> -1
        System::Call "kernel32::CloseHandle(p R0)"
      ${EndIf}
      StrCpy $R0 -1
    ${EndIf}
    ${If} $R0 <> -1
      System::Call "*$R1(i 556)"
      System::Call "kernel32::Process32FirstW(p R0, p R1) i .R2"
      ${DoWhile} $R2 != 0
        System::Call "*$R1(i, i, i .R3)"
        ${If} $R3 != $6
          System::Call "kernel32::OpenProcess(i 0x1000, i 0, i R3) p .R4"
          ${If} $R4 != 0
            System::Call "kernel32::QueryFullProcessImageNameW(p R4, i 0, w .R5, *i ${NSIS_MAX_STRLEN}) i .R6"
            System::Call "kernel32::CloseHandle(p R4)"
            ${If} $R6 != 0
              StrLen $R6 "$INSTDIR\"
              StrCpy $R4 $R5 $R6
              ${If} $R4 == "$INSTDIR\"
                IntOp $R7 $R7 + 1
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        System::Call "kernel32::Process32NextW(p R0, p R1) i .R2"
      ${Loop}
      System::Call "kernel32::CloseHandle(p R0)"
    ${EndIf}
    ${If} $R1 <> 0
      System::Free $R1
    ${EndIf}

    ${If} $R7 == 0
    ${AndIf} $R0 <> -1
      ${If} ${FileExists} "$INSTDIR\Loupist.exe"
        StrCpy $R5 "$INSTDIR\Loupist.exe"
        System::Call "kernel32::CreateFileW(w R5, i 0x10002, i 0, p 0, i 3, i 0x80, p 0) p .R4 ?e"
        Pop $R6
        ${If} $R4 <> -1
          System::Call "kernel32::CloseHandle(p R4)"
          ${ExitDo}
        ${ElseIf} $R6 != 32
        ${AndIf} $R6 != 33
          ${ExitDo}
        ${EndIf}
      ${Else}
        ${ExitDo}
      ${EndIf}
    ${EndIf}

    ${If} $1 >= 0
      ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Close Loupist (choose Quit Completely if background work is running) before continuing." /SD IDCANCEL IDCANCEL`
        !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
        SetErrorLevel 2
        Quit
      ${EndIf}
      System::Call "kernel32::GetTickCount() i .r3"
      !insertmacro LOUPIST_SET_BUSY_FILE_GRACE $3 $R8
      !insertmacro LOUPIST_ACQUIRE_OWNED_INSTALL_LOCK $6
    ${EndIf}

    Sleep 100
  ${Loop}

  Pop $R8
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; Add Open With entries without changing the user's default application.
!define MARKDOWN_PROGID "Loupist.Markdown"
!define TABULAR_PROGID "Loupist.Tabular"

!macro LOUPIST_REGISTER_DOCUMENT_OPEN_WITH EXT PROGID
  WriteRegNone SHELL_CONTEXT "Software\Classes\${EXT}\OpenWithProgids" "${PROGID}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" "${EXT}" ""
!macroend

!macro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH EXT PROGID
  DeleteRegValue SHELL_CONTEXT "Software\Classes\${EXT}\OpenWithProgids" "${PROGID}"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" "${EXT}"
!macroend

!macro LOUPIST_REGISTER_DOCUMENT_PROGID PROGID NAME
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}" "" "${NAME}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}\shell\open" "" "Open with ${PRODUCT_NAME}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}\shell\open\command" "" '"$appExe" "%1"'
!macroend

!macro customInstall
  !insertmacro LOUPIST_REGISTER_DOCUMENT_PROGID "${MARKDOWN_PROGID}" "Markdown Document"
  !insertmacro LOUPIST_REGISTER_DOCUMENT_PROGID "${TABULAR_PROGID}" "Tabular Document"
  !insertmacro LOUPIST_REGISTER_DOCUMENT_OPEN_WITH ".md" "${MARKDOWN_PROGID}"
  !insertmacro LOUPIST_REGISTER_DOCUMENT_OPEN_WITH ".markdown" "${MARKDOWN_PROGID}"
  !insertmacro LOUPIST_REGISTER_DOCUMENT_OPEN_WITH ".mdx" "${MARKDOWN_PROGID}"
  !insertmacro LOUPIST_REGISTER_DOCUMENT_OPEN_WITH ".csv" "${TABULAR_PROGID}"
  !insertmacro LOUPIST_REGISTER_DOCUMENT_OPEN_WITH ".tsv" "${TABULAR_PROGID}"
  System::Call "shell32::SHChangeNotify(i,i,i,i) (0x08000000, 0x1000, 0, 0)"
  !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
!macroend

!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "Software\Classes\${MARKDOWN_PROGID}"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\${TABULAR_PROGID}"
  !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".md" "${MARKDOWN_PROGID}"
  !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".markdown" "${MARKDOWN_PROGID}"
  !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".mdx" "${MARKDOWN_PROGID}"
  !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".csv" "${TABULAR_PROGID}"
  !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".tsv" "${TABULAR_PROGID}"
  System::Call "shell32::SHChangeNotify(i,i,i,i) (0x08000000, 0x1000, 0, 0)"
  !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
!macroend
