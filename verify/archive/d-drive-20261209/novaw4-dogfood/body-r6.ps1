$win = Get-Window
Click-Name $win '报告预览，确认落盘' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 3
Shot $win 'research-08-diff-preview'
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $n -and $n.Trim()) { Write-Output ("  BTN [" + $n.Substring(0,[Math]::Min(50,$n.Length)) + "]"); $i++ }
  if ($i -gt 18) { break }
}
