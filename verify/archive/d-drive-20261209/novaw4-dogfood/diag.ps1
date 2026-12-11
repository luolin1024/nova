. ./lib.ps1
$win = Get-Window
$proc = Get-Process app | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$r = New-Object W+RECT
[W]::GetWindowRect($proc.MainWindowHandle, [ref]$r) | Out-Null
Write-Output "WINRECT: $($r.L),$($r.T) - $($r.R),$($r.B)"
$e = Find-Name $win '继续' ([System.Windows.Automation.ControlType]::Button)
if ($e) {
  $b = $e.Current.BoundingRectangle
  Write-Output "BTN RECT: $($b.X),$($b.Y) $($b.Width)x$($b.Height)"
  try { $p = $e.GetClickablePoint(); Write-Output "CLICKABLE: $($p.X),$($p.Y)" } catch { Write-Output 'CLICKABLE: none' }
  Write-Output "FOREGROUND-TEST: $([W]::SetForegroundWindow($proc.MainWindowHandle))"
} else { Write-Output 'BTN NOT FOUND' }
