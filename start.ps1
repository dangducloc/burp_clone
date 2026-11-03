# start.ps1 — one command to bring up the whole burpclone stack.
#
# Starts:
#   1. the engine (bc serve): MITM proxy :8080 + REST/WS API :8081
#   2. the UI (vite dev)   : http://localhost:5175  (proxies /v1 -> :8081)
#   3. optionally the lab containers (Juice Shop :3000, DVWA :4280) with -Lab
#
# Usage:
#   .\start.ps1                     # engine + UI, opens the browser
#   .\start.ps1 -Lab                # also start the docker labs
#   .\start.ps1 -NoUI               # engine only (headless use, MCP, CLI)
#   .\start.ps1 -ProxyPort 8090 -ApiPort 8091
#   .\start.ps1 -Db data/test.sqlite
#
# Ctrl+C stops everything it started. Logs go to .tmp\.

param(
	[int]$ProxyPort = 8080,
	[int]$ApiPort = 8081,
	[string]$Db = "data/proxy.sqlite",
	[switch]$Lab,
	[switch]$NoUI,
	[switch]$NoOpen
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
if (-not $root) { $root = (Get-Location).Path }

# logs land in .tmp\ (git-ignored)
$logDir = Join-Path $root ".tmp"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$engineLog = Join-Path $logDir "engine-$stamp.log"
$engineErr = Join-Path $logDir "engine-$stamp.err.log"
$uiLog = Join-Path $logDir "ui-$stamp.log"

$started = @()

function Stop-Started {
	foreach ($p in $started) {
		if ($p -and -not $p.HasExited) {
			# /T kills the whole child tree (pnpm -> node -> vite)
			cmd /c "taskkill /PID $($p.Id) /T /F" 2>$null | Out-Null
		}
	}
}

try {
	# optional labs first: the engine and UI do not depend on them, but the
	# user asked for them explicitly, so surface failures early
	if ($Lab) {
		Write-Host "[start] labs (docker compose up)..." -ForegroundColor Cyan
		Push-Location $root
		& pnpm.cmd lab:up 2>&1 | ForEach-Object { Write-Host "  $_" }
		Pop-Location
		if ($LASTEXITCODE -ne 0) {
			Write-Warning "lab:up failed (is docker running?) - continuing without labs"
		}
	}

	# 1. engine: node engine/bin/bc.js serve (no pnpm wrapper -> a clean PID)
	Write-Host "[start] engine: proxy :$ProxyPort  api :$ApiPort  db $Db" -ForegroundColor Cyan
	$engine = Start-Process -FilePath "node" `
		-ArgumentList @("engine/bin/bc.js", "serve",
			"--proxy-port", "$ProxyPort", "--api-port", "$ApiPort", "--db", $Db) `
		-WorkingDirectory $root `
		-WindowStyle Hidden -PassThru `
		-RedirectStandardOutput $engineLog -RedirectStandardError $engineErr
	$started += $engine

	# 2. UI: vite dev server (via cmd so taskkill /T can take the tree down)
	if (-not $NoUI) {
		Write-Host "[start] ui: http://localhost:5175" -ForegroundColor Cyan
		$ui = Start-Process -FilePath "cmd.exe" `
			-ArgumentList "/c", "pnpm -C ui dev > `"$uiLog`" 2>&1" `
			-WorkingDirectory $root `
			-WindowStyle Hidden -PassThru
		$started += $ui
	}

	# 3. wait for the API to answer (engine warm-up: CA + DB migrations)
	$deadline = (Get-Date).AddSeconds(30)
	$apiUp = $false
	while ((Get-Date) -lt $deadline) {
		try {
			$null = Invoke-WebRequest -UseBasicParsing `
				-Uri "http://127.0.0.1:$ApiPort/v1/flows?limit=1" -TimeoutSec 2
			$apiUp = $true
			break
		} catch {
			if ($engine.HasExited) { break }
			Start-Sleep -Milliseconds 500
		}
	}

	if ($apiUp) {
		Write-Host "[start] engine is up (api answered)" -ForegroundColor Green
	} elseif ($engine.HasExited) {
		Write-Host "[start] ENGINE EXITED - last log lines:" -ForegroundColor Red
		Get-Content $engineErr -ErrorAction SilentlyContinue | Select-Object -Last 10
		Get-Content $engineLog -ErrorAction SilentlyContinue | Select-Object -Last 10
		Stop-Started
		exit 1
	} else {
		Write-Warning "engine did not answer within 30s - check $engineLog"
	}

	if ($apiUp -and -not $NoUI -and -not $NoOpen) {
		Start-Process "http://localhost:5175"
	}

	Write-Host ""
	Write-Host "  proxy   : http://127.0.0.1:$ProxyPort" -ForegroundColor Yellow
	Write-Host "  api     : http://127.0.0.1:$ApiPort" -ForegroundColor Yellow
	if (-not $NoUI) {
		Write-Host "  ui      : http://localhost:5175" -ForegroundColor Yellow
	}
	if ($Lab) {
		Write-Host "  labs    : Juice Shop http://localhost:3000 - DVWA http://localhost:4280" -ForegroundColor Yellow
	}
	Write-Host "  logs    : $logDir" -ForegroundColor DarkGray
	Write-Host ""
	Write-Host "Ctrl+C to stop everything." -ForegroundColor Gray

	# park here so Ctrl+C reaches the cleanup; also react to the engine dying
	while (-not $engine.HasExited) {
		Start-Sleep -Seconds 1
	}
	Write-Host "[start] engine exited." -ForegroundColor Gray
} finally {
	Stop-Started
}
