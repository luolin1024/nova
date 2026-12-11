. ./lib.ps1
$proc = Get-Process app | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
Write-Output "NOVA HWND: $($proc.MainWindowHandle)"
$fg = [W]::GetForegroundWindow()
Write-Output "FG HWND: $fg"
$sb = New-Object System.Text.StringBuilder 256
[W]::GetWindowText($fg, $sb, 256) | Out-Null
Write-Output "FG TITLE: $($sb.ToString())"
Focus-Window $proc.MainWindowHandle
Start-Sleep -Milliseconds 500
$fg2 = [W]::GetForegroundWindow()
Write-Output "FG AFTER: $fg2 (nova=$($proc.MainWindowHandle))"
$sb2 = New-Object System.Text.StringBuilder 256
[W]::GetWindowText($fg2, $sb2, 256) | Out-Null
Write-Output "FG AFTER TITLE: $($sb2.ToString())"
