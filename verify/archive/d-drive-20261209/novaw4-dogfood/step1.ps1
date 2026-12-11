﻿. D:\novaw4-dogfood\lib.ps1
$win = Get-Window
if (-not $win) { Write-Output 'NO_WINDOW'; exit 1 }
Shot $win '01-first-run-three-choice'
Click-Name $win '继续' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Milliseconds 800
Click-Name $win '没有笔记？载入示例库先逛逛' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 12
$win = Get-Window
Shot $win '02-sample-library'
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
Write-Output ("ELEMENTS: " + $all.Count)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -and $n.Trim()) { Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] " + $n.Substring(0, [Math]::Min(70, $n.Length))); $i++ }
  if ($i -gt 100) { break }
}
