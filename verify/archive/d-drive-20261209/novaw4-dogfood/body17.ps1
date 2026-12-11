Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
Click-Name $win '打开 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 3
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$ta = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -like '提问*') { $ta = $e; break } }
if (-not $ta) { Write-Output 'TEXTAREA MISS'; Shot $win '08-dock-miss'; exit 1 }
$ta.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('示例库里 AI 问答是怎么工作的？')
Write-Output 'Q SET'
Start-Sleep -Milliseconds 400
Click-Name $win '发送' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Write-Output 'SENT'
$doc = Find-Name $win 'Nova' ([System.Windows.Automation.ControlType]::Document)
$ok = $false
for ($i = 0; $i -lt 40 -and -not $ok; $i++) {
  Start-Sleep -Seconds 1
  try { $t = $doc.Current.Name } catch { $t = '' }
  $all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all2) { if ($e.Current.Name -like '*狗粮检查*') { $ok = $true; break } }
}
Write-Output "ANSWER VISIBLE: $ok"
Shot $win '08-chat-answer'
