#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VER="$(node -p "require('./src-tauri/tauri.conf.json').version")"
DMG_NAME="DTV-${VER}-aarch64.dmg"
APK_NAME="DTV-${VER}-universal.apk"

find_first() {
  local p
  for p in "$@"; do
    if [ -f "$p" ]; then printf '%s' "$p"; return 0; fi
  done
  return 1
}

DMG_SRC="$(find_first \
  "$ROOT/src-tauri/target/release/bundle/dmg/DTV_${VER}_aarch64.dmg" \
  "$HOME/Downloads/DTV_${VER}_aarch64.dmg" \
  "$HOME/Downloads/${DMG_NAME}")" || {
  echo "ERROR: 找不到 ${VER} 的 dmg（构建输出与 ~/Downloads 都没有），先构建" >&2; exit 1; }
APK_SRC="$(find_first "$HOME/Downloads/DTV-${VER}-universal.apk")" || {
  echo "ERROR: 找不到 ${VER} 的已签名 apk（~/Downloads/DTV-${VER}-universal.apk），先构建并签名" >&2; exit 1; }

DMG_BYTES="$(stat -f%z "$DMG_SRC")"
APK_BYTES="$(stat -f%z "$APK_SRC")"
if [ "$DMG_BYTES" -lt 5242880 ]; then echo "ERROR: dmg 过小(${DMG_BYTES}B)，疑似坏包: $DMG_SRC" >&2; exit 1; fi
if [ "$APK_BYTES" -lt 1048576 ]; then echo "ERROR: apk 过小(${APK_BYTES}B)，疑似坏包: $APK_SRC" >&2; exit 1; fi

envfile="${DTV_WEBDAV_ENV:-$HOME/.config/webdav/webdav.env}"
if [ ! -f "$envfile" ]; then
  echo "missing webdav env: $envfile" >&2
  exit 1
fi
vals=()
while IFS= read -r line || [ -n "$line" ]; do
  line="${line//[[:space:]]/}"
  if [ -n "$line" ]; then vals+=("$line"); fi
done < "$envfile"
WD_URL="${vals[0]:-}"
WD_USER="${vals[1]:-}"
WD_PASS="${vals[2]:-}"
base="${WD_URL%/}/dtv"
if [ -z "$WD_URL" ] || [ -z "$WD_USER" ] || [ -z "$WD_PASS" ]; then
  echo "webdav env incomplete (need url/user/pass lines)" >&2
  exit 1
fi

upload() {
  local f="$1" name="$2"
  curl -fsS -m 60 --noproxy '*' -u "$WD_USER:$WD_PASS" -X MKCOL "$base/" || true
  curl -fsS -m 60 --noproxy '*' -u "$WD_USER:$WD_PASS" -X MKCOL "$base/$VER/" || true
  curl -fsS -m 900 --noproxy '*' --speed-time 60 --speed-limit 10240 --retry 2 --retry-all-errors --retry-delay 5 -u "$WD_USER:$WD_PASS" -T "$f" "$base/$VER/$name"
  shasum -a 256 "$f" | awk '{print $1}' > "$f.sha256"
  curl -fsS -m 60 --noproxy '*' -u "$WD_USER:$WD_PASS" -T "$f.sha256" "$base/$VER/$name.sha256"
  echo "uploaded $name + sha256"
}

echo "镜像直传 ${VER} → $base"
upload "$DMG_SRC" "$DMG_NAME"
upload "$APK_SRC" "$APK_NAME"

python3 - "$base" "$WD_USER" "$WD_PASS" <<'PY'
import base64, json, re, sys, urllib.request
base, user, pw = sys.argv[1:4]
op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
auth = 'Basic ' + base64.b64encode(f'{user}:{pw}'.encode()).decode()
def req(url, method='GET'):
    return op.open(urllib.request.Request(url, method=method, headers={'Authorization': auth}), timeout=30)
root = json.load(req(base + '/?json'))
vers = [p['name'] for p in root.get('paths', [])
        if p.get('path_type') == 'Dir' and re.fullmatch(r'\d+\.\d+\.\d+', p['name'])]
vers.sort(key=lambda v: [int(x) for x in v.split('.')])
for v in vers[:-2]:
    req(f'{base}/{v}/', 'DELETE')
    print('pruned mirror version', v)
PY

LOG="$ROOT/src-tauri/target/release/publish_${VER}.log"
mkdir -p "$(dirname "$LOG")"
nohup bash "$ROOT/scripts/publish_github.sh" >"$LOG" 2>&1 &
echo "GitHub release 异步发布中（不阻塞）: $LOG"