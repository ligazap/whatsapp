#!/usr/bin/env bash
# Aplica sql/schema.sql e depois sql/integracao.sql no Supabase do LigaZap pela Management API e confere a segurança.
# Usado pelo CI (job "banco") na main. O token vem de SUPABASE_ACCESS_TOKEN (segredo do repositório; nunca em arquivo).
# Projeto fixo: lcrypjoyqcjriplgoawh ("Liga WhatsApp"). Nunca o projeto do Protocolo.
set -euo pipefail
REF="lcrypjoyqcjriplgoawh"
API="https://api.supabase.com/v1/projects/$REF/database/query"
: "${SUPABASE_ACCESS_TOKEN:?defina o segredo SUPABASE_ACCESS_TOKEN}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

consulta() {   # $1 = arquivo com o SQL; imprime a resposta; falha se não for 2xx
  python3 -c 'import json,sys; print(json.dumps({"query": open(sys.argv[1], encoding="utf-8").read()}))' "$1" > "$tmp/corpo.json"
  local codigo
  codigo=$(curl -sS -o "$tmp/resp.json" -w '%{http_code}' -X POST "$API" \
    -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H 'Content-Type: application/json' \
    --data-binary @"$tmp/corpo.json" --max-time 600)
  if [[ "$codigo" != 2* ]]; then
    echo "::error::$1: HTTP $codigo: $(head -c 500 "$tmp/resp.json")"
    return 1
  fi
  cat "$tmp/resp.json"
}

# A ordem importa: o schema.sql revoga os privilégios das funções e o integracao.sql devolve os de sincronizar_modelos.
for f in sql/schema.sql sql/integracao.sql; do
  echo "▶ aplicando $f"
  consulta "$f" > /dev/null
done

echo "▶ conferindo a segurança"
cat > "$tmp/conferir.sql" <<'SQL'
select
  (select count(*) from pg_tables t join pg_class c on c.relname = t.tablename and c.relnamespace = 'public'::regnamespace
    where t.schemaname = 'public' and not c.relrowsecurity) as tabelas_sem_rls,
  (select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee = 'anon') as grants_anon,
  (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'fn\_%') as fn_no_public,
  has_function_privilege('authenticated', 'public.sincronizar_modelos()', 'execute') as modelos_ok
SQL
r=$(consulta "$tmp/conferir.sql")
echo "$r"
python3 - "$r" <<'PY'
import json, sys
l = json.loads(sys.argv[1])[0]
erros = []
if l["tabelas_sem_rls"]: erros.append(f'{l["tabelas_sem_rls"]} tabela(s) sem RLS')
if l["grants_anon"]: erros.append(f'{l["grants_anon"]} grant(s) para anon')
if l["fn_no_public"]: erros.append(f'{l["fn_no_public"]} função(ões) fn_* no schema public')
if not l["modelos_ok"]: erros.append('sincronizar_modelos sem EXECUTE (rode o integracao.sql)')
if erros:
    print('::error::' + '; '.join(erros)); sys.exit(1)
print('✅ banco aplicado e conferido')
PY
