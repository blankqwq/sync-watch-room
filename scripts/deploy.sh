#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$script_dir/.."

verify_only="false"
skip_verify="false"

for argument do
  case "$argument" in
    -h|--help)
      printf '%s\n\n' 'Usage: npm run deploy [-- deploy/setup options]' \
        'Validate configuration, build and start Docker Compose services, and verify runtime health.' \
        'Deploy options:' \
        '  --verify-only            Validate .env and TURN/TLS configuration without starting containers' \
        '  --skip-verify            Skip pre- and post-deployment verification checks'
      sh scripts/setup-env.sh --help | awk '/^Options:/ { options = 1 } options && $1 != "--output" && $1 != "--force"'
      exit 0
      ;;
    --force|--output)
      echo "Use scripts/setup-env.sh for $argument" >&2
      exit 1
      ;;
    --verify-only)
      verify_only="true"
      ;;
    --skip-verify)
      skip_verify="true"
      ;;
  esac
done

# Rebuild positional args without deploy-only flags for setup-env.sh
filtered_count=0
set -- "$@" --__END_DEPLOY_ARGS__
while [ "$1" != "--__END_DEPLOY_ARGS__" ]; do
  arg=$1
  shift
  case "$arg" in
    --verify-only|--skip-verify) ;;
    *)
      set -- "$@" "$arg"
      filtered_count=$((filtered_count + 1))
      ;;
  esac
done
shift

if [ ! -f .env ]; then
  sh scripts/setup-env.sh "$@"
elif [ "$filtered_count" -gt 0 ]; then
  echo "Using existing .env. Edit it and run npm run deploy without setup options." >&2
  exit 1
fi

if [ "$verify_only" = "true" ]; then
  exec sh scripts/verify-deploy.sh --pre
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose is required" >&2
  exit 1
fi

if [ "$skip_verify" != "true" ]; then
  sh scripts/verify-deploy.sh --pre
fi

compose_environment=$(docker compose --env-file .env -f compose.yaml config --environment)
turn_provider=$(printf '%s\n' "$compose_environment" | awk '/^TURN_PROVIDER=/ { sub(/^[^=]*=/, ""); print; exit }')
turn_tls_cert_dir=$(printf '%s\n' "$compose_environment" | awk '/^TURN_TLS_CERT_DIR=/ { sub(/^[^=]*=/, ""); print; exit }')
unset compose_environment
set -- docker compose --env-file .env -f compose.yaml
case "${turn_provider:-coturn}" in
  coturn)
    if [ -n "$turn_tls_cert_dir" ]; then
      set -- "$@" -f compose.turn-tls.yaml
    fi
    "$@" up -d --build --wait
    ;;
  cloudflare)
    "$@" up -d --build --wait postgres backend frontend
    ;;
  *)
    echo "TURN_PROVIDER must be coturn or cloudflare" >&2
    exit 1
    ;;
esac

if [ "$skip_verify" != "true" ]; then
  sh scripts/verify-deploy.sh --post
fi
