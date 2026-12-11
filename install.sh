#!/usr/bin/env bash
# Admin hub installer and updater for Linux (systemd) and macOS 13+.
#
#   curl -fsSL https://raw.githubusercontent.com/Yousuf-Basir/admin-hub/main/install.sh | sudo bash
#   curl -fsSL .../install.sh | sudo bash -s -- --url https://admin.example.com --modules vault,backup
#
# Downloads a release (checksum-verified), the pinned Node.js / Grafana / Prometheus / Node Exporter / Pocket ID
# (core/vendor/vendor.lock, checksum-verified), creates system accounts, writes /etc/admin-hub/hub.env on the first
# install, installs one background service (systemd unit or LaunchDaemon) and the `admin-hub` command, then waits until
# everything is healthy. Running it again updates to the newest release; data and secrets are never touched. If the new
# version does not come up healthy, it switches back to the previous one.
#
# Options:
#   --version X          install release vX (default: newest)
#   --url URL            public address of the hub, e.g. https://admin.example.com (HTTPS via your reverse proxy)
#   --id-url URL         public address of Pocket ID for passkey sign-in (starts Pocket ID), e.g. https://id.example.com
#   --modules a,b        run only these modules (default: all)
#   --media-dir DIR      folder with downloads + library for Media cleanup
#   --nginx-dir DIR      nginx config folder for Hosted apps (default: found automatically)
#   --host-control MODE  on | docker | off (what Hosted apps / Disk cleanup may do on this machine; default on)
#   --release-file F     install from a local release tarball (with F.sha256 next to it) instead of downloading
#   --no-start           install but do not start
# Bash 3.2 compatible (macOS).
set -euo pipefail

REPO=${ADMIN_HUB_REPO:-Yousuf-Basir/admin-hub}
PREFIX=/opt/admin-hub
ETC=/etc/admin-hub
ENVF=$ETC/hub.env
STATE=/var/lib/admin-hub
HUB_USER=adminhub
LABEL=com.admin-hub.hubd
UNIT=admin-hub.service

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

VERSION='' URL='' ID_URL='' MODULES='' MEDIA_DIR='' NGINX_DIR='' HOST_CONTROL='' RELEASE_FILE='' START=1
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION=${2#v}; shift 2 ;;
    --url) URL=$2; shift 2 ;;
    --id-url) ID_URL=$2; shift 2 ;;
    --modules) MODULES=$2; shift 2 ;;
    --media-dir) MEDIA_DIR=$2; shift 2 ;;
    --nginx-dir) NGINX_DIR=$2; shift 2 ;;
    --host-control) HOST_CONTROL=$2; shift 2 ;;
    --release-file) RELEASE_FILE=$2; shift 2 ;;
    --no-start) START=0; shift ;;
    -h|--help) sed -n '2,25p' "$0" 2>/dev/null || true; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

# --- preflight -----------------------------------------------------------------------------------------------
[ "$(id -u)" = 0 ] || die "run as root: curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | sudo bash"
case "$(uname -s)" in
  Linux) OS=linux
    [ -d /run/systemd/system ] || die "this Linux machine does not run systemd (needed for the background service)"
    ldd --version 2>&1 | grep -qi musl && die "musl-based Linux (e.g. Alpine) is not supported" || true ;;
  Darwin) OS=darwin
    major=$(sw_vers -productVersion | cut -d. -f1)
    [ "$major" -ge 13 ] || die "macOS 13 or later is needed (this is $(sw_vers -productVersion))" ;;
  *) die "unsupported system $(uname -s): Linux (systemd) and macOS only" ;;
esac
case "$(uname -m)" in x86_64|amd64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) die "unsupported CPU $(uname -m)" ;; esac
for t in curl tar; do command -v $t >/dev/null || die "$t is required"; done
if command -v sha256sum >/dev/null; then sha() { sha256sum "$1" | cut -d' ' -f1; }; else sha() { shasum -a 256 "$1" | cut -d' ' -f1; }; fi
case "$HOST_CONTROL" in ''|on|docker|off) ;; *) die "--host-control must be on, docker or off" ;; esac

