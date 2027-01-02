#!/usr/bin/env bash
set -euo pipefail

PLUGINS_CSV="deveco-acp-provider,mcode-acp-provider,doubao-acp-provider,codebuddy-acp-provider,trae-acp-provider,grok-acp-provider,acp-quota-hub"
TARGET_DIR="${ALMA_PLUGINS_DIR:-$HOME/.config/alma/plugins}"
ALMA_PORT="${ALMA_PORT:-23001}"
SKIP_ALMA_API=0
SYNC=0
KEEP_INDIVIDUAL_BARS=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --plugins <list>        Comma-separated plugin folder names
                          (default: deveco-acp-provider,mcode-acp-provider,doubao-acp-provider,codebuddy-acp-provider,trae-acp-provider,grok-acp-provider,acp-quota-hub)
  --target-dir <dir>      Target Alma plugins directory
                          (default: $ALMA_PLUGINS_DIR or ~/.config/alma/plugins)
  --port <port>           Local Alma HTTP API port (default: $ALMA_PORT or 23001)
  --skip-alma-api         Only copy plugin files without calling Alma API
  --sync                  Run <pluginId>.sync after enabling provider plugins
  --keep-individual-bars  Keep individual status bars even when acp-quota-hub is installed
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --plugins)
      PLUGINS_CSV="$2"
      shift 2
      ;;
    --target-dir)
      TARGET_DIR="$2"
      shift 2
      ;;
    --port)
      ALMA_PORT="$2"
      shift 2
      ;;
    --skip-alma-api)
      SKIP_ALMA_API=1
      shift
      ;;
    --sync)
      SYNC=1
      shift
      ;;
    --keep-individual-bars)
      KEEP_INDIVIDUAL_BARS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[ERROR] Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
mkdir -p "$TARGET_DIR"
TARGET_ROOT="$(cd "$TARGET_DIR" && pwd -P)"

read_manifest_field() {
  local manifest="$1"
  local field="$2"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const v = m[process.argv[2]];
      if (Array.isArray(v)) console.log(v.join("\n"));
      else if (v != null) console.log(String(v));
    ' "$manifest" "$field"
  elif command -v bun >/dev/null 2>&1; then
    bun -e '
      const fs = require("fs");
      const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const v = m[process.argv[2]];
      if (Array.isArray(v)) console.log(v.join("\n"));
      else if (v != null) console.log(String(v));
    ' "$manifest" "$field"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    m = json.load(f)
v = m.get(sys.argv[2])
if isinstance(v, list):
    print("\n".join(str(x) for x in v))
elif v is not None:
    print(v)
' "$manifest" "$field"
  else
    echo "[ERROR] Need node, bun, or python3 to parse manifest.json" >&2
    exit 1
  fi
}

json_print_status() {
  local payload="$1"
  if command -v node >/dev/null 2>&1; then
    printf '%s' "$payload" | node -e '
      let s = "";
      process.stdin.on("data", c => s += c);
      process.stdin.on("end", () => {
        const d = JSON.parse(s);
        console.log(`${d.id}\t${d.version}\t${d.status}\t${d.enabled}\t${d.error ?? ""}`);
        if (d.status !== "enabled" || !d.enabled || d.error) process.exit(2);
      });
    '
  elif command -v bun >/dev/null 2>&1; then
    printf '%s' "$payload" | bun -e '
      const d = JSON.parse(await new Response(Bun.stdin.stream()).text());
      console.log(`${d.id}\t${d.version}\t${d.status}\t${d.enabled}\t${d.error ?? ""}`);
      if (d.status !== "enabled" || !d.enabled || d.error) process.exit(2);
    '
  elif command -v python3 >/dev/null 2>&1; then
    printf '%s' "$payload" | python3 -c '
import json, sys
d = json.load(sys.stdin)
err = d.get("error") or ""
print(f"{d.get(\"id\")}\t{d.get(\"version\")}\t{d.get(\"status\")}\t{d.get(\"enabled\")}\t{err}")
if d.get("status") != "enabled" or not d.get("enabled") or err:
    sys.exit(2)
'
  else
    printf '%s\n' "$payload"
  fi
}

