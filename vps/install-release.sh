#!/usr/bin/env bash
# Updates the systemd installation described in vps/README.md.
set -euo pipefail

source_dir=$(realpath -- "${1:?VPS release directory required}")
app=/opt/reader/app
node=/opt/reader/node/bin/node
settings=/etc/reader/reader.env

test "$EUID" -eq 0
test -x "$node"
test -f "$app/vps/server.js"
test -f "$settings"
test -f "$source_dir/vps/server.js"
test -d "$source_dir/local/node_modules"
test -f "$source_dir/frontend/dist/index.html"
test "$source_dir" != "$app"
# Runtimes installed on the server, not in the release: OCR Python env and the AI CLI (agy, ai:setup).
kept=(local/.venv-ocr local/.tools)
exec 9>/run/lock/reader-deploy.lock
flock 9

configuration=$("$node" - "$source_dir" "$settings" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require(path.join(process.argv[2], 'local/node_modules/dotenv'));
const env = dotenv.parse(fs.readFileSync(process.argv[3]));
const port = Number(env.PORT || 3000);
if (!path.isAbsolute(env.DATA_DIR || '') || env.DISABLE_AUTH === 'true' ||
    !Number.isInteger(port) || port < 1 || port > 65535) process.exit(1);
const data = fs.realpathSync(env.DATA_DIR);
if (data === '/opt/reader' || data.startsWith('/opt/reader/')) process.exit(1);
console.log(port);
console.log(data);
JS
)
mapfile -t config <<< "$configuration"
base="http://127.0.0.1:${config[0]}"
data="${config[1]}"
test -f "$data/reader.db"

protected_library() {
    [ "$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 2 "$base/api/books" 2>/dev/null)" = 401 ]
}
protected_library

workspace=$(mktemp -d /opt/reader/.deploy.XXXXXXXX)
candidate="$workspace/new"
previous="$workspace/old"
restart_previous=0

rollback() {
    status=$?
    trap - EXIT
    if [ -d "$previous" ]; then
        systemctl stop reader.service || exit 1
        if [ -e "$app" ]; then mv -- "$app" "$candidate" || exit 1; fi
        for item in "${kept[@]}"; do
            if [ -e "$candidate/$item" ]; then mv -- "$candidate/$item" "$previous/$item" || exit 1; fi
        done
        mv -- "$previous" "$app" || exit 1
    fi
    if [ "$restart_previous" -eq 1 ]; then systemctl start reader.service || exit 1; fi
    rm -rf -- "$workspace"
    exit "$status"
}
trap rollback EXIT

cp -a -- "$source_dir" "$candidate"
for item in "${kept[@]}"; do test ! -e "$candidate/$item"; done
if [ -f /opt/reader/qmd-runtime/node_modules/@tobilu/qmd/package.json ] && [ ! -e "$candidate/local/node_modules/@tobilu/qmd" ]; then
    mkdir -p "$candidate/local/node_modules/@tobilu"
    ln -s /opt/reader/qmd-runtime/node_modules/@tobilu/qmd "$candidate/local/node_modules/@tobilu/qmd"
fi
chown -R root:root "$candidate"
chmod 0755 "$candidate"
chown reader:reader "$candidate/extension"
if [ -f "$app/local/firebase-config.js" ]; then
    install -m 0644 "$app/local/firebase-config.js" "$candidate/local/firebase-config.js"
fi

install -d -m 0700 -o reader -g reader /var/backups/reader
backup=$(runuser -u reader -- mktemp -d /var/backups/reader/release.XXXXXXXX)
runuser -u reader -- "$node" "$app/local/library-store.js" --backup "$data" "$backup/reader.db"

systemctl stop reader.service
restart_previous=1
mv -- "$app" "$previous"
for item in "${kept[@]}"; do
    if [ -e "$previous/$item" ]; then mv -- "$previous/$item" "$candidate/$item"; fi
done
mv -- "$candidate" "$app"
systemctl start reader.service

for attempt in {1..20}; do
    if protected_library; then
        trap - EXIT
        rm -rf -- "$workspace"
        exit 0
    fi
    sleep 1
done
printf '%s\n' 'Yeni sürüm sağlık denetimini geçmedi. Önceki sürüm geri yükleniyor.' >&2
exit 1
