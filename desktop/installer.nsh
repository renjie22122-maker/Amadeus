!define AMADEUS_LOGIN_RUN "Software\Microsoft\Windows\CurrentVersion\Run"
!define AMADEUS_LOGIN_NAME "Amadeus Desktop"
!ifndef BUILD_UNINSTALLER
  Var AmadeusPreviousExe
!endif

; electron-builder skips CHECK_APP_RUNNING inside an elevation helper. This
; installer supports one current user's data and must never skip the backup.
!macro customInit
  ${If} ${UAC_IsInnerInstance}
  ${OrIf} $installMode == "all"
  ${OrIf} ${isDeleteAppData}
    MessageBox MB_OK|MB_ICONSTOP "请使用原 Windows 账户安装，勿指定全部用户或删除数据。$\r$\nInstall for the current user without deleting application data." /SD IDOK
    SetErrorLevel 12
    Quit
  ${EndIf}
!macroend

; installSection.nsh calls this after folder selection, before uninstallOldVersion.
; Never stop a running app or interrupt its tasks. nsProcess reports 603 only
; when the executable is absent. Manual uninstall also checks for the app.
!macro customCheckAppRunning
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${nsProcess::Unload}
  ${If} $R0 != 603
    MessageBox MB_OK|MB_ICONSTOP "请等待任务结束，从系统托盘退出 Amadeus 后重试。$\r$\nQuit Amadeus from the system tray and retry." /SD IDOK
    SetErrorLevel 11
    Quit
  ${EndIf}
  !ifndef BUILD_UNINSTALLER
    !insertmacro amadeusBackupBeforeInstall
  !endif
!macroend

!macro amadeusBackupBeforeInstall
  ; Match the registry lookup and legacy fallback in installUtil.nsh. The
  ; selected destination can differ from the directory about to be removed.
  ReadRegStr $R2 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R2 == ""
    ReadRegStr $R3 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
    !ifdef UNINSTALL_REGISTRY_KEY_2
      ${If} $R3 == ""
        ReadRegStr $R3 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
      ${EndIf}
    !endif
    ${If} $R3 != ""
      !insertmacro GetInQuotes $R2 "$R3"
      ${If} $R2 == ""
        Goto amadeusBackupPathError
      ${EndIf}
      Push $R2
      Call GetFileParent
      Pop $R2
    ${Else}
      StrCpy $R2 "$INSTDIR"
    ${EndIf}
  ${EndIf}

  ; Only an existing standalone installation can donate a login preference.
  StrCpy $AmadeusPreviousExe ""
  ${If} ${FileExists} "$R2\${UNINSTALL_FILENAME}"
    StrCpy $AmadeusPreviousExe "$R2\${APP_EXECUTABLE_FILENAME}"
  ${EndIf}

  ; Use only the new installer payload. The old application may be incomplete.
  ClearErrors
  SetOutPath "$PLUGINSDIR"
  File "/oname=$PLUGINSDIR\backup-node.exe" "${BUILD_RESOURCES_DIR}\node.exe"
  File "/oname=$PLUGINSDIR\upgrade-backup.mjs" "${PROJECT_DIR}\desktop\upgrade-backup.mjs"
  IfErrors amadeusBackupError
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_OPTIONS", p 0)'
  ; A final dot prevents a trailing backslash from escaping the closing quote.
  StrCpy $R3 '"$PLUGINSDIR\backup-node.exe" "$PLUGINSDIR\upgrade-backup.mjs" "$R2\." "$INSTDIR\." "${VERSION}"'
  StrLen $R4 "$R3"
  IntOp $R4 $R4 + 1
  ${If} $R4 >= ${NSIS_MAX_STRLEN}
    Goto amadeusBackupPathError
  ${EndIf}

  SetDetailsPrint both
  DetailPrint "正在检查和备份 Amadeus 用户数据… / Checking and backing up Amadeus data..."
  nsExec::ExecToStack "$R3"
  Pop $R0
  Pop $R1
  StrCmp $R0 "0" amadeusBackupReady
  StrCmp $R0 "11" amadeusBackupBusy
  StrCmp $R0 "12" amadeusBackupPathError
  StrCmp $R0 "13" amadeusBackupSpaceError
  amadeusBackupError:
    MessageBox MB_OK|MB_ICONSTOP "用户数据备份或校验失败，旧版未移除。请检查数据目录和 $LOCALAPPDATA\Amadeus\Backups 的访问权限后重试。$\r$\nBackup failed. The previous installation is unchanged." /SD IDOK
    SetErrorLevel 14
    Quit
  amadeusBackupBusy:
    MessageBox MB_OK|MB_ICONSTOP "数据目录正在使用。请从托盘退出 Amadeus，关闭占用该目录的后台后重试。$\r$\nClose the service using this data directory and retry." /SD IDOK
    SetErrorLevel 11
    Quit
  amadeusBackupPathError:
    MessageBox MB_OK|MB_ICONSTOP "路径不安全或过长。请检查安装目录，确保个人数据和备份均在新旧安装目录之外。$\r$\nCheck the paths. Keep data and backups outside both application folders." /SD IDOK
    SetErrorLevel 12
    Quit
  amadeusBackupSpaceError:
    MessageBox MB_OK|MB_ICONSTOP "备份空间不足，旧版未移除。请为 $LOCALAPPDATA\Amadeus\Backups 腾出空间后重试。$\r$\nFree disk space for the backup and retry." /SD IDOK
    SetErrorLevel 13
    Quit
  amadeusBackupReady:
    DetailPrint "用户数据检查完成，已有数据备份位置 / Existing data backups: $LOCALAPPDATA\Amadeus\Backups"
    SetDetailsPrint lastused
    ClearErrors
