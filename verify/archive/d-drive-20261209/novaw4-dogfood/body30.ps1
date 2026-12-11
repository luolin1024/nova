$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$sw = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $e.Current.Name -eq '研究') { $sw = $e; break } }
if (-not $sw) { Write-Output 'RESEARCH SWITCH MISS'; exit 1 }
$sw.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle()
Write-Output 'RESEARCH MODE ON'
Start-Sleep -Seconds 1
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$ta = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -like '提问*') { $ta = $e; break } }
$ta.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('调研一下：双链笔记工具在外部是如何评价的？')
Start-Sleep -Milliseconds 400
$send = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $e.Current.Name -eq '发送') { $send = $e; break } }
$send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'RESEARCH SENT'
$ok = $false
for ($i = 0; $i -lt 90 -and -not $ok; $i++) {
  Start-Sleep -Seconds 1
  $all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all2) { $n = $e.Current.Name; if ($n -match '应用|接受|报告|研究完成|waiting|待确认') { $ok = $true; break } }
}
Write-Output "REPORT STAGE VISIBLE: $ok"
Shot $win '14-research-report'
