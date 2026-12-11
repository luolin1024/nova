Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$addr = $null; $key = $null
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -match 'Edit') {
    $v = ''
    try { $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}
    if ($v -like 'http://localhost:11434*') { $addr = $e }
    if ($e.Current.Name -eq '已保存；留空保持不变') { $key = $e }
  }
}
if ($addr) { $addr.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('http://127.0.0.1:18110/v1'); Write-Output 'ADDR SET' } else { Write-Output 'ADDR MISS' }
if ($key) { $key.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('sk-w4-dogfood'); Write-Output 'KEY SET' } else { Write-Output 'KEY MISS' }
Start-Sleep -Milliseconds 800
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -match 'ComboBox' -and $e.Current.Name -eq 'qwen2.5:7b') {
    $e.SetFocus()
    Start-Sleep -Milliseconds 500
    [System.Windows.Forms.SendKeys]::SendWait('mock-chat')
    Start-Sleep -Milliseconds 400
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Write-Output 'COMBO TYPED'
    break
  }
}
Start-Sleep -Seconds 1
Shot $win '03-ai-config-filled'
$all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all2) {
  $n = $e.Current.Name
  if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $n -match '测试|保存|同步|搜索源') { Write-Output ("  BTN: " + $n) }
}
