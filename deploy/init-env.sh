#!/bin/sh
# Keep one set of credentials for the lifetime of the service volumes.
set -eu
cd "$(dirname "$0")/.."
umask 077
touch .env
chmod 600 .env
if ! grep -Eq '^[[:space:]]*(export[[:space:]]+)?MAGICDOC_DB_PASSWORD[[:space:]]*=' .env; then
    value=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    [ "${#value}" -eq 64 ]
    printf '\nMAGICDOC_DB_PASSWORD=%s\n' "$value" >> .env
fi
