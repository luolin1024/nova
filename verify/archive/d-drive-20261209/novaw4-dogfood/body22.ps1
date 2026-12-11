$win = Get-Window
Click-Name $win '打开 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 4
Shot $win '09-dock-toggle-state'
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  $t = $e.Current.ControlType.ProgrammaticName
  if ($t -match 'Edit|Button' -and $n) { Write-Output ("[$t] " + $n.Substring(0,[Math]::Min(55,$n.Length))); $i++ }
  if ($i -gt 40) { break }
}
