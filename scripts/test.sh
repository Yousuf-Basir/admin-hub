#!/usr/bin/env bash
# Run every test suite (as root: some tests keep file owners). On macOS the Linux-only suites are skipped
# (Disk cleanup file rules and the Projects tab use GNU tools).
set -euo pipefail
cd "$(dirname "$0")/.."
# Tests make temporary folders; give them their own and remove it afterwards.
export TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/admin-hub-tests.XXXXXX")
trap 'rm -rf "$TMPDIR"' EXIT
fail=0
suite() { (cd "$1" && node --test $2) || fail=1; }
suite core/hubd 'test/config.test.mjs test/supervisor.test.mjs'
for m in backup disk-usage media-cleanup vault; do suite modules/$m/service 'test/*.test.js'; done
if [ "$(uname -s)" = Linux ]; then
  suite modules/disk-cleanup/service 'test/*.test.js'
  suite modules/hosted-apps/service 'test/*.test.js'
else
  suite modules/hosted-apps/service 'test/host.test.js test/apps.test.js'
fi
exit $fail
