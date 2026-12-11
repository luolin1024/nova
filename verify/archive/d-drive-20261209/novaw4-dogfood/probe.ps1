Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$auto = [System.Windows.Automation.AutomationElement]
$root = $auto::RootElement
$win = $null
foreach ($p in (Get-Process app -ErrorAction SilentlyContinue)) {
  $cond = New-Object System.Windows.Automation.PropertyCondition($auto::ProcessIdProperty, $p.Id)
  $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
  if ($win) { break }
}
if (-not $win) { Write-Output 'NO_WINDOW'; exit 1 }
Write-Output ("WINDOW: " + $win.Current.Name)
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
Write-Output ("ELEMENTS: " + $all.Count)
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -and $n.Trim()) { Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] " + $n.Substring(0, [Math]::Min(60, $n.Length))) }
}
