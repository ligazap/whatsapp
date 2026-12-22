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

-- Mensagens agendadas
select empresa_id as emp from public.usuarios where email = 'ana@loja-a.com' \gset
select canal_id as canal from public.atendimentos where id = :'ticket' \gset
select id as modelo from public.modelos_mensagem where nome = 'boas_vindas' and empresa_id = :'emp' \gset
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values
  (:'emp', 'Joana Silva', '55', '84911110001'), (:'emp', 'Pedro Souza', '55', '84911110002');
reset role;
select id as c_joana from public.contatos where numero_telefone = '84911110001' \gset
select id as c_pedro from public.contatos where numero_telefone = '84911110002' \gset
-- Joana tem conversa recente (janela aberta); Pedro nunca escreveu
set role service_role;
insert into public.atendimentos (empresa_id, contato_id, canal_id, status, ultima_msg_cliente_em) values (:'emp', :'c_joana', :'canal', 'encerrado', now() - interval '2 hours');
reset role;

-- Agendamento de texto livre/arquivo criado antes da regra "só modelo": entra direto na tabela,
-- para continuar testando o envio dos agendamentos antigos que ainda existem
create or replace function teste.agendar_legado(p_email text, p_canal uuid, p_contatos uuid[], p_texto text,
  p_enviar_em timestamptz default now() + interval '1 hour', p_por_minuto int default 200, p_repetir text default 'nao',
  p_repetir_ate date default null, p_midia text default null, p_mime text default null, p_nome text default null, p_tam bigint default null)
returns uuid language plpgsql as $f$
declare v_u public.usuarios; v_id uuid;
begin
  select * into v_u from public.usuarios where email = p_email;
  insert into public.agendamentos (empresa_id, criado_por, canal_id, enviar_em, tipo, conteudo, repetir, repetir_ate, por_minuto,
                                   midia_caminho, midia_mime, midia_nome, midia_tamanho)
  values (v_u.empresa_id, v_u.id, p_canal, p_enviar_em, 'texto', nullif(btrim(coalesce(p_texto, '')), ''), p_repetir,
          case when p_repetir <> 'nao' then p_repetir_ate end, p_por_minuto, p_midia, p_mime, p_nome, p_tam)
  returning id into v_id;
  update public.agendamentos set serie_id = v_id where id = v_id;
  insert into public.agendamento_destinos (agendamento_id, empresa_id, contato_id) select v_id, v_u.empresa_id, unnest(p_contatos);
  return v_id;
end $f$;

select teste.agendar_legado('ana@loja-a.com', :'canal', array[:'c_joana', :'c_pedro']::uuid[], 'Olá {{nome}}, lembrete da sua consulta amanhã.') as ag_texto \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('agendamento de texto livre é recusado (só modelo aprovado)',
  format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L]::uuid[], 'Olá!')$$, :'canal', :'c_joana'), 'modelo aprovado');
select public.criar_agendamento(now() + interval '1 hour', :'canal', null, array[:'c_pedro']::uuid[], null, :'modelo', array['{{nome}}', 'A1']) as ag_modelo \gset
select teste.falha('agendamento no passado é recusado', format($$select public.criar_agendamento(now() - interval '1 day', %L, null, array[%L]::uuid[], 'x')$$, :'canal', :'c_joana'), 'futuro');
select teste.falha('modelo com variáveis faltando é recusado', format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L]::uuid[], null, %L, array['só uma'])$$, :'canal', :'c_joana', :'modelo'), 'variável');
select teste.ok('agendamento criado com um destino por contato',
  (select count(*) = 2 from public.agendamento_destinos where agendamento_id = :'ag_texto'));
select teste.falha('ninguém altera agendamento direto na tabela', format($$update public.agendamentos set enviar_em = now() where id = %L$$, :'ag_texto'), 'permission denied');
reset role;

update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não agenda para vários contatos', format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L, %L]::uuid[], 'oi')$$, :'canal', :'c_joana', :'c_pedro'), 'vários contatos');
select teste.ok('atendente não vê agendamentos de outra pessoa', (select count(*) = 0 from public.agendamentos where id = :'ag_texto'));
select teste.falha('atendente não cancela agendamento de outra pessoa', format($$select public.cancelar_agendamento(%L)$$, :'ag_texto'), 'não encontrado');
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';

-- Vence e roda a rotina do pg_cron
update public.agendamentos set enviar_em = now() - interval '1 minute' where id in (:'ag_texto', :'ag_modelo');
select coalesce(max(id), 0) as n2 from net.chamadas \gset
select privado.fn_processar_agendamentos();
select teste.ok('texto agendado vai para quem tem a janela aberta, com {{nome}} preenchido',
  exists (select 1 from public.agendamento_destinos d join public.mensagens m on m.atendimento_id = d.atendimento_id
          where d.agendamento_id = :'ag_texto' and d.contato_id = :'c_joana' and d.status = 'enviado'
            and m.conteudo = 'Olá Joana, lembrete da sua consulta amanhã.' and m.status_leitura = 'pendente'));
select teste.ok('texto agendado não vai para quem está fora da janela de 24 h',
  (select status = 'ignorado' and detalhe like '%modelo aprovado%' from public.agendamento_destinos where agendamento_id = :'ag_texto' and contato_id = :'c_pedro'));
select teste.ok('modelo agendado vai mesmo fora da janela, com {{nome}} nas variáveis',
  exists (select 1 from public.agendamento_destinos d join public.mensagens m on m.atendimento_id = d.atendimento_id
          where d.agendamento_id = :'ag_modelo' and d.status = 'enviado' and m.tipo = 'template' and m.modelo_parametros = '["Pedro", "A1"]'::jsonb));
select teste.ok('agendamentos concluídos e o backend avisado para enviar',
  (select bool_and(status = 'concluido') from public.agendamentos where id in (:'ag_texto', :'ag_modelo'))
  and (select count(*) >= 2 from net.chamadas where id > :n2 and body ->> 'table' = 'mensagens'));
select teste.ok('envio agendado a quem não tinha conversa abre atendimento com quem agendou',
  (select a.status = 'ativo' and a.usuario_id = (select id from public.usuarios where email = 'ana@loja-a.com')
   from public.agendamento_destinos d join public.atendimentos a on a.id = d.atendimento_id
   where d.agendamento_id = :'ag_modelo'));
select privado.fn_processar_agendamentos();
select teste.ok('mensagem agendada é processada uma vez só',
  (select count(*) = 1 from public.mensagens m join public.agendamento_destinos d on d.atendimento_id = m.atendimento_id
       where d.agendamento_id = :'ag_modelo' and m.tipo = 'template'));

select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.criar_agendamento(now() + interval '2 hours', :'canal', null, array[:'c_joana']::uuid[], null, :'modelo', array['a', 'b']) as ag_cancel \gset
select teste.passa('quem agendou cancela antes do envio', format($$select public.cancelar_agendamento(%L)$$, :'ag_cancel'));
select teste.falha('não cancela o que já foi enviado', format($$select public.cancelar_agendamento(%L)$$, :'ag_texto'), 'já enviado');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê agendamentos de A', (select count(*) = 0 from public.agendamentos) and (select count(*) = 0 from public.agendamento_destinos));
select teste.falha('outra empresa não agenda para contato de A', format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L]::uuid[], 'oi')$$, :'canal', :'c_joana'), 'inválido');
reset role;

-- Agendamentos 2.0: editar, ritmo, repetição e arquivo
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp', 'Lia Costa', '55', '84911110003');
reset role;
select id as c_lia from public.contatos where numero_telefone = '84911110003' \gset
set role service_role;
insert into public.atendimentos (empresa_id, contato_id, canal_id, status, ultima_msg_cliente_em) values (:'emp', :'c_lia', :'canal', 'encerrado', now() - interval '1 hour');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.criar_agendamento(now() + interval '1 hour', :'canal', null, array[:'c_joana']::uuid[], null, :'modelo', array['a', 'b']) as ag_ed \gset
select teste.ok('ritmo padrão do agendamento é 20 por minuto', (select por_minuto = 20 from public.agendamentos where id = :'ag_ed'));
select teste.passa('quem agendou edita variáveis, contatos e ritmo antes do envio',
  format($$select public.editar_agendamento(%L, now() + interval '2 hours', %L, null, array[%L, %L]::uuid[], null, %L, array['Nova', 'B2'], 'nao', null, 1)$$,
         :'ag_ed', :'canal', :'c_joana', :'c_lia', :'modelo'));
select teste.ok('edição gravada (variáveis, 2 contatos, 1 por minuto)',
  (select parametros = array['Nova', 'B2'] and por_minuto = 1 and editado_em is not null from public.agendamentos where id = :'ag_ed')
  and (select count(*) = 2 from public.agendamento_destinos where agendamento_id = :'ag_ed'));
select teste.falha('repetir sem data final é recusado',
  format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L]::uuid[], 'x', null, null, 'semanal')$$, :'canal', :'c_joana'), 'até quando');
select teste.falha('repetição por mais de 1 ano é recusada',
  format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L]::uuid[], 'x', null, null, 'diario', (current_date + 400))$$, :'canal', :'c_joana'), '1 ano');
select teste.falha('ritmo acima de 60 por minuto é recusado',
  format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L]::uuid[], null, %L, array['a','b'], 'nao', null, 200)$$, :'canal', :'c_joana', :'modelo'), 'ritmo');
select teste.falha('agendamento com arquivo anexo é recusado',
  format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L]::uuid[], null, %L, array['a','b'], 'nao', null, 20, %L, 'application/pdf')$$,
         :'canal', :'c_joana', :'modelo', :'emp' || '/agendamentos/' || gen_random_uuid()::text || '/a.pdf'), 'arquivo anexo');
reset role;
select :'emp' || '/agendamentos/' || gen_random_uuid()::text || '/folheto.pdf' as arq \gset
select teste.agendar_legado('ana@loja-a.com', :'canal', array[:'c_joana', :'c_lia']::uuid[], '  ', now() + interval '1 hour', 200,
  'semanal', (current_date + 20), :'arq', 'application/pdf', 'folheto.pdf', 2048) as ag_arq \gset
select teste.ok('arquivo agendado: série começa nela mesma', (select serie_id = id and ocorrencia = 1 from public.agendamentos where id = :'ag_arq'));

-- Atendente não edita o agendamento da Ana
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não edita agendamento de outra pessoa',
  format($$select public.editar_agendamento(%L, now() + interval '2 hours', %L, null, array[%L]::uuid[], 'x')$$, :'ag_ed', :'canal', :'c_joana'), 'não encontrado');
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';

-- Ritmo: 1 por minuto → uma rodada envia 1 dos 2 contatos
update public.agendamentos set enviar_em = now() - interval '1 minute' where id in (:'ag_ed', :'ag_arq');
select privado.fn_processar_agendamentos();
select teste.ok('ritmo de 1 por minuto: só 1 contato na primeira rodada',
  (select count(*) filter (where status <> 'pendente') = 1 from public.agendamento_destinos where agendamento_id = :'ag_ed')
  and (select status = 'agendado' from public.agendamentos where id = :'ag_ed'));
select teste.falha('depois que o envio começou não dá mais para editar',
  format($$select public.editar_agendamento(%L, now() + interval '2 hours', %L, null, array[%L]::uuid[], 'x')$$, :'ag_ed', :'canal', :'c_joana'), 'já começou');
select privado.fn_processar_agendamentos();
select teste.ok('ritmo: a segunda rodada termina o envio', (select status = 'concluido' from public.agendamentos where id = :'ag_ed'));

select teste.ok('arquivo agendado sai como documento, com o nome do arquivo quando não há texto',
  (select count(*) = 2 and bool_and(m.tipo = 'document' and m.midia_caminho = :'arq' and m.conteudo = '📄 folheto.pdf' and m.midia_mime = 'application/pdf')
   from public.agendamento_destinos d join public.mensagens m on m.atendimento_id = d.atendimento_id and m.midia_caminho is not null
   where d.agendamento_id = :'ag_arq'));
select teste.ok('repetição semanal: próximo envio criado 7 dias depois, com os mesmos contatos e arquivo',
  (select count(*) = 1 and bool_and(a.ocorrencia = 2 and a.status = 'agendado' and a.midia_caminho = :'arq'
          and a.enviar_em between now() + interval '6 days 23 hours' and now() + interval '7 days 1 hour'
          and (select count(*) from public.agendamento_destinos x where x.agendamento_id = a.id) = 2)
   from public.agendamentos a where a.serie_id = :'ag_arq' and a.id <> :'ag_arq'));
select id as ag_arq2 from public.agendamentos where serie_id = :'ag_arq' and ocorrencia = 2 \gset

-- Arquivo compartilhado: só vai para a remoção quando ninguém mais usa
delete from public.mensagens where midia_caminho = :'arq' and atendimento_id = (select atendimento_id from public.agendamento_destinos where agendamento_id = :'ag_arq' and contato_id = :'c_joana');
select teste.ok('arquivo usado por outra conversa e pela próxima repetição não é apagado',
  not exists (select 1 from public.midias_remover where caminho = :'arq'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('cancelar o próximo envio encerra a repetição', format($$select public.cancelar_agendamento(%L)$$, :'ag_arq2'));
reset role;
delete from public.mensagens where midia_caminho = :'arq';
select teste.ok('sem ninguém usando, o arquivo vai para a fila de remoção', exists (select 1 from public.midias_remover where caminho = :'arq'));

-- Cálculo das próximas datas (fuso America/Fortaleza, UTC−3; 13h UTC = 10h locais)
insert into public.agendamentos (empresa_id, criado_por, canal_id, enviar_em, tipo, conteudo, repetir, repetir_ate, status)
values (:'emp', (select id from public.usuarios where email = 'ana@loja-a.com'), :'canal', '2027-01-31 13:00+00', 'texto', 'mês', 'mensal', '2027-12-31', 'concluido')
returning id as ag_mes \gset
update public.agendamentos set serie_id = id where id = :'ag_mes';
select privado.fn_agendar_proxima(a) as ag_mes2 from public.agendamentos a where id = :'ag_mes' \gset
select privado.fn_agendar_proxima(a) as ag_mes3 from public.agendamentos a where id = :'ag_mes2' \gset
select teste.ok('mensal a partir de 31/01: 28/02 e depois volta a 31/03 (não "anda")',
  (select enviar_em = '2027-02-28 13:00+00' from public.agendamentos where id = :'ag_mes2')
  and (select enviar_em = '2027-03-31 13:00+00' from public.agendamentos where id = :'ag_mes3'));
insert into public.feriados (empresa_id, data, nome) values (:'emp', '2027-01-11', 'Feriado de teste');
insert into public.agendamentos (empresa_id, criado_por, canal_id, enviar_em, tipo, conteudo, repetir, repetir_ate, status)
values (:'emp', (select id from public.usuarios where email = 'ana@loja-a.com'), :'canal', '2027-01-08 13:00+00', 'texto', 'útil', 'dias_uteis', '2027-02-28', 'concluido')
returning id as ag_util \gset
select privado.fn_agendar_proxima(a) as ag_util2 from public.agendamentos a where id = :'ag_util' \gset
select teste.ok('dias úteis: de sexta pula o fim de semana e o feriado de segunda (vai para terça)',
  (select enviar_em = '2027-01-12 13:00+00' from public.agendamentos where id = :'ag_util2'));
insert into public.agendamentos (empresa_id, criado_por, canal_id, enviar_em, tipo, conteudo, repetir, repetir_ate, status)
values (:'emp', (select id from public.usuarios where email = 'ana@loja-a.com'), :'canal', '2027-01-08 13:00+00', 'texto', 'fim', 'diario', '2027-01-08', 'concluido')
returning id as ag_fim \gset
select teste.ok('repetição termina na data final', (select privado.fn_agendar_proxima(a) is null from public.agendamentos a where id = :'ag_fim'));
delete from public.agendamentos where id in (:'ag_mes', :'ag_mes2', :'ag_mes3', :'ag_util', :'ag_util2', :'ag_fim');
delete from public.feriados where empresa_id = :'emp';

-- Storage: pasta de agendamentos
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('pessoa da empresa envia arquivo para a pasta de agendamentos',
  format($$insert into storage.objects (bucket_id, name) values ('midias', %L)$$, :'emp' || '/agendamentos/' || gen_random_uuid()::text || '/x.pdf'));
select teste.falha('não envia para a pasta de agendamentos de outra empresa',
  format($$insert into storage.objects (bucket_id, name) values ('midias', %L)$$, gen_random_uuid()::text || '/agendamentos/' || gen_random_uuid()::text || '/x.pdf'), 'row-level security');
reset role;
insert into storage.objects (bucket_id, name) values ('midias', :'arq');
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não lê arquivo agendado de A', (select count(*) = 0 from storage.objects where name = :'arq'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('quem agendou lê o arquivo do agendamento', (select count(*) = 1 from storage.objects where name = :'arq'));
reset role;

-- Etapa 3: menu de boas-vindas, distribuição automática e encerramento por inatividade
select id as u_ana from public.usuarios where email = 'ana@loja-a.com' \gset
select id as u_sergio from public.usuarios where email = 'sergio@loja-a.com' \gset
set role service_role;
insert into public.departamentos (empresa_id, nome) values (:'emp', 'Agendamento Menu') returning id as d_ag \gset
insert into public.departamentos (empresa_id, nome) values (:'emp', 'Exames Menu') returning id as d_ex \gset
insert into public.usuario_departamentos (usuario_id, departamento_id, empresa_id) values (:'u_sergio', :'d_ex', :'emp');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('admin monta o menu de boas-vindas', format($$select public.salvar_menu_opcoes(%L::jsonb)$$,
  json_build_array(json_build_object('rotulo', 'Agendamento', 'departamento_id', :'d_ag'),
                   json_build_object('rotulo', 'Exames', 'departamento_id', :'d_ex', 'resposta', 'Ok, a equipe {{equipe}} já vai te atender!'))::text));
select teste.ok('opções numeradas na ordem', (select string_agg(numero || ':' || rotulo, ',' order by numero) = '1:Agendamento,2:Exames' from public.menu_opcoes));
select teste.falha('opção sem equipe válida é recusada', $$select public.salvar_menu_opcoes('[{"rotulo": "X", "departamento_id": "00000000-0000-0000-0000-000000000000"}]')$$, 'equipe');
select teste.falha('ninguém grava opções do menu direto na tabela', format($$insert into public.menu_opcoes (empresa_id, numero, rotulo, departamento_id) values (%L, 5, 'x', %L)$$, :'emp', :'d_ag'), 'permission denied');
select teste.passa('admin liga menu, distribuição e inatividade', format($$update public.empresas set menu_ativo = true, distribuicao_automatica = true,
  inatividade_min = 10, inatividade_mensagem = 'Encerramos por falta de resposta. Se precisar, é só chamar!' where id = %L$$, :'emp'));
reset role;
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não altera o menu', $$select public.salvar_menu_opcoes('[]')$$, 'administradores');
reset role;

-- Sérgio está online e recebe a equipe Exames
update public.usuarios set status_online = true where id = :'u_sergio';
insert into public.presencas (usuario_id, empresa_id, visto_em) values (:'u_sergio', :'emp', now())
on conflict (usuario_id) do update set visto_em = now();
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp', 'Paciente Menu', '55', '84911110010') returning id as c_menu \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_menu', :'canal', 'pendente') returning id as t_menu \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values (:'t_menu', 'cliente', 'Paciente Menu', 'Oi, bom dia', 'entregue', 'wamid.MENU1');
reset role;
select teste.ok('primeira mensagem: paciente recebe o menu com as opções',
  (select count(*) = 1 from public.mensagens where atendimento_id = :'t_menu' and remetente_nome = 'Automático'
     and conteudo like 'Olá! Bem-vindo(a)%' and conteudo like '%*1* - Agendamento%*2* - Exames%')
  and (select menu_status = 'aguardando' and status = 'pendente' from public.atendimentos where id = :'t_menu'));
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values (:'t_menu', 'cliente', 'Paciente Menu', 'quero marcar', 'entregue', 'wamid.MENU2');
reset role;
select teste.ok('resposta fora das opções: menu repetido, sem distribuir',
  (select count(*) = 1 from public.mensagens where atendimento_id = :'t_menu' and conteudo like 'Não entendi.%*2* - Exames%')
  and (select menu_tentativas = 1 and status = 'pendente' from public.atendimentos where id = :'t_menu'));
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values (:'t_menu', 'cliente', 'Paciente Menu', ' 2) ', 'entregue', 'wamid.MENU3');
reset role;
select teste.ok('escolheu "2": vai para a equipe Exames, com a resposta da opção',
  (select departamento_id = :'d_ex'::uuid and menu_status = 'escolhido' from public.atendimentos where id = :'t_menu')
  and exists (select 1 from public.mensagens where atendimento_id = :'t_menu' and conteudo = 'Ok, a equipe Exames Menu já vai te atender!'));
select teste.ok('distribuição automática: conversa entregue a quem está online na equipe',
  (select status = 'ativo' and usuario_id = :'u_sergio'::uuid from public.atendimentos where id = :'t_menu')
  and exists (select 1 from public.mensagens where atendimento_id = :'t_menu' and remetente_tipo = 'sistema' and conteudo = 'Distribuído automaticamente para ' || (select nome from public.usuarios where id = :'u_sergio')));

-- Três respostas inválidas: desiste do menu e fica na fila geral; pausa impede a distribuição
update public.usuarios set status_online = false where id = :'u_sergio';
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp', 'Paciente Confuso', '55', '84911110011') returning id as c_conf \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_conf', :'canal', 'pendente') returning id as t_conf \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values
  (:'t_conf', 'cliente', 'Paciente Confuso', 'oi', 'entregue', 'wamid.CONF0'),
  (:'t_conf', 'cliente', 'Paciente Confuso', 'hã?', 'entregue', 'wamid.CONF1'),
  (:'t_conf', 'cliente', 'Paciente Confuso', 'não sei', 'entregue', 'wamid.CONF2'),
  (:'t_conf', 'cliente', 'Paciente Confuso', 'me ajuda', 'entregue', 'wamid.CONF3');
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp', 'Paciente Nome', '55', '84911110012') returning id as c_nome \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_nome', :'canal', 'pendente') returning id as t_nome \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values
  (:'t_nome', 'cliente', 'Paciente Nome', 'olá', 'entregue', 'wamid.NOME0'),
  (:'t_nome', 'cliente', 'Paciente Nome', 'exames', 'entregue', 'wamid.NOME1');
