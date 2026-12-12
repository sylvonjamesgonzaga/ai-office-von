# AI Office launcher: starts what the office needs (if it is not running yet)
# and opens the building in its own app window.
#   OmniRoute      http://localhost:20128   free AI models for the workers
#   Claude Office  http://127.0.0.1:3334    optional mirror of the runs
#   AI Office      http://127.0.0.1:3335    the building (node company.mjs)
# Logs go to .\logs. Stop everything with stop-office.ps1.

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$logs = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$url = 'http://127.0.0.1:3335/'

function Test-Port([int]$port) { [bool](Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) }
function Wait-Port([int]$port, [int]$seconds) {
  for ($i = 0; $i -lt $seconds * 2; $i++) { if (Test-Port $port) { return $true }; Start-Sleep -Milliseconds 500 }
  return $false
}
function Write-Log([string]$text) { Add-Content -Path (Join-Path $logs 'launcher.log') -Value "$(Get-Date -Format s) $text" }

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$npmBin = Join-Path $env:APPDATA 'npm'

# 1. OmniRoute (free models for the workers)
if (-not (Test-Port 20128)) {
  $omni = Join-Path $npmBin 'node_modules\omniroute\bin\omniroute.mjs'
  if (Test-Path $omni) {
    Write-Log 'starting OmniRoute'
    Start-Process -FilePath $node -ArgumentList "`"$omni`"", 'serve', '--daemon', '--no-open', '--no-tray' -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $logs 'omniroute.log') -RedirectStandardError (Join-Path $logs 'omniroute.err.log')
  } else { Write-Log 'OmniRoute is not installed; workers will fail' }
}

# 2. Claude Office (optional: shows the runs in the original Claude Office too)
if (-not (Test-Port 3334)) {
  $ao = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'npm-cache\_npx') -Filter 'agent-office.mjs' -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -like '*@w17ant\agent-office\cli\*' } | Select-Object -First 1
  if ($ao) {
    Write-Log 'starting Claude Office'
    Start-Process -FilePath $node -ArgumentList "`"$($ao.FullName)`"", 'start', '--detach', '--no-open' -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $logs 'claude-office.log') -RedirectStandardError (Join-Path $logs 'claude-office.err.log')
  }
}

# 3. The AI Office building
if (-not (Test-Port 3335)) {
  Write-Log 'starting AI Office'
  Start-Process -FilePath $node -ArgumentList 'company.mjs' -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logs 'office.log') -RedirectStandardError (Join-Path $logs 'office.err.log')
  if (-not (Wait-Port 3335 30)) { Write-Log 'AI Office did not start; see logs\office.err.log' }
}

# 4. Open it as an app window (Edge app mode), or in the default browser
$edge = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($edge) { Start-Process -FilePath $edge -ArgumentList "--app=$url", '--window-size=1600,950' }
else { Start-Process $url }
