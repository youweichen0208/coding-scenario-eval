#!/bin/sh
# infra.sh up|down — internal network plus the key-holding proxy. The key file is mounted read-only, never copied.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
case "$1" in
up)
  : "${EVAL_OUT:?}" "${EVAL_SECRETS:?path to env file}"
  mkdir -p "$EVAL_OUT/proxy"
  docker network inspect eval-net >/dev/null 2>&1 || docker network create --internal eval-net >/dev/null
  docker rm -f eval-proxy >/dev/null 2>&1 || true
  docker create --name eval-proxy --network bridge --restart unless-stopped \
    -v "$EVAL_SECRETS:/run/gateway.env:ro" -v "$HERE/proxy.mjs:/proxy.mjs:ro" \
    -v "${EVAL_AGENTS_MD:-$HERE/../../../lite-ide/AGENTS.md}:/agents.md:ro" -v "$EVAL_OUT/proxy:/out" \
    --entrypoint sh coding-cases:b4 -c '. /run/gateway.env; export ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; exec node /proxy.mjs' >/dev/null
  docker network connect eval-net eval-proxy
  docker start eval-proxy >/dev/null
  ;;
down)
  docker rm -f eval-proxy >/dev/null 2>&1 || true
  docker network rm eval-net >/dev/null 2>&1 || true
  ;;
esac
