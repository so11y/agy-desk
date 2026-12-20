param([switch]$Stop)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$serverScript = Join-Path $root 'server\src\server.mjs'
$appExe = Join-Path $root 'dist\Agy Desk\Agy Desk.exe'
$logsDir = Join-Path $root 'logs'
$runtimeFile = Join-Path $logsDir 'runtime.json'

function Protect-GatewayPath([string]$Path, [switch]$Directory, [switch]$IncludeSystem) {
  $item = Get-Item -LiteralPath $Path -Force
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.PSIsContainer -ne [bool]$Directory) {
    throw "无法保护重定向或类型不符的路径：$Path"
  }
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($Directory) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $inherit = 'ContainerInherit,ObjectInherit'
  } else {
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $inherit = 'None'
  }
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', $inherit, 'None', 'Allow'))
  if ($IncludeSystem) {
    # Atomic replacements inherit the directory's file rules.
    $flags = if ($Directory) { 'InheritOnly' } else { 'None' }
    foreach ($id in 'S-1-5-18', 'S-1-5-32-544') {
      $sid = [Security.Principal.SecurityIdentifier]::new($id)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inherit, $flags, 'Allow'))
    }
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
}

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

function Stop-AgyGateway($state) {
  if (-not $state) { return }
  $gateway = Get-VerifiedGateway $state
  if ($gateway) {
    try {
      Confirm-Gateway $state
      Invoke-GatewayRequest $state 'admin/shutdown' 'POST' | Out-Null
    } catch { Write-Warning '网关未正常响应，正在核验原进程' }
    if (-not $gateway.WaitForExit(3500)) {
      $verified = Get-VerifiedGateway $state
      if ($verified -and $verified.StartTime -eq $gateway.StartTime -and -not $gateway.HasExited) {
        & "$env:SystemRoot\System32\taskkill.exe" /PID $verified.Id /T /F | Out-Null
        if ($LASTEXITCODE -ne 0 -or -not $gateway.WaitForExit(2000)) { throw '无法终止网关进程树' }
      } elseif (-not $gateway.HasExited) {
        throw '网关进程身份不匹配，拒绝强制终止'
      }
    }
  }
  if (-not (Get-Process -Id ([int]$state.pid) -ErrorAction SilentlyContinue)) {
    if (Test-Path -LiteralPath $runtimeFile -PathType Leaf) {
      $current = Read-GatewayRuntime
      if ($current -and $current.pid -eq $state.pid -and $current.adminToken -eq $state.adminToken) {
        Remove-Item -LiteralPath $runtimeFile -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

try {
  $state = Read-GatewayRuntime
  $gateway = Get-VerifiedGateway $state
  $runningApps = @(Get-Process -Name 'Agy Desk' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $appExe })
  if ($Stop) {
    Stop-AgyGateway $state
    if ($runningApps.Count -gt 0) {
      $runningApps | Stop-Process -Force -ErrorAction SilentlyContinue
    }
    exit 0
  }

  if (-not (Test-Path -LiteralPath $appExe -PathType Leaf)) { throw "未找到打包后的程序 $appExe" }
  if ($gateway -and $runningApps.Count -gt 0) {
    Confirm-Gateway $state
    $shell = New-Object -ComObject WScript.Shell
    $shell.AppActivate($runningApps[0].Id) | Out-Null
    exit 0
  }
  if ($runningApps.Count -gt 0) {
    $runningApps | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 200
  }
  if ($gateway) {
    Stop-AgyGateway $state
    $state = $null
    $gateway = $null
  }

  $gemini = Join-Path $env:USERPROFILE '.gemini'
  if ((Test-Path -LiteralPath $gemini) -and ((Get-Item -LiteralPath $gemini -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw '凭据目录不能是重解析点'
  }
  $dataDir = Join-Path $gemini 'agy-desk'
  [IO.Directory]::CreateDirectory($dataDir) | Out-Null
  Protect-GatewayPath $dataDir -Directory -IncludeSystem
  # The shared OAuth hard link belongs to the CLI. Do not reset its file ACL.
  foreach ($name in 'agy-desk-pairing.json', 'agy-desk-tunnel.json', 'agy-desk-projects.json', 'agy-desk-settings.json') {
    $file = Join-Path $dataDir $name
    if (Test-Path -LiteralPath $file) {
      Protect-GatewayPath $file -IncludeSystem:($name -ne 'agy-desk-projects.json')
    }
  }
  $env:AGY_DESK_RUNTIME_FILE = $runtimeFile
  if (-not $env:AGY_DESK_PORT) { $env:AGY_DESK_PORT = '3188' }
  if ([int]$env:AGY_DESK_PORT -lt 1 -or [int]$env:AGY_DESK_PORT -gt 65535) { throw '端口无效' }
  if (Get-NetTCPConnection -LocalPort ([int]$env:AGY_DESK_PORT) -State Listen -ErrorAction SilentlyContinue) {
    throw "端口 $env:AGY_DESK_PORT 已被占用，拒绝连接未知服务"
  }
  [IO.Directory]::CreateDirectory($logsDir) | Out-Null
  # The runtime record contains a reusable administrator secret.
  Protect-GatewayPath $logsDir -Directory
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
  try {
    $app = Start-Process -FilePath $appExe -WorkingDirectory (Split-Path -Parent $appExe) -PassThru
    $app.WaitForExit()
  } finally {
    Stop-AgyGateway $state
  }
} catch {
  if ($Stop) { throw }
  $shell = New-Object -ComObject WScript.Shell
  $shell.Popup($_.Exception.Message, 0, 'Agy Desk', 16) | Out-Null
  exit 1
}
