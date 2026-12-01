-- =============================================================================
--  LigaZap — Integração banco → backend do WhatsApp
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
create or replace function privado.fn_avisar_backend(p_corpo jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_url     text;
  v_segredo text;
begin
  select decrypted_secret into v_url     from vault.decrypted_secrets where name = 'ligazap_backend_url';
  select decrypted_secret into v_segredo from vault.decrypted_secrets where name = 'ligazap_webhook_secret';
  if v_url is null or v_segredo is null then
    raise warning 'LigaZap: integração não configurada (segredos ligazap_backend_url / ligazap_webhook_secret no Vault).';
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
  raise warning 'LigaZap: não foi possível avisar o backend: %', sqlerrm;
end $$;

revoke all on function privado.fn_avisar_backend(jsonb) from public, anon, authenticated;

-- Aviso imediato de envio. O corpo leva só o id: o backend lê o conteúdo do banco.
create or replace function privado.fn_mensagem_avisar_envio()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.remetente_tipo = 'atendente' and new.status_leitura = 'pendente' then
    perform privado.fn_avisar_backend(jsonb_build_object(
      'type', 'INSERT',
      'table', 'mensagens',
      'record', jsonb_build_object('id', new.id, 'remetente_tipo', new.remetente_tipo)
    ));
  end if;
  return null;
end $$;

revoke all on function privado.fn_mensagem_avisar_envio() from public, anon, authenticated;

drop trigger if exists trg_mensagens_avisar_envio on public.mensagens;
create trigger trg_mensagens_avisar_envio
  after insert on public.mensagens
  for each row execute function privado.fn_mensagem_avisar_envio();

-- Sincronizar modelos de mensagem com a Meta agora (admin; senão, roda de hora em hora)
create or replace function public.sincronizar_modelos()
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores podem sincronizar modelos.' using errcode = '42501';
  end if;
  perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'sincronizar_modelos', 'empresa_id', v_eu.empresa_id));
end $$;

revoke all on function public.sincronizar_modelos() from public, anon;
grant execute on function public.sincronizar_modelos() to authenticated;

-- Sincronização automática dos modelos de todas as empresas, de hora em hora
select cron.schedule(
  'ligazap-sincronizar-modelos',
  '23 * * * *',
  $$ select privado.fn_avisar_backend('{"tipo": "sincronizar_modelos"}'::jsonb) $$
);

-- -----------------------------------------------------------------------------
-- Mídias: bucket PRIVADO "midias" no Supabase Storage.
-- Caminho: <empresa_id>/<atendimento_id>/<arquivo>. Limite 16 MB (o do WhatsApp para áudio/vídeo).
-- Ler: quem enxerga o atendimento. Enviar: quem pode responder o atendimento. Apagar: ninguém (só o backend).
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('midias', 'midias', false, 16777216, array[
  'image/jpeg', 'image/png', 'image/webp',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'audio/webm',
  'video/mp4', 'video/3gpp',
  'application/pdf', 'text/plain', 'text/csv',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists ligazap_midias_ler on storage.objects;
create policy ligazap_midias_ler on storage.objects for select to authenticated
  using (bucket_id = 'midias'
         and (storage.foldername(name))[1] = (select privado.fn_empresa_atual())::text
         and privado.fn_pode_ver_atendimento(privado.fn_uuid_ou_nulo((storage.foldername(name))[2])));

drop policy if exists ligazap_midias_enviar on storage.objects;
create policy ligazap_midias_enviar on storage.objects for insert to authenticated
  with check (bucket_id = 'midias'
              and (storage.foldername(name))[1] = (select privado.fn_empresa_atual())::text
              and privado.fn_pode_responder(privado.fn_uuid_ou_nulo((storage.foldername(name))[2])));

-- Arquivos de mensagens agendadas: <empresa>/agendamentos/<uuid>/<arquivo>. Qualquer pessoa da empresa
-- envia (o agendamento é validado pela RPC); leem quem vê o agendamento ou uma conversa que recebeu o arquivo.
drop policy if exists ligazap_midias_agendamento_enviar on storage.objects;
create policy ligazap_midias_agendamento_enviar on storage.objects for insert to authenticated
  with check (bucket_id = 'midias'
              and (storage.foldername(name))[1] = (select privado.fn_empresa_atual())::text
              and (storage.foldername(name))[2] = 'agendamentos'
              and privado.fn_uuid_ou_nulo((storage.foldername(name))[3]) is not null);

drop policy if exists ligazap_midias_agendamento_ler on storage.objects;
create policy ligazap_midias_agendamento_ler on storage.objects for select to authenticated
  using (bucket_id = 'midias'
         and (storage.foldername(name))[1] = (select privado.fn_empresa_atual())::text
         and (storage.foldername(name))[2] = 'agendamentos'
         and privado.fn_pode_ver_midia_agendada(name));

-- Varredura a cada minuto (cron.schedule com o mesmo nome substitui o agendamento)
select cron.schedule(
  'ligazap-varredura',
  '* * * * *',
  $$ select privado.fn_avisar_backend('{"tipo": "varredura"}'::jsonb) $$
);

-- Fila de espera: avisa/atualiza a posição dos clientes a cada minuto
select cron.schedule(
  'ligazap-fila-espera',
  '* * * * *',
  $$ select public.processar_fila_espera() $$
);

-- Mensagens agendadas: envia as que venceram, a cada minuto
select cron.schedule(
  'ligazap-agendamentos',
  '* * * * *',
  $$ select privado.fn_processar_agendamentos() $$
);

-- Automações: encerramento por inatividade e distribuição automática da fila, a cada minuto
select cron.schedule(
  'ligazap-automacoes',
  '* * * * *',
  $$ select privado.fn_automacoes() $$
);

-- LGPD: prazo de guarda das conversas encerradas (empresas.retencao_dias), todo dia de madrugada
select cron.schedule(
  'ligazap-prazo-guarda',
  '41 5 * * *',
  $$ select privado.fn_aplicar_prazo_guarda() $$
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

-- Limpeza: versões antigas das funções internas no schema public (ver schema.sql)
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as assinatura from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.proname like 'fn\_%' loop
    begin
      execute format('drop function %s', f.assinatura);
    exception when dependent_objects_still_exist then
      raise warning 'LigaZap: % ainda tem dependências e não foi removida', f.assinatura;
    end;
  end loop;
end $$;
