$win = Get-Window
Click-Name $win '确认子问题，开始检索' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 8
Shot $win 'research-06-searching'
$found = $null
for ($i = 0; $i -lt 50 -and -not $found; $i++) {
  Start-Sleep -Seconds 3
  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all) {
    $n = $e.Current.Name
    if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $n -match '^(应用|确认落盘|报告预览|预览)$') { $found = $n; break }
  }
}
Write-Output "PIPELINE BUTTON: $found"
Shot $win 'research-07-report'
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($e.Current.ControlType.ProgrammaticName -match 'Button|Text' -and $n -match '应用|确认落盘|报告|预览|检索完成|来源') { Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] " + $n.Substring(0,[Math]::Min(70,$n.Length))); $i++ }
  if ($i -gt 15) { break }
}
