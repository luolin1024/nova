Add-Type -AssemblyName System.Drawing
New-Item -ItemType Directory -Force -Path 'D:/Projects/2070/nova/verify/run-logo-1218' | Out-Null
$sh = New-Object -ComObject WScript.Shell
$targets = @(Get-ChildItem 'C:\Users\Public\Desktop' -Filter 'Nova*.lnk' -ErrorAction SilentlyContinue) +
           @(Get-ChildItem (Join-Path $env:USERPROFILE 'Desktop') -Filter 'Nova*.lnk' -ErrorAction SilentlyContinue)
$ICO = 'D:\Application\Nova\nova-desk.ico'

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class ShIcon2 {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct SHFILEINFO { public IntPtr hIcon; public int iIcon; public uint dwAttributes; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szDisplayName; public uint dwFileType; }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
  public static extern IntPtr SHGetFileInfo(string path, uint attr, ref SHFILEINFO info, uint cb, uint flags);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);
}
'@

$tag = 0
foreach ($t in $targets) {
  $lnk = $t.FullName
  $s = $sh.CreateShortcut($lnk)
  if ($null -eq $s) { Write-Output ("DENIED (needs elevation): " + $lnk); $tag++; continue }
  $s.IconLocation = "$ICO,0"
  $s.Save()
  $s2 = $sh.CreateShortcut($lnk)
  Write-Output (("repointed: " + $lnk + " -> " + $s2.IconLocation))
  $tag++
}

# shell-resolve 每个快捷方式当前实际图标，边行黑带扫描（新 ico 应=0）
$SHGFI_ICON = 0x100
foreach ($t in $targets) {
  $lnk = $t.FullName
  $info = New-Object ShIcon2+SHFILEINFO
  $cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type][ShIcon2+SHFILEINFO])
  [ShIcon2]::SHGetFileInfo($lnk, 0, [ref]$info, $cb, $SHGFI_ICON) | Out-Null
  if ($info.hIcon -eq [IntPtr]::Zero) { Write-Output ("noicon: " + $lnk); continue }
  $ic = [System.Drawing.Icon]::FromHandle($info.hIcon)
  $b = $ic.ToBitmap()
  $d = 0
  $x0 = [int]($b.Width * 0.3); $x1 = [int]($b.Width * 0.7)
  for ($y = 0; $y -lt $b.Height; $y++) {
    $row = 0
    for ($x = $x0; $x -lt $x1; $x++) { $c = $b.GetPixel($x, $y); if (($c.R + $c.G + $c.B) / 3 -lt 45) { $row++ } }
    if ($row -gt ($x1 - $x0) * 0.3) { $d++ }
  }
  $name = ($t.Name -replace '[^A-Za-z0-9.\-]', '_')
  $b.Save("D:/Projects/2070/nova/verify/run-logo-1218/shell-$name.png", [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output (("shell-resolved " + $b.Width + "px dark rows=" + $d + " : " + $lnk))
  $b.Dispose(); $ic.Dispose()
  [ShIcon2]::DestroyIcon($info.hIcon) | Out-Null
}
New-Item -ItemType Directory -Force -Path 'D:/Projects/2070/nova/verify/run-logo-1218' | Out-Null
