$win = Get-Window
Click-Name $win '打开报告笔记' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 3
Shot $win 'research-11-report-note-open'
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -eq 'AI 问答如何工作') {
    $pats = ($e.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName.Replace('PatternIdentifiers.Pattern','') }) -join ','
    Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] patterns=[$pats]")
  }
}
