-- =============================================================================
--  LigaZap — testes de sql/integracao.sql (aviso ao backend e varredura).
--  Roda depois de 10_rls_test.sql, no mesmo banco (reaproveita os dados).
-- =============================================================================
\set ON_ERROR_STOP 1
\o /dev/null
set client_min_messages = error;
delete from teste.resultados;
truncate net.chamadas;

select a.id as ticket from public.atendimentos a join public.usuarios u on u.id = a.usuario_id
where u.email = 'ana@loja-a.com' and a.status = 'ativo' limit 1 \gset

-- Sem Vault configurado
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('sem Vault, a mensagem é gravada normalmente',
  format($$insert into public.mensagens (atendimento_id, conteudo) values (%L, 'sem integração')$$, :'ticket'));
select teste.falha('front não chama fn_avisar_backend',
  $$select privado.fn_avisar_backend('{}'::jsonb)$$, 'permission denied');
reset role;
select teste.ok('sem Vault, nenhuma chamada ao backend', (select count(*) = 0 from net.chamadas));

-- Com Vault configurado
insert into vault.decrypted_secrets values
  ('ligazap_backend_url', 'https://backend.exemplo/api/webhook'),
  ('ligazap_webhook_secret', 's3gredo');

set role authenticated;
insert into public.mensagens (atendimento_id, conteudo) values (:'ticket', 'Olá!') returning id as msg \gset
reset role;
select teste.ok('mensagem do atendente avisa o backend uma vez',
  (select count(*) = 1 from net.chamadas));
select teste.ok('aviso vai para a URL do Vault com o segredo no header',
  (select url = 'https://backend.exemplo/api/webhook' and headers ->> 'x-webhook-secret' = 's3gredo' from net.chamadas));
select teste.ok('aviso leva o id e NÃO leva o conteúdo da mensagem',
  (select body -> 'record' ->> 'id' = :'msg' and body -> 'record' ->> 'conteudo' is null
          and body ->> 'table' = 'mensagens' and body ->> 'type' = 'INSERT' from net.chamadas));

set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'ticket', 'cliente', 'Cliente', 'resposta', 'entregue', 'wamid.INTEG1');
reset role;
select teste.ok('mensagem do cliente não aciona envio', (select count(*) = 1 from net.chamadas));

select teste.ok('varredura agendada a cada minuto',
  exists (select 1 from cron.job where jobname = 'ligazap-varredura' and schedule = '* * * * *'));
select teste.ok('limpeza diária do histórico do cron agendada',
  exists (select 1 from cron.job where jobname = 'ligazap-limpar-historico-cron'));
do $$ begin execute (select command from cron.job where jobname = 'ligazap-varredura'); end $$;
select teste.ok('varredura chama o backend com tipo=varredura',
  (select body ->> 'tipo' = 'varredura' from net.chamadas order by id desc limit 1));

select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('admin pede sincronização de modelos', 'select public.sincronizar_modelos()');
reset role;
select teste.ok('sincronização chama o backend com a empresa do admin',
  (select body ->> 'tipo' = 'sincronizar_modelos' and body ->> 'empresa_id' = (select empresa_id::text from public.usuarios where email = 'ana@loja-a.com')
   from net.chamadas order by id desc limit 1));
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('não-admin não pede sincronização', 'select public.sincronizar_modelos()', 'Apenas administradores');
reset role;
select teste.ok('fila de espera processada a cada minuto',
  exists (select 1 from cron.job where jobname = 'ligazap-fila-espera' and schedule = '* * * * *'));
select teste.ok('sincronização de modelos agendada de hora em hora',
  exists (select 1 from cron.job where jobname = 'ligazap-sincronizar-modelos'));

-- Storage: bucket privado e políticas por atendimento
select teste.ok('bucket de mídias é privado e limitado a 16 MB',
  exists (select 1 from storage.buckets where id = 'midias' and not public and file_size_limit = 16777216));
select empresa_id::text || '/' || :'ticket' || '/foto.jpg' as caminho_ok from public.usuarios where email = 'ana@loja-a.com' \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('responsável envia arquivo para a pasta do atendimento',
  format($$insert into storage.objects (bucket_id, name) values ('midias', %L)$$, :'caminho_ok'));
select teste.falha('não envia para pasta de outro atendimento',
  format($$insert into storage.objects (bucket_id, name) values ('midias', %L)$$, split_part(:'caminho_ok', '/', 1) || '/' || gen_random_uuid() || '/x.jpg'),
  'row-level security');
