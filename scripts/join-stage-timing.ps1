<#
  从带诊断插桩的日志里抽出「加入一个房间」的分阶段耗时。

  阶段划分（与 src/main/p2p-diag.js 一致）：
    ① DHT 查询  ：announce / lookup / lookupAndUnannounce / findPeer（begin -> end）
    ② 发现      ：peer-discovered（DHT 把对端记录交回给 hyperswarm）
    ③ 建连      ：dht-connect-begin -> open/error/close（发起 -> socket 回执）
    ④ 连接建立  ：peer-connected（peer connected）

  口径：
    - 所有时间差都在**同一份日志内**相减（同一个进程的时间戳），
      不跨文件相减，所以两台机器之间的时钟偏差不会污染结果；
    - 只输出实测数字，不对成因下结论。

  用法：
    pwsh -File scripts\join-stage-timing.ps1 -LogFile R:\hecate-logs\sub-r10-pull.log -Label '观众机 (加入方)'
#>
param(
    [Parameter(Mandatory = $true)][string]$LogFile,
    [string]$Label = ''
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $LogFile)) { throw "找不到日志文件：$LogFile" }

$lines = Get-Content -LiteralPath $LogFile -Encoding UTF8

$tsPattern = '^\[(?<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})\]'
$events = @()

foreach ($line in $lines) {
    $m = [regex]::Match($line, $tsPattern)
    if (-not $m.Success) { continue }
    $ts = [datetime]::ParseExact($m.Groups['ts'].Value, 'yyyy-MM-ddTHH:mm:ss.fff', [cultureinfo]::InvariantCulture)
    $events += [pscustomobject]@{ Time = $ts; Text = $line }
}

if ($events.Count -eq 0) {
    Write-Output "日志里没有带时间戳的行：$LogFile"
    Write-Output '（提示：诊断插桩需要 HECATE_P2P_DIAG=1 才会输出 p2p diag 行）'
    exit 1
}

$title = if ($Label) { $Label } else { Split-Path -Leaf $LogFile }
Write-Output "===== 分阶段耗时：$title ====="
Write-Output "日志：$LogFile"
Write-Output ''

# --- 基本时间点 ---
$roomStart = $events | Where-Object { $_.Text -match 'p2p diag room-start' } | Select-Object -First 1
$roomReady = $events | Where-Object { $_.Text -match 'p2p room ready' } | Select-Object -First 1
$peerConn = $events | Where-Object { $_.Text -match 'p2p peer connected' } | Select-Object -First 1

if ($roomStart) { Write-Output ("room-start    : " + $roomStart.Time.ToString('HH:mm:ss.fff')) }
if ($roomReady) { Write-Output ("room ready    : " + $roomReady.Time.ToString('HH:mm:ss.fff')) }
if ($peerConn) { Write-Output ("peer connected: " + $peerConn.Time.ToString('HH:mm:ss.fff')) }

# 以 room ready 为基准（跨机对比时用的就是这个起点）
$base = if ($roomReady) { $roomReady.Time } elseif ($roomStart) { $roomStart.Time } else { $events[0].Time }

if ($peerConn) {
    $total = [math]::Round(($peerConn.Time - $base).TotalMilliseconds)
    Write-Output ''
    Write-Output ("[总] room ready -> peer connected = " + $total + " ms")
} else {
    Write-Output ''
    Write-Output '[总] room ready -> peer connected = 未出现（本次没有连上）'
}

