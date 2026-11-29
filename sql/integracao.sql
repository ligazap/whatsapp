-- =============================================================================
--  Ligazap — Integração banco → backend do WhatsApp
--
--  1. Cada mensagem nova de atendente (status "pendente") avisa o backend na
--     hora, que envia pela Cloud API da Meta.
--  2. A cada minuto, uma VARREDURA reenvia o que ficou para trás (backend
--     fora do ar, "cold start", aviso perdido) e encerra envios travados.
--
--  Pré-requisitos (uma vez só, no painel do Supabase):
--    a) Database → Extensions: ligue "pg_net" e "pg_cron".
--    b) SQL Editor: grave a URL do backend e o segredo no Vault (criptografado):
--         select vault.create_secret('https://SEU-PROJETO.vercel.app/api/webhook', 'ligazap_backend_url');
--         select vault.create_secret('MESMO-VALOR-DO-SUPABASE_WEBHOOK_SECRET',   'ligazap_webhook_secret');
--       Para trocar depois:
--         select vault.update_secret(id, 'novo-valor') from vault.secrets where name = 'ligazap_backend_url';
--
--  Rode este arquivo DEPOIS do schema.sql. Pode ser executado de novo.
--  Sem os segredos no Vault, nada quebra: as mensagens ficam "pendente" e
--  saem assim que a integração for configurada (até 1h; depois expiram).
-- =============================================================================

-- Chamada HTTP assíncrona ao backend (pg_net não bloqueia o INSERT)
create or replace function public.fn_avisar_backend(p_corpo jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_url     text;
  v_segredo text;
begin
  select decrypted_secret into v_url     from vault.decrypted_secrets where name = 'ligazap_backend_url';
  select decrypted_secret into v_segredo from vault.decrypted_secrets where name = 'ligazap_webhook_secret';
  if v_url is null or v_segredo is null then
    raise warning 'Ligazap: integração não configurada (segredos ligazap_backend_url / ligazap_webhook_secret no Vault).';
    return;
  end if;

  perform net.http_post(
    url                  := v_url,
    body                 := p_corpo,
    headers              := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', v_segredo),
    timeout_milliseconds := 10000
  );
exception when others then
  -- Nunca impede a gravação da mensagem: a varredura cobre a falha
  raise warning 'Ligazap: não foi possível avisar o backend: %', sqlerrm;
end $$;

revoke all on function public.fn_avisar_backend(jsonb) from public, anon, authenticated;

-- Aviso imediato de envio. O corpo leva só o id: o backend lê o conteúdo do banco.
create or replace function public.fn_mensagem_avisar_envio()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.remetente_tipo = 'atendente' and new.status_leitura = 'pendente' then
    perform public.fn_avisar_backend(jsonb_build_object(
      'type', 'INSERT',
      'table', 'mensagens',
      'record', jsonb_build_object('id', new.id, 'remetente_tipo', new.remetente_tipo)
    ));
  end if;
  return null;
end $$;

revoke all on function public.fn_mensagem_avisar_envio() from public, anon, authenticated;

drop trigger if exists trg_mensagens_avisar_envio on public.mensagens;
create trigger trg_mensagens_avisar_envio
  after insert on public.mensagens
  for each row execute function public.fn_mensagem_avisar_envio();

-- Varredura a cada minuto (cron.schedule com o mesmo nome substitui o agendamento)
select cron.schedule(
  'ligazap-varredura',
  '* * * * *',
  $$ select public.fn_avisar_backend('{"tipo": "varredura"}'::jsonb) $$
);

-- Limpeza diária do histórico do pg_cron (a varredura gera ~1.400 registros por dia)
select cron.schedule(
  'ligazap-limpar-historico-cron',
  '17 4 * * *',
  $$ delete from cron.job_run_details where end_time < now() - interval '7 days' $$
);

-- Conferir depois:
--   select jobname, schedule, active from cron.job;
--   select status_code, content, created from net._http_response order by created desc limit 10;
