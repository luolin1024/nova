$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$sw = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $e.Current.Name -eq '研究') { $sw = $e; break } }
if (-not $sw) { Write-Output 'SWITCH MISS'; exit 1 }
$sw.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle()
Write-Output 'RESEARCH ON'
Start-Sleep -Seconds 1
$ta = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -like '提问*') { $ta = $e; break } }
$ta.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('双链笔记工具在外部是如何被评价的？')
Write-Output 'Q SET'
Start-Sleep -Milliseconds 500
Shot $win 'research-03-question'
$send = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $e.Current.Name -eq '发送') { $send = $e; break } }
$send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'SENT'
Start-Sleep -Seconds 6
Shot $win 'research-04-breakdown'
# 轮询研究流水线到报告确认（应用/预览按钮出现），最多 150s
$win2 = Get-Window
$found = $null
for ($i = 0; $i -lt 50 -and -not $found; $i++) {
  Start-Sleep -Seconds 3
  $all2 = $win2.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all2) {
    $n = $e.Current.Name
    if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $n -match '^(应用|确认落盘|报告预览|预览)$') { $found = $n; break }
  }
}
Write-Output "PIPELINE BUTTON: $found"
Shot $win2 'research-05-report'
$all3 = $win2.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all3) {
  $n = $e.Current.Name
  if ($e.Current.ControlType.ProgrammaticName -match 'Button|Text' -and $n -match '应用|确认|报告|预览|落盘') { Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] " + $n.Substring(0,[Math]::Min(60,$n.Length))) }
}
