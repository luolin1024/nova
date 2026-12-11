Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
Click-Name $win '设置（Ctrl+,）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 2
Click-Name $win 'AI' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 2
$dlg = Find-Name $win '设置' $null
$r = $dlg.Current.BoundingRectangle
$cx = [int]($r.X + $r.Width / 2); $cy = [int]($r.Y + $r.Height / 2)
[W]::SetCursorPos($cx, $cy) | Out-Null
Start-Sleep -Milliseconds 300
$tav = $null
for ($round = 1; $round -le 6 -and -not $tav; $round++) {
  for ($k = 0; $k -lt 4; $k++) { [W]::mouse_event(0x800, 0, 0, [uint32]4294967176, [UIntPtr]::Zero); Start-Sleep -Milliseconds 80 }
  Start-Sleep -Milliseconds 400
  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -match 'Tavily') { $tav = $e; break } }
  Write-Output "ROUND $round tav=$($tav -ne $null)"
}
if ($tav) {
  $tav.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('sk-w4-dogfood-tavily')
  Write-Output 'TAVILY KEY SET'
  Shot $win '07-research-key'
  Start-Sleep -Milliseconds 400
  Click-Name $win '保存' ([System.Windows.Automation.ControlType]::Button) | Out-Null
  Start-Sleep -Seconds 2
  Write-Output 'SAVED'
} else {
  Write-Output 'TAVILY NEVER FOUND'
  Shot $win '07-research-key-miss'
}
