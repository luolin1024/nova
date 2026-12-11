$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  $sp = $null
  try { $sp = $e.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern) } catch {}
  if ($sp) {
    $v = $sp.Current.VerticalScrollPercent
    Write-Output "SCROLLABLE [$($e.Current.ControlType.ProgrammaticName)] name=[$($e.Current.Name.Substring(0,[Math]::Min(30,$e.Current.Name.Length)))] vpercent=$v"
    if ($v -lt 100) { $sp.SetScrollPercent($sp.Current.HorizontalScrollPercent, 100); Write-Output '  SCROLLED TO BOTTOM' }
  }
}
Start-Sleep -Milliseconds 800
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -match '搜索|Tavily|Brave|研究') { Write-Output ("[$($e.Current.ControlType.ProgrammaticName)] " + $n.Substring(0, [Math]::Min(60, $n.Length))); $i++ }
  if ($i -gt 20) { break }
}
Shot $win '06-settings-bottom'
