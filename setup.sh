#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# setup.sh  —  One-shot initialisation for the NIM Swarm
# ─────────────────────────────────────────────────────────────────────────────
# Run this once after cloning/creating the project directory.
# It sets secure permissions, ensures the key file is gitignored, and
# validates the environment.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KEYS_FILE="${SCRIPT_DIR}/.nim_keys"
AGENTS_DIR="${SCRIPT_DIR}/.opencode/agents"
ORCHESTRATOR="${SCRIPT_DIR}/swarm-orchestrator.sh"

echo ""
echo "  ╔══════════════════════════════════════════════════════════╗"
echo "  ║      NIM Swarm — Setup                                   ║"
echo "  ╚══════════════════════════════════════════════════════════╝"
echo ""

# ── Step 1: Source .nim_keys ────────────────────────────────────────────────
echo "  [1/5]  Locating key file ..."
if [[ ! -f "$KEYS_FILE" ]]; then
  echo "         NOT FOUND: ${KEYS_FILE}"
  echo "         Creating template. Edit it with your actual keys."
  cat > "$KEYS_FILE" << 'KEYEOF'
# NIM Swarm — Dynamic Key Pool
# One key per line, format:  NIM_KEY_<n>=nvapi-...
# Get free keys at https://build.nvidia.com/
NIM_KEY_1=nvapi-replace-with-your-real-key
KEYEOF
fi
echo "         OK: ${KEYS_FILE}"

# ── Step 2: Secure permissions ──────────────────────────────────────────────
echo "  [2/5]  Locking down key file permissions ..."
chmod 600 "$KEYS_FILE"
echo "         chmod 600  ✓"

# ── Step 3: Verify .gitignore ───────────────────────────────────────────────
echo "  [3/5]  Checking .gitignore ..."
if [[ -f "${SCRIPT_DIR}/.gitignore" ]] && grep -q '^\.nim_keys$' "${SCRIPT_DIR}/.gitignore" 2>/dev/null; then
  echo "         Already ignoring .nim_keys  ✓"
else
  echo ".nim_keys" >> "${SCRIPT_DIR}/.gitignore"
  echo "         Added .nim_keys to .gitignore  ✓"
fi

# ── Step 4: Ensure agents directory ─────────────────────────────────────────
echo "  [4/5]  Agent definitions ..."
if [[ -d "$AGENTS_DIR" ]]; then
  echo "         Directory exists: ${AGENTS_DIR}"
  for f in "$AGENTS_DIR"/*.md; do
    if [[ -f "$f" ]]; then
      echo "           $(basename "$f")  ✓"
    fi
  done
else
  echo "         WARNING: ${AGENTS_DIR} not found"
fi

# ── Step 5: Validate orchestrator ───────────────────────────────────────────
echo "  [5/5]  Validating orchestrator ..."
if [[ -f "$ORCHESTRATOR" ]]; then
  chmod +x "$ORCHESTRATOR"
  echo "         ${ORCHESTRATOR}"
  echo "         bash syntax: $(bash -n "$ORCHESTRATOR" && echo 'OK  ✓' || echo 'FAIL')"
else
  echo "         WARNING: ${ORCHESTRATOR} not found"
fi

# ── Summary ─────────────────────────────────────────────────────────────────
echo ""
echo "  ──────────────────────────────────────────────────────────"
echo "   NIM Swarm setup complete."
echo ""

# Source the keys and show count
set -a
source "$KEYS_FILE" 2>/dev/null || true
set +a
KEY_COUNT=$(compgen -v NIM_KEY_ 2>/dev/null | wc -l | tr -d ' ')

echo "   Keys loaded:   ${KEY_COUNT}"
echo ""
echo "   Next steps:"
echo "     1. Edit  ${KEYS_FILE}  with your real NIM keys"
echo "     2. Run   ./swarm-orchestrator.sh list-keys"
echo "     3. Run   ./swarm-orchestrator.sh health-check"
echo "     4. Run   ./swarm-orchestrator.sh spawn"
echo "        (launches opencode with round-robin key)"
echo ""
