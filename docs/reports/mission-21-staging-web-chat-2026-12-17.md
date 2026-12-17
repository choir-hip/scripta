# Mission 21 — staging web encrypted chat enabled and browser-verified (2026-12-17)

## Why it was missing

The web E2EE chat client and the Matrix identity bridge were already on `main`
(`/chat` in the sidebar, guarded by `CHAT_CLIENT_ENABLED` and
`GET /matrix/account`), but Scripta staging (`https://choir-ip.com`,
commit `8e578682`) had both halves switched off:

- frontend env had `CHAT_CLIENT_ENABLED=false`;
- backend env had no `MATRIX_IDENTITY_ENABLED` or other `MATRIX_*` bridge
  settings.

The staging `matrix-tuwunel` service VM on node-a was running
(`https://matrix-a.choir-ip.com`), with its loopback admin/client ingress at
`127.0.0.1:18008` and the login-signing private key at
`/root/.config/scripta-matrix/node-a-login-jwt-priv.pem`.

## What was changed (staging only)

1. **Dedicated bridge admin account** on Tuwunel via shared-secret
   registration with `admin: true`: `@bridgeadmin_f9ee9a03:matrix-a.choir-ip.com`.
   Its access token is stored only on node-a at mode-0600
   `/root/.config/scripta-matrix/bridge-admin-access-token`; no token is in
   the repository or this report.
2. **Staging backend env** (`/var/lib/mike-staging/backend.env`, backup
   `env-backups/backend.env.20261217T202918Z`), pushed through
   `scripts/staging-env.sh push` and applied with `mike-staging reload-env`:
   `MATRIX_IDENTITY_ENABLED=true`,
   `MATRIX_SERVER_NAME=matrix-a.choir-ip.com`,
   `MATRIX_HOMESERVER_URL=http://host.containers.internal:18008`,
   `MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL=true`,
   `MATRIX_HOMESERVER_PUBLIC_URL=https://matrix-a.choir-ip.com`,
   `MATRIX_REGISTRATION_SHARED_SECRET` (from the service VM secret file),
   `MATRIX_ADMIN_ACCESS_TOKEN`,
   `MATRIX_LOGIN_JWT_PRIVATE_KEY` (one-line `\n`-escaped PEM),
   `MATRIX_LOGIN_JWT_ISSUER=chat-identity/node-a`,
   `MATRIX_IDENTITY_RESET=off`.
3. **Internal relay for the container bridge.** The Choir service VM publishes
   the homeserver's internal ingress on host loopback only, while the staging
   Compose containers run on `mike_default` (podman1, `10.89.0.4`) and cannot
   reach host loopback or the service-VM tap. A narrow relay on node-a forwards
   `10.89.0.1:18008` to `127.0.0.1:18008`, and an nftables rule allows only
   `iifname "podman1" tcp dport 18008` to reach host input.
   - script: `/root/.config/scripta-matrix/matrix-internal-relay.py`
   - transient unit: `systemd-run --unit=matrix-internal-relay
     --property=Restart=always ...` (currently active)
   - nftables rule comment `staging-backend-matrix-admin-relay` (handle 34)
4. **Frontend switch** `CHAT_CLIENT_ENABLED=true` appended to
   `/var/lib/mike-staging/secrets.env` (backup
   `secrets.env.bak-20261217T203007Z`) and frontend recreated with
   `mike-staging compose up -d --no-deps --force-recreate frontend`.

## Browser proof (Playwright Chromium on staging)

A disposable staging Scripta user (created through the staging GoTrue admin
API with a random password, deleted after the probe) loaded
`https://choir-ip.com/login` through the staging password gate, signed in, and
opened `https://choir-ip.com/chat`.

Observed:

- Sidebar rendered a `Chat` button (role button, exact name `Chat`) alongside
  Assistant, IDE, Projects, Library, Tabular Review, and Workflows.
- `GET /api/matrix/account` through the browser returned `200`,
  `{enabled: true, server_name: "matrix-a.choir-ip.com",
  homeserver_base_url: "https://matrix-a.choir-ip.com", state: "active"}`.
- `POST /api/matrix/session` returned `200`; the browser then talked directly
  to `matrix-a.choir-ip.com` for `/_matrix/client/v3/login`, `keys/upload`,
  `keys/query`, `filter`, `devices`, `sendToDevice/m.key.verification.request`,
  and `sync`. No page errors were observed.
- On the fresh account the terms gate appeared
  (`Accept chat terms to continue`, active version `2026-12-13`). After
  accepting, the encrypted chat shell rendered `No conversations yet`,
  `Encrypted direct messages and group rooms will appear here`, and
  `New chat`.
- Opening `New chat` rendered the direct-message/group-room modal with
  `Direct message`, `Group room`, and the full-chat-address lookup field.

Evidence files:

- `docs/reports/mission-21/evidence/web-sidebar-chat.png`
- `docs/reports/mission-21/evidence/web-chat-shell.png`
- `docs/reports/mission-21/evidence/web-new-chat-modal.png`
- `docs/reports/mission-21/evidence/web-chat-sidebar-proof.json`
- `docs/reports/mission-21/evidence/web-chat-shell-proof.json`

## Cleanup and limits

- Two disposable Scripta staging users created for the probe were deleted via
  the staging GoTrue admin API (`DELETE /admin/users/<id>` -> `200`); public
  rows referencing their UUIDs: none; Tuwunel accounts deactivated with erase
  (`200`, `deactivated: true`). Their `matrix_accounts` rows remain as
  schema-required tombstones with `owner_user_id = null` and state
  `deactivated`. Local credential/gate/temp files were removed.
- The Chrome virtual browser used Web Locks, IndexedDB, and the checked-in
  WasmCrypto worker for the chat device; the probe did not exchange a message
  between two humans on staging (that two-home property is covered by the
  Mission 21 local E2E suites). It proves the staging web surface exposes the
  encrypted chat client, provisions/uses the live Tuwunel homeserver, and
  reaches the chat shell and new-chat modal.
- **Durability caveat:** env values in `backend.env`/`secrets.env` survive
  `deploy-sha`, but the relay unit in `/run` and the nftables rule are
  transient host state. Fold the relay service and the podman1->18008 firewall
  allow into node-a's NixOS config (`infra/node-a/staging.nix`) before a host
  reboot.
- `MATRIX_IDENTITY_RESET=off` on staging; the identity-reset email sender
  remains a Mission 21 owner gate (D-EMAIL-SENDER).
