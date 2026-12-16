# Portable, Choir-independent NixOS module for a stock Synapse Matrix homeserver
# + local PostgreSQL database configured with Scripta's chat security invariants:
#   - Open registration off; provisioning via registration_shared_secret only.
#   - Password sign-in off (only_for_reauth); short-lived EdDSA (Ed25519) JWT login only.
#   - URL previews off, presence off, public rooms off, metrics off, no trusted key notary.
#   - All secrets read from runtime files outside /nix/store.
{ config, lib, pkgs, ... }:
let
  cfg = config.scripta.matrixSynapse;
  runtimeJwtYaml = "/run/scripta-matrix-synapse/login-jwt.yaml";
  signingKeyPath = "/var/lib/matrix-synapse/homeserver.signing.key";

  renderRuntimeConfig = pkgs.writeShellScript "scripta-synapse-render-config" ''
    set -euo pipefail
    export PATH="${lib.makeBinPath [ pkgs.coreutils ]}:$PATH"
    umask 077
    mkdir -p /run/scripta-matrix-synapse /var/lib/matrix-synapse
    if [ ! -s ${lib.escapeShellArg cfg.jwtPublicKeyFile} ]; then
      echo "scripta.matrixSynapse: missing jwtPublicKeyFile (${cfg.jwtPublicKeyFile})" >&2
      exit 1
    fi
    if [ ! -s ${lib.escapeShellArg cfg.registrationSharedSecretFile} ]; then
      echo "scripta.matrixSynapse: missing registrationSharedSecretFile (${cfg.registrationSharedSecretFile})" >&2
      exit 1
    fi
    if [ ! -s ${signingKeyPath} ]; then
      key_id="a_$(${pkgs.openssl}/bin/openssl rand -hex 3)"
      key_seed="$(${pkgs.openssl}/bin/openssl rand -base64 32 | tr -d '=\n')"
      printf 'ed25519 %s %s\n' "$key_id" "$key_seed" > ${signingKeyPath}
      chown matrix-synapse:matrix-synapse ${signingKeyPath}
      chmod 0600 ${signingKeyPath}
    fi
    for secret in macaroon_secret_key form_secret; do
      target="/var/lib/matrix-synapse/$secret"
      if [ ! -s "$target" ]; then
        ${pkgs.openssl}/bin/openssl rand -hex 32 | tr -d '\n' > "$target"
        chown matrix-synapse:matrix-synapse "$target"
        chmod 0600 "$target"
      fi
    done
    {
      echo "jwt_config:"
      echo "  enabled: true"
      echo "  algorithm: EdDSA"
      echo "  issuer: \"${cfg.jwtIssuer}\""
      echo "  audiences: [\"${cfg.serverName}\"]"
      echo "  subject_claim: sub"
      echo "  secret: |"
      ${pkgs.gnused}/bin/sed 's/^/    /' ${lib.escapeShellArg cfg.jwtPublicKeyFile}
      printf 'registration_shared_secret: %s\n' "$(${pkgs.python3}/bin/python3 -c 'import json, sys; print(json.dumps(open(sys.argv[1], "r", encoding="utf-8").read().rstrip("\r\n")))' ${lib.escapeShellArg cfg.registrationSharedSecretFile})"
      echo "macaroon_secret_key: \"$(cat /var/lib/matrix-synapse/macaroon_secret_key)\""
      echo "form_secret: \"$(cat /var/lib/matrix-synapse/form_secret)\""
    } > ${runtimeJwtYaml}.tmp
    chown matrix-synapse:matrix-synapse ${runtimeJwtYaml}.tmp
    chmod 0600 ${runtimeJwtYaml}.tmp
    mv -f ${runtimeJwtYaml}.tmp ${runtimeJwtYaml}
  '';
