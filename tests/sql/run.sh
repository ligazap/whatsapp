#!/usr/bin/env bash
# Roda os testes de segurança do banco num Postgres local descartável.
# Uso: tests/sql/run.sh   (variáveis PGHOST/PGPORT/PGUSER apontam para o servidor)
set -euo pipefail
cd "$(dirname "$0")/../.."
DB="ligazap_teste_$$"
export PGOPTIONS="-c client_min_messages=error"
psql -q -d postgres -c "create database $DB" >/dev/null
trap 'psql -q -d postgres -c "drop database if exists $DB" >/dev/null' EXIT
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f tests/sql/00_supabase_stub.sql >/dev/null 2>&1
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f sql/schema.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f sql/schema.sql >/dev/null   # reexecução: precisa ser idempotente
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f sql/integracao.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f sql/integracao.sql >/dev/null  # reexecução
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f tests/sql/10_rls_test.sql
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f tests/sql/20_integracao_test.sql
