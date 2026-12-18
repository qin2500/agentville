#!/bin/bash
# Lets Agentville clear this Mac's DNS cache without a password (server/dns-heal.mjs), and nothing else.
# It allows exactly two commands, with exactly these arguments, for the user who runs this script with sudo:
#   /usr/bin/dscacheutil -flushcache
#   /usr/bin/killall -HUP mDNSResponder
# Run once:  sudo bash tools/dns-heal-setup.sh
# Undo:      sudo rm /etc/sudoers.d/agentville-dns
set -euo pipefail
if [ "$(uname)" != "Darwin" ]; then echo "macOS only."; exit 1; fi
if [ "$(id -u)" -ne 0 ]; then echo "Run it with sudo: sudo bash tools/dns-heal-setup.sh"; exit 1; fi
user="${SUDO_USER:-}"
if [ -z "$user" ] || [ "$user" = "root" ]; then echo "Run it with sudo from your own account, not as root."; exit 1; fi
case "$user" in *[!A-Za-z0-9._-]*) echo "Unexpected user name: $user"; exit 1 ;; esac
file=/etc/sudoers.d/agentville-dns
tmp="$(mktemp)"
printf '%s ALL=(root) NOPASSWD: /usr/bin/dscacheutil -flushcache, /usr/bin/killall -HUP mDNSResponder\n' "$user" > "$tmp"
if ! visudo -cf "$tmp" >/dev/null; then rm -f "$tmp"; echo "The rule did not validate; nothing was changed."; exit 1; fi
install -m 0440 -o root -g wheel "$tmp" "$file"
rm -f "$tmp"
# Check it took effect: the user may now run the first command without a password.
if ! sudo -u "$user" sudo -n -l /usr/bin/dscacheutil -flushcache >/dev/null 2>&1; then
  rm -f "$file"; echo "This Mac's sudo setup doesn't read $file; nothing was changed."; exit 1
fi
echo "Done. Agentville can now clear the DNS cache when Anthropic's API stops resolving. Undo: sudo rm $file"
