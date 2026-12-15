; T-115 资源管理器右键集成（perUser → HKCU\Software\Classes；卸载即删净，不留系统残留）
; 文件右键（只对 .md；经 SystemFileAssociations 不劫持 .md ProgID）= Nova.exe "<文件>"
;   （main argv 分类：文件 → 开文档）
; 目录右键 = Nova.exe "<目录>"（main argv 分类：目录 → 作为库打开）
!macro customInstall
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.md\shell\NovaOpen" "MUIVerb" "用 Nova 打开"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.md\shell\NovaOpen" "Icon" "$INSTDIR\Nova.exe"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.md\shell\NovaOpen\command" "" '"$INSTDIR\Nova.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\shell\NovaOpenDir" "MUIVerb" "用 Nova 打开"
  WriteRegStr HKCU "Software\Classes\Directory\shell\NovaOpenDir" "Icon" "$INSTDIR\Nova.exe"
  WriteRegStr HKCU "Software\Classes\Directory\shell\NovaOpenDir\command" "" '"$INSTDIR\Nova.exe" "%1"'
!macroend
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.md\shell\NovaOpen"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\NovaOpenDir"
  ; T-128 前注册过 HKCU\Software\Classes\*\shell\NovaOpen（全文件通配），存量装机升级即清；
  ; 键不存在时 DeleteRegKey 无副作用
  DeleteRegKey HKCU "Software\Classes\*\shell\NovaOpen"
!macroend
