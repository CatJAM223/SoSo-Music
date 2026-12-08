; Keep the saved choice as the default in both interactive dialogs.
!define MUI_LANGDLL_ALWAYSSHOW
!define MUI_LANGDLL_WINDOWTITLE "Язык / Language"
!define MUI_LANGDLL_INFO "Выберите язык / Select a language"

; Modern UI skips the uninstaller's selector when the registry value exists.
!macroundef MUI_UNGETLANGUAGE
!macro MUI_UNGETLANGUAGE
  Push $R8
  Push $R9
  ${GetParameters} $R8
  ClearErrors
  ${GetOptions} $R8 "/P" $R9
  ${If} ${Errors}
    !insertmacro MUI_LANGDLL_DISPLAY
  ${Else}
    ReadRegStr $R9 "${MUI_LANGDLL_REGISTRY_ROOT}" "${MUI_LANGDLL_REGISTRY_KEY}" "${MUI_LANGDLL_REGISTRY_VALUENAME}"
    ${If} $R9 != ""
      StrCpy $LANGUAGE $R9
    ${EndIf}
  ${EndIf}
  Pop $R9
  Pop $R8
  ClearErrors
!macroend
