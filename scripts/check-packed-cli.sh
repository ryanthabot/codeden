#!/usr/bin/env bash
# The packed CLI, installed and started the way a user would. One copy, shared by ci.yml's
# package job and the upstream sync, so a sync cannot merge a change CI would have caught.
#
# Packs apps/cli, installs the tarball in a clean directory (outside the workspace), runs
# `codeden --version` and `doctor`, installs Claude Code support on demand, and starts the
# server to check that its API and the web UI are served. Needs `pnpm install` and
# `pnpm build` first (apps/cli/dist).
#
# Usage: bash scripts/check-packed-cli.sh
# Env:   RUNNER_TEMP   where the tarball and the clean install go. Unset: a temp dir, removed
#                      at the end after stopping the server.

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="${RUNNER_TEMP:-$(mktemp -d)}"

# A local run cleans up after itself; on GitHub Actions RUNNER_TEMP is the job's own dir.
cleanup() {
  if [ -z "${RUNNER_TEMP:-}" ]; then
    if [ -n "${CODEDEN_HOME:-}" ] && [ -x "$work/install-check/node_modules/.bin/codeden" ]; then
      "$work/install-check/node_modules/.bin/codeden" stop --home "$CODEDEN_HOME" >/dev/null 2>&1 \
        || true
    fi
    rm -rf "$work"
  fi
}
trap cleanup EXIT

cd "$repo/apps/cli"
npm pack --pack-destination "$work"
# The Claude Agent SDK is never shipped in the tarball (it is installed on demand).
mkdir "$work/tarball" && (cd "$work/tarball" && tar xzf ../codeden-*.tgz)
if grep -rlE "Anthropic PBC|Native CLI binary for" "$work/tarball"; then
  echo "::error::the tarball contains Claude Agent SDK code"
  exit 1
fi
if grep -q "claude-agent-sdk@" "$work/tarball/package/dist/THIRD-PARTY-NOTICES.txt"; then
  echo "::error::THIRD-PARTY-NOTICES lists the Claude Agent SDK as bundled"
  exit 1
fi
mkdir "$work/install-check" && cd "$work/install-check"
npm init -y > /dev/null
npm install "$work"/codeden-*.tgz
# Pure-JS deps are bundled; only native modules and playwright-core are installed.
du -sh node_modules
ls node_modules
if [ -e node_modules/@anthropic-ai ]; then
  echo "::error::the packed CLI installed @anthropic-ai packages"
  exit 1
fi
npx codeden --version
export CODEDEN_HOME="$work/codeden-home"
npx codeden doctor --home "$CODEDEN_HOME" | tee doctor.txt || true
grep -q "ok  Terminals" doctor.txt
grep -q "ok  Keychain" doctor.txt || echo "::warning::keychain module did not load"
grep -q -- "--  Claude Code support" doctor.txt
# On-demand install of Claude Code support, then doctor loads it and checks the version
# (no real session: CI has no `claude`).
npx codeden doctor --install --home "$CODEDEN_HOME" | tee doctor-install.txt || true
grep -q "ok  Claude Code support  SDK " doctor-install.txt
du -sh "$CODEDEN_HOME/deps"
ls "$CODEDEN_HOME/deps/node_modules/@anthropic-ai"
if [ "$(ls "$CODEDEN_HOME/deps/node_modules/@anthropic-ai")" != "claude-agent-sdk" ]; then
  echo "::error::on-demand install added platform binaries or peers"
  exit 1
fi
# Start it like a user would and check the API and the web UI are served.
CODEDEN_UPDATE_CHECK=0 npx codeden --home "$CODEDEN_HOME" --port 4791 --no-open > server.log 2>&1 &
for i in $(seq 1 60); do
  curl -sf http://127.0.0.1:4791/api/health > health.json && break
  sleep 1
done
cat health.json
grep -q '"ok":true' health.json
TOKEN=$(tr -d '\r\n' < "$CODEDEN_HOME/install-token")
# Responses go to a file before grep reads them: `curl | grep -q` fails the step with
# curl's exit 23 when grep finds its match and closes the pipe before curl has written
# everything (#539).
curl -sf -H "cookie: codeden_token_4791=$TOKEN" http://127.0.0.1:4791/ > index.html
grep -q "<title>CodeDen" index.html
curl -sf -H "authorization: Bearer $TOKEN" http://127.0.0.1:4791/api/automations/templates > templates.json
grep -q security-audit templates.json
npx codeden stop --home "$CODEDEN_HOME" || true
cat server.log
