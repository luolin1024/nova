Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
Click-Name $win '设置（Ctrl+,）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 2
Click-Name $win 'AI' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 2
$dlg = Find-Name $win '设置' ([System.Windows.Automation.ControlType]::Window)
if (-not $dlg) { $dlg = Find-Name $win '设置' $null }
if (-not $dlg) { Write-Output 'DIALOG MISS'; Shot $win '07-dialog-miss'; exit 1 }
$r = $dlg.Current.BoundingRectangle
$cx = [int]($r.X + $r.Width / 2); $cy = [int]($r.Y + $r.Height / 2)
Write-Output "DIALOG RECT: $([int]$r.X),$([int]$r.Y) $([int]$r.Width)x$([int]$r.Height) center=($cx,$cy)"
[W]::SetCursorPos($cx, $cy) | Out-Null
Start-Sleep -Milliseconds 300
for ($k = 0; $k -lt 18; $k++) { [W]::mouse_event(0x800, 0, 0, [uint32]4294967176, [UIntPtr]::Zero); Start-Sleep -Milliseconds 90 }
Start-Sleep -Milliseconds 700
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$tav = $null
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -match 'Tavily') { $tav = $e; break }
}
if ($tav) {
  $tav.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('sk-w4-dogfood-tavily')
  Write-Output 'TAVILY KEY SET'
  Shot $win '07-research-key'
  Start-Sleep -Milliseconds 400
  Click-Name $win '保存' ([System.Windows.Automation.ControlType]::Button) | Out-Null
  Start-Sleep -Seconds 2
} else {
  foreach ($e in $all) { $n = $e.Current.Name; if ($n -match 'Tavily|搜索服务|子问题|来源上限|MCP') { Write-Output ("SEEN [$($e.Current.ControlType.ProgrammaticName)] " + $n.Substring(0,[Math]::Min(40,$n.Length))) } }
  Write-Output 'TAVILY MISS AFTER SCROLL'
  Shot $win '07-research-key-miss'
}
