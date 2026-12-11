$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -eq 'AI 问答如何工作') {
    Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] patterns=" + (($e.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName.Replace('PatternIdentifiers.Pattern','') }) -join ','))
  }
}
