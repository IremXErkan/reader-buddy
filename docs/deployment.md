# Azure deployment and CI/CD

How the live Reader Buddy server is set up, how a new version reaches it and what happens when a release fails. OCR packages, AI accounts and all settings are described in [vps/README.md](../vps/README.md), in Turkish.

## Overview

```mermaid
flowchart LR
    B[Browser] -->|HTTPS| N[nginx]
    N -->|127.0.0.1:3000| E[Express, reader.service]
    E --> D[(reader.db)]
    E --> F[Uploads and caches]
    G[GitHub Actions] -->|SSH| I[install-release.sh]
    I --> E
```

nginx is the only part that accepts web traffic. Express listens on the loopback address, so port 3000 is not open to the internet.

## Server

| Item | Value |
| --- | --- |
| Provider | Azure for Students |
| Size | Standard B2s: 2 vCPU, 4 GB RAM |
| Disk | 64 GB Standard SSD |
| System | Ubuntu 24.04 |
| Open ports | 22 (SSH), 80 (HTTP, redirects to HTTPS), 443 (HTTPS) |

The application and its data are in separate folders, so a release never replaces user data.

| Path | Content |
| --- | --- |
| `/opt/reader/app` | Current release, owned by root |
| `/opt/reader/node` | Node.js |
| `/var/lib/reader` | `reader.db`, uploaded books and caches (`DATA_DIR`) |
| `/etc/reader/reader.env` | Settings, readable only by root and the `reader` group |
| `/var/backups/reader` | Database backups taken before each release |

## First-time setup

1. Create the virtual machine with a static public IP address. Open ports 22, 80 and 443 in its network security group.
2. Create a system user named `reader`. The service runs as this user.
3. Install Node.js under `/opt/reader/node`. The release script expects this path.
4. Copy [vps/.env.example](../vps/.env.example) to `/etc/reader/reader.env` and fill it in. Keep `HOST=127.0.0.1`, set `DATA_DIR=/var/lib/reader` and leave `DISABLE_AUTH=false`.
5. Put the first release in `/opt/reader/app`. Create a systemd service named `reader.service` that starts it as `reader` and also starts it at boot.
6. Set up nginx in front of it. [vps/nginx.conf](../vps/nginx.conf) is a plain HTTP example. The live configuration adds:
   - a Let's Encrypt certificate obtained with certbot (webroot method), with an nginx reload after each renewal
   - a redirect from HTTP to HTTPS
   - the original `Host` header and `X-Forwarded-Proto: https`
   - no buffering, caching or access log for `/api/ai/`, so AI answers arrive as they are written
7. Add the site's domain to the authorized domains in Firebase Authentication. Set `READER_AI_ORIGIN` to the site's HTTPS address.

To check the result:

```sh
systemctl is-active reader.service
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/books
```

The second command must print `401`: the server is running and refuses a request without a signed-in user.

## CI/CD

The workflow is [.github/workflows/deploy.yml](../.github/workflows/deploy.yml). In the private development repository it runs on every push to `main`. In this repository it can only be started by hand and no secrets are set.

It needs these GitHub Actions secrets:

| Secret | Purpose |
| --- | --- |
| `VPS_HOST` | Server address |
| `VPS_USER` | SSH user |
| `VPS_PORT` | SSH port, 22 when empty |
| `VPS_SSH_KEY` | Private key used only for deployment |
| `VPS_KNOWN_HOSTS` | The server's host key, so the workflow connects only to the right machine |

Each run does the following:

1. Checks out the commit and packs it with `git archive`.
2. Sends the package to a temporary folder on the server over SSH.
3. Installs the server packages with `npm ci --omit=dev`.
4. Installs the frontend packages, builds the interface and removes `frontend/node_modules`.
5. Runs [vps/install-release.sh](../vps/install-release.sh) with `sudo`.

Only one deployment runs at a time. A new run waits for the current one and does not cancel it.

## Release, backup and rollback

`install-release.sh` works in this order:

1. Checks that the new release is complete, that sign-in is enabled and that the running server answers `401` to an anonymous request. If a check fails, it stops without touching the running version.
2. Copies the new release next to the current one.
3. Backs up `reader.db` to `/var/backups/reader` while the site is still running.
4. Stops the service and swaps the two folders. The OCR environment (`local/.venv-ocr`) and the AI command-line tools (`local/.tools`) move to the new release, because they are installed on the server and are not part of the package.
5. Starts the service and repeats the `401` check for up to 20 attempts.

If the new version does not pass, the script puts the previous release back and starts it. The rollback restores the application files only. The database backup has to be restored by hand.

## Problems we solved

**The release script failed when sent from Windows**

- Symptom: `install-release.sh` stopped with `set: pipefail: invalid option name`.
- Cause: Git on Windows had `core.autocrlf=true`, so `git archive` wrote the files with Windows line endings.
- Fix: for a manual release from Windows, use `git -c core.autocrlf=false archive`. GitHub Actions runs on Linux and is not affected.

**The deployment package had no interface**

- Symptom: a release sent by GitHub Actions would have contained the server but not the web pages.
- Cause: the workflow did not build the frontend.
- Fix: the workflow now builds it on the server. The release script refuses a package without `frontend/dist/index.html`.

**Each release would have deleted tools installed on the server**

- Symptom: the AI command-line tool would have disappeared after a deployment.
- Cause: the whole application folder is replaced, and only the OCR environment was kept.
- Fix: the script now moves `local/.tools` as well, and moves both back during a rollback.

**The `reader` user could not run the OCR environment**

- Symptom: Python installed with `sudo` was not readable by the service.
- Cause: `uv` had placed Python in root's home folder.
- Fix: set `UV_PYTHON_INSTALL_DIR` to a shared folder. The commands are in [vps/README.md](../vps/README.md).
