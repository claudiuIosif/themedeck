#!/usr/bin/env bash
# Allow the current user to restart the display manager without a password.
# This is for dev VMs only: it logs you out (auto-login brings you back).
# dev/apply.sh already uses `sudo -n systemctl restart <dm>` first, so after
# this one-time setup `./dev/apply.sh` runs fully unattended.
set -euo pipefail

USER_NAME="${SUDO_USER:-$(id -un)}"
DM=""
for unit in gdm3 gdm lightdm sddm; do
  if systemctl list-unit-files "$unit.service" 2>/dev/null | grep -q "^$unit.service"; then
    DM="$unit"; break
  fi
done
[[ -n "$DM" ]] || { echo "No display manager unit found" >&2; exit 1; }
echo "Display manager: $DM ; user: $USER_NAME"

FILE="/etc/sudoers.d/themedeck-gdm"
TMP="$(mktemp)"
cat > "$TMP" <<EOF
# ThemeDeck dev: passwordless DM restart for $USER_NAME
$USER_NAME ALL=(root) NOPASSWD: /usr/bin/systemctl restart $DM
EOF
chmod 0440 "$TMP"

echo "About to install $FILE :"
cat "$TMP"
read -r -p "Continue? [y/N] " ans
[[ "$ans" == y || "$ans" == Y ]] || { rm -f "$TMP"; echo "aborted"; exit 0; }

# One-time password prompt to install the rule; afterwards dev/apply.sh's
# `sudo -n systemctl restart` works without a password.
sudo install -m 0440 "$TMP" "$FILE"
rm -f "$TMP"

if visudo -c -f "$FILE" >/dev/null 2>&1; then
  echo "OK. Test with: sudo -n systemctl restart $DM"
else
  echo "ERROR: sudoers validation failed; remove $FILE" >&2
  exit 1
fi
