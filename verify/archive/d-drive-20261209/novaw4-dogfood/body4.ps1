$win = Get-Window
Click-Name $win '配置 BYOK' ([System.Windows.Automation.ControlType]::Button)
Start-Sleep -Seconds 2
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $t = $e.Current.ControlType.ProgrammaticName
  if ($t -match 'Edit|ComboBox') {
    $n = $e.Current.Name
    $v = ''
    try { $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}
    Write-Output ("  [$t] name=[$n] value=[$v]")
    $i++
  }
  if ($i -gt 40) { break }
}
Write-Output "EDITS: $i"
