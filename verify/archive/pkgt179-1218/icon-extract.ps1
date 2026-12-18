# ASCII-only: PS5.1 misreads BOM-less UTF-8 Chinese comments as ANSI.
Add-Type -AssemblyName System.Drawing
Add-Type -MemberDefinition '[DllImport("shell32.dll")] public static extern int SHDefExtractIcon(string lpszFile, int nIconIndex, uint phiconSize, out IntPtr hiconLarge, out IntPtr hiconSmall, uint nFlags); [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);' -Name SI -Namespace W
$exe = 'D:\Projects\2070\nova\desktop\release\win-unpacked\Nova.exe'
foreach ($want in 256, 32) {
  # local quirk (pkg-w8): size word high/low swapped, (32<<16)|256 lands 256px in hiconLarge
  $sz = [uint32]([uint64]32 * 65536 + $want)
  $l = [IntPtr]::Zero
  $s = [IntPtr]::Zero
  $r = [W.SI]::SHDefExtractIcon($exe, 0, $sz, [ref]$l, [ref]$s, 3)
  if ($r -ne 0 -or $l -eq [IntPtr]::Zero) { Write-Output "frame$want FAIL rv=$r"; continue }
  $bmp = [System.Drawing.Bitmap]::FromHicon($l)
  $w = $bmp.Width
  $band = [int][math]::Floor($w * 0.15)
  $dark = 0
  $opaque = 0
  for ($y = 0; $y -lt $w; $y++) {
    for ($x = 0; $x -lt $w; $x++) {
      $c = $bmp.GetPixel($x, $y)
      if ($c.A -gt 0) {
        $opaque++
        if (($x -lt $band -or $x -ge ($w - $band) -or $y -lt $band -or $y -ge ($w - $band)) -and (($c.R + $c.G + $c.B) / 3) -lt 64) { $dark++ }
      }
    }
  }
  $bmp.Dispose()
  [W.SI]::DestroyIcon($l) | Out-Null
  Write-Output "frame$want OK size=$w opaquePx=$opaque outerBandDarkPx=$dark"
}
