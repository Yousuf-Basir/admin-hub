#!/usr/bin/env bash
# Build a release tarball from the committed tree: dist/admin-hub-<v>.tar.gz, its .sha256 and SHA256SUMS.
#   scripts/release.sh 1.2.0 [dist]
set -euo pipefail
v=${1:?usage: release.sh <version> [outdir]}; v=${v#v}
out=${2:-dist}
root=$(git rev-parse --show-toplevel)
mkdir -p "$out"; out=$(cd "$out" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
git -C "$root" archive --format=tar --prefix="admin-hub-$v/" HEAD | tar -x -C "$tmp"
echo "$v" > "$tmp/admin-hub-$v/VERSION"
rm -rf "$tmp/admin-hub-$v/.github"
if tar --version 2>/dev/null | grep -q GNU; then own=(--owner=0 --group=0 --numeric-owner); else own=(--uid 0 --gid 0); fi
tar -czf "$out/admin-hub-$v.tar.gz" "${own[@]}" -C "$tmp" "admin-hub-$v"
cd "$out"
if command -v sha256sum >/dev/null; then sum=$(sha256sum "admin-hub-$v.tar.gz"); else sum=$(shasum -a 256 "admin-hub-$v.tar.gz"); fi
echo "$sum" > "admin-hub-$v.tar.gz.sha256"
echo "$sum" > SHA256SUMS
echo "built $out/admin-hub-$v.tar.gz"
