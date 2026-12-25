<#
  脱离 SSH 会话启动 hecate-app（Windows）。

  为什么需要这个脚本：
    用 SSH 连到 Windows 机器上启动 GUI 应用时，应用是 **SSH 会话的子进程**；
    SSH 会话一断（脚本跑完、连接超时、ssh 客户端退出），应用会被一起杀掉。
    实测踩坑：远端实例的日志每次都在启动后 1.5~2.2 秒停止，之后进程消失，
    于是表现为「另一台机器怎么都连不上」——对端根本不在房间里。
    本脚本改用 WMI（Win32_Process.Create）创建进程：它的父进程是 WmiPrvSE，
    不属于 SSH 会话，所以会话断开后应用继续跑。

  用法：
    # 本机（仓库里）
    pwsh -File scripts\start-detached.ps1 -Room abc123 -Bootstrap 192.168.3.52:49737 `
      -DhtPort 49738 -LogFile C:\hecate-logs\pub.log

    # 远端（把本脚本拷到 win-unpacked 的同级目录）
    scp scripts\start-detached.ps1 winlap:C:/Users/admin/Desktop/
    ssh winlap "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\admin\Desktop\start-detached.ps1 `
      -Room abc123 -Bootstrap 192.168.3.52:49737 -DhtPort 49739 `
      -LogFile D:\hecate-logs\sub.log -Mode viewer"

  参数：
    -AppPath        hecate-app.exe 路径。不给时按顺序找：
                      1) <脚本所在目录>\win-unpacked\hecate-app.exe
                      2) <仓库根>\dist_electron\win-unpacked\hecate-app.exe
                      3) %LOCALAPPDATA%\Programs\hecate-app\hecate-app.exe
    -Room           房间码（两台机器必须一致）
    -Bootstrap      DHT 引导节点 host:port（两台机器必须指向同一个）
    -DhtPort        本机 DHT UDP 端口（同一局域网内每台机器必须不同）
    -LogFile        日志文件绝对路径（不设就用应用默认）
    -Mode           pub = 开播并自动广播；viewer = 只加入房间收流
    -VerifySeconds  启动后等多少秒检查进程是否还活着（默认 12）
    -KillExisting   启动前先结束已存在的 hecate-app 进程（默认**不**杀）
    -Stop           只停止已存在的 hecate-app 进程，不启动
    -InSession      用 Start-Process 在当前会话启动（窗口可见，但会随 SSH 会话一起结束）
    -Diag           打开 P2P 诊断插桩（HECATE_P2P_DIAG=1），日志里会有分阶段耗时

  重要：SSH 会话结束后应用应当仍然存活。
    本脚本只能看到「同一条会话内」还活着；真正的存活验证要**另开一条 SSH**：
      ssh winlap "cmd /c tasklist | findstr /I hecate"
      ssh winlap "cmd /c dir D:\hecate-logs\sub.log"   # 看日志还在不在增长
#>
param(
    [string]$AppPath = '',
    [string]$Room = '',
    [string]$Bootstrap = '',
    [int]$DhtPort = 0,
    [string]$LogFile = '',
    [ValidateSet('pub', 'viewer')][string]$Mode = 'pub',
    [int]$VerifySeconds = 12,
    [switch]$KillExisting,
    [switch]$Stop,
    [switch]$InSession,
    [switch]$Diag
)

$ErrorActionPreference = 'Stop'

function Resolve-AppPath {
    param([string]$Explicit)

    if ($Explicit) {
        if (-not (Test-Path -LiteralPath $Explicit)) { throw "找不到 hecate-app.exe：$Explicit" }
        return (Resolve-Path -LiteralPath $Explicit).Path
    }

    $root = Split-Path -Parent $PSScriptRoot
    $candidates = @(
        (Join-Path $PSScriptRoot 'win-unpacked\hecate-app.exe'),
        (Join-Path $root 'dist_electron\win-unpacked\hecate-app.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\hecate-app\hecate-app.exe')
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) { return (Resolve-Path -LiteralPath $c).Path }
    }
    throw '找不到 hecate-app.exe，请用 -AppPath 显式指定'
}

function Stop-Existing {
    $procs = @(Get-Process -Name 'hecate-app' -ErrorAction SilentlyContinue)
    if (-not $procs) {
        Write-Output '没有正在运行的 hecate-app 进程'
        return
    }
    foreach ($p in $procs) {
        try {
            $p.Kill()
            Write-Output "已结束 hecate-app pid=$($p.Id)"
        } catch {
            Write-Output "结束失败 pid=$($p.Id)：$($_.Exception.Message)"
        }
    }
}

# --- 只停止 ---
if ($Stop) {
    Stop-Existing
    exit 0
}

if ($KillExisting) { Stop-Existing; Start-Sleep -Seconds 1 }

if (-not $Room) { throw '缺少 -Room（两台机器要用同一个房间码）' }

$app = Resolve-AppPath -Explicit $AppPath
$appDir = Split-Path -Parent $app

# --- 组装要注入的环境变量 ---
$envs = [ordered]@{}
if ($Mode -eq 'pub') {
    $envs['HECATE_ROOM_ID'] = $Room
    $envs['HECATE_AUTO_BROADCAST'] = '1'
} else {
    $envs['HECATE_JOIN_ROOM_ID'] = $Room
}
if ($Bootstrap) { $envs['HECATE_DHT_BOOTSTRAP'] = $Bootstrap }
if ($DhtPort -gt 0) { $envs['HECATE_DHT_PORT'] = [string]$DhtPort }
if ($LogFile) { $envs['HECATE_LOG_FILE'] = $LogFile }
$envs['HECATE_DHT_FIREWALLED'] = '0'
if ($Diag) { $envs['HECATE_P2P_DIAG'] = '1' }

Write-Output "应用：$app"
Write-Output "模式：$Mode    房间：$Room"
Write-Output '注入的环境变量：'
foreach ($k in $envs.Keys) { Write-Output "  $k=$($envs[$k])" }

if ($InSession) {
    Write-Output ''
    Write-Output '【警告】-InSession：进程是当前 SSH 会话的子进程，SSH 一断应用就会被杀。'
    Write-Output '        只有需要看到窗口时才用；无人值守请去掉这个开关。'
    foreach ($k in $envs.Keys) { Set-Item -Path "Env:$k" -Value $envs[$k] }
    Start-Process -FilePath $app -WorkingDirectory $appDir
    Start-Sleep -Seconds $VerifySeconds
    $alive = @(Get-Process -Name 'hecate-app' -ErrorAction SilentlyContinue)
    if ($alive) { Write-Output "已启动：$($alive.Count) 个 hecate-app 进程在本会话存活" }
    else { Write-Output '启动失败：没有 hecate-app 进程存活' ; exit 1 }
    exit 0
}

# --- 脱离会话：WMI 创建进程（父进程是 WmiPrvSE，不随 SSH 会话销毁） ---
$setParts = @()
foreach ($k in $envs.Keys) { $setParts += ('set "{0}={1}"' -f $k, $envs[$k]) }
$cmd = 'cmd /c ' + ($setParts -join ' && ') + ' && "' + $app + '"'

Write-Output ''
Write-Output '启动命令：'
Write-Output "  $cmd"

$created = $null
$viaWmi = $true
try {
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create `
        -Arguments @{ CommandLine = $cmd; CurrentDirectory = $appDir }
} catch {
    $viaWmi = $false
    Write-Output "WMI 创建进程失败：$($_.Exception.Message)"
}

