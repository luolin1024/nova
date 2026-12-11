Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$ta = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -like '提问*') { $ta = $e; break } }
if (-not $ta) { Write-Output 'TA MISS'; exit 1 }
$ta.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('示例库里 AI 问答是怎么工作的？一句话概括')
Write-Output 'Q SET'
Start-Sleep -Milliseconds 600
$send = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $e.Current.Name -eq '发送') { $send = $e; break } }
if ($send) {
  $pats = ($send.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName.Replace('PatternIdentifiers.Pattern','') }) -join ','
  Write-Output "SEND PATTERNS: $pats"
  try { $send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } catch { $send.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle() }
  Write-Output 'SENT'
} else { Write-Output 'SEND MISS'; exit 1 }
$ok = $false
for ($i = 0; $i -lt 50 -and -not $ok; $i++) {
  Start-Sleep -Seconds 1
  $all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all2) { if ($e.Current.Name -like '*狗粮检查*') { $ok = $true; break } }
}
Write-Output "ANSWER VISIBLE: $ok"
Shot $win '12-chat-answer'
