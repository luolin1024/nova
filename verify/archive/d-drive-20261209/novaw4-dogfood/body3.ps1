$win = Get-Window
Click-Name $win 'AI' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 2
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  $t = $e.Current.ControlType.ProgrammaticName
  if ($t -match 'Edit|ComboBox|Button|CheckBox|TabItem|ListItem' -and $n) { Write-Output ("  [$t] " + $n.Substring(0, [Math]::Min(80, $n.Length))); $i++ }
  if ($i -gt 90) { break }
}
