#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$script_dir/.."

for argument do
  case "$argument" in
    -h|--help)
      printf '%s\n\n' 'Usage: npm run deploy [-- setup options]' \
        'Build and start the Docker Compose services. Setup options apply only when .env is missing.'
      sh scripts/setup-env.sh --help | awk '/^Options:/ { options = 1 } options && $1 != "--output" && $1 != "--force"'
      exit 0
      ;;
    --force|--output)
      echo "Use scripts/setup-env.sh for $argument" >&2
      exit 1
      ;;
  esac
done

if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose is required" >&2
  exit 1
fi

if [ ! -f .env ]; then
  sh scripts/setup-env.sh "$@"
elif [ "$#" -gt 0 ]; then
  echo "Using existing .env. Edit it and run npm run deploy without setup options." >&2
  exit 1
fi

compose_environment=$(docker compose --env-file .env -f compose.yaml config --environment)
turn_tls_cert_dir=$(printf '%s\n' "$compose_environment" | awk '/^TURN_TLS_CERT_DIR=/ { sub(/^[^=]*=/, ""); print; exit }')
unset compose_environment
set -- docker compose --env-file .env -f compose.yaml
if [ -n "$turn_tls_cert_dir" ]; then
  set -- "$@" -f compose.turn-tls.yaml
fi
exec "$@" up -d --build --wait
