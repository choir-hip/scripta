# Mike staging on node-a: the repository's own docker-compose stack under
# rootful Podman (Docker would set the kernel's FORWARD policy to DROP and
# cut off the workstation VMs' NAT), with Caddy terminating TLS for
# choir-ip.com on 80/443, behind Cloudflare's proxy. Published links
# (docs/publishing.md) are served at https://<token>.choir.chat, also through
# Cloudflare, with a Cloudflare Origin CA certificate for *.choir.chat:
#
#   /var/lib/publication-tls/{cert,key}.pem   the origin certificate (root:caddy; the key never leaves node-a)
#
#   /var/lib/mike-staging/src          the tree being served: a commit of main (deploy-sha) or an rsync
#   /var/lib/mike-staging/src.prev     the tree before the last deploy-sha, restored if it fails
#   /var/lib/mike-staging/repo         a bare clone of the public GitHub repository
#   /var/lib/mike-staging/secrets.env  compose-level secrets, generated once
#   /var/lib/mike-staging/app.env      backend secrets, generated once
#   /var/lib/mike-staging/backend.env  model and search keys, copied in by the operator
#   /var/lib/mike-staging/workstation.env  the owner's workstation VM, written by owner-link
#   /var/lib/mike-staging/backups/<time>/  daily: postgres.dump (restore-checked) and storage.tar.zst
#   mike-staging deploy | deploy-sha <sha> | reload-env | up | down | ps | logs [svc] | owner-link <email> | api <email> <METHOD> <path> [curl args] | backup | health
#
# GitHub Actions deploys main through `deploy-sha` (.github/workflows/deploy-staging.yml),
# as the mike-deploy user whose key may run nothing else.
{ lib, pkgs, workstationVms, ... }:

