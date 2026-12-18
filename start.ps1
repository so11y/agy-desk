$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverScript = Join-Path $root "server\src\server.mjs"
$appExe = Join-Path $root "dist\Agy Desk\Agy Desk.exe"
$logsDir = Join-Path $root "logs"

New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

if (-not (Test-Path $appExe)) {
  throw "未找到打包后的程序：$appExe，请先运行 nsh package --target windows -o `"$root\dist`""
}

# Start Node gateway hidden in the background if port 3188 is not yet listening
$listening = $false
try {
  $tcp = New-Object System.Net.Sockets.TcpClient
  $iar = $tcp.BeginConnect("127.0.0.1", 3188, $null, $null)
  if ($iar.AsyncWaitHandle.WaitOne(300)) {
    $tcp.EndConnect($iar)
    $listening = $true
  }
  $tcp.Close()
} catch {}

if (-not $listening) {
  $outLog = Join-Path $logsDir "server.out.log"
  $errLog = Join-Path $logsDir "server.err.log"
  Start-Process -FilePath "node" `
    -ArgumentList "`"$serverScript`"" `
    -WorkingDirectory (Join-Path $root "server") `
    -WindowStyle Hidden `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog
  Start-Sleep -Milliseconds 700
}

# Launch the packaged native Windows app detached (no console window stays open)
Start-Process -FilePath $appExe -WorkingDirectory (Split-Path -Parent $appExe)
