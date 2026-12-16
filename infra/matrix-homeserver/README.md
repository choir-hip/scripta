# Portable NixOS Matrix Homeserver Modules

Reusable, platform-independent NixOS modules for running a stock Matrix
homeserver configured with Scripta's chat security invariants:

- **Tuwunel** (`tuwunel.nix` → `nixosModules.matrix-tuwunel`): single Rust
  binary with built-in RocksDB (~128–256 MB RAM minimum).
- **Synapse** (`synapse.nix` → `nixosModules.matrix-synapse`): stock Synapse +
  local PostgreSQL 17 (~512 MB–1 GB RAM minimum).

Both modules enforce:
- Open registration disabled (`/_synapse/admin/v1/register` shared secret only,
  never exposed on public reverse-proxy routes).
- Password sign-in disabled; short-lived (60 s) **`EdDSA` (Ed25519)** JWT
  login (`org.matrix.login.jwt`) minted by the Scripta backend identity bridge.
- Presence disabled, public room directory over federation disabled, URL
  previews disabled, and no trusted key notary (`trusted_servers` /
  `trusted_key_servers` empty).
- Runtime secret files read from paths outside `/nix/store` (compatible with
  systemd credentials, sops/agenix, or Choir's read-only service-VM secrets
  drive `/run/choir-secrets/`).

## Usage in any NixOS host or microVM

```nix
{
  imports = [ scripta.nixosModules.matrix-tuwunel ];

  scripta.matrixTuwunel = {
    enable = true;
    serverName = "matrix.example.org";
    jwtIssuer = "chat-identity/example";
    jwtPublicKeyFile = "/run/secrets/login-jwt.pub.pem";
    registrationSharedSecretFile = "/run/secrets/registration-shared-secret";
    port = 8008;
  };
}
```

Put a TLS reverse proxy (such as Caddy) in front on port 443 forwarding
`/_matrix/*` to port `8008`, serving `/.well-known/matrix/server`
(`{"m.server": "matrix.example.org:443"}`) and `/.well-known/matrix/client`,
and blocking `/_synapse/admin/*` from public ingress.

## Measured Live Firecracker Footprint (2026-12-16)

Both modules were deployed inside jailed Firecracker microVMs on separate
bare-metal hosts (`Tuwunel 1.9.4 + RocksDB` on `node-a` at
`matrix-a.choir-ip.com` and `Synapse 1.162.0 + PostgreSQL 17` on `node-b` at
`matrix-b.choir-ip.com`) and verified end-to-end for Let's Encrypt TLS,
443-only `.well-known` discovery, public `/_synapse/admin/*` blocking (`403`),
password-login refusal, `EdDSA` (Ed25519) JWT login, and bidirectional
cross-node `m.room.encrypted` federation:

| Homeserver + DB | Configured RAM / Disk | Firecracker RSS | CPU Time | Persistent Disk |
| --- | --- | ---: | ---: | ---: |
| Tuwunel `1.9.4` + RocksDB | 512 MiB / 4 GiB | **412.9 MiB** (`207 MiB` cold) | 73.61 s | **68.4 MiB** |
| Synapse `1.162.0` + PG 17 | 1024 MiB / 8 GiB | **698.3 MiB** | 114.38 s | **139.2 MiB** |

`tuwunel.nix` automatically emits Tuwunel `1.9.x` flat `[global]` keys or
`2.x` nested tables based on `cfg.package.version`, with
`error_on_unknown_config_opts = true` so key drift fails fast at startup.
