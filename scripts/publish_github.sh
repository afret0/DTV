#!/usr/bin/env bash
set -euo pipefail

REPO="afret0/DTV"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VER="$(node -p "require('./src-tauri/tauri.conf.json').version")"
TAG="v${VER}"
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

DIST="$(mktemp -d)"
trap 'rm -rf "$DIST"' EXIT
cp "$DMG_SRC" "$DIST/$DMG_NAME"
cp "$APK_SRC" "$DIST/$APK_NAME"

NOTES="$DIST/notes.md"
cat > "$NOTES" <<'EOF'
## 安装说明

- **macOS (Apple Silicon)**：下载 dmg 拖入「应用程序」。浏览器下载首次打开若提示「Apple 无法验证」，终端执行一次：

```bash
xattr -dr com.apple.quarantine /Applications/DTV.app
```

- **Android**：下载 universal apk 直接安装（与既有安装包同签名，可覆盖升级）。
- 应用内「检查更新 → 下载并安装」不受浏览器 quarantine 影响。
EOF

export GH_REPO="$REPO"
echo "发布 ${TAG} → ${REPO}"
echo "  dmg: $DMG_SRC (${DMG_BYTES}B)"
echo "  apk: $APK_SRC (${APK_BYTES}B)"
ok=0
for attempt in 1 2 3; do
  if gh release view "$TAG" >/dev/null 2>&1; then
    gh release upload "$TAG" "$DIST/$DMG_NAME" "$DIST/$APK_NAME" --clobber && { ok=1; break; }
  else
    gh release create "$TAG" "$DIST/$DMG_NAME" "$DIST/$APK_NAME" \
      --target "$(git rev-parse HEAD)" --title "DTV v${VER}" --generate-notes --notes-file "$NOTES" && { ok=1; break; }
  fi
  echo "publish attempt $attempt failed, retrying" >&2
  sleep 10
done
[ "$ok" = 1 ] || { echo "GitHub release publish failed after 3 attempts" >&2; exit 1; }

gh release list --limit 200 --json tagName,createdAt \
  --jq 'sort_by(.createdAt) | reverse | .[10:] | .[].tagName' \
  | while read -r t; do
      [ -n "$t" ] || continue
      gh release delete "$t" --yes --cleanup-tag || true
    done

echo "完成: https://github.com/${REPO}/releases/tag/${TAG}"
