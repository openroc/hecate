<#
  对比两台机器的 hecate 日志，算出「加入耗时」（DHT 发现 + 连上对方用时）。

  用法：
    pwsh -File scripts\compare-join-timing.ps1 -Pub C:\hecate-logs\pub.log -Sub C:\hecate-logs\sub.log
    # 角色可以显式标注（默认是中性的「机器 A / 机器 B」，不会替你猜谁是主播）：
    pwsh -File scripts\compare-join-timing.ps1 -Pub C:\hecate-logs\pub.log -Sub C:\hecate-logs\sub.log `
      -PubLabel '主播机 (pub)' -SubLabel '观众机 (sub)'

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

  角色标注：
    默认标签是中性的「机器 A / 机器 B」——脚本**不猜**谁是主播。
    唯一可用的线索是日志里有没有 `p2p publish` 行（有 = 通常是在播侧），
    但两端都自动开播时两边都有这行，线索失效，所以只作**提示**打印，
    不作为判定依据；真要区分角色请用 -PubLabel / -SubLabel 显式指定。
#>
param(
    [Parameter(Mandatory = $true)][string]$Pub,
    [Parameter(Mandatory = $true)][string]$Sub,
    [string]$PubLabel = '',
    [string]$SubLabel = ''
)

$ErrorActionPreference = 'Stop'

function Get-JoinTiming {
    param([string]$Label, [string]$Path, [string]$ExplicitLabel = '')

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
    $publishCount = 0

    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -notmatch '^\[(?<ts>[\d\-T:.]+)\]') { continue }
        $ts = [datetime]::ParseExact($Matches.ts, 'yyyy-MM-ddTHH:mm:ss.fff', $null)
        $text = $line -replace '^\[[^\]]+\]\s*\[[A-Z]+\]\s*\S+\s*-\s*', ''

        $events += [pscustomobject]@{ Time = $ts; Text = $text }
        if ($text -match 'p2p (conn error|room start failed)') { $errors += $text }
        if ($text -match 'p2p nat-update') { $nat += $text }
        if ($text -match 'p2p publish') { $publishCount += 1 }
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

    # 角色线索：只作提示，不作判定依据（两端都开播时两边都有 publish 行）
    if ($publishCount -gt 0) {
        Write-Output "  提示：日志里有 $publishCount 条 p2p publish 行，通常是在播侧（仅参考，两端都开播时无效）"
    } else {
        Write-Output '  提示：日志里没有 p2p publish 行，通常是观众侧（仅参考）'
    }
    if ($ExplicitLabel) {
        $claimsPub = ($ExplicitLabel -match 'pub|主播|开播')
        if ($claimsPub -and $publishCount -eq 0) {
            Write-Output "  [告警] 你标为「$ExplicitLabel」，但日志里没有 p2p publish 行，标签可能反了"
        }
        if ((-not $claimsPub) -and $publishCount -gt 0) {
            Write-Output "  [告警] 你标为「$ExplicitLabel」，但日志里有 p2p publish 行，标签可能反了"
        }
    }

    if ($roomCount -gt 1) {
        Write-Output "  注意：日志里出现 $roomCount 次 room ready，取的是**最后一次**（旧数据不会污染结果）"
    }
    if ($ready) { Write-Output "  room ready      : $($ready.ToString('HH:mm:ss.fff'))" } else { Write-Output '  room ready      : (无)' }
    if ($connected) { Write-Output "  peer connected  : $($connected.ToString('HH:mm:ss.fff'))" } else { Write-Output '  peer connected  : (无)' }

    if ($ready -and $connected) {
        $ms = ($connected - $ready).TotalMilliseconds
        # 判定只描述**耗时本身**，不断言原因：
        # 实测里「局域网引导 + 跨机」也出现过 ~10 s 的加入耗时，
        # 所以不能把慢直接写成「没走局域网引导」。
        $verdict = if ($ms -lt 1000) { '亚秒级：连接几乎立刻建立' }
                   elseif ($ms -lt 5000) { '秒级：可接受' }
                   elseif ($ms -lt 15000) { '十秒级：偏慢，需要进一步定位' }
                   else { '明显偏慢：需要进一步定位' }
        Write-Output "  >> 加入耗时 = $ms ms  ($verdict)"
        Write-Output '  （判定只描述**耗时**，不点原因：局域网引导下也出现过 ~10 s 的加入耗时）'
    } else {
        Write-Output '  >> 加入耗时无法计算（缺 room ready 或 peer connected）'
    }
    foreach ($n in $nat) { Write-Output "  $n" }
    foreach ($e in $errors) { Write-Output "  [错误] $e" }
    Write-Output ''
}

$labelA = if ($PubLabel) { $PubLabel } else { '机器 A' }
$labelB = if ($SubLabel) { $SubLabel } else { '机器 B' }

Get-JoinTiming -Label $labelA -Path $Pub -ExplicitLabel $PubLabel
Get-JoinTiming -Label $labelB -Path $Sub -ExplicitLabel $SubLabel

Write-Output '口径提醒：耗时只在**各自日志内**相减；两台机器的系统时钟有偏差，不要跨文件相减。'
