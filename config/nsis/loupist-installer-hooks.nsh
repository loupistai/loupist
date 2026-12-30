!include "LogicLib.nsh"

!define LOUPIST_DIR "$LOCALAPPDATA\Loupist\Desktop"
!define LOUPIST_UPDATE_EXIT_GRACE_MS 22000
!define LOUPIST_FILE_ATTRIBUTE_DIRECTORY 0x10
!define LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT 0x400
!define LOUPIST_FILE_FLAG_BACKUP_SEMANTICS 0x02000000
!define LOUPIST_FILE_READ_ATTRIBUTES 0x80
!define LOUPIST_FILE_SHARE_ALL 7
!define LOUPIST_OPEN_EXISTING 3
!define LOUPIST_ALLOWLIST_RECORD_BYTES 512

; PROCESSENTRY32W below is laid out for the 32-bit installer electron-builder builds.
!if ${NSIS_PTR_SIZE} != 4
  !error "loupist-installer-hooks.nsh assumes a 32-bit NSIS (PROCESSENTRY32W is 556 bytes)"
!endif

Var /GLOBAL loupistLockOwned
Var /GLOBAL loupistLockPid

!macro LOUPIST_TRIM_EOL REG
  Push $R9
  ${Do}
    StrCpy $R9 ${REG} 1 -1
    ${If} $R9 == "$\r"
    ${OrIf} $R9 == "$\n"
      StrCpy ${REG} ${REG} -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
  Pop $R9
!macroend

; Sync %LOCALAPPDATA%\Loupist\install.lock with windowsInstallLockPath() in
; src/shared/remote-runtime/serve-supervisor/serve-bundle-coordination.ts.
!macro LOUPIST_WRITE_INSTALL_LOCK PID_REG LABEL_SUFFIX
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  StrCpy $R5 "$LOCALAPPDATA\Loupist"
  System::Call "kernel32::GetFileAttributesW(w R5) i .R3"
  ${If} $R3 != -1
    IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
    ${If} $R4 != 0
      Goto loupist_write_lock_done_${LABEL_SUFFIX}
    ${EndIf}
    IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
    ${If} $R4 == 0
      Goto loupist_write_lock_done_${LABEL_SUFFIX}
    ${EndIf}
  ${Else}
    CreateDirectory "$LOCALAPPDATA\Loupist"
    System::Call "kernel32::GetFileAttributesW(w R5) i .R3"
    ${If} $R3 == -1
      Goto loupist_write_lock_done_${LABEL_SUFFIX}
    ${EndIf}
    IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
    ${If} $R4 != 0
      Goto loupist_write_lock_done_${LABEL_SUFFIX}
    ${EndIf}
    IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
    ${If} $R4 == 0
      Goto loupist_write_lock_done_${LABEL_SUFFIX}
    ${EndIf}
  ${EndIf}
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
    ${EndIf}
    ${If} $R4 != 0
      StrCpy $loupistLockOwned "1"
      StrCpy $loupistLockPid "${PID_REG}"
    ${Else}
      Delete "$R5"
    ${EndIf}
  ${EndIf}
  loupist_write_lock_done_${LABEL_SUFFIX}:
  ClearErrors
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
!macroend

!macro LOUPIST_REMOVE_INSTALL_LOCK
  Push $R4
  Push $R5
  Push $R6
  ${If} $loupistLockOwned == "1"
  ${AndIf} $loupistLockPid != ""
    StrCpy $R6 "$LOCALAPPDATA\Loupist\install.lock"
    ClearErrors
    FileOpen $R4 "$R6" r
    ${IfNot} ${Errors}
      FileRead $R4 $R5
      FileClose $R4
      ${If} $R5 == $loupistLockPid
        Delete "$R6"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  StrCpy $loupistLockOwned "0"
  StrCpy $loupistLockPid ""
  ClearErrors
  Pop $R6
  Pop $R5
  Pop $R4
!macroend

