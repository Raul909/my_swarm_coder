#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# swarm-orchestrator.sh  —  NIM Swarm Dynamic Key Pool
# ─────────────────────────────────────────────────────────────────────────────
# Reads NIM_KEY_* vars from .nim_keys and round-robins them to opencode
# processes ("interns"). Each key is an independent rate-limit bucket, so
# more keys = more interns running concurrently without throttling.
#
# Usage:
#   ./swarm-orchestrator.sh get-key          Print the next key in round-robin
#   ./swarm-orchestrator.sh list-keys        List all available key names
#   ./swarm-orchestrator.sh count-keys       Print total number of keys
#   ./swarm-orchestrator.sh spawn [args...]  Launch opencode with next key
#   ./swarm-orchestrator.sh spawn-all [args...]  Launch one session per key
#   ./swarm-orchestrator.sh health-check     Test all keys against NIM API
#   ./swarm-orchestrator.sh rotate           Force rotate to next key
#   ./swarm-orchestrator.sh env              Print env vars for current key
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KEYS_FILE="${SCRIPT_DIR}/.nim_keys"
STATE_DIR="${SCRIPT_DIR}/.opencode"
STATE_FILE="${STATE_DIR}/.swarm-state"

# ── Load keys ────────────────────────────────────────────────────────────────
load_keys() {
  if [[ ! -f "$KEYS_FILE" ]]; then
    echo "[swarm] ERROR: ${KEYS_FILE} not found. Run setup.sh first." >&2
    exit 1
  fi
  # Source the file - it contains NIM_KEY_N=value lines
  set -a
  source "$KEYS_FILE"
  set +a
}

collect_keys() {
  # Return sorted list of NIM_KEY_* variable NAMEs that are non-empty
  compgen -v NIM_KEY_ 2>/dev/null | sort -t_ -k3 -n || true
}

key_count() {
  collect_keys | wc -l | tr -d ' '
}

# ── State (round-robin tracking) ────────────────────────────────────────────
init_state() {
  mkdir -p "$STATE_DIR"
  if [[ ! -f "$STATE_FILE" ]]; then
    echo "0" > "$STATE_FILE"
  fi
}

read_index() {
  init_state
  cat "$STATE_FILE"
}

write_index() {
  echo "$1" > "$STATE_FILE"
}

next_index() {
  local total
  total="$(key_count)"
  [[ "$total" -eq 0 ]] && echo "[swarm] No keys loaded." >&2 && exit 1

  local idx
  idx=$(read_index)
  # If index is beyond total, wrap around
  if [[ "$idx" -ge "$total" ]]; then
    idx=0
  fi

  # Increment for next call (wrapping)
  local next=$(( (idx + 1) % total ))
  write_index "$next"

  echo "$idx"
}

# ── Key accessors ───────────────────────────────────────────────────────────
get_key_name() {
  local idx="$1"
  collect_keys | sed -n "$((idx + 1))p"
}

get_key_value() {
  local var
  var="$(get_key_name "$1")"
  echo "${!var}"
}

# ── Commands ────────────────────────────────────────────────────────────────
cmd_get_key() {
  load_keys
  local idx
  idx="$(next_index)"
  local name value
  name="$(get_key_name "$idx")"
  value="$(get_key_value "$idx")"
  echo "$value"
}

cmd_list_keys() {
  load_keys
  local idx=0
  for var in $(collect_keys); do
    local val="${!var}"
    local masked="${val:0:15}..."
    printf "  [%2d]  %s=%s\n" "$idx" "$var" "$masked"
    idx=$((idx + 1))
  done
  echo "  ─────────────────────"
  echo "  Total: ${idx} key(s)"
}

cmd_count_keys() {
  load_keys
  key_count
}

cmd_spawn() {
  load_keys
  local idx
  idx="$(next_index)"
  local value
  value="$(get_key_value "$idx")"
  local name
  name="$(get_key_name "$idx")"

  echo "[swarm] Spawning intern with ${name} (round-robin slot ${idx})"
  export NVIDIA_API_KEY="$value"
  if [[ "$(uname -s 2>/dev/null)" == "Darwin" && -x /usr/sbin/taskpolicy ]]; then
    exec /usr/sbin/taskpolicy -b opencode "$@"
  else
    exec opencode "$@"
  fi
}

