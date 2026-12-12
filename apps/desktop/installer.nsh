; In Builder 26.18, APP_FILENAME is also the default installation folder.
; Keep its folder casing independent from PRODUCT_FILENAME (officedex.exe).
!define /redef APP_FILENAME "OfficeDex"

!macro matchOfficeDexInstall ROOT TARGET RESULT
  StrCpy ${RESULT} "0"
  ReadRegStr $R4 ${ROOT} "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R4 == ""
    ; Wails 1.x only writes a quoted path to uninstall.exe.
    ReadRegStr $R4 ${ROOT} "${UNINSTALL_REGISTRY_KEY}" UninstallString
    StrCpy $R5 $R4 1
    StrCpy $R6 $R4 1 -1
    ${If} $R5 == '$\"'
    ${AndIf} $R6 == '$\"'
      StrCpy $R4 $R4 -1 1
      GetFullPathName /SHORT $R4 "$R4"
      GetFullPathName /SHORT $R5 "${TARGET}\uninstall.exe"
      ${If} $R4 != ""
      ${AndIf} $R4 == $R5
        StrCpy ${RESULT} "1"
      ${EndIf}
    ${EndIf}
  ${Else}
    GetFullPathName /SHORT $R4 "$R4\."
    ${If} $R4 == ${TARGET}
      StrCpy ${RESULT} "1"
    ${EndIf}
  ${EndIf}
!macroend

!macro customInit
  ${If} ${Silent}
    ${IfNot} ${isForAllUsers}
    ${AndIfNot} ${isForCurrentUser}
      ; 1.x passes /S /D=... without an install-mode flag. Its uninstall entry
      ; has UninstallString but no InstallLocation. Match the exact target so
      ; upgrades keep the right scope even when both scopes have installs.
      !insertmacro GetDParameter $R3
      ${If} $R3 != ""
        GetFullPathName /SHORT $R9 "$R3\."
        StrCpy $R7 "0"
        StrCpy $R8 "0"
        ${If} $R9 != ""
          !insertmacro matchOfficeDexInstall HKLM $R9 $R7
          !insertmacro matchOfficeDexInstall HKCU $R9 $R8
        ${EndIf}
        ${If} $R7 == "1"
        ${AndIf} $R8 == "0"
          !insertmacro setInstallModePerAllUsers
        ${ElseIf} $R7 == "0"
        ${AndIf} $R8 == "1"
          !insertmacro setInstallModePerUser
        ${ElseIf} ${FileExists} "$R3\${APP_EXECUTABLE_FILENAME}"
          DetailPrint "Could not determine the OfficeDex install scope. Use /allusers or /currentuser."
          SetErrorLevel 2
          Quit
        ${EndIf}
        ClearErrors
      ${EndIf}
    ${EndIf}
    ; Builder's silent section uses this flag to request elevation.
    ${If} $installMode == "all"
      StrCpy $hasPerMachineInstallation "1"
    ${Else}
      StrCpy $hasPerMachineInstallation "0"
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  WriteRegStr SHCTX "Software\Classes\officedex" "" "URL:OfficeDex"
  WriteRegStr SHCTX "Software\Classes\officedex" "URL Protocol" ""
  WriteRegStr SHCTX "Software\Classes\officedex\DefaultIcon" "" '"$appExe",0'
  WriteRegStr SHCTX "Software\Classes\officedex\shell\open\command" "" '"$appExe" "%1"'
!macroend

!macro customUnInstall
  ReadRegStr $R3 SHCTX "Software\Classes\officedex\shell\open\command" ""
  ${If} $R3 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
    DeleteRegKey SHCTX "Software\Classes\officedex"
  ${EndIf}
!macroend
