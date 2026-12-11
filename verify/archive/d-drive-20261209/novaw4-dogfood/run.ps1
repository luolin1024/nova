Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr i);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
}
"@
Add-Type -AssemblyName System.Windows.Forms
$auto = [System.Windows.Automation.AutomationElement]
[W]::SetProcessDPIAware() | Out-Null

function Get-Window {
  $root = $auto::RootElement
  foreach ($p in (Get-Process app -ErrorAction SilentlyContinue)) {
    $cond = New-Object System.Windows.Automation.PropertyCondition($auto::ProcessIdProperty, $p.Id)
    $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
    if ($win) { return $win }
  }
  return $null
}
function Find-Name($win, $name, $type) {
  $conds = @((New-Object System.Windows.Automation.PropertyCondition($auto::NameProperty, $name)))
  if ($type) { $conds += (New-Object System.Windows.Automation.PropertyCondition($auto::ControlTypeProperty, $type)) }
  $cond = [System.Windows.Automation.Condition]::TrueCondition
  if ($conds.Count -gt 1) { $cond = New-Object System.Windows.Automation.AndCondition($conds) }
  return $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
}
function Focus-Window($h) {
  [W]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  $ok = [W]::SetForegroundWindow($h)
  [W]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  if (-not $ok -or [W]::GetForegroundWindow() -ne $h) {
    $fg = [W]::GetForegroundWindow()
    $ft = [W]::GetWindowThreadProcessId($fg, [IntPtr]::Zero)
    $ct = [W]::GetWindowThreadProcessId($h, [IntPtr]::Zero)
    [W]::AttachThreadInput($ft, $ct, $true) | Out-Null
    [W]::BringWindowToTop($h) | Out-Null
    [W]::SetForegroundWindow($h) | Out-Null
    [W]::AttachThreadInput($ft, $ct, $false) | Out-Null
  }
}
function Click-Name($win, $name, $type) {
  $e = Find-Name $win $name $type
  if (-not $e) { Write-Output "MISS: $name"; return $false }
  try { $e.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Write-Output "INVOKE: $name"; return $true } catch {}
  try { $e.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle(); Write-Output "TOGGLE: $name"; return $true } catch {}
  try { $e.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand(); Write-Output "EXPAND: $name"; return $true } catch {}
  $proc = Get-Process app -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  Focus-Window $proc.MainWindowHandle
  Start-Sleep -Milliseconds 400
  try { $pt = $e.GetClickablePoint() } catch {
    $r2 = $e.Current.BoundingRectangle
    if ($r2.IsEmpty) { Write-Output "NO-POINT: $name"; return $false }
    $pt = New-Object System.Windows.Point(($r2.X + $r2.Width / 2), ($r2.Y + $r2.Height / 2))
  }
  [W]::SetCursorPos([int]$pt.X, [int]$pt.Y) | Out-Null
  Start-Sleep -Milliseconds 150
  [W]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
  [W]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
  Write-Output "CLICK: $name @($([int]$pt.X),$([int]$pt.Y))"
  return $true
}
function Paste-Into($win, $name, $text, $type) {
  $e = Find-Name $win $name $type
  if (-not $e) { Write-Output "MISS-FIELD: $name"; return $false }
  try { $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($text); Write-Output "SET: $name"; return $true } catch {}
  Click-Name $win $name $type | Out-Null
  Set-Clipboard -Value $text
  Start-Sleep -Milliseconds 200
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Write-Output "PASTED: $name"
  return $true
}
function Shot($win, $name) {
  $proc = Get-Process app -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if (-not $proc) { Write-Output "SHOT-FAIL: $name no-window"; return }
  $h = [IntPtr]$proc.MainWindowHandle
  [W]::SetForegroundWindow($h) | Out-Null
  Start-Sleep -Milliseconds 700
  $r = New-Object W+RECT
  [W]::GetWindowRect($h, [ref]$r) | Out-Null
  $wd = $r.R - $r.L; $ht = $r.B - $r.T
  if ($wd -le 0 -or $ht -le 0) { Write-Output "SHOT-FAIL: $name rect=$wd x $ht"; return }
  $bmp = New-Object System.Drawing.Bitmap($wd, $ht)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $ok = [W]::PrintWindow($h, $hdc, 2)  # PW_RENDERFULLCONTENT：WebView2 内容也截
  $g.ReleaseHdc($hdc)
  $g.Dispose()
  if ($ok) { $bmp.Save("D:\novaw4-dogfood\shots\$name.png", [System.Drawing.Imaging.ImageFormat]::Png); Write-Output "SHOT: $name ($wd x $ht)" }
  else { Write-Output "SHOT-FAIL: $name printwindow=false" }
  $bmp.Dispose()
}
$win = Get-Window
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$pill = $null
foreach ($e in $all) {
  if ($e.Current.Name -eq 'AI 问答如何工作' -and $e.Current.ControlType.ProgrammaticName -match 'Button') { $pill = $e; break }
}
if (-not $pill) { Write-Output 'PILL MISS'; exit 1 }
$pill.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'PILL INVOKED'
Start-Sleep -Seconds 3
Shot $win 'research-12-wikilink-jump'
$all2 = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all2) {
  if ($e.Current.ControlType.ProgrammaticName -match 'TabItem') { Write-Output ("  TAB [" + $e.Current.Name.Substring(0,[Math]::Min(50,$e.Current.Name.Length)) + "]") }
}