TMP=$(mktemp -d "${TMPDIR:-/tmp}/admin-hub-install.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

# --- release ---------------------------------------------------------------------------------------------------
if [ -n "$RELEASE_FILE" ]; then
  [ -f "$RELEASE_FILE" ] || die "$RELEASE_FILE not found"
  tarball=$RELEASE_FILE
  expected=$(cut -d' ' -f1 < "$RELEASE_FILE.sha256" 2>/dev/null) || die "$RELEASE_FILE.sha256 not found"
else
  if [ -z "$VERSION" ]; then
    # The release page redirects to /releases/tag/vX.Y.Z (no API rate limit, unlike api.github.com).
    VERSION=$(curl -fsSL -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" | sed -n 's#.*/releases/tag/v\{0,1\}##p')
    [ -n "$VERSION" ] || die "could not find the newest release of $REPO"
  fi
  base="https://github.com/$REPO/releases/download/v$VERSION"
  say "Downloading admin-hub $VERSION"
  tarball=$TMP/admin-hub-$VERSION.tar.gz
  curl -fsSL --retry 3 -o "$tarball" "$base/admin-hub-$VERSION.tar.gz" || die "release v$VERSION not found"
  curl -fsSL --retry 3 -o "$TMP/SHA256SUMS" "$base/SHA256SUMS"
  expected=$(grep " admin-hub-$VERSION.tar.gz\$" "$TMP/SHA256SUMS" | cut -d' ' -f1)
fi
got=$(sha "$tarball")
[ -n "$expected" ] && [ "$got" = "$expected" ] || die "checksum mismatch for the release ($got != ${expected:-none})"
mkdir -p "$TMP/x" && tar -xzf "$tarball" -C "$TMP/x" --no-same-owner
src=$(find "$TMP/x" -mindepth 1 -maxdepth 1 -type d | head -1)
[ -f "$src/core/hubd/hubd.mjs" ] || die "not an admin-hub release"
VERSION=$(cat "$src/VERSION")

previous=''
[ -L "$PREFIX/current" ] && previous=$(basename "$(readlink "$PREFIX/current")")
target=$PREFIX/releases/$VERSION
say "Installing admin-hub $VERSION into $target${previous:+ (current: $previous)}"
mkdir -p "$PREFIX/releases" "$PREFIX/vendor"
chmod 755 "$PREFIX" "$PREFIX/releases" "$PREFIX/vendor"
rm -rf "$target.new" && cp -R "$src" "$target.new"
chown -R 0:0 "$target.new" && chmod -R go-w "$target.new"
if [ "$previous" = "$VERSION" ]; then rm -rf "$target.old" && mv "$target" "$target.old"; fi
rm -rf "$target" && mv "$target.new" "$target" && rm -rf "$target.old"

say "Fetching pinned components (Node.js, Grafana, Prometheus, Node Exporter, Pocket ID)"
bash "$target/core/vendor/fetch.sh" "$PREFIX/vendor"

# --- accounts -----------------------------------------------------------------------------------------------------
nologin=$(command -v nologin || echo /usr/bin/false)
make_user() {
  name=$1
  if id "$name" >/dev/null 2>&1; then return; fi
  if [ $OS = linux ]; then
    useradd --system --no-create-home --home-dir /nonexistent --shell "$nologin" --user-group "$name" 2>/dev/null \
      || useradd -r -M -d /nonexistent -s "$nologin" -U "$name"
  else
    id=400
    while dscl . -list /Users UniqueID | awk '{print $2}' | grep -qx "$id" || dscl . -list /Groups PrimaryGroupID | awk '{print $2}' | grep -qx "$id"; do id=$((id + 1)); done
    [ $id -lt 500 ] || die "no free system account id below 500"
    dscl . -create "/Groups/$name" PrimaryGroupID "$id"
    dscl . -create "/Groups/$name" RealName "Admin hub ($name)"
    dscl . -create "/Users/$name" UniqueID "$id"
    dscl . -create "/Users/$name" PrimaryGroupID "$id"
    dscl . -create "/Users/$name" UserShell /usr/bin/false
    dscl . -create "/Users/$name" NFSHomeDirectory /var/empty
    dscl . -create "/Users/$name" RealName "Admin hub ($name)"
    dscl . -create "/Users/$name" Password '*'
    dscl . -create "/Users/$name" IsHidden 1
  fi
  say "Created system account $name"
}
make_user $HUB_USER
make_user $HUB_USER-vault
make_user $HUB_USER-pocket-id

# --- settings (hub.env) -------------------------------------------------------------------------------------------
busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
set_env() { # KEY VALUE: replace or append
  if grep -q "^$1=" "$ENVF"; then
    awk -v k="$1" -v v="$2" 'BEGIN{FS=OFS="="} $1==k{print k "=" v; next} {print}' "$ENVF" > "$ENVF.tmp" && mv "$ENVF.tmp" "$ENVF"
  else printf '%s=%s\n' "$1" "$2" >> "$ENVF"; fi
  chmod 644 "$ENVF"
}
all_modules=$(cd "$target/modules" && ls -d */ | tr -d / | tr '\n' ' ')
mkdir -p "$ETC" && chmod 755 "$ETC"
if [ ! -f "$ENVF" ]; then
  say "Writing $ENVF"
  { echo "# Admin hub settings (all keys: $PREFIX/current/core/hub.env.example). Apply changes: sudo admin-hub restart"; } > "$ENVF"
  # Ports: the defaults unless something already listens there.
  used=' '
  pick() { p=$2; while busy $p || case "$used" in *" $p "*) true ;; *) false ;; esac; do p=$((p + 1)); done; used="$used$p "; [ "$p" = "$2" ] || set_env "$1" "$p"; }
  pick GRAFANA_PORT 3040; pick PROMETHEUS_PORT 9090; pick NODE_EXPORTER_PORT 9100; pick POCKET_ID_PORT 1411; pick POCKET_ID_INTERNAL_PORT 1414
  for m in $all_modules; do
    port=$(sed -n 's/.*"port": *\([0-9]*\).*/\1/p' "$target/modules/$m/module.json" | head -1)
    var=PORT_$(echo "$m" | tr 'a-z-' 'A-Z_')
    pick "$var" "$port"
  done
  if [ -z "$NGINX_DIR" ]; then for d in /etc/nginx /opt/homebrew/etc/nginx /usr/local/etc/nginx; do [ -d "$d" ] && NGINX_DIR=$d && break; done; fi
