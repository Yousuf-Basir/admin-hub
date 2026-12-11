#!/usr/bin/env bash
# Run every test suite (as root: some tests keep file owners). Linux and macOS.
set -euo pipefail
cd "$(dirname "$0")/.."
# Tests make temporary folders; give them their own and remove it afterwards.
export TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/admin-hub-tests.XXXXXX")
trap 'rm -rf "$TMPDIR"' EXIT
fail=0
suite() { (cd "$1" && node --test $2) || fail=1; }
suite core/hubd 'test/config.test.mjs test/supervisor.test.mjs'
for m in backup disk-usage media-cleanup vault; do suite modules/$m/service 'test/*.test.js'; done
suite modules/disk-cleanup/service 'test/*.test.js'
suite modules/hosted-apps/service 'test/*.test.js'
# On Linux also run the macOS code paths of Disk cleanup and Projects (BSD-compatible flags, Node deletes).
if [ "$(uname -s)" = Linux ]; then
  TEST_PLATFORM=darwin suite modules/disk-cleanup/service 'test/cleanup.test.js'
  TEST_PLATFORM=darwin suite modules/hosted-apps/service 'test/projects.test.js'
fi
exit $fail