; During an update, uninstallOldVersion runs this uninstaller while the outer installer still owns
; install.lock; never overwrite or delete the outer installer's lock.
; Preserve $R9: electron-builder's ${isUpdated} overwrites $R9 with "true"/"false".
!macro LOUPIST_ACQUIRE_OWNED_INSTALL_LOCK PID_REG LABEL_SUFFIX
  !ifdef BUILD_UNINSTALLER
    Push $R9
    ${IfNot} ${isUpdated}
      !insertmacro LOUPIST_WRITE_INSTALL_LOCK ${PID_REG} ${LABEL_SUFFIX}
    ${EndIf}
    Pop $R9
  !else
    !insertmacro LOUPIST_WRITE_INSTALL_LOCK ${PID_REG} ${LABEL_SUFFIX}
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

!macro LOUPIST_ABORT_UNSAFE MSG
  !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
  Abort "${MSG}"
!macroend

!macro LOUPIST_ABORT_IF_REPARSE_OR_NONDIR TARGET
  Push $R0
  Push $R1
  Push $R2
  StrCpy $R2 "${TARGET}"
  System::Call "kernel32::GetFileAttributesW(w R2) i .R0"
  ${If} $R0 != -1
    IntOp $R1 $R0 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
    ${If} $R1 != 0
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
    IntOp $R1 $R0 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
    ${If} $R1 == 0
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
  ${EndIf}
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro LOUPIST_ABORT_IF_REPARSE_FILE TARGET
  Push $R0
  Push $R1
  Push $R2
  StrCpy $R2 "${TARGET}"
  System::Call "kernel32::GetFileAttributesW(w R2) i .R0"
  ${If} $R0 != -1
    IntOp $R1 $R0 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
    ${If} $R1 != 0
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
  ${EndIf}
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro LOUPIST_VERIFY_CANONICAL_INSTALL_DIR
  ${If} $INSTDIR != "${LOUPIST_DIR}"
    !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
  ${EndIf}
  !insertmacro LOUPIST_ABORT_IF_REPARSE_OR_NONDIR "$LOCALAPPDATA\Loupist"
  !insertmacro LOUPIST_ABORT_IF_REPARSE_OR_NONDIR "$INSTDIR"
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  StrCpy $R4 "$INSTDIR"
  System::Call "kernel32::GetFileAttributesW(w R4) i .R0"
  ${If} $R0 != -1
    StrCpy $R4 "$LOCALAPPDATA"
    System::Call "kernel32::CreateFileW(w R4, i ${LOUPIST_FILE_READ_ATTRIBUTES}, i ${LOUPIST_FILE_SHARE_ALL}, p 0, i ${LOUPIST_OPEN_EXISTING}, i ${LOUPIST_FILE_FLAG_BACKUP_SEMANTICS}, p 0) p .R0"
    ${If} $R0 == -1
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
    System::Call "kernel32::GetFinalPathNameByHandleW(p R0, w .R1, i ${NSIS_MAX_STRLEN}, i 0) i .R2"
    System::Call "kernel32::CloseHandle(p R0)"
    ${If} $R2 == 0
    ${OrIf} $R2 >= ${NSIS_MAX_STRLEN}
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
    StrCpy $R4 "$INSTDIR"
    System::Call "kernel32::CreateFileW(w R4, i ${LOUPIST_FILE_READ_ATTRIBUTES}, i ${LOUPIST_FILE_SHARE_ALL}, p 0, i ${LOUPIST_OPEN_EXISTING}, i ${LOUPIST_FILE_FLAG_BACKUP_SEMANTICS}, p 0) p .R0"
    ${If} $R0 == -1
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
    System::Call "kernel32::GetFinalPathNameByHandleW(p R0, w .R3, i ${NSIS_MAX_STRLEN}, i 0) i .R2"
    System::Call "kernel32::CloseHandle(p R0)"
    ${If} $R2 == 0
    ${OrIf} $R2 >= ${NSIS_MAX_STRLEN}
    ${OrIf} $R3 != "$R1\Loupist\Desktop"
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
  ${EndIf}
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!ifndef BUILD_UNINSTALLER
  !define MUI_CUSTOMFUNCTION_ABORT LoupistAbort
  Var /GLOBAL loupistManifestHandle
  Var /GLOBAL loupistManifestCount