reset role;
select teste.ok('depois de 2 repetições sem resposta válida, o paciente fica na fila geral',
  (select menu_status = 'desistiu' and departamento_id is null and status = 'pendente' from public.atendimentos where id = :'t_conf')
  and (select count(*) = 2 from public.mensagens where atendimento_id = :'t_conf' and conteudo like 'Não entendi.%'));
select teste.ok('escrever o nome da opção também vale', (select departamento_id = :'d_ex'::uuid from public.atendimentos where id = :'t_nome'));
select teste.ok('atendente em pausa não recebe conversas', (select status = 'pendente' from public.atendimentos where id = :'t_nome'));
update public.usuarios set status_online = true where id = :'u_sergio';
update public.usuario_departamentos set recebendo = false where usuario_id = :'u_sergio' and departamento_id = :'d_ex';
select privado.fn_automacoes();
select teste.ok('com a fila da equipe desligada no menu do atendente, ele não recebe', (select status = 'pendente' from public.atendimentos where id = :'t_nome'));
update public.usuario_departamentos set recebendo = true where usuario_id = :'u_sergio' and departamento_id = :'d_ex';
update public.presencas set visto_em = now() - interval '10 minutes' where usuario_id = :'u_sergio';
select privado.fn_automacoes();
select teste.ok('quem fechou o navegador (sem presença recente) não recebe', (select status = 'pendente' from public.atendimentos where id = :'t_nome'));
update public.presencas set visto_em = now() where usuario_id = :'u_sergio';
select privado.fn_automacoes();
select teste.ok('a rotina do minuto distribui quem estava esperando', (select status = 'ativo' and usuario_id = :'u_sergio'::uuid from public.atendimentos where id = :'t_nome'));
select teste.ok('fila geral (sem equipe) vai para quem recebe alguma equipe', (select status = 'ativo' and usuario_id = :'u_sergio'::uuid from public.atendimentos where id = :'t_conf'));

-- Encerramento por inatividade (10 min), com motivo sem pesquisa
set role service_role;
insert into public.motivos (empresa_id, tipo, nome, pesquisa_nps) values (:'emp', 'encerramento', 'Sem resposta do paciente', false) returning id as mot_inat \gset
reset role;
update public.empresas set inatividade_motivo_id = :'mot_inat', nps_ativo = true where id = :'emp';
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura, enviado_em)
values (:'t_menu', 'atendente', 'Sérgio', :'u_sergio', 'Qual exame você precisa?', 'entregue', now() - interval '11 minutes');
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura, enviado_em)
values (:'t_nome', 'atendente', 'Sérgio', :'u_sergio', 'Pode me mandar o pedido?', 'entregue', now() - interval '4 minutes');
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em, wa_message_id)
values (:'t_conf', 'cliente', 'Paciente Confuso', 'Alô?', 'entregue', now() - interval '30 minutes', 'wamid.CONF4');
reset role;
select privado.fn_encerrar_inativos();
select teste.ok('sem resposta do paciente há 11 min: encerra com a mensagem e o motivo, sem pesquisa',
  (select status = 'encerrado' and motivo_encerramento_id = :'mot_inat'::uuid and nps_status is null from public.atendimentos where id = :'t_menu')
  and exists (select 1 from public.mensagens where atendimento_id = :'t_menu' and conteudo like 'Encerramos por falta de resposta.%')
  and exists (select 1 from public.mensagens where atendimento_id = :'t_menu' and remetente_tipo = 'sistema' and conteudo like 'Atendimento encerrado automaticamente após 10 min%Sem resposta do paciente'));
select teste.ok('última mensagem da equipe há só 4 min: continua aberto', (select status = 'ativo' from public.atendimentos where id = :'t_nome'));
select teste.ok('quem espera resposta é a equipe (última do paciente): nunca encerra sozinho', (select status = 'ativo' from public.atendimentos where id = :'t_conf'));
update public.empresas set menu_ativo = false, distribuicao_automatica = false, inatividade_min = null, inatividade_motivo_id = null, nps_ativo = false where id = :'emp';
update public.usuarios set funcao = 'admin', status_online = false where id = :'u_sergio';

-- Mensagens automáticas de transferência e de encerramento (com {{protocolo}} e {{equipe}})
update public.empresas set mensagem_transferencia = 'Olá {{cliente}}, você foi para a equipe {{equipe}}. Protocolo {{protocolo}}.',
  mensagem_encerramento = 'Atendimento {{protocolo}} finalizado por {{atendente}}.' where id = :'emp';
select codigo_ticket as cod_nome from public.atendimentos where id = :'t_nome' \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.transferir_atendimento(:'t_nome', :'d_ag', null);
select teste.ok('transferência avisa o paciente com a equipe nova e o protocolo',
  exists (select 1 from public.mensagens where atendimento_id = :'t_nome' and remetente_nome = 'Automático'
          and conteudo like '%equipe Agendamento Menu. Protocolo ' || :'cod_nome' || '.'));
select public.assumir_atendimento(:'t_nome');
select public.encerrar_atendimento(:'t_nome', :'mot_inat');
select teste.ok('encerrar envia a mensagem de encerramento com o protocolo e o codinome',
  exists (select 1 from public.mensagens where atendimento_id = :'t_nome' and remetente_nome = 'Automático'
          and conteudo = 'Atendimento ' || :'cod_nome' || ' finalizado por Ana Admin.'));
reset role;
set role service_role;
update public.atendimentos set ultima_msg_cliente_em = now() - interval '2 days' where id = :'t_conf';
reset role;
select count(*) as auto_antes from public.mensagens where atendimento_id = :'t_conf' and remetente_nome = 'Automático' \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.transferir_atendimento(:'t_conf', :'d_ex', null);
reset role;
select teste.ok('fora da janela de 24 h não sai mensagem automática (a Meta recusaria)',
  (select count(*) = :auto_antes from public.mensagens where atendimento_id = :'t_conf' and remetente_nome = 'Automático'));
update public.empresas set mensagem_transferencia = null, mensagem_encerramento = null where id = :'emp';

-- Opt-out ("SAIR"/"VOLTAR") e painel de supervisão
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp', 'Paulo Optout', '55', '84911110020') returning id as c_opt \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_opt', :'canal', 'pendente') returning id as t_opt \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values (:'t_opt', 'cliente', 'Paulo', 'Cancelar', 'entregue', 'wamid.OPT0');
reset role;
select teste.ok('"Cancelar" não é pedido de opt-out (pode ser cancelar a consulta)', (select opt_out_em is null from public.contatos where id = :'c_opt'));
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values (:'t_opt', 'cliente', 'Paulo', '  Sair. ', 'entregue', 'wamid.OPT1');
reset role;
select teste.ok('"Sair." marca o contato e responde confirmando',
  (select opt_out_em is not null and opt_out_origem = 'paciente' from public.contatos where id = :'c_opt')
  and exists (select 1 from public.mensagens where atendimento_id = :'t_opt' and remetente_nome = 'Automático' and conteudo like 'Pronto! Você não receberá%')
  and exists (select 1 from public.mensagens where atendimento_id = :'t_opt' and remetente_tipo = 'sistema' and conteudo like 'Paciente pediu para não receber%(SAIR)'));