select teste.ok('responsável enxerga o arquivo', (select count(*) = 1 from storage.objects where name = :'caminho_ok'));
select teste.passa('mensagem com mídia da pasta certa',
  format($$insert into public.mensagens (atendimento_id, conteudo, midia_caminho, midia_mime, midia_nome, midia_tamanho) values (%L, '', %L, 'image/jpeg', 'foto.jpg', 1000)$$, :'ticket', :'caminho_ok'));
select teste.falha('mensagem com mídia de outra pasta é recusada',
  format($$insert into public.mensagens (atendimento_id, conteudo, midia_caminho, midia_mime) values (%L, '', 'outra/pasta/x.jpg', 'image/jpeg')$$, :'ticket'),
  'Arquivo inválido');
reset role;
select teste.ok('mídia sem legenda vira imagem com rótulo padrão',
  exists (select 1 from public.mensagens where midia_caminho = :'caminho_ok' and tipo = 'image' and conteudo = '📷 Imagem'));
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não enxerga o arquivo', (select count(*) = 0 from storage.objects where name = :'caminho_ok'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);

update vault.decrypted_secrets set decrypted_secret = 'https://falhar.exemplo' where name = 'ligazap_backend_url';
set role authenticated;
select teste.passa('falha de rede não impede gravar a mensagem',
  format($$insert into public.mensagens (atendimento_id, conteudo) values (%L, 'rede fora')$$, :'ticket'));
reset role;

-- Funções do WhatsApp: reações, leitura (ticks azuis) e "digitando…"
update vault.decrypted_secrets set decrypted_secret = 'https://backend.exemplo/api/webhook' where name = 'ligazap_backend_url';
select id as msg_cli from public.mensagens where wa_message_id = 'wamid.INTEG1' \gset
update public.atendimentos set ultima_msg_cliente_em = now(), digitando_em = null where id = :'ticket';
select coalesce(max(id), 0) as n0 from net.chamadas \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('responsável reage à mensagem do cliente', format($$select public.reagir_mensagem(%L, '👍')$$, :'msg_cli'));
select teste.falha('reação precisa ser emoji', format($$select public.reagir_mensagem(%L, 'ok')$$, :'msg_cli'), 'emoji');
select teste.falha('não reage a mensagem que não chegou ao WhatsApp', format($$select public.reagir_mensagem(%L, '👍')$$, :'msg'), 'WhatsApp do cliente');
select public.sinalizar_digitando(:'ticket');
select public.sinalizar_digitando(:'ticket');
reset role;
select teste.ok('reação gravada e enviada ao backend',
  (select reacao_equipe = '👍' from public.mensagens where id = :'msg_cli')
  and exists (select 1 from net.chamadas where id > :n0 and body ->> 'tipo' = 'reacao' and body ->> 'mensagem_id' = :'msg_cli'));
select teste.ok('"digitando…" avisa no máximo 1 vez a cada 20 s',
  (select count(*) = 1 from net.chamadas where id > :n0 and body ->> 'tipo' = 'digitando'));
update public.atendimentos set nao_lidas = 2 where id = :'ticket';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.marcar_como_lido(:'ticket');
reset role;
select teste.ok('abrir a conversa manda os ticks azuis ao cliente',
  exists (select 1 from net.chamadas where id > :n0 and body ->> 'tipo' = 'lido' and body ->> 'atendimento_id' = :'ticket'));
update public.empresas set confirmar_leitura = false where id = (select empresa_id from public.atendimentos where id = :'ticket');
update public.atendimentos set nao_lidas = 1, digitando_em = null where id = :'ticket';
select count(*) as n1 from net.chamadas \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.marcar_como_lido(:'ticket');
select public.sinalizar_digitando(:'ticket');
reset role;
select teste.ok('com a confirmação de leitura desligada, nada vai ao cliente', (select count(*) = :n1 from net.chamadas));
update public.empresas set confirmar_leitura = true where id = (select empresa_id from public.atendimentos where id = :'ticket');
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('outra empresa não reage a mensagem de A', format($$select public.reagir_mensagem(%L, '❤️')$$, :'msg_cli'), 'não encontrada');
reset role;

\o
\pset footer off
select case when ok then '✅' else '❌' end as " ", nome as teste,
       case when ok then '' else coalesce(detalhe, '') end as detalhe
from teste.resultados order by n;
select count(*) filter (where ok) || ' de ' || count(*) || ' testes de integração passaram' as resumo from teste.resultados;
do $$ begin
  if exists (select 1 from teste.resultados where not ok) then raise exception 'HÁ TESTES FALHANDO'; end if;
end $$;
