param(
  [string]$Text = "",
  [int]$Delay = 1200,
  [string]$Profile = ""
)

# Sends keystrokes to whatever window currently has focus.
# When -Profile is given, first brings the Edge window using that profile to the
# foreground: a window launched by a background process does NOT take focus on
# Windows, and the keys would land in whatever app the user is looking at.
# ASCII-only on purpose: PowerShell 5.1 reads scripts as ANSI.
$ws = New-Object -ComObject WScript.Shell

if ($Profile -ne "") {
  $procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like "*$Profile*" }
  foreach ($p in $procs) {
    $np = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
    if ($np -and $np.MainWindowHandle -ne 0) {
      $ws.AppActivate([int]$p.ProcessId) | Out-Null
      Start-Sleep -Milliseconds 400
      break
    }
  }
}

if ($Text -ne "") {
  $ws.SendKeys($Text)
  Start-Sleep -Milliseconds $Delay
}
$ws.SendKeys("{ENTER}")
"ok"
