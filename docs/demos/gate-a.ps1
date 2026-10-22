# Gate A one-command runner (M2).
# Start:  powershell -ExecutionPolicy Bypass -File docs/demos/gate-a.ps1
# Stop:   powershell -ExecutionPolicy Bypass -File docs/demos/gate-a.ps1 -Stop
#
# Start = labs up + MITM proxy :8080 + TLS terminator :8443 + Chrome for
# Testing with proxy/SPKI flags, opened at https://localhost:8443 (fresh
# profile every run - shared profiles inherit remembered cert bypasses).
# The CA persists under data/ca, so the printed SPKI pin is stable across
# runs (plain RFC 7469 base64 - Chromium matches nothing with a sha256/
# prefix).

param([switch]$Stop)

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

function Stop-GateA {
	# kill by command line, not by pid files - stale pid files only ever
	# reference the latest run, leaving older proxies holding the ports
	Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
		Where-Object { $_.CommandLine -match "m2-gate-a\.mjs|tls-terminator\.mjs" } |
		ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
	foreach ($f in @("data/gate-a-proxy.pid", "data/tls-terminator.pid")) {
		if (Test-Path $f) { Remove-Item $f -ErrorAction SilentlyContinue }
	}
	# kill only CfT instances launched for gate-a (matched by profile dir)
	Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue |
		Where-Object { $_.CommandLine -match "bc-gate-a" } |
		ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Stop) {
	Stop-GateA
	Write-Output "gate-a stopped."
	exit 0
}

# 0) stop leftovers so re-running is idempotent (no port conflicts)
Stop-GateA

# 1) labs
docker info 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
	Write-Output "starting Docker Desktop..."
	Start-Process "C:\Program Files\Docker\Docker\Docker Desktop.exe" -ErrorAction SilentlyContinue
	foreach ($i in 1..30) {
		Start-Sleep -Seconds 4
		docker info 2>$null | Out-Null
		if ($LASTEXITCODE -eq 0) { break }
	}
}
& pnpm.cmd lab:up | Out-Null

# 2) proxy + tls terminator (background, logs + pids under data/)
$p1 = Start-Process node -ArgumentList "docs/demos/m2-gate-a.mjs" `
	-RedirectStandardOutput "data/gate-a-proxy.log" -RedirectStandardError "data/gate-a-proxy.err" `
	-PassThru -WindowStyle Hidden
$p1.Id | Set-Content "data/gate-a-proxy.pid"
$p2 = Start-Process node -ArgumentList "labs/tls-terminator.mjs", "3000", "8443" `
	-RedirectStandardOutput "data/tls-terminator.log" -RedirectStandardError "data/tls-terminator.err" `
	-PassThru -WindowStyle Hidden
$p2.Id | Set-Content "data/tls-terminator.pid"

function Test-Port($port) {
	$c = New-Object Net.Sockets.TcpClient
	try { $c.Connect("127.0.0.1", $port); return $c.Connected } catch { return $false } finally { $c.Close() }
}
foreach ($i in 1..40) {
	Start-Sleep -Milliseconds 300
	if ((Test-Port 8080) -and (Test-Port 8443)) { break }
}
if (-not ((Test-Port 8080) -and (Test-Port 8443))) {
	Write-Output "FAILED: proxy/terminator did not come up - check data/gate-a-proxy.err"
	exit 1
}

# 3) wait for the proxy log to contain the SPKI pin (node may take a moment
# to flush stdout), then extract it
$spki = $null
foreach ($i in 1..50) {
	Start-Sleep -Milliseconds 200
	$log = Get-Content data/gate-a-proxy.log -Raw -ErrorAction SilentlyContinue
	if ($log -and ($log -match "spki-list=([A-Za-z0-9+/=]+)")) {
		$spki = $Matches[1]
		break
	}
}
if (-not $spki) {
	Write-Output "FAILED: SPKI pin not found in data/gate-a-proxy.log"
	exit 1
}

# 4) Chrome for Testing with a FRESH profile per run
$cfT = Get-ChildItem "data/browsers/chrome" -Recurse -Filter "chrome.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $cfT) {
	Write-Output "Chrome for Testing not found - run:"
	Write-Output '  pnpm dlx "@puppeteer/browsers" install chrome@stable --path data/browsers'
	exit 1
}
$profileDir = "$env:TEMP\bc-gate-a-run-$(Get-Date -Format yyyyMMddHHmmss)"
Start-Process $cfT.FullName -ArgumentList `
	"--user-data-dir=$profileDir", `
	"--proxy-server=127.0.0.1:8080", `
	"--proxy-bypass-list=<-loopback>", `
	"--ignore-certificate-errors-spki-list=$spki", `
	"--disable-quic", "--no-first-run", "--disable-background-networking", "--hide-crash-restore-bubble", `
	"--new-window", "https://localhost:8443/"

Write-Output "gate-a up: proxy :8080, terminator :8443, SPKI $spki"
Write-Output "verify in the browser: no interstitial + padlock -> Issued by CN=burpclone-ca"
Write-Output "inspect flows: node --input-type=module -e `"const {openDb,listFlows}=await import('./engine/store/repo.js');console.table(listFlows(openDb('data/gate-a.sqlite'),{limit:20}))`""
Write-Output "stop everything: powershell -File docs/demos/gate-a.ps1 -Stop"
