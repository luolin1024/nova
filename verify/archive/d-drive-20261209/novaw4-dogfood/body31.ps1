$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($e.Current.ControlType.ProgrammaticName -match 'Button|CheckBox|Custom' -and $n -match '研究|开关|模式|技能') { Write-Output ("[$($e.Current.ControlType.ProgrammaticName)] [" + $n.Substring(0,[Math]::Min(60,$n.Length)) + "]") }
}