select teste.ok('pedido de opt-out fica no registro da LGPD', exists (select 1 from public.registros_lgpd where contato_id = :'c_opt' and acao = 'opt_out' and detalhe ->> 'origem' = 'paciente'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.criar_agendamento(now() + interval '1 hour', :'canal', null, array[:'c_opt']::uuid[], null, :'modelo', array['{{nome}}', 'X']) as ag_opt \gset
reset role;
update public.agendamentos set enviar_em = now() - interval '1 minute' where id = :'ag_opt';
select privado.fn_processar_agendamentos();
select teste.ok('mensagem programada não vai para quem pediu para sair',
  (select status = 'ignorado' and detalhe like '%SAIR%' from public.agendamento_destinos where agendamento_id = :'ag_opt'));
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values (:'t_opt', 'cliente', 'Paulo', 'VOLTAR', 'entregue', 'wamid.OPT2');
reset role;
select teste.ok('"VOLTAR" reativa e responde', (select opt_out_em is null from public.contatos where id = :'c_opt')
  and exists (select 1 from public.mensagens where atendimento_id = :'t_opt' and conteudo like 'Tudo certo!%')
  and exists (select 1 from public.registros_lgpd where contato_id = :'c_opt' and acao = 'opt_in'));
select count(*) as n_auto from public.mensagens where atendimento_id = :'t_opt' and remetente_nome = 'Automático' \gset
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values (:'t_opt', 'cliente', 'Paulo', 'voltar', 'entregue', 'wamid.OPT3');
reset role;
select teste.ok('"voltar" de quem não saiu é conversa normal (sem resposta automática)',
  (select count(*) = :n_auto from public.mensagens where atendimento_id = :'t_opt' and remetente_nome = 'Automático'));
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não marca opt-out', format($$select public.definir_opt_out(%L, true)$$, :'c_opt'), 'Apenas administradores');
select teste.falha('atendente não vê o painel de supervisão', $$select public.painel_supervisao()$$, 'Apenas administradores');
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor marca opt-out pedido por telefone', format($$select public.definir_opt_out(%L, true)$$, :'c_opt'));
select teste.ok('marcação da equipe registrada', (select opt_out_origem = 'equipe' from public.contatos where id = :'c_opt')
  and exists (select 1 from public.registros_lgpd where contato_id = :'c_opt' and acao = 'opt_out' and detalhe ->> 'origem' = 'equipe'));
select public.painel_supervisao() as painel \gset
reset role;
select teste.ok('painel de supervisão traz fila, atendimento, hoje e atendentes',
  (:'painel'::jsonb) ?& array['fila', 'em_atendimento', 'esperando_resposta', 'hoje', 'atendentes']
  and jsonb_array_length((:'painel'::jsonb) -> 'atendentes') >= 1
  and ((:'painel'::jsonb) -> 'hoje') ? 'tme_seg');
select teste.ok('painel de supervisão nunca traz nome nem texto de paciente',
  position('Paulo' in :'painel') = 0 and position('Joana' in :'painel') = 0 and position('Sair' in :'painel') = 0);
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('painel de outra empresa não mostra a fila de A',
  (select coalesce(sum((f ->> 'aguardando')::int), 0) = 0 from jsonb_array_elements(public.painel_supervisao() -> 'fila') f));
select teste.falha('outra empresa não marca opt-out em contato de A', format($$select public.definir_opt_out(%L, false)$$, :'c_opt'), 'não encontrado');
reset role;

-- Criar modelo pelo painel e testar a conexão do canal
update public.canais set waba_id_meta = coalesce(waba_id_meta, 'WABA_TESTE') where id = :'canal';
select coalesce(max(id), 0) as n_mod from net.chamadas \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('nome de modelo com maiúscula/espaço é recusado', format($$select public.pedir_modelo(%L, 'Lembrete Consulta', 'UTILITY', 'Olá')$$, :'canal'), 'minúsculas');
select teste.falha('variáveis fora de sequência são recusadas', format($$select public.pedir_modelo(%L, 'lembrete_x', 'UTILITY', 'Olá {{1}}, sua consulta é {{3}}, ok?', array['Ana','amanhã'])$$, :'canal'), 'sequência');
select teste.falha('texto terminando em variável é recusado', format($$select public.pedir_modelo(%L, 'lembrete_y', 'UTILITY', 'Sua consulta é {{1}}', array['amanhã'])$$, :'canal'), 'começa ou termina');
select teste.falha('falta exemplo para a variável', format($$select public.pedir_modelo(%L, 'lembrete_z', 'UTILITY', 'Olá {{1}}, tudo bem?')$$, :'canal'), 'exemplo');
select public.pedir_modelo(:'canal', 'lembrete_consulta', 'UTILITY', 'Olá {{1}}, lembramos da sua consulta em {{2}}. Responda SIM para confirmar.', array['Maria', '10/12 às 9h']) as pedido \gset
reset role;
select teste.ok('pedido de modelo gravado e o backend avisado',
  exists (select 1 from public.modelos_pedidos where id = :'pedido' and status = 'pendente' and exemplos = array['Maria', '10/12 às 9h'])
  and exists (select 1 from net.chamadas where id > :n_mod and body ->> 'tipo' = 'criar_modelo' and body ->> 'pedido_id' = :'pedido'));
set role authenticated;
select teste.falha('nome repetido no mesmo canal é recusado', format($$select public.pedir_modelo(%L, 'lembrete_consulta', 'UTILITY', 'Outro texto aqui.')$$, :'canal'), 'Já existe');
select teste.passa('admin testa a conexão do canal', format($$select public.verificar_canal(%L)$$, :'canal'));
reset role;
select teste.ok('teste de conexão chega ao backend', exists (select 1 from net.chamadas where id > :n_mod and body ->> 'tipo' = 'verificar_canal'));
set role authenticated;
select teste.falha('ninguém cria pedido direto na tabela', format($$insert into public.modelos_pedidos (canal_id, nome, categoria, corpo) values (%L, 'x', 'UTILITY', 'x')$$, :'canal'), 'permission denied');
reset role;
-- Perfil do número no WhatsApp (foto e textos que o paciente vê)
set role authenticated;
select teste.falha('recado do perfil acima de 139 caracteres é recusado',
  format($$select public.salvar_perfil_whatsapp(%L, jsonb_build_object('about', repeat('a', 140)))$$, :'canal'), '139');
select teste.falha('site do perfil sem https é recusado',
  format($$select public.salvar_perfil_whatsapp(%L, '{"websites": ["exemplo.org"]}')$$, :'canal'), 'Sites');
select teste.falha('foto que não é JPG/PNG é recusada',
  format($$select public.salvar_perfil_whatsapp(%L, '{}', 'data:image/gif;base64,AAAA')$$, :'canal'), 'Foto inválida');
select public.salvar_perfil_whatsapp(:'canal', '{"about": "Atendimento das 7h às 19h", "vertical": "HEALTH", "websites": ["https://exemplo.org"]}',
  'data:image/jpeg;base64,/9j/AAAA') as ped_perfil \gset
select teste.passa('admin pede a leitura do perfil', format($$select public.ler_perfil_whatsapp(%L)$$, :'canal'));
select teste.falha('painel não lê os pedidos de perfil (a foto fica só para o backend)', $$select * from public.canais_perfil_pedidos$$, 'permission denied');
reset role;
select teste.ok('pedido de perfil gravado com a foto e o backend avisado',
  exists (select 1 from public.canais_perfil_pedidos where id = :'ped_perfil' and dados ->> 'about' = 'Atendimento das 7h às 19h' and foto like 'data:image/jpeg;base64,%')
  and exists (select 1 from net.chamadas where id > :n_mod and body ->> 'tipo' = 'perfil_canal' and body ->> 'pedido_id' = :'ped_perfil'));
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não cria modelo', format($$select public.pedir_modelo(%L, 'qualquer', 'UTILITY', 'Olá.')$$, :'canal'), 'Apenas administradores');
select teste.falha('atendente não testa canal', format($$select public.verificar_canal(%L)$$, :'canal'), 'Apenas administradores');
select teste.falha('atendente não altera o perfil do número', format($$select public.salvar_perfil_whatsapp(%L, '{}')$$, :'canal'), 'Apenas administradores');
select teste.ok('atendente não vê os pedidos de modelo', (select count(*) = 0 from public.modelos_pedidos));
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('outra empresa não usa o canal de A', format($$select public.verificar_canal(%L)$$, :'canal'), 'Canal inválido');
select teste.falha('outra empresa não altera o perfil do número de A', format($$select public.salvar_perfil_whatsapp(%L, '{}')$$, :'canal'), 'Canal inválido');
reset role;

-- Alertas de pausa por Web Push (LigaZap fechado)
select id as u_push from public.usuarios where email = 'ana@loja-a.com' \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('inscrição sem https é recusada', $$select public.salvar_inscricao_push('http://x', 'k', 'a')$$, 'inválida');
select teste.passa('atendente autoriza os alertas neste navegador', $$select public.salvar_inscricao_push('https://push.exemplo/abc', 'BChave', 'segredo', 'Chrome no Windows')$$);
select teste.ok('a pessoa vê a própria inscrição', (select count(*) = 1 from public.push_inscricoes));
select teste.falha('o painel não chama a reserva de alertas (só o backend)', $$select * from public.reservar_alertas_pausa()$$, 'permission denied');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê inscrições de A', (select count(*) = 0 from public.push_inscricoes));
reset role;
set role service_role;
insert into public.motivos (empresa_id, tipo, nome, duracao_max_min) values (:'emp', 'pausa', 'Lanche Push', 15) returning id as mot_push \gset
insert into public.pausas_escala (empresa_id, usuario_id, motivo_id, horario, dias)
values (:'emp', :'u_push', :'mot_push', ((now() at time zone 'America/Fortaleza') - interval '1 minute')::time(0), '{1,2,3,4,5,6,7}');
update public.usuarios set status_online = true where id = :'u_push';
reset role;
-- Avisos de PAUSA vão só para o alerta do computador: o Web Push leva apenas lembretes
select teste.ok('pausa da escala não aciona o push (só o alerta do computador)', not privado.fn_ha_alertas_pausa());
set role service_role;
select count(*) as n1 from public.reservar_alertas_pausa() where usuario_id = :'u_push' \gset
reset role;
select teste.ok('nenhum aviso de pausa é reservado para o push', :n1 = 0);
select teste.ok('hora da escala: candidato com título formal e a escala',
  (select count(*) = 1 from privado.fn_alertas_pausa_candidatos() c
   where c.usuario_id = :'u_push' and c.tag = 'pausa-escala' and c.titulo = 'Horário da sua pausa: Lanche Push'
     and c.corpo like 'Prezado(a) %chegou o horário da sua pausa programada (Lanche Push)%' and c.escala_id is not null));
-- Aviso prévio: 10 min antes do horário (padrão da empresa)
set role service_role;
insert into public.motivos (empresa_id, tipo, nome, duracao_max_min) values (:'emp', 'pausa', 'Almoço Prévia', 60) returning id as mot_prev \gset
insert into public.pausas_escala (empresa_id, usuario_id, motivo_id, horario, dias)
values (:'emp', :'u_push', :'mot_prev', date_trunc('minute', (now() at time zone 'America/Fortaleza') + interval '10 minutes')::time(0), '{1,2,3,4,5,6,7}')
returning id as esc_prev \gset
reset role;
select teste.ok('aviso prévio: 10 min antes, "Sua pausa começa em 10 minutos"',
  (select count(*) = 1 from privado.fn_alertas_pausa_candidatos() c
   where c.usuario_id = :'u_push' and c.tag = 'pausa-previa' and c.escala_id = :'esc_prev'
     and c.titulo = 'Sua pausa começa em 10 minutos' and c.corpo like 'Prezado(a) %(Almoço Prévia) está prevista para as %'
     and c.quando > now() + interval '8 minutes'));
update public.empresas set alerta_pausa_previa_min = 0 where id = :'emp';
select teste.ok('aviso prévio desligado (0) não avisa',
  (select count(*) = 0 from privado.fn_alertas_pausa_candidatos() c where c.tag = 'pausa-previa' and c.escala_id = :'esc_prev'));
update public.empresas set alerta_pausa_previa_min = 10 where id = :'emp';
insert into public.pausas_dispensas (empresa_id, escala_id, usuario_id, data)
values (:'emp', :'esc_prev', :'u_push', ((now() at time zone 'America/Fortaleza') + interval '10 minutes')::date);
select teste.ok('pausa dispensada não tem aviso prévio',
  (select count(*) = 0 from privado.fn_alertas_pausa_candidatos() c where c.tag = 'pausa-previa' and c.escala_id = :'esc_prev'));
delete from public.pausas_dispensas where escala_id = :'esc_prev';
delete from public.pausas_escala where id = :'esc_prev';
-- Pausa em andamento (estourada) para os testes do computador e do controle do gestor
update public.usuarios set status_online = false, pausa_motivo = 'Lanche Push', pausa_motivo_id = :'mot_push',
  pausa_desde = now() - interval '17 minutes', pausa_limite_min = 15 where id = :'u_push';
insert into public.pausas_registro (empresa_id, usuario_id, motivo_id, motivo_nome, limite_min, inicio)
values (:'emp', :'u_push', :'mot_push', 'Lanche Push', 15, now() - interval '17 minutes');
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('o painel não grava adiamentos direto', $$insert into public.pausas_adiamentos (escala_id, data, empresa_id, usuario_id, ate) values (gen_random_uuid(), current_date, gen_random_uuid(), gen_random_uuid(), now())$$, 'permission denied');
reset role;

-- Alerta de pausa no computador (LigaZap-Alerta-Pausa.exe): token gerado uma vez, banco guarda só o hash
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select (public.gerar_agente_pausa('Computador da recepção') ->> 'token') as tk_agente \gset
select teste.ok('o token do computador tem o formato do LigaZap', :'tk_agente' ~ '^lzp_[0-9a-f]{64}$');
select teste.ok('a pessoa vê o computador (nome e situação)', (select count(*) = 1 and bool_and(revogado_em is null) from public.agentes_pausa where nome = 'Computador da recepção'));
select teste.falha('o painel nunca lê o hash do token', $$select token_hash from public.agentes_pausa$$, 'permission denied');
select teste.falha('o painel não cria computador direto', $$insert into public.agentes_pausa (empresa_id, usuario_id, nome, token_hash) values (gen_random_uuid(), gen_random_uuid(), 'x', repeat('a', 64))$$, 'permission denied');
select teste.falha('o painel não consulta o estado pelo token (só o backend)', $$select public.agente_pausa_estado(repeat('a', 64))$$, 'permission denied');
reset role;
select teste.ok('o banco guarda só o SHA-256 do token', (select count(*) = 1 from public.agentes_pausa
  where token_hash = encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex') and token_hash <> :'tk_agente'));
set role service_role;
select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex'), '1.0.0') as est_agente \gset
reset role;
select teste.ok('o executável recebe a pausa em andamento e os intervalos da empresa',
  (:'est_agente'::jsonb ->> 'em_pausa')::boolean and (:'est_agente'::jsonb ->> 'pausa_motivo') = 'Lanche Push'
  and (:'est_agente'::jsonb ->> 'aviso_antes_min')::int = 5 and (:'est_agente'::jsonb ->> 'repetir_min')::int = 2
  and (:'est_agente'::jsonb ->> 'computador') = 'Computador da recepção');
select teste.ok('a consulta marca o computador como respondendo (com a versão)',
  (select ultimo_uso_em > now() - interval '5 seconds' and versao = '1.0.0' from public.agentes_pausa where nome = 'Computador da recepção'));
set role service_role;
select teste.ok('token desconhecido não devolve nada', public.agente_pausa_estado(repeat('b', 64)) is null);
select teste.ok('hash com formato errado não devolve nada', public.agente_pausa_estado('lzp_123') is null);
reset role;
-- Com o executável respondendo, o push de pausa fica de reserva (não duplica o aviso)
update public.usuarios set pausa_desde = now() - interval '40 seconds' where id = :'u_push';
select teste.ok('o pg_cron não chama o push por causa da pausa', not privado.fn_ha_alertas_pausa());
set role service_role;
select count(*) as n_ag from public.reservar_alertas_pausa() where usuario_id = :'u_push' \gset
reset role;
select teste.ok('com o alerta do computador ligado, nenhum push de pausa é reservado', :n_ag = 0);
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('supervisão vê o alerta do computador ligado',
  (select bool_or((a ->> 'alerta_desktop')::boolean) from jsonb_array_elements(public.painel_supervisao() -> 'atendentes') a));
reset role;
select id as esc_push from public.pausas_escala where usuario_id = :'u_push' and motivo_id = :'mot_push' \gset
-- Gestor controla a pausa do operador (estender / encerrar) e o computador da pessoa é informado
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não controla a pausa de outra pessoa', format($$select public.controlar_pausa(%L, 'estender', 5)$$, :'u_push'), 'Apenas administradores, gestores e supervisores controlam');
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('gestor de outra empresa não controla a pausa', format($$select public.controlar_pausa(%L, 'encerrar')$$, :'u_push'), 'não encontrado');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('estender aceita de 1 a 120 minutos', format($$select public.controlar_pausa(%L, 'estender', 0)$$, :'u_push'), 'de 1 a 120');
select teste.falha('ação desconhecida é recusada', format($$select public.controlar_pausa(%L, 'apagar')$$, :'u_push'), 'Ação inválida');
select teste.passa('gestor estende a pausa em 10 minutos', format($$select public.controlar_pausa(%L, 'estender', 10)$$, :'u_push'));
reset role;
select teste.ok('o limite passa a 25 min e o histórico guarda quem ajustou',
  (select u.pausa_limite_min = 25 from public.usuarios u where u.id = :'u_push')
  and (select limite_min = 25 and ajustado_por_nome is not null from public.pausas_registro where usuario_id = :'u_push' and fim is null));
set role service_role;
select teste.ok('o computador da pessoa recebe o novo limite e quem ajustou',
  (select (e ->> 'pausa_limite_min')::int = 25 and e ->> 'pausa_ajustada_por' is not null
   from (select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex')) as e) x));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor encerra a pausa', format($$select public.controlar_pausa(%L, 'encerrar')$$, :'u_push'));
select teste.falha('pausa já encerrada não é encerrada de novo', format($$select public.controlar_pausa(%L, 'encerrar')$$, :'u_push'), 'não está em pausa');
reset role;
select teste.ok('pausa encerrada pelo gestor: pessoa disponível e histórico fechado',
  (select status_online and pausa_desde is null from public.usuarios where id = :'u_push')
  and (select count(*) = 0 from public.pausas_registro where usuario_id = :'u_push' and fim is null));
set role service_role;
select teste.ok('o computador da pessoa é informado do encerramento pela supervisão',
  (select not (e ->> 'em_pausa')::boolean and e -> 'pausa_encerrada' ->> 'motivo' = 'Lanche Push'
   from (select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex')) as e) x));
-- Botões da janela do computador: iniciar a pausa da escala ou adiar 5 min
select teste.ok('ação com token inválido não devolve nada', public.agente_pausa_acao(repeat('c', 64), 'adiar', :'esc_push') is null);
select teste.falha('ação em escala que não é da pessoa é recusada',
  format($$select public.agente_pausa_acao(%L, 'adiar', gen_random_uuid())$$, encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex')), 'não encontrada');
select teste.falha('ação desconhecida do computador é recusada',
  format($$select public.agente_pausa_acao(%L, 'apagar', %L)$$, encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex'), :'esc_push'), 'Ação inválida');
select teste.ok('"Adiar 5 min" pelo computador grava o adiamento',
  (public.agente_pausa_acao(encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex'), 'adiar', :'esc_push') ->> 'ok')::boolean);
reset role;
select teste.ok('o adiamento do computador vale como o do painel', (select count(*) = 1 from public.pausas_adiamentos where escala_id = :'esc_push'));
delete from public.pausas_adiamentos where escala_id = :'esc_push';
set role service_role;
select teste.ok('"Iniciar pausa agora" pelo computador inicia a pausa da escala',
  (public.agente_pausa_acao(encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex'), 'iniciar', :'esc_push') ->> 'ok')::boolean);
reset role;
select teste.ok('a pessoa fica em pausa com o motivo da escala',
  (select not status_online and pausa_motivo_id = :'mot_push' from public.usuarios where id = :'u_push'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('o painel não usa as ações do computador', format($$select public.agente_pausa_acao('x', 'adiar', %L)$$, :'esc_push'), 'permission denied');
select teste.falha('aviso antes da pausa fora de 0 a 60 é recusado', $$select public.definir_alerta_pausa(5, 2, 90)$$, '0 (desligado) a 60');
reset role;
update public.pausas_registro set fim = now() where usuario_id = :'u_push' and fim is null;
update public.usuarios set status_online = false, pausa_motivo = 'Lanche Push', pausa_motivo_id = :'mot_push',
  pausa_desde = now() - interval '17 minutes', pausa_limite_min = 15 where id = :'u_push';
-- Isolamento e revogação
select id as ag_id from public.agentes_pausa where nome = 'Computador da recepção' \gset
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê os computadores de A', (select count(*) = 0 from public.agentes_pausa));
select teste.falha('outra empresa não revoga computador de A', format($$select public.revogar_agente_pausa(%L)$$, :'ag_id'), 'não encontrado');
reset role;
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('colega (não gestor) não vê o computador de outra pessoa', (select count(*) = 0 from public.agentes_pausa));
select teste.falha('colega não revoga o computador de outra pessoa', format($$select public.revogar_agente_pausa(%L)$$, :'ag_id'), 'não encontrado');
select teste.falha('atendente não muda os intervalos do alerta', $$select public.definir_alerta_pausa(3, 1)$$, 'Apenas administradores, gestores e supervisores mudam');
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('repetição acima de 15 é recusada', $$select public.definir_alerta_pausa(5, 16)$$, '0 (avisa uma vez) a 15');
select teste.falha('aviso antes do fim acima de 30 é recusado', $$select public.definir_alerta_pausa(31, 2)$$, '0 (desligado) a 30');
select teste.passa('0 desliga o aviso antes do fim e a repetição do excedido', $$select public.definir_alerta_pausa(0, 0, 0)$$);
reset role;
select teste.ok('os zeros ficam gravados', (select alerta_pausa_aviso_min = 0 and alerta_pausa_repetir_min = 0 and alerta_pausa_previa_min = 0 from public.empresas where id = :'emp'));
set role service_role;
select teste.ok('o computador recebe os zeros', (select (e ->> 'aviso_antes_min')::int = 0 and (e ->> 'repetir_min')::int = 0
   from (select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex')) as e) x));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('gestor vê de quem é cada computador com alerta (selo por pessoa)',
  exists (select 1 from public.agentes_pausa where usuario_id = :'u_push'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor muda os intervalos do alerta', $$select public.definir_alerta_pausa(3, 1)$$);
select teste.passa('a pessoa desliga o computador', format($$select public.revogar_agente_pausa(%L)$$, :'ag_id'));
reset role;
set role service_role;
select teste.ok('computador desligado não recebe mais o estado', public.agente_pausa_estado(encode(sha256(convert_to(:'tk_agente', 'UTF8')), 'hex')) is null);
reset role;
select teste.ok('desligado o computador, a pausa continua sem push (só lembretes vão pelo push)', not privado.fn_ha_alertas_pausa());
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.gerar_agente_pausa('1'), public.gerar_agente_pausa('2'), public.gerar_agente_pausa('3'), public.gerar_agente_pausa('4') \gset
select (public.gerar_agente_pausa('5') ->> 'token') as tk5 \gset
select teste.falha('no máximo 5 computadores ativos por pessoa', $$select public.gerar_agente_pausa('6')$$, 'já tem 5 computadores');
reset role;
update public.usuarios set ativo = false where id = :'u_push';
set role service_role;
select teste.ok('usuário desativado: o computador para de receber', public.agente_pausa_estado(encode(sha256(convert_to(:'tk5', 'UTF8')), 'hex')) is null);
reset role;
update public.usuarios set ativo = true where id = :'u_push';
update public.agentes_pausa set revogado_em = now() where usuario_id = :'u_push';
update public.empresas set alerta_pausa_aviso_min = 5, alerta_pausa_repetir_min = 2 where id = :'emp';

-- Postergar a pausa da escala: fica no banco e o novo horário também avisa pelo push
update public.usuarios set status_online = true, pausa_motivo = null, pausa_motivo_id = null, pausa_desde = null, pausa_limite_min = null where id = :'u_push';
select id as esc_push from public.pausas_escala where usuario_id = :'u_push' and motivo_id = :'mot_push' \gset
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('ninguém posterga a pausa de outra pessoa', format($$select public.postergar_pausa(%L)$$, :'esc_push'), 'não encontrada');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('postergar aceita de 1 a 30 minutos', format($$select public.postergar_pausa(%L, 90)$$, :'esc_push'), 'de 1 a 30');
select teste.passa('atendente posterga a própria pausa', format($$select public.postergar_pausa(%L)$$, :'esc_push'));
select teste.passa('e posterga de novo', format($$select public.postergar_pausa(%L)$$, :'esc_push'));
select teste.ok('o adiamento fica gravado (cada um vê o seu)', (select vezes = 2 and ate > now() + interval '4 minutes' from public.pausas_adiamentos where escala_id = :'esc_push'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('outra pessoa não vê o adiamento', (select count(*) = 0 from public.pausas_adiamentos));
reset role;
update public.pausas_adiamentos set ate = now() - interval '20 seconds' where escala_id = :'esc_push';
select count(*) as na1 from privado.fn_alertas_pausa_candidatos() where usuario_id = :'u_push' and titulo = 'Novo horário da sua pausa: Lanche Push' and corpo like '%já foi adiada 2 vezes%' \gset
set role service_role;
select count(*) as na2 from public.reservar_alertas_pausa() where usuario_id = :'u_push' \gset
reset role;
select teste.ok('pausa adiada: avisa no novo horário pelo computador (sem push)', :na1 = 1 and :na2 = 0);

-- Supervisão: em pausa com o LigaZap fechado aparece como pausa (e não "fora"), com o aviso de painel fechado
update public.usuarios set status_online = false, pausa_motivo = 'Lanche Push', pausa_motivo_id = :'mot_push',
  pausa_desde = now() - interval '20 minutes', pausa_limite_min = 15 where id = :'u_push';
delete from public.presencas where usuario_id = :'u_push';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('supervisão mostra a pausa com o LigaZap fechado e o alerta externo',
  (select bool_or(a ->> 'estado' = 'pausa' and (a ->> 'painel_fechado')::boolean and (a ->> 'alerta_externo')::boolean)
   from jsonb_array_elements(public.painel_supervisao() -> 'atendentes') a));
reset role;
update public.usuarios set status_online = true, pausa_motivo = null, pausa_motivo_id = null, pausa_desde = null, pausa_limite_min = null where id = :'u_push';

-- Pausa dispensada pelo gestor não gera aviso; atendente não dispensa
update public.usuarios set status_online = true, pausa_motivo = null, pausa_motivo_id = null, pausa_desde = null, pausa_limite_min = null where id = :'u_push';
set role service_role;
insert into public.motivos (empresa_id, tipo, nome, duracao_max_min) values (:'emp', 'pausa', 'Café Dispensa', 10) returning id as mot_disp \gset
insert into public.pausas_escala (empresa_id, usuario_id, motivo_id, horario, dias)
values (:'emp', :'u_push', :'mot_disp', ((now() at time zone 'America/Fortaleza') - interval '1 minute')::time(0), '{1,2,3,4,5,6,7}')
returning id as esc_disp \gset
reset role;
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não dispensa a pausa (só gestor)', format($$select public.dispensar_pausa(%L)$$, :'esc_disp'), 'Apenas administradores, gestores e supervisores dispensam');
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor dispensa a pausa de hoje', format($$select public.dispensar_pausa(%L)$$, :'esc_disp'));
select teste.ok('a dispensa aparece para a pessoa e para o gestor', (select count(*) = 1 from public.pausas_dispensas where escala_id = :'esc_disp'));
reset role;
select count(*) as n_disp from privado.fn_alertas_pausa_candidatos() where usuario_id = :'u_push' and titulo = 'Horário da sua pausa: Café Dispensa' \gset
select teste.ok('pausa dispensada não gera aviso no celular/computador', :n_disp = 0);
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor desfaz a dispensa', format($$select public.dispensar_pausa(%L, false)$$, :'esc_disp'));
reset role;
delete from public.pausas_escala where id = :'esc_disp';

-- Chaves da empresa: Controles de Pausas (pausa pelo LigaZap) e Controles de Alertas (alerta do computador)
set role service_role;
insert into public.motivos (empresa_id, tipo, nome, duracao_max_min) values (:'emp', 'pausa', 'Pausa Chave', 15) returning id as mot_chave \gset
insert into public.pausas_escala (empresa_id, usuario_id, motivo_id, horario, dias)
values (:'emp', :'u_push', :'mot_chave', ((now() at time zone 'America/Fortaleza') - interval '1 minute')::time(0), '{1,2,3,4,5,6,7}')
returning id as esc_chave \gset
reset role;
select teste.ok('pausas e alertas vêm ligados por padrão', (select pausas_ativas and alertas_pausa_ativos from public.empresas where id = :'emp'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select (public.gerar_agente_pausa('Computador das chaves') ->> 'token') as tk_chave \gset
select teste.passa('atendente entra em pausa com as pausas ligadas', format($$select public.definir_pausa(%L)$$, :'mot_chave'));
reset role;
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não liga nem desliga as pausas', $$select public.definir_controles_pausa(false, null)$$, 'Apenas administradores, gestores e supervisores ativam');
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.passa('gestor de outra empresa desliga as pausas da empresa dele', $$select public.definir_controles_pausa(false, false)$$);
reset role;
select teste.ok('a chave de outra empresa não muda a empresa A nem a pausa em andamento',
  (select pausas_ativas and alertas_pausa_ativos from public.empresas where id = :'emp')
  and (select not status_online from public.usuarios where id = :'u_push'));
update public.empresas set pausas_ativas = true, alertas_pausa_ativos = true where id <> :'emp';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor desliga as pausas da empresa', $$select public.definir_controles_pausa(false, null)$$);
reset role;
select teste.ok('ao desligar, quem estava em pausa volta a ficar disponível e o histórico guarda o gestor',
  (select status_online and pausa_desde is null and pausa_motivo_id is null from public.usuarios where id = :'u_push')
  and (select count(*) = 0 from public.pausas_registro where usuario_id = :'u_push' and fim is null)
  and (select encerrado_por_nome is not null from public.pausas_registro where usuario_id = :'u_push' order by inicio desc limit 1)
  and (select alertas_pausa_ativos from public.empresas where id = :'emp'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('com as pausas desligadas, ninguém entra em pausa', format($$select public.definir_pausa(%L)$$, :'mot_chave'), 'pausas estão desativadas');
select teste.passa('voltar a ficar disponível continua liberado', $$select public.definir_pausa(null)$$);
reset role;
select teste.ok('pausas desligadas: o alerta do computador ainda avisa o horário da escala',
  (select count(*) = 1 from privado.fn_alertas_pausa_candidatos() where usuario_id = :'u_push' and escala_id = :'esc_chave' and tag = 'pausa-escala'));
set role service_role;
select teste.ok('o computador recebe as chaves (pausas desligadas, alertas ligados) e o aviso da escala só para adiar',
  (select (e ->> 'pausas_ativas')::boolean = false and (e ->> 'alertas_ativos')::boolean and not (e ->> 'em_pausa')::boolean
          and exists (select 1 from jsonb_array_elements(e -> 'alertas') a
                      where (a ->> 'escala_adiar')::uuid = :'esc_chave' and a ->> 'escala_id' is null
                        and a ->> 'corpo' like '%conclua o atendimento em andamento antes de se ausentar%'
                        and a ->> 'corpo' not like '%inicie a pausa%')
   from (select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_chave', 'UTF8')), 'hex')) as e) x));
select teste.ok('executável antigo recebe o pedido de atualização (uma vez por dia); o novo e o sem versão, não',
  (select exists (select 1 from jsonb_array_elements(e -> 'alertas') a where a ->> 'chave' like 'atualizar:1.4.0:%' and a ->> 'tag' = 'lembrete')
   from (select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_chave', 'UTF8')), 'hex'), '1.3.2') as e) x)
  and (select not exists (select 1 from jsonb_array_elements(e -> 'alertas') a where a ->> 'chave' like 'atualizar:%')
   from (select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_chave', 'UTF8')), 'hex'), '1.4.0') as e) x));
select teste.falha('"Iniciar pausa agora" pelo computador é recusado com as pausas desligadas',
  format($$select public.agente_pausa_acao(%L, 'iniciar', %L)$$, encode(sha256(convert_to(:'tk_chave', 'UTF8')), 'hex'), :'esc_chave'), 'pausas estão desativadas');
select teste.ok('"Adiar 5 min" continua valendo com as pausas desligadas',
  (public.agente_pausa_acao(encode(sha256(convert_to(:'tk_chave', 'UTF8')), 'hex'), 'adiar', :'esc_chave') ->> 'ok')::boolean);
reset role;
delete from public.pausas_adiamentos where escala_id = :'esc_chave';
select teste.ok('comparação de versões do executável',
  not privado.fn_versao_antiga(null, '1.3.0') and not privado.fn_versao_antiga('beta', '1.3.0')
  and privado.fn_versao_antiga('1.2.9', '1.3.0') and not privado.fn_versao_antiga('1.10.0', '1.3.0'));
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor liga as pausas e desliga os alertas', $$select public.definir_controles_pausa(true, false)$$);
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('com as pausas ligadas de novo, a pausa funciona', format($$select public.definir_pausa(%L)$$, :'mot_chave'));
reset role;
insert into public.lembretes (empresa_id, usuario_id, titulo, quando) values (:'emp', :'u_push', 'Lembrete das chaves', now() - interval '1 minute');
select teste.ok('alertas desligados: sem aviso de escala, prévia ou adiamento, mas o lembrete continua',
  (select count(*) = 0 from privado.fn_alertas_pausa_candidatos() where usuario_id = :'u_push' and tag like 'pausa-%')
  and (select count(*) = 1 from privado.fn_alertas_pausa_candidatos() where usuario_id = :'u_push' and titulo = 'Lembrete: Lembrete das chaves'));
set role service_role;
select teste.ok('alertas desligados: o computador não conta a pausa e só recebe lembretes',
  (select not (e ->> 'alertas_ativos')::boolean and (e ->> 'pausas_ativas')::boolean and not (e ->> 'em_pausa')::boolean
          and not exists (select 1 from jsonb_array_elements(e -> 'alertas') a where a ->> 'tag' <> 'lembrete')
   from (select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_chave', 'UTF8')), 'hex')) as e) x));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.passa('nulo mantém a outra chave', $$select public.definir_controles_pausa(null, true)$$);
reset role;
select teste.ok('pausas e alertas ligados de novo', (select pausas_ativas and alertas_pausa_ativos from public.empresas where id = :'emp'));
delete from public.lembretes where titulo = 'Lembrete das chaves';
delete from public.pausas_registro where motivo_id = :'mot_chave';
update public.usuarios set status_online = true, pausa_motivo = null, pausa_motivo_id = null, pausa_desde = null, pausa_limite_min = null where id = :'u_push';

-- Horário exato: o computador recebe os próximos avisos com o momento de cada um ("disparo")
update public.empresas set alerta_pausa_previa_min = 10 where id = :'emp';
insert into public.pausas_escala (empresa_id, usuario_id, motivo_id, horario, dias)
values (:'emp', :'u_push', :'mot_chave', ((now() at time zone 'America/Fortaleza') + interval '12 minutes')::time(0), '{1,2,3,4,5,6,7}')
returning id as esc_exata, horario as hora_exata \gset
set role service_role;
select public.agente_pausa_estado(encode(sha256(convert_to(:'tk_chave', 'UTF8')), 'hex'), '1.4.0') as est_exato \gset
reset role;
select teste.ok('próximos avisos: horário da pausa com o disparo no minuto exato da escala',
  exists (select 1 from jsonb_array_elements((:'est_exato')::jsonb -> 'proximos') a
          where a ->> 'tag' = 'pausa-escala' and (a ->> 'escala_id')::uuid = :'esc_exata'
            and to_char((a ->> 'disparo')::timestamptz at time zone 'America/Fortaleza', 'HH24:MI:SS') = :'hora_exata'));
select teste.ok('próximos avisos: aviso prévio 10 minutos antes do horário da pausa',
  exists (select 1 from jsonb_array_elements((:'est_exato')::jsonb -> 'proximos') a
          where a ->> 'tag' = 'pausa-previa' and a ->> 'chave' like 'previa:' || :'esc_exata' || ':%'
            and (a ->> 'quando')::timestamptz - (a ->> 'disparo')::timestamptz = interval '10 minutes'));
select teste.ok('o que ainda não venceu não sai como aviso imediato',
  not exists (select 1 from jsonb_array_elements((:'est_exato')::jsonb -> 'alertas') a where a ->> 'chave' like '%' || :'esc_exata' || '%'));
select teste.ok('mesma chave na lista dos próximos e na hora do aviso (o executável não repete)',
  (select count(*) = 1 from privado.fn_alertas_pausa_agenda(interval '15 minutes') c
   where c.escala_id = :'esc_exata' and c.tag = 'pausa-escala'
     and c.chave = 'escala:' || :'esc_exata' || ':' || (c.quando at time zone 'America/Fortaleza')::date));
select teste.ok('pausa fora dos próximos 15 minutos ainda não é enviada',
  (select count(*) = 0 from privado.fn_alertas_pausa_agenda(interval '5 minutes') c where c.escala_id = :'esc_exata' and c.tag = 'pausa-escala'));
delete from public.pausas_escala where id = :'esc_exata';
delete from public.pausas_escala where id = :'esc_chave';
update public.agentes_pausa set revogado_em = now() where usuario_id = :'u_push';

-- Lembretes: cada pessoa só vê os seus; vencido gera aviso (uma vez por horário)
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('atendente cria um lembrete urgente', $$insert into public.lembretes (titulo, detalhe, quando, urgencia)
  values ('Retornar a ligação do paciente', 'Confirmar o exame de amanhã', now() - interval '1 minute', 'urgente')$$);
select teste.ok('o lembrete é da pessoa e da empresa dela (forçados pelo banco)',
  (select usuario_id = :'u_push' and empresa_id = :'emp' from public.lembretes where titulo = 'Retornar a ligação do paciente'));
select teste.falha('urgência inválida é recusada', $$insert into public.lembretes (titulo, quando, urgencia) values ('x', now(), 'altíssima')$$, 'check');
select teste.falha('não cria lembrete em nome de outra pessoa', format($$insert into public.lembretes (titulo, quando, usuario_id) values ('x', now(), %L)$$, :'u_sergio'), 'permission denied');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('outra pessoa da mesma empresa não vê o lembrete', (select count(*) = 0 from public.lembretes));
update public.lembretes set concluido_em = now();
reset role;
select teste.ok('nem consegue concluir o lembrete dos outros',
  (select concluido_em is null from public.lembretes where titulo = 'Retornar a ligação do paciente'));
select teste.ok('lembrete vencido: há aviso pendente para o pg_cron', privado.fn_ha_alertas_pausa());
set role service_role;
select count(*) as nl1 from public.reservar_alertas_pausa() where usuario_id = :'u_push' and tag = 'lembrete' and titulo = 'URGENTE: Retornar a ligação do paciente' \gset
select count(*) as nl2 from public.reservar_alertas_pausa() where usuario_id = :'u_push' and tag = 'lembrete' \gset
reset role;
select teste.ok('lembrete vencido avisa uma vez só', :nl1 = 1 and :nl2 = 0);
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
update public.lembretes set quando = now() - interval '10 seconds' where titulo = 'Retornar a ligação do paciente';
reset role;
set role service_role;
select count(*) as nl3 from public.reservar_alertas_pausa() where usuario_id = :'u_push' and tag = 'lembrete' \gset
reset role;
select teste.ok('lembrete adiado avisa de novo no novo horário', :nl3 = 1);
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
update public.lembretes set concluido_em = now() where titulo = 'Retornar a ligação do paciente';
reset role;
set role service_role;
select count(*) as nl4 from public.reservar_alertas_pausa() where tag = 'lembrete' \gset
reset role;
select teste.ok('lembrete concluído não avisa mais', :nl4 = 0);

-- Transcrição de áudio: só em áudio, uma vez, por quem vê o atendimento
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, tipo, status_leitura)
values (:'ticket', 'cliente', 'Cliente', '🎤 Mensagem de voz', 'audio', 'entregue') returning id as msg_audio \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, tipo, status_leitura)
values (:'ticket', 'cliente', 'Cliente', 'Texto comum', 'text', 'entregue') returning id as msg_texto \gset
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('transcrição do áudio gravada', public.salvar_transcricao(:'msg_audio', '  Bom dia, quero remarcar o exame.  '));
select teste.ok('segunda transcrição não sobrescreve a primeira', not public.salvar_transcricao(:'msg_audio', 'Outro texto'));
select teste.ok('a equipe vê a transcrição na mensagem', (select transcricao = 'Bom dia, quero remarcar o exame.' from public.mensagens where id = :'msg_audio'));
select teste.falha('texto comum não recebe transcrição', format($$select public.salvar_transcricao(%L, 'x')$$, :'msg_texto'), 'Só áudios');
select teste.falha('o painel não grava a transcrição direto na mensagem', format($$update public.mensagens set transcricao = 'x' where id = %L$$, :'msg_audio'), 'permission denied');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('outra empresa não transcreve áudio de A', format($$select public.salvar_transcricao(%L, 'x')$$, :'msg_audio'), 'não encontrada');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.remover_inscricao_push('https://push.exemplo/abc');
select teste.ok('a pessoa desliga os alertas neste navegador', (select count(*) = 0 from public.push_inscricoes));
reset role;
update public.usuarios set status_online = false, pausa_motivo = null, pausa_motivo_id = null, pausa_desde = null, pausa_limite_min = null where id = :'u_push';
delete from public.pausas_escala where usuario_id = :'u_push';
set role service_role;
select teste.ok('sem inscrição, nenhum alerta é reservado', (select count(*) = 0 from public.reservar_alertas_pausa()));
reset role;

-- Favoritas, encaminhada e horários de entrega
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('favoritar uma mensagem visível', format($$insert into public.mensagens_favoritas (mensagem_id) values (%L)$$, :'msg_cli'));
select teste.ok('favorita fica no nome de quem marcou',
  (select usuario_id = (select id from public.usuarios where email = 'ana@loja-a.com') from public.mensagens_favoritas where mensagem_id = :'msg_cli'));
select teste.passa('mensagem encaminhada é marcada', format($$insert into public.mensagens (atendimento_id, conteudo, encaminhada) values (%L, 'encaminhada', true)$$, :'ticket'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('ninguém vê as favoritas dos outros', (select count(*) = 0 from public.mensagens_favoritas));
select teste.falha('outra empresa não favorita mensagem de A', format($$insert into public.mensagens_favoritas (mensagem_id) values (%L)$$, :'msg_cli'), 'row-level security');
reset role;

-- Aviso de alta demanda: fila da equipe com 2 ou mais pessoas → cada uma recebe 1 aviso
insert into public.departamentos (empresa_id, nome) values (:'emp', 'Equipe Demanda') returning id as d_dem \gset
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values
  (:'emp', 'Paciente Demanda Um', '55', '84911119001'), (:'emp', 'Paciente Demanda Dois', '55', '84911119002');
insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, status, ultima_msg_cliente_em)
select :'emp', c.id, :'canal', :'d_dem', 'pendente', now() - interval '1 minute'
  from public.contatos c where c.numero_telefone in ('84911119001', '84911119002');
reset role;
update public.empresas set alta_demanda_limite = 3, alta_demanda_mensagem = 'Olá {{cliente}}! Estamos com {{fila}} pessoas na fila.' where id = :'emp';
select privado.fn_avisar_alta_demanda() as dem0 \gset
select teste.ok('abaixo do limite (2 de 3) não avisa ninguém', :dem0 = 0);
update public.empresas set alta_demanda_limite = 2 where id = :'emp';
select privado.fn_avisar_alta_demanda();
select teste.ok('fila chegou ao limite: cada paciente recebe o aviso com {{fila}} e o primeiro nome',
  (select count(*) = 2 from public.mensagens m join public.atendimentos a on a.id = m.atendimento_id
    where a.departamento_id = :'d_dem' and m.remetente_nome = 'Automático' and m.conteudo like 'Olá Paciente! Estamos com 2 pessoas na fila.'));
select privado.fn_avisar_alta_demanda() as dem2 \gset
select teste.ok('o aviso de alta demanda sai uma vez só por atendimento', :dem2 = 0);
update public.empresas set alta_demanda_limite = null, alta_demanda_mensagem = null where id = :'emp';
update public.atendimentos set status = 'encerrado' where departamento_id = :'d_dem';

-- Pacotes prontos: aplicar guarda o que foi criado; remover desfaz sem apagar histórico
update public.empresas set mensagem_encerramento = 'Texto meu de antes' where id = :'emp';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.aplicar_pacote('teste_pct', 'Pacote de teste', '{"formato": "ligazap-configuracao", "versao": 1,
  "empresa": {"mensagem_encerramento": "Texto do pacote", "mensagem_transferencia": "Transferência do pacote"},
  "equipes": [{"nome": "Equipe Pct"}, {"nome": "Equipe Pct Usada"}],
  "motivos": [{"tipo": "encerramento", "nome": "Motivo Pct"}, {"tipo": "encerramento", "nome": "Motivo Pct Usado"}],
  "respostas": [{"atalho": "pctola", "conteudo": "Olá do pacote"}],
  "etiquetas": [{"nome": "Etiqueta Pct"}], "variaveis": [{"rotulo": "Variável Pct"}],
  "feriados": [{"data": "2026-11-02", "nome": "Finados Pct", "anual": true}]}'::jsonb) as pct \gset
select teste.ok('aplicar pacote cria os itens e troca os textos',
  (:'pct'::jsonb ->> 'equipes')::int = 2 and (:'pct'::jsonb ->> 'respostas')::int = 1
  and (select mensagem_encerramento = 'Texto do pacote' from public.empresas where id = :'emp'));
select teste.ok('painel vê o pacote como aplicado', exists (select 1 from public.pacotes_aplicados() where chave = 'teste_pct'));
select teste.falha('o mesmo pacote não é aplicado duas vezes', $$select public.aplicar_pacote('teste_pct', 'Pacote de teste', '{"formato": "ligazap-configuracao"}'::jsonb)$$, 'já está aplicado');
select teste.falha('painel não lê a tabela de pacotes direto', $$select * from public.pacotes_aplicados$$, 'permission denied');
reset role;
-- Uso real depois de aplicar: um atendimento na equipe e com o motivo; e a pessoa edita a transferência
update public.atendimentos set departamento_id = (select id from public.departamentos where empresa_id = :'emp' and nome = 'Equipe Pct Usada'),
  motivo_encerramento_id = (select id from public.motivos where empresa_id = :'emp' and nome = 'Motivo Pct Usado') where id = :'t_menu';
update public.empresas set mensagem_transferencia = 'Editada depois' where id = :'emp';
update public.usuarios set funcao = 'atendente' where id = :'u_sergio';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não remove pacote', $$select public.remover_pacote('teste_pct')$$, 'administradores');
reset role;
update public.usuarios set funcao = 'admin' where id = :'u_sergio';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.remover_pacote('teste_pct') as rem \gset
reset role;
select teste.ok('remover apaga o que o pacote criou e não foi usado',
  not exists (select 1 from public.respostas_rapidas where empresa_id = :'emp' and atalho = 'pctola')
  and not exists (select 1 from public.etiquetas where empresa_id = :'emp' and nome = 'Etiqueta Pct')
  and not exists (select 1 from public.departamentos where empresa_id = :'emp' and nome = 'Equipe Pct')
  and not exists (select 1 from public.feriados where empresa_id = :'emp' and nome = 'Finados Pct')
  and not exists (select 1 from public.motivos where empresa_id = :'emp' and nome = 'Motivo Pct'));
select teste.ok('equipe e motivo já usados ficam (motivo desativado), preservando relatórios',
  exists (select 1 from public.departamentos where empresa_id = :'emp' and nome = 'Equipe Pct Usada')
  and (select not ativo from public.motivos where empresa_id = :'emp' and nome = 'Motivo Pct Usado')
  and (:'rem'::jsonb ->> 'mantidos')::int = 2);
select teste.ok('textos voltam ao anterior, mas o que foi editado depois fica',
  (select mensagem_encerramento = 'Texto meu de antes' and mensagem_transferencia = 'Editada depois' from public.empresas where id = :'emp'));
select teste.ok('depois de remover, o pacote pode ser aplicado de novo', not exists (select 1 from public.pacotes_aplicados where empresa_id = :'emp'));
update public.empresas set mensagem_encerramento = null, mensagem_transferencia = null where id = :'emp';

-- =============================================================================
-- Agenda de consultas e assistente virtual (por regras)
-- =============================================================================
select funcao as f_sergio_ag from public.usuarios where email = 'sergio@loja-a.com' \gset
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
insert into public.especialidades (nome, orientacoes) values ('Cardiologia', 'Chegue 15 minutos antes e traga seus exames.') returning id as esp_card \gset
insert into public.especialidades (nome) values ('Dermatologia') returning id as esp_derm \gset
insert into public.convenios (nome) values ('Particular') returning id as conv_part \gset
insert into public.convenios (nome) values ('Unimed') returning id as conv_uni \gset
insert into public.profissionais (nome, registro, especialidade_id) values ('Dra. Teste', 'CRM 1', :'esp_card') returning id as prof_a \gset
insert into public.profissionais (nome, especialidade_id) values ('Dr. Outro', :'esp_card') returning id as prof_b \gset
insert into public.profissionais (nome, especialidade_id) values ('Dr. Pele', :'esp_derm') returning id as prof_c \gset
insert into public.profissional_convenios (profissional_id, convenio_id) values (:'prof_a', :'conv_uni');
insert into public.agenda_grade (profissional_id, dia_semana, hora_inicio, hora_fim, duracao_min)
select p, d, '08:00', '12:00', 30 from unnest(array[:'prof_a', :'prof_b', :'prof_c']::uuid[]) p, generate_series(0, 6) d;
reset role;
select teste.ok('cadastro da agenda força a empresa da sessão',
  (select bool_and(empresa_id = :'emp') from public.profissionais where id in (:'prof_a', :'prof_b', :'prof_c')));
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não cadastra especialidade', $$insert into public.especialidades (nome) values ('X')$$, 'row-level security');
select teste.ok('atendente vê os horários livres do dia', (select count(*) = 8 from public.agenda_horarios_livres(:'esp_card', :'prof_b', null, current_date + 2)));
select teste.ok('convênio filtra o profissional', (select count(*) = 0 from public.agenda_horarios_livres(:'esp_card', :'prof_a', :'conv_part', current_date + 2))
  and (select count(*) = 8 from public.agenda_horarios_livres(:'esp_card', :'prof_a', :'conv_uni', current_date + 2)));
select inicio as slot1 from public.agenda_horarios_livres(:'esp_card', :'prof_b', null, current_date + 2) order by inicio limit 1 \gset
select public.marcar_consulta(:'c_joana', :'prof_b', :'slot1', :'conv_part', 'Joana Souza', '1985-05-10') as cons1 \gset
select teste.ok('consulta marcada pela equipe', (select status = 'agendada' and origem = 'equipe' and especialidade_id = :'esp_card' from public.consultas where id = :'cons1'));
select teste.falha('o mesmo horário não é marcado duas vezes', format($$select public.marcar_consulta(%L, %L, %L, null, 'Outra Pessoa', null)$$, :'c_pedro', :'prof_b', :'slot1'), 'não está disponível');
select teste.ok('horário ocupado sai da lista', (select count(*) = 7 from public.agenda_horarios_livres(:'esp_card', :'prof_b', null, current_date + 2)));
select teste.falha('painel não grava consulta direto', $$insert into public.consultas (profissional_id, especialidade_id, inicio, fim, paciente_nome) values (gen_random_uuid(), gen_random_uuid(), now(), now() + interval '1 hour', 'X')$$, 'permission denied');
select teste.falha('painel não lê a caixa de saída da integração', $$select * from public.agenda_eventos$$, 'permission denied');
select public.definir_status_consulta(:'cons1', 'confirmada');
select inicio as slot2 from public.agenda_horarios_livres(:'esp_card', :'prof_b', null, current_date + 2) order by inicio offset 2 limit 1 \gset
select public.remarcar_consulta(:'cons1', :'prof_b', :'slot2') as cons2 \gset
reset role;
select teste.ok('remarcar cancela a antiga e cria a nova com o mesmo paciente',
  (select status = 'cancelada' from public.consultas where id = :'cons1')
  and (select paciente_nome = 'Joana Souza' and inicio = :'slot2'::timestamptz and status = 'agendada' from public.consultas where id = :'cons2'));
select teste.ok('integração recebe os eventos (agendada, status, cancelada, remarcada)',
  (select array_agg(tipo order by id) = array['agendada', 'status', 'cancelada', 'remarcada'] from public.agenda_eventos where consulta_id in (:'cons1', :'cons2'))
  and (select dados ->> 'anterior_id' = :'cons1' and dados ->> 'telefone' like '%84911110001' from public.agenda_eventos where tipo = 'remarcada' and consulta_id = :'cons2'));
insert into public.agenda_bloqueios (empresa_id, profissional_id, inicio, fim, motivo)
values (:'emp', :'prof_b', (current_date + 2)::timestamp at time zone 'America/Fortaleza', (current_date + 3)::timestamp at time zone 'America/Fortaleza', 'Congresso');
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('bloqueio tira os horários do dia', (select count(*) = 0 from public.agenda_horarios_livres(:'esp_card', :'prof_b', null, current_date + 2)));
reset role;
delete from public.agenda_bloqueios where motivo = 'Congresso';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê a agenda nem as consultas de A',
  (select count(*) = 0 from public.especialidades) and (select count(*) = 0 from public.consultas)
  and (select count(*) = 0 from public.agenda_horarios_livres(null, null, null, current_date + 2)));
reset role;

-- Simulador do assistente (painel): mesma conversa, sem gravar nada (aceite da LGPD testado à parte)
update public.empresas set assistente_lgpd = false where id = :'emp';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.simular_assistente(null, 'oi') as s1 \gset
select teste.ok('simulador começa com saudação e menu', (:'s1'::jsonb -> 'estado' ->> 'etapa') = 'menu' and (:'s1'::jsonb ->> 'respostas') like '%Agendar consulta%');
select public.simular_assistente(:'s1'::jsonb -> 'estado', '1') as s2 \gset
select teste.ok('lista as especialidades com agenda', (:'s2'::jsonb ->> 'respostas') like '%Cardiologia%' and (:'s2'::jsonb ->> 'respostas') like '%Dermatologia%');
select public.simular_assistente(:'s2'::jsonb -> 'estado', 'cardio') as s3 \gset
select teste.ok('entende a especialidade pelo nome e pergunta o convênio', (:'s3'::jsonb -> 'estado' ->> 'etapa') = 'convenio');
select public.simular_assistente(:'s3'::jsonb -> 'estado', '2') as s4 \gset
select teste.ok('com Unimed, oferece os dois cardiologistas e "qualquer profissional"',
  (:'s4'::jsonb -> 'estado' ->> 'etapa') = 'profissional' and (:'s4'::jsonb ->> 'respostas') like '%Dra. Teste%' and (:'s4'::jsonb ->> 'respostas') like '%Primeiro horário%');
select public.simular_assistente(:'s4'::jsonb -> 'estado', '1') as s5 \gset
select teste.ok('mostra 5 horários', (:'s5'::jsonb -> 'estado' ->> 'etapa') = 'horario' and jsonb_array_length(:'s5'::jsonb -> 'estado' -> 'opts') = 5);
select public.simular_assistente(:'s5'::jsonb -> 'estado', '9') as s5b \gset
select teste.ok('"9" mostra mais horários', (:'s5b'::jsonb -> 'estado' -> 'opts' -> 0) <> (:'s5'::jsonb -> 'estado' -> 'opts' -> 0));
select public.simular_assistente(:'s5b'::jsonb -> 'estado', '2') as s6q \gset
select teste.ok('depois do horário, pergunta para quem é o atendimento', (:'s6q'::jsonb -> 'estado' ->> 'etapa') = 'quem');
select public.simular_assistente(:'s6q'::jsonb -> 'estado', '1') as s6 \gset
select public.simular_assistente(:'s6'::jsonb -> 'estado', '123') as s6b \gset
select teste.ok('nome com números é recusado', (:'s6b'::jsonb -> 'estado' ->> 'etapa') = 'nome' and (:'s6b'::jsonb ->> 'respostas') like '%Não entendi%');
select public.simular_assistente(:'s6b'::jsonb -> 'estado', 'Maria da Silva') as s7 \gset
select public.simular_assistente(:'s7'::jsonb -> 'estado', '31/02/1990') as s8 \gset
select teste.ok('data de nascimento inválida é recusada', (:'s8'::jsonb -> 'estado' ->> 'etapa') = 'nascimento');
select public.simular_assistente(:'s8'::jsonb -> 'estado', '25/03/1980') as s9 \gset
select teste.ok('mostra o resumo para confirmar', (:'s9'::jsonb -> 'estado' ->> 'etapa') = 'confirmar' and (:'s9'::jsonb ->> 'respostas') like '%Maria da Silva (25/03/1980)%');
select count(*) as n_cons from public.consultas \gset
select public.simular_assistente(:'s9'::jsonb -> 'estado', '1') as s10 \gset
select teste.ok('simulação confirma sem gravar a consulta', (:'s10'::jsonb ->> 'acao') = 'encerrar'
  and (:'s10'::jsonb ->> 'respostas') like '%Simulação%' and (select count(*) = :n_cons from public.consultas));
select public.simular_assistente(:'s2'::jsonb -> 'estado', 'xyz') as e1 \gset
select public.simular_assistente(:'e1'::jsonb -> 'estado', 'xyz') as e2 \gset
select public.simular_assistente(:'e2'::jsonb -> 'estado', 'xyz') as e3 \gset
select teste.ok('3 respostas sem sentido seguidas passam para a equipe', (:'e3'::jsonb ->> 'acao') = 'transferir' and (:'e2'::jsonb ->> 'acao') = 'continuar');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não usa o simulador', $$select public.simular_assistente(null, 'oi')$$, 'Apenas administradores');
reset role;

-- Assistente no WhatsApp (conversa de verdade)
create or replace function teste.paciente(p_at uuid, p_txt text) returns text language plpgsql as $$
declare v text;
begin
  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
  values (p_at, 'cliente', 'Paciente', p_txt, 'entregue');
  select m.conteudo into v from public.mensagens m where m.atendimento_id = p_at and m.remetente_tipo = 'atendente'
  order by m.enviado_em desc limit 1;
  return v;
end $$;
update public.empresas set assistente_ativo = true, assistente_cancelar_h = 1 where id = :'emp';
insert into public.contatos (empresa_id, ddi, numero_telefone, nome) values (:'emp', '55', '84922220001', 'Carlos Lima') returning id as c_carlos \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_carlos', :'canal', 'pendente') returning id as at_bot \gset
select teste.paciente(:'at_bot', 'Oi, quero agendar uma consulta') as r1 \gset
select teste.ok('pedido de agendamento já vai para as especialidades, com a saudação e o nome',
  :'r1' like 'Olá, Carlos!%' and :'r1' like '%Qual *especialidade*%'
  and (select assistente_status = 'conversando' and status = 'pendente' from public.atendimentos where id = :'at_bot'));
select teste.ok('a resposta sai com o nome do assistente', exists (select 1 from public.mensagens where atendimento_id = :'at_bot' and remetente_nome = 'Assistente virtual' and status_leitura = 'pendente'));
select teste.ok('conversa com o assistente não recebe aviso de posição na fila', (select posicao_avisada is null from public.atendimentos where id = :'at_bot'));
select teste.paciente(:'at_bot', 'cardiologia') as r2 \gset
select teste.paciente(:'at_bot', '1') as r3 \gset
select teste.ok('Particular: só o profissional que atende todos os convênios, direto nos horários', :'r3' like '%Escolha o *horário*%' and :'r3' not like '%Dra. Teste%');
select teste.paciente(:'at_bot', '1') as r4 \gset
select teste.paciente(:'at_bot', 'para mim') as r4q \gset
select teste.paciente(:'at_bot', 'João Pereira') as r5 \gset
select teste.paciente(:'at_bot', '10/10/1970') as r6 \gset
select teste.paciente(:'at_bot', '1') as r7 \gset
select id as cons_bot from public.consultas where contato_id = :'c_carlos' \gset
select teste.ok('paciente agenda pelo WhatsApp e recebe código e orientações',
  :'r7' like '%Consulta agendada!%' and :'r7' like '%Chegue 15 minutos antes%'
  and (select origem = 'assistente' and paciente_nome = 'João Pereira' and paciente_nascimento = '1970-10-10' and profissional_id = :'prof_b'
       and atendimento_id = :'at_bot' and convenio_id = :'conv_part' from public.consultas where id = :'cons_bot'));
select teste.ok('ao concluir, o assistente encerra o atendimento', (select status = 'encerrado' and assistente_status = 'concluido' from public.atendimentos where id = :'at_bot')
  and not exists (select 1 from public.assistente_sessoes where atendimento_id = :'at_bot'));
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_carlos', :'canal', 'pendente') returning id as at_bot2 \gset
select teste.paciente(:'at_bot2', 'preciso cancelar a minha consulta') as r8 \gset
select teste.ok('"cancelar" lista as consultas do número', :'r8' like '%Suas *consultas*%' and :'r8' like '%João Pereira%');
select teste.paciente(:'at_bot2', '1') as r9 \gset
select teste.paciente(:'at_bot2', '3') as r10 \gset
select teste.paciente(:'at_bot2', '1') as r11 \gset
select teste.ok('paciente cancela pelo WhatsApp', :'r11' like 'Consulta cancelada%'
  and (select status = 'cancelada' and cancelamento_motivo like '%paciente%' from public.consultas where id = :'cons_bot')
  and exists (select 1 from public.agenda_eventos where consulta_id = :'cons_bot' and tipo = 'cancelada'));
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_carlos', :'canal', 'pendente') returning id as at_bot3 \gset
select teste.paciente(:'at_bot3', 'boa tarde') as r12 \gset
select teste.paciente(:'at_bot3', 'quero falar com um atendente') as r13 \gset
select teste.ok('"atendente" passa para a equipe e o assistente para de responder',
  :'r13' like '%encaminhar para a nossa equipe%' and (select assistente_status = 'transferido' and status = 'pendente' from public.atendimentos where id = :'at_bot3'));
select count(*) as n_bot3 from public.mensagens where atendimento_id = :'at_bot3' and remetente_nome = 'Assistente virtual' \gset
select teste.paciente(:'at_bot3', '1');
select teste.ok('depois da transferência, nada mais sai do assistente',
  (select count(*) = :n_bot3 from public.mensagens where atendimento_id = :'at_bot3' and remetente_nome = 'Assistente virtual'));
update public.atendimentos set status = 'encerrado' where id = :'at_bot3';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_carlos', :'canal', 'pendente') returning id as at_bot4 \gset
select teste.paciente(:'at_bot4', 'oi');
update public.atendimentos set usuario_id = :'u_push', status = 'ativo' where id = :'at_bot4';
select teste.ok('quando alguém assume, o assistente sai da conversa', (select assistente_status = 'transferido' from public.atendimentos where id = :'at_bot4'));
update public.atendimentos set status = 'encerrado' where id = :'at_bot4';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_carlos', :'canal', 'pendente') returning id as at_bot5 \gset
select teste.paciente(:'at_bot5', 'oi');
update public.atendimentos set ultima_msg_cliente_em = now() - interval '2 hours' where id = :'at_bot5';
select privado.fn_expirar_assistente() as n_exp \gset
select teste.ok('sem resposta, o assistente encerra a conversa', :n_exp = 1
  and (select status = 'encerrado' and assistente_status = 'expirado' from public.atendimentos where id = :'at_bot5'));
-- Assistente, fase 2: LGPD, emergência, frases soltas, base de conhecimento, exames, CPF e outra pessoa
update public.empresas set assistente_lgpd = true where id = :'emp';
insert into public.contatos (empresa_id, ddi, numero_telefone, nome) values (:'emp', '55', '84922220002', 'Lia Teste') returning id as c_lia \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_lia', :'canal', 'pendente') returning id as at_l1 \gset
select teste.paciente(:'at_l1', 'oi, quero marcar dermatologia') as l1 \gset
select teste.ok('LGPD: pede o aceite antes de tratar os dados', :'l1' like '%Você concorda?%' and :'l1' like 'Olá, Lia!%', :'l1');
select teste.paciente(:'at_l1', '1') as l2 \gset
select teste.ok('LGPD: aceite gravado no contato e no registro da LGPD, e o pedido original segue',
  (select consentimento_lgpd_em is not null from public.contatos where id = :'c_lia')
  and exists (select 1 from public.registros_lgpd where contato_id = :'c_lia' and acao = 'consentimento')
  and :'l2' like '%Obrigado!%' and :'l2' like '%convênio%', :'l2');
update public.atendimentos set status = 'encerrado' where id = :'at_l1';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_lia', :'canal', 'pendente') returning id as at_l2 \gset
select teste.paciente(:'at_l2', 'oi') as l3 \gset
select teste.ok('LGPD: quem já aceitou não precisa aceitar de novo', :'l3' not like '%Você concorda?%' and :'l3' like '%Agendar consulta%', :'l3');
update public.atendimentos set status = 'encerrado' where id = :'at_l2';
insert into public.contatos (empresa_id, ddi, numero_telefone, nome) values (:'emp', '55', '84922220003', 'Rui Teste') returning id as c_rui \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_l3 \gset
select teste.paciente(:'at_l3', 'oi');
select teste.paciente(:'at_l3', 'não concordo') as l4 \gset
select teste.ok('LGPD: sem o aceite, vai para a equipe e nada é gravado',
  (select assistente_status = 'transferido' and consentimento_lgpd_em is null
     from public.atendimentos a join public.contatos c on c.id = a.contato_id where a.id = :'at_l3') and :'l4' like '%respeitamos a sua decisão%', :'l4');
update public.atendimentos set status = 'encerrado' where id = :'at_l3';
update public.contatos set consentimento_lgpd_em = now() where id = :'c_rui';

-- Triagem de emergência
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_u1 \gset
select teste.paciente(:'at_u1', 'Estou com uma dor no peito muito forte e falta de ar') as u1 \gset
select teste.ok('emergência médica: orienta o SAMU 192 e passa para a equipe como urgente',
  :'u1' like '%192%' and (select assistente_status = 'transferido' and prioridade = 2 and assistente_resumo like '%EMERGÊNCIA%'
                           from public.atendimentos where id = :'at_u1'), :'u1');
select teste.ok('emergência fica registrada na linha do tempo',
  exists (select 1 from public.mensagens where atendimento_id = :'at_u1' and remetente_tipo = 'sistema' and conteudo like 'URGENTE%'));
update public.atendimentos set status = 'encerrado' where id = :'at_u1';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_u2 \gset
select teste.paciente(:'at_u2', 'não aguento mais, quero morrer') as u2 \gset
select teste.ok('saúde mental: orienta o CVV 188 e passa como urgente', :'u2' like '%188%'
  and (select prioridade = 2 from public.atendimentos where id = :'at_u2'), :'u2');
update public.atendimentos set status = 'encerrado' where id = :'at_u2';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_u3 \gset
select teste.paciente(:'at_u3', 'quero marcar consulta de cardiologia para ver a pressão') as u3 \gset
select teste.ok('pedido comum de consulta não é tratado como emergência',
  (select assistente_status = 'conversando' and prioridade = 0 from public.atendimentos where id = :'at_u3'), :'u3');
update public.atendimentos set status = 'encerrado' where id = :'at_u3';

-- Frases soltas e base de conhecimento
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_f1 \gset
select teste.paciente(:'at_f1', 'queria um cardiologista amanhã de manhã') as f1 \gset
select teste.ok('frase solta: entende especialidade, dia e período', :'f1' like '%convênio%'
  and (select estado ->> 'esp' = :'esp_card' and estado ->> 'periodo' = 'manha' and (estado ->> 'dia')::date = (now() at time zone 'America/Fortaleza')::date + 1
         from public.assistente_sessoes where atendimento_id = :'at_f1'), :'f1');
update public.atendimentos set status = 'encerrado' where id = :'at_f1';
insert into public.assistente_conhecimento (empresa_id, titulo, palavras, resposta)
values (:'emp', 'Estacionamento', 'estacionamento, estacionar, vaga, carro', 'Temos estacionamento gratuito na entrada lateral.');
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_f2 \gset
select teste.paciente(:'at_f2', 'vocês têm estacionamento?') as f2 \gset
select teste.ok('base de conhecimento responde só com o texto cadastrado', :'f2' like '%estacionamento gratuito na entrada lateral%', :'f2');
update public.atendimentos set status = 'encerrado' where id = :'at_f2';

-- Exames e preparo
insert into public.especialidades (empresa_id, nome, tipo, orientacoes, sinonimos)
values (:'emp', 'Ultrassonografia', 'exame', 'Jejum de 8 horas e bexiga cheia.', 'ultrassom, ultra, usg') returning id as esp_usg \gset
insert into public.profissionais (empresa_id, nome, especialidade_id) values (:'emp', 'Dr. Imagem', :'esp_usg') returning id as prof_usg \gset
insert into public.agenda_grade (empresa_id, profissional_id, dia_semana, hora_inicio, hora_fim, duracao_min)
select :'emp', :'prof_usg', d, '13:00', '17:00', 20 from generate_series(0, 6) d;
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_x1 \gset
select teste.paciente(:'at_x1', 'qual o preparo do ultrassom?') as x1 \gset
select teste.ok('preparo de exame responde com as orientações cadastradas', :'x1' like '%Jejum de 8 horas%', :'x1');
update public.atendimentos set status = 'encerrado' where id = :'at_x1';

-- CPF e consulta para outra pessoa
update public.empresas set assistente_exigir_cpf = true where id = :'emp';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_p1 \gset
select teste.paciente(:'at_p1', 'quero agendar ultrassom');
select teste.paciente(:'at_p1', '1');                           -- convênio Particular
select teste.paciente(:'at_p1', '1') as p0 \gset
select teste.ok('exame segue o mesmo fluxo e pergunta para quem é', :'p0' like '%para você?%', :'p0');
select teste.paciente(:'at_p1', 'é para minha filha') as p1 \gset
select teste.ok('para outra pessoa: pergunta o nome do paciente', :'p1' like '%nome completo* do paciente%', :'p1');
select teste.paciente(:'at_p1', 'Bia Teste');
select teste.paciente(:'at_p1', '01/02/2015') as p2 \gset
select teste.ok('com CPF exigido, pede o CPF', :'p2' like '%CPF%', :'p2');
select teste.paciente(:'at_p1', '111.111.111-11') as p3 \gset
select teste.ok('CPF inválido é recusado', :'p3' like '%Não entendi%' or :'p3' like '%inválido%', :'p3');
select teste.paciente(:'at_p1', '529.982.247-25') as p4 \gset
select teste.ok('CPF aparece mascarado no resumo e na mensagem gravada', :'p4' like '%***.982.247-**%' and :'p4' not like '%529.982%'
  and not exists (select 1 from public.mensagens where atendimento_id = :'at_p1' and conteudo like '%529.982.247-25%'), :'p4');
select teste.paciente(:'at_p1', '1') as p5 \gset
select id as cons_usg from public.consultas where contato_id = :'c_rui' and especialidade_id = :'esp_usg' \gset
select teste.ok('exame agendado para outra pessoa, com o CPF completo só na consulta', :'p5' like '%Exame agendado!%' and :'p5' like '%Jejum%'
  and (select paciente_cpf = '52998224725' and para_outra_pessoa and paciente_nome = 'Bia Teste' from public.consultas where id = :'cons_usg'), :'p5');
select teste.ok('integração recebe o CPF e "outra pessoa"',
  (select dados ->> 'paciente_cpf' = '52998224725' and (dados ->> 'para_outra_pessoa')::boolean from public.agenda_eventos where consulta_id = :'cons_usg' and tipo = 'agendada'));
update public.consultas set status = 'cancelada' where id = :'cons_usg';
select teste.ok('CPF é apagado quando a consulta termina', (select paciente_cpf is null from public.consultas where id = :'cons_usg'));
update public.empresas set assistente_exigir_cpf = false where id = :'emp';
-- Assistente, fase 2: botões e listas do WhatsApp
select teste.ok('até 3 opções curtas viram botões (parênteses saem do título)',
  (select x ->> 'tipo' = 'botoes' and x -> 'opcoes' -> 1 ->> 'titulo' = 'Para outra pessoa' and x ->> 'corpo' = 'O atendimento é para você?'
     from privado.fn_interativo(E'O atendimento é para você?\n\n*1* - Sim, para mim\n*2* - Para outra pessoa (filho, mãe, pai…)') x));
select teste.ok('horários viram lista com descrição e "0 - Voltar" entra como opção',
  (select x ->> 'tipo' = 'lista' and jsonb_array_length(x -> 'opcoes') = 4 and x -> 'opcoes' -> 0 ->> 'titulo' = 'qua, 10/12 às 08:00'
          and x -> 'opcoes' -> 0 ->> 'descricao' = 'Dr. Outro' and (x -> 'opcoes' -> 3 ->> 'n')::int = 0
     from privado.fn_interativo(E'Escolha o *horário*:\n\n*1* - qua, 10/12 às 08:00 · Dr. Outro\n*2* - qua, 10/12 às 08:30 · Dr. Outro\n*9* - Ver mais horários\n\n_0 - Voltar ao início_') x));
select teste.ok('texto sem opções ou com mais de 10 opções fica como texto',
  privado.fn_interativo('Olá! Tudo bem?') is null
  and privado.fn_interativo((select string_agg('*' || g || '* - Opção ' || g, E'\n') from generate_series(1, 11) g)) is null);

insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_b1 \gset
select teste.paciente(:'at_b1', 'oi');
select dados -> 'interativo' ->> 'ref' as ref_b1 from public.mensagens
 where atendimento_id = :'at_b1' and remetente_tipo = 'atendente' order by enviado_em desc limit 1 \gset
select teste.ok('menu do assistente sai com lista interativa', :'ref_b1' <> ''
  and (select dados -> 'interativo' ->> 'tipo' = 'lista' from public.mensagens where atendimento_id = :'at_b1' and remetente_tipo = 'atendente' order by enviado_em desc limit 1));
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, tipo, status_leitura, dados)
values (:'at_b1', 'cliente', 'Paciente', 'Agendar consulta', 'interactive', 'entregue', jsonb_build_object('resposta_id', 'op:' || :'ref_b1' || '|1'));
select teste.ok('toque no item da lista vale como o número da opção',
  (select estado ->> 'etapa' = 'especialidade' from public.assistente_sessoes where atendimento_id = :'at_b1'));
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, tipo, status_leitura, dados)
values (:'at_b1', 'cliente', 'Paciente', 'xyz', 'interactive', 'entregue', jsonb_build_object('resposta_id', 'op:' || :'ref_b1' || '|1'));
select teste.ok('toque num botão de mensagem antiga vale só como o texto do botão',
  (select estado ->> 'etapa' = 'especialidade' and (estado ->> 'tent')::int = 1 from public.assistente_sessoes where atendimento_id = :'at_b1'));
update public.atendimentos set status = 'encerrado' where id = :'at_b1';
update public.empresas set botoes_interativos = false where id = :'emp';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_b2 \gset
select teste.paciente(:'at_b2', 'oi');
select teste.ok('com os botões desligados, sai só o texto numerado',
  not exists (select 1 from public.mensagens where atendimento_id = :'at_b2' and dados ? 'interativo'));
update public.atendimentos set status = 'encerrado' where id = :'at_b2';
update public.empresas set botoes_interativos = true where id = :'emp';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.simular_assistente(null, 'oi') as sb \gset
select teste.ok('simulador devolve como os botões aparecem', (:'sb'::jsonb -> 'interativo' ->> 'tipo') in ('lista', 'botoes'));
reset role;

-- Lembrete na véspera
insert into public.modelos_mensagem (empresa_id, canal_id, meta_id, nome, idioma, categoria, status, corpo, qtd_parametros, suportado, componentes)
values (:'emp', :'canal', 'm-lembrete', 'lembrete_vespera', 'pt_BR', 'UTILITY', 'APPROVED',
        'Olá, {{1}}! Lembrete do seu atendimento de {{2}} amanhã, {{3}}, às {{4}}, com {{5}}. Você confirma?', 5, true,
        '[{"type":"BODY"},{"type":"BUTTONS","buttons":[{"type":"QUICK_REPLY","text":"Confirmar"},{"type":"QUICK_REPLY","text":"Remarcar"},{"type":"QUICK_REPLY","text":"Cancelar"}]}]')
returning id as mod_lem \gset
update public.empresas set lembrete_ativo = true, lembrete_hora = '00:00', lembrete_modelo_id = :'mod_lem' where id = :'emp';
select (privado.fn_agenda_marcar(:'emp', :'c_rui', :'prof_usg',
          (((now() at time zone 'America/Fortaleza')::date + 1) + time '14:00') at time zone 'America/Fortaleza',
          :'conv_part', 'Rui Teste', '1980-01-01', 'equipe', null, null, null, null)).id as cons_lem \gset
select teste.ok('consulta marcada há pouco não recebe lembrete', privado.fn_enviar_lembretes_consulta() = 0);
update public.consultas set criado_em = now() - interval '1 day' where id = :'cons_lem';
select privado.fn_enviar_lembretes_consulta() as n_lem \gset
select id as msg_lem, atendimento_id as at_lem from public.mensagens where dados ->> 'lembrete_consulta' = :'cons_lem' \gset
select teste.ok('lembrete sai pelo modelo, com as variáveis e um botão para cada ação', :n_lem = 1
  and (select tipo = 'template' and modelo_id = :'mod_lem' and conteudo like 'Olá, Rui! Lembrete do seu atendimento de Ultrassonografia amanhã, %, às 14:00, com Dr. Imagem.%'
         and dados -> 'botoes_payload' = jsonb_build_array('lembrete:confirmar:' || :'cons_lem', 'lembrete:remarcar:' || :'cons_lem', 'lembrete:cancelar:' || :'cons_lem')
         from public.mensagens where id = :'msg_lem')
  and (select status = 'encerrado' from public.atendimentos where id = :'at_lem')
  and (select lembrete_enviado_em is not null from public.consultas where id = :'cons_lem'));
select teste.ok('lembrete não sai duas vezes', privado.fn_enviar_lembretes_consulta() = 0);
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_l4 \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, tipo, status_leitura, dados)
values (:'at_l4', 'cliente', 'Paciente', 'Confirmar', 'button', 'entregue', jsonb_build_object('resposta_id', 'lembrete:confirmar:' || :'cons_lem'));
select teste.ok('"Confirmar" no lembrete confirma a consulta e encerra a conversa',
  (select status = 'confirmada' from public.consultas where id = :'cons_lem')
  and (select status = 'encerrado' and assistente_status = 'concluido' from public.atendimentos where id = :'at_l4')
  and exists (select 1 from public.mensagens where atendimento_id = :'at_l4' and conteudo like '✅ Presença confirmada%'));
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_l5 \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, tipo, status_leitura, dados)
values (:'at_l5', 'cliente', 'Paciente', 'Cancelar', 'button', 'entregue', jsonb_build_object('resposta_id', 'lembrete:cancelar:' || :'cons_lem'));
select teste.ok('"Cancelar" pede confirmação antes de cancelar',
  (select estado ->> 'etapa' = 'cancelar' from public.assistente_sessoes where atendimento_id = :'at_l5')
  and (select status = 'confirmada' from public.consultas where id = :'cons_lem'));
update public.atendimentos set status = 'encerrado' where id = :'at_l5';
update public.empresas set assistente_ativo = false where id = :'emp';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_l6 \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, tipo, status_leitura, dados)
values (:'at_l6', 'cliente', 'Paciente', 'Remarcar', 'button', 'entregue', jsonb_build_object('resposta_id', 'lembrete:remarcar:' || :'cons_lem'));
select teste.ok('sem o assistente, "Remarcar" vai para a equipe com o resumo do pedido',
  (select status = 'pendente' and assistente_resumo like 'Lembrete da véspera: o paciente quer remarcar%' and menu_status = 'desistiu'
     from public.atendimentos where id = :'at_l6')
  and exists (select 1 from public.mensagens where atendimento_id = :'at_l6' and conteudo like 'Recebemos o seu pedido para remarcar%'));
update public.atendimentos set status = 'encerrado' where id = :'at_l6';
update public.empresas set assistente_ativo = true, lembrete_ativo = false where id = :'emp';
select teste.falha('modelo com mais de 3 botões é recusado',
  format($$select public.pedir_modelo(%L, 'lembrete_botoes', 'UTILITY', 'Olá, tudo bem?', '{}', 'pt_BR', array['A','B','C','D'])$$, :'canal'), 'Botões');
-- Assistente, fase 3: modo solicitação (o paciente pede, a equipe encaixa) e métricas
insert into public.especialidades (empresa_id, nome) values (:'emp', 'Neurologia') returning id as esp_neuro \gset
update public.empresas set assistente_modo = 'solicitacao' where id = :'emp';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_s1 \gset
select teste.paciente(:'at_s1', 'quero marcar neurologia') as s1 \gset
select teste.ok('modo solicitação: especialidade sem agenda aparece e pergunta o convênio', :'s1' like '%convênio%', :'s1');
select teste.paciente(:'at_s1', 'particular') as s2 \gset
select teste.ok('modo solicitação: pergunta o período preferido (sem lista de horários)',
  :'s2' like '%pedido de agendamento%' and :'s2' like '%*1* - Manhã%' and :'s2' not like '%Escolha o *horário*%', :'s2');
select teste.paciente(:'at_s1', 'banana') as s2b \gset
select teste.ok('resposta fora das opções na preferência conta como "não entendi"', :'s2b' like '%Responda *1*, *2* ou *3*%', :'s2b');
select teste.paciente(:'at_s1', '1');
select teste.paciente(:'at_s1', '1');
select teste.paciente(:'at_s1', 'Rui Teste');
select teste.paciente(:'at_s1', '01/01/1980') as s3 \gset
select teste.ok('confirmação mostra o pedido com a preferência', :'s3' like '%Confira o *pedido*%' and :'s3' like '%Preferência:* manhã%'
  and :'s3' like '%Enviar pedido%', :'s3');
select teste.paciente(:'at_s1', '1') as s4 \gset
select id as sol1, codigo as sol1_cod from public.solicitacoes_agendamento where atendimento_id = :'at_s1' \gset
select teste.ok('pedido registrado com protocolo e a conversa termina', :'s4' like '%Pedido registrado!%' and :'s4' like '%' || :'sol1_cod' || '%'
  and (select status = 'pendente' and motivo = 'modo' and especialidade_id = :'esp_neuro' and preferencia_periodo = 'manha'
          and paciente_nome = 'Rui Teste' and convenio_id = :'conv_part' from public.solicitacoes_agendamento where id = :'sol1')
  and (select status = 'encerrado' and assistente_status = 'concluido' from public.atendimentos where id = :'at_s1'), :'s4');
select teste.ok('métricas registram início, "não entendi" e o pedido, sem texto do paciente',
  (select count(*) filter (where tipo = 'inicio') = 1 and count(*) filter (where tipo = 'nao_entendeu' and detalhe = 'preferencia') = 1
          and count(*) filter (where tipo = 'solicitou' and detalhe = 'Neurologia') = 1
          and bool_and(coalesce(detalhe, '') not like '%banana%')
     from public.assistente_eventos where atendimento_id = :'at_s1'));
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_s2 \gset
select teste.paciente(:'at_s2', 'minhas consultas') as s5 \gset
select teste.ok('"Minhas consultas" avisa do pedido em análise', :'s5' like '%Pedido de agendamento em análise (protocolo ' || :'sol1_cod' || ')%', :'s5');
update public.atendimentos set status = 'encerrado' where id = :'at_s2';
select public.simular_assistente('{"lgpd": true}', 'quero marcar neurologia') as sim_s \gset
select teste.ok('simulador também segue o modo solicitação', :'sim_s'::jsonb -> 'estado' ->> 'etapa' = 'convenio', :'sim_s');

-- Modo agenda sem horário livre: vira pedido (motivo sem_horario) em vez de só transferir
update public.empresas set assistente_modo = 'agenda' where id = :'emp';
insert into public.agenda_bloqueios (empresa_id, profissional_id, inicio, fim, motivo)
values (:'emp', :'prof_c', now() - interval '1 day', now() + interval '400 days', 'Férias') returning id as bloq_c \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_s3 \gset
select teste.paciente(:'at_s3', 'quero marcar dermatologia');
select teste.paciente(:'at_s3', 'particular') as s6 \gset
select teste.ok('sem horário livre: avisa e oferece registrar o pedido',
  :'s6' like '%Não há horários livres por aqui%' and :'s6' like '%pedido de agendamento%'
  and (select estado ->> 'motivo' = 'sem_horario' and (estado ->> 'sol')::boolean from public.assistente_sessoes where atendimento_id = :'at_s3'), :'s6');
update public.empresas set assistente_pedido_sem_horario = false where id = :'emp';
update public.atendimentos set status = 'encerrado' where id = :'at_s3';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_rui', :'canal', 'pendente') returning id as at_s4 \gset
select teste.paciente(:'at_s4', 'quero marcar dermatologia');
select teste.paciente(:'at_s4', 'particular');
select teste.ok('com a opção desligada, sem horário a conversa vai para a equipe',
  (select assistente_status = 'transferido' from public.atendimentos where id = :'at_s4')
  and exists (select 1 from public.assistente_eventos where atendimento_id = :'at_s4' and tipo = 'transferiu'
              and detalhe = 'Sem horários livres no período do assistente'));
update public.empresas set assistente_pedido_sem_horario = true where id = :'emp';
update public.atendimentos set status = 'encerrado' where id in (:'at_s3', :'at_s4');
delete from public.agenda_bloqueios where id = :'bloq_c';

-- A equipe atende ou recusa o pedido
insert into public.profissionais (empresa_id, nome, especialidade_id) values (:'emp', 'Dra. Neuro', :'esp_neuro') returning id as prof_neuro \gset
insert into public.agenda_grade (empresa_id, profissional_id, dia_semana, hora_inicio, hora_fim, duracao_min)
select :'emp', :'prof_neuro', d, '08:00', '12:00', 30 from generate_series(0, 6) d;
insert into public.solicitacoes_agendamento (empresa_id, contato_id, atendimento_id, especialidade_id, paciente_nome, paciente_cpf)
values (:'emp', :'c_rui', :'at_s2', :'esp_neuro', 'Rui Teste', '52998224725') returning id as sol2 \gset
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('equipe vê os pedidos da empresa', (select count(*) = 2 from public.solicitacoes_agendamento));
select teste.falha('painel não grava pedido direto',
  format($$insert into public.solicitacoes_agendamento (especialidade_id, paciente_nome) values (%L, 'X')$$, :'esp_neuro'), 'permission denied');
select teste.falha('painel não lê os eventos do assistente', $$select * from public.assistente_eventos$$, 'permission denied');
select teste.falha('atender exige profissional da especialidade pedida',
  format($$select public.atender_solicitacao(%L, %L, now() + interval '3 days')$$, :'sol1', :'prof_b'), 'especialidade pedida');
select inicio as slot_neuro from public.agenda_horarios_livres(:'esp_neuro', :'prof_neuro', null, current_date + 3) order by inicio limit 1 \gset
select public.atender_solicitacao(:'sol1', :'prof_neuro', :'slot_neuro', 'Encaixe pela manhã') as at_sol \gset
select teste.ok('atender marca a consulta e avisa o paciente na mesma conversa',
  (:'at_sol'::jsonb ->> 'avisado')::boolean
  and (select status = 'agendada' and consulta_id is not null and atendido_em is not null from public.solicitacoes_agendamento where id = :'sol1')
  and (select origem = 'equipe' and profissional_id = :'prof_neuro' and paciente_nome = 'Rui Teste' and convenio_id = :'conv_part'
         from public.consultas where id = (:'at_sol'::jsonb ->> 'consulta_id')::uuid), :'at_sol');
select teste.falha('pedido respondido não é atendido de novo',
  format($$select public.atender_solicitacao(%L, %L, %L)$$, :'sol1', :'prof_neuro', :'slot_neuro'), 'já respondido');
select teste.falha('recusar exige o motivo', format($$select public.recusar_solicitacao(%L, 'x')$$, :'sol2'), 'motivo');
select public.recusar_solicitacao(:'sol2', 'A agenda de neurologia está fechada este mês.') as rec_sol \gset
reset role;
select teste.ok('mensagem de agendamento sai na conversa do pedido',
  exists (select 1 from public.mensagens where atendimento_id = :'at_s1' and conteudo like '✅ *Consulta agendada!* (pedido ' || :'sol1_cod' || ')%'));
select teste.ok('recusar avisa o paciente e apaga o CPF do pedido',
  (select status = 'recusada' and paciente_cpf is null and resposta like 'A agenda de neurologia%' from public.solicitacoes_agendamento where id = :'sol2')
  and exists (select 1 from public.mensagens where atendimento_id = :'at_s2' and conteudo like 'Sobre o seu pedido de agendamento%'));
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê os pedidos', (select count(*) = 0 from public.solicitacoes_agendamento));
select teste.falha('outra empresa não atende o pedido', format($$select public.recusar_solicitacao(%L, 'Sem agenda aqui')$$, :'sol2'), 'não encontrado');
reset role;

-- Métricas: atendente sem permissão não vê; gestor vê os números do período
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente sem permissão não vê as métricas do assistente',
  $$select public.metricas_assistente(current_date - 7, current_date)$$, 'Sem permissão');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.metricas_assistente(current_date - 7, current_date + 1) as met \gset
reset role;
select teste.ok('métricas do assistente: conversas, resolvidas, transferências, pedidos e especialidades',
  (:'met'::jsonb ->> 'conversas')::int >= 3 and (:'met'::jsonb ->> 'resolvidas')::int >= 1
  and (:'met'::jsonb -> 'por_tipo' ->> 'solicitou')::int >= 1
  and (:'met'::jsonb -> 'pedidos' ->> 'agendados')::int = 1 and (:'met'::jsonb -> 'pedidos' ->> 'recusados')::int = 1
  and :'met'::jsonb -> 'especialidades' @> '[{"nome": "Neurologia"}]'
  and :'met'::jsonb -> 'motivos' @> '[{"motivo": "Sem horários livres no período do assistente"}]', :'met');
select teste.falha('métricas: período acima de 1 ano é recusado',
  $$select public.metricas_assistente(current_date - 400, current_date)$$, '1 ano');
update public.empresas set assistente_ativo = false where id = :'emp';
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp', :'c_carlos', :'canal', 'pendente') returning id as at_bot6 \gset
select teste.paciente(:'at_bot6', 'oi');
select teste.ok('assistente desligado: conversa segue direto para a fila', (select assistente_status is null from public.atendimentos where id = :'at_bot6'));
update public.atendimentos set status = 'encerrado' where id = :'at_bot6';
update public.usuarios set funcao = :'f_sergio_ag' where email = 'sergio@loja-a.com';

-- ---------------------------------------------------------------- Conector de API sem código (fase 4)
select funcao as f_sergio_int from public.usuarios where email = 'sergio@loja-a.com' \gset
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('conector: só admin vê a integração', $$select public.ler_integracao()$$, 'administradores');
select teste.falha('conector: só admin salva a integração', $$select public.salvar_integracao('{}')$$, 'administradores');
select teste.falha('conector: só admin troca o segredo', $$select public.definir_segredo_integracao('abcd1234')$$, 'administradores');
select teste.falha('conector: painel não lê a tabela da integração', $$select * from public.integracoes_api$$, 'permission denied');
select teste.falha('conector: painel não lê o diário da integração', $$select * from public.integracao_registros$$, 'permission denied');
select teste.falha('conector: painel não lê o segredo', format($$select public.segredo_integracao(%L)$$, :'emp'), 'permission denied');
select teste.falha('conector: painel não aplica catálogo', format($$select public.integracao_aplicar_catalogo(%L, 'convenios', '[]')$$, :'emp'), 'permission denied');
select teste.falha('conector: painel não aplica horários ocupados',
  format($$select public.integracao_aplicar_ocupados(%L, now(), now() + interval '1 day', '[]')$$, :'emp'), 'permission denied');
select teste.falha('conector: painel não aplica a grade', format($$select public.integracao_aplicar_grade(%L, '[]')$$, :'emp'), 'permission denied');
reset role;
update public.usuarios set funcao = :'f_sergio_int' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('conector: operação desconhecida é recusada',
  $$select public.salvar_integracao('{"operacoes": {"apagarTudo": {"metodo": "GET", "caminho": "/x"}}}')$$, 'desconhecida');
select teste.falha('conector: caminho com ".." é recusado',
  $$select public.salvar_integracao('{"operacoes": {"listarConvenios": {"metodo": "GET", "caminho": "/../admin"}}}')$$, 'caminho');
select teste.falha('conector: caminho com outro endereço é recusado',
  $$select public.salvar_integracao('{"operacoes": {"listarConvenios": {"metodo": "GET", "caminho": "/x@outro.exemplo"}}}')$$, 'caminho');
select teste.falha('conector: método inválido é recusado',
  $$select public.salvar_integracao('{"operacoes": {"listarConvenios": {"metodo": "TRACE", "caminho": "/c"}}}')$$, 'metodo');
select teste.falha('conector: "campos" precisa ser objeto',
  $$select public.salvar_integracao('{"operacoes": {"listarConvenios": {"metodo": "GET", "caminho": "/c", "campos": "id"}}}')$$, 'objetos');
select teste.falha('conector: ligar exige URL e operação', $$select public.salvar_integracao('{"ativo": true}')$$, 'URL base');
select teste.falha('conector: URL base só https',
  $$select public.salvar_integracao('{"base_url": "http://api.exemplo", "operacoes": {}}')$$, 'check constraint');
select teste.falha('conector: cabeçalho reservado é recusado',
  $$select public.salvar_integracao('{"auth_tipo": "header", "auth_header": "Host", "operacoes": {}}')$$, 'check constraint');
select public.salvar_integracao('{"ativo": true, "base_url": "https://api.hospital.exemplo/v1/", "auth_tipo": "bearer", "sincronizar_ocupados": true,
  "operacoes": {"listarOcupados": {"metodo": "GET", "caminho": "/ocupados", "query": {"de": "{{dataInicio}}"}},
                "criarAgendamento": {"metodo": "POST", "caminho": "/agendamentos", "corpo": {"nome": "{{paciente_nome}}"}}},
  "valores": {"status": {"confirmada": "CONF"}}}');
select public.definir_segredo_integracao('chave-super-secreta');
select public.ler_integracao() as integ \gset
reset role;
select teste.ok('conector: a tela mostra que há segredo, nunca o valor',
  (:'integ'::jsonb ->> 'tem_segredo')::boolean and :'integ' not like '%super-secreta%'
  and :'integ'::jsonb ->> 'base_url' = 'https://api.hospital.exemplo/v1' and (:'integ'::jsonb ->> 'ativado_em') is not null, :'integ');
select teste.ok('conector: segredo no Vault; o histórico registra só "novo segredo"',
  public.segredo_integracao(:'emp') = 'chave-super-secreta'
  and not exists (select 1 from public.config_registros where secao = 'integracoes_api' and alteracoes::text like '%super-secreta%')
  and exists (select 1 from public.config_registros where secao = 'integracoes_api' and alteracoes::text like '%novo segredo%'));
select ativado_em as ativ1 from public.integracoes_api where empresa_id = :'emp' \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.salvar_integracao((public.ler_integracao() - 'registros') || '{"timeout_s": 10}');
select public.definir_segredo_integracao('outra-chave-123');
reset role;
select teste.ok('conector: salvar de novo mantém a data em que foi ligado e trocar o segredo reaproveita o Vault',
  (select ativado_em = :'ativ1'::timestamptz and timeout_s = 10 from public.integracoes_api where empresa_id = :'emp')
  and public.segredo_integracao(:'emp') = 'outra-chave-123'
  and (select count(*) = 1 from vault.secrets where name = 'ligazap_integracao_' || :'emp'));

-- ---------------------------------------------------------------- Eventos do sistema do hospital (webhook assinado)
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('eventos: só admin define o segredo', $$select public.definir_segredo_eventos_agenda('segredo-com-mais-de-16')$$, 'administradores');
select teste.falha('eventos: painel não lê o segredo', format($$select public.segredo_eventos_agenda(%L)$$, :'emp'), 'permission denied');
select teste.falha('eventos: painel não recebe evento', format($$select public.receber_evento_agenda(%L, 'x', 'a.b', '+5511999999999', 'oi')$$, :'emp'), 'permission denied');
select teste.falha('eventos: painel não lê os eventos recebidos', $$select * from public.integracao_eventos_recebidos$$, 'permission denied');
reset role;
update public.usuarios set funcao = :'f_sergio_int' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('eventos: segredo curto é recusado', $$select public.definir_segredo_eventos_agenda('curto')$$, '16 caracteres');
select public.definir_segredo_eventos_agenda('segredo-dos-eventos-123');
select public.ler_integracao() as integ_ev \gset
reset role;
select teste.ok('eventos: a tela mostra que há segredo, nunca o valor; o segredo fica no Vault',
  (:'integ_ev'::jsonb ->> 'tem_segredo_eventos')::boolean and :'integ_ev' not like '%segredo-dos-eventos%'
  and public.segredo_eventos_agenda(:'emp') = 'segredo-dos-eventos-123'
  and public.segredo_integracao(:'emp') = 'outra-chave-123'
  and not exists (select 1 from public.config_registros where alteracoes::text like '%segredo-dos-eventos%'));

select a.id as ev_at, a.contato_id as ev_ct, '+' || c.ddi || c.numero_telefone as ev_tel
  from public.atendimentos a join public.contatos c on c.id = a.contato_id
 where a.empresa_id = :'emp' and c.ddi = '55' order by a.criado_em desc limit 1 \gset
update public.atendimentos set ultima_msg_cliente_em = now() - interval '2 days' where contato_id = :'ev_ct';
update public.atendimentos set ultima_msg_cliente_em = now() - interval '5 minutes' where id = :'ev_at';
select count(*) as ev_msgs0 from public.mensagens where atendimento_id = :'ev_at' \gset
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-1', 'appointment.authorization_requested', :'ev_tel', 'Pedimos ao convênio a autorização.') as ev_r1 \gset
select public.receber_evento_agenda(:'emp', 'ev-1', 'appointment.authorization_requested', :'ev_tel', 'Pedimos ao convênio a autorização.') as ev_r1b \gset
select public.receber_evento_agenda(:'emp', 'ev-2', 'patient.deceased', :'ev_tel', null) as ev_r2 \gset
select public.receber_evento_agenda(:'emp', 'ev-3', 'appointment.reminder', '+5599988887777', 'Lembrete') as ev_r3 \gset
select public.receber_evento_agenda(:'emp', 'ev-4', 'appointment.reminder', '+1 555 0100', 'Lembrete') as ev_r4 \gset
reset role;
select teste.ok('eventos: com a janela de 24 h aberta, a mensagem sai como automática na conversa', :'ev_r1' = 'enviado'
  and (select count(*) from public.mensagens where atendimento_id = :'ev_at') = :'ev_msgs0'::int + 1
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and remetente_nome = 'Automático'
                and conteudo = 'Pedimos ao convênio a autorização.' and status_leitura = 'pendente'), :'ev_r1');
select teste.ok('eventos: o mesmo evento de novo não manda outra mensagem', :'ev_r1b' = 'duplicado'
  and (select count(*) from public.mensagens where atendimento_id = :'ev_at') = :'ev_msgs0'::int + 1);
select teste.ok('eventos: sem mensagem, telefone desconhecido ou de fora do Brasil só registram',
  :'ev_r2' = 'sem_mensagem' and :'ev_r3' = 'sem_contato' and :'ev_r4' = 'sem_contato');
update public.atendimentos set ultima_msg_cliente_em = now() - interval '25 hours' where id = :'ev_at';
update public.contatos set opt_out_em = now() where id = :'ev_ct';
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-5', 'appointment.reminder', :'ev_tel', 'Lembrete') as ev_r5 \gset
reset role;
update public.contatos set opt_out_em = null where id = :'ev_ct';
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-6', 'appointment.reminder', :'ev_tel', 'Lembrete') as ev_r6 \gset
reset role;
select teste.ok('eventos: quem saiu (opt-out) não recebe; janela fechada (texto livre seria recusado pela Meta) só registra',
  :'ev_r5' = 'opt_out' and :'ev_r6' = 'janela_fechada'
  and (select count(*) from public.mensagens where atendimento_id = :'ev_at') = :'ev_msgs0'::int + 1);
select teste.ok('eventos: o registro guarda só o tipo e o resultado (sem telefone nem texto) e a tela vê o resumo',
  (select count(*) = 6 from public.integracao_eventos_recebidos where empresa_id = :'emp')
  and not exists (select 1 from public.integracao_eventos_recebidos r where r::text like '%' || substr(:'ev_tel', 4) || '%' or r::text like '%Lembrete%')
  and (select count(*) filter (where resultado = 'enviado') = 1 and count(*) filter (where resultado = 'sem_contato') = 2
              and count(*) filter (where resultado = 'janela_fechada') = 1 from public.integracao_eventos_recebidos where empresa_id = :'emp'));
-- Lembrete do dia: resposta 1 confirma a consulta ligada; 2 de quem não tem consulta ligada vai para a equipe
update public.atendimentos set ultima_msg_cliente_em = now() - interval '5 minutes' where id = :'ev_at';
select (:'at_sol'::jsonb ->> 'consulta_id') as ld_cons \gset
update public.consultas set externo_id = 'LS-AG-77', contato_id = :'ev_ct', status = 'agendada',
       inicio = now() + interval '3 hours', fim = now() + interval '3 hours 30 minutes' where id = :'ld_cons';
select count(*) as ld_ev0 from public.agenda_eventos where consulta_id = :'ld_cons' \gset
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-ld-1', 'appointment.same_day_reminder', :'ev_tel', 'Hoje às 10h. Responda 1 ou 2.',
  jsonb_build_object('id', 'LS-AG-77', 'protocolo', 'ONC-2026-000077', 'inicio', now() + interval '3 hours')) as ld_r1 \gset
reset role;
select teste.ok('lembrete do dia: enviado e ligado à consulta pelo id do sistema do hospital', :'ld_r1' = 'enviado'
  and exists (select 1 from public.integracao_lembretes_dia where empresa_id = :'emp' and externo_id = 'LS-AG-77'
                and consulta_id = :'ld_cons' and atendimento_id = :'ev_at' and resposta is null), :'ld_r1');
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'oi, tudo bem?');
select teste.ok('lembrete do dia: outra resposta não mexe na consulta',
  (select status = 'agendada' from public.consultas where id = :'ld_cons')
  and (select resposta is null from public.integracao_lembretes_dia where externo_id = 'LS-AG-77'));
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', ' 1 ');
select teste.ok('lembrete do dia: "1" confirma, gera o evento para o conector e responde',
  (select status = 'confirmada' from public.consultas where id = :'ld_cons')
  and (select count(*) from public.agenda_eventos where consulta_id = :'ld_cons' and tipo = 'status') >= 1
  and (select count(*) from public.agenda_eventos where consulta_id = :'ld_cons') = :'ld_ev0'::int + 1
  and (select resposta = 'confirmou' from public.integracao_lembretes_dia where externo_id = 'LS-AG-77')
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo like '✅ Presença confirmada para hoje%'));
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', '2');
select teste.ok('lembrete do dia: já respondido, um "2" depois não cancela',
  (select status = 'confirmada' from public.consultas where id = :'ld_cons'));
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-ld-2', 'appointment.same_day_reminder', :'ev_tel', 'Hoje às 11h. Responda 1 ou 2.',
  jsonb_build_object('id', 'LS-SEM-LIGACAO', 'protocolo', 'ONC-2026-000078', 'inicio', now() + interval '4 hours')) as ld_r2 \gset
reset role;
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', '2');
select teste.ok('lembrete do dia: sem consulta ligada, "2" vai para a equipe com o resumo e o protocolo',
  :'ld_r2' = 'enviado' and (select resposta = 'equipe' and consulta_id is null from public.integracao_lembretes_dia where externo_id = 'LS-SEM-LIGACAO')
  and (select assistente_resumo like 'Lembrete do dia: o paciente avisou que não vem%ONC-2026-000078%' from public.atendimentos where id = :'ev_at'));
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-ld-3', 'appointment.same_day_reminder', :'ev_tel', 'Hoje. Responda 1 ou 2.',
  jsonb_build_object('id', 'LS-AG-77', 'inicio', now() + interval '3 hours')) as ld_r3 \gset
reset role;
update public.consultas set status = 'agendada' where id = :'ld_cons';
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', '2');
select teste.ok('lembrete do dia: "2" cancela a consulta ligada com o motivo e gera o evento de cancelamento',
  (select status = 'cancelada' and cancelamento_motivo like '%lembrete do dia%' from public.consultas where id = :'ld_cons')
  and exists (select 1 from public.agenda_eventos where consulta_id = :'ld_cons' and tipo = 'cancelada')
  and (select resposta = 'cancelou' from public.integracao_lembretes_dia where externo_id = 'LS-AG-77'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.ler_integracao() as integ_ld \gset
select teste.falha('lembrete do dia: painel não lê a tabela', $$select * from public.integracao_lembretes_dia$$, 'permission denied');
reset role;
select teste.ok('lembrete do dia: a tela vê o resumo de 7 dias',
  (:'integ_ld'::jsonb -> 'lembretes_dia' ->> 'enviados')::int = 2 and (:'integ_ld'::jsonb -> 'lembretes_dia' ->> 'cancelaram')::int = 1
  and (:'integ_ld'::jsonb -> 'lembretes_dia' ->> 'equipe')::int = 1, :'integ_ld'::jsonb ->> 'lembretes_dia');
update public.agenda_eventos set processado_em = now() where consulta_id = :'ld_cons' and processado_em is null;

-- Ofertas de vaga do sistema do hospital: "1" aceita, "2" recusa
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-of-1', 'waitlist.slot_offered', :'ev_tel', 'Vaga para você. Responda 1 ou 2.',
  jsonb_build_object('tipo', 'lista_espera', 'id', 'OF-1', 'responder_ate', now() + interval '1 hour')) as of_r1 \gset
reset role;
select teste.ok('ofertas: enviada e guardada esperando 1 ou 2, com o telefone do contato', :'of_r1' = 'enviado'
  and exists (select 1 from public.integracao_ofertas where empresa_id = :'emp' and externo_id = 'OF-1' and tipo = 'lista_espera'
                and atendimento_id = :'ev_at' and resposta is null and telefone ~ '^\+55' and responder_ate > now()), :'of_r1');
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', '1');
select teste.ok('ofertas: sem a operação responderOferta no conector, "1" vai para a equipe com o resumo',
  (select resposta = 'aceitar' and resultado = 'equipe' and processado_em is not null from public.integracao_ofertas where externo_id = 'OF-1')
  and (select assistente_resumo like 'Oferta de vaga da lista de espera: o paciente respondeu 1%' from public.atendimentos where id = :'ev_at')
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo like '✅ Obrigado! Avisamos a recepção%'));
update public.integracoes_api set operacoes = operacoes || '{"responderOferta": {"metodo": "POST", "caminho": "/ofertas/responder"}}'
 where empresa_id = :'emp';
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-of-2', 'appointment.earlier_slot_offered', :'ev_tel', 'Vaga mais cedo. Responda 1 ou 2.',
  jsonb_build_object('tipo', 'antecipacao', 'id', 'OF-2', 'responder_ate', now() + interval '1 hour')) as of_r2 \gset
select public.receber_evento_agenda(:'emp', 'ev-of-3', 'standby.slot_available', :'ev_tel', 'Vaga hoje. Responda 1.',
  jsonb_build_object('tipo', 'sobreaviso', 'id', 'OF-3', 'slot_token', 'tok-123', 'responder_ate', now() - interval '1 minute')) as of_r3 \gset
select public.receber_evento_agenda(:'emp', 'ev-of-x', 'appointment.reminder', :'ev_tel', 'Lembrete.',
  jsonb_build_object('tipo', 'lista_espera', 'id', 'OF-X')) as of_rx \gset
reset role;
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', ' 2');
select teste.ok('ofertas: com a operação, "2" fica para o backend na oferta em prazo (a vencida não conta; outro evento não vira oferta)',
  (select resposta = 'recusar' and resultado is null and processado_em is null from public.integracao_ofertas where externo_id = 'OF-2')
  and (select resposta is null and slot_token = 'tok-123' from public.integracao_ofertas where externo_id = 'OF-3')
  and not exists (select 1 from public.integracao_ofertas where externo_id = 'OF-X'));
select id as of2_id from public.integracao_ofertas where externo_id = 'OF-2' \gset
select count(*) as of_msgs0 from public.mensagens where atendimento_id = :'ev_at' \gset
set role service_role;
select public.concluir_oferta_agenda(:'emp', :of2_id, 'recusada', 'Tudo bem, você mantém o seu horário.') as of_c1 \gset
select public.concluir_oferta_agenda(:'emp', :of2_id, 'aceita', 'Outra resposta') as of_c2 \gset
select teste.falha('ofertas: resultado inválido é recusado', $$select public.concluir_oferta_agenda(gen_random_uuid(), 1, 'talvez', null)$$, 'Resultado inválido');
reset role;
select teste.ok('ofertas: o backend conclui uma vez, com a mensagem do hospital ao paciente',
  :'of_c1'::boolean and not :'of_c2'::boolean
  and (select resultado = 'recusada' and processado_em is not null from public.integracao_ofertas where id = :of2_id)
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo = 'Tudo bem, você mantém o seu horário.')
  and not exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo = 'Outra resposta'));
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-of-4', 'waitlist.slot_offered', :'ev_tel', 'Outra vaga. Responda 1 ou 2.',
  jsonb_build_object('tipo', 'lista_espera', 'id', 'OF-4', 'responder_ate', now() + interval '1 hour')) as of_r4 \gset
reset role;
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', '1');
select id as of4_id from public.integracao_ofertas where externo_id = 'OF-4' \gset
select teste.ok('ofertas: "1" com a operação avisa que está confirmando',
  (select resposta = 'aceitar' from public.integracao_ofertas where id = :of4_id)
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo like '⏳ Recebemos o seu "1"%'));
set role service_role;
select public.concluir_oferta_agenda(:'emp', :of4_id, 'falhou', 'Não conseguimos confirmar agora.') as of_c4 \gset
reset role;
select teste.ok('ofertas: não confirmada no hospital, a equipe recebe o resumo',
  :'of_c4'::boolean and (select assistente_resumo like 'Oferta de vaga: a resposta 1 (quer a vaga) não foi confirmada%(falhou)%' from public.atendimentos where id = :'ev_at'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('ofertas: painel não lê a tabela', $$select * from public.integracao_ofertas$$, 'permission denied');
select teste.falha('ofertas: painel não conclui oferta', $$select public.concluir_oferta_agenda(gen_random_uuid(), 1, 'aceita', null)$$, 'permission denied');
reset role;

-- Avisos com resposta livre (retorno pós-alta, ligação sem sucesso, acompanhante): a resposta vai para a equipe com o resumo
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-av-1', 'appointment.companion_reminder', :'ev_tel', 'Venha com um acompanhante.',
  jsonb_build_object('tipo', 'acompanhante', 'id', 'AG-AV-1', 'resumo', 'Acompanhante obrigatório: Colonoscopia.')) as av_r1 \gset
select public.receber_evento_agenda(:'emp', 'ev-av-x', 'appointment.reminder', :'ev_tel', 'Lembrete.',
  jsonb_build_object('tipo', 'acompanhante', 'id', 'AG-AV-X', 'resumo', 'x')) as av_rx \gset
select public.receber_evento_agenda(:'emp', 'ev-av-y', 'callback.unreachable', :'ev_tel', 'Tentamos ligar.',
  jsonb_build_object('tipo', 'ligacao_sem_sucesso', 'id', 'LG-AV-Y')) as av_ry \gset
reset role;
select teste.ok('avisos: guardado só o do tipo certo e com resumo', :'av_r1' = 'enviado'
  and exists (select 1 from public.integracao_avisos where externo_id = 'AG-AV-1' and atendimento_id = :'ev_at' and respondido_em is null)
  and not exists (select 1 from public.integracao_avisos where externo_id in ('AG-AV-X', 'LG-AV-Y')));
update public.integracao_avisos set enviado_em = now() - interval '49 hours' where externo_id = 'AG-AV-1';
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Bom dia');
select teste.ok('avisos: depois de 48 h a resposta não conta', (select respondido_em is null from public.integracao_avisos where externo_id = 'AG-AV-1'));
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-av-2', 'discharge.followup_needed', :'ev_tel', 'Marque o seu retorno.',
  jsonb_build_object('tipo', 'retorno_pos_alta', 'id', 'RT-AV-2', 'resumo', 'Retorno pós-alta: marcar Consulta até 29/12/2026.')) as av_r2 \gset
reset role;
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Pode ser sexta de manhã');
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Obrigada');
select teste.ok('avisos: a resposta vai para a equipe com o resumo, uma confirmação só',
  (select respondido_em is not null from public.integracao_avisos where externo_id = 'RT-AV-2')
  and (select assistente_resumo like 'Retorno pós-alta: marcar Consulta até 29/12/2026.%' from public.atendimentos where id = :'ev_at')
  and (select count(*) from public.mensagens where atendimento_id = :'ev_at' and conteudo like '✅ Recebemos! A equipe do hospital%') = 1
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and remetente_tipo = 'sistema'
                and conteudo like 'Retorno pós-alta: marcar Consulta%respondeu ao aviso%'));
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-av-2', 'discharge.followup_needed', :'ev_tel', 'Marque o seu retorno.',
  jsonb_build_object('tipo', 'retorno_pos_alta', 'id', 'RT-AV-2', 'resumo', 'x')) as av_r3 \gset
reset role;
select teste.ok('avisos: o mesmo evento não reabre o aviso', :'av_r3' = 'duplicado'
  and (select respondido_em is not null from public.integracao_avisos where externo_id = 'RT-AV-2'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('avisos: painel não lê a tabela', $$select * from public.integracao_avisos$$, 'permission denied');
reset role;

-- Configuração automática (lerConfiguracao): o sistema do hospital informa as operações
set role service_role;
select public.integracao_aplicar_configuracao(:'emp', '{"pedidoConversa": {"metodo": "POST", "caminho": "/conversa"}}') is null as cfg_a0 \gset
reset role;
select teste.ok('configuração automática: sem a operação lerConfiguracao, nada muda', :'cfg_a0'::boolean);
select operacoes as cfg_ops0 from public.integracoes_api where empresa_id = :'emp' \gset
update public.integracoes_api set operacoes = operacoes || '{"lerConfiguracao": {"metodo": "GET", "caminho": "/configuracao"}}' where empresa_id = :'emp';
set role service_role;
select public.integracao_aplicar_configuracao(:'emp', (:'cfg_ops0'::jsonb - 'listarOcupados')
  || '{"pedidoConversa": {"metodo": "POST", "caminho": "/conversa"}, "operacaoDoFuturo": {"metodo": "GET", "caminho": "/x"}}') as cfg_a1 \gset
select public.integracao_aplicar_configuracao(:'emp', (:'cfg_ops0'::jsonb - 'listarOcupados')
  || '{"pedidoConversa": {"metodo": "POST", "caminho": "/conversa"}}') as cfg_a2 \gset
select teste.falha('configuração automática: caminho perigoso é recusado',
  $$select public.integracao_aplicar_configuracao((select empresa_id from public.integracoes_api limit 1), '{"listarConvenios": {"metodo": "GET", "caminho": "https://outro.exemplo/x"}}')$$, 'caminho');
reset role;
select teste.ok('configuração automática: troca as operações (entra pedidoConversa, sai listarOcupados, ignora a desconhecida), mantém lerConfiguracao, registra e não repete',
  (:'cfg_a1'::jsonb ->> 'alterou')::boolean and :'cfg_a1'::jsonb -> 'novas' ? 'pedidoConversa' and :'cfg_a1'::jsonb -> 'sairam' ? 'listarOcupados'
  and (select operacoes ? 'pedidoConversa' and operacoes ? 'lerConfiguracao' and not operacoes ? 'operacaoDoFuturo' and not operacoes ? 'listarOcupados'
         and base_url = 'https://api.hospital.exemplo/v1' from public.integracoes_api where empresa_id = :'emp')
  and not (:'cfg_a2'::jsonb ->> 'alterou')::boolean
  and exists (select 1 from public.config_registros where empresa_id = :'emp' and usuario_nome like 'Sistema do hospital%'), :'cfg_a1');
select teste.ok('configuração automática: há trabalho para o conector de hora em hora', privado.fn_ha_integracao_pendente());
update public.integracoes_api set operacoes = :'cfg_ops0'::jsonb, config_em = null where empresa_id = :'emp';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('configuração automática: o painel não aplica', $$select public.integracao_aplicar_configuracao(gen_random_uuid(), '{}')$$, 'permission denied');
reset role;

-- Falta (appointment.no_show): sem a operação pedidoConversa, a resposta vai só para a equipe
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-fa-1', 'appointment.no_show', :'ev_tel', 'Sentimos a sua falta. Responda aqui.',
  jsonb_build_object('tipo', 'falta', 'id', 'FA-1', 'resumo', 'Falta: Consulta em 20/12/2026 (protocolo AG-1).')) as fa_r1 \gset
reset role;
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Tive um imprevisto');
select teste.ok('falta: sem a operação, a resposta vai para a equipe com o resumo e nenhum pedido é criado', :'fa_r1' = 'enviado'
  and (select respondido_em is not null from public.integracao_avisos where externo_id = 'FA-1')
  and (select assistente_resumo like 'Falta: Consulta em 20/12/2026%' from public.atendimentos where id = :'ev_at')
  and not exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at'));
select count(*) as pc_m0 from public.mensagens where atendimento_id = :'ev_at' \gset
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Meus agendamentos');
select teste.ok('pedidos da conversa: sem a operação pedidoConversa, "meus agendamentos" não vira pedido',
  not exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at'));

-- Laudo pronto sem a operação: a resposta vai à equipe com o resumo (e o "Recebemos" automático), sem pedido
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-laudo-conv-1', 'report.ready', :'ev_tel', 'Laudo pronto. Responda aqui para combinar o envio.',
  jsonb_build_object('tipo', 'laudo', 'id', 'AG-LD-1', 'resumo', 'Laudo pronto: Tomografia (protocolo AG-9).')) as ld_r1 \gset
reset role;
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Podem mandar por e-mail?');
select teste.ok('laudo sem a operação: resumo para a equipe, "Recebemos" ao paciente e nenhum pedido', :'ld_r1' = 'enviado'
  and (select tipo from public.integracao_avisos where externo_id = 'AG-LD-1') = 'laudo'
  and (select respondido_em is not null from public.integracao_avisos where externo_id = 'AG-LD-1')
  and (select assistente_resumo like 'Laudo pronto: Tomografia%' from public.atendimentos where id = :'ev_at')
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo like '✅ Recebemos! A equipe do hospital%')
  and not exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at'));

-- Pedidos da conversa com a operação pedidoConversa: portal, CPF depois de "mais de um paciente", indicação e falta
update public.integracoes_api set operacoes = operacoes || '{"pedidoConversa": {"metodo": "POST", "caminho": "/conversa"}}' where empresa_id = :'emp';
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', '  Meus Agendamentos ');
select teste.ok('pedidos da conversa: "meus agendamentos" vira pedido do portal com o telefone do contato e avisa que está gerando',
  exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at' and tipo = 'portal' and telefone ~ '^\+55' and processado_em is null)
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo like '⏳ Um instante: já enviamos aqui o link%'));
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'portal');
select teste.ok('pedidos da conversa: repetido em andamento não duplica',
  (select count(*) from public.integracao_pedidos_conversa where atendimento_id = :'ev_at') = 1
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo like '⏳ Já estamos cuidando%'));
select id as pc1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at' and tipo = 'portal' \gset
set role service_role;
select public.concluir_pedido_conversa(:'emp', :pc1, 'varios_pacientes', 'Há mais de um paciente com este número. Envie o CPF do titular.') as pc_c1 \gset
select public.concluir_pedido_conversa(:'emp', :pc1, 'enviado', 'outra') as pc_c2 \gset
select teste.falha('pedidos da conversa: resultado inválido é recusado', $$select public.concluir_pedido_conversa(gen_random_uuid(), 1, 'Não!', null)$$, 'Resultado inválido');
reset role;
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', '123.456.789-09');
select teste.ok('pedidos da conversa: conclui uma vez com a mensagem do hospital; o CPF logo depois vira o pedido do titular',
  :'pc_c1'::boolean and not :'pc_c2'::boolean
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and conteudo like 'Há mais de um paciente%')
  and exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at' and tipo = 'portal' and cpf = '12345678909' and processado_em is null));
select id as pc2 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at' and cpf = '12345678909' \gset
set role service_role;
select public.concluir_pedido_conversa(:'emp', :pc2, 'nao_encontrado', 'Não encontramos um cadastro.') as pc_c3 \gset
reset role;
select teste.ok('pedidos da conversa: concluído apaga o CPF; sem cadastro, a equipe recebe o resumo',
  (select cpf is null and resultado = 'nao_encontrado' from public.integracao_pedidos_conversa where id = :pc2)
  and (select assistente_resumo like 'Link do portal: o sistema do hospital não atendeu o pedido (nao_encontrado)%' from public.atendimentos where id = :'ev_at'));
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', '98765432100');
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Código de indicação: abc123');
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'quero saber do código do meu exame');
select teste.ok('pedidos da conversa: CPF fora do pedido não conta; "Código de indicação: abc123" vira indicação ABC123; frase comum não vira pedido',
  not exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at' and cpf = '98765432100')
  and exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at' and tipo = 'indicacao' and codigo = 'ABC123')
  and (select count(*) from public.integracao_pedidos_conversa where atendimento_id = :'ev_at') = 3);
update public.integracao_pedidos_conversa set resultado = 'registrada', processado_em = now() where atendimento_id = :'ev_at' and processado_em is null;
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-fa-2', 'appointment.no_show', :'ev_tel', 'Sentimos a sua falta. Responda aqui.',
  jsonb_build_object('tipo', 'falta', 'id', 'FA-2', 'resumo', 'Falta: Exame em 21/12/2026 (protocolo AG-2).')) as fa_r2 \gset
reset role;
select count(*) as fa_ack0 from public.mensagens where atendimento_id = :'ev_at' and conteudo like '✅ Recebemos! A equipe do hospital%' \gset
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Desculpe, quero remarcar');
select teste.ok('falta com a operação: a resposta vira pedido da busca ativa com o texto, segue para a equipe e quem responde é o hospital',
  exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at' and tipo = 'faltoso' and texto = 'Desculpe, quero remarcar' and processado_em is null)
  and (select assistente_resumo like 'Falta: Exame em 21/12/2026%' from public.atendimentos where id = :'ev_at')
  and (select count(*) from public.mensagens where atendimento_id = :'ev_at' and conteudo like '✅ Recebemos! A equipe do hospital%') = :fa_ack0
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and remetente_tipo = 'sistema' and conteudo like '%registrada na busca ativa%'));
select teste.ok('pedidos da conversa: há trabalho para o conector', privado.fn_ha_integracao_pendente());
update public.integracao_pedidos_conversa set resultado = 'registrada', processado_em = now() where atendimento_id = :'ev_at' and processado_em is null;
-- Resposta a um convite (rastreamento, sem id no evento: vale o id do evento) com a operação: vai ao hospital com assunto e referência
set role service_role;
select public.receber_evento_agenda(:'emp', 'ev-rastr-conv-1', 'screening.invitation', :'ev_tel', 'Responda esta mensagem para agendar.',
  jsonb_build_object('tipo', 'rastreamento', 'id', 'ev-rastr-conv-1', 'resumo', 'Convite do rastreamento: Mamografia (mama).')) as rs_r1 \gset
reset role;
insert into public.mensagens (atendimento_id, empresa_id, remetente_tipo, conteudo) values (:'ev_at', :'emp', 'cliente', 'Quero agendar a mamografia');
select teste.ok('convite com a operação: a resposta vira pedido "resposta" com assunto e referência, segue para a equipe com o resumo e quem responde é o hospital',
  :'rs_r1' = 'enviado'
  and exists (select 1 from public.integracao_pedidos_conversa where atendimento_id = :'ev_at' and tipo = 'resposta' and assunto = 'rastreamento'
                and referencia = 'ev-rastr-conv-1' and texto = 'Quero agendar a mamografia' and processado_em is null)
  and (select assistente_resumo like 'Convite do rastreamento: Mamografia%' from public.atendimentos where id = :'ev_at')
  and exists (select 1 from public.mensagens where atendimento_id = :'ev_at' and remetente_tipo = 'sistema' and conteudo like '%aba Respostas do WhatsApp%'));
update public.integracao_pedidos_conversa set resultado = 'registrada', processado_em = now() where atendimento_id = :'ev_at' and processado_em is null;
update public.integracoes_api set operacoes = operacoes - 'pedidoConversa' where empresa_id = :'emp';
select teste.falha('pedidos da conversa: tipo desconhecido é recusado pelo banco',
  $$insert into public.integracao_pedidos_conversa (empresa_id, atendimento_id, tipo, telefone) select empresa_id, id, 'outro', '+5584999990000' from public.atendimentos limit 1$$, 'check');
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('pedidos da conversa: painel não lê a tabela', $$select * from public.integracao_pedidos_conversa$$, 'permission denied');
select teste.falha('pedidos da conversa: painel não conclui pedido', $$select public.concluir_pedido_conversa(gen_random_uuid(), 1, 'enviado', null)$$, 'permission denied');
reset role;

set role service_role;
select teste.falha('eventos: empresa inexistente é recusada',
  $$select public.receber_evento_agenda(gen_random_uuid(), 'ev-x', 'a.b', '+5511999999999', 'oi')$$, 'Empresa não encontrada');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.definir_segredo_eventos_agenda('');
reset role;
select teste.ok('eventos: remover o segredo apaga do Vault e o backend passa a recusar',
  public.segredo_eventos_agenda(:'emp') is null and not exists (select 1 from vault.secrets where name = 'ligazap_eventos_agenda_' || :'emp'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.definir_segredo_eventos_agenda('segredo-dos-eventos-123');
reset role;

-- Há trabalho? (o pg_cron só chama o backend quando sim)
select teste.ok('conector: pg_cron agendado', exists (select 1 from cron.job where jobname = 'ligazap-integracoes'));
select teste.ok('conector: horários ocupados nunca sincronizados = há trabalho', privado.fn_ha_integracao_pendente());
update public.integracoes_api set ocupados_em = now() where empresa_id = :'emp';
select teste.ok('conector: sem pendências, não chama o backend', not privado.fn_ha_integracao_pendente());
insert into public.agenda_eventos (empresa_id, consulta_id, tipo, criado_em)
values (:'emp', (:'at_sol'::jsonb ->> 'consulta_id')::uuid, 'status', now() - interval '1 day');
select teste.ok('conector: evento de antes de ligar não vai para a API', not privado.fn_ha_integracao_pendente());
insert into public.agenda_eventos (empresa_id, consulta_id, tipo) values (:'emp', (:'at_sol'::jsonb ->> 'consulta_id')::uuid, 'status')
returning id as ev_novo \gset
select teste.ok('conector: evento novo pede uma rodada', privado.fn_ha_integracao_pendente());
update public.agenda_eventos set tentativas = 1, proxima_tentativa_em = now() + interval '5 minutes' where id = :'ev_novo';
select teste.ok('conector: espera a hora da nova tentativa', not privado.fn_ha_integracao_pendente());
update public.agenda_eventos set processado_em = now() where id = :'ev_novo';
update public.integracao_ofertas set resposta = 'aceitar', respondido_em = now() where externo_id = 'OF-3';
select teste.ok('conector: resposta a uma oferta pede uma rodada', privado.fn_ha_integracao_pendente());
update public.integracao_ofertas set tentativas = 1, proxima_tentativa_em = now() + interval '5 minutes' where externo_id = 'OF-3';
select teste.ok('conector: a resposta à oferta espera a nova tentativa', not privado.fn_ha_integracao_pendente());
update public.integracao_ofertas set resultado = 'falhou', processado_em = now() where externo_id = 'OF-3';

-- Catálogo do sistema do hospital
select public.integracao_aplicar_catalogo(:'emp', 'especialidades',
  '[{"id": "NEU", "nome": "Neurologia"}, {"id": "ORT", "nome": "Ortopedia"}, {"nome": "Sem id"}]') as cat \gset
select teste.ok('conector: catálogo liga pelo nome, cria o que falta e ignora item sem id',
  :'cat'::jsonb = '{"criados": 1, "atualizados": 1, "desativados": 0, "ignorados": 1}'
  and (select externo_id = 'NEU' from public.especialidades where id = :'esp_neuro')
  and exists (select 1 from public.especialidades where empresa_id = :'emp' and externo_id = 'ORT' and ativo), :'cat');
select public.integracao_aplicar_catalogo(:'emp', 'profissionais',
  '[{"id": "MED-1", "nome": "Dra. Neuro", "especialidade_id": "NEU", "crm": "x"}, {"id": "MED-2", "nome": "Dr. Fantasma", "especialidade_id": "XXX"}]') as catp \gset
select teste.ok('conector: profissional liga pela especialidade de lá; especialidade desconhecida é ignorada',
  (:'catp'::jsonb ->> 'atualizados')::int = 1 and (:'catp'::jsonb ->> 'ignorados')::int = 1
  and (select externo_id = 'MED-1' from public.profissionais where id = :'prof_neuro'), :'catp');
select public.integracao_aplicar_catalogo(:'emp', 'especialidades', '[{"id": "NEU", "nome": "Neurologia"}]') as cat2 \gset
select teste.ok('conector: o que sumiu de lá fica desativado (nunca apagado)',
  (:'cat2'::jsonb ->> 'desativados')::int = 1
  and exists (select 1 from public.especialidades where empresa_id = :'emp' and externo_id = 'ORT' and not ativo), :'cat2');
select teste.falha('conector: tipo de catálogo inválido', format($$select public.integracao_aplicar_catalogo(%L, 'usuarios', '[]')$$, :'emp'), 'inválido');

-- Horários ocupados viram bloqueios
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select inicio as slot_oc from public.agenda_horarios_livres(:'esp_neuro', :'prof_neuro', null, current_date + 5) order by inicio limit 1 \gset
select count(*) as livres_antes from public.agenda_horarios_livres(:'esp_neuro', :'prof_neuro', null, current_date + 5) \gset
reset role;
select public.integracao_aplicar_ocupados(:'emp', now(), now() + interval '30 days', jsonb_build_array(
  jsonb_build_object('profissional_id', 'MED-1', 'inicio', :'slot_oc', 'fim', :'slot_oc'::timestamptz + interval '30 minutes'),
  jsonb_build_object('profissional_id', 'MED-X', 'inicio', :'slot_oc', 'fim', :'slot_oc'::timestamptz + interval '30 minutes'),
  jsonb_build_object('profissional_id', 'MED-1', 'inicio', 'lixo', 'fim', 'x'))) as oc \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select count(*) as livres_depois from public.agenda_horarios_livres(:'esp_neuro', :'prof_neuro', null, current_date + 5) \gset
reset role;
select teste.ok('conector: horário ocupado lá sai da agenda daqui; itens inválidos são ignorados',
  :'oc'::jsonb = '{"bloqueios": 1, "ignorados": 2}' and :livres_depois = :livres_antes - 1, :'oc');
select public.integracao_aplicar_ocupados(:'emp', now(), now() + interval '30 days', '[]');
select teste.ok('conector: nova leitura refaz os bloqueios da janela',
  not exists (select 1 from public.agenda_bloqueios where empresa_id = :'emp' and origem = 'integracao'));
select teste.falha('conector: janela acima de 91 dias é recusada',
  format($$select public.integracao_aplicar_ocupados(%L, now(), now() + interval '120 days', '[]')$$, :'emp'), 'Janela');

-- Grade do sistema do hospital (listarGrade): substitui a grade dos profissionais da integração e fica só leitura no painel
create temp table grade_bkp as select * from public.agenda_grade where profissional_id = :'prof_neuro';
select count(*) as grade_outros_antes from public.agenda_grade
 where empresa_id = :'emp' and profissional_id in (select id from public.profissionais where externo_id is null) \gset
select public.integracao_aplicar_grade(:'emp', '[
  {"profissional_id": "MED-1", "dia_semana": 4, "hora_inicio": "08:00", "hora_fim": "12:00", "duracao_min": 40},
  {"profissional_id": "MED-X", "dia_semana": 4, "hora_inicio": "08:00", "hora_fim": "12:00", "duracao_min": 40},
  {"profissional_id": "MED-1", "dia_semana": 9, "hora_inicio": "08:00", "hora_fim": "12:00", "duracao_min": 40},
  {"profissional_id": "MED-1", "dia_semana": 2, "hora_inicio": "12:00", "hora_fim": "08:00", "duracao_min": 40},
  {"profissional_id": "MED-1", "dia_semana": 2, "hora_inicio": "x", "hora_fim": "12:00", "duracao_min": 40}]') as gr \gset
select teste.ok('conector: grade de lá substitui a do profissional; itens inválidos são ignorados',
  :'gr'::jsonb = '{"grades": 1, "ignorados": 4}'
  and (select count(*) = 1 and bool_and(origem = 'integracao' and dia_semana = 4 and duracao_min = 40)
         from public.agenda_grade where profissional_id = :'prof_neuro'), :'gr');
select teste.ok('conector: grade de quem não é da integração continua igual',
  (select count(*) from public.agenda_grade where empresa_id = :'emp'
      and profissional_id in (select id from public.profissionais where externo_id is null)) = :grade_outros_antes);
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
with x as (update public.agenda_grade set duracao_min = 30 where profissional_id = :'prof_neuro' returning 1) select count(*) as gr_upd from x \gset
with x as (delete from public.agenda_grade where profissional_id = :'prof_neuro' returning 1) select count(*) as gr_del from x \gset
select teste.falha('conector: painel não cria grade com origem da integração',
  format($$insert into public.agenda_grade (profissional_id, dia_semana, hora_inicio, hora_fim, duracao_min, origem) values (%L, 1, '08:00', '09:00', 30, 'integracao')$$, :'prof_neuro'),
  'permission denied');
reset role;
select teste.ok('conector: painel não altera nem apaga a grade da integração', :gr_upd = 0 and :gr_del = 0);
select public.integracao_aplicar_grade(:'emp', '[]') as gr0 \gset
select teste.ok('conector: sem grade lá, o profissional fica sem horários aqui',
  not exists (select 1 from public.agenda_grade where profissional_id = :'prof_neuro'), :'gr0');
insert into public.agenda_grade select * from grade_bkp;

-- Testar e sincronizar agora (chamam o backend)
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('conector: "Testar" só em operações de consulta salvas', $$select public.testar_integracao('criarAgendamento')$$, 'consulta');
select teste.falha('conector: "Testar" só em operações salvas', $$select public.testar_integracao('listarConvenios')$$, 'consulta');
select public.testar_integracao('listarOcupados');
select public.sincronizar_integracao();
reset role;
select teste.ok('conector: "Testar" e "Sincronizar agora" chamam o backend',
  (select teste ->> 'situacao' = 'aguardando' and sincronizar_ja from public.integracoes_api where empresa_id = :'emp')
  and exists (select 1 from net.chamadas where body ->> 'tipo' = 'integracao_testar' and body ->> 'operacao' = 'listarOcupados')
  and exists (select 1 from net.chamadas where body ->> 'tipo' = 'integracoes' and body ->> 'empresa_id' = :'emp'));

-- Desligar apaga os bloqueios trazidos de lá e zera a data de ativação
select public.integracao_aplicar_ocupados(:'emp', now(), now() + interval '30 days', jsonb_build_array(
  jsonb_build_object('profissional_id', 'MED-1', 'inicio', :'slot_oc', 'fim', :'slot_oc'::timestamptz + interval '30 minutes')));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.salvar_integracao((public.ler_integracao() - 'registros') || '{"ativo": false}');
select teste.falha('conector: sincronizar exige a integração ligada', $$select public.sincronizar_integracao()$$, 'Ligue');
reset role;
select teste.ok('conector: desligar remove os bloqueios da integração',
  not exists (select 1 from public.agenda_bloqueios where empresa_id = :'emp' and origem = 'integracao')
  and (select ativado_em is null from public.integracoes_api where empresa_id = :'emp'));

-- Modo sem custo: envios que a Meta cobraria (marketing/autenticação sempre; utilidade fora da janela) ficam barrados
set role service_role;
insert into public.modelos_mensagem (empresa_id, canal_id, meta_id, nome, idioma, categoria, status, corpo, qtd_parametros, suportado)
values (:'emp', :'canal', 'msc1', 'promo_msc', 'pt_BR', 'MARKETING', 'APPROVED', 'Promoção do mês!', 0, true) returning id as mod_mkt \gset
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values
  (:'emp', 'Paciente Modo Aberto', '55', '84966600001'), (:'emp', 'Paciente Modo Fechado', '55', '84966600002');
reset role;
select id as c_msc_aberto from public.contatos where numero_telefone = '84966600001' \gset
select id as c_msc_fechado from public.contatos where numero_telefone = '84966600002' \gset
set role service_role;
insert into public.atendimentos (empresa_id, contato_id, canal_id, status, encerrado_em, ultima_msg_cliente_em)
values (:'emp', :'c_msc_aberto', :'canal', 'encerrado', now(), now() - interval '1 hour');
reset role;
update public.empresas set modo_sem_custo = true where id = :'emp';
select teste.ok('modo sem custo: utilidade fora da janela é cobrada, dentro dela não; marketing sempre',
  privado.fn_envio_cobrado(:'emp', :'modelo', :'c_msc_fechado') and not privado.fn_envio_cobrado(:'emp', :'modelo', :'c_msc_aberto')
  and privado.fn_envio_cobrado(:'emp', :'mod_mkt', :'c_msc_aberto'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('modo sem custo: iniciar conversa com quem não escreveu há 24 h é barrado',
  format($$select public.criar_atendimento('55', '84966600002', %L, null, null, %L, array['Ana', '123'])$$, :'canal', :'modelo'),
  'não escreve há mais de 24 horas');
select teste.ok('modo sem custo: a recusa não deixa conversa aberta nem mensagem pendente',
  not exists (select 1 from public.atendimentos where contato_id = :'c_msc_fechado'));
select teste.falha('modo sem custo: modelo de marketing é barrado mesmo com a janela aberta',
  format($$select public.criar_atendimento('55', '84966600001', %L, null, null, %L, null)$$, :'canal', :'mod_mkt'),
  'modelos de marketing');
select teste.passa('modo sem custo: modelo de utilidade com a janela aberta sai (é grátis)',
  format($$select public.criar_atendimento('55', '84966600001', %L, null, null, %L, array['Ana', '123'])$$, :'canal', :'modelo'));
select teste.falha('modo sem custo: agendar com modelo de marketing é barrado',
  format($$select public.criar_agendamento(now() + interval '1 hour', %L, null, array[%L]::uuid[], null, %L, null)$$,
         :'canal', :'c_msc_aberto', :'mod_mkt'), 'modelos de marketing');
select public.criar_agendamento(now() + interval '1 hour', :'canal', null, array[:'c_msc_aberto', :'c_msc_fechado']::uuid[],
  null, :'modelo', array['{{nome}}', '77']) as ag_msc \gset
reset role;
update public.agendamentos set enviar_em = now() - interval '1 minute' where id = :'ag_msc';
select privado.fn_processar_agendamentos();
select teste.ok('modo sem custo: o agendamento envia a quem tem a janela aberta e pula quem seria cobrado',
  (select status = 'enviado' from public.agendamento_destinos where agendamento_id = :'ag_msc' and contato_id = :'c_msc_aberto')
  and (select status = 'ignorado' and detalhe like 'Modo sem custo%' from public.agendamento_destinos
        where agendamento_id = :'ag_msc' and contato_id = :'c_msc_fechado'));
-- Só o administrador muda a chave
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
update public.empresas set modo_sem_custo = false where id = :'emp';
select teste.falha('situação do sistema: atendente não vê', $$select public.situacao_sistema()$$, 'Apenas administradores');
reset role;
update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com';
select teste.ok('modo sem custo: atendente não desliga a chave', (select modo_sem_custo from public.empresas where id = :'emp'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.situacao_sistema() as sit \gset
select teste.ok('situação do sistema: administrador vê canais, envios, agendamentos, alertas e espaço, sem nomes de pacientes',
  (:'sit'::jsonb ?& array['canais', 'envios', 'ultimos_erros', 'agendamentos', 'alertas_pausa', 'espaco'])
  and (:'sit'::jsonb ->> 'modo_sem_custo')::boolean
  and jsonb_array_length(:'sit'::jsonb -> 'canais') >= 1
  and (:'sit'::jsonb -> 'agendamentos' ->> 'ignorados_7d')::int >= 1
  and :'sit' not like '%Paciente Modo%');
update public.empresas set modo_sem_custo = false where id = :'emp';
select teste.passa('modo sem custo: com a chave desligada pelo administrador, iniciar conversa fora da janela volta a funcionar',
  format($$select public.criar_atendimento('55', '84966600002', %L, null, null, %L, array['Ana', '123'])$$, :'canal', :'modelo'));
select teste.falha('saída por inatividade: menos de 5 minutos é recusado',
  $$update public.empresas set sessao_inatividade_min = 3 where id = privado.fn_empresa_atual()$$, 'empresas_sessao_inatividade_min_check');
select teste.passa('saída por inatividade: administrador define 30 minutos',
  $$update public.empresas set sessao_inatividade_min = 30 where id = (select empresa_id from public.usuarios where email = 'ana@loja-a.com')$$);
reset role;
select teste.ok('saída por inatividade: valor gravado', (select sessao_inatividade_min = 30 from public.empresas where id = :'emp'));

-- Excluir empresa cliente (fornecedor). Fica no FIM: apaga a Loja A inteira.
insert into storage.objects (bucket_id, name) values ('midias', :'emp' || '/teste/arquivo.jpg');
select vault.create_secret('segredo-de-teste', 'teste_excluir_empresa') as vault_extra \gset
insert into public.canais_segredos (canal_id, token_vault_id)
select c.id, :'vault_extra'::uuid from public.canais c
 where c.empresa_id = :'emp' and not exists (select 1 from public.canais_segredos s where s.canal_id = c.id) limit 1;
create temp table exc_antes as
  select (select array_agg(supabase_auth_id) from public.usuarios where empresa_id = :'emp') as auth_a,
         (select array_agg(s.token_vault_id) from public.canais_segredos s join public.canais c on c.id = s.canal_id where c.empresa_id = :'emp') as vault_a,
         (select count(*) from public.usuarios u join public.empresas e on e.id = u.empresa_id where e.id <> :'emp') as usuarios_outras,
         (select count(*) from public.atendimentos where empresa_id = :'emp') as atend_a;
grant select on exc_antes to authenticated;
insert into privado.fornecedores (auth_user_id) values (teste.uid('bruno@loja-b.com')::uuid) on conflict do nothing;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('excluir empresa: só empresa suspensa',
  format($$select public.fornecedor_excluir_empresa(%L, 'Loja A')$$, :'emp'), 'Suspenda');
reset role;
update public.empresas set ativa = false where id = :'emp';
set role authenticated;
select teste.falha('excluir empresa: o nome digitado tem de ser igual',
  format($$select public.fornecedor_excluir_empresa(%L, 'Loja')$$, :'emp'), 'Digite o nome');
select teste.falha('excluir empresa: nunca a própria',
  $$select public.fornecedor_excluir_empresa(privado.fn_empresa_atual(), 'x')$$, 'empresa em que trabalha');
select public.fornecedor_excluir_empresa(:'emp', '  loja a ') as exc \gset
reset role;
select teste.ok('excluir empresa: resumo com números, sem dados de pacientes',
  (:'exc'::jsonb ->> 'nome') = 'Loja A' and (:'exc'::jsonb ->> 'atendimentos')::int = (select atend_a from exc_antes)
  and (:'exc'::jsonb ->> 'arquivos')::int >= 1);
select teste.ok('excluir empresa: nenhuma linha de nenhuma tabela da empresa sobra (exceto a fila de arquivos)',
  not exists (
    with lista as materialized (
      select c.table_schema as s, c.table_name as t from information_schema.columns c
        join information_schema.tables tb using (table_schema, table_name)
       where c.column_name = 'empresa_id' and tb.table_type = 'BASE TABLE' and c.table_schema in ('public', 'privado')
         and c.table_name not in ('midias_remover', 'fornecedor_registros'))
    select 1 from lista
     where (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I where empresa_id = %L', s, t, :'emp'), false, true, '')))[1]::text::int > 0)
  and not exists (select 1 from public.empresas where id = :'emp'));
select teste.ok('excluir empresa: contas de login e tokens do Vault apagados',
  not exists (select 1 from auth.users where id = any ((select auth_a from exc_antes)::uuid[]))
  and not exists (select 1 from vault.secrets where id = any ((select vault_a from exc_antes)::uuid[])));
select teste.ok('excluir empresa: arquivos na fila do backend e outras empresas intactas',
  exists (select 1 from public.midias_remover where caminho = :'emp' || '/teste/arquivo.jpg')
  and (select count(*) from public.usuarios u where u.empresa_id <> :'emp') = (select usuarios_outras from exc_antes));
select teste.ok('excluir empresa: fica no registro do fornecedor',
  exists (select 1 from privado.fornecedor_registros where acao = 'excluiu_empresa' and detalhe ->> 'empresa_id' = :'emp'));

\o
\pset footer off
select case when ok then '✅' else '❌' end as " ", nome as teste,
       case when ok then '' else coalesce(detalhe, '') end as detalhe
from teste.resultados order by n;
select count(*) filter (where ok) || ' de ' || count(*) || ' testes de integração passaram' as resumo from teste.resultados;
do $$ begin
  if exists (select 1 from teste.resultados where not ok) then raise exception 'HÁ TESTES FALHANDO'; end if;
end $$;