let
  domain = "choir-ip.com";
  # Published links' own registrable domain, so a published page cannot reach
  # the app's cookies. Wildcard DNS (proxied) points here.
  publicationDomain = "choir.chat";
  publicationPort = 3002;
  publicationTls = "/var/lib/publication-tls";
  # Cloudflare's edge addresses (https://www.cloudflare.com/ips/). Only a
  # request from one of these may name its client in CF-Connecting-IP.
  cloudflareRanges = [
    "173.245.48.0/20" "103.21.244.0/22" "103.22.200.0/22" "103.31.4.0/22"
    "141.101.64.0/18" "108.162.192.0/18" "190.93.240.0/20" "188.114.96.0/20"
    "197.234.240.0/22" "198.41.128.0/17" "162.158.0.0/15" "104.16.0.0/13"
    "104.24.0.0/14" "172.64.0.0/13" "131.0.72.0/22"
    "2400:cb00::/32" "2606:4700::/32" "2803:f800::/32" "2405:b500::/32"
    "2405:8100::/32" "2a06:98c0::/29" "2c0f:f248::/32"
  ];
  # Every upstream sees exactly one address, the client's: the gate and the
  # backend read the first X-Forwarded-For entry, and an appended header
  # would let a visitor put 127.0.0.1 there.
  clientIp = "header_up X-Forwarded-For {client_ip}";
  root = "/var/lib/mike-staging";
  overrideFile = ./staging/compose.override.yml;
  repoUrl = "https://github.com/choir-hip/scripta.git";
  # The private half is the STAGING_DEPLOY_KEY secret in GitHub Actions.
  deployKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMcYQsagy/DP5CBDNQANFALDxb06V5kcu80CjslAvLbZ github-actions mike staging deploy";
  # The VMs handed out one per account: every workstation but the owner's.
  workstationPool = lib.filter (name: name != "ws-owner") workstationVms;

  stagingTool = pkgs.writeShellApplication {
    name = "mike-staging";
    runtimeInputs = with pkgs; [ coreutils findutils gnutar zstd openssl gnugrep curl jq git util-linux podman docker-compose ];
    text = ''
      export DOCKER_HOST=unix:///run/podman/podman.sock
      compose() {
        docker-compose --project-name mike --project-directory ${root}/src \
          -f ${root}/src/docker-compose.yml -f ${overrideFile} --env-file ${root}/secrets.env "$@"
      }
      rand() { openssl rand -hex 32; }
      b64() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

      ensure_secrets() {
        umask 077
        if [ ! -f ${root}/secrets.env ]; then
          jwt_secret=$(rand)
          # A service_role JWT signed with GoTrue's secret (HS256, ten years).
          header=$(printf '{"alg":"HS256","typ":"JWT"}' | b64)
          payload=$(printf '{"iss":"mike-staging","role":"service_role","exp":%s}' "$(( $(date +%s) + 315360000 ))" | b64)
          sig=$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -hmac "$jwt_secret" -binary | b64)
          {
            echo "POSTGRES_PASSWORD=$(rand)"
            # GoTrue's database role password comes from docker/db-init/roles.sql;
            # the database is reachable only inside the compose network.
            echo "GOTRUE_DB_PASSWORD=postgres"
            echo "GOTRUE_JWT_SECRET=$jwt_secret"
            echo "AUTH_SERVICE_KEY=$header.$payload.$sig"
            echo "STORAGE_ACCESS_KEY=mike$(openssl rand -hex 8)"
            echo "STORAGE_SECRET_KEY=$(rand)"
            echo "FRONTEND_URL=https://${domain}"
            echo "AUTH_PUBLIC_URL=https://${domain}/gotrue"
            echo "API_PUBLIC_URL=https://${domain}/api"
            echo "BACKEND_PORT=127.0.0.1:3001"
            echo "FRONTEND_PORT=127.0.0.1:3000"
            echo "AUTH_PORT=127.0.0.1:54321"
            # Open signup without email confirmation: staging is for the owner
            # and their partner to try, and it has no outgoing mail (Mailpit).
            echo "GOTRUE_DISABLE_SIGNUP=false"
            echo "GOTRUE_MAILER_AUTOCONFIRM=true"
            echo "GOTRUE_EXTERNAL_GOOGLE_ENABLED=false"
            echo "SENTRY_DISABLED=true"
          } > ${root}/secrets.env
        fi
        if [ ! -f ${root}/app.env ]; then
          {
            echo "USER_API_KEYS_ENCRYPTION_SECRET=$(rand)"
            echo "DOWNLOAD_SIGNING_SECRET=$(rand)"
            echo "AUTH_HANDOFF_ENCRYPTION_SECRET=$(rand)"
            echo "ALLOWED_ORIGINS=https://${domain}"
          } > ${root}/app.env
        fi
        if ! grep -q '^PUBLICATION_SECRET=' ${root}/app.env; then
          echo "PUBLICATION_SECRET=$(rand)" >> ${root}/app.env
        fi
      }

      # The compose root .env is the backend's env_file.
      write_backend_env() {
        umask 077
        {
          cat ${root}/app.env
          if [ -f ${root}/backend.env ]; then cat ${root}/backend.env; fi
          # The owner's account and VM (owner-link writes them).
          if [ -f ${root}/workstation.env ]; then
            grep -E '^WORKSTATION_(USER_IDS|NAME)=' ${root}/workstation.env || true
          fi
          # Every account gets its own VM: the owner's above, the rest from
          # the pool (infra/node-a/workstations.nix). {vm} is the VM's name.
          echo "WORKSTATION_POOL=${lib.concatStringsSep "," workstationPool}"
          echo "WORKSTATION_SSH_PROXY_COMMAND=node /app/dist/lib/workstation/vsockProxy.js /run/mike-workstations/{vm}.sock 22"
          echo "WORKSTATION_SSH_IDENTITY_FILE=/run/workstation-key/harness_ed25519"
          echo "WORKSTATION_SNAPSHOT_SOCKET=/run/mike-workstations/control.sock"
          echo "VAULT_CONTROL_SOCKET=/run/mike-vault/control.sock"
          echo "PUBLISHING=open"
          echo "PUBLICATION_BASE_URL=https://${publicationDomain}"
          echo "PUBLICATION_PORT=${toString publicationPort}"
        } > ${root}/src/.env
        # A private stack reports errors to no one.
        echo "SENTRY_DISABLED=true" >> ${root}/src/.env
      }

      deploy() {
        ensure_secrets
        write_backend_env
        GIT_SHA=$(cat ${root}/src/.git-sha 2>/dev/null || echo unknown)
        export GIT_SHA
        # The vault's sealing key, read from the vault itself (not the
        # backend) and pinned into the web app's build: a backend that hands
        # browsers another key is refused there, and a production build
        # without a pin stores nothing (docs/vault.md). A build argument, so
        # it is exported for compose rather than written to src/.env.
        VAULT_SEAL_KEY_SHA256=$(curl -fsS -m 10 --unix-socket /run/mike-vault/control.sock http://vault/v1/seal-key | jq -r '.sha256 // empty' || true)
        if ! grep -Eqx '[0-9a-f]{64}' <<<"$VAULT_SEAL_KEY_SHA256"; then
          echo "deploy: could not read the vault's key fingerprint; is mike-vault running?" >&2
          return 1
        fi
        export VAULT_SEAL_KEY_SHA256
        compose build
        compose up -d --remove-orphans
      }

      # Public endpoints through Caddy and TLS, then the disk.
      check_health() {
        local failed=0 code path used
        # /__gate is Caddy and the password gate; /api/health goes through the
        # frontend to the backend. Neither needs the password.
        for path in /__gate /api/health /gotrue/health; do
          code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "https://${domain}$path" || true)
          if [ "$code" != 200 ]; then echo "unhealthy: $path returned $code" >&2; failed=1; fi
        done
        used=$(df --output=pcent / | tail -1 | tr -dc 0-9)
        if [ "$used" -ge 85 ]; then echo "disk: / is $used% full" >&2; failed=1; fi
        return "$failed"
      }

      # A fresh stack takes a while to answer; give it five minutes.
      wait_healthy() {
        local tries=30
        while [ "$tries" -gt 0 ]; do
          if check_health 2>/dev/null; then return 0; fi
          tries=$((tries - 1))
          sleep 10
        done
        check_health
      }

      cmd=''${1:-}
      case "$cmd" in
        deploy) deploy ;;
        deploy-sha)
          # Serves one commit of main exactly as GitHub has it. Refuses a
          # commit that is not on main, and one older than what is served.
          sha=''${2:-}
          if ! grep -Eqx '[0-9a-f]{40}' <<<"$sha"; then echo "deploy-sha: need a full commit sha" >&2; exit 2; fi
          exec 9>${root}/deploy.lock
          if ! flock -w 3600 9; then echo "deploy-sha: another deploy still holds the lock" >&2; exit 1; fi
          repo=${root}/repo
          if [ ! -d "$repo" ]; then git init -q --bare "$repo" && git -C "$repo" remote add origin ${repoUrl}; fi
          git -C "$repo" fetch -q --no-tags origin +refs/heads/main:refs/remotes/origin/main
          if ! git -C "$repo" cat-file -e "$sha^{commit}" 2>/dev/null || ! git -C "$repo" merge-base --is-ancestor "$sha" origin/main; then
            echo "deploy-sha: $sha is not on main" >&2; exit 1
          fi
          current=$(cat ${root}/src/.git-sha 2>/dev/null || true)
          if [ "$current" = "$sha" ]; then echo "deploy-sha: $sha is already served"; exit 0; fi
          if [ -n "$current" ] && git -C "$repo" cat-file -e "$current^{commit}" 2>/dev/null \
            && git -C "$repo" merge-base --is-ancestor "$sha" "$current"; then
            echo "deploy-sha: $current, a later commit, is already served"; exit 0
          fi
          rm -rf ${root}/src.new && mkdir -p ${root}/src.new
          git -C "$repo" archive "$sha" | tar -x -C ${root}/src.new
          echo "$sha" > ${root}/src.new/.git-sha
          rm -rf ${root}/src.prev
          if [ -d ${root}/src ]; then mv ${root}/src ${root}/src.prev; fi
          mv ${root}/src.new ${root}/src
          if deploy && wait_healthy; then
            echo "deployed $sha"
          else
            echo "deploy-sha: $sha failed; restoring $(cat ${root}/src.prev/.git-sha 2>/dev/null || echo the previous tree)" >&2
            if [ -d ${root}/src.prev ]; then
              rm -rf ${root}/src.failed && mv ${root}/src ${root}/src.failed && mv ${root}/src.prev ${root}/src
              deploy >&2 || true
            fi
            exit 1
          fi ;;
        reload-env)
          # After backend.env changes (scripts/staging-env.sh): rebuild src/.env
          # and restart the backend with it, nothing else.
          exec 9>${root}/deploy.lock
          if ! flock -w 600 9; then echo "reload-env: a deploy still holds the lock" >&2; exit 1; fi
          write_backend_env
          compose up -d --no-deps --force-recreate backend ;;
        up) compose up -d ;;
        down) compose down ;;
        ps) compose ps ;;
        logs) shift; compose logs --tail=200 "$@" ;;
        compose) shift; compose "$@" ;;
        owner-link)
          # A one-time sign-in link for an account (created if missing, with
          # no password). Prints the link; nothing is emailed.
          email=''${2:?email}
          service_key=$(grep '^AUTH_SERVICE_KEY=' ${root}/secrets.env | cut -d= -f2-)
          api=http://127.0.0.1:54321
          curl -fsS -X POST "$api/admin/users" -H "Authorization: Bearer $service_key" -H 'Content-Type: application/json' \
            -d "$(jq -n --arg e "$email" '{email:$e, email_confirm:true}')" >/dev/null 2>&1 || true
          link=$(curl -fsS -X POST "$api/admin/generate_link" -H "Authorization: Bearer $service_key" -H 'Content-Type: application/json' \
            -d "$(jq -n --arg e "$email" --arg r "https://${domain}/auth/callback" '{type:"magiclink", email:$e, redirect_to:$r}')")
          # The owner gets the host's workstation VM (infra/node-a/workstations.nix).
          user_id=$(jq -r '.id // .user.id // empty' <<<"$link")
          if [ -n "$user_id" ] && ! grep -qs "^WORKSTATION_USER_IDS=$user_id\$" ${root}/workstation.env; then
            umask 077
            {
              echo "WORKSTATION_USER_IDS=$user_id"
              echo "WORKSTATION_NAME=ws-owner"
            } > ${root}/workstation.env
            write_backend_env
            compose up -d backend >&2
          fi
          jq -r '.action_link // .properties.action_link' <<<"$link" ;;
        api)
          # Calls the backend as an existing account, from this host:
          #   mike-staging api <email> <METHOD> <path> [curl args...]
          # The session comes from GoTrue's admin API (a magic link verified
          # here), so no password is used; it never leaves this host and is
          # cached, 0600, until it expires. Requests go to the backend's
          # loopback port, behind the gate. A presigned storage upload goes
          # to 127.0.0.1:9000 with `Host: ${domain}`, the host it was signed
          # for. Accounts are never created here; owner-link does that.
          email=''${2:?email}; method=''${3:?method}; path=''${4:?path}; shift 4
          auth=http://127.0.0.1:54321
          umask 077
          mkdir -p ${root}/api-sessions
          cache=${root}/api-sessions/$(printf '%s' "$email" | sha256sum | cut -c1-16)
          if [ ! -f "$cache" ] || [ "$(jq -r '.expires_at // 0' "$cache")" -le $(( $(date +%s) + 60 )) ]; then
            admin=$(mktemp)
            trap 'rm -f "$admin"' EXIT
            printf 'Authorization: Bearer %s\n' "$(grep '^AUTH_SERVICE_KEY=' ${root}/secrets.env | cut -d= -f2-)" > "$admin"
            found=$(curl -fsS -G "$auth/admin/users" -H "@$admin" \
              --data-urlencode "filter=$email" --data-urlencode per_page=1000 \
              | jq --arg e "$email" '[.users[] | select((.email // "" | ascii_downcase) == ($e | ascii_downcase))] | length')
            if [ "$found" != 1 ]; then echo "no staging account for that email" >&2; exit 1; fi
            hashed=$(curl -fsS -X POST "$auth/admin/generate_link" -H "@$admin" -H 'Content-Type: application/json' \
              -d "$(jq -n --arg e "$email" '{type:"magiclink", email:$e}')" | jq -r '.hashed_token // .properties.hashed_token')
            curl -fsS -X POST "$auth/verify" -H 'Content-Type: application/json' \
              -d "$(jq -n --arg h "$hashed" '{type:"magiclink", token_hash:$h}')" \
              | jq '{access_token, expires_at}' > "$cache.new"
            mv "$cache.new" "$cache"
            rm -f "$admin"
          fi
          # The token reaches curl in a file, not on its command line.
          header=$(mktemp)
          trap 'rm -f "$header"' EXIT
          jq -r '"Authorization: Bearer " + .access_token' "$cache" > "$header"
          curl -sS -X "$method" "http://127.0.0.1:3001$path" -H "@$header" "$@" ;;
        backup)
          # A dump that has not been restored is a hope, not a backup: each
          # one is restored into a scratch database and its tables counted.
          dest=${root}/backups/$(date -u +%Y%m%dT%H%M%SZ)
          mkdir -p "$dest"
          chmod 700 ${root}/backups
          podman exec mike-db-1 pg_dump -U postgres -Fc postgres > "$dest/postgres.dump"
          podman exec mike-db-1 sh -c 'dropdb -U postgres --if-exists restore_check && createdb -U postgres restore_check'
          podman exec -i mike-db-1 pg_restore -U postgres --no-owner -d restore_check < "$dest/postgres.dump" 2> "$dest/restore.log" || true
          tables=$(podman exec mike-db-1 psql -U postgres -d restore_check -tAc "select count(*) from information_schema.tables where table_schema = 'public'")
          live=$(podman exec mike-db-1 psql -U postgres -d postgres -tAc "select count(*) from information_schema.tables where table_schema = 'public'")
          podman exec mike-db-1 dropdb -U postgres restore_check
          echo "public tables: live $live, restored $tables" > "$dest/restore-check.txt"
          if [ "$tables" != "$live" ]; then echo "backup restore check FAILED: $(cat "$dest/restore-check.txt")" >&2; exit 1; fi
          tar -C /var/lib/containers/storage/volumes/mike_storage_data/_data -cf - . | zstd -q -T0 > "$dest/storage.tar.zst"
          # Keep fourteen days.
          find ${root}/backups -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +
          echo "backup $dest: $(du -sh "$dest" | cut -f1), $(cat "$dest/restore-check.txt")" ;;
        health)
          # A deploy restarts containers on purpose; leave it alone.
          exec 9>${root}/deploy.lock
          if ! flock -n 9; then echo "deploy in progress; health check skipped"; exit 0; fi
          if ! check_health; then
            # Start whatever stopped; a crash loop stays visible in the journal.
            compose up -d >&2 || true
            exit 1
          fi
          echo "healthy" ;;
        *) echo "usage: mike-staging deploy|deploy-sha <sha>|reload-env|up|down|ps|logs [svc]|compose ...|owner-link <email>|api <email> <METHOD> <path> [curl args]|backup|health" >&2; exit 2 ;;
      esac
    '';
  };
  # The only thing the deploy key may do: `deploy <sha>`, as root via sudo.
  deployCommand = pkgs.writeShellScript "mike-staging-deploy-command" ''
    set -euf
    # shellcheck disable=SC2086
    set -- ''${SSH_ORIGINAL_COMMAND:-}
    if [ "$#" = 2 ] && [ "$1" = deploy ] && printf '%s' "$2" | ${pkgs.gnugrep}/bin/grep -Eqx '[0-9a-f]{40}'; then
      exec /run/wrappers/bin/sudo -n ${stagingTool}/bin/mike-staging deploy-sha "$2"
    fi
    echo "usage: deploy <full commit sha>" >&2
    exit 2
  '';