# --- ① DHT 查询 ---
Write-Output ''
Write-Output '--- ① DHT 查询（begin -> end）---'
$queryNames = @('announce', 'lookupAndUnannounce', 'lookup', 'findPeer')
$queryRows = @()
foreach ($name in $queryNames) {
    $begins = $events | Where-Object { $_.Text -match ("p2p diag dht-$name-begin") }
    $ends = $events | Where-Object { $_.Text -match ("p2p diag dht-$name-end") }
    foreach ($b in $begins) {
        $e = $ends | Where-Object { $_.Time -ge $b.Time } | Select-Object -First 1
        $ms = if ($e) { [math]::Round(($e.Time - $b.Time).TotalMilliseconds) } else { $null }
        $closest = if ($e -and $e.Text -match 'closestNodes=(\d+)') { $Matches[1] } else { '-' }
        $queryRows += [pscustomobject]@{
            Query   = $name
            Begin   = $b.Time.ToString('HH:mm:ss.fff')
            End     = if ($e) { $e.Time.ToString('HH:mm:ss.fff') } else { '未结束' }
            Ms      = if ($null -ne $ms) { "$ms" } else { '-' }
            Closest = $closest
            SinceBase = [math]::Round(($b.Time - $base).TotalMilliseconds)
        }
    }
}
if ($queryRows.Count) {
    $queryRows | Format-Table -AutoSize | Out-String | Write-Output
} else {
    Write-Output '（无 DHT 查询记录）'
}

# --- ② 发现 ---
Write-Output ''
Write-Output '--- ② 发现（peer-discovered）---'
$discovered = $events | Where-Object { $_.Text -match 'p2p diag peer-discovered' }
if ($discovered.Count) {
    foreach ($d in $discovered) {
        $peer = if ($d.Text -match 'peer=(\S+)') { $Matches[1] } else { '?' }
        $relay = if ($d.Text -match 'relay=(\S+)') { $Matches[1] } else { '-' }
        $since = if ($d.Text -match 'sinceStart=(\d+)') { $Matches[1] } else { '?' }
        Write-Output ("  " + $d.Time.ToString('HH:mm:ss.fff') + "  peer=" + $peer + "  sinceStart=" + $since + "  relay=" + $relay)
    }
} else {
    Write-Output '（无发现记录）'
}

# --- ③ 建连 ---
Write-Output ''
Write-Output '--- ③ 建连（dht-connect）---'
$connBegins = @($events | Where-Object { $_.Text -match 'p2p diag dht-connect-begin' })
$connDones = @($events | Where-Object { $_.Text -match 'p2p diag dht-connect-open' })
$connFails = @($events | Where-Object { $_.Text -match 'p2p diag dht-connect-(error|close)' })
Write-Output ("  发起 " + $connBegins.Count + " 次 / open " + $connDones.Count + " 次 / error或close " + $connFails.Count + " 次")
foreach ($b in $connBegins) {
    $e = ($connDones + $connFails) | Where-Object { $_.Time -ge $b.Time } | Select-Object -First 1
    $ms = if ($e -and $e.Text -match 'ms=(\d+)') { $Matches[1] } else { '-' }
    $state = if ($e -and $e.Text -match 'dht-connect-open') { 'open' } elseif ($e -and $e.Text -match 'dht-connect-error') { 'error' } elseif ($e) { 'close' } else { '未回执' }
    $err = if ($e -and $e.Text -match 'err=(.+)$') { $Matches[1] } else { '' }
    Write-Output ("  " + $b.Time.ToString('HH:mm:ss.fff') + " -> " + $state + "  ms=" + $ms + "  " + $err)
}

# --- ④ 连接建立 ---
Write-Output ''
Write-Output '--- ④ 连接建立（peer-connected）---'
$connected = $events | Where-Object { $_.Text -match 'p2p diag peer-connected' }
if ($connected.Count) {
    foreach ($c in $connected) {
        $peer = if ($c.Text -match 'peer=(\S+)') { $Matches[1] } else { '?' }
        $since = if ($c.Text -match 'sinceStart=(\d+)') { $Matches[1] } else { '?' }
        $sinceDisc = if ($c.Text -match 'sinceDiscovered=(-?\d+)') { $Matches[1] } else { '?' }
        Write-Output ("  " + $c.Time.ToString('HH:mm:ss.fff') + "  peer=" + $peer + "  sinceStart=" + $since + "  sinceDiscovered=" + $sinceDisc)
    }
} else {
    Write-Output '（无连接建立记录）'
}

Write-Output ''
Write-Output '口径提示：以上时间差全部在同一份日志内相减（同一进程时间戳），不跨文件相减。'