IFS=',' read -r -a RAW_PLUGINS <<< "$PLUGINS_CSV"
PLUGINS=()
for p in "${RAW_PLUGINS[@]}"; do
  p="${p#"${p%%[![:space:]]*}"}"
  p="${p%"${p##*[![:space:]]}"}"
  [[ -n "$p" ]] && PLUGINS+=("$p")
done

if [[ ${#PLUGINS[@]} -eq 0 ]]; then
  echo "[ERROR] No plugins specified." >&2
  exit 1
fi

contains_plugin() {
  local needle="$1"
  for item in "${PLUGINS[@]}"; do
    [[ "$item" == "$needle" ]] && return 0
  done
  return 1
}

# 1. Validate all requested plugins exist
for name in "${PLUGINS[@]}"; do
  if [[ ! -d "$SCRIPT_DIR/$name" || ! -f "$SCRIPT_DIR/$name/manifest.json" ]]; then
    echo "[ERROR] Plugin '$name' not found or missing manifest.json at: $SCRIPT_DIR/$name" >&2
    exit 1
  fi
done

# 2. Copy plugin directories unless already in Alma plugins directory
if [[ "$SCRIPT_DIR" == "$TARGET_ROOT" ]]; then
  echo "[INFO] Repository is already located in Alma plugins directory ($TARGET_ROOT); skipping copy."
else
  echo "[INFO] Installing ${#PLUGINS[@]} plugin(s) into: $TARGET_ROOT"
  for name in "${PLUGINS[@]}"; do
    rm -rf "$TARGET_ROOT/$name"
    cp -R "$SCRIPT_DIR/$name" "$TARGET_ROOT/$name"
    echo "  [OK] Copied $name"
  done
fi

if [[ "$SKIP_ALMA_API" -eq 1 ]]; then
  echo "[INFO] --skip-alma-api specified. Done copying files."
  exit 0
fi

# 3. Probe local Alma HTTP API
BASE="http://127.0.0.1:$ALMA_PORT"
if ! curl -sf --max-time 5 "$BASE/api/plugins" >/dev/null; then
  echo "[WARN] Alma API is not reachable at $BASE. Plugin files are installed." >&2
  echo "[WARN] Start Alma and re-run ./install.sh (or enable plugins in Alma Settings -> Plugins)." >&2
  exit 0
fi

# 4. Refresh, grant permissions, optionally collapse child bars, and enable
echo "[INFO] Refreshing Alma plugins via $BASE ..."
curl -sf --max-time 15 -X POST "$BASE/api/plugins/refresh" >/dev/null

for name in "${PLUGINS[@]}"; do
  manifest="$SCRIPT_DIR/$name/manifest.json"
  id="$(read_manifest_field "$manifest" id)"
  perm_count=0
  while IFS= read -r perm; do
    [[ -z "$perm" ]] && continue
    curl -sf --max-time 10 -X PUT "$BASE/api/plugins/$id/permissions" \
      -H 'Content-Type: application/json' \
      -d "{\"permission\":\"$perm\",\"status\":\"granted\"}" >/dev/null
    perm_count=$((perm_count + 1))
  done < <(read_manifest_field "$manifest" permissions)
  echo "  [OK] Granted $perm_count permission(s) to $id"
done

if contains_plugin "acp-quota-hub" && [[ "$KEEP_INDIVIDUAL_BARS" -eq 0 ]]; then
  for child in deveco-acp-provider mcode-acp-provider codebuddy-acp-provider trae-acp-provider grok-acp-provider; do
    if contains_plugin "$child"; then
      child_id="$(read_manifest_field "$SCRIPT_DIR/$child/manifest.json" id)"
      curl -sf --max-time 10 -X PUT "$BASE/api/plugins/$child_id/settings" \
        -H 'Content-Type: application/json' \
        -d '{"showQuotaStatusBar":false,"quotaRefreshIntervalMinutes":0}' >/dev/null
      echo "  [OK] Hid duplicate status bar & timer for $child_id (managed by acp-quota-hub)"
    fi
  done
fi

for name in "${PLUGINS[@]}"; do
  id="$(read_manifest_field "$SCRIPT_DIR/$name/manifest.json" id)"
  curl -sf --max-time 15 -X POST "$BASE/api/plugins/$id/enable" >/dev/null
  echo "  [OK] Enabled $id"
done

curl -sf --max-time 15 -X POST "$BASE/api/plugins/refresh" >/dev/null
sleep 0.5

# 5. Summary check
echo ""
echo "=== Plugin Status Summary ==="
printf 'id\tversion\tstatus\tenabled\terror\n'
HAS_ERROR=0
for name in "${PLUGINS[@]}"; do
  id="$(read_manifest_field "$SCRIPT_DIR/$name/manifest.json" id)"
  info="$(curl -sf --max-time 10 "$BASE/api/plugins/$id")"
  if ! json_print_status "$info"; then
    HAS_ERROR=1
  fi
done

if [[ "$HAS_ERROR" -ne 0 ]]; then
  echo "[WARN] One or more plugins did not enable cleanly. Check the error column above." >&2
fi

# 6. Optional model sync (non-fatal per provider)
if [[ "$SYNC" -eq 1 ]]; then
  echo ""
  echo "=== Syncing Models ==="
  for provider in deveco-acp-provider mcode-acp-provider doubao-acp-provider codebuddy-acp-provider trae-acp-provider grok-acp-provider; do
    if contains_plugin "$provider"; then
      id="$(read_manifest_field "$SCRIPT_DIR/$provider/manifest.json" id)"
      if curl -sf --max-time 60 -X POST "$BASE/api/plugins/execute-command" \
        -H 'Content-Type: application/json' \
        -d "{\"commandId\":\"$id.sync\",\"args\":[]}" >/dev/null; then
        echo "  [OK] Synced $id"
      else
        echo "  [WARN] Failed to sync $id (CLI may not be installed or signed in)" >&2
      fi
    fi
  done
fi

if [[ "$HAS_ERROR" -ne 0 ]]; then
  exit 1
fi
echo "[DONE] Alma ACP plugins installation complete."
