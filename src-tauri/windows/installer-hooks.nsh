!define ONLY_ELECTRON_GUID "e423ca96-0456-50cc-8ab4-1e871370f613"
!define ONLY_ELECTRON_INSTALL "Software\${ONLY_ELECTRON_GUID}"
!define ONLY_ELECTRON_UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\${ONLY_ELECTRON_GUID}"

Var OnlyElectronInstall
Var OnlyMigrating

!macro NSIS_HOOK_PREINSTALL
  !if "${PRODUCTNAME}" == "Only"
    ReadRegStr $OnlyElectronInstall HKCU "${ONLY_ELECTRON_INSTALL}" "InstallLocation"
    ${If} $OnlyElectronInstall != ""
    ${AndIf} ${FileExists} "$OnlyElectronInstall\resources\app.asar"
    ${AndIf} ${FileExists} "$OnlyElectronInstall\resources\app-update.yml"
      ; Keep the registered Electron path on update and on a default-path reinstall.
      ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
        StrCpy $INSTDIR $OnlyElectronInstall
        SetOutPath "$INSTDIR"
      ${EndIf}
      ${If} $INSTDIR == $OnlyElectronInstall
        StrCpy $OnlyMigrating 1
      ${EndIf}
    ${EndIf}
  !endif
!macroend

!macro NSIS_HOOK_POSTINSTALL
  FileOpen $0 "$INSTDIR\.only-installed" w
  FileClose $0
  !if "${PRODUCTNAME}" == "Only"
    WriteRegStr HKCU "Software\Classes\only" "" "URL:Only"
    WriteRegStr HKCU "Software\Classes\only" "URL Protocol" ""
    WriteRegStr HKCU "Software\Classes\only\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr HKCU "Software\Classes\only\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  !endif

  ${If} $OnlyMigrating == 1
    ; Remove only legacy program files after the new executable and uninstaller exist.
    Delete "$INSTDIR\resources\app-update.yml"
    Delete "$INSTDIR\resources\app.asar"
    Delete "$INSTDIR\resources\elevate.exe"
    Delete "$INSTDIR\resources\icon.ico"
    RMDir "$INSTDIR\resources"
    Delete "$INSTDIR\locales\*.pak"
    RMDir "$INSTDIR\locales"
    Delete "$INSTDIR\chrome_100_percent.pak"
    Delete "$INSTDIR\chrome_200_percent.pak"
    Delete "$INSTDIR\d3dcompiler_47.dll"
    Delete "$INSTDIR\dxcompiler.dll"
    Delete "$INSTDIR\dxil.dll"
    Delete "$INSTDIR\ffmpeg.dll"
    Delete "$INSTDIR\icudtl.dat"
    Delete "$INSTDIR\libEGL.dll"
    Delete "$INSTDIR\libGLESv2.dll"
    Delete "$INSTDIR\LICENSE.electron.txt"
    Delete "$INSTDIR\LICENSES.chromium.html"
    Delete "$INSTDIR\resources.pak"
    Delete "$INSTDIR\snapshot_blob.bin"
    Delete "$INSTDIR\v8_context_snapshot.bin"
    Delete "$INSTDIR\vk_swiftshader_icd.json"
    Delete "$INSTDIR\vk_swiftshader.dll"
    Delete "$INSTDIR\vulkan-1.dll"
    Delete "$INSTDIR\Uninstall Only.exe"
    DeleteRegKey HKCU "${ONLY_ELECTRON_INSTALL}"
    DeleteRegKey HKCU "${ONLY_ELECTRON_UNINSTALL}"

    ; The Electron updater uses --force-run where Tauri uses /R.
    ${GetParameters} $0
    ${GetOptions} $0 "--force-run" $1
    ${IfNot} ${Errors}
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$INSTDIR\.only-installed"
  RMDir "$INSTDIR"
  !if "${PRODUCTNAME}" == "Only"
    ; An alternate installed copy may have replaced this registration.
    ReadRegStr $0 HKCU "Software\Classes\only\shell\open\command" ""
    ${If} $0 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey HKCU "Software\Classes\only"
    ${EndIf}
  !endif
!macroend
