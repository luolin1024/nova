Add-Type -AssemblyName System.Drawing
$src = $args[0]
$out = $args[1]
$scale = 8
$img = [System.Drawing.Image]::FromFile($src)
$bmp = New-Object System.Drawing.Bitmap($img)
$w = [int]$bmp.Width
$h = [int]$bmp.Height
$big = New-Object System.Drawing.Bitmap(($w * $scale), ($h * $scale))
$g = [System.Drawing.Graphics]::FromImage($big)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
$g.DrawImage($bmp, 0, 0, ($w * $scale), ($h * $scale))
$g.Dispose()
$big.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output ("upscaled {0}x{1} -> {2}x{3}" -f $w, $h, ($w * $scale), ($h * $scale))
$big.Dispose()
$bmp.Dispose()
$img.Dispose()
