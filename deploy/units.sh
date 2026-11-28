#!/usr/bin/env bash
# Renders the systemd user units from deploy/systemd/ (placeholders @ROOT@ @NODE@ @CLOUDFLARED@ @TZ@) into ~/.config/systemd/user and reloads systemd.
# Used by deploy/install.sh and by the updater (lib/updater.js) when an update changes the units.
#   deploy/units.sh [--only unit-file ...] [--enable unit ...]
#   --only    render just these files (default: all)        --enable   `systemctl --user enable --now` these units afterwards
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"; cd "$root"
ONLY=(); ENABLE=(); mode=""
for a in "$@"; do case "$a" in --only) mode=only;; --enable) mode=enable;; *) if [ "$mode" = only ]; then ONLY+=("$a"); elif [ "$mode" = enable ]; then ENABLE+=("$a"); else echo "unknown argument: $a"; exit 1; fi;; esac; done
NODE="$(command -v node)"; CF="$(command -v cloudflared || echo /usr/local/bin/cloudflared)"
TZN="$(node -p "require('./lib/config').get().timezone || 'Asia/Jerusalem'")"
dest="${MESIMOT_UNIT_DIR:-$HOME/.config/systemd/user}"; mkdir -p "$dest"
for f in deploy/systemd/*; do
  b="$(basename "$f")"
  if [ ${#ONLY[@]} -gt 0 ]; then case " ${ONLY[*]} " in *" $b "*) ;; *) continue;; esac; fi
  rm -f "$dest/$b"   # an older install may have left a symlink into the repo: never write through it
  sed -e "s#@ROOT@#$root#g; s#@NODE@#$NODE#g; s#@CLOUDFLARED@#$CF#g; s#@TZ@#$TZN#g" "$f" > "$dest/$b"
done
if [ -z "${MESIMOT_UNIT_DIR:-}" ]; then
  systemctl --user daemon-reload
  [ ${#ENABLE[@]} -gt 0 ] && systemctl --user enable --now "${ENABLE[@]}"
fi
exit 0