fi
[ -n "$URL" ] && { case "$URL" in */) ;; *) URL="$URL/" ;; esac; set_env GRAFANA_ROOT_URL "$URL"; case "$URL" in https://*) set_env GRAFANA_COOKIE_SECURE true ;; esac; }
[ -n "$ID_URL" ] && { set_env POCKET_ID true; set_env POCKET_ID_URL "${ID_URL%/}"; }
[ -n "$MEDIA_DIR" ] && set_env MEDIA_DIR "$MEDIA_DIR"
[ -n "$NGINX_DIR" ] && set_env NGINX_DIR "$NGINX_DIR"
[ -n "$HOST_CONTROL" ] && set_env HOST_CONTROL "$HOST_CONTROL"
if [ -n "$MODULES" ]; then
  off=''
  for m in $all_modules; do case ",$MODULES," in *",$m,"*) ;; *) off="$off${off:+,}$m" ;; esac; done
  set_env DISABLED_MODULES "$off"
fi

# --- command, service, switch -------------------------------------------------------------------------------------
mkdir -p /usr/local/bin
ln -sfn "$PREFIX/current/bin/admin-hub" /usr/local/bin/admin-hub
ln -sfn "releases/$VERSION" "$PREFIX/current"

if [ $OS = linux ]; then
  cat > /etc/systemd/system/$UNIT <<EOF
[Unit]
Description=Admin hub (Grafana, Prometheus and modules; supervisor hubd)
Documentation=https://github.com/$REPO
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=$PREFIX/current/bin/hubd --env $ENVF
Restart=always
RestartSec=5
# hubd stops its processes in order (modules first); systemd waits, then kills what is left.
KillMode=mixed
TimeoutStopSec=60
LimitNOFILE=65536
SyslogIdentifier=admin-hub

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable $UNIT >/dev/null 2>&1
else
  mkdir -p /var/log/admin-hub && chmod 755 /var/log/admin-hub
  cat > /Library/LaunchDaemons/$LABEL.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$PREFIX/current/bin/hubd</string><string>--env</string><string>$ENVF</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>StandardOutPath</key><string>/var/log/admin-hub/hub.log</string>
  <key>StandardErrorPath</key><string>/var/log/admin-hub/hub.log</string>
  <key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>65536</integer></dict>
