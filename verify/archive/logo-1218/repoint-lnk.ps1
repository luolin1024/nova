Add-Type -AssemblyName System.Drawing
# ① 容器自检：48 帧边行扫描（黑带应=0）
$ico = New-Object System.Drawing.Icon('D:/Application/Nova/nova-desk.ico', 48, 48)
$bmp = $ico.ToBitmap()
$dark = 0
for ($y = 0; $y -lt $bmp.Height; $y++) {
  $row = 0
  for ($x = 14; $x -lt 34; $x++) { $c = $bmp.GetPixel($x, $y); if (($c.R + $c.G + $c.B) / 3 -lt 45) { $row++ } }
  if ($row -gt 16) { $dark++ }
}
Write-Output ('ico 48px dark edge rows: ' + $dark)
$bmp.Save('D:/Projects/2070/nova/verify/run-logo-1218-ico48.png', [System.Drawing.Imaging.ImageFormat]::Png)
$ico.Dispose(); $bmp.Dispose()

# ② 两个桌面快捷方式 IconLocation 重指新 ico（缓存按 IconLocation 键索引 → 未命中 → 重新抽取）
$sh = New-Object -ComObject WScript.Shell
$lnks = @('C:\Users\Public\Desktop\Nova.lnk', (Join-Path $env:USERPROFILE 'Desktop\Nova.exe - 快捷方式.lnk'))
foreach ($lnk in $lnks) {
  if (-not (Test-Path -LiteralPath $lnk)) { Write-Output ('skip missing: ' + $lnk); continue }
  $s = $sh.CreateShortcut($lnk)
  $s.IconLocation = 'D:\Application\Nova\nova-desk.ico,0'
  $s.Save()
  $s2 = $sh.CreateShortcut($lnk)
  Write-Output ($lnk + ' -> ' + $s2.IconLocation)
}

# ③ shell 视角实测：SHGetFileInfo 解析 lnk 图标 → 边行黑带扫描
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class ShIcon {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct SHFILEINFO { public IntPtr hIcon; public int iIcon; public uint dwAttributes; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szDisplayName; public uint dwFileType; }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
  public static extern IntPtr SHGetFileInfo(string path, uint attr, ref SHFILEINFO info, uint cb, uint flags);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);
}
'@
$SHGFI_ICON = 0x100
foreach ($lnk in $lnks) {
  if (-not (Test-Path -LiteralPath $lnk)) { continue }
  $info = New-Object ShIcon+SHFILEINFO
  $cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type][ShIcon+SHFILEINFO])
  [ShIcon]::SHGetFileInfo($lnk, 0, [ref]$info, $cb, $SHGFI_ICON) | Out-Null
  if ($info.hIcon -ne [IntPtr]::Zero) {
    $ic = [System.Drawing.Icon]::FromHandle($info.hIcon)
    $b2 = $ic.ToBitmap()
    $d2 = 0
    for ($y = 0; $y -lt $b2.Height; $y++) {
      $row = 0
      for ($x = [int]($b2.Width*0.3); $x -lt [int]($b2.Width*0.7); $x++) { $c = $b2.GetPixel($x, $y); if (($c.R + $c.G + $c.B) / 3 -lt 45) { $row++ } }
      if ($row -gt $b2.Width*0.3) { $d2++ }
    }
    Write-Output ((Split-Path $lnk -Leaf) + ' shell-resolved ' + $b2.Width + 'px dark rows: ' + $d2)
    $b2.Save(('D:/Projects/2070/nova/verify/run-logo-1218-shellicon-' + ((Split-Path $lnk -Leaf) -replace ' ','_') + '.png'), [System.Drawing.Imaging.ImageFormat]::Png)
    $b2.Dispose(); $ic.Dispose()
    [ShIcon]::DestroyIcon($info.hIcon) | Out-Null
  } else { Write-Output ((Split-Path $lnk -Leaf) + ': no icon resolved') }
}
