# WaBridge helper:  powershell -ExecutionPolicy Bypass -File windows\manage.ps1 <command>
#   stop     stop everything (your data is kept)
#   start    start again after a stop
#   logs     follow the logs of both containers (Ctrl+C to exit)
#   status   show container status
#   update   pull the newest WhatsApp engine image you pinned in .env and rebuild WaBridge
#   backup   save WaBridge + engine data into .\backups\ (includes WhatsApp logins - keep it private)
#   test     run the end-to-end smoke test inside the WaBridge container
param([Parameter(Position = 0)][string]$Command = 'status')
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

switch ($Command) {
  'stop'   { docker compose stop }
  'start'  { docker compose up -d --remove-orphans; Start-Process 'http://localhost:8080' }
  'logs'   { docker compose logs -f --tail 100 }
  'status' { docker compose ps }
  'update' { docker compose pull engine; docker compose up -d --build --remove-orphans }
  'backup' {
    New-Item -ItemType Directory -Force -Path backups | Out-Null
    $stamp = Get-Date -Format 'yyyyMMdd-HHmm'
    $dest = (Resolve-Path backups).Path
    # --volumes-from reads each container's own data folder, whatever its Docker volume is called.
    docker run --rm --volumes-from wabridge -v "${dest}:/backup" alpine tar czf "/backup/wabridge-$stamp.tgz" -C /app/data .
    docker run --rm --volumes-from wabridge-engine -v "${dest}:/backup" alpine tar czf "/backup/engine-$stamp.tgz" -C /app/data .
    Write-Host "Saved to $dest" -ForegroundColor Green
  }
  'test' {
    $email = Read-Host 'Super admin email'
    $pass = Read-Host 'Super admin password' -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($pass))
    docker compose exec -u node -e WB_EMAIL=$email -e WB_PASSWORD=$plain wabridge node --disable-warning=ExperimentalWarning scripts/smoke-test.mjs
  }
  default { Write-Host 'Commands: stop | start | logs | status | update | backup | test' }
}
