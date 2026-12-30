<#
.SYNOPSIS
    把 Chromium 解不了的音轨（AC-3 / E-AC-3 / DTS / TrueHD 等）转成 AAC 立体声。

.DESCRIPTION
    hecate 的播放链路用的是 Chromium 的解码器。**这个 Electron 版本没有 AC-3
    (Dolby Digital) 解码器** —— 音轨解不出来时，元素压根不产生音频轨，
    直播流是数字静音（实测 −91 dB），观众端也一点声音都没有。

    本脚本扫一个目录，把「音轨不可解码」的视频转一份 AAC 立体声版本：
    视频**不重编码**（-c:v copy），只重编音轨，所以很快、画质无损。

    输出默认写到 <目录>-aac 下（**不写回原目录**：原目录里同时存在两份时，
    轮播会把没声音的那份也排进播放列表）。

.EXAMPLE
    powershell -NoProfile -File scripts\fix-audio-codec.ps1 -Dir 'S:\share\某电影目录'
    powershell -NoProfile -File scripts\fix-audio-codec.ps1 -Dir 'S:\share\Movies' -Recurse
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Dir,
    [string]$OutDir = '',
    [switch]$Recurse,
    [string]$Bitrate = '192k',
    # ffmpeg / ffprobe 的位置：优先用 PATH 上的，其次用本机常见安装位置
    [string]$Ffmpeg = ''
)

$ErrorActionPreference = 'Stop'

function Resolve-Bin([string]$name, [string]$fallback) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    if ($fallback -and (Test-Path $fallback)) { return $fallback }
    throw "$name 找不到：请安装 ffmpeg，或用 -Ffmpeg 指定 bin 目录"
}

$bin = if ($Ffmpeg) { $Ffmpeg } else { 'S:\win-apps\ffmpeg-5.1\bin' }
$ffmpeg = Resolve-Bin 'ffmpeg' (Join-Path $bin 'ffmpeg.exe')
$ffprobe = Resolve-Bin 'ffprobe' (Join-Path $bin 'ffprobe.exe')

# Chromium 解不了的音轨编码 → 一定要转
$bad = @('ac3', 'eac3', 'dts', 'truehd', 'mlp', 'pcm_s24', 'pcm_s32', 'pcm_f32', 'pcm_f64', 'vorbis')

if (-not (Test-Path $Dir)) { throw "目录不存在：$Dir" }
$dirFull = (Resolve-Path $Dir).Path
if (-not $OutDir) { $OutDir = $dirFull.TrimEnd('\') + '-aac' }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$outFull = (Resolve-Path $OutDir).Path

$exts = @('.mkv', '.mp4', '.m4v', '.mov', '.ts', '.m2ts', '.webm', '.avi', '.flv', '.wmv')
$files = Get-ChildItem -Path $dirFull -File -Recurse:$Recurse |
    Where-Object { $exts -contains $_.Extension.ToLower() }

if (-not $files) { Write-Host "目录里没有视频文件：$dirFull"; exit 0 }

Write-Host "扫描 $($files.Count) 个文件…"
$converted = 0
$skipped = 0
$failed = 0

foreach ($f in $files) {
    # 只看第一条音轨
    $json = & $ffprobe -v error -select_streams a:0 -show_entries 'stream=codec_name,channels' -of json $f.FullName 2>$null
    if (-not $json) { $skipped++; continue }
    $codec = ''
    try {
        $parsed = $json | ConvertFrom-Json
        if ($parsed.streams -and $parsed.streams.Count -gt 0) { $codec = [string]$parsed.streams[0].codec_name }
    } catch { $codec = '' }
    if (-not $codec) { $skipped++; continue }

    if ($bad -notcontains $codec.ToLower()) {
        Write-Host ("  跳过（{0} 可解码）：{1}" -f $codec, $f.Name)
        $skipped++
        continue
    }

    $out = Join-Path $outFull $f.Name
    if (Test-Path $out) { $out = Join-Path $outFull ($f.BaseName + '.aac2ch' + $f.Extension) }
    Write-Host ("  转码（{0} → AAC 立体声）：{1}" -f $codec, $f.Name)

    # 视频不重编码；只取第一条视频轨（跳过 MKV 里的封面图 mjpeg）和第一条音轨
    & $ffmpeg -y -v error -i $f.FullName -map 0:v:0 -map 0:a:0 -c:v copy -c:a aac -ac 2 -b:a $Bitrate $out
    if ($LASTEXITCODE -ne 0) {
        Write-Warning ("  转码失败：{0}" -f $f.FullName)
        $failed++
        continue
    }
    $converted++
    Write-Host ("  完成 → {0}" -f $out)
}

Write-Host ""
Write-Host ("完成：转码 {0} 个，跳过 {1} 个，失败 {2} 个" -f $converted, $skipped, $failed)
Write-Host ("输出目录：{0}" -f $outFull)
Write-Host "把 hecate 的轮播目录指到这个输出目录就行。"
