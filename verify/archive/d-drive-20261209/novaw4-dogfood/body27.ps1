$win = Get-Window
$e = Find-Name $win '打开 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button)
if (-not $e) { $e = Find-Name $win '收起 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button) }
Write-Output "LABEL: $($e.Current.Name)"
$pats = ($e.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName.Replace('PatternIdentifiers.Pattern','') }) -join ','
Write-Output "PATTERNS: $pats"
try { $t = $e.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern); Write-Output "STATE BEFORE: $($t.Current.ToggleState)"; $t.Toggle(); Start-Sleep -Seconds 4; Write-Output "STATE AFTER: $($t.Current.ToggleState)"; Write-Output "LABEL AFTER: $($e.Current.Name)" } catch { Write-Output "TOGGLE FAIL: $_" }
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($x in $all) { if ($x.Current.ControlType.ProgrammaticName -match 'Edit' -and $x.Current.Name -like '提问*') { Write-Output 'TEXTAREA PRESENT' } }
Shot $win '13-after-toggle'
