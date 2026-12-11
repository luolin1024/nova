Add-Type -AssemblyName System.Windows.Forms
$win = Get-Window
$e = Find-Name $win '内置向量模型' $null
if (-not $e) { Write-Output 'ANCHOR MISS'; exit 1 }
try { $e.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern).ScrollIntoView() } catch {}
Start-Sleep -Milliseconds 500
$e.SetFocus()
Start-Sleep -Milliseconds 400
[System.Windows.Forms.SendKeys]::SendWait('{PGDN}')
Start-Sleep -Milliseconds 600
[System.Windows.Forms.SendKeys]::SendWait('{PGDN}')
Start-Sleep -Milliseconds 800
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$i = 0
foreach ($e2 in $all) {
  $n = $e2.Current.Name
  if ($n -match '搜索|Tavily|Brave|研究|Key|密钥') {
    Write-Output ("[$($e2.Current.ControlType.ProgrammaticName)] " + $n.Substring(0, [Math]::Min(60, $n.Length)))
    $i++
  }
  if ($i -gt 20) { break }
}
Shot $win '06-settings-scrolled'
