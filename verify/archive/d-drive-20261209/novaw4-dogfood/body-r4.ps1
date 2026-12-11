$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -match '失败|错误|需要搜索|密钥|重新执行|检索|拆解|报告|来源') {
    $t = $e.Current.ControlType.ProgrammaticName
    Write-Output ("[$t] " + $n.Substring(0,[Math]::Min(80,$n.Length)))
  }
}
