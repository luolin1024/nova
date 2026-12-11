. ./lib.ps1
$win = Get-Window
$e = Find-Name $win '继续' ([System.Windows.Automation.ControlType]::Button)
if (-not $e) { Write-Output 'NOT FOUND'; exit 1 }
$patterns = $e.GetSupportedPatterns()
Write-Output ("PATTERNS: " + (($patterns | ForEach-Object { $_.ProgrammaticName }) -join ','))
try { $e.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Write-Output 'INVOKE OK' } catch { Write-Output "INVOKE FAIL: $_" }
