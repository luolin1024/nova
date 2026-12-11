$win = Get-Window
if (-not $win) { Write-Output 'NO_WINDOW'; exit 1 }
Shot $win 'research-01-first-run'
Click-Name $win '继续' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Milliseconds 800
Click-Name $win '没有笔记？载入示例库先逛逛' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 12
$win = Get-Window
Shot $win 'research-02-sample-library'
Click-Name $win '打开 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 4
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $t = $e.Current.ControlType.ProgrammaticName
  $n = $e.Current.Name
  if ($t -match 'ComboBox|Edit|Button' -and $n -match '技能|不使用|发送|提问|研究|AI 问答如何工作') { Write-Output ("[$t] " + $n.Substring(0,[Math]::Min(60,$n.Length))); $i++ }
  if ($i -gt 20) { break }
}
