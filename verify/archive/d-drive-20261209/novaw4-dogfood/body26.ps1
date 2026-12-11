Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
if (-not $win) { Write-Output 'NO_WINDOW'; exit 1 }
Start-Sleep -Seconds 4
Shot $win '10-restart-sample-library'
Click-Name $win '打开 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 4
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$ta = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -like '提问*') { $ta = $e; break } }
if (-not $ta) { Write-Output 'TEXTAREA MISS AGAIN'; Shot $win '11-dock-miss'; exit 1 }
Write-Output 'TEXTAREA FOUND'
$ta.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('示例库里 AI 问答是怎么工作的？')
Start-Sleep -Milliseconds 500
$send = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $e.Current.Name -eq '发送') { $send = $e; break } }
if (-not $send) { foreach ($e in ($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition))) { if ($e.Current.Name -eq '发送') { $send = $e; break } } }
if ($send) { try { $send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } catch { $send.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle() }; Write-Output 'SENT' } else { Write-Output 'SEND MISS'; exit 1 }
$ok = $false
for ($i = 0; $i -lt 45 -and -not $ok; $i++) {
  Start-Sleep -Seconds 1
  $all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all2) { if ($e.Current.Name -like '*狗粮检查*') { $ok = $true; break } }
}
Write-Output "ANSWER VISIBLE: $ok"
Shot $win '12-chat-answer'
