; Buraq adds "Send with Buraq" to File Explorer for this person when it starts. Uninstalling
; takes it out again, so no menu entry outlives the app.
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\Buraq"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Buraq"
  DeleteRegKey HKCU "Software\Classes\buraq"
!macroend
