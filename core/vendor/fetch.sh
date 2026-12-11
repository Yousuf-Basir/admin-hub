#!/usr/bin/env bash
# Download the pinned third-party components (vendor.lock) for this machine into a vendor folder,
# verify each SHA-256 and unpack to <vendor>/<name>-<version>/. Already present versions are skipped.
# Usage: fetch.sh <vendor-dir> [name ...]     (default: every component in vendor.lock)
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
dest=${1:?usage: fetch.sh <vendor-dir> [name ...]}; shift || true
want=" $* "

case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "unsupported OS: $(uname -s)" >&2; exit 1 ;; esac
case "$(uname -m)" in x86_64|amd64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) echo "unsupported CPU: $(uname -m)" >&2; exit 1 ;; esac

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

mkdir -p "$dest"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/hub-vendor.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
found=0
while read -r name version los larch url sum; do
  [[ -z "$name" || "$name" == \#* ]] && continue
  [[ "$los" == "$os" && "$larch" == "$arch" ]] || continue
  [[ "$want" == "  " || "$want" == *" $name "* ]] || continue
  found=$((found + 1))
  target="$dest/$name-$version"
  if [[ -f "$target/.verified" ]]; then echo "vendor: $name $version present"; continue; fi
  echo "vendor: downloading $name $version ($os-$arch)"
  file="$tmp/${url##*/}"
  curl -fsSL --retry 3 -o "$file" "$url"
  got=$(sha256 "$file")
  if [[ "$got" != "$sum" ]]; then echo "vendor: checksum mismatch for $name ($got != $sum)" >&2; exit 1; fi
  rm -rf "$target.partial" && mkdir -p "$target.partial"
  case "$file" in
    *.tar.gz) tar -xzf "$file" -C "$target.partial" --strip-components=1 --no-same-owner ;;
    *) install -m 0755 "$file" "$target.partial/$name" ;;
  esac
  # Grafana ships ~180 MB of source maps outside its signed plugins, and its docs; not needed to run.
  # Maps inside a plugin folder with a MANIFEST.txt are signed and must stay.
  if [[ "$name" == grafana ]]; then
    signed=$(find "$target.partial" -name MANIFEST.txt -exec dirname {} \;)
    find "$target.partial" -name '*.map' | while read -r f; do
      keep=0; while read -r d; do [[ -n "$d" && "$f" == "$d"/* ]] && keep=1 && break; done <<< "$signed"
      [[ $keep == 1 ]] || rm -f "$f"
    done
    rm -rf "$target.partial/docs"
  fi
  chmod -R go-w "$target.partial"
  echo "$sum" > "$target.partial/.verified"
  rm -rf "$target" && mv "$target.partial" "$target"
done < "$here/vendor.lock"
[[ $found -gt 0 ]] || { echo "vendor: nothing in vendor.lock for $os-$arch${*:+ ($*)}" >&2; exit 1; }
