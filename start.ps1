# start.ps1 - start the BurpClone stack, or attach the UI to a running engine.
#
# Starts:
#   1. the engine (bc serve): MITM proxy :8080 + REST/WS API :8081,
#      unless both ports already have a running engine
#   2. the UI (vite dev)   : http://localhost:5175  (proxies /v1 -> :8081)
#   3. optionally the lab containers (Juice Shop :3000, DVWA :4280) with -Lab
#
# Usage:
#   .\start.ps1                     # engine + UI, opens the browser
#   .\start.ps1 -Lab                # also start the docker labs
#   .\start.ps1 -NoUI               # engine only (headless use, MCP, CLI)
#   .\start.ps1 -ProxyPort 8090 -ApiPort 8091 -OastPort 8095
#   .\start.ps1 -Db data/test.sqlite
#   .\start.ps1 -Force              # kill whatever occupies the ports first
#
# -Db picks the project database the UI loads. When an engine is already
# running, -Db must match the db that engine serves (checked against the
# runtime record's dbPath) — a mismatch fails fast instead of silently
# opening the UI on the wrong project. Use -Force to restart the engine on
# the requested db, or different -ProxyPort/-ApiPort to run both.
#
# Ctrl+C stops everything it started. Logs go to .tmp\.

param(
	[int]$ProxyPort = 8080,
	[int]$ApiPort = 8081,
	[int]$OastPort = 8085,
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
$engine = $null
$ui = $null
$engineStarted = $false
$reuseEngine = $false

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
	# 0. Port pre-flight. Proxy and API share one engine process: reuse it only
	#    when both are present; a half-running stack is ambiguous and fails fast.
	$proxyHolders = @(Get-PortOwners $ProxyPort)
	$apiHolders = @(Get-PortOwners $ApiPort)
	$oastHolders = @(Get-PortOwners $OastPort)
	$uiHolders = @()
	if (-not $NoUI) { $uiHolders = @(Get-PortOwners $UiPort) }
	$ports = @($ProxyPort, $ApiPort, $OastPort)
	if (-not $NoUI) { $ports += $UiPort }
	if ($Force) {
		$holders = @($proxyHolders + $apiHolders + $oastHolders + $uiHolders | Select-Object -Unique)
		if ($holders.Count -gt 0) {
			Write-Host "[start] -Force: killing processes on ports $($ports -join ', ')" -ForegroundColor Cyan
			foreach ($ownerPid in $holders) {
				cmd /c "taskkill /PID $ownerPid /T /F" 2>$null | Out-Null
			}
			Start-Sleep -Seconds 1
			$holders = @($ports | ForEach-Object { Get-PortOwners $_ } | Select-Object -Unique)
			if ($holders.Count -gt 0) {
				Write-Host "[start] ports still occupied after -Force:" -ForegroundColor Red
				Show-PortHolders $ports
				exit 1
			}
		}
		$proxyHolders = @()
		$apiHolders = @()
		$oastHolders = @()
		$uiHolders = @()
	} else {
		if (($proxyHolders.Count -eq 0) -xor ($apiHolders.Count -eq 0)) {
			Write-Host "[start] only one of proxy/API is running; cannot reuse a partial engine:" -ForegroundColor Red
			Show-PortHolders @($ProxyPort, $ApiPort)
			Write-Host "  stop the listener, or re-run with -Force to start a clean stack." -ForegroundColor Yellow
			exit 1
		}
		if ($proxyHolders.Count -eq 0 -and $oastHolders.Count -gt 0) {
			Write-Host "[start] OAST port $OastPort is already in use:" -ForegroundColor Red
			Show-PortHolders @($OastPort)
			Write-Host "  choose -OastPort, stop the listener, or use -Force." -ForegroundColor Yellow
			exit 1
		}
		if ($uiHolders.Count -gt 0) {
			Write-Host "[start] UI port $UiPort is already in use:" -ForegroundColor Red
			Show-PortHolders @($UiPort)
			Write-Host "  stop it, choose -UiPort, or use -Force." -ForegroundColor Yellow
			exit 1
		}
	}
	$reuseEngine = -not $Force -and $proxyHolders.Count -gt 0 -and $apiHolders.Count -gt 0
	if ($reuseEngine) {
		Write-Host "[start] proxy + API already running; reusing engine and starting UI only" -ForegroundColor Cyan
	}

	# optional labs: the engine and UI do not depend on them, but the
	# user asked for them explicitly, so surface failures early
	if ($Lab) {
		Write-Host "[start] labs (docker compose up)..." -ForegroundColor Cyan
		Push-Location $root
		# via cmd: docker compose writes progress on stderr, and under
		# ErrorActionPreference=Stop PowerShell 5.1 turns 2>&1 stderr lines
		# into terminating errors — cmd folds them into plain stdout text
		& cmd.exe /c "pnpm lab:up 2>&1" | ForEach-Object { Write-Host "  $_" }
		Pop-Location
		if ($LASTEXITCODE -ne 0) {
			Write-Warning "lab:up failed (is docker running?) - continuing without labs"
		}
	}

	# 1. engine: start only when proxy + API are both absent.
	if (-not $reuseEngine) {
		Write-Host "[start] engine: proxy :$ProxyPort  api :$ApiPort  db $Db" -ForegroundColor Cyan
		$engine = Start-Process -FilePath "node" `
			-ArgumentList @("engine/bin/bc.js", "serve",
				"--proxy-port", "$ProxyPort", "--api-port", "$ApiPort",
				"--oast-port", "$OastPort", "--db", $Db) `
			-WorkingDirectory $root `
			-WindowStyle Hidden -PassThru `
			-RedirectStandardOutput $engineLog -RedirectStandardError $engineErr
		$started += $engine
		$engineStarted = $true
	}

	# Vite reads this file when it starts. For a new engine, wait for its own
	# record; for reuse, require the record to belong to the current API listener
	# so a stale runtime file cannot pair the UI with another process.
	$runtimePath = Join-Path $root "data/runtime/api-$ApiPort.json"
	$runtime = $null
	$runtimeDeadline = (Get-Date).AddSeconds($(if ($reuseEngine) { 5 } else { 30 }))
	while ((Get-Date) -lt $runtimeDeadline -and $null -eq $runtime) {
		try {
			$candidate = Get-Content $runtimePath -Raw -ErrorAction Stop | ConvertFrom-Json
			if ($reuseEngine) {
				if ($candidate.pid -in $apiHolders) { $runtime = $candidate }
			} elseif ($candidate.pid -eq $engine.Id) {
				$runtime = $candidate
			}
		} catch {
			# not written yet (or an atomic rename is in progress)
		}
		if ($null -eq $runtime) {
			if ($engineStarted -and $engine.HasExited) { break }
			Start-Sleep -Milliseconds 250
		}
	}
	if ($null -eq $runtime) {
		if ($reuseEngine) {
			Write-Host "[start] cannot reuse API: missing/stale runtime credentials at $runtimePath" -ForegroundColor Red
			Write-Host "  stop the existing engine and start a new one, or use -Force." -ForegroundColor Yellow
			exit 1
		}
		Write-Warning "engine runtime was not written - check $engineErr"
	}

	# The UI loads one project: the db the serving engine actually has. When
	# reusing an engine, -Db must match its runtime dbPath or the UI would
	# silently open on the wrong project.
	$dbFull = if ([System.IO.Path]::IsPathRooted($Db)) { $Db } else { Join-Path $root $Db }
	$effectiveDb = [System.IO.Path]::GetFullPath($dbFull).TrimEnd('\')
	if ($reuseEngine -and $null -ne $runtime) {
		if ($runtime.dbPath) {
			$serving = ([string]$runtime.dbPath).TrimEnd('\')
			if ($serving -ne $effectiveDb) {
				Write-Host "[start] db mismatch: the running engine serves $serving" -ForegroundColor Red
				Write-Host "  but -Db points at $Db. The UI would load the wrong project. Either:" -ForegroundColor Red
				Write-Host "  - drop -Db to open the UI on the engine's current db" -ForegroundColor Yellow
				Write-Host "  - or -Force to restart the engine on $Db" -ForegroundColor Yellow
				Write-Host "  - or pass different -ProxyPort/-ApiPort to run both engines" -ForegroundColor Yellow
				exit 1
			}
		} else {
			Write-Host "[start] runtime record has no dbPath (older engine); cannot verify the db - continuing" -ForegroundColor Yellow
		}
	}

	# MCP follows this stack: record the engine the UI attached to (pid, api
	# port, project db) so scripts/mcp-follow.mjs - the client's burpclone MCP
	# entry - bridges to the same project without per-session configuration.
	if ($null -ne $runtime) {
		New-Item -ItemType Directory -Force -Path (Join-Path $root "data/runtime") | Out-Null
		# WriteAllText emits BOM-less UTF-8 on every PowerShell version - the
		# mcp-follow reader JSON.parses this file and a BOM would break it
		$pointer = @{
			pid = $runtime.pid
			apiPort = $ApiPort
			dbPath = $effectiveDb
			updatedAt = (Get-Date).ToString("o")
		} | ConvertTo-Json
		[System.IO.File]::WriteAllText((Join-Path $root "data/runtime/current.json"), $pointer)
	}

	# 2. UI: vite dev server (via cmd so taskkill /T can take the tree down)
	if (-not $NoUI -and $null -ne $runtime) {
		Write-Host "[start] ui: vite dev on :$UiPort (waiting for the port)..." -ForegroundColor Cyan
		$env:BC_API_PORT = "$ApiPort"
		$ui = Start-Process -FilePath "cmd.exe" `
			-ArgumentList "/c", "pnpm -C ui dev --port $UiPort --strictPort > `"$uiLog`" 2>&1" `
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
			if ($engineStarted -and $engine.HasExited) { break }
			Start-Sleep -Milliseconds 500
		}
	}

	if ($apiUp) {
		Write-Host "[start] engine is up (api answered)" -ForegroundColor Green
	} elseif ($reuseEngine) {
		Write-Host "[start] existing API did not accept its runtime credential" -ForegroundColor Red
		Write-Host "  stop the existing engine and start a new one, or use -Force." -ForegroundColor Yellow
		exit 1
	} elseif ($engineStarted -and $engine.HasExited) {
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
			# vite prints "Local:   http://localhost:5175/"; the redirected log
			# may not exist yet during the first few polling iterations.
			$m = if (Test-Path -LiteralPath $uiLog) {
				Select-String -Path $uiLog -Pattern "localhost:(\d+)" -ErrorAction SilentlyContinue |
					Select-Object -Last 1
			}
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
		# Scope is informational for manual browsing: ADR-9/ADR-29 forward and
		# flag browser traffic everywhere. Only tool sends are hard-blocked.
		try {
			$scope = Invoke-RestMethod -Headers $apiHeaders `
				-Uri "http://127.0.0.1:$ApiPort/v1/scope" -TimeoutSec 3
			$includes = @($scope.rules | Where-Object { $_.kind -eq "include" -and $_.enabled -eq 1 })
			if ($includes.Count -eq 0) {
				Write-Host "  scope   : (empty - browser traffic is forwarded and flagged out of scope; tools are blocked)" -ForegroundColor DarkCyan
			} else {
				Write-Host "  scope   : active include rules for flow labels and tool sends:" -ForegroundColor DarkCyan
				foreach ($r in $includes) {
					Write-Host "            $($r.host_regex)" -ForegroundColor DarkCyan
				}
				Write-Host "            (browser navigation is never hard-blocked; out-of-scope traffic is flagged)" -ForegroundColor DarkGray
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
	Write-Host "  db      : $effectiveDb" -ForegroundColor Yellow
	Write-Host "  mcp http : http://127.0.0.1:$ApiPort/v1/mcp" -ForegroundColor Yellow
	Write-Host "  mcp stdio: pnpm bc mcp --db `"$Db`" --port $ApiPort" -ForegroundColor Yellow
	if ($uiUp) {
		Write-Host "  ui      : http://localhost:$uiActual" -ForegroundColor Yellow
	}
	if ($Lab) {
		Write-Host "  labs    : Juice Shop http://localhost:3000 - DVWA http://localhost:4280" -ForegroundColor Yellow
	}
	Write-Host "  logs    : $logDir" -ForegroundColor DarkGray
	Write-Host ""
	Write-Host "Ctrl+C to stop everything." -ForegroundColor Gray

	# Park only on processes owned by this script. Ctrl+C never stops a reused
	# engine; when UI-only mode exits, the existing proxy/API stay available.
	if ($engineStarted) {
		while (-not $engine.HasExited) {
			Start-Sleep -Seconds 1
		}
		Write-Host "[start] engine exited." -ForegroundColor Gray
	} elseif (-not $NoUI -and $null -ne $ui) {
		while (-not $ui.HasExited) {
			Start-Sleep -Seconds 1
		}
		Write-Host "[start] UI exited; reused engine is still running." -ForegroundColor Gray
	}
} finally {
	Stop-Started
}
