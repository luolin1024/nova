$sh = New-Object -ComObject WScript.Shell
$lnks = @(Get-ChildItem 'C:\Users\Public\Desktop', (Join-Path $env:USERPROFILE 'Desktop') -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*Nova*' } | Select-Object -ExpandProperty FullName)
foreach ($lnk in $lnks) {
  $s = $sh.CreateShortcut($lnk)
  Write-Output ('lnk: ' + $lnk)
  Write-Output ('   TargetPath  : ' + $s.TargetPath)
  Write-Output ('   IconLocation: ' + $s.IconLocation)
  $tp = $s.TargetPath
  if ($tp -and (Test-Path -LiteralPath $tp)) {
    $it = Get-Item -LiteralPath $tp
    Write-Output ('   exe mtime   : ' + $it.LastWriteTime)
    Write-Output ('   exe size    : ' + $it.Length)
    Write-Output ('   exe version : ' + $it.VersionInfo.FileVersion)
  } else {
    Write-Output '   TARGET MISSING'
  }
  Write-Output ''
}
