$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($e.Current.ControlType.ProgrammaticName -match 'Edit|Button|TextArea') {
    if ($n -match '提问|发送|研究|设置|收起|打开') { Write-Output ("[$($e.Current.ControlType.ProgrammaticName)] [" + $n.Substring(0,[Math]::Min(60,$n.Length)) + "]") }
  }
}
