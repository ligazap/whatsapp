#!/bin/bash
# =============================================================================
#  Ligazap — início de sessão do Claude Code (nuvem)
#  1. Instala as dependências do backend (só quando package*.json mudam)
#  2. Sobe o Postgres local usado pelos testes do banco (tests/sql/run.sh)
#  3. Confere e mostra se a sessão está ligada aos serviços CERTOS do projeto:
#     GitHub ligazap/whatsapp, Supabase lcrypjoyqcjriplgoawh, Vercel "whatsapp"
#     e a saúde do backend. A verificação nunca impede a sessão de abrir.
#  Credenciais: o proxy da sessão injeta os tokens de api.supabase.com e
#  api.vercel.com; aqui só se envia "Bearer proxy-injected". Nada é impresso.
# =============================================================================
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "${CLAUDE_PROJECT_DIR:-.}"

SUPABASE_REF="lcrypjoyqcjriplgoawh"
VERCEL_PROJETO="whatsapp"
BACKEND_URL="https://whatsapp-ligazap.vercel.app"
PG_DIR="/var/tmp/ligazap-pg"
PG_PORTA=54329

# -----------------------------------------------------------------------------
# 1. Dependências do backend
# -----------------------------------------------------------------------------
hashes=backend/node_modules/.session-start.sha256
if ! sha256sum --check --status "$hashes" 2>/dev/null; then
  rm -f "$hashes"
  (cd backend && npm install --no-audit --no-fund --loglevel=error >&2)
  sha256sum .claude/hooks/session-start.sh backend/package.json backend/package-lock.json > "$hashes"
fi

# -----------------------------------------------------------------------------
# 2. Postgres local para os testes do banco
# -----------------------------------------------------------------------------
PG_BIN=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
pg_status="indisponível (Postgres não instalado nesta máquina)"
if [ -n "$PG_BIN" ] && id postgres >/dev/null 2>&1; then
  mkdir -p "$PG_DIR" && chown postgres "$PG_DIR"
  if [ ! -d "$PG_DIR/data" ]; then
    su postgres -c "$PG_BIN/initdb -D $PG_DIR/data -A trust -U postgres" >/dev/null
  fi
  if ! su postgres -c "$PG_BIN/pg_ctl -D $PG_DIR/data status" >/dev/null 2>&1; then
    su postgres -c "$PG_BIN/pg_ctl -D $PG_DIR/data -o '-k $PG_DIR -p $PG_PORTA -c listen_addresses=' -l $PG_DIR/log -w start" >/dev/null
  fi
  pg_status="pronto (tests/sql/run.sh)"
  if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
    {
      echo "export PGHOST=$PG_DIR"
      echo "export PGPORT=$PG_PORTA"
      echo "export PGUSER=postgres"
    } >> "$CLAUDE_ENV_FILE"
  fi
fi

# -----------------------------------------------------------------------------
# 3. Verificação dos vínculos (falhas viram aviso, nunca erro)
# -----------------------------------------------------------------------------
set +e
api() { curl -s -m 8 -H "Authorization: Bearer proxy-injected" "$@"; }
campo() { python3 -I -c "import sys,json
try:
  d=json.load(sys.stdin); print(eval(sys.argv[1]))
except Exception: print('')" "$1"; }

origem=$(git remote get-url origin 2>/dev/null)
case "$origem" in
  *github.com/ligazap/whatsapp*) gh_status="✅ ligazap/whatsapp" ;;
  *) gh_status="⚠️ origin inesperado: ${origem:-nenhum}" ;;
esac
git ls-remote --exit-code origin main >/dev/null 2>&1 || gh_status="$gh_status (⚠️ sem acesso de leitura ao GitHub)"

sb=$(api "https://api.supabase.com/v1/projects/$SUPABASE_REF" | campo "d.get('name','')+' | '+d.get('status','')")
outros=$(api "https://api.supabase.com/v1/projects" | campo "', '.join(p['name'] for p in d if p.get('ref', p.get('id'))!='$SUPABASE_REF')")
if [ -n "$sb" ] && [ "$sb" != " | " ]; then
  sb_status="✅ $sb (ref $SUPABASE_REF)"
  [ -n "$outros" ] && sb_status="$sb_status — ⚠️ o token também enxerga: $outros (NÃO usar)"
else
  sb_status="⚠️ sem acesso a api.supabase.com (credencial do ambiente ausente ou expirada)"
fi

vc=$(api "https://api.vercel.com/v6/deployments?projectId=$VERCEL_PROJETO&limit=1&target=production" \
  | campo "(lambda x: x.get('state','?')+' | commit '+(x.get('meta') or {}).get('githubCommitSha','')[:7])(d['deployments'][0])")
if [ -n "$vc" ]; then vc_status="✅ projeto $VERCEL_PROJETO — último deploy de produção: $vc"
else vc_status="⚠️ sem acesso a api.vercel.com (credencial do ambiente ausente ou expirada)"; fi

saude=$(curl -s -m 8 "$BACKEND_URL/health" | campo "'ok' if d.get('ok') else ''")
if [ "$saude" = "ok" ]; then be_status="✅ $BACKEND_URL/api/webhook respondendo"
else be_status="⚠️ $BACKEND_URL/health não respondeu (Vercel fora do ar, protegida por login ou host bloqueado)"; fi

cat <<TXT
## Ligazap — vínculos desta sessão (verificados agora)
- GitHub: $gh_status
- Supabase: $sb_status
- Vercel: $vc_status
- Backend: $be_status
- Postgres local de testes: $pg_status
Regras: use SEMPRE o Supabase $SUPABASE_REF e nunca o projeto do Protocolo; peça confirmação antes de alterar dados. Detalhes no CLAUDE.md.
TXT
exit 0
