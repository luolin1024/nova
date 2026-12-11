# 探针辅助（verify/archive 归档位）：按命令行匹配杀掉持有 s11 阶段目录的孤儿 WebView/核心进程
Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -like '*s11*' } | ForEach-Object {
  Write-Output ("KILL " + $_.ProcessId)
  Stop-Process -Id $_.ProcessId -Force
}
Get-CimInstance Win32_Process -Filter "Name='nova-core.exe'" | ForEach-Object {
  Write-Output ("KILLCORE " + $_.ProcessId)
  Stop-Process -Id $_.ProcessId -Force
}
