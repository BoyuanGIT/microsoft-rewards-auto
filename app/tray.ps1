# Microsoft Rewards 自动签到 —— 系统托盘
# 由 app/tray.js 启动，常驻任务栏通知区域
param(
  [int]$Port = 8787,
  [string]$Root = ''
)

$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

# 记录自身 pid：Node 侧靠它判断「托盘到底在不在」。
# 不能用「扫命令行里有没有 tray.ps1」的办法——扫描命令本身也含这串字符，
# 会把自己算成托盘，永远显示「已启动」。这里由托盘自己写，最不容易出错。
if (-not $Root) {
  $Root = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
}
$script:PidFile = Join-Path $Root 'data\tray.pid'
try {
  $dir = Split-Path -Parent $script:PidFile
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [System.IO.File]::WriteAllText($script:PidFile, [string]$PID)
} catch {}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:Base = "http://127.0.0.1:$Port"
$script:Status = $null

function Get-Status {
  try {
    return Invoke-RestMethod -Uri "$($script:Base)/api/status" -TimeoutSec 5
  } catch {
    return $null
  }
}

function Invoke-Api {
  param([string]$Path, [string]$Method = 'POST', [string]$Body = '{}')
  try {
    Invoke-RestMethod -Uri "$($script:Base)$Path" -Method $Method -ContentType 'application/json' -Body $Body -TimeoutSec 8 | Out-Null
    return $true
  } catch {
    return $false
  }
}

function Open-Console {
  Start-Process "http://127.0.0.1:$Port"
}

# ---------------- 托盘图标 ----------------
# 把结果写进状态文件：脚本里 ErrorActionPreference=SilentlyContinue，
# 图标建不出来时不会报错，进程照样常驻，表现就是「软件说托盘已启动，任务栏里没有」。
# 有了这个文件，Node 侧就能给出真实原因。
$script:StatusFile = Join-Path $Root 'data\tray-status.json'
function Write-TrayStatus([bool]$Ok, [string]$Message) {
  try {
    $o = @{ ok = $Ok; pid = $PID; message = $Message; at = (Get-Date).ToString('o') } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($script:StatusFile, $o)
  } catch {}
}

$notify = New-Object System.Windows.Forms.NotifyIcon
try {
  $notify.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon((Get-Process -Id $PID).Path)
} catch {
  try { $notify.Icon = [System.Drawing.SystemIcons]::Application } catch {}
}
$notify.Text = 'Microsoft Rewards 自动签到'
try { $notify.Visible = $true } catch {}
if (-not $notify -or -not $notify.Visible) {
  Write-TrayStatus $false '无法创建通知区域图标（NotifyIcon）'
  exit 1
}
Write-TrayStatus $true '图标已显示'

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$itemOpen = $menu.Items.Add('打开控制台')
$itemRun = $menu.Items.Add('立即执行一次')
$itemFill = $menu.Items.Add('立即补齐未完成账号')
$itemStop = $menu.Items.Add('停止当前执行')
$itemSep1 = $menu.Items.Add('-')
$itemToggle = $menu.Items.Add('关闭自动补跑')
$itemSep2 = $menu.Items.Add('-')
$itemQuit = $menu.Items.Add('退出程序')

$itemOpen.add_Click({ Open-Console })
$itemRun.add_Click({
  if (Invoke-Api -Path '/api/run') {
    $notify.ShowBalloonTip(2500, 'Rewards 自动签到', '已开始执行，正在自动搜索与处理任务…', 'Info')
  } else {
    $notify.ShowBalloonTip(2500, 'Rewards 自动签到', '启动失败，可能已有任务在执行。', 'Warning')
  }
})
$itemFill.add_Click({
  if (Invoke-Api -Path '/api/autopilot' -Body '{"action":"sweep"}') {
    $notify.ShowBalloonTip(2500, 'Rewards 后台自动完成', '已开始补齐今天没做完的账号（后台无窗口运行）。', 'Info')
  } else {
    $notify.ShowBalloonTip(2500, 'Rewards 后台自动完成', '启动失败：可能正在执行，或所有账号今天都已完成。', 'Warning')
  }
})
$itemStop.add_Click({
  # 与页面上的「停止」语义一致：停当前账号 + 叫停整批 + 自动补跑暂停 2 小时
  if (Invoke-Api -Path '/api/cancel') {
    $notify.ShowBalloonTip(2500, 'Rewards 自动签到', '已停止。后台自动补跑暂停 2 小时（手动补跑会立即恢复）。', 'Info')
  } else {
    $notify.ShowBalloonTip(2500, 'Rewards 自动签到', '停止请求已发出，但当前可能并没有任务在跑。', 'Warning')
  }
})
$itemToggle.add_Click({
  $ap = if ($script:Status) { $script:Status.autopilot } else { $null }
  $enabled = -not ($ap -and $ap.enabled -eq $false)
  $body = if ($enabled) { '{"enabled":false}' } else { '{"enabled":true}' }
  if (Invoke-Api -Path '/api/autopilot' -Body $body) {
    $script:Status = Get-Status
    if ($null -eq $script:Status -or -not $script:Status.ok) { return }
    $d = $script:Status.data
    $itemToggle.Text = if ($d.autopilot.enabled -eq $false) { '开启自动补跑' } else { '关闭自动补跑' }
    if ($d.autopilot.enabled -eq $false) { $notify.Text = 'Rewards · 自动补跑已关闭' }
  }
})
$itemQuit.add_Click({
  Invoke-Api -Path '/api/tray' -Body '{"action":"quit"}' | Out-Null
  $notify.Visible = $false
  $notify.Dispose()
  try { Remove-Item -LiteralPath $script:PidFile -Force } catch {}
  [System.Windows.Forms.Application]::Exit()
  [Environment]::Exit(0)
})
$notify.ContextMenuStrip = $menu
$notify.add_MouseDoubleClick({ Open-Console })

# ---------------- 状态轮询 ----------------
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 15000
$timer.add_Tick({
  $s = Get-Status
  if ($null -eq $s -or -not $s.ok) {
    $notify.Text = 'Rewards 自动签到（未连接）'
    return
  }
  $script:Status = $s.data
  $d = $s.data
  # 以前这里读的是 $d.account（单个账号），接口返回的其实是 $d.accounts（数组），
  # 于是提示永远是「未登录」、积分永远是 ?。改成看数组汇总。
  $accts = @($d.accounts)
  $done = @($accts | Where-Object { $_.today -and $_.today.complete }).Count
  $apOff = $d.autopilot -and $d.autopilot.enabled -eq $false
  $state = if ($d.running) { '执行中' } elseif ($apOff) { '自动补跑关闭' } elseif ($d.autopilot -and $d.autopilot.holdMinutesLeft -gt 0) { '已暂停' } else { '待命' }
  $itemToggle.Text = if ($apOff) { '开启自动补跑' } else { '关闭自动补跑' }
  # 通知区域文本上限 63 字符
  $notify.Text = "Rewards · $state · $done/$($accts.Count) 完成"
})
$timer.Start()

# 首次连接提示
$first = Get-Status
if ($null -eq $first -or -not $first.ok) {
  $notify.ShowBalloonTip(3000, 'Rewards 自动签到', '托盘已启动，但未连接到主程序。', 'Warning')
} else {
  $accts = @($first.data.accounts)
  $done = @($accts | Where-Object { $_.today -and $_.today.complete }).Count
  $notify.ShowBalloonTip(3000, 'Rewards 自动签到已就绪', "后台已就绪，今天已完成 $done/$($accts.Count) 个账号。", 'Info')
}

[System.Windows.Forms.Application]::Run()
