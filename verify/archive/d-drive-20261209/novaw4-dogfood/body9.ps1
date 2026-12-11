Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -match '搜索|Tavily|Brave|检索源|研究') {
    $t = $e.Current.ControlType.ProgrammaticName
    Write-Output "[$t] $n"
    $i++
  }
  if ($i -gt 20) { break }
}
