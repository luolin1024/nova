. ./lib.ps1
$win = Get-Window
if (-not $win) { Write-Output 'NO_WINDOW'; exit 1 }
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
Write-Output ("ELEMENTS: " + $all.Count)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -and $n.Trim()) { Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] " + $n.Substring(0, [Math]::Min(70, $n.Length))); $i++ }
  if ($i -gt 60) { break }
}
