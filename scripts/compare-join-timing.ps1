<#
  对比两台机器的 hecate 日志，算出「加入耗时」（DHT 发现 + 连上对方用时）。

  用法：
    pwsh -File scripts\compare-join-timing.ps1 -Pub C:\hecate-logs\pub.log -Sub C:\hecate-logs\sub.log

  口径说明：
    - 加入耗时 = **同一份日志内** `p2p room ready`（topic 就绪）到
      `p2p peer connected`（发现并连上对方）的时间差。
    - room ready 取**最后一次**、peer connected 取其后的**第一条**：
      日志若是多次运行追加的，取第一条会拿旧数据误判成「慢」。
    - 刻意**不跨文件相减**：两台机器的系统时钟可能有偏差，
      跨机相减会把时钟误差算进结果里。
    - 数据层耗时（选上游 + 补发 + bootstrap）另有硬上限
      （REQ 合并 300ms + 缺口超时 4s），若加入耗时已经很小，
      但画面仍迟到，再看 `[renderer] p2p joined` 之后的行为。
#>
param(
    [Parameter(Mandatory = $true)][string]$Pub,
    [Parameter(Mandatory = $true)][string]$Sub
)

$ErrorActionPreference = 'Stop'

function Get-JoinTiming {
    param([string]$Label, [string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) {
        Write-Output "[$Label] 日志不存在：$Path"
        return
    }

    # 收集所有事件，最后再定位：
    # room ready 取**最后一次**（日志可能是多次运行追加的，取第一条会拿旧数据误判），
    # peer connected 取那之后的**第一条**。
    $events = @()
    $errors = @()
    $nat = @()

    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -notmatch '^\[(?<ts>[\d\-T:.]+)\]') { continue }
        $ts = [datetime]::ParseExact($Matches.ts, 'yyyy-MM-ddTHH:mm:ss.fff', $null)
        $text = $line -replace '^\[[^\]]+\]\s*\[[A-Z]+\]\s*\S+\s*-\s*', ''

        $events += [pscustomobject]@{ Time = $ts; Text = $text }
        if ($text -match 'p2p (conn error|room start failed)') { $errors += $text }
        if ($text -match 'p2p nat-update') { $nat += $text }
    }

    $ready = $null
    $connected = $null
    $roomCount = 0
    foreach ($e in $events) {
        if ($e.Text -match 'p2p room ready') {
            $ready = $e.Time
            $roomCount += 1
        }
    }
    if ($ready) {
        foreach ($e in ($events | Sort-Object Time)) {
            if ($e.Text -match 'p2p peer connected' -and $e.Time -ge $ready) {
                $connected = $e.Time
                break
            }
        }
    }

    Write-Output "=== $Label ==="
    Write-Output "  日志：$Path"
    if ($roomCount -gt 1) {
        Write-Output "  注意：日志里出现 $roomCount 次 room ready，取的是**最后一次**（旧数据不会污染结果）"
    }
    if ($ready) { Write-Output "  room ready      : $($ready.ToString('HH:mm:ss.fff'))" } else { Write-Output '  room ready      : (无)' }
    if ($connected) { Write-Output "  peer connected  : $($connected.ToString('HH:mm:ss.fff'))" } else { Write-Output '  peer connected  : (无)' }

    if ($ready -and $connected) {
        $ms = ($connected - $ready).TotalMilliseconds
        $verdict = if ($ms -lt 1000) { '亚秒级：局域网引导生效' }
                   elseif ($ms -lt 5000) { '秒级：可接受' }
                   else { '仍然偏慢：发现层没走局域网引导，或有别的瓶颈' }
        Write-Output "  >> 加入耗时 = $ms ms  ($verdict)"
    } else {
        Write-Output '  >> 加入耗时无法计算（缺 room ready 或 peer connected）'
    }
    foreach ($n in $nat) { Write-Output "  $n" }
    foreach ($e in $errors) { Write-Output "  [错误] $e" }
    Write-Output ''
}

Get-JoinTiming -Label '主播机 (pub)' -Path $Pub
Get-JoinTiming -Label '观众机 (sub)' -Path $Sub
