param([switch]$Stop)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$serverScript = Join-Path $root 'server\src\server.mjs'
$appExe = Join-Path $root 'dist\Agy Desk\Agy Desk.exe'
$logsDir = Join-Path $root 'logs'
$runtimeFile = Join-Path $logsDir 'runtime.json'

function Read-GatewayRuntime {
  if (-not (Test-Path -LiteralPath $runtimeFile -PathType Leaf)) { return }
  $state = Get-Content -LiteralPath $runtimeFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($state.scriptPath -ne $serverScript -or $state.adminToken -notmatch '^[a-f0-9]{64}$' -or
      [int]$state.port -lt 1 -or [int]$state.port -gt 65535 -or [int]$state.pid -le 0) {
    throw '网关运行记录无效，请检查 logs\runtime.json'
  }
  return $state
}

function Get-VerifiedGateway($state) {
  if (-not $state) { return }
  $processId = [int]$state.pid
  $proc = Get-Process -Id $processId -ErrorAction SilentlyContinue
  if (-not $proc -or $proc.ProcessName -ne 'node') { return }
  $record = Get-CimInstance Win32_Process -Filter "ProcessId=$processId"
  $pattern = '^(?:"[^"]+"|\S+)\s+"' + [regex]::Escape($serverScript) + '"\s*$'
  if ($record.CommandLine -match $pattern -and -not $proc.HasExited) { return $proc }
}

function Invoke-GatewayRequest($state, $route, $method = 'GET') {
  $owner = Get-NetTCPConnection -LocalPort ([int]$state.port) -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -eq '0.0.0.0' -and $_.OwningProcess -eq [int]$state.pid }
  if (-not $owner) { throw '网关监听进程不匹配' }
  $params = @{
    Uri = 'http://127.0.0.1:' + [int]$state.port + '/api/' + $route
    Headers = @{ 'X-Agy-Desktop-Token' = $state.adminToken }
    Method = $method
    MaximumRedirection = 0
    TimeoutSec = 2
    UseBasicParsing = $true
  }
  if ($method -eq 'POST') { $params.Body = '{}'; $params.ContentType = 'application/json' }
  return Invoke-RestMethod @params
}

function Confirm-Gateway($state) {
  $health = Invoke-GatewayRequest $state 'health'
  if (-not $health.ok -or $health.pid -ne $state.pid -or $health.port -ne $state.port -or
      $health.scriptPath -ne $serverScript) { throw '本地网关身份不匹配' }
}

try {
  $state = Read-GatewayRuntime
  $gateway = Get-VerifiedGateway $state
  if ($Stop) {
    if ($gateway) {
      try {
        Confirm-Gateway $state
        Invoke-GatewayRequest $state 'admin/shutdown' 'POST' | Out-Null
      } catch { Write-Warning '网关未正常响应，正在核验原进程' }
      if (-not $gateway.WaitForExit(3500)) {
        $verified = Get-VerifiedGateway $state
        if ($verified -and $verified.StartTime -eq $gateway.StartTime -and -not $gateway.HasExited) {
          Stop-Process -InputObject $gateway -Force
          $gateway.WaitForExit(2000) | Out-Null
        }
      }
    }
    Get-Process -Name 'Agy Desk' -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -eq $appExe } | Stop-Process -Force
    if ($state -and -not (Get-Process -Id ([int]$state.pid) -ErrorAction SilentlyContinue)) {
      $current = Read-GatewayRuntime
      if ($current -and $current.pid -eq $state.pid -and $current.adminToken -eq $state.adminToken) {
        Remove-Item -LiteralPath $runtimeFile
      }
    }
    exit 0
  }

  if (-not (Test-Path -LiteralPath $appExe -PathType Leaf)) { throw "未找到打包后的程序 $appExe" }
  $env:AGY_DESK_RUNTIME_FILE = $runtimeFile
  if ($gateway) {
    Confirm-Gateway $state
    $env:AGY_DESK_ADMIN_TOKEN = $state.adminToken
    $env:AGY_DESK_PORT = [string]$state.port
  } else {
    if (-not $env:AGY_DESK_PORT) { $env:AGY_DESK_PORT = '3188' }
    if ([int]$env:AGY_DESK_PORT -lt 1 -or [int]$env:AGY_DESK_PORT -gt 65535) { throw '端口无效' }
    if (Get-NetTCPConnection -LocalPort ([int]$env:AGY_DESK_PORT) -State Listen -ErrorAction SilentlyContinue) {
      throw "端口 $env:AGY_DESK_PORT 已被占用，拒绝连接未知服务"
    }
    [IO.Directory]::CreateDirectory($logsDir) | Out-Null
    # The runtime record contains a reusable administrator secret.
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $logsDir -AclObject $acl
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $env:AGY_DESK_ADMIN_TOKEN = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $child = Start-Process -FilePath $node -ArgumentList ('"' + $serverScript + '"') -PassThru -WorkingDirectory (Join-Path $root 'server') -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logsDir 'server.out.log') -RedirectStandardError (Join-Path $logsDir 'server.err.log')
    $deadline = (Get-Date).AddSeconds(15)
    $ready = $false
    do {
      Start-Sleep -Milliseconds 200
      if ($child.HasExited) { throw '网关启动失败，请检查 logs\server.err.log' }
      $state = Read-GatewayRuntime
      if ($state -and $state.pid -eq $child.Id -and $state.adminToken -ceq $env:AGY_DESK_ADMIN_TOKEN) {
        try { Confirm-Gateway $state; $ready = $true } catch { continue }
      }
    } until ($ready -or (Get-Date) -gt $deadline)
    if (-not $ready) {
      if (-not $child.HasExited) { Stop-Process -InputObject $child -Force }
      throw '网关启动超时，请检查 logs\server.err.log'
    }
  }
  Start-Process -FilePath $appExe -WorkingDirectory (Split-Path -Parent $appExe)
} catch {
  if ($Stop) { throw }
  $shell = New-Object -ComObject WScript.Shell
  $shell.Popup($_.Exception.Message, 0, 'Agy Desk', 16) | Out-Null
  exit 1
}
