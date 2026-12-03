#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_root=$(dirname "$script_dir")
env_file="$project_root/.env"
run_pre="false"
run_post="false"
errors=0
warnings=0

usage() {
  cat <<'EOF'
Usage: scripts/verify-deploy.sh [options]

Validate deployment configuration (.env, STUN/TURN, TURN/TLS certificates) and
running Docker Compose services.

Options:
  --pre             Run pre-deployment configuration checks only
  --post            Run post-deployment runtime health checks only
  --env-file FILE   Path to env file (default: project .env)
  -h, --help        Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --pre)
      run_pre="true"
      shift
      ;;
    --post)
      run_post="true"
      shift
      ;;
    --env-file)
      env_file=${2:-}
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "$run_pre" = "false" ] && [ "$run_post" = "false" ]; then
  run_pre="true"
  run_post="true"
fi

ok() { printf '[OK]   %s\n' "$1"; }
warn() { printf '[WARN] %s\n' "$1" >&2; warnings=$((warnings + 1)); }
fail() { printf '[FAIL] %s\n' "$1" >&2; errors=$((errors + 1)); }

read_env() {
  key=$1
  awk -v k="$key" '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    index($0, k "=") == 1 {
      val = substr($0, length(k) + 2)
      sub(/\r$/, "", val)
      if ((substr(val, 1, 1) == "'"'"'" && substr(val, length(val), 1) == "'"'"'") ||
          (substr(val, 1, 1) == "\"" && substr(val, length(val), 1) == "\"")) {
        val = substr(val, 2, length(val) - 2)
      }
      print val
      exit
    }
  ' "$env_file"
}

