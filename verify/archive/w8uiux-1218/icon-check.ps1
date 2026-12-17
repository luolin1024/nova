# T-168 图标取证：资产像素带统计 + ICO/PNG 实渲染放大 + 旧包图标对照 + 应用内 Ribbon logo 放大
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$run = 'D:/Projects/2070/nova/verify/run-w8uiux-1218'
$shots = "$run/shots"
$build = 'D:/Projects/2070/nova/desktop/build'

function Zoom([System.Drawing.Bitmap]$src, [string]$out, [int]$x, [int]$y, [int]$w, [int]$h, [int]$scale) {
  $dst = New-Object System.Drawing.Bitmap ($w * $scale), ($h * $scale)
  $g = [System.Drawing.Graphics]::FromImage($dst)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $g.DrawImage($src, (New-Object System.Drawing.Rectangle 0, 0, ($w * $scale), ($h * $scale)), (New-Object System.Drawing.Rectangle $x, $y, $w, $h), [System.Drawing.GraphicsUnit]::Pixel)
  $g.Dispose()
  $dst.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $dst.Dispose()
}

function BandStats([System.Drawing.Bitmap]$b, [string]$name) {
  $w = $b.Width; $h = $b.Height; $band = [Math]::Max(1, [int]($h * 0.15))
  $stats = @{ top = 0; bottom = 0; topOpaque = 0; bottomOpaque = 0 }
  for ($x = 0; $x -lt $w; $x++) {
    for ($y = 0; $y -lt $band; $y++) {
      $c = $b.GetPixel($x, $y)
      if ($c.A -gt 200) {
        if ($y -lt $band) { $stats.topOpaque++ }
        if ($c.R -lt 20 -and $c.G -lt 20 -and $c.B -lt 20) { if ($y -lt $band) { $stats.top++ } }
      }
      $c2 = $b.GetPixel($x, $h - 1 - $y)
      if ($c2.A -gt 200) {
        if ($y -lt $band) { $stats.bottomOpaque++ }
        if ($c2.R -lt 20 -and $c2.G -lt 20 -and $c2.B -lt 20) { if ($y -lt $band) { $stats.bottom++ } }
      }
    }
  }
  Write-Output ("{0}: {1}x{2} band={3}px 顶带暗不透明={4}/{5} 底带暗不透明={6}/{7}" -f $name, $w, $h, $band, $stats.top, $stats.topOpaque, $stats.bottom, $stats.bottomOpaque)
}

Write-Output '== 资产带统计（近黑不透明像素 / 上下 15% 带） =='
$icon256 = [System.Drawing.Bitmap]::FromFile("$build/icons/icon.png")
BandStats $icon256 'icons/icon.png(512源)'
$icon256.Dispose()
foreach ($f in @('32x32.png', '64x64.png', '128x128.png')) {
  $b = [System.Drawing.Bitmap]::FromFile("$build/icons/$f")
  BandStats $b $f
  $b.Dispose()
}
$src = [System.Drawing.Bitmap]::FromFile("$build/icon-source.png")
BandStats $src 'icon-source.png'
Zoom $src "$shots/i1-source-top-zoom.png" 0 0 $src.Width 40 3
$src.Dispose()
$logoFile = Get-ChildItem 'D:/Projects/2070/nova/public' -Filter 'logo-pc*.png' | Select-Object -First 1
$logo = [System.Drawing.Bitmap]::FromFile($logoFile.FullName)
BandStats $logo 'logo-pc*.png(in-app ribbon logo)'
Zoom $logo "$shots/i6-logo-asset-zoom.png" 0 0 $logo.Width $logo.Height 1
$logo.Dispose()

Write-Output '== ICO 实渲染（解码 → ×6 最近邻放大） =='
$ico = New-Object System.Drawing.Icon("$build/icon.ico")
$ib = $ico.ToBitmap()
Write-Output ("icon.ico 解码帧: {0}x{1}" -f $ib.Width, $ib.Height)
Zoom $ib "$shots/i2-ico-render-zoom.png" 0 0 $ib.Width $ib.Height 6
BandStats $ib 'icon.ico(解码帧)'
$ib.Dispose(); $ico.Dispose()

Write-Output '== 256 PNG 实渲染放大（×4） =='
$p256 = [System.Drawing.Bitmap]::FromFile("$build/icons/256x256.png")
if (-not $p256) { $p256 = [System.Drawing.Bitmap]::FromFile("$build/icons/128x128@2x.png") }
Zoom $p256 "$shots/i3-png-render-zoom.png" 0 0 $p256.Width $p256.Height 4
$p256.Dispose()

Write-Output '== 旧包（T-168 前产物 win-unpacked/Nova.exe）图标对照 =='
try {
  $old = [System.Drawing.Icon]::ExtractAssociatedIcon('D:/Projects/2070/nova/desktop/release/win-unpacked/Nova.exe')
  $ob = $old.ToBitmap()
  Write-Output ("旧包图标: {0}x{1}" -f $ob.Width, $ob.Height)
  Zoom $ob "$shots/i4-old-exe-icon-zoom.png" 0 0 $ob.Width $ob.Height 8
  BandStats $ob '旧包Nova.exe图标'
  $ob.Dispose(); $old.Dispose()
} catch { Write-Output "旧包图标提取失败: $_" }

Write-Output '== 应用内 Ribbon logo 实渲染放大（从 c1 截图裁 0,8..72,72 ×6） =='
$app1 = [System.Drawing.Bitmap]::FromFile("$shots/c1-dock-clarify.png")
Zoom $app1 "$shots/i5-ribbon-logo-zoom.png" 0 8 72 64 6