if ($viaWmi -and $created -and $created.ReturnValue -eq 0) {
    $procId = [int]$created.ProcessId
    Write-Output "已创建进程 pid=$procId（脱离 SSH 会话）"
} else {
    # 退路：普通 Start-Process。进程是当前会话的子进程，会话一断就死。
    Write-Output '【警告】无法用 WMI 创建进程，退回 Start-Process。'
    Write-Output '        进程会随 SSH 会话一起结束 —— 只能用于临时观察，不能用于跨机联调。'
    foreach ($k in $envs.Keys) { Set-Item -Path "Env:$k" -Value $envs[$k] }
    Start-Process -FilePath $app -WorkingDirectory $appDir
    Start-Sleep -Seconds 2
    $p = @(Get-Process -Name 'hecate-app' -ErrorAction SilentlyContinue)
    if (-not $p) { Write-Output '启动失败：没有 hecate-app 进程存活' ; exit 1 }
    $procId = $p[0].Id
}

# --- 同一条会话内的存活检查（只是快速反馈，不能替代跨会话验证） ---
Start-Sleep -Seconds $VerifySeconds
$alive = Get-Process -Id $procId -ErrorAction SilentlyContinue
if ($alive) {
    Write-Output "存活检查：pid=$procId 在 ${VerifySeconds}s 后仍在运行"
} else {
    Write-Output "存活检查：pid=$procId 已经不在了（${VerifySeconds}s 内退出）"
    if ($LogFile -and (Test-Path -LiteralPath $LogFile)) {
        Write-Output '--- 日志尾部 ---'
        Get-Content -LiteralPath $LogFile -Tail 10 | ForEach-Object { Write-Output "  $_" }
    }
    exit 1
}

if ($LogFile -and (Test-Path -LiteralPath $LogFile)) {
    Write-Output "日志：$LogFile（当前 $((Get-Item -LiteralPath $LogFile).Length) 字节）"
    Get-Content -LiteralPath $LogFile -Tail 3 | ForEach-Object { Write-Output "  $_" }
}

Write-Output ''
Write-Output '下一步（另开一条 SSH 验证会话结束后仍然存活）：'
Write-Output '  ssh <host> "cmd /c tasklist | findstr /I hecate"'
Write-Output '  ssh <host> "cmd /c dir <日志路径>"   # 日志还在增长 = 应用还活着'
