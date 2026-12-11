Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
$anchor = Find-Name $win 'MCP 服务器管理' $null
if (-not $anchor) { Write-Output 'ANCHOR MISS'; exit 1 }
$pt = $null
try { $pt = $anchor.GetClickablePoint() } catch { $r2 = $anchor.Current.BoundingRectangle; $pt = New-Object System.Windows.Point(($r2.X + $r2.Width/2), ($r2.Y + $r2.Height/2)) }
[W]::SetCursorPos([int]$pt.X, [int]$pt.Y) | Out-Null
Start-Sleep -Milliseconds 300
for ($k = 0; $k -lt 10; $k++) { [W]::mouse_event(0x800, 0, 0, [uint32]4294967176, [UIntPtr]::Zero); Start-Sleep -Milliseconds 120 }  # wheel down, delta -120
Start-Sleep -Milliseconds 800
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($n -match 'Tavily|Brave|搜索源|检索源|研究') { Write-Output ("[$($e.Current.ControlType.ProgrammaticName)] " + $n.Substring(0, [Math]::Min(60, $n.Length))); $i++ }
  if ($i -gt 25) { break }
}
Shot $win '06-settings-research-area'
