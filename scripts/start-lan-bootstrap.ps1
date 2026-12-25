<#
  一键启动局域网 DHT 引导节点（hecate 跨机同房间用）

  为什么需要：
    公网 DHT（node1/2/3.hyperdht.org）在跨网访问时查找延迟可能到分钟级。
    两台机器在同一局域网时，让它们都连一个**本地**引导节点，
    发现耗时通常降到亚秒级。

  用法：
    pwsh -File scripts\start-lan-bootstrap.ps1
    pwsh -File scripts\start-lan-bootstrap.ps1 -Port 49737 -Address 192.168.3.52

  对端配置（两台机器都要设，且必须是同一个引导节点）：
    set HECATE_DHT_BOOTSTRAP=<上面打印的 ip:port>

  注意：
    - 引导节点所在机器要放行入站 UDP 49737（需要管理员 PowerShell）：
        New-NetFirewallRule -DisplayName "hecate DHT bootstrap UDP 49737" `
          -Direction Inbound -Protocol UDP -LocalPort 49737 -Action Allow -Profile Private
    - peer 之间直连用随机高位 UDP 端口，所以还要放行应用/解释器的入站 UDP。
    - 引导节点不跨重启常驻；开机自启见 README 或用计划任务。
#>
param(
    [int]$Port = 49737,
    [string]$Address = ''
)

$ErrorActionPreference = 'Stop'

# 自动挑选内网 IPv4：优先 192.168.x.x（家用/办公网段），否则退到其它非回环地址
if (-not $Address) {
    $addr = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -like '192.168.*' } |
        Select-Object -First 1
    if (-not $addr) {
        $addr = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' } |
            Select-Object -First 1
    }
    if (-not $addr) { throw '找不到可用的内网 IPv4 地址，请用 -Address 显式指定' }
    $Address = $addr.IPAddress
}

# 端口已被占用：只有占用者确实是 dht-node.js 才算「已在跑」，
# 否则可能是别的程序占了这个端口，直接报出来而不是假装引导节点可用。
$existing = Get-NetUDPEndpoint -LocalPort $Port -ErrorAction SilentlyContinue
if ($existing) {
    $ownerPid = $existing[0].OwningProcess
    $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue).CommandLine
    if ($cmd -and $cmd -match 'dht-node\.js') {
        Write-Output "引导节点已在运行：$Address`:$Port (pid=$ownerPid)"
        Write-Output "对端配置：set HECATE_DHT_BOOTSTRAP=$Address`:$Port"
        exit 0
    }
    Write-Output "端口 $Port 已被其它程序占用（pid=$ownerPid），不是 dht-node.js："
    Write-Output "  $cmd"
    Write-Output "请先结束该进程，或用 -Port 指定另一个端口。"
    exit 1
}

$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) { throw '找不到 node，请先安装 Node.js，或手动运行 scripts\dht-node.js' }

Start-Process -FilePath $node.Source `
    -ArgumentList 'scripts/dht-node.js', '--host', $Address, '--port', $Port `
    -WorkingDirectory $root `
    -WindowStyle Hidden

Start-Sleep -Seconds 3
$now = Get-NetUDPEndpoint -LocalPort $Port -ErrorAction SilentlyContinue
if (-not $now) { throw "引导节点启动失败（UDP $Port 未监听）" }

Write-Output "引导节点已启动：$Address`:$Port (pid=$($now[0].OwningProcess))"
Write-Output "对端配置：set HECATE_DHT_BOOTSTRAP=$Address`:$Port"
Write-Output '别忘了放行入站 UDP（管理员 PowerShell）：'
Write-Output "  New-NetFirewallRule -DisplayName 'hecate DHT bootstrap UDP $Port' -Direction Inbound -Protocol UDP -LocalPort $Port -Action Allow -Profile Private"