cmd_spawn_all() {
  load_keys
  local keys=()
  for var in $(collect_keys); do
    keys+=("${!var}")
  done

  local total=${#keys[@]}
  echo "[swarm] Spawning ${total} parallel sessions (one per key)..."

  local pids=()
  local i=0
  for key in "${keys[@]}"; do
    if [[ "$(uname -s 2>/dev/null)" == "Darwin" && -x /usr/sbin/taskpolicy ]]; then
      NVIDIA_API_KEY="$key" /usr/sbin/taskpolicy -b opencode "$@" &
    else
      NVIDIA_API_KEY="$key" opencode "$@" &
    fi
    pids+=($!)
    echo "[swarm]   intern-${i} PID ${!} launched"
    i=$((i + 1))
  done

  # Trap to kill all on Ctrl-C
  trap 'echo "[swarm] Terminating all interns..."; kill "${pids[@]}" 2>/dev/null; exit 1' INT TERM

  # Wait for all
  for pid in "${pids[@]}"; do
    wait "$pid" 2>/dev/null || true
  done
  echo "[swarm] All interns finished."
}

cmd_health_check() {
  load_keys
  local ok=0 fail=0
  for var in $(collect_keys); do
    local val="${!var}"
    local masked="${val:0:15}..."
    echo -n "[swarm] Testing ${var}=${masked} ... "

    local http_code
    http_code=$(curl -s -o /dev/null -w "%{http_code}" \
      --max-time 10 \
      -H "Authorization: Bearer ${val}" \
      -H "Content-Type: application/json" \
      -d '{"model":"meta/llama-3.1-70b-instruct","messages":[{"role":"user","content":"ping"}],"max_tokens":1}' \
      "https://integrate.api.nvidia.com/v1/chat/completions" 2>/dev/null || echo "000")

    if [[ "$http_code" == "200" ]]; then
      echo "OK (HTTP 200)"
      ok=$((ok + 1))
    elif [[ "$http_code" == "429" ]]; then
      echo "RATE LIMITED (HTTP 429)"
      fail=$((fail + 1))
    elif [[ "$http_code" == "401" ]]; then
      echo "INVALID KEY (HTTP 401)"
      fail=$((fail + 1))
    else
      echo "FAIL (HTTP ${http_code})"
      fail=$((fail + 1))
    fi
  done

  echo "  ─────────────────────"
  echo "  Result: ${ok} healthy, ${fail} failed (total $((ok + fail)))"
  return "$fail"
}

cmd_rotate() {
  load_keys
  local idx
  idx="$(next_index)"
  local value
  value="$(get_key_value "$idx")"
  local name
  name="$(get_key_name "$idx")"
  echo "[swarm] Rotated to ${name} (slot ${idx})"
  echo "$value"
}

cmd_env() {
  load_keys
  local idx
  idx="$(read_index)"
  local value
  value="$(get_key_value "$idx")"
  echo "export NVIDIA_API_KEY=${value}"
}

cmd_server() {
  echo "[swarm] Starting NIM & OpenRouter Orchestrator Web Server on http://localhost:3000..."
  exec node "${SCRIPT_DIR}/server.js" "$@"
}

cmd_sync_keys() {
  echo "[swarm] Syncing and validating all API keys..."
  node -e 'require("./keys-manager.js").syncAndCheckKeys().then(res => console.log(JSON.stringify(res, null, 2)))'
}

# ── Main ────────────────────────────────────────────────────────────────────
usage() {
  sed -n '3,18p' "$0" | sed 's/^# \?//'
  exit 1
}

main() {
  mkdir -p "$STATE_DIR"
  local cmd="${1:-help}"
  shift 2>/dev/null || true

  case "$cmd" in
    get-key)      cmd_get_key "$@" ;;
    list-keys)    cmd_list_keys "$@" ;;
    count-keys)   cmd_count_keys "$@" ;;
    spawn)        cmd_spawn "$@" ;;
    spawn-all)    cmd_spawn_all "$@" ;;
    health-check) cmd_health_check "$@" ;;
    rotate)       cmd_rotate "$@" ;;
    env)          cmd_env "$@" ;;
    server)       cmd_server "$@" ;;
    sync-keys)    cmd_sync_keys "$@" ;;
    help|--help|-h) usage ;;
    *)
      echo "[swarm] Unknown command: ${cmd}"
      usage
      ;;
  esac
}

main "$@"

