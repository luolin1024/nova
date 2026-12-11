Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
Click-Name $win '收起 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 2
Click-Name $win '打开 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 3
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$ta = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -like '提问*') { $ta = $e; break } }
if (-not $ta) {
  foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit') { $v=''; try { $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}; if ($v.Length -lt 40) { Write-Output ("EDIT name=[" + $e.Current.Name + "]") } } }
  Write-Output 'TEXTAREA MISS'; exit 1
}
$ta.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('示例库里 AI 问答是怎么工作的？')
Write-Output 'Q SET'
Start-Sleep -Milliseconds 500
$send = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $e.Current.Name -eq '发送') { $send = $e; break } }
if (-not $send) { foreach ($e in ($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition))) { if ($e.Current.Name -eq '发送') { $send = $e; break } } }
if ($send) { $send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Write-Output 'SENT' } else { Write-Output 'SEND BTN MISS'; exit 1 }
$ok = $false
for ($i = 0; $i -lt 45 -and -not $ok; $i++) {
  Start-Sleep -Seconds 1
  $all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all2) { if ($e.Current.Name -like '*狗粮检查*') { $ok = $true; break } }
}
Write-Output "ANSWER VISIBLE: $ok"
Shot $win '10-chat-answer'