in
{
  options.scripta.matrixSynapse = {
    enable = lib.mkEnableOption "Scripta-hardened Synapse Matrix homeserver";

    serverName = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "matrix-b.example.org";
      description = "Matrix server_name (the suffix after ':' in user and room IDs).";
    };

    jwtIssuer = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "chat-identity/home-b";
      description = "Expected 'iss' claim in EdDSA (Ed25519) login JWTs minted by the backend identity bridge.";
    };

    jwtPublicKeyFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      description = "Runtime path (outside /nix/store) to the Ed25519 PEM public key verifying org.matrix.login.jwt tokens.";
    };

    registrationSharedSecretFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      description = "Runtime path (outside /nix/store) to the shared secret used by the identity bridge for /_synapse/admin/v1/register.";
    };

    bindAddresses = lib.mkOption {
      type = lib.types.listOf lib.types.nonEmptyStr;
      default = [ "0.0.0.0" ];
      description = "IP addresses Synapse binds to behind the TLS reverse proxy.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 8008;
      description = "HTTP listener port behind the TLS reverse proxy.";
    };

    federationDomainWhitelist = lib.mkOption {
      type = lib.types.nullOr (lib.types.listOf lib.types.nonEmptyStr);
      default = null;
      description = "Optional allowlist of remote Matrix server names permitted to federate (null allows general federation).";
    };

    uid = lib.mkOption {
      type = lib.types.nullOr lib.types.int;
      default = null;
      description = "Optional UID override for matrix-synapse (null uses nixpkgs static UID 224).";
    };

    gid = lib.mkOption {
      type = lib.types.nullOr lib.types.int;
      default = null;
      description = "Optional GID override for matrix-synapse (null uses nixpkgs static GID 224).";
    };
  };

  config = lib.mkIf cfg.enable {
    users.users.matrix-synapse =
      lib.optionalAttrs (cfg.uid != null) { uid = lib.mkForce cfg.uid; };
    users.groups.matrix-synapse =
      lib.optionalAttrs (cfg.gid != null) { gid = lib.mkForce cfg.gid; };

    services.postgresql = {
      enable = true;
      package = pkgs.postgresql_17;
      initialScript = pkgs.writeText "synapse-db-init.sql" ''
        CREATE ROLE "matrix-synapse" WITH LOGIN;
        CREATE DATABASE "matrix-synapse" WITH OWNER "matrix-synapse"
          TEMPLATE template0 LC_COLLATE = "C" LC_CTYPE = "C" ENCODING = "UTF8";
      '';
    };

    services.matrix-synapse = {
      enable = true;
      extras = [ "jwt" ];
      plugins = [ pkgs.python3Packages.authlib ];
      extraConfigFiles = [ runtimeJwtYaml ];
      settings = {
        server_name = cfg.serverName;
        public_baseurl = "https://${cfg.serverName}";
        signing_key_path = signingKeyPath;
        database = {
          name = "psycopg2";
          args = {
            user = "matrix-synapse";
            database = "matrix-synapse";
            cp_min = 2;
            cp_max = 8;
          };
        };
        listeners = [{
          port = cfg.port;
          bind_addresses = cfg.bindAddresses;
          type = "http";
          tls = false;
          x_forwarded = true;
          resources = [{
            names = [ "client" "federation" ];
            compress = false;
          }];
        }];
        trusted_key_servers = [ ];
        suppress_key_server_warning = true;
        enable_registration = false;
        password_config.enabled = "only_for_reauth";
        refreshable_access_token_lifetime = "15m";
        url_preview_enabled = false;
        presence.enabled = false;
        allow_public_rooms_over_federation = false;
        allow_public_rooms_without_auth = false;
        require_auth_for_profile_requests = true;
        limit_profile_requests_to_users_who_share_rooms = true;
        enable_metrics = false;
        report_stats = false;
      } // lib.optionalAttrs (cfg.federationDomainWhitelist != null) {
        federation_domain_whitelist = cfg.federationDomainWhitelist;
      };
    };

    systemd.services.matrix-synapse = {
      after = [ "postgresql.service" ];
      requires = [ "postgresql.service" ];
      serviceConfig = {
        RuntimeDirectory = lib.mkForce "matrix-synapse scripta-matrix-synapse";
        RuntimeDirectoryMode = "0750";
        ExecStartPre = lib.mkBefore [ "+${renderRuntimeConfig}" ];
      };
    };
  };
}