!else
  !define MUI_CUSTOMFUNCTION_UNABORT un.LoupistAbort
  Var /GLOBAL loupistRollbackDir
  Var /GLOBAL loupistRestoreFailed
!endif

; Expand helper functions after sharedHeader plugin dirs, StdUtils, common.nsh, and MUI2.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    Function .onInstFailed
      !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
    FunctionEnd

    Function LoupistAbort
      !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
    FunctionEnd

    ; Recursively reject unreadable or reparse-point descendants without following links.
    Function LoupistVerifyTreeNoReparse
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      Push $R6
      StrCpy $R6 "0"
      FindFirst $R1 $R2 "$R0\*.*"
      ${If} $R2 == ""
        Goto loupist_verify_tree_done
      ${EndIf}
      StrCpy $R6 "1"
      ${DoWhile} $R2 != ""
        ${If} $R2 != "."
        ${AndIf} $R2 != ".."
          StrCpy $R5 "$R0\$R2"
          System::Call "kernel32::GetFileAttributesW(w R5) i .R3"
          ${If} $R3 == -1
            StrCpy $R6 "0"
            ${ExitDo}
          ${EndIf}
          IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
          ${If} $R4 != 0
            StrCpy $R6 "0"
            ${ExitDo}
          ${EndIf}
          IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
          ${If} $R4 != 0
            Push "$R5"
            Call LoupistVerifyTreeNoReparse
            Pop $R4
            ${If} $R4 != "1"
              StrCpy $R6 "0"
              ${ExitDo}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        FindNext $R1 $R2
      ${Loop}
      FindClose $R1
      loupist_verify_tree_done:
      ClearErrors
      StrCpy $R0 $R6
      Pop $R6
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
    FunctionEnd

    ; Binary-search the fixed-width 512-byte sorted UTF-16LE allowlist.
    ; Arg on stack: entryKey ("D|rel", "F|rel", or "H|dir\stem|.ext"). Returns "1" or "0".
    Function LoupistManifestContainsEntry
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      Push $R6
      Push $R7
      StrCpy $R7 "0"
      StrCpy $R1 0
      IntOp $R2 $loupistManifestCount - 1
      ${DoWhile} $R1 <= $R2
        IntOp $R3 $R1 + $R2
        IntOp $R3 $R3 / 2
        IntOp $R4 $R3 * ${LOUPIST_ALLOWLIST_RECORD_BYTES}
        FileSeek $loupistManifestHandle $R4 SET
        ClearErrors
        FileReadUTF16LE $loupistManifestHandle $R5
        ${If} ${Errors}
          ${ExitDo}
        ${EndIf}
        !insertmacro LOUPIST_TRIM_EOL $R5
        System::Call "kernel32::CompareStringOrdinal(w R5, i -1, w R0, i -1, i 1) i .R6"
        ${If} $R6 == 2
          StrCpy $R7 "1"
          ${ExitDo}
        ${ElseIf} $R6 == 1
          IntOp $R1 $R3 + 1
        ${ElseIf} $R6 == 3
          IntOp $R2 $R3 - 1
        ${Else}
          ${ExitDo}
        ${EndIf}
      ${Loop}
      ClearErrors
      StrCpy $R0 $R7
      Pop $R7
      Pop $R6
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
    FunctionEnd

    ; Match Vite/Rolldown 8-char content-hashed asset names against H|dir\stem|.ext entries.
    ; Args on stack: relPrefix, fileName. Returns "1" if matched, else "0".
    Function LoupistMatchHashedAssetEntry
      Exch $R0
      Exch
      Exch $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      Push $R6
      Push $R7
      StrCpy $R7 "0"
      StrLen $R2 $R0
      IntOp $R3 $R2 - 1
      ${DoWhile} $R3 >= 1
        StrCpy $R4 $R0 1 $R3
        ${If} $R4 == "."
          ${ExitDo}
        ${EndIf}
        IntOp $R3 $R3 - 1
      ${Loop}
      ${If} $R3 >= 10
        StrCpy $R6 $R0 "" $R3
        StrLen $R5 $R6
        ${If} $R5 >= 2
          IntOp $R5 $R3 - 9
          StrCpy $R4 $R0 1 $R5
          ${If} $R4 == "-"
            IntOp $R5 $R3 - 8
            StrCpy $R4 $R0 8 $R5
            System::Call 'shlwapi::StrSpnW(w R4, w "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-") i .R5'
            ${If} $R5 == 8
              IntOp $R5 $R3 - 9
              StrCpy $R5 $R0 $R5
              Push "H|$R1$R5|$R6"
              Call LoupistManifestContainsEntry
              Pop $R7
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      ClearErrors
      StrCpy $R0 $R7
      Pop $R7
      Pop $R6
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
    FunctionEnd

    ; Recursively verify every descendant is readable, non-reparse, and allowlisted.
    ; Args on stack: dirPath, relPrefix ("" or "resources\"). Returns "1" if safe, else "0".
    Function LoupistVerifyTreeAgainstManifest
      Exch $R0
      Exch
      Exch $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      Push $R6
      Push $R7
      StrCpy $R7 "1"
      System::Call "kernel32::GetFileAttributesW(w R1) i .R4"
      ${If} $R4 == -1
        StrCpy $R7 "0"
        Goto loupist_verify_manifest_done
      ${EndIf}
      IntOp $R5 $R4 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
      ${If} $R5 != 0
        StrCpy $R7 "0"
        Goto loupist_verify_manifest_done
      ${EndIf}
      IntOp $R5 $R4 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
      ${If} $R5 == 0
        StrCpy $R7 "0"
        Goto loupist_verify_manifest_done
      ${EndIf}
      FindFirst $R2 $R3 "$R1\*.*"
      ${If} $R3 == ""
        StrCpy $R7 "0"
        Goto loupist_verify_manifest_done
      ${EndIf}
      ${DoWhile} $R3 != ""
        ${If} $R3 != "."
        ${AndIf} $R3 != ".."
          StrCpy $R5 "$R1\$R3"
          System::Call "kernel32::GetFileAttributesW(w R5) i .R4"
          ${If} $R4 == -1
            StrCpy $R7 "0"
            ${ExitDo}
          ${EndIf}
          IntOp $R6 $R4 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
          ${If} $R6 != 0
            StrCpy $R7 "0"
            ${ExitDo}
          ${EndIf}
          IntOp $R6 $R4 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
          ${If} $R6 != 0
            Push "D|$R0$R3"
            Call LoupistManifestContainsEntry
            Pop $R6
            ${If} $R6 != "1"
              StrCpy $R7 "0"
              ${ExitDo}
            ${EndIf}
            Push "$R5"
            Push "$R0$R3\"
            Call LoupistVerifyTreeAgainstManifest
            Pop $R6
            ${If} $R6 != "1"
              StrCpy $R7 "0"
              ${ExitDo}
            ${EndIf}
          ${Else}
            Push "F|$R0$R3"
            Call LoupistManifestContainsEntry
            Pop $R6
            ${If} $R6 != "1"
              Push "$R0"
              Push "$R3"
              Call LoupistMatchHashedAssetEntry
              Pop $R6
              ${If} $R6 != "1"
                StrCpy $R7 "0"
                ${ExitDo}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        FindNext $R2 $R3
      ${Loop}
      FindClose $R2
      loupist_verify_manifest_done:
      ClearErrors
      StrCpy $R0 $R7
      Pop $R7
      Pop $R6
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
    FunctionEnd
  !else
    Function un.onUninstFailed
      !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
    FunctionEnd

    Function un.LoupistAbort
      !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
    FunctionEnd

    ; Recursively restore staged files from $loupistRollbackDir without relying on a journal.
    ; Sets $loupistRestoreFailed = "1" on any failure and never clears an earlier failure.
    Function un.LoupistRestoreRollbackTree
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      Push $R6
      StrCpy $R5 "$loupistRollbackDir$R0"
      System::Call "kernel32::GetFileAttributesW(w R5) i .R3"
      ${If} $R3 == -1
        StrCpy $loupistRestoreFailed "1"
        Goto loupist_restore_tree_done
      ${EndIf}
      IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
      ${If} $R4 != 0
        StrCpy $loupistRestoreFailed "1"
        Goto loupist_restore_tree_done
      ${EndIf}
      IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
      ${If} $R4 == 0
        StrCpy $loupistRestoreFailed "1"
        Goto loupist_restore_tree_done
      ${EndIf}
      FindFirst $R1 $R2 "$R5\*.*"
      ${If} $R2 == ""
        StrCpy $loupistRestoreFailed "1"
        Goto loupist_restore_tree_done
      ${EndIf}
      ${DoWhile} $R2 != ""
        ${If} $R2 != "."
        ${AndIf} $R2 != ".."
          StrCpy $R6 "$R5\$R2"
          System::Call "kernel32::GetFileAttributesW(w R6) i .R3"
          ${If} $R3 == -1
            StrCpy $loupistRestoreFailed "1"
          ${Else}
            IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
            ${If} $R4 != 0
              StrCpy $loupistRestoreFailed "1"
            ${Else}
              IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
              ${If} $R4 != 0
                Push "$R0\$R2"
                Call un.LoupistRestoreRollbackTree
                RMDir "$R6"
              ${Else}
                StrCpy $R5 "$INSTDIR$R0"
                System::Call "kernel32::GetFileAttributesW(w R5) i .R3"
                ${If} $R3 == -1
                  CreateDirectory "$R5"
                  System::Call "kernel32::GetFileAttributesW(w R5) i .R3"
                ${EndIf}
                ${If} $R3 == -1
                  StrCpy $loupistRestoreFailed "1"
                ${Else}
                  IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
                  ${If} $R4 != 0
                    StrCpy $loupistRestoreFailed "1"
                  ${Else}
                    IntOp $R4 $R3 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
                    ${If} $R4 == 0
                      StrCpy $loupistRestoreFailed "1"
                    ${Else}
                      ClearErrors
                      Rename "$R6" "$R5\$R2"
                      ${If} ${Errors}
                        StrCpy $loupistRestoreFailed "1"
                      ${EndIf}
                    ${EndIf}
                  ${EndIf}
                ${EndIf}
                StrCpy $R5 "$loupistRollbackDir$R0"
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        FindNext $R1 $R2
      ${Loop}
      FindClose $R1
      loupist_restore_tree_done:
      ClearErrors
      Pop $R6
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
    FunctionEnd
  !endif
!macroend

!ifdef BUILD_UNINSTALLER
  !macro customRemoveFiles
    !insertmacro LOUPIST_VERIFY_CANONICAL_INSTALL_DIR
    InitPluginsDir
    SetOutPath $TEMP
    ; Keep electron-builder's internal uninstaller helpers referenced under makensis -WX.
    Goto loupist_custom_remove_start
      Push ""
      Call un.atomicRMDir
      Pop $R0
      Push ""
      Call un.restoreFiles
      Pop $R0
    loupist_custom_remove_start:
    File "/oname=$PLUGINSDIR\loupist-owned-files.txt" "$%LOUPIST_OWNED_FILES_MANIFEST%"
    File "/oname=$PLUGINSDIR\loupist-owned-dirs.txt" "$%LOUPIST_OWNED_DIRS_MANIFEST%"

    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5

    ; Reject any reparse-point or non-directory owned folder before moving files.
    ClearErrors
    FileOpen $R0 "$PLUGINSDIR\loupist-owned-dirs.txt" r
    ${If} ${Errors}
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Missing Loupist file manifest"
    ${EndIf}
    ${Do}
      ClearErrors
      FileReadUTF16LE $R0 $R1
      ${If} ${Errors}
        ${ExitDo}
      ${EndIf}
      !insertmacro LOUPIST_TRIM_EOL $R1
      ${If} $R1 != ""
        StrCpy $R5 "$INSTDIR\$R1"
        System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
        ${If} $R2 != -1
          IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
          ${If} $R4 != 0
            FileClose $R0
            Pop $R5
            Pop $R4
            Pop $R3
            Pop $R2
            Pop $R1
            Pop $R0
            !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
          ${EndIf}
          IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
          ${If} $R4 == 0
            FileClose $R0
            Pop $R5
            Pop $R4
            Pop $R3
            Pop $R2
            Pop $R1
            Pop $R0
            !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${Loop}
    FileClose $R0

    ; Stage moved owned files outside $PLUGINSDIR so unresolved rollback backups survive exit.
    StrCpy $R5 "$LOCALAPPDATA\Loupist"
    System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
    ${If} $R2 == -1
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
    IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
    ${If} $R4 != 0
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}
    IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
    ${If} $R4 == 0
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
    ${EndIf}

    System::Call "kernel32::GetCurrentProcessId() i .R3"
    StrCpy $loupistRollbackDir "$LOCALAPPDATA\Loupist\.rollback-$R3"
    StrCpy $R5 "$loupistRollbackDir"
    System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
    ${If} $R2 != -1
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Could not stage Loupist removal"
    ${EndIf}
    ClearErrors
    CreateDirectory "$loupistRollbackDir"
    ${If} ${Errors}
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Could not stage Loupist removal"
    ${EndIf}
    StrCpy $R5 "$loupistRollbackDir"
    System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
    ${If} $R2 == -1
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Could not stage Loupist removal"
    ${EndIf}
    IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
    ${If} $R4 != 0
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Could not stage Loupist removal"
    ${EndIf}
    IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
    ${If} $R4 == 0
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Could not stage Loupist removal"
    ${EndIf}

    ClearErrors
    FileOpen $R0 "$PLUGINSDIR\loupist-owned-files.txt" r
    ${If} ${Errors}
      RMDir "$loupistRollbackDir"
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      !insertmacro LOUPIST_ABORT_UNSAFE "Missing Loupist file manifest"
    ${EndIf}
    ${Do}
      ClearErrors
      FileReadUTF16LE $R0 $R1
      ${If} ${Errors}
        ${ExitDo}
      ${EndIf}
      !insertmacro LOUPIST_TRIM_EOL $R1
      ${If} $R1 != ""
      ${AndIf} $R1 != "${UNINSTALL_FILENAME}"
        StrCpy $R5 "$INSTDIR\$R1"
        System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
        ${If} $R2 != -1
          IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
          ${If} $R4 == 0
            IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
            ${If} $R4 == 0
              ${StdUtils.GetParentPath} $R4 "$loupistRollbackDir\$R1"
              ClearErrors
              CreateDirectory "$R4"
              ${IfNot} ${Errors}
                ClearErrors
                Rename "$R5" "$loupistRollbackDir\$R1"
              ${EndIf}
              ${If} ${Errors}
                FileClose $R0
                StrCpy $loupistRestoreFailed "0"
                Push ""
                Call un.LoupistRestoreRollbackTree
                ${If} $loupistRestoreFailed == "0"
                  RMDir "$loupistRollbackDir"
                ${EndIf}
                Pop $R5
                Pop $R4
                Pop $R3
                Pop $R2
                Pop $R1
                Pop $R0
                !insertmacro LOUPIST_ABORT_UNSAFE "Could not remove Loupist files"
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${Loop}
    FileClose $R0

    ; Commit only after every owned file moved cleanly.
    StrCpy $R5 "$INSTDIR\${UNINSTALL_FILENAME}"
    System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
    ${If} $R2 != -1
      IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
      ${If} $R4 == 0
        IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
        ${If} $R4 == 0
          Delete "$R5"
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ; Delete staged backup entries individually (no RMDir /r).
    ClearErrors
    FileOpen $R0 "$PLUGINSDIR\loupist-owned-files.txt" r
    ${IfNot} ${Errors}
      ${Do}
        ClearErrors
        FileReadUTF16LE $R0 $R1
        ${If} ${Errors}
          ${ExitDo}
        ${EndIf}
        !insertmacro LOUPIST_TRIM_EOL $R1
        ${If} $R1 != ""
          StrCpy $R5 "$loupistRollbackDir\$R1"
          System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
          ${If} $R2 != -1
            IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
            ${If} $R4 == 0
              IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_DIRECTORY}
              ${If} $R4 == 0
                Delete "$R5"
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${Loop}
      FileClose $R0
    ${EndIf}
    ClearErrors
    FileOpen $R0 "$PLUGINSDIR\loupist-owned-dirs.txt" r
    ${IfNot} ${Errors}
      ${Do}
        ClearErrors
        FileReadUTF16LE $R0 $R1
        ${If} ${Errors}
          ${ExitDo}
        ${EndIf}
        !insertmacro LOUPIST_TRIM_EOL $R1
        ${If} $R1 != ""
          StrCpy $R5 "$loupistRollbackDir\$R1"
          System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
          ${If} $R2 != -1
            IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
            ${If} $R4 == 0
              RMDir "$R5"
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${Loop}
      FileClose $R0
    ${EndIf}
    RMDir "$loupistRollbackDir"

    ; Remove only empty non-reparse owned directories deepest-first; preserve mixed user folders.
    ClearErrors
    FileOpen $R0 "$PLUGINSDIR\loupist-owned-dirs.txt" r
    ${IfNot} ${Errors}
      ${Do}
        ClearErrors
        FileReadUTF16LE $R0 $R1
        ${If} ${Errors}
          ${ExitDo}
        ${EndIf}
        !insertmacro LOUPIST_TRIM_EOL $R1
        ${If} $R1 != ""
          StrCpy $R5 "$INSTDIR\$R1"
          System::Call "kernel32::GetFileAttributesW(w R5) i .R2"
          ${If} $R2 != -1
            IntOp $R4 $R2 & ${LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT}
            ${If} $R4 == 0
              RMDir "$R5"
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${Loop}
      FileClose $R0
    ${EndIf}
    Delete "$PLUGINSDIR\loupist-owned-files.txt"
    Delete "$PLUGINSDIR\loupist-owned-dirs.txt"

    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
    RMDir "$INSTDIR"

    ; Defer Open With deregistration until removal commits cleanly.
    DeleteRegKey SHELL_CONTEXT "Software\Classes\${MARKDOWN_PROGID}"
    DeleteRegKey SHELL_CONTEXT "Software\Classes\${TABULAR_PROGID}"
    !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".md" "${MARKDOWN_PROGID}"
    !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".markdown" "${MARKDOWN_PROGID}"
    !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".mdx" "${MARKDOWN_PROGID}"
    !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".csv" "${TABULAR_PROGID}"
    !insertmacro LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH ".tsv" "${TABULAR_PROGID}"
    System::Call "shell32::SHChangeNotify(i,i,i,i) (0x08000000, 0x1000, 0, 0)"
    ClearErrors
    !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
  !macroend
