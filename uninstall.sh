#!/usr/bin/env bash
set -euo pipefail

TARGET_BINS=(
  "/Library/PrivilegedHelperTools/thermocap-smc"
  "/Library/PrivilegedHelperTools/pifan-smc"
  "/usr/local/bin/thermocap-smc"
  "/usr/local/bin/pifan-smc"
  "/usr/local/bin/pifan"
)
SUDOERS_FILES=(
  "/etc/sudoers.d/thermocap-smc"
  "/etc/sudoers.d/pifan-smc"
  "/etc/sudoers.d/pifan"
)

if [[ "$EUID" -ne 0 ]]; then
  echo "Please run with sudo: sudo $0" >&2
  exit 1
fi

for bin in "${TARGET_BINS[@]}"; do
  if [[ -x "${bin}" && ! -L "${bin}" ]]; then
    echo "Restoring macOS automatic fan control via ${bin}..."
    "${bin}" auto || true
    rm -f "${bin}"
  fi
done

for sf in "${SUDOERS_FILES[@]}"; do
  if [[ -f "${sf}" ]]; then
    rm -f "${sf}"
  fi
done

echo "Uninstalled thermocap-smc helper and sudoers entries."
