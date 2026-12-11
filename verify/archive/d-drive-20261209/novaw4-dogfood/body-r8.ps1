$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$btn = $null
foreach ($e in $all) {
  $n = $e.Current.Name
  if ($e.Current.ControlType.ProgrammaticName -match 'Button' -and $n -like '应用*') { $btn = $e; Write-Output ("FOUND: [$n]"); break }
}
if (-not $btn) { Write-Output 'APPLY MISS'; exit 1 }
try { $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Write-Output 'INVOKE OK' } catch { Write-Output "INVOKE FAIL: $_" }
Start-Sleep -Seconds 4
Shot $win 'research-09-applied'
$all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all2) {
  if ($e.Current.ControlType.ProgrammaticName -match 'TabItem') { Write-Output ("  TAB [" + $e.Current.Name.Substring(0,[Math]::Min(50,$e.Current.Name.Length)) + "]") }
  $n = $e.Current.Name
  if ($n -match '已落盘|保存') { Write-Output ("  [" + $e.Current.ControlType.ProgrammaticName + "] " + $n.Substring(0,[Math]::Min(60,$n.Length))) }
}
