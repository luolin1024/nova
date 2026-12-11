$win = Get-Window
Click-Name $win '应用' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 4
Shot $win 'research-09-applied'
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -match '已落盘|保存到|研究报告|research/') { Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] " + $n.Substring(0,[Math]::Min(70,$n.Length))); $i++ }
  if ($i -gt 8) { break }
}
# 列出主列标签，看落盘笔记是否已打开
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -match 'TabItem') { Write-Output ("  TAB [" + $e.Current.Name.Substring(0,[Math]::Min(50,$e.Current.Name.Length)) + "]") }
}
