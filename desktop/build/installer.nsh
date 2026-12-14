; T-115 资源管理器右键集成（perUser → HKCU\Software\Classes；卸载即删净，不留系统残留）
; 文件右键 = Nova.exe "<文件>"（main argv 分类：文件 → 开文档）
; 目录右键 = Nova.exe "<目录>"（main argv 分类：目录 → 作为库打开）
!macro customInstall
  WriteRegStr HKCU "Software\Classes\*\shell\NovaOpen" "MUIVerb" "用 Nova 打开"
  WriteRegStr HKCU "Software\Classes\*\shell\NovaOpen" "Icon" "$INSTDIR\Nova.exe"
  WriteRegStr HKCU "Software\Classes\*\shell\NovaOpen\command" "" '"$INSTDIR\Nova.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\shell\NovaOpenDir" "MUIVerb" "用 Nova 打开"
  WriteRegStr HKCU "Software\Classes\Directory\shell\NovaOpenDir" "Icon" "$INSTDIR\Nova.exe"
  WriteRegStr HKCU "Software\Classes\Directory\shell\NovaOpenDir\command" "" '"$INSTDIR\Nova.exe" "%1"'
!macroend
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\*\shell\NovaOpen"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\NovaOpenDir"
!macroend
