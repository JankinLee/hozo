; Hozo NSIS customization: uninstaller options page checkbox to delete ~/.hozo.
; Only compiled into the uninstaller pass (electron-builder includes this file in both passes).
!ifdef BUILD_UNINSTALLER
  !include "LogicLib.nsh"
  !include "FileFunc.nsh"
  !include "nsDialogs.nsh"
  !include "WinMessages.nsh"

  Var HozoHistoryDir
  Var HozoDeleteHistory
  Var HozoDialog
  Var HozoHistoryCheckbox

  ; un.onInit hook: resolve ~/.hozo the same way the app does (USERPROFILE first).
  ; Default is keep; only ticking the options-page checkbox or /DELETE_DATA sets 1.
  !macro customUnInit
    ReadEnvStr $HozoHistoryDir "USERPROFILE"
    StrCmp $HozoHistoryDir "" 0 +2
      StrCpy $HozoHistoryDir $PROFILE
    StrCpy $HozoHistoryDir "$HozoHistoryDir\.hozo"
    StrCpy $HozoDeleteHistory "0"
  !macroend

  ; Add a non-blocking checkbox page after Welcome (electron-builder page-list hook).
  !macro customUnWelcomePage
    !insertmacro MUI_UNPAGE_WELCOME
    UninstPage custom un.hozoHistoryPage un.hozoHistoryPageLeave
  !macroend

  ; Standard MUI header text without depending on the MUI2 include order.
  Function un.hozoSetHistoryHeader
    GetDlgItem $0 $HWNDPARENT 1037
    SendMessage $0 ${WM_SETTEXT} 0 "STR:Uninstall options"
    GetDlgItem $0 $HWNDPARENT 1038
    SendMessage $0 ${WM_SETTEXT} 0 "STR:Keep or delete your Hozo history data"
  FunctionEnd

  Function un.hozoHistoryPage
    ${If} ${Silent}
      Abort
    ${EndIf}
    Call un.hozoSetHistoryHeader

    nsDialogs::Create 1018
    Pop $HozoDialog
    ${If} $HozoDialog == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 18u "Uninstalling Hozo removes the app. Your history data is stored in:"
    Pop $0
    ${NSD_CreateLabel} 0 20u 100% 18u "$HozoHistoryDir"
    Pop $0
    ${NSD_CreateCheckBox} 0 48u 100% 34u "Also delete Hozo history data (frames, ledger, sources, settings, and saved API keys in this folder)"
    Pop $HozoHistoryCheckbox
    ${If} $HozoDeleteHistory == "1"
      ${NSD_Check} $HozoHistoryCheckbox
    ${Else}
      ${NSD_Uncheck} $HozoHistoryCheckbox
    ${EndIf}
    ${NSD_CreateLabel} 0 88u 100% 42u "Leave this unchecked (default) to keep your history data. Checked data is permanently deleted and cannot be recovered."
    Pop $0

    nsDialogs::Show
  FunctionEnd

  Function un.hozoHistoryPageLeave
    ${NSD_GetState} $HozoHistoryCheckbox $0
    StrCpy $HozoDeleteHistory $0
  FunctionEnd

  ; electron-builder calls this at the start of the uninstall section, before removing files.
  ; Save the working registers the template expects after the hook returns.
  !macro customUnInstall
    Push $0
    Push $1
    Push $2
    Push $3
    Call un.hozoUninstallHistoryChoice
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  !macroend

  ; Silent mode has no console; record its outcome in an append-only temp log (best effort).
  !macro hozoSilentLog LINE
    ${If} ${Silent}
      FileOpen $3 "$TEMP\Hozo-uninstall.log" a
      ${If} $3 != ""
        FileSeek $3 0 END
        FileWrite $3 "${LINE}$\r$\n"
        FileClose $3
      ${EndIf}
    ${EndIf}
  !macroend

  Function un.hozoUninstallHistoryChoice
    ; Silent (/S): never prompt and keep by default; only explicit /DELETE_DATA opts in.
    ; Interactive: the checkbox page already set HozoDeleteHistory (0 = keep, 1 = delete).
    ${If} ${Silent}
      StrCpy $HozoDeleteHistory "0"
      ClearErrors
      ${GetParameters} $0
      ${GetOptions} $0 "/DELETE_DATA" $1
      ${IfNot} ${Errors}
        StrCpy $HozoDeleteHistory "1"
      ${Else}
        DetailPrint "Hozo history data kept at $HozoHistoryDir (silent uninstall; pass /DELETE_DATA to delete it)."
        !insertmacro hozoSilentLog "Hozo: history data kept at $HozoHistoryDir. Silent uninstall never deletes history data; pass /DELETE_DATA to delete it."
        Return
      ${EndIf}
    ${EndIf}

    StrCmp $HozoDeleteHistory "1" 0 hozo_hist_done
      IfFileExists "$HozoHistoryDir\*.*" hozo_hist_has_data hozo_hist_no_data
      hozo_hist_no_data:
        DetailPrint "No Hozo history data found at $HozoHistoryDir."
        Goto hozo_hist_done
      hozo_hist_has_data:
        DetailPrint "Deleting Hozo history data at $HozoHistoryDir"
        ClearErrors
        RMDir /r "$HozoHistoryDir"
        IfErrors hozo_hist_failed
        IfFileExists "$HozoHistoryDir\*.*" hozo_hist_failed
        DetailPrint "Hozo history data deleted: $HozoHistoryDir"
        !insertmacro hozoSilentLog "Hozo: history data deleted: $HozoHistoryDir"
        Goto hozo_hist_done
      hozo_hist_failed:
        DetailPrint "Hozo history deletion incomplete: $HozoHistoryDir"
        !insertmacro hozoSilentLog "Hozo: history deletion incomplete: $HozoHistoryDir"
        ${IfNot} ${Silent}
          MessageBox MB_OK|MB_ICONEXCLAMATION "Hozo could not remove all files in $HozoHistoryDir.$\r$\nClose any app using them and delete the folder manually."
        ${EndIf}
    hozo_hist_done:
  FunctionEnd
!endif
