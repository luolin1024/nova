$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $hasToggle = $false
  foreach ($p in $e.GetSupportedPatterns()) { if ($p.ProgrammaticName -match 'Toggle') { $hasToggle = $true } }
  if ($hasToggle) {
    $n = $e.Current.Name
    $h = $e.Current.HelpText
    Write-Output ("TOGGLE name=[" + ($n -replace '\r','') + "] help=[" + $h.Substring(0,[Math]::Min(50,$h.Length)) + "]")
  }
}
