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
!macroend

!macro customUnInstall
  Delete "$SMPROGRAMS\Uninstall Amadeus.lnk"
!macroend
