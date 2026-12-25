<#
  一键启动局域网 DHT 引导节点（hecate 跨机同房间用）

  为什么需要：
    公网 DHT（node1/2/3.hyperdht.org）在跨网访问时查找延迟可能到分钟级。
    两台机器在同一局域网时，让它们都连一个**本地**引导节点，
    发现耗时会明显下降。

  重要前提（踩过的坑）：
    1) **引导节点只需要在一台机器上跑**。两台机器的 HECATE_DHT_BOOTSTRAP
       必须指向**同一个**引导节点；各跑各的会落进两个互不相通的 DHT 孤岛，
       反而永远发现不了对方。
    2) 本脚本要能找到 scripts\dht-node.js 和仓库根的 node_modules
       （dht-node.js 依赖 hyperdht）。只把 .ps1 单独拷到别处会启动失败。
    3) 目标机器需要装 Node.js；没装 Node.js 的那台**不需要**跑引导节点，
       直接用 HECATE_DHT_BOOTSTRAP 指向跑了引导节点的那台即可。

  用法：
    pwsh -File scripts\start-lan-bootstrap.ps1
    pwsh -File scripts\start-lan-bootstrap.ps1 -Port 49737 -Address 192.168.3.52

  对端配置（两台机器都要设，且必须是同一个引导节点）：
    set HECATE_DHT_BOOTSTRAP=<上面打印的 ip:port>

  注意：
    - 引导节点所在机器要放行入站 UDP（需要管理员 PowerShell）：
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

# 依赖检查：dht-node.js 必须和本脚本在同一目录，且能向上找到仓库根的 node_modules
$script = Join-Path $PSScriptRoot 'dht-node.js'
if (-not (Test-Path $script)) {
    Write-Output "找不到 dht-node.js（期望位置：$script）"
    Write-Output '本脚本不能单独拷贝使用：dht-node.js 依赖仓库根的 node_modules（hyperdht）。'
    Write-Output '请把整个仓库（或至少 scripts\ 与 node_modules）一起拷过去再运行。'
    Write-Output '注意：引导节点只需要在一台机器上跑；没装 Node.js 的那台机器'
    Write-Output '      直接用 HECATE_DHT_BOOTSTRAP 指向这台即可。'
    exit 1
}

$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) {
    Write-Output '找不到 node（Node.js 未安装或不在 PATH）。'
    Write-Output '引导节点只需要在一台机器上跑：另一台机器直接设'
    Write-Output '  set HECATE_DHT_BOOTSTRAP=<这台机器的 ip:port>'
    exit 1
}
Write-Output "使用 node：$($node.Source)"
try {
    Write-Output "node 版本：$(& $node.Source --version)"
} catch {
    Write-Output "node 版本读取失败：$($_.Exception.Message)"
}

# 子进程的 stdout/stderr 落盘：否则 node 启动失败时（路径错、缺依赖等）
# 错误信息会被隐藏窗口吃掉，脚本只能报「UDP 未监听」，看不到真实原因。
$outLog = Join-Path $PSScriptRoot 'dht-node.out.log'
$errLog = Join-Path $PSScriptRoot 'dht-node.err.log'
$root = Split-Path -Parent $PSScriptRoot

Start-Process -FilePath $node.Source `
    -ArgumentList $script, '--host', $Address, '--port', $Port `
    -WorkingDirectory $root `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog `
    -WindowStyle Hidden

# 最多等 10 秒，端口一监听就立刻返回
$now = $null
for ($i = 0; $i -lt 20 -and -not $now; $i++) {
    Start-Sleep -Milliseconds 500
    $now = Get-NetUDPEndpoint -LocalPort $Port -ErrorAction SilentlyContinue
}

if (-not $now) {
    Write-Output "引导节点启动失败（UDP $Port 未监听）。"
    if (Test-Path $errLog) {
        Write-Output '--- node stderr ---'
        Get-Content $errLog -Tail 15 | ForEach-Object { Write-Output "  $_" }
    }
    if (Test-Path $outLog) {
        Write-Output '--- node stdout ---'
        Get-Content $outLog -Tail 15 | ForEach-Object { Write-Output "  $_" }
    }
    Write-Output "日志文件：$outLog / $errLog"
    exit 1
}

Write-Output "引导节点已启动：$Address`:$Port (pid=$($now[0].OwningProcess))"
Write-Output "对端配置：set HECATE_DHT_BOOTSTRAP=$Address`:$Port"
Write-Output '别忘了放行入站 UDP（管理员 PowerShell）：'
Write-Output "  New-NetFirewallRule -DisplayName 'hecate DHT bootstrap UDP $Port' -Direction Inbound -Protocol UDP -LocalPort $Port -Action Allow -Profile Private"
