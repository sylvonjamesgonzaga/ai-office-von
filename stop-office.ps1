# Stops the AI Office building (port 3335). OmniRoute and Claude Office keep
# running, since other tools use them; add -All to stop those too.
param([switch]$All)
$ports = if ($All) { 3335, 3334, 20128 } else { 3335 }
foreach ($port in $ports) {
  Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue; "stopped port $port (pid $($_.OwningProcess))" }
}
