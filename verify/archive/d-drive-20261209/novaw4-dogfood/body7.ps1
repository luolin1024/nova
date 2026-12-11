$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $t = $e.Current.ControlType.ProgrammaticName
  $n = $e.Current.Name
  if ($t -match 'ComboBox') {
    $pats = ($e.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }) -join ','
    Write-Output "COMBO [$n] patterns=$pats"
  }
  if ($t -match 'Button' -and $n -match '测试|保存|向量|对话|搜索|Tavily|Brave|本地') { Write-Output "BTN [$n]" }
  if ($t -match 'Edit') {
    $v = ''
    try { $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}
    if ($v.Length -lt 60) { Write-Output "EDIT [$n] value=[$v]" }
  }
}
