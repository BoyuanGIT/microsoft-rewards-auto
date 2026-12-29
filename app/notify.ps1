# Microsoft Rewards - desktop notification (balloon tip)
# Called from app/notify.js. Kept ASCII-only on purpose: PowerShell 5.1 reads a
# .ps1 without BOM as ANSI, so any non-ASCII text here would turn into mojibake.
# The actual title / message are passed in a UTF-8 json file and read explicitly.
param(
  [Parameter(Mandatory = $true)][string]$Data
)

$ErrorActionPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$raw = [System.IO.File]::ReadAllText($Data, [System.Text.Encoding]::UTF8)
$o = $raw | ConvertFrom-Json

$title = [string]$o.title
$message = [string]$o.message
if (-not $title) { $title = 'Microsoft Rewards' }
if (-not $message) { exit 0 }

$icon = [System.Windows.Forms.ToolTipIcon]::Info
$sysIcon = [System.Drawing.SystemIcons]::Information
switch ([string]$o.level) {
  'error' { $icon = [System.Windows.Forms.ToolTipIcon]::Error; $sysIcon = [System.Drawing.SystemIcons]::Error }
  'warn'  { $icon = [System.Windows.Forms.ToolTipIcon]::Warning; $sysIcon = [System.Drawing.SystemIcons]::Warning }
}

# NotifyIcon tooltip text is capped at 63 chars; we only need a short app name.
$ni = New-Object System.Windows.Forms.NotifyIcon
try { $ni.Icon = $sysIcon } catch {}
try { $ni.Text = 'Microsoft Rewards' } catch {}
try { $ni.Visible = $true } catch {}

# The balloon disappears by itself after ~9s. Keep the NotifyIcon alive until
# then -- disposing it early cancels the balloon and the user sees nothing.
try { $ni.ShowBalloonTip(9000, $title, $message, $icon) } catch {}
Start-Sleep -Seconds 10
try { $ni.Visible = $false } catch {}
try { $ni.Dispose() } catch {}
