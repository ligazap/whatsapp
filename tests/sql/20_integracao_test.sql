-- =============================================================================
--  Ligazap — testes de sql/integracao.sql (aviso ao backend e varredura).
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
  $$select public.fn_avisar_backend('{}'::jsonb)$$, 'permission denied');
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

update vault.decrypted_secrets set decrypted_secret = 'https://falhar.exemplo' where name = 'ligazap_backend_url';
set role authenticated;
select teste.passa('falha de rede não impede gravar a mensagem',
  format($$insert into public.mensagens (atendimento_id, conteudo) values (%L, 'rede fora')$$, :'ticket'));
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
