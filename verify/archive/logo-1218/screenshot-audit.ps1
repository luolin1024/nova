Add-Type -AssemblyName System.Drawing
$p = $args[0]
$img = [System.Drawing.Image]::FromFile($p)
$bmp = New-Object System.Drawing.Bitmap($img)
$w = [int]$bmp.Width
$h = [int]$bmp.Height
Write-Output ('screenshot: {0}x{1}' -f $w, $h)

$cx = [int]($w / 2)
$band = [int]($w * 0.22)
$x0 = $cx - $band
$x1 = $cx + $band

Write-Output ''
Write-Output 'row scan (center band near-black ratio, >15% = black row):'
$blackRows = @()
for ($y = 0; $y -lt $h; $y++) {
  $black = 0
  $total = 0
  for ($x = $x0; $x -le $x1; $x++) {
    if ($x -lt 0 -or $x -ge $w) { continue }
    $c = $bmp.GetPixel($x, $y)
    $total++
    if ((($c.R + $c.G + $c.B) / 3) -lt 45) { $black++ }
  }
  $ratio = 0
  if ($total -gt 0) { $ratio = $black / $total }
  if ($ratio -gt 0.15) {
    $blackRows += [pscustomobject]@{ Y = $y; Ratio = [int]($ratio * 100) }
  }
}

if ($blackRows.Count -eq 0) {
  Write-Output '  no contiguous black rows in center band'
} else {
  $groups = @()
  $start = $blackRows[0].Y
  $prev = $start
  $maxR = $blackRows[0].Ratio
  for ($i = 1; $i -lt $blackRows.Count; $i++) {
    $r = $blackRows[$i]
    if ($r.Y -ne $prev + 1) {
      $groups += [pscustomobject]@{ Start = $start; End = $prev; Height = ($prev - $start + 1); MaxRatio = $maxR }
      $start = $r.Y
      $maxR = $r.Ratio
    } elseif ($r.Ratio -gt $maxR) { $maxR = $r.Ratio }
    $prev = $r.Y
  }
  $groups += [pscustomobject]@{ Start = $start; End = $prev; Height = ($prev - $start + 1); MaxRatio = $maxR }
  foreach ($g in $groups) {
    Write-Output ('  black segment y[{0}..{1}] height {2}px peak {3}%' -f $g.Start, $g.End, $g.Height, $g.MaxRatio)
  }
}

Write-Output ''
Write-Output ('center column x={0} colors every 4 rows:' -f $cx)
for ($y = 0; $y -lt $h; $y += 4) {
  $c = $bmp.GetPixel($cx, $y)
  Write-Output ('  y={0}  R={1} G={2} B={3}' -f $y, $c.R, $c.G, $c.B)
}
$bmp.Dispose()
$img.Dispose()
