# start.ps1 - one command to bring up the whole burpclone stack.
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
#   .\start.ps1 -Force              # kill whatever occupies the ports first
#
# Ctrl+C stops everything it started. Logs go to .tmp\.

param(
	[int]$ProxyPort = 8080,
	[int]$ApiPort = 8081,
	[int]$UiPort = 5175,
	[string]$Db = "data/proxy.sqlite",
	[switch]$Lab,
	[switch]$NoUI,
	[switch]$NoOpen,
	# kill processes holding the ports instead of failing
	[switch]$Force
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

# Returns the pid(s) listening on a port, or nothing.
function Get-PortOwners([int]$Port) {
	Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue |
		Select-Object -ExpandProperty OwningProcess -Unique
}

function Show-PortHolders([int[]]$Ports) {
	foreach ($port in $Ports) {
		foreach ($ownerPid in Get-PortOwners $port) {
			$proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
			$cmd = (Get-CimInstance Win32_Process -Filter "ProcessId = $ownerPid" -ErrorAction SilentlyContinue).CommandLine
			Write-Host "  port $port <- pid $ownerPid ($($proc.ProcessName))" -ForegroundColor Yellow
			if ($cmd) { Write-Host "    $cmd" -ForegroundColor DarkGray }
		}
	}
}

try {
	# 0. port pre-flight: an engine that dies with EADDRINUSE fails silently
	#    (hidden window), so name the blocker before starting anything
	$ports = @($ProxyPort, $ApiPort)
	if (-not $NoUI) { $ports += $UiPort }
	$holders = @($ports | ForEach-Object { Get-PortOwners $_ } | Select-Object -Unique)
	if ($holders.Count -gt 0) {
		if ($Force) {
			Write-Host "[start] -Force: killing processes on ports $($ports -join ', ')" -ForegroundColor Cyan
			foreach ($ownerPid in $holders) {
				cmd /c "taskkill /PID $ownerPid /T /F" 2>$null | Out-Null
			}
			Start-Sleep -Seconds 1
			$holders = @($ports | ForEach-Object { Get-PortOwners $_ } | Select-Object -Unique)
			if ($holders.Count -gt 0) {
				Write-Host "[start] ports still occupied after -Force:" -ForegroundColor Red
				Show-PortHolders $ports
				Stop-Started
				exit 1
			}
		} else {
			Write-Host "[start] ports already in use:" -ForegroundColor Red
			Show-PortHolders $ports
			Write-Host ""
			Write-Host "  another engine/UI is probably running (it serves the same DB)." -ForegroundColor Yellow
			Write-Host "  stop it first, or re-run with -Force to kill the listeners." -ForegroundColor Yellow
			exit 1
		}
	}

	# optional labs: the engine and UI do not depend on them, but the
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

	# Vite reads this file when it starts. Wait for the record owned by this
	# process so an old runtime file cannot pair the UI with stale credentials.
	$runtimePath = Join-Path $root "data/runtime/api-$ApiPort.json"
	$runtime = $null
	$runtimeDeadline = (Get-Date).AddSeconds(30)
	while ((Get-Date) -lt $runtimeDeadline -and $null -eq $runtime) {
		try {
			$candidate = Get-Content $runtimePath -Raw -ErrorAction Stop | ConvertFrom-Json
			if ($candidate.pid -eq $engine.Id) { $runtime = $candidate }
		} catch {
			# not written yet (or an atomic rename is in progress)
		}
		if ($null -eq $runtime) {
			if ($engine.HasExited) { break }
			Start-Sleep -Milliseconds 250
		}
	}

	# 2. UI: vite dev server (via cmd so taskkill /T can take the tree down)
	if (-not $NoUI -and $null -ne $runtime) {
		Write-Host "[start] ui: vite dev (waiting for the port)..." -ForegroundColor Cyan
		$ui = Start-Process -FilePath "cmd.exe" `
			-ArgumentList "/c", "pnpm -C ui dev > `"$uiLog`" 2>&1" `
			-WorkingDirectory $root `
			-WindowStyle Hidden -PassThru
		$started += $ui
	}

	# 3. wait for the API to answer (engine warm-up: CA + DB migrations)
	$deadline = (Get-Date).AddSeconds(30)
	$apiUp = $false
	$apiHeaders = if ($null -ne $runtime) {
		@{ Authorization = "Bearer $($runtime.credential)" }
	} else {
		@{}
	}
	while ((Get-Date) -lt $deadline -and $null -ne $runtime) {
		try {
			$null = Invoke-WebRequest -UseBasicParsing -Headers $apiHeaders `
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

	# 4. wait for the UI and read the ACTUAL port from the vite log - vite
	#    silently moves to 5176/5177 when the configured port is taken
	$uiUp = $false
	$uiActual = $UiPort
	if (-not $NoUI -and $null -ne $runtime) {
		$deadline = (Get-Date).AddSeconds(30)
		while ((Get-Date) -lt $deadline) {
			# vite prints "Local:   http://localhost:5175/"
			$m = Select-String -Path $uiLog -Pattern "localhost:(\d+)" -ErrorAction SilentlyContinue |
				Select-Object -Last 1
			if ($m) { $uiActual = $m.Matches[0].Groups[1].Value }
			try {
				$null = Invoke-WebRequest -UseBasicParsing `
					-Uri "http://localhost:$uiActual/" -TimeoutSec 2
				$uiUp = $true
				break
			} catch {
				Start-Sleep -Milliseconds 500
			}
		}
		if ($uiUp) {
			Write-Host "[start] ui is up on :$uiActual" -ForegroundColor Green
		} else {
			Write-Warning "ui did not answer within 30s - check $uiLog"
		}
	}

	if ($apiUp) {
		# print the scope: the managed browser hard-blocks out-of-scope
		# navigations (ADR-9), so a missing lab host here IS the "is blocked"
		# page users see - surface it instead of letting them guess
		try {
			$scope = Invoke-RestMethod -Headers $apiHeaders `
				-Uri "http://127.0.0.1:$ApiPort/v1/scope" -TimeoutSec 3
			$includes = @($scope.rules | Where-Object { $_.kind -eq "include" -and $_.enabled -eq 1 })
			if ($includes.Count -eq 0) {
				Write-Host "  scope   : (empty - the browser can navigate anywhere, traffic is just flagged)" -ForegroundColor DarkCyan
			} else {
				Write-Host "  scope   : browser may only navigate to:" -ForegroundColor DarkCyan
				foreach ($r in $includes) {
					Write-Host "            $($r.host_regex)" -ForegroundColor DarkCyan
				}
				Write-Host "            (other hosts show 'is blocked' - add them under Project -> Scope)" -ForegroundColor DarkGray
			}
		} catch {
			# scope read is informational only
		}
	}

	if ($apiUp -and $uiUp -and -not $NoOpen) {
		$bootstrap = [uri]::EscapeDataString($runtime.bootstrapSecret)
		Start-Process "http://localhost:$uiActual/#bootstrap=$bootstrap"
	}

	Write-Host ""
	Write-Host "  proxy   : http://127.0.0.1:$ProxyPort" -ForegroundColor Yellow
	Write-Host "  api     : http://127.0.0.1:$ApiPort" -ForegroundColor Yellow
	if ($uiUp) {
		Write-Host "  ui      : http://localhost:$uiActual" -ForegroundColor Yellow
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
