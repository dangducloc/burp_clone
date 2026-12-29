# CA install & remove

`bc serve` / `bc browser open` generates a self-signed root CA under `data/ca/`
(`ca.cert.pem` + `ca.key.pem`, git-ignored). The proxy uses it to sign leaf
certificates per SNI, so the pinned Chromium trusts MITM'd HTTPS. **The CA
private key can sign a fake certificate for any domain** — while it is trusted
by a machine, that machine can be MITM'd by whoever holds
`data/ca/ca.key.pem`. Install it only
where you run the lab, and remove it when done.

The engine never touches the OS trust store itself; it only prints the SPKI
pin and passes it to its own browser (`--ignore-certificate-errors-spki-list`).
The steps below are only needed when you want *other* tools (curl, another
browser) to trust the proxy as well.

## Export the cert for other tools

Two ways to get the same public certificate:

- **UI:** the Browser tab's "Export CA cert" button downloads
  `burpclone-ca.crt` straight from the engine.
- **CLI:** `bc ca export <file>` copies the certificate to `<file>` —
  the supported way to hand the CA to curl, another browser, or a second
  machine over a shell.

Both serve the same bytes: `bc ca export` never reads or writes the private
key, refuses to overwrite an existing file without `--force`, and refuses
with a `no-ca` error when the engine has not generated a CA yet (`--ca-dir`
overrides the CA directory, default `data/ca`). The exported file prints its
subject, expiry, and SPKI pin so you can verify what a tool actually trusted.
The REST twin is `GET /v1/ca/cert` (`application/x-x509-ca-cert`, download
header; 404 `no-ca` when the engine never generated one).

```sh
bc ca export ca.crt
```

## Install (optional — external tools only)

### Windows (current user)

```powershell
certutil -user -addstore Root data\ca\ca.cert.pem
```

### Linux (Debian/Ubuntu, system-wide)

```sh
sudo cp data/ca/ca.cert.pem /usr/local/share/ca-certificates/burpclone.crt
sudo update-ca-certificates
```

### macOS (login keychain)

```sh
sudo security add-trusted-cert -d -r trustRoot \
  -k ~/Library/Keychains/login.keychain-db data/ca/ca.cert.pem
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
