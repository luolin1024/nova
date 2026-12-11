$proc = Get-Process app | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$iua = New-Object -ComObject UIAutomationCore.CUIAutomation
$root = $iua.GetRootElement()
$hcond = $iua.CreatePropertyCondition(3005, [int]$proc.MainWindowHandle)  # HWND property
$win = $root.FindFirst(4, $hcond)  # TreeScope_Children=2? 4=Descendants
if (-not $win) { Write-Output 'NO WIN'; exit 1 }
$cond = $iua.CreatePropertyCondition(30005, '研究')  # NameProperty=30005? actually 30005=Name
$e = $win.FindFirst(4, $cond)
if (-not $e) {
  $cond2 = $iua.CreatePropertyCondition(30006, '研究模式：发送即发起研究（拆解 → 检索 → 报告 → 确认落盘）；选中「知识研究」技能同样生效')
  $e = $win.FindFirst(4, $cond2)
}
if (-not $e) { Write-Output 'SWITCH MISS'; exit 1 }
Write-Output "FOUND: name=[$($e.CurrentName)] help=[$($e.CurrentHelpText)]"
$leg = $e.GetCurrentPattern(10018)  # UIA_LegacyIAccessiblePatternId=10018
$leg.DoDefaultAction()
Write-Output 'DEFAULT ACTION DONE'
Start-Sleep -Seconds 2
$all = $iua.CreateTreeWalker($iua.ControlViewWalkerCondition).GetFirstChildElement($win)