in
{
  users.users.mike-deploy = {
    isSystemUser = true;
    group = "mike-deploy";
    home = "/var/empty";
    # sshd runs the forced command through the login shell.
    shell = pkgs.bash;
    openssh.authorizedKeys.keys = [ ''restrict,command="${deployCommand}" ${deployKey}'' ];
  };
  users.groups.mike-deploy = { };
  security.sudo.extraRules = [{
    users = [ "mike-deploy" ];
    commands = [{ command = "${stagingTool}/bin/mike-staging deploy-sha *"; options = [ "NOPASSWD" ]; }];
  }];

  virtualisation.podman = {
    enable = true;
    dockerSocket.enable = true;
    defaultNetwork.settings.dns_enabled = true;
  };
  virtualisation.containers.containersConf.settings.network.firewall_driver = "nftables";

  systemd.tmpfiles.rules = [
    "d ${root} 0700 root root -"
    "d ${root}/src 0755 root root -"
    "d ${publicationTls} 0750 root caddy -"
  ];

  # Bring the stack back after a reboot (images and volumes persist).
  systemd.services.mike-staging = {
    description = "Mike staging stack (docker-compose on Podman)";
    after = [ "podman.socket" "network-online.target" ];
    wants = [ "network-online.target" ];
    requires = [ "podman.socket" ];
    wantedBy = [ "multi-user.target" ];
    unitConfig.ConditionPathExists = "${root}/secrets.env";
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${stagingTool}/bin/mike-staging up";
      TimeoutStartSec = 900;
    };
  };

  systemd.services.mike-staging-backup = {
    description = "Back up Mike staging (Postgres, restore-checked, and object storage)";
    unitConfig.ConditionPathExists = "${root}/secrets.env";
    serviceConfig = { Type = "oneshot"; ExecStart = "${stagingTool}/bin/mike-staging backup"; };
  };
  systemd.timers.mike-staging-backup = {
    wantedBy = [ "timers.target" ];
    timerConfig = { OnCalendar = "*-*-* 03:30:00"; RandomizedDelaySec = "20m"; Persistent = true; };
  };
  systemd.services.mike-staging-health = {
    description = "Check Mike staging from the public URL";
    unitConfig.ConditionPathExists = "${root}/secrets.env";
    serviceConfig = { Type = "oneshot"; ExecStart = "${stagingTool}/bin/mike-staging health"; };
  };
  systemd.timers.mike-staging-health = {
    wantedBy = [ "timers.target" ];
    timerConfig = { OnBootSec = "5m"; OnUnitActiveSec = "5m"; };
  };

  services.caddy = {
    enable = true;
    email = "staging@${domain}";
    globalConfig = ''
      servers {
        # The OVH load balancer (147.135.24.51) connects from 10.88.0.0/16
        # (its /natIp) and sends a PROXY header naming the real peer, here
        # Cloudflare. Only that range may set the address; a header from
        # anyone else is ignored and the connection still accepted. Caddy
        # listens dual-stack, so the range is also written IPv4-mapped.
        listener_wrappers {
          proxy_protocol {
            allow 10.88.0.0/16 ::ffff:10.88.0.0/112
          }
          tls
        }
        trusted_proxies static ${lib.concatStringsSep " " cloudflareRanges}
        client_ip_headers CF-Connecting-IP
      }
    '';
    virtualHosts.${domain}.extraConfig = ''
      encode zstd gzip
      # The whole site sits behind the shared password (./gate.nix); only
      # the gate itself, robots.txt and the health endpoints answer without it.
      @gated not path /__gate /__gate/* /robots.txt /api/health /gotrue/health
      forward_auth @gated 127.0.0.1:9180 {
        uri /verify
        ${clientIp}
      }
      handle /__gate {
        reverse_proxy 127.0.0.1:9180 {
          ${clientIp}
        }
      }
      # A private staging site: nothing here is for search engines.
      handle /robots.txt {
        respond "User-agent: *
Disallow: /
" 200
      }
      # GoTrue, for email links and OAuth callbacks.
      handle_path /gotrue/* {
        reverse_proxy 127.0.0.1:54321 {
          ${clientIp}
        }
      }
      # Presigned S3 requests (path-style, bucket "mike") go to RustFS with the
      # host and path they were signed for.
      @s3 {
        path /mike/*
        query X-Amz-Algorithm=*
      }
      handle @s3 {
        request_body {
          max_size 110MB
        }
        reverse_proxy 127.0.0.1:9000 {
          ${clientIp}
        }
      }
      handle {
        reverse_proxy 127.0.0.1:3000 {
          flush_interval -1
          ${clientIp}
        }
      }
      header {
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options nosniff
        Referrer-Policy strict-origin-when-cross-origin
        X-Robots-Tag "noindex, nofollow"
        -Server
        -X-Powered-By
      }
    '';
    # The content server, outside the gate: anyone with a link may open it.
    virtualHosts."*.${publicationDomain}" = {
      # Hostnames carry link tokens; keep them out of access logs.
      logFormat = "output discard";
      extraConfig = ''
        tls ${publicationTls}/cert.pem ${publicationTls}/key.pem
        reverse_proxy 127.0.0.1:${toString publicationPort} {
          ${clientIp}
        }
        header {
          -Server
        }
      '';
    };
  };

  networking.firewall.allowedTCPPorts = [ 80 443 ];
  # The podman module opens DNS on podman0 only; compose networks get their
  # own bridges (podman1, ...), and their containers resolve each other there.
  networking.firewall.extraInputRules = ''
    iifname "podman*" meta l4proto { tcp, udp } th dport 53 accept
  '';
  environment.systemPackages = [ stagingTool pkgs.docker-compose ];
}
