Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -match 'ComboBox' -and $e.Current.Name -eq 'qwen2.5:7b') {
    try { $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('mock-chat'); Write-Output 'COMBO SET' } catch { Write-Output "COMBO SETFAIL: $_" }
    break
  }
}
Start-Sleep -Milliseconds 500
Click-Name $win '测试连接' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 4
Shot $win '04-ai-test-connection'
Click-Name $win '保存' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 2
Shot $win '05-ai-config-saved'
