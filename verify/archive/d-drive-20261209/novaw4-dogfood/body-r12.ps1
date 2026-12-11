$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$pill = $null
foreach ($e in $all) {
  if ($e.Current.Name -eq 'AI 问答如何工作' -and $e.Current.ControlType.ProgrammaticName -match 'Button') { $pill = $e; break }
}
if (-not $pill) { Write-Output 'PILL MISS'; exit 1 }
$pill.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'PILL INVOKED'
Start-Sleep -Seconds 3
Shot $win 'research-12-wikilink-jump'
$all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all2) {
  if ($e.Current.ControlType.ProgrammaticName -match 'TabItem') { Write-Output ("  TAB [" + $e.Current.Name.Substring(0,[Math]::Min(50,$e.Current.Name.Length)) + "]") }
}
