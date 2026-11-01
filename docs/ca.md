# CA install & remove

`bc serve` / `bc browser open` generates a self-signed root CA under `data/ca/`
(`ca.pem` + `ca.key`, git-ignored). The proxy uses it to sign leaf certificates
per SNI, so the pinned Chromium trusts MITM'd HTTPS. **The CA private key can
sign a fake certificate for any domain** — while it is trusted by a machine,
that machine can be MITM'd by whoever holds `data/ca/ca.key`. Install it only
where you run the lab, and remove it when done.

The engine never touches the OS trust store itself; it only prints the SPKI
pin and passes it to its own browser (`--ignore-certificate-errors-spki-list`).
The steps below are only needed when you want *other* tools (curl, another
browser) to trust the proxy as well.

## Install (optional — external tools only)

### Windows (current user)

```powershell
certutil -user -addstore Root data\ca\ca.pem
```

### Linux (Debian/Ubuntu, system-wide)

```sh
sudo cp data/ca/ca.pem /usr/local/share/ca-certificates/burpclone.crt
sudo update-ca-certificates
```

### macOS (login keychain)

```sh
sudo security add-trusted-cert -d -r trustRoot \
  -k ~/Library/Keychains/login.keychain-db data/ca/ca.pem
```

## Remove

### Windows

```powershell
certutil -user -delstore Root burpclone
```

### Linux

```sh
sudo rm /usr/local/share/ca-certificates/burpclone.crt
sudo update-ca-certificates --fresh
```

### macOS

```sh
sudo security delete-certificate -c burpclone \
  ~/Library/Keychains/login.keychain-db
```

## Nuke and regenerate

Deleting `data/ca/` makes the proxy generate a brand-new CA on next start.
Everywhere that had the old CA pinned (external tools) must be re-trusted.
The pinned browser needs nothing — it gets the new SPKI pin on every launch.
