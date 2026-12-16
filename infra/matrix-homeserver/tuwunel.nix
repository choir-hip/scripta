# Portable, Choir-independent NixOS module for a stock Tuwunel Matrix homeserver
# configured with Scripta's chat security invariants:
#   - Open registration off; provisioning via registration_shared_secret only.
#   - Password sign-in off; short-lived EdDSA (Ed25519) JWT login only.
#   - Presence off, public room directory off, no trusted key notary.
#   - All secrets read from runtime files outside /nix/store.
{ config, lib, pkgs, ... }:
let
  cfg = config.scripta.matrixTuwunel;
  runtimeCfg = "/run/scripta-matrix-tuwunel/runtime.toml";
  format = pkgs.formats.toml { };
  isV2 = lib.versionAtLeast (cfg.package.version or "0") "2.0.0";

  baseSettings = {
    global = {
      server_name = cfg.serverName;
      database_path = "/var/lib/${cfg.stateDirectory}";
      trusted_servers = [ ];
      address = cfg.listenAddresses;
      port = [ cfg.port ];
      error_on_unknown_config_opts = true;
      well_known = {
        server = "${cfg.serverName}:443";
        client = "https://${cfg.serverName}";
      };
    } // (if isV2 then {
      registration = {
        enable = false;
        shared_secret_file = cfg.registrationSharedSecretFile;
      };
      authentication.login.with_password = false;
      directory.rooms.allow_over_federation = false;
      presence = {
        allow_local = false;
        allow_incoming = false;
        allow_outgoing = false;
      };
    } // lib.optionalAttrs (cfg.allowedRemoteServers != null) {
      federation.allowed_remote_server_names_experimental = cfg.allowedRemoteServers;
    } else {
      allow_registration = false;
      registration_shared_secret_file = cfg.registrationSharedSecretFile;
      login_with_password = false;
      allow_public_room_directory_over_federation = false;
      allow_local_presence = false;
      allow_incoming_presence = false;
      allow_outgoing_presence = false;
    } // lib.optionalAttrs (cfg.allowedRemoteServers != null) {
      allowed_remote_server_names_experimental = cfg.allowedRemoteServers;
    });
  };

  jwtSettings = {
    global.jwt = {
      enable = true;
      format = "EDDSA";
      algorithm = "EdDSA";
      audience = [ cfg.serverName ];
      issuer = [ cfg.jwtIssuer ];
      register_user = false;
      require_exp = true;
    };
  };

  baseConfigFile = format.generate "scripta-tuwunel-base.toml" baseSettings;
  jwtConfigFile = format.generate "scripta-tuwunel-jwt.toml" jwtSettings;

  renderRuntimeConfig = pkgs.writeShellScript "scripta-tuwunel-render-config" ''
    set -euo pipefail
    export PATH="${lib.makeBinPath [ pkgs.coreutils ]}:$PATH"
    umask 077
    mkdir -p /run/scripta-matrix-tuwunel
    if [ ! -s ${lib.escapeShellArg cfg.jwtPublicKeyFile} ]; then
      echo "scripta.matrixTuwunel: missing jwtPublicKeyFile (${cfg.jwtPublicKeyFile})" >&2
      exit 1
    fi
    if [ ! -s ${lib.escapeShellArg cfg.registrationSharedSecretFile} ]; then
      echo "scripta.matrixTuwunel: missing registrationSharedSecretFile (${cfg.registrationSharedSecretFile})" >&2
      exit 1
    fi
    {
      cat ${baseConfigFile}
      echo ""
      cat ${jwtConfigFile}
      printf 'key = """\n%s\n"""\n' "$(cat ${lib.escapeShellArg cfg.jwtPublicKeyFile})"
    } > ${runtimeCfg}.tmp
    chmod 0640 ${runtimeCfg}.tmp
    chown root:${cfg.group} ${runtimeCfg}.tmp
    mv -f ${runtimeCfg}.tmp ${runtimeCfg}
  '';
in
{
  options.scripta.matrixTuwunel = {
    enable = lib.mkEnableOption "Scripta-hardened Tuwunel Matrix homeserver";

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.matrix-tuwunel;
      description = "Tuwunel package to run.";
    };

    serverName = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "matrix-a.example.org";
      description = "Matrix server_name (the suffix after ':' in user and room IDs).";
    };

    jwtIssuer = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "chat-identity/home-a";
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

    listenAddresses = lib.mkOption {
      type = lib.types.listOf lib.types.nonEmptyStr;
      default = [ "0.0.0.0" ];
      description = "IP addresses Tuwunel binds to behind the TLS reverse proxy.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 8008;
      description = "HTTP listener port behind the TLS reverse proxy.";
    };

    allowedRemoteServers = lib.mkOption {
      type = lib.types.nullOr (lib.types.listOf lib.types.nonEmptyStr);
      default = null;
      description = "Optional regex allowlist of remote Matrix server names permitted to federate (null allows general federation).";
    };

    stateDirectory = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = "tuwunel";
      description = "Directory name under /var/lib for Tuwunel's RocksDB database.";
    };

    user = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = "tuwunel";
    };

    group = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = "tuwunel";
    };

    uid = lib.mkOption {
      type = lib.types.nullOr lib.types.int;
      default = 3901;
      description = "Optional fixed UID so persistent data disks keep ownership across immutable microVM image rebuilds.";
    };

    gid = lib.mkOption {
      type = lib.types.nullOr lib.types.int;
      default = 3901;
      description = "Optional fixed GID so persistent data disks keep ownership across immutable microVM image rebuilds.";
    };
  };

  config = lib.mkIf cfg.enable {
    users.users.${cfg.user} = {
      isSystemUser = true;
      group = cfg.group;
      home = "/var/lib/${cfg.stateDirectory}";
    } // lib.optionalAttrs (cfg.uid != null) { uid = cfg.uid; };

    users.groups.${cfg.group} =
      lib.optionalAttrs (cfg.gid != null) { gid = cfg.gid; };

    systemd.services.matrix-tuwunel = {
      description = "Tuwunel Matrix Homeserver (Scripta hardened)";
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = cfg.group;
        StateDirectory = cfg.stateDirectory;
        StateDirectoryMode = "0700";
        RuntimeDirectory = "scripta-matrix-tuwunel";
        RuntimeDirectoryMode = "0750";
        ExecStartPre = "+${renderRuntimeConfig}";
        ExecStart = "${lib.getExe cfg.package} --config ${runtimeCfg}";
        Restart = "on-failure";
        RestartSec = "5s";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        RestrictNamespaces = true;
        LockPersonality = true;
        LimitNOFILE = 65536;
      };
    };
  };
}
