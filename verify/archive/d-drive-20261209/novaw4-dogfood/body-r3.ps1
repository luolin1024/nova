$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$ta = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -like '提问*' -or $e.Current.Name -like '输入研究问题*') { $ta = $e; break } }
if (-not $ta) { Write-Output 'TA MISS'; exit 1 }
$ta.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('双链笔记工具在外部是如何被评价的？')
$send = $null
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and ($e.Current.Name -eq '开始研究' -or $e.Current.Name -eq '发送')) { $send = $e; Write-Output ("SEND BTN: " + $e.Current.Name); break }
}
if (-not $send) { Write-Output 'SEND MISS'; exit 1 }
$send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'SENT'
Start-Sleep -Seconds 6
Shot $win 'research-04-breakdown'
$found = $null
for ($i = 0; $i -lt 50 -and -not $found; $i++) {
  Start-Sleep -Seconds 3
  $all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all2) {
    $n = $e.Current.Name
    if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $n -match '^(应用|确认落盘|报告预览|预览)$') { $found = $n; break }
  }
}
Write-Output "PIPELINE BUTTON: $found"
Shot $win 'research-05-report'
$all3 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all3) {
  $n = $e.Current.Name
  if ($e.Current.ControlType.ProgrammaticName -match 'Button|Text' -and $n -match '应用|确认落盘|报告|预览') { Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] " + $n.Substring(0,[Math]::Min(60,$n.Length))) }
}
