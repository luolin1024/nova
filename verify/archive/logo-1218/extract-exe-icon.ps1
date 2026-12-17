Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class IconEx2 {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
  public static extern int ExtractIconEx(string lpszFile, int nIconIndex, IntPtr[] phiconLarge, IntPtr[] phiconSmall, int nIcons);
  [DllImport("user32.dll")]
  public static extern bool DestroyIcon(IntPtr hIcon);
}
'@

$exe = $args[0]
$outDir = $args[1]
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }

Write-Output ('exe: ' + $exe)

$large = New-Object IntPtr[] 1
$small = New-Object IntPtr[] 1
$count = [IconEx2]::ExtractIconEx($exe, 0, $large, $small, 1)
Write-Output ('ExtractIconEx count=' + $count)

foreach ($pair in @(@('large', $large[0]), @('small', $small[0]))) {
  $label = $pair[0]
  $h = $pair[1]
  if ($h -eq [IntPtr]::Zero) { Write-Output ('  ' + $label + ': none'); continue }
  $icon = [System.Drawing.Icon]::FromHandle($h)
  $bmp = $icon.ToBitmap()
  $w = [int]$bmp.Width
  $ht = [int]$bmp.Height
  $file = Join-Path $outDir ('exe-' + $label + '-' + $w + '.png')
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output ('  ' + $label + ': ' + $w + 'x' + $ht + ' -> ' + $file)

  $minX = $w; $maxX = -1; $minY = $ht; $maxY = -1
  for ($y = 0; $y -lt $ht; $y++) {
    for ($x = 0; $x -lt $w; $x++) {
      $c = $bmp.GetPixel($x, $y)
      if ($c.A -gt 0) {
        if ($x -lt $minX) { $minX = $x }
        if ($x -gt $maxX) { $maxX = $x }
        if ($y -lt $minY) { $minY = $y }
        if ($y -gt $maxY) { $maxY = $y }
      }
    }
  }
  if ($maxX -lt 0) { Write-Output '     all transparent'; $bmp.Dispose(); $icon.Dispose(); continue }
  $mT = $minY
  $mB = $ht - 1 - $maxY
  $mL = $minX
  $mR = $w - 1 - $maxX
  Write-Output ('     bbox x[' + $minX + '..' + $maxX + '] y[' + $minY + '..' + $maxY + '] margins T' + $mT + ' B' + $mB + ' L' + $mL + ' R' + $mR)

  $darkRows = @()
  for ($y = $minY; $y -le $maxY; $y++) {
    $dark = 0; $tot = 0
    for ($x = $minX; $x -le $maxX; $x++) {
      $c = $bmp.GetPixel($x, $y)
      $tot++
      if ((($c.R + $c.G + $c.B) / 3) -lt 45 -and $c.A -gt 200) { $dark++ }
    }
    $ratio = $dark / $tot
    if ($ratio -gt 0.5) { $darkRows += $y }
  }
  if ($darkRows.Count -gt 0) {
    Write-Output ('     DARK ROWS (>50% near-black): ' + ($darkRows -join ','))
  } else {
    Write-Output '     no full dark rows inside bbox'
  }

  # 逐行输出包围盒内的近黑占比（前后各 6 行），便于定位黑边宽度
  Write-Output '     top rows dark-ratio:'
  for ($y = $minY; $y -lt [Math]::Min($minY + 6, $ht); $y++) {
    $dark = 0; $tot = 0
    for ($x = $minX; $x -le $maxX; $x++) {
      $c = $bmp.GetPixel($x, $y); $tot++
      if ((($c.R + $c.G + $c.B) / 3) -lt 45 -and $c.A -gt 200) { $dark++ }
    }
    Write-Output ('       y=' + $y + ' dark=' + [int](($dark / $tot) * 100) + '%')
  }
  Write-Output '     bottom rows dark-ratio:'
  for ($y = [Math]::Max($maxY - 5, 0); $y -le $maxY; $y++) {
    $dark = 0; $tot = 0
    for ($x = $minX; $x -le $maxX; $x++) {
      $c = $bmp.GetPixel($x, $y); $tot++
      if ((($c.R + $c.G + $c.B) / 3) -lt 45 -and $c.A -gt 200) { $dark++ }
    }
    Write-Output ('       y=' + $y + ' dark=' + [int](($dark / $tot) * 100) + '%')
  }

  $bmp.Dispose()
  $icon.Dispose()
  [IconEx2]::DestroyIcon($h) | Out-Null
}