</dict>
</plist>
EOF
  chmod 644 /Library/LaunchDaemons/$LABEL.plist
  # Rotate the log: 10 MB, keep 5 compressed.
  printf '# logfilename\tmode\tcount\tsize(KB)\twhen\tflags\n/var/log/admin-hub/hub.log\t644\t5\t10240\t*\tJN\n' > /etc/newsyslog.d/admin-hub.conf
fi

svc_restart() {
  if [ $OS = linux ]; then systemctl restart $UNIT
  elif launchctl print system/$LABEL >/dev/null 2>&1; then launchctl kickstart -k system/$LABEL
  else launchctl bootstrap system /Library/LaunchDaemons/$LABEL.plist; fi
}

# Healthy = hubd reports every process running for a while, and Grafana answers.
port_of() { v=$(sed -n "s/^$1=//p" "$ENVF" | tail -1); echo "${v:-$2}"; }
# How often the service manager has started hubd (to notice a crash loop early).
starts() {
  if [ $OS = linux ]; then systemctl show -p NRestarts --value $UNIT 2>/dev/null || echo 0
  else launchctl print system/$LABEL 2>/dev/null | sed -n 's/^[[:space:]]*runs = //p' | head -1; fi
}
healthy() {
  gport=$(port_of GRAFANA_PORT 3040)
  deadline=$(( $(date +%s) + ${1:-240} ))
  first=$(starts); first=${first:-0}
  while [ "$(date +%s)" -lt $deadline ]; do
    now=$(starts); now=${now:-0}
    if [ $((now - first)) -ge 3 ]; then warn "hubd keeps exiting (restarted $((now - first)) times)"; return 1; fi
    if curl -fsS "http://127.0.0.1:$gport/api/health" >/dev/null 2>&1 \
      && "$PREFIX/current/bin/admin-hub" check >/dev/null 2>&1; then return 0; fi
    sleep 3
  done
  return 1
}

if [ $START = 1 ]; then
  say "Starting admin-hub"
  svc_restart
  if healthy 300; then
    say "admin-hub $VERSION is running"
  else
    "$PREFIX/current/bin/admin-hub" status || true
    if [ -n "$previous" ] && [ "$previous" != "$VERSION" ] && [ -d "$PREFIX/releases/$previous" ]; then
      warn "$VERSION did not become healthy; switching back to $previous"
      ln -sfn "releases/$previous" "$PREFIX/current"
      svc_restart
      rm -rf "$target"
      healthy 300 && die "update to $VERSION failed; $previous is running again (see: sudo admin-hub logs)"
    fi
    die "admin-hub did not become healthy (see: sudo admin-hub logs)"
  fi
fi

# Keep the current and the previous release (for rollback).
for r in "$PREFIX"/releases/*; do
  n=$(basename "$r")
  [ "$n" = "$VERSION" ] || [ "$n" = "$previous" ] || rm -rf "$r"
done

gport=$(port_of GRAFANA_PORT 3040)
root=$(port_of GRAFANA_ROOT_URL "http://localhost:$gport/")
cat <<EOF

Admin hub $VERSION installed.
  Open:            $root   (on this machine: http://127.0.0.1:$gport/)
  Sign in:         admin, password: sudo admin-hub password
  Settings:        $ENVF   (then: sudo admin-hub restart)
  Data + secrets:  $STATE   (the Backup page uploads them daily)
  Commands:        admin-hub status | logs | restart | update | rollback | backup | restore | uninstall
Everything listens on 127.0.0.1 only. For HTTPS put a reverse proxy in front: sudo admin-hub proxy nginx <domain>
(or caddy), or a Cloudflare tunnel to http://127.0.0.1:$gport.
EOF
