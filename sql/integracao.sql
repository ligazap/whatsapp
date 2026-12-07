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

-- "Testar conexão" do canal (admin): o backend consulta a Meta e grava a saúde do número em canais.meta_*
create or replace function public.verificar_canal(p_canal_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores podem testar canais.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.canais where id = p_canal_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Canal inválido.' using errcode = '22023';
  end if;
  perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'verificar_canal', 'canal_id', p_canal_id));
end $$;

-- Novo modelo de mensagem (admin): valida aqui, o backend envia à Meta para aprovação
drop function if exists public.pedir_modelo(uuid, text, text, text, text[], text);
-- p_botoes = até 3 botões de resposta rápida (ex.: Confirmar, Remarcar, Cancelar), até 25 caracteres cada
create or replace function public.pedir_modelo(p_canal_id uuid, p_nome text, p_categoria text, p_corpo text,
                                               p_exemplos text[] default '{}', p_idioma text default 'pt_BR',
                                               p_botoes text[] default '{}')
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_eu    public.usuarios := privado.fn_exigir_usuario();
  v_nome  text := lower(btrim(coalesce(p_nome, '')));
  v_corpo text := btrim(coalesce(p_corpo, ''));
  v_nums  int[];
  v_qtd   int;
  v_id    uuid;
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores criam modelos.' using errcode = '42501'; end if;
  if not exists (select 1 from public.canais where id = p_canal_id and empresa_id = v_eu.empresa_id and coalesce(waba_id_meta, '') <> '') then
    raise exception 'Canal inválido ou sem o ID da conta do WhatsApp (WABA).' using errcode = '22023';
  end if;
  if v_nome !~ '^[a-z0-9_]+$' or char_length(v_nome) > 512 then
    raise exception 'Nome do modelo: só letras minúsculas sem acento, números e _ (ex.: lembrete_consulta).' using errcode = '22023';
  end if;
  if coalesce(p_categoria, '') not in ('UTILITY', 'MARKETING') then raise exception 'Categoria inválida.' using errcode = '22023'; end if;
  if char_length(v_corpo) not between 1 and 1024 then raise exception 'O texto deve ter de 1 a 1024 caracteres.' using errcode = '22023'; end if;
  if exists (select 1 from public.modelos_mensagem where canal_id = p_canal_id and nome = v_nome and idioma = coalesce(p_idioma, 'pt_BR'))
     or exists (select 1 from public.modelos_pedidos where canal_id = p_canal_id and nome = v_nome and status <> 'erro') then
    raise exception 'Já existe um modelo com esse nome neste canal.' using errcode = '23505';
  end if;
  -- Variáveis {{1}}, {{2}}… em sequência, uma amostra para cada (a Meta exige), e o texto não começa nem termina nelas
  select coalesce(array_agg(distinct (m[1])::int order by (m[1])::int), '{}') into v_nums from regexp_matches(v_corpo, '[{][{]([0-9]+)[}][}]', 'g') m;
  v_qtd := coalesce(array_length(v_nums, 1), 0);
  if v_qtd > 0 and v_nums <> (select array_agg(g order by g) from generate_series(1, v_qtd) g) then
    raise exception 'Numere as variáveis em sequência: {{1}}, {{2}}, {{3}}…' using errcode = '22023';
  end if;
  if v_qtd > 0 and (v_corpo ~ '^[{][{][0-9]+[}][}]' or v_corpo ~ '[{][{][0-9]+[}][}][.!?]?$') then
    raise exception 'A Meta não aceita texto que começa ou termina com uma variável. Escreva algo antes e depois.' using errcode = '22023';
  end if;
  if coalesce(array_length(p_exemplos, 1), 0) <> v_qtd or exists (select 1 from unnest(coalesce(p_exemplos, '{}')) x where btrim(x) = '') then
    raise exception 'Preencha um exemplo para cada variável ({{1}}, {{2}}…).' using errcode = '22023';
  end if;
  if coalesce(array_length(p_botoes, 1), 0) > 3
     or exists (select 1 from unnest(coalesce(p_botoes, '{}')) b where char_length(btrim(b)) not between 1 and 25)
     or (select count(distinct lower(btrim(b))) from unnest(coalesce(p_botoes, '{}')) b) <> coalesce(array_length(p_botoes, 1), 0) then
    raise exception 'Botões: até 3, cada um com 1 a 25 caracteres e sem repetir.' using errcode = '22023';
  end if;
  insert into public.modelos_pedidos (empresa_id, canal_id, nome, idioma, categoria, corpo, exemplos, botoes, criado_por)
  values (v_eu.empresa_id, p_canal_id, v_nome, coalesce(p_idioma, 'pt_BR'), p_categoria, v_corpo, coalesce(p_exemplos, '{}'),
          (select coalesce(array_agg(btrim(b)), '{}') from unnest(coalesce(p_botoes, '{}')) b), v_eu.id)
  returning id into v_id;
  perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'criar_modelo', 'pedido_id', v_id));
  return v_id;
