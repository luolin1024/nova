# 探针辅助（verify/archive 归档位）：按命令行匹配杀掉持有 run-review 阶段目录的 WebView 进程
Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -like '*run-review*' -or $_.CommandLine -like '*s10*' } | ForEach-Object {
  Write-Output ("KILL " + $_.ProcessId + " :: " + $_.CommandLine.Substring(0, [Math]::Min(100, $_.CommandLine.Length)))
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
Get-CimInstance Win32_Process -Filter "Name='nova-core.exe'" | ForEach-Object {
  Write-Output ("KILLCORE " + $_.ProcessId)
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