is_valid_port() {
  case "$1" in
    ""|*[!0-9]*) return 1 ;;
  esac
  [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

is_valid_ipv4() {
  printf '%s\n' "$1" | awk -F. '
    NF != 4 { exit 1 }
    { for (i = 1; i <= 4; i += 1) if ($i !~ /^[0-9]+$/ || $i > 255) exit 1 }
  '
}

symlink_escapes_dir() {
  target_file=$1
  base_dir=$2
  [ -L "$target_file" ] || return 1
  link_target=$(readlink "$target_file" 2>/dev/null || true)
  case "$link_target" in
    "" ) return 1 ;;
    /*)
      case "$link_target" in
        "$base_dir"/*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    ../*|*/../*|..)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

if [ ! -r "$env_file" ]; then
  fail "Env file not found or not readable: $env_file"
  exit 1
fi

app_bind=$(read_env APP_BIND); app_bind=${app_bind:-127.0.0.1}
app_port=$(read_env APP_PORT); app_port=${app_port:-8088}
stun_urls=$(read_env STUN_URLS)
turn_urls=$(read_env TURN_URLS)
turn_secret=$(read_env TURN_SHARED_SECRET)
turn_min_port=$(read_env TURN_MIN_PORT); turn_min_port=${turn_min_port:-49160}
turn_max_port=$(read_env TURN_MAX_PORT); turn_max_port=${turn_max_port:-49200}
turn_external_ip=$(read_env TURN_EXTERNAL_IP)
turn_detect_external_ip=$(read_env TURN_DETECT_EXTERNAL_IP); turn_detect_external_ip=${turn_detect_external_ip:-false}
turn_tls_cert_dir=$(read_env TURN_TLS_CERT_DIR)
turn_tls_bind=$(read_env TURN_TLS_BIND); turn_tls_bind=${turn_tls_bind:-0.0.0.0}
turn_tls_port=$(read_env TURN_TLS_PORT); turn_tls_port=${turn_tls_port:-443}
allow_local_ice="${ALLOW_LOCAL_ICE:-false}"

run_pre_checks() {
  echo "=== Pre-deployment verification ($env_file) ==="

  if [ -z "$turn_secret" ] || [ "$turn_secret" = "replace-with-at-least-32-random-characters" ] || [ "${#turn_secret}" -lt 32 ]; then
    fail "TURN_SHARED_SECRET must be set to a random secret with at least 32 characters"
  else
    ok "TURN_SHARED_SECRET is configured (${#turn_secret} chars)"
  fi

  if [ -z "$stun_urls" ]; then
    fail "STUN_URLS is empty; browsers will fall back to default STUN which may be unreachable"
  else
    case "$stun_urls" in
      *localhost*|*127.0.0.1*)
        if [ "$allow_local_ice" = "true" ]; then
          warn "STUN_URLS points to localhost ($stun_urls)"
        else
          fail "STUN_URLS points to localhost/127.0.0.1 ($stun_urls); remote browsers cannot reach it"
        fi
        ;;
      *example.com*)
        fail "STUN_URLS still contains placeholder domain example.com ($stun_urls)"
        ;;
      *)
        ok "STUN_URLS configured: $stun_urls"
        ;;
    esac
  fi

  if [ -z "$turn_urls" ]; then
    warn "TURN_URLS is empty; peers behind strict/symmetric NAT will not have TURN relay fallback"
  else
    case "$turn_urls" in
      *localhost*|*127.0.0.1*)
        if [ "$allow_local_ice" = "true" ]; then
          warn "TURN_URLS points to localhost ($turn_urls)"
        else
          fail "TURN_URLS points to localhost/127.0.0.1 ($turn_urls); remote browsers cannot reach it"
        fi
        ;;
      *example.com*)
        fail "TURN_URLS still contains placeholder domain example.com ($turn_urls)"
        ;;
      *)
        ok "TURN_URLS configured: $turn_urls"
        ;;
    esac
  fi

  if [ -n "$turn_external_ip" ]; then
    if is_valid_ipv4 "$turn_external_ip"; then
      ok "TURN_EXTERNAL_IP is a valid IPv4 address ($turn_external_ip)"
    else
      fail "TURN_EXTERNAL_IP is not a valid IPv4 address: $turn_external_ip"
    fi
  else
    case "$turn_detect_external_ip" in
      true|yes|1)
        ok "TURN_DETECT_EXTERNAL_IP is enabled"
        ;;
      *)
        fail "Neither TURN_EXTERNAL_IP nor TURN_DETECT_EXTERNAL_IP=true is set; coturn in Docker will advertise a private IP"
        ;;
    esac
  fi

  if ! is_valid_port "$turn_min_port" || ! is_valid_port "$turn_max_port" || [ "$turn_min_port" -gt "$turn_max_port" ]; then
    fail "Invalid TURN relay port range: $turn_min_port-$turn_max_port"
  else
    port_count=$((turn_max_port - turn_min_port + 1))
    if [ "$port_count" -lt 40 ]; then
      warn "TURN relay port range ($turn_min_port-$turn_max_port, $port_count ports) is narrow for concurrent calls"
    else
      ok "TURN relay port range: $turn_min_port-$turn_max_port ($port_count UDP ports)"
    fi
  fi

  has_turns="false"
  case "$turn_urls" in
    *turns:*) has_turns="true" ;;
  esac

  if [ -n "$turn_tls_cert_dir" ]; then
    if ! is_valid_port "$turn_tls_port"; then
      fail "Invalid TURN_TLS_PORT: $turn_tls_port"
    fi
    case "$turn_tls_cert_dir" in
      /*) ;;
      *) fail "TURN_TLS_CERT_DIR must be an absolute path: $turn_tls_cert_dir" ;;
    esac
    if [ ! -d "$turn_tls_cert_dir" ]; then
      fail "TURN_TLS_CERT_DIR directory does not exist: $turn_tls_cert_dir"
    else
      fullchain="$turn_tls_cert_dir/fullchain.pem"
      privkey="$turn_tls_cert_dir/privkey.pem"
      if [ ! -r "$fullchain" ]; then
        fail "Missing or unreadable TURN TLS certificate: $fullchain"
      fi
      if [ ! -r "$privkey" ]; then
        fail "Missing or unreadable TURN TLS private key: $privkey"
      fi
      if [ -r "$fullchain" ] && [ -r "$privkey" ]; then
        ok "TURN TLS certificate files found in $turn_tls_cert_dir"
        if symlink_escapes_dir "$fullchain" "$turn_tls_cert_dir" || symlink_escapes_dir "$privkey" "$turn_tls_cert_dir"; then
          warn "Certificate files in $turn_tls_cert_dir are symlinks pointing outside the mounted directory (e.g. Let's Encrypt ../../archive); copy dereferenced files into a dedicated cert dir so coturn can read them inside Docker"
        fi
        if command -v openssl >/dev/null 2>&1; then
          if openssl x509 -in "$fullchain" -noout -checkend 0 >/dev/null 2>&1; then
            ok "TURN TLS certificate is valid and not expired"
          else
            fail "TURN TLS certificate is invalid or expired: $fullchain"
          fi
          cert_pub=$(openssl x509 -in "$fullchain" -pubkey -noout 2>/dev/null || true)
          key_pub=$(openssl pkey -in "$privkey" -pubout 2>/dev/null || true)
          if [ -n "$cert_pub" ] && [ -n "$key_pub" ]; then
            if [ "$cert_pub" = "$key_pub" ]; then
              ok "TURN TLS certificate matches private key"
            else
              fail "TURN TLS certificate does not match private key"
            fi
          fi
        fi
      fi
    fi

    if [ "$has_turns" = "false" ]; then
      fail "TURN_TLS_CERT_DIR is set, but TURN_URLS does not include a turns: endpoint"
    else
      case "$turn_urls" in
        *turns:*:"$turn_tls_port"*)
          ok "TURN_URLS includes turns: on port $turn_tls_port"
          ;;
        *)
          warn "TURN_URLS contains turns:, but port does not appear to match TURN_TLS_PORT=$turn_tls_port"
          ;;
      esac
    fi
  elif [ "$has_turns" = "true" ]; then
    fail "TURN_URLS includes turns:, but TURN_TLS_CERT_DIR is empty"
  else
    warn "TURN/TLS is not enabled; set TURN_TLS_CERT_DIR and add turns:<domain>:443?transport=tcp to improve connectivity on restricted networks"
  fi
}

http_ok() {
  url=$1
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 5 "$url" >/dev/null 2>&1
  elif command -v node >/dev/null 2>&1; then
    node -e '
      fetch(process.argv[1], { signal: AbortSignal.timeout(5000) })
        .then((res) => process.exit(res.ok ? 0 : 1))
        .catch(() => process.exit(1));
    ' "$url"
  else
    return 1
  fi
}

run_post_checks() {
  echo "=== Post-deployment verification ==="

  if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
    fail "Docker Compose is required for post-deployment checks"
    return
  fi

  compose_args="--env-file $env_file -f $project_root/compose.yaml"
  if [ -n "$turn_tls_cert_dir" ]; then
    compose_args="$compose_args -f $project_root/compose.turn-tls.yaml"
  fi

  # shellcheck disable=SC2086
  running_services=$(docker compose $compose_args ps --status running --services 2>/dev/null || true)
  for svc in postgres backend frontend turn; do
    if printf '%s\n' "$running_services" | grep -qx "$svc"; then
      ok "Service running: $svc"
    else
      fail "Service is not running: $svc"
    fi
  done

  probe_host="$app_bind"
  if [ "$probe_host" = "0.0.0.0" ] || [ "$probe_host" = "::" ]; then
    probe_host="127.0.0.1"
  fi

  if http_ok "http://$probe_host:$app_port/healthz"; then
    ok "HTTP /healthz is healthy (http://$probe_host:$app_port/healthz)"
  else
    fail "HTTP /healthz check failed (http://$probe_host:$app_port/healthz)"
  fi

  if http_ok "http://$probe_host:$app_port/readyz"; then
    ok "HTTP /readyz is ready (http://$probe_host:$app_port/readyz)"
  else
    fail "HTTP /readyz check failed (http://$probe_host:$app_port/readyz)"
  fi

  # shellcheck disable=SC2086
  if docker compose $compose_args exec -T turn sh -c 'turnutils_stunclient "$(hostname -i | awk "{print \$1}")" >/dev/null 2>&1'; then
    ok "coturn STUN health probe succeeded"
  else
    fail "coturn STUN health probe failed"
  fi

  if [ -n "$turn_tls_cert_dir" ]; then
    if command -v openssl >/dev/null 2>&1; then
      tls_host="$turn_tls_bind"
      if [ "$tls_host" = "0.0.0.0" ] || [ "$tls_host" = "::" ] || [ -z "$tls_host" ]; then
        tls_host="127.0.0.1"
      fi
      sni_host=$(printf '%s\n' "$turn_urls" | tr ',' '\n' | awk '/^turns:/ { sub(/^turns:/, ""); sub(/:.*/, ""); print; exit }')
      sni_host=${sni_host:-localhost}
      if printf '' | openssl s_client -connect "$tls_host:$turn_tls_port" -servername "$sni_host" -brief >/dev/null 2>&1; then
        ok "TURN/TLS handshake succeeded on $tls_host:$turn_tls_port (SNI: $sni_host)"
      else
        fail "TURN/TLS handshake failed on $tls_host:$turn_tls_port (SNI: $sni_host)"
      fi
    else
      warn "openssl not found; skipped live TURN/TLS handshake probe"
    fi
  fi
}

if [ "$run_pre" = "true" ]; then
  run_pre_checks
fi

if [ "$run_post" = "true" ] && [ "$errors" -eq 0 ]; then
  run_post_checks
fi

echo "=== Verification summary: $errors error(s), $warnings warning(s) ==="
if [ "$errors" -gt 0 ]; then
  exit 1
fi
