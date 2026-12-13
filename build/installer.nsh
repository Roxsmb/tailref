; TailRef Studio - NSIS metinleri ve sessiz kurulum değişkeni

!macro customInit
  ReadEnvStr $0 "TailRef_INSTALL_DIR"
  ${If} $0 != ""
    StrCpy $INSTDIR $0
  ${EndIf}
!macroend

; B9 nedeniyle exe'ye rcedit uygulanmıyor; exe'nin kendi simgesi Electron
; kalıyor. Kısayolları resources\icon.ico'ya yönlendirerek Start menüsü,
; masaüstü ve görev çubuğunun TailRef simgesini göstermesini sağla.
!macro customInstall
  ${If} ${FileExists} "$INSTDIR\resources\icon.ico"
    ${If} ${FileExists} "$newStartMenuLink"
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$INSTDIR\resources\icon.ico" 0 "" "" "${APP_DESCRIPTION}"
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
    ${If} ${FileExists} "$newDesktopLink"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$INSTDIR\resources\icon.ico" 0 "" "" "${APP_DESCRIPTION}"
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    ${EndIf}
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayIcon" "$INSTDIR\resources\icon.ico,0"
    ; electron-builder'ın dosya ilişkilendirmesi ProgId'yi "TailRef Board"
    ; adıyla kurar. Yükseltmelerde ve Explorer'ın eski simge önbelleğinde
    ; DefaultIcon $appExe'ye (Electron simgesi) dönmesin diye hedefi burada
    ; kesinleştir ve shell'e değişikliği bildir.
    WriteRegStr SHELL_CONTEXT "Software\Classes\TailRef Board\DefaultIcon" "" "$INSTDIR\resources\icon.ico,0"
    System::Call "shell32::SHChangeNotify(i,i,i,i) (0x08000000, 0x1000, 0, 0)"
  ${EndIf}
!macroend

; electron-builder'ın APP_UNASSOCIATE makrosu ProgId'yi siler, ancak
; `.tail` uzantısının varsayılan değerini bırakır. Kaldırma sonrası sahipsiz
; bir ilişkilendirme kalmasın diye yalnızca bize ait değeri temizle.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ReadRegStr $0 SHELL_CONTEXT "Software\Classes\.tail" ""
    ${If} $0 == "TailRef Board"
      DeleteRegValue SHELL_CONTEXT "Software\Classes\.tail" ""
    ${EndIf}
  ${endif}
!macroend

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "TailRef Studio"
  !define MUI_WELCOMEPAGE_TITLE_3LINES
  !define MUI_WELCOMEPAGE_TEXT "Referans tahtası ve 3D poz stüdyosu kurulacak.$\r$\n$\r$\nKurulum birkaç saniye sürer. İstersen kurulum klasörünü değiştirebilirsin."
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customFinishPage
  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !endif

  !define MUI_FINISHPAGE_TITLE "Kurulum tamamlandı"
  !define MUI_FINISHPAGE_TEXT "TailRef Studio hazır.$\r$\n$\r$\nTahtanı açıp 3D poz paneliyle çalışmaya başlayabilirsin."
  !insertmacro MUI_PAGE_FINISH
!macroend