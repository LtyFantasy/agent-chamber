# Run Agent Chamber 2.0 on a host without Docker

**English** | [简体中文](./host-deployment.zh-CN.md)

These Bash examples run the API, Web and MCP on one host. Topics, boards, docs and MCP work without a Connector. Only remote sessions need one. For Docker, see the [README](../README.md).

## 1. First installation

Install Git, Node.js 22, pnpm 9.15.9, PostgreSQL 15 and its client tools. Have a MinIO instance ready. PostgreSQL must provide `uuid-ossp`, `pgcrypto` and `pg_trgm`, and the database owner needs permission to enable them. These commands assume the local database administrator is `postgres`. For an existing installation, go directly to the upgrade section.

```bash
git clone --branch v2.0.4 https://github.com/LtyFantasy/agent-chamber.git
cd agent-chamber
createuser -U postgres --pwprompt chamber
createdb -U postgres -O chamber agent_chamber
(umask 077 && cp .env.example .env)
```

Edit `.env` in the repository root. Keep `NODE_ENV=production` and replace all sample credentials. Process environment variables take precedence over the file.

- Set `DB_HOST=127.0.0.1`, `DB_PORT=5432`, `DB_USERNAME=chamber`, `DB_DATABASE=agent_chamber` and the role's password in `DB_PASSWORD`. If set, `DB_NAME` takes precedence over `DB_DATABASE`.
- Set `MINIO_ENDPOINT` (hostname only), `MINIO_PORT`, `MINIO_USE_SSL`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY` and `MINIO_BUCKET`. Grant read and write access to the bucket. If it doesn't exist, allow the storage account to create it.
- Run `openssl rand -hex 32` separately for `JWT_SECRET`, `JWT_REFRESH_SECRET` and `ATTACHMENT_URL_SECRET` so all three values differ. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD`. The API creates this account only if no administrator exists.
- For local access set `CORS_ORIGINS=http://127.0.0.1:8742`. Set `DOC_TRANSFER_PUBLIC_ORIGIN` to the Web origin and `DOC_TRANSFER_PUBLIC_API_BASE_URL` to the API address including `/api/v1`.

## 2. Build and run

Run all remaining commands from the repository root. Include development dependencies for the build. Pass the browser-facing API address directly to the build command and rebuild whenever it changes.

```bash
pnpm install --frozen-lockfile
NEXT_PUBLIC_API_URL=http://127.0.0.1:8743/api/v1 pnpm run build:prod
```

Use separate terminals for the three services. Start the API first. It applies database migrations on startup. Restrict external access to ports 8743 and 8745 with your firewall.

```bash
node --env-file=.env apps/backend/dist/apps/backend/src/main.js
```

Wait for the API health check to succeed, then start Web.

```bash
curl -fsS http://127.0.0.1:8743/api/v1/health
pnpm --dir apps/web-next exec next start -H 127.0.0.1 -p 8742
```

Start MCP.

```bash
node packages/automcp/dist/cli.js serve \
  --spec http://127.0.0.1:8743/api/docs-json \
  --base-url http://127.0.0.1:8743/api/v1 \
  --port 8745 --base-path /mcp \
  --profile-path apps/backend/config/mcp-profiles/agent.json \
  --custom-tools packages/platform-mcp/dist/index.js
```

Sign in as the administrator at [Web](http://127.0.0.1:8742) and upload and download an attachment. Check MCP with `curl -fsS http://127.0.0.1:8745/health`. Agents connect to `http://127.0.0.1:8745/mcp`.

**For access from other devices**, use trusted HTTPS. Proxy `/api/v1/` and `/ws/remote` to the API, preserving WebSocket upgrade headers. Send other paths, including `/connector/`, to Web. Have the proxy overwrite `X-Forwarded-Proto` with the actual scheme. Replace the local Web origin and API address with public values such as `https://chamber.example.org` and `https://chamber.example.org/api/v1`. Update the settings, rebuild and restart.

## 3. Optional Connector downloads

For remote sessions, run this after installing or upgrading the site. It prepares the signed manifests. Web downloads and caches each program or Claude SDK on first request. To import all six files offline, keep their original names in one directory and run `export CHAMBER_CONNECTOR_ASSETS_DIR=/srv/connector-assets` first. Use absolute paths without symlinks.

```bash
export CONNECTOR_ROOT="$HOME/.local/share/agent-chamber/connectors"
node --input-type=module <<'JS'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { syncConnectors } from './scripts/connector-sync.mjs'
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const lock = read('scripts/connector-release.json')
const packageVersion = read('package.json').version
const root = process.env.CONNECTOR_ROOT
const channels = Object.keys(lock.channels)
for (const channel of [...channels, 'cache']) mkdirSync(join(root, channel), { recursive: true })
await syncConnectors({
  lock, packageVersion, tag: 'v' + lock.version, channels, root: realpathSync(root),
  onDemand: true, offline: process.env.CHAMBER_CONNECTOR_ASSETS_DIR || null
})
JS
```

Give Web write access to the cache and read access to the three release directories. Stop the old Web process and restart it from the same shell. With a service manager, set all four paths for Web. For update notifications, give the backend read access to the first three directories and set the corresponding variables for it too.

```bash
export CHAMBER_CONNECTOR_DIR="$CONNECTOR_ROOT/windows-x64"
export CHAMBER_LINUX_CONNECTOR_DIR="$CONNECTOR_ROOT/linux-x64"
export CHAMBER_MACOS_CONNECTOR_DIR="$CONNECTOR_ROOT/macos-arm64"
export CHAMBER_CONNECTOR_CACHE="$CONNECTOR_ROOT/cache"
pnpm --dir apps/web-next exec next start -H 127.0.0.1 -p 8742
```

Sign in, open **Remote → Pair device**, select your work computer's platform and run the command on that computer. See [Remote sessions](./remote-sessions.md).

## 4. Upgrade and rollback

Stop all three application processes. Leave PostgreSQL and MinIO running. Record the current version and settings. Back up the database in the same environment as the API. This prints the backup path.

```bash
umask 077
node --env-file=.env --input-type=module <<'JS'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
const env = process.env
const file = join(homedir(), 'chamber-' + Date.now() + '.dump')
execFileSync('pg_dump', ['-Fc', '-f', file], {
  stdio: 'inherit',
  env: {
    PATH: env.PATH, PGHOST: env.DB_HOST, PGPORT: env.DB_PORT, PGUSER: env.DB_USERNAME,
    PGDATABASE: env.DB_NAME || env.DB_DATABASE, PGPASSWORD: env.DB_PASSWORD
  }
})
console.log(file)
JS
```

Also back up `.env`, the MinIO bucket and `DOC_TRANSFER_DIR` (default `~/.local/state/agent-chamber/doc-transfers`, including hidden files). Check out the target release in a new directory. Compare your settings with the new template and retain your existing database name and secrets. Repeat the build, startup and verification steps. If you offer Connector downloads, sync them again.

If startup or migration fails, stop the new version and check the API logs. To roll back, use `pg_restore` to restore the backup into a **new, empty database**. Restore the matching object storage and transfer directory, point the old version at the restored database and verify it again. Keep the failed installation for diagnosis.
