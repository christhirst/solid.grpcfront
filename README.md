# SolidFlow (`solid.grpcfront`)

SolidFlow is an end-to-end platform to display data, automate workflows, and transform information across HTTP/REST, gRPC, SurrealDB, and S3 systems, powered by [`solid-start`](https://start.solidjs.com) and [Bun](https://bun.sh).

## Developing

Install dependencies and start the development server with Bun:

```bash
bun install
bun dev
```

## Building & Running

Build the application for production using Nitro's Bun preset:

```bash
bun run build
```

Run the built production server:

```bash
# Using the startup script with Sentry & URL patch instrumentation:
./start.sh

# Or directly:
bun --import ./.output/server/instrument.server.mjs .output/server/index.mjs
```

---

## Environment Variables & Configuration

SolidFlow (`solid.grpcfront`) reads configuration from standard environment variables (`process.env`). In local development, Vite (`vite.config.ts` via `loadEnv`) and Bun automatically load `.env` and `.env.local` from the project root (both are gitignored). See [`.env.schema`](.env.schema) for the full declarative Varlock schema.

### How to Configure

#### 1. Local Development (`.env` / `.env.local`)

Create a `.env` (or `.env.local`) file in the repository root. Generate the required secrets first:

```bash
# Session signing secret (AUTH_SECRET)
openssl rand -base64 32

# 256-bit AES-GCM master key for encrypting connection secrets in SurrealDB
bun run keys:generate
```

Starter `.env` example (replace placeholders with your own values):

```env
# Server & Runtime
NODE_ENV="development"
PORT=3000
HOST="localhost"
NITRO_BUN_IDLE_TIMEOUT=120

# SurrealDB (Primary Database)
SURREALDB_URL="ws://127.0.0.1:8000/rpc"
SURREALDB_USER="solid"
SURREALDB_PASS="<your-surrealdb-password>"
SURREALDB_NS="solidflow"
SURREALDB_DB="main"

# Authentication & OIDC (Keycloak / FerrisKey / OAM)
AUTH_SECRET="<generated-base64-32-byte-secret>"
OIDC_ISSUER="https://auth.example.com/realms/master"
OIDC_CLIENT_ID="solid-grpcfront"
OIDC_CLIENT_SECRET="<your-oidc-client-secret>"
OIDC_SCOPE="openid"
APP_ORIGIN="http://localhost:3000"

# Connection Secret Envelope Encryption (AES-256-GCM)
ENCRYPTION_MASTER_KEY_V1="<generated-base64-32-byte-key>"
ENCRYPTION_ACTIVE_KEY_VERSION="v1"

# Optional Integrations
# REDIS_URL="redis://127.0.0.1:6379"
# SENTRY_DSN="https://<key>@sentry.example.com/<project>"
# LOG_LEVEL="info"
# VAULT_ADDR="http://127.0.0.1:8200"
```

#### 2. Dynamic Secrets with OpenBao / HashiCorp Vault & Varlock

SolidFlow integrates [Varlock](https://varlock.dev) with `@varlock/hashicorp-vault-plugin` so you can resolve secrets dynamically from OpenBao or HashiCorp Vault using `vaultSecret("secret/solidflow#KEY")` in `.env.local` or `.env.schema`. See [`.env.openbao.example`](.env.openbao.example) and [`docs/openbao-varlock-config.md`](docs/openbao-varlock-config.md) for the complete setup.

- **Authentication**: Varlock automatically picks up a local CLI session (`bao login` via `~/.bao-token` or `vault login` via `~/.vault-token`), an explicit `VAULT_TOKEN`, or AppRole credentials (`VAULT_ROLE_ID` + `VAULT_SECRET_ID`).
- **Useful commands**:
  ```bash
  # Validate schema & inspect resolved config (sensitive values are redacted)
  bun run varlock:load

  # Scan repository for plaintext secret leaks
  bun run varlock:scan

  # Run dev server with Varlock secret injection
  bunx varlock run -- bun run dev

  # Production startup: auto-wraps with `varlock run` when VARLOCK_RUN=true/1
  # or when VAULT_ADDR is set and ./.env.schema exists
  ./start.sh
  ```

#### 3. Docker & Kubernetes (Production)

In containerized deployments, inject environment variables directly via `--env-file`, `-e` flags, or Kubernetes `ConfigMap` / `Secret` manifests (Varlock is not required when standard `process.env` variables are provided):

```bash
docker run --rm -p 3000:3000 --env-file .env raynkami/solid.grpcfront:latest
```

To resolve `vaultSecret(...)` references inside the container at startup, override the command to use `./start.sh` with `VARLOCK_RUN=true` (and `VAULT_ADDR` plus `VAULT_TOKEN` or `VAULT_ROLE_ID` + `VAULT_SECRET_ID`).

> [!WARNING]
> **Production Checklist:** The codebase and `Dockerfile` contain development fallback values for `SURREALDB_*`, `AUTH_SECRET`, `OIDC_ISSUER`, and `OIDC_CLIENT_SECRET`. In production you **must** explicitly override:
> - `NODE_ENV=production`
> - `SURREALDB_URL`, `SURREALDB_USER`, `SURREALDB_PASS`, `SURREALDB_NS`, `SURREALDB_DB`
> - `AUTH_SECRET` (strong random 32+ byte secret)
> - `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, and `APP_ORIGIN`
> - `ENCRYPTION_MASTER_KEY_V1` (or `ENCRYPTION_MASTER_KEYS`) and `ENCRYPTION_ACTIVE_KEY_VERSION` — required before saving connection credentials or OpenBao tokens into SurrealDB (writes fail closed without a master key).

---

### Environment Variable Reference

#### Server & Runtime

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | Optional | `development` (`production` in Docker) | Runtime mode (`development` or `production`). Sets the Sentry environment, enforces fail-closed encryption for DB-stored OpenBao tokens, and disables `ALLOW_CLEARTEXT_DB_SECRETS` in production. |
| `PORT` | Optional | `3000` | HTTP listen port for Vite dev (`vite.config.ts`), Nitro/Bun server, and internal loopback URLs for relative API calls. |
| `HOST` | Optional | `localhost` (dev) / `0.0.0.0` (Docker) | Bind host for the Vite dev server (`vite.config.ts`) and Docker build arg. |
| `NITRO_BUN_IDLE_TIMEOUT` | Optional | `120` | Bun HTTP server idle socket timeout in seconds (applied by `scripts/patch-server.js`). Increase if long-lived SSE / workflow streams require longer idle periods. |

#### SurrealDB (Primary Database)

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `SURREALDB_URL` | Required (Prod) | Dev fallback in code | SurrealDB WebSocket or HTTP RPC endpoint (e.g. `ws://127.0.0.1:8000/rpc` or `wss://db.example.com/rpc`). |
| `SURREALDB_USER` | Required (Prod) | `solid` (dev fallback) | SurrealDB authentication username. |
| `SURREALDB_PASS` | Required (Prod, Sensitive) | Dev fallback in code | SurrealDB authentication password. |
| `SURREALDB_NS` | Required (Prod) | `solidflow` | Target SurrealDB namespace. |
| `SURREALDB_DB` | Required (Prod) | `main` | Target SurrealDB database name. |
| `SURREALDB_AUTH_LEVEL` | Optional | `auto` | Authentication scope order: `auto`, `database` (`db`), `namespace` (`ns`), or `root`. In `auto`, tries `root` first when user is `root` or no namespace is set, `namespace` if no database is set, otherwise `database` → `namespace` → `root`. |
| `SURREALDB_CONNECT_TIMEOUT_MS` | Optional | `8000` | Connection attempt timeout in milliseconds before aborting. |
| `SURREALDB_VERSION_CHECK` | Optional | `true` | Set to `false` to pass `versionCheck: false` to the SurrealDB SDK (for both the primary DB and SurrealDB workflow connections). Useful behind proxies or with mismatched server versions. |
| `DEBUG_SURREAL` | Optional | `false` | Set to `true` or `1` to log executed SurrealQL queries and parameters for debugging. |

#### Authentication, OIDC & RBAC

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `AUTH_SECRET` | Required (Prod, Sensitive) | Dev fallback in code | Secret used by `@auth/solid-start` to sign and encrypt session JWTs/cookies (also fallback for `OIDC_CLIENT_SECRET`). Generate with `openssl rand -base64 32`. |
| `OIDC_ISSUER` | Required (Prod) | Dev fallback in code | OIDC Identity Provider issuer URL (serving `/.well-known/openid-configuration`, e.g. Keycloak, FerrisKey, or OAM). |
| `OIDC_CLIENT_ID` | Required (Prod) | `solid-grpcfront` | OIDC client ID registered with your IdP. (Legacy fallbacks `AUTH_CLIENT_NAME` and `AUTH_CLIENT-NAME` are also checked.) |
| `OIDC_CLIENT_SECRET` | Required (Prod, Sensitive) | Falls back to `AUTH_SECRET` | OIDC client secret sent via `client_secret_post`. |
| `OIDC_SCOPE` | Optional | Library default | Space-, comma-, or newline-separated OAuth 2.0 / OIDC scopes passed through verbatim (e.g. `openid` or `openid,solid.main` for Oracle Access Manager). Leave empty to use the auth library's built-in scope. |
| `APP_ORIGIN` | Recommended (Prod) | Auto-detected from request headers | Public base URL of SolidFlow without a trailing slash (e.g. `https://solidflow.example.com`). Used as fallback when reverse-proxy headers (`X-Forwarded-Host`, `Origin`, `Referer`, external `Host`) are absent. |
| `OIDC_REDIRECT_URI` | Optional | Dev fallback in code | Explicit redirect URI / origin fallback evaluated before `APP_ORIGIN` when the incoming request host is internal or missing. |
| `AUTH_URL` / `NEXTAUTH_URL` | Optional | Unset | Canonical Auth.js base URL fallbacks checked after `APP_ORIGIN`. |
| `AUTH_TRUST_HOST` | Optional | `true` | Auth.js trusted proxy flag (`.env.schema`; also enabled via `trustHost: true` in `src/routes/api/auth/[...solidauth].ts`). |
| `AUTH_CLIENT_NAME` | Optional (Legacy) | Unset | Legacy alias for `OIDC_CLIENT_ID` (`AUTH_CLIENT-NAME` is also checked). Prefer `OIDC_CLIENT_ID`. |
| `OIDC_GROUPS_CLAIM` | Optional | Unset | Custom JWT/userinfo claim name to extract IdP groups/roles from, in addition to built-in claims (`groups`, `roles`, `entitlements`, `group_permissions`, `realm_access.roles`, `resource_access[*].roles`). |
| `ADMIN_GROUP_NAMES` | Optional | Built-in list (`admin`, `admin-group`, `admingroup`, `administrators`, `realm-admin`, `superadmin`) | Comma-separated extra IdP group/role names that map to the `admin` platform role. |
| `DEFAULT_PLATFORM_ROLE` | Optional | `viewer` | Fallback platform role (`admin`, `creator`, `user`, or `viewer`) when an authenticated user has no recognized role claim. |

#### Connection Secret Envelope Encryption (AES-256-GCM)

See [Connection Secret Encryption](#connection-secret-encryption-envelope-encryption--key-rotation) below for key generation and zero-downtime key rotation instructions.

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `ENCRYPTION_MASTER_KEY_V1`, `ENCRYPTION_MASTER_KEY_V2`, … (`ENCRYPTION_MASTER_KEY_V<N>`) | Required for DB-stored secrets (Sensitive) | Unset | 256-bit (32-byte) Master Key (KEK) per version (`V1`, `V2`, …). Accepts 44-char Base64, 43-char Base64URL, or 64-char Hex. Generate with `bun run keys:generate`. |
| `ENCRYPTION_MASTER_KEYS` | Alternative to `_V<N>` (Sensitive) | Unset | Multi-version keyring in one variable: either comma/semicolon/newline-separated (`v1:<key1>,v2:<key2>`) or JSON (`{"v1":"<key1>","v2":"<key2>"}`). |
| `ENCRYPTION_ACTIVE_KEY_VERSION` | Recommended during rotation | Highest loaded version | Active KEK version (e.g. `v1`, `v2`) used for encrypting new/updated records and as the target for `bun run keys:rotate`. |
| `ALLOW_CLEARTEXT_DB_SECRETS` | Optional (Dev only) | `false` | Set to `true` only when `NODE_ENV !== "production"` to allow saving DB-stored connection secrets without a master key. Ignored in production. |

#### OpenBao / HashiCorp Vault & Varlock

At runtime (`src/lib/openbao.ts`), connection secret resolution follows this precedence: SurrealDB UI config (`vault_config:main`) → `OPENBAO_*` env vars → `VAULT_*` env vars → local CLI token file (`~/.bao-token` / `~/.vault-token`).

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `OPENBAO_ADDR` / `VAULT_ADDR` | Optional | Unset (`http://127.0.0.1:8200` when using token-file fallback) | OpenBao or HashiCorp Vault server URL. `OPENBAO_ADDR` takes precedence at runtime; Varlock and `start.sh` read `VAULT_ADDR`. |
| `OPENBAO_TOKEN` / `VAULT_TOKEN` | Optional (Sensitive) | Auto-reads `~/.bao-token` or `~/.vault-token` | Authentication token for OpenBao/Vault. `OPENBAO_TOKEN` takes precedence over `VAULT_TOKEN` at runtime. |
| `OPENBAO_MOUNT` / `VAULT_MOUNT` | Optional | `secret` | KV v2 secrets engine mount path used for runtime connection secret storage. |
| `OPENBAO_NAMESPACE` / `VAULT_NAMESPACE` | Optional | Unset | Enterprise Vault / OpenBao namespace sent in the `X-Vault-Namespace` header. |
| `VAULT_ROLE_ID` | Optional | Unset | AppRole Role ID used by Varlock (`@varlock/hashicorp-vault-plugin`) in CI/CD or Kubernetes. |
| `VAULT_SECRET_ID` | Optional (Sensitive) | Unset | AppRole Secret ID paired with `VAULT_ROLE_ID` for Varlock authentication. |
| `VARLOCK_RUN` | Optional | Auto if `VAULT_ADDR` & `.env.schema` exist | Set to `true` or `1` to force `./start.sh` to wrap the production server with `varlock run`. |

#### Redis Cache & Distributed Coordination

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `REDIS_URL` | Optional | Unset (in-memory fallback) | Full Redis connection URI (e.g. `redis://:password@host:6379/0` or `rediss://...`). Enables shared caching, distributed scheduler locks, and cross-replica Pub/Sub. Takes precedence over `REDIS_HOST`/`REDIS_PORT`. |
| `REDIS_HOST` | Optional | Unset | Alternative to `REDIS_URL`: Redis hostname (connects to `redis://<REDIS_HOST>:<REDIS_PORT>`). |
| `REDIS_PORT` | Optional | `6379` | Redis port paired with `REDIS_HOST`. |

#### Observability & Logging

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `LOG_LEVEL` | Optional | `info` | Server log verbosity: `trace`, `debug`, `info`, `warn`, or `error` (case-insensitive). |
| `SENTRY_DSN` | Optional | Unset (disabled) | Sentry DSN for server-side error reporting and SurrealDB/workflow tracing spans (initialized via `--import ./.output/server/instrument.server.mjs`). |

#### Testing

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `SURREAL_TEST_URL` | Optional (Integration tests) | Unset (skips test) | Disposable local SurrealDB URL (e.g. `http://127.0.0.1:18081`) used by `tests/integration/dashboardPublishing.test.ts`. |

> [!NOTE]
> `Dockerfile` also sets `GRPC_BACKEND_URL="http://grpc-backend:50051"` as a legacy container default; gRPC target endpoints are configured dynamically via `/connections` and workflow steps rather than read from this variable.

---

## Connection Secret Encryption (Envelope Encryption & Key Rotation)

When storing connection credentials (`password`, `bearerToken`, `tokenPassword`, `tokenBearerToken`, `tokenClientSecret`, `secretAccessKey`, `sessionToken`) or the OpenBao server token (`vault_config:main.token`) in SurrealDB (`secretStorage: "db"`), SolidFlow protects secrets using **two-tier AES-256-GCM Envelope Encryption** (`src/lib/crypto/envelope.ts`). You can also store connection secrets externally in **OpenBao / HashiCorp Vault KV v2** (`secretStorage: "openbao"`).

### Security Model & Storage Format

1. **Master Key (KEK — Key Encryption Key):** 256-bit (32-byte) key(s) loaded strictly from environment variables / Varlock outside SurrealDB, identified by version (`v1`, `v2`, ...).
2. **Per-Record Data Encryption Key (DEK):** Every encrypted record gets its own cryptographically random 256-bit DEK (`crypto.randomBytes(32)`), wrapped using `crypto.createCipheriv("aes-256-gcm", kek, iv, { authTagLength: 16 })` and stored on the record in `encrypted_dek` (`dek:aes256gcm:<iv_b64url>:<tag_b64url>:<ct_b64url>`).
3. **Unique 96-bit Nonce/IV Every Encryption:** A fresh 12-byte random IV (`crypto.randomBytes(12)`) is generated for every DEK wrap and every individual secret field (`enc:aes256gcm:<iv_b64url>:<tag_b64url>:<ct_b64url>`).
4. **AAD Tamper & Swap Binding:**
   - Wrapped DEKs bind Additional Authenticated Data: `solidflow:dek:<recordId>:<key_version>`.
   - Encrypted secret fields bind Additional Authenticated Data: `solidflow:field:<recordId>:<fieldName>`.
   - Copying ciphertexts across connections, across fields, or modifying `key_version` without re-wrapping fails GCM authentication immediately.
5. **Indexed `key_version` Column:** Each encrypted SurrealDB record stores `key_version` (e.g., `"v1"`, `"v2"`), indexed via `idx_connection_key_version` for fast rotation queries.
6. **API Masking & Fail-Closed Writes:**
   - `GET /api/connections` and `GET /api/connections/:id` strip `encrypted_dek` and mask DB secret values with `"********"`.
   - When no Master Key is configured, reading legacy cleartext connections continues to work for backward compatibility, while saving new DB-stored secrets **fails closed** (set `ALLOW_CLEARTEXT_DB_SECRETS=true` in non-production only if plaintext local dev storage is explicitly needed).

### Quick Start: Configure Master Key `v1`

1. Generate a 256-bit master key:

```bash
bun run keys:generate
```

2. Add the output to your `.env` (or configure via Varlock / Kubernetes Secret / OpenBao `vaultSecret(...)` — see `.env.schema` and `.env.openbao.example`):

```env
ENCRYPTION_MASTER_KEY_V1="<generated-base64-32-byte-key>"
ENCRYPTION_ACTIVE_KEY_VERSION="v1"
```

Alternatively, supply a multi-version keyring string:

```env
ENCRYPTION_MASTER_KEYS="v1:<key1>,v2:<key2>"
ENCRYPTION_ACTIVE_KEY_VERSION="v2"
```

*(Accepts 44-char Base64, 43-char Base64URL, or 64-char Hex 32-byte keys.)*

### Zero-Downtime Key Rotation Runbook (`v1` -> `v2`)

1. **Generate the new master key:**

```bash
bun run keys:generate
```

2. **Deploy both keys together with `v2` set active (do NOT remove `v1` yet):**

```env
ENCRYPTION_MASTER_KEY_V1="<old-v1-key>"
ENCRYPTION_MASTER_KEY_V2="<new-v2-key>"
ENCRYPTION_ACTIVE_KEY_VERSION="v2"
```

At this stage, existing `v1` connections continue decrypting seamlessly with `v1`, while new or edited connections automatically write under `v2`.

3. **Preview & execute rotation** via CLI (or via the **DB Encryption** modal in `/connections` as an Admin):

```bash
# Inspect current key_version breakdown in SurrealDB
bun run keys:status

# Preview rotation without writing to SurrealDB
bun run keys:rotate --dry-run

# Fast rotation (default): re-wraps DEKs with KEK v2 + fresh 12B IV, updates key_version="v2"
bun run keys:rotate

# Full rotation: generates brand-new 32B DEKs and fresh IVs for every field + wraps with KEK v2
bun run keys:rotate --mode=reencrypt

# Optional: also encrypt any legacy unencrypted DB records during rotation
bun run keys:rotate --include-cleartext
```

4. **Verify all records are on `v2`, then retire `v1`:**

```bash
bun run keys:status
```

Once `outdatedKeyCount` and `remainingOutdatedCount` are `0`, remove `ENCRYPTION_MASTER_KEY_V1` from `.env` / secrets manager.

### Admin API Endpoints & OpenBao Coexistence

- `GET /api/encryption/status`: Returns keyring metadata (`configured`, `activeKeyVersion`, `availableVersions` — never key material) and SurrealDB counts grouped by `key_version`, legacy cleartext, and OpenBao Vault.
- `POST /api/encryption/rotate` (**Admin-only**): Accepts `{ "mode": "rewrap" | "reencrypt", "includeLegacyCleartext": boolean, "dryRun": boolean }`.
- **OpenBao KV v2 Coexistence:** Connections with `secretStorage: "openbao"` continue storing `bao:<mount>/<path>#<field>` references in SurrealDB; migrating an AES-256-GCM encrypted connection to OpenBao (`POST /api/vault` `action: "migrate_all"` or switching storage mode in `/connections`) decrypts the secret in memory before storing plaintext in OpenBao and removes `encrypted_dek` / `key_version` from the DB record.

---

## Testing

Run the unit test suite with Bun:

```bash
bun test
```

To also run the SurrealDB publishing integration tests against a disposable local SurrealDB instance:

```bash
SURREAL_TEST_URL=http://127.0.0.1:18081 bun test tests/integration/dashboardPublishing.test.ts
```

