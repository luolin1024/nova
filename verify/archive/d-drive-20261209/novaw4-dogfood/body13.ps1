Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
Click-Name $win '设置（Ctrl+,）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 2
Click-Name $win 'AI' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 2
# 找 Tavily API Key 字段（虚拟渲染前先滚到底）
$anchor = Find-Name $win '测试连接' ([System.Windows.Automation.ControlType]::Button)
if ($anchor) {
  $pt = $null
  try { $pt = $anchor.GetClickablePoint() } catch { $r2 = $anchor.Current.BoundingRectangle; $pt = New-Object System.Windows.Point(($r2.X + $r2.Width/2), ($r2.Y + $r2.Height/2)) }
  [W]::SetCursorPos([int]$pt.X, [int]$pt.Y) | Out-Null
  Start-Sleep -Milliseconds 300
  for ($k = 0; $k -lt 14; $k++) { [W]::mouse_event(0x800, 0, 0, [uint32]4294967176, [UIntPtr]::Zero); Start-Sleep -Milliseconds 100 }
  Start-Sleep -Milliseconds 600
}
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$tav = $null
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -match 'Tavily') { $tav = $e; break }
}
if (-not $tav) {
  foreach ($e in $all) { if ($e.Current.Name -match 'Tavily') { Write-Output ("SEEN: [$($e.Current.ControlType.ProgrammaticName)] " + $e.Current.Name.Substring(0,[Math]::Min(50,$e.Current.Name.Length))) } }
  Write-Output 'TAVILY-EDIT MISS'
} else {
  $tav.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('sk-w4-dogfood-tavily')
  Write-Output 'TAVILY KEY SET'
}
Shot $win '07-research-key'
Start-Sleep -Milliseconds 500
Click-Name $win '保存' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 2