!macroend

; Runs after NSIS has extracted the application and registered its uninstaller.
; Keep the standard removal path available even if the payload check fails.
!macro customInstall
  ClearErrors
  CreateShortCut "$SMPROGRAMS\Uninstall Amadeus.lnk" "$INSTDIR\${UNINSTALL_FILENAME}" "/currentuser"
  IfErrors amadeusUninstallError
  IfFileExists "$INSTDIR\${UNINSTALL_FILENAME}" 0 amadeusUninstallError
  ReadRegStr $R0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  StrCmp $R0 "" amadeusUninstallError
  DetailPrint "Checking Amadeus installation..."
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 amadeusFilesError
  nsExec::ExecToStack /TIMEOUT=180000 '"$INSTDIR\resources\runtime\node.exe" "$INSTDIR\resources\verify-install.mjs"'
  Pop $R0
  Pop $R1
  StrCmp $R0 "0" amadeusVerified
  DetailPrint "$R1"
  Goto amadeusFilesError

  amadeusUninstallError:
    MessageBox MB_OK|MB_ICONSTOP "Amadeus could not create the Windows uninstall entry. Check write access and run setup again." /SD IDOK
    SetErrorLevel 2
    Abort

  amadeusFilesError:
    MessageBox MB_OK|MB_ICONSTOP "Amadeus 安装不完整，请检查磁盘空间与写入权限，重新运行完整安装包。$\r$\nInstallation incomplete. Check disk space and permissions, then run setup again.$\r$\n$R1" /SD IDOK
    SetErrorLevel 3
    Abort
  amadeusVerified:
    DetailPrint "$R1"
    ; A same-place upgrade needs no change. On a move, rebind only the exact
    ; old executable after successful verification, keeping Task Manager's state.
    ${If} $AmadeusPreviousExe != ""
    ${AndIf} $AmadeusPreviousExe != "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ReadRegStr $R0 HKCU "${AMADEUS_LOGIN_RUN}" "${AMADEUS_LOGIN_NAME}"
      ${If} $R0 == '"$AmadeusPreviousExe"'
      ${OrIf} $R0 == "$AmadeusPreviousExe"
        WriteRegStr HKCU "${AMADEUS_LOGIN_RUN}" "${AMADEUS_LOGIN_NAME}" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
      ${EndIf}
      ClearErrors
    ${EndIf}
!macroend

!macro customUnInstall
  ; Leave the checkout launcher, other paths and custom arguments untouched.
  ${IfNot} ${isUpdated}
    ReadRegStr $R0 HKCU "${AMADEUS_LOGIN_RUN}" "${AMADEUS_LOGIN_NAME}"
    ${If} $R0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
    ${OrIf} $R0 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      DeleteRegValue HKCU "${AMADEUS_LOGIN_RUN}" "${AMADEUS_LOGIN_NAME}"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${AMADEUS_LOGIN_NAME}"
    ${EndIf}
    ClearErrors
  ${EndIf}
  Delete "$SMPROGRAMS\Uninstall Amadeus.lnk"
!macroend