end $$;

-- Perfil do número no WhatsApp (admin): ler da Meta ou pedir alteração. O backend fala com a Graph API e grava
-- em canais.meta_perfil / meta_perfil_erro. A foto vai como data URL (JPEG/PNG já reduzido no painel, até ~2 MB).
create or replace function public.ler_perfil_whatsapp(p_canal_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores alteram o perfil do número.' using errcode = '42501'; end if;
  if not exists (select 1 from public.canais where id = p_canal_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Canal inválido.' using errcode = '22023';
  end if;
  perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'perfil_canal', 'canal_id', p_canal_id));
end $$;

create or replace function public.salvar_perfil_whatsapp(p_canal_id uuid, p_dados jsonb, p_foto text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_eu    public.usuarios := privado.fn_exigir_usuario();
  v_d     jsonb := coalesce(p_dados, '{}');
  v_sites jsonb := coalesce(p_dados -> 'websites', '[]');
  v_id    uuid;
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores alteram o perfil do número.' using errcode = '42501'; end if;
  if not exists (select 1 from public.canais where id = p_canal_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Canal inválido.' using errcode = '22023';
  end if;
  -- Limites da Meta para o perfil comercial
  if char_length(coalesce(v_d ->> 'about', '')) > 139 then raise exception 'Recado: até 139 caracteres.' using errcode = '22023'; end if;
  if char_length(coalesce(v_d ->> 'description', '')) > 512 then raise exception 'Descrição: até 512 caracteres.' using errcode = '22023'; end if;
  if char_length(coalesce(v_d ->> 'address', '')) > 256 then raise exception 'Endereço: até 256 caracteres.' using errcode = '22023'; end if;
  if coalesce(v_d ->> 'email', '') <> '' and (char_length(v_d ->> 'email') > 128 or (v_d ->> 'email') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') then
    raise exception 'E-mail inválido.' using errcode = '22023';
  end if;
  if jsonb_typeof(v_sites) <> 'array' or jsonb_array_length(v_sites) > 2
     or exists (select 1 from jsonb_array_elements_text(v_sites) w where w !~ '^https?://' or char_length(w) > 256) then
    raise exception 'Sites: até 2 endereços começando com https://' using errcode = '22023';
  end if;
  if coalesce(v_d ->> 'vertical', '') <> '' and v_d ->> 'vertical' not in ('HEALTH', 'PROF_SERVICES', 'NONPROFIT', 'EDU', 'GOVT',
       'BEAUTY', 'RETAIL', 'FINANCE', 'OTHER', 'UNDEFINED') then
    raise exception 'Categoria inválida.' using errcode = '22023';
  end if;
  if p_foto is not null and (p_foto !~ '^data:image/(jpeg|png);base64,[A-Za-z0-9+/=]+$' or char_length(p_foto) > 3000000) then
    raise exception 'Foto inválida: use JPG ou PNG de até 2 MB.' using errcode = '22023';
  end if;
  delete from public.canais_perfil_pedidos where canal_id = p_canal_id;   -- vale o pedido mais recente
  insert into public.canais_perfil_pedidos (empresa_id, canal_id, dados, foto, criado_por)
  values (v_eu.empresa_id, p_canal_id,
          jsonb_strip_nulls(jsonb_build_object('about', v_d -> 'about', 'description', v_d -> 'description', 'address', v_d -> 'address',
            'email', v_d -> 'email', 'websites', v_sites, 'vertical', v_d -> 'vertical')),
          p_foto, v_eu.id)
  returning id into v_id;
  update public.canais set meta_perfil_erro = null where id = p_canal_id;
  perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'perfil_canal', 'canal_id', p_canal_id, 'pedido_id', v_id));
  return v_id;
end $$;

revoke all on function public.ler_perfil_whatsapp(uuid), public.salvar_perfil_whatsapp(uuid, jsonb, text) from public, anon;
grant execute on function public.ler_perfil_whatsapp(uuid), public.salvar_perfil_whatsapp(uuid, jsonb, text) to authenticated;

-- Conector de API (admin): "Testar" executa uma operação de leitura no backend e grava o resultado em integracoes_api.teste;
-- "Sincronizar agora" pede uma rodada fora do horário (catálogo, ocupados e caixa de saída)
create or replace function public.testar_integracao(p_operacao text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_i public.integracoes_api;
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores testam a integração.' using errcode = '42501';
  end if;
  select * into v_i from public.integracoes_api where empresa_id = v_eu.empresa_id;
  if v_i.base_url is null then
    raise exception 'Salve a URL base antes de testar.' using errcode = '22023';
  end if;
  if p_operacao not in ('listarEspecialidades', 'listarConvenios', 'listarProfissionais', 'listarGrade', 'listarOcupados')
     or not coalesce(v_i.operacoes ? p_operacao, false) then
    raise exception 'Escolha uma operação de consulta já salva (listar…).' using errcode = '22023';
  end if;
  update public.integracoes_api set teste = jsonb_build_object('situacao', 'aguardando', 'operacao', p_operacao, 'em', now())
   where empresa_id = v_eu.empresa_id;
  perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'integracao_testar', 'empresa_id', v_eu.empresa_id, 'operacao', p_operacao));
