#!/bin/sh
set -eu

# Create per-service databases (gateway auto-migrates ihub_auth on startup).
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "postgres" <<-EOSQL
    CREATE DATABASE ihub_auth;
    CREATE DATABASE ihub_dialog;
EOSQL

# Apply dialog-manager SQL migrations in lexical order.
for f in /migrations/dialog/*.sql; do
    [ -f "$f" ] || continue
    echo "Applying migration: $f"
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "ihub_dialog" -f "$f"
done
