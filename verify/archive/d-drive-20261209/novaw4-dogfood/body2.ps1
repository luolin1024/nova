$win = Get-Window
Click-Name $win '设置（Ctrl+,）' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 2
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  $t = $e.Current.ControlType.ProgrammaticName
  if ($t -match 'Edit|ComboBox|Button|TabItem' -and $n) { Write-Output ("  [$t] " + $n.Substring(0, [Math]::Min(70, $n.Length))); $i++ }
  if ($i -gt 80) { break }
}
