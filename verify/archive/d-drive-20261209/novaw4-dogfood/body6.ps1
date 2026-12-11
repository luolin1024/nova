Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$addr = $null; $key = $null
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -match 'Edit') {
    $v = ''
    try { $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}
    if ($v -like 'http://localhost:11434*' -or $v -like 'http://127.0.0.1:18110*') { $addr = $e; Write-Output "ADDR-CURRENT: $v" }
    if ($e.Current.Name -like '*留空保持不变*') { $key = $e; Write-Output 'KEY-FOUND' }
  }
}
function Paste-Field($e, $text, $label) {
  $e.SetFocus()
  Start-Sleep -Milliseconds 400
  Set-Clipboard -Value $text
  Start-Sleep -Milliseconds 200
  [System.Windows.Forms.SendKeys]::SendWait('^a')
  Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 300
  Write-Output "PASTED: $label"
}
if ($addr) { Paste-Field $addr 'http://127.0.0.1:18110/v1' 'addr' } else { Write-Output 'ADDR MISS' }
if ($key) { Paste-Field $key 'sk-w4-dogfood' 'key' } else { Write-Output 'KEY MISS' }