!endif

; Keep setup and legacy-uninstaller invocation strictly inside the verified canonical dedicated tree.
!macro customInit
  StrCpy $INSTDIR "${LOUPIST_DIR}"
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ReadRegStr $1 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  ${If} $0 != ""
  ${AndIf} $0 != "$INSTDIR"
    !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
  ${EndIf}
  ${If} $1 != ""
  ${AndIf} $1 != '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
    !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist uninstaller"
  ${EndIf}
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ReadRegStr $2 HKCU "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString"
    ${If} $2 != ""
    ${AndIf} $2 != '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
      !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist uninstaller"
    ${EndIf}
  !endif
  !insertmacro LOUPIST_VERIFY_CANONICAL_INSTALL_DIR
  !insertmacro LOUPIST_ABORT_IF_REPARSE_FILE "$INSTDIR\${UNINSTALL_FILENAME}"
  !insertmacro LOUPIST_ABORT_IF_REPARSE_FILE "$INSTDIR\Loupist.exe"
  StrCpy $2 "$INSTDIR"
  System::Call "kernel32::GetFileAttributesW(w r2) i .r0"
  ${If} $0 != -1
    ReadRegStr $3 HKCU "${INSTALL_REGISTRY_KEY}" "LoupistOwnedRemoval"
    ${If} $3 == "1"
    ${AndIf} $1 == '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
    ${AndIf} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
      Push "$INSTDIR"
      Call LoupistVerifyTreeNoReparse
      Pop $0
      ${If} $0 != "1"
        !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
      ${EndIf}
    ${Else}
      InitPluginsDir
      File "/oname=$PLUGINSDIR\loupist-legacy-allowlist.txt" "$%LOUPIST_LEGACY_ALLOWLIST_MANIFEST%"
      ClearErrors
      FileOpen $loupistManifestHandle "$PLUGINSDIR\loupist-legacy-allowlist.txt" r
      ${If} ${Errors}
        Delete "$PLUGINSDIR\loupist-legacy-allowlist.txt"
        !insertmacro LOUPIST_ABORT_UNSAFE "Missing Loupist allowlist"
      ${EndIf}
      ClearErrors
      FileSeek $loupistManifestHandle 0 END $2
      ${If} ${Errors}
        FileClose $loupistManifestHandle
        Delete "$PLUGINSDIR\loupist-legacy-allowlist.txt"
        !insertmacro LOUPIST_ABORT_UNSAFE "Corrupt Loupist allowlist"
      ${EndIf}
      IntOp $3 $2 % ${LOUPIST_ALLOWLIST_RECORD_BYTES}
      IntOp $loupistManifestCount $2 / ${LOUPIST_ALLOWLIST_RECORD_BYTES}
      ${If} $3 != 0
      ${OrIf} $loupistManifestCount <= 0
        FileClose $loupistManifestHandle
        Delete "$PLUGINSDIR\loupist-legacy-allowlist.txt"
        !insertmacro LOUPIST_ABORT_UNSAFE "Corrupt Loupist allowlist"
      ${EndIf}
      Push "$INSTDIR"
      Push ""
      Call LoupistVerifyTreeAgainstManifest
      Pop $0
      FileClose $loupistManifestHandle
      Delete "$PLUGINSDIR\loupist-legacy-allowlist.txt"
      ${If} $0 != "1"
        !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInit
  !insertmacro LOUPIST_VERIFY_CANONICAL_INSTALL_DIR
  !insertmacro LOUPIST_ABORT_IF_REPARSE_FILE "$INSTDIR\Loupist.exe"
  ${IfNot} ${FileExists} "$INSTDIR\Loupist.exe"
    !insertmacro LOUPIST_ABORT_UNSAFE "Unexpected Loupist install location"
  ${EndIf}
!macroend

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
  !insertmacro LOUPIST_ACQUIRE_OWNED_INSTALL_LOCK $6 initial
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
      !insertmacro LOUPIST_ACQUIRE_OWNED_INSTALL_LOCK $6 retry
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
  WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "LoupistOwnedRemoval" "1"
  !insertmacro LOUPIST_RELEASE_OWNED_INSTALL_LOCK
!macroend
