; Buraq registers "Send with Buraq" in File Explorer and starts quietly in the tray at sign-in
; unless the person turned autostart off. Uninstalling cleans up every registry entry.
!macro NSIS_HOOK_POSTINSTALL
  IfFileExists "$APPDATA\fly.buraq.desktop\autostart-off" buraq_skip_autostart
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Buraq" '"$INSTDIR\buraq-desktop.exe" --background'
  buraq_skip_autostart:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\Buraq"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Buraq"
  DeleteRegKey HKCU "Software\Classes\buraq"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Buraq"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Buraq"
!macroend
