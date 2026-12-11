$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -match 'AI 助手|提问|发送|研究|图谱|文档面板') {
    $pats = ($e.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName.Replace("PatternIdentifiers.Pattern","") }) -join ','
    Write-Output ("[$($e.Current.ControlType.ProgrammaticName)] $($n.Substring(0,[Math]::Min(40,$n.Length))) patterns=[$pats]")
  }
}
