Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
Click-Name $win '打开 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 3
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -match 'AI 助手|提问|发送|研究') { Write-Output ("[$($e.Current.ControlType.ProgrammaticName)] " + $n.Substring(0,[Math]::Min(60,$n.Length))) }
}
