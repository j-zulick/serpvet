#!/usr/bin/env bash
# Run before every push: the CI checks that need no Docker and no browser. When all pass, the checked files (the git tree
# of HEAD) are recorded, and .githooks/pre-push lets exactly those files through. CI stays the full check.
#   scripts/check-local.sh
set -u
if [ -z "${CHECK_LOCAL_CLEAN:-}" ]; then   # start again without the caller's variables, so no test can find a real key
  keep=(CHECK_LOCAL_CLEAN=1)
  for name in PATH HOME TMPDIR LANG USER HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy SSL_CERT_FILE \
    NODE_EXTRA_CA_CERTS REQUESTS_CA_BUNDLE PIP_CERT PLAYWRIGHT_BROWSERS_PATH; do
    [ -n "${!name:-}" ] && keep+=("$name=${!name}")
  done
  exec env -i "${keep[@]}" bash "$0" "$@"
fi
cd "$(dirname "$0")/.." || exit 1
record="$(cd "$(git rev-parse --git-common-dir)" && pwd)/checked-trees"
tree=$(git rev-parse 'HEAD^{tree}') || exit 1
tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT
failed=0; skipped=()

if [ -n "$(git status --porcelain)" ]; then
  git status --short | head -20
  echo "FAILED: commit or remove these files first. Only committed files are pushed, so only they can be checked."; exit 1
fi
# Switch the guard on for this clone. It is copied, so that it also guards branches from before it existed.
hook="$(git rev-parse --git-common-dir)/hooks/pre-push"
if [ -n "$(git config core.hooksPath)" ]; then echo "NOTE: git's core.hooksPath is set, so the push guard is off in this clone. Not changed."
elif [ -e "$hook" ] && ! grep -q 'scripts/check-local.sh' "$hook"; then echo "NOTE: $hook is another hook, so the push guard is off in this clone. Not changed."
else mkdir -p "${hook%/*}" && cp .githooks/pre-push "$hook"; fi

run() {   # run NAME COMMAND...: the output is shown only when the command fails
  local name=$1; shift
  if "$@" > "$tmp/log" 2>&1; then echo "ok       $name"
  else tail -40 "$tmp/log"; echo "FAILED   $name"; failed=1; fi
}
not_run() { skipped+=("$1"); }
secrets() {
  if ! gitleaks git --help > /dev/null 2>&1; then not_run "gitleaks (not installed, or too old)"
  elif ! git rev-parse -q --verify origin/main > /dev/null; then not_run "gitleaks (no origin/main to compare with)"
  else run "no secrets in the new commits (gitleaks)" gitleaks git --no-banner --redact --log-opts=origin/main..HEAD .; fi
}

with_yaml() {   # Python with PyYAML, from this machine or through uv
  if python3 -c 'import yaml' 2> /dev/null; then python3 "$@"; else uv run -q --no-project --with pyyaml==6.0.4 python "$@"; fi
}
pnpm_10() {   # from this machine, or fetched through npm for this run only
  if command -v pnpm > /dev/null; then pnpm "$@"; else npm exec --yes --package=pnpm@10.28.0 -- pnpm "$@"; fi
}
no_second_loopback() {   # macOS has only 127.0.0.1 unless someone added more. Anywhere else, or for another reason, the test itself must say.
  [ "$(uname)" = Darwin ] || return 1
  python3 -c 'import errno, socket, sys
try: socket.create_server(("127.0.0.2", 0)).close()
except OSError as e: sys.exit(3 if e.errno == errno.EADDRNOTAVAIL else 0)' 2> /dev/null
  [ $? = 3 ]
}
release_gate() {   # also corrects the README's test count. An empty "Result:" line alone is allowed on a draft pull request.
  node scripts/release-check.mjs --run-tests --write-count > "$tmp/gate" 2>&1 && return 0
  cat "$tmp/gate"
  [ "$(grep -c '^FAIL ' "$tmp/gate")" = 1 ] && grep -q '^FAIL docs/release-evidence/[^ ;]*: "Result:" line is missing or empty$' "$tmp/gate" || return 1
  touch "$tmp/draft"
}
release_notes() {
  bash -n scripts/release-notes.sh || return 1
  local v
  for v in $(grep -oE '^## \[[0-9]+\.[0-9]+\.[0-9]+\]' CHANGELOG.md | tr -d '#[] '); do
    bash scripts/release-notes.sh --title "v$v" && [ "$(bash scripts/release-notes.sh "v$v" | wc -l)" -gt 2 ] || { echo "empty notes for $v"; return 1; }
  done
}

run "push guard" bash scripts/test-pre-push.sh
run "install gateway" pnpm_10 --dir gateway install --frozen-lockfile
run "release gate and gateway tests" release_gate
if [ -n "$(git status --porcelain README.md)" ]; then
  echo "FAILED   the README's gateway test count was out of date and is now corrected. Commit README.md and run this again."; exit 1
fi
run "release notes" release_notes
run "install app" npm --prefix app ci
run "app tests" bash -c 'cd app && node --test test/*.test.mjs'
run "monitor tests" node --test ops/monitor/test/monitors.test.mjs
run "browser reader address policy" python3 services/camoufox-reader/test_policy.py services/camoufox-reader/server.py
if no_second_loopback; then not_run "browser reader egress proxy (this Mac has no address 127.0.0.2)"
else run "browser reader egress proxy" python3 services/camoufox-reader/test_egress.py; fi
run "scorer verdict logic" bash -c 'cd services/nli-scorer && python3 -m unittest test_nli_scorer'
bench() { cd bench && with_yaml -m unittest discover -s tests; }
run "bench and ops jobs" bash -c "$(declare -f with_yaml bench); bench"
secrets
not_run "Tavily clients (downloads packages)"
not_run "app browser checks (need a browser)"
not_run "image builds and their checks (need Docker)"
[ ! -e "$tmp/draft" ] || echo 'WARNING  the release evidence has no "Result:" yet: open the pull request as a draft, or its run fails.'

for name in ${skipped[@]+"${skipped[@]}"}; do echo "NOT RUN  $name"; done
if [ "$(git rev-parse 'HEAD^{tree}')" != "$tree" ] || [ -n "$(git status --porcelain)" ]; then
  git status --short | head -20; echo "FAILED   files changed while the checks ran"; failed=1
fi
[ "$failed" = 0 ] || { echo "Not ready to push."; exit 1; }
echo "$tree" >> "$record"
echo "Passed. These files can be pushed; what was not run is left to CI."
