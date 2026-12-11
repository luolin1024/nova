Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
Click-Name $win '收起 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 2
Click-Name $win '打开 AI 助手（Ctrl+J）' ([System.Windows.Automation.ControlType]::Button) | Out-Null
Start-Sleep -Seconds 4
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$ta = $null
foreach ($e in $all) { if ($e.Current.ControlType.ProgrammaticName -match 'Edit' -and $e.Current.Name -like '提问*') { $ta = $e; break } }
Write-Output "TA=$($ta -ne $null)"
