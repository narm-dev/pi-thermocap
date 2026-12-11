#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="/Library/PrivilegedHelperTools"
TARGET_BIN="${TARGET_DIR}/thermocap-smc"
SUDOERS_FILE="/etc/sudoers.d/thermocap-smc"
LEGACY_BINS=(
  "/Library/PrivilegedHelperTools/pifan-smc"
  "/usr/local/bin/pifan"
  "/usr/local/bin/pifan-smc"
  "/usr/local/bin/thermocap-smc"
)
LEGACY_SUDOERS=("/etc/sudoers.d/pifan-smc" "/etc/sudoers.d/pifan")
INSTALL_USER="${SUDO_USER:-$(whoami)}"

TMP_BIN=""
TMP_SUDOERS=""
cleanup() {
  rm -f "${TMP_BIN:-}" "${TMP_SUDOERS:-}"
}
trap cleanup EXIT

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: native AppleSMC setup is for macOS only." >&2
  exit 1
fi

if [[ "$EUID" -ne 0 ]]; then
  echo "Please run with sudo: sudo $0" >&2
  exit 1
fi

# Verify that a directory and all its ancestors are owned by root (uid 0) and not group/world writable.
# Prevents privilege escalation via binary replacement in a user-writable directory.
verify_secure_ancestors() {
  local dir="$1"
  while true; do
    local uid perms
    uid="$(/usr/bin/stat -f '%u' "${dir}")"
    perms="$(/usr/bin/stat -f '%Lp' "${dir}")"
    if [[ "${uid}" != "0" ]]; then
      echo "Security Error: '${dir}' is owned by uid=${uid} (must be root uid=0)." >&2
      exit 1
    fi
    # Check octal group/other write bits (022)
    local mode_dec=$(( 8#${perms} ))
    if (( (mode_dec & 8#022) != 0 )); then
      echo "Security Error: '${dir}' has mode ${perms} (group/world writable)." >&2
      exit 1
    fi
    if [[ "${dir}" == "/" ]]; then
      break
    fi
    dir="$(dirname "${dir}")"
  done
}

echo "[1/4] Compiling native AppleSMC helper (thermocap-smc)..."
TMP_BIN="$(mktemp)"
/usr/bin/swiftc -O \
  -import-objc-header "${SCRIPT_DIR}/native/smc_types.h" \
  "${SCRIPT_DIR}/native/thermocap_smc.swift" \
  -framework IOKit \
  -framework CoreFoundation \
  -o "${TMP_BIN}"

echo "[2/4] Verifying ${TARGET_DIR} security & installing ${TARGET_BIN} (root:wheel, 0755)..."
mkdir -p "${TARGET_DIR}"
chown root:wheel "${TARGET_DIR}"
chmod 0755 "${TARGET_DIR}"
verify_secure_ancestors "${TARGET_DIR}"

mv "${TMP_BIN}" "${TARGET_BIN}"
TMP_BIN=""
chown root:wheel "${TARGET_BIN}"
chmod 0755 "${TARGET_BIN}"

# Clean up legacy helper binaries & sudoers from earlier versions
for old_bin in "${LEGACY_BINS[@]}"; do
  if [[ -f "${old_bin}" && ! -L "${old_bin}" ]]; then
    echo "Cleaning up legacy ${old_bin}..."
    rm -f "${old_bin}"
  fi
done
for old_sf in "${LEGACY_SUDOERS[@]}"; do
  if [[ -f "${old_sf}" ]]; then
    rm -f "${old_sf}"
  fi
done

echo "[3/4] Configuring passwordless sudo ONLY for ${TARGET_BIN} (${SUDOERS_FILE})..."
TMP_SUDOERS="$(mktemp)"
cat > "${TMP_SUDOERS}" <<EOF
# Managed by pi-thermocap: allow ${INSTALL_USER} to control fans via thermocap-smc without a password prompt
${INSTALL_USER} ALL=(root) NOPASSWD: ${TARGET_BIN}
EOF
chmod 0440 "${TMP_SUDOERS}"
/usr/sbin/visudo -cf "${TMP_SUDOERS}"
mv "${TMP_SUDOERS}" "${SUDOERS_FILE}"
TMP_SUDOERS=""
chown root:wheel "${SUDOERS_FILE}"
chmod 0440 "${SUDOERS_FILE}"

echo "[4/4] Verifying thermocap-smc status..."
"${TARGET_BIN}" status

echo ""
echo "Done! Native AppleSMC helper installed at ${TARGET_BIN}."
echo "Run without sudo to verify:"
echo "  thcap doctor"
echo "  (If installed from a local checkout: cd ${SCRIPT_DIR} && npm link && thcap doctor)"