end $$;

create or replace function public.sincronizar_integracao()
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores sincronizam a integração.' using errcode = '42501';
  end if;
  update public.integracoes_api set sincronizar_ja = true where empresa_id = v_eu.empresa_id and ativo;
  if not found then
    raise exception 'Ligue e salve a integração antes de sincronizar.' using errcode = '22023';
  end if;
  perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'integracoes', 'empresa_id', v_eu.empresa_id));
end $$;

revoke all on function public.testar_integracao(text), public.sincronizar_integracao() from public, anon;
grant execute on function public.testar_integracao(text), public.sincronizar_integracao() to authenticated;

revoke all on function public.verificar_canal(uuid), public.pedir_modelo(uuid, text, text, text, text[], text, text[]) from public, anon;
grant execute on function public.verificar_canal(uuid), public.pedir_modelo(uuid, text, text, text, text[], text, text[]) to authenticated;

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

-- Arquivos das respostas rápidas: <empresa>/respostas/<uuid>/<arquivo>. A empresa toda lê (para enviar);
-- envia quem pode gerenciar respostas.
drop policy if exists ligazap_midias_respostas_enviar on storage.objects;
create policy ligazap_midias_respostas_enviar on storage.objects for insert to authenticated
  with check (bucket_id = 'midias'
              and (storage.foldername(name))[1] = (select privado.fn_empresa_atual())::text
              and (storage.foldername(name))[2] = 'respostas'
              and privado.fn_uuid_ou_nulo((storage.foldername(name))[3]) is not null
              and privado.fn_tem_permissao('gerenciar_respostas'));
drop policy if exists ligazap_midias_respostas_ler on storage.objects;
create policy ligazap_midias_respostas_ler on storage.objects for select to authenticated
  using (bucket_id = 'midias'
         and (storage.foldername(name))[1] = (select privado.fn_empresa_atual())::text
         and (storage.foldername(name))[2] = 'respostas');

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

-- Alertas de pausa com o LigaZap fechado (Web Push): a cada minuto, só chama o backend quando há aviso
select cron.schedule(
  'ligazap-push-pausas',
  '* * * * *',
  $$ select privado.fn_avisar_backend('{"tipo": "push_pausas"}'::jsonb) where privado.fn_ha_alertas_pausa() $$
);

-- Conector de API: a cada minuto, só chama o backend quando há evento na caixa de saída ou sincronização vencida
select cron.schedule(
  'ligazap-integracoes',
  '* * * * *',
  $$ select privado.fn_avisar_backend('{"tipo": "integracoes"}'::jsonb) where privado.fn_ha_integracao_pendente() $$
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
