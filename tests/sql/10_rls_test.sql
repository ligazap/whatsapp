-- =============================================================================
--  LigaZap — testes de segurança (RLS, grants, RPCs) num Postgres local.
--  Rode com: tests/sql/run.sh   (cria um banco descartável, aplica o stub,
--  o schema, o seed e este arquivo). Cada verificação grava em teste.resultados.
-- =============================================================================
\set ON_ERROR_STOP 1
\o /dev/null
set client_min_messages = warning;

-- Os testes antigos enviam modelos sem janela de 24 h aberta: aqui o modo sem custo começa desligado
-- (em produção o padrão é ligado). Os testes do modo ligam a chave quando precisam.
alter table public.empresas alter column modo_sem_custo set default false;
update public.empresas set modo_sem_custo = false;

create schema teste;
grant usage on schema teste to public;
create table teste.resultados (n serial primary key, nome text, ok boolean, detalhe text);
grant insert, select on teste.resultados to public;
grant usage on sequence teste.resultados_n_seq to public;

-- id do auth.users a partir do e-mail
create function teste.uid(p_email text) returns text language sql security definer as
$$ select id::text from auth.users where email = p_email $$;
grant execute on function teste.uid(text) to public;

create function teste.ok(p_nome text, p_cond boolean, p_detalhe text default null) returns void
language sql as $$ insert into teste.resultados (nome, ok, detalhe) values (p_nome, coalesce(p_cond, false), p_detalhe) $$;
grant execute on function teste.ok(text, boolean, text) to public;

-- Espera que o comando FALHE com uma mensagem contendo p_trecho
create function teste.falha(p_nome text, p_sql text, p_trecho text) returns void
language plpgsql as $$
begin
  execute p_sql;
  perform teste.ok(p_nome, false, 'executou sem erro');
exception when others then
  perform teste.ok(p_nome, position(lower(p_trecho) in lower(sqlerrm)) > 0, sqlerrm);
end $$;
grant execute on function teste.falha(text, text, text) to public;

-- Espera que o comando FUNCIONE
create function teste.passa(p_nome text, p_sql text) returns void
language plpgsql as $$
begin
  execute p_sql;
  perform teste.ok(p_nome, true);
exception when others then
  perform teste.ok(p_nome, false, sqlerrm);
end $$;
grant execute on function teste.passa(text, text) to public;

-- -----------------------------------------------------------------------------
-- Cadastros
-- -----------------------------------------------------------------------------
select teste.falha('cadastro sem convite é recusado (LigaZap é vendido por licença)',
  $$insert into auth.users (email, raw_user_meta_data) values ('curioso@x.com', '{"nome":"Curioso","empresa":"Minha Empresa"}')$$,
  'SO_CONVITE');
select privado.fn_criar_empresa_cliente('Loja A', 'ana@loja-a.com') as token_ana \gset
select privado.fn_criar_empresa_cliente('Loja B', 'bruno@loja-b.com') as token_bruno \gset
insert into auth.users (email, raw_user_meta_data) values
  ('ana@loja-a.com', jsonb_build_object('nome', 'Ana Admin', 'convite', :'token_ana')),
  ('bruno@loja-b.com', jsonb_build_object('nome', 'Bruno B', 'convite', :'token_bruno'));

select teste.ok('empresa criada pelo fornecedor; o primeiro acesso entra como admin',
  (select count(distinct empresa_id) = 2 and bool_and(funcao = 'admin') from public.usuarios));
select teste.ok('nome da empresa vem do cadastro',
  exists (select 1 from public.empresas where nome = 'Loja A'));

\i sql/seed.sql

-- Admin A convida a atendente Bia
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.criar_convite('bia@loja-a.com', 'atendente') as token_bia \gset
select public.criar_convite('sergio@loja-a.com', 'supervisor') as token_sergio \gset
select teste.falha('convite para e-mail que já tem conta é recusado',
  $$select public.criar_convite('bruno@loja-b.com')$$, 'já possui uma conta');
reset role;

select teste.falha('convite com e-mail diferente do convidado é recusado',
  format($$insert into auth.users (email, raw_user_meta_data) values ('intruso@x.com', '{"convite":"%s"}')$$, :'token_bia'),
  'CONVITE_INVALIDO');
select teste.falha('convite com token falso é recusado',
  $$insert into auth.users (email, raw_user_meta_data) values ('bia@loja-a.com', '{"convite":"abc"}')$$,
  'CONVITE_INVALIDO');

insert into auth.users (email, raw_user_meta_data)
values ('bia@loja-a.com', jsonb_build_object('nome', 'Bia Atendente', 'convite', :'token_bia')),
       ('sergio@loja-a.com', jsonb_build_object('nome', 'Sérgio Sup', 'convite', :'token_sergio'));

select teste.ok('convite válido entra na empresa certa com a função certa',
  (select u.funcao = 'atendente' and u.empresa_id = (select empresa_id from public.usuarios where email = 'ana@loja-a.com')
   from public.usuarios u where email = 'bia@loja-a.com'));
select teste.falha('convite não pode ser reutilizado',
  format($$insert into auth.users (email, raw_user_meta_data) values ('bia@loja-a.com', '{"convite":"%s"}')$$, :'token_bia'),
  'CONVITE_INVALIDO');

-- -----------------------------------------------------------------------------
-- Visitante anônimo
-- -----------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '', false);
set role anon;
select teste.falha('anon não lê atendimentos', 'select * from public.atendimentos', 'permission denied');
select teste.falha('anon não lê contatos', 'select * from public.contatos', 'permission denied');
select teste.falha('anon não executa funções auxiliares',
  $$select privado.fn_pode_ver_atendimento(gen_random_uuid())$$, 'permission denied');
select teste.falha('anon não chama RPCs', $$select public.criar_convite('x@x.com')$$, 'permission denied');
reset role;

-- -----------------------------------------------------------------------------
-- Atendente Bia (sem departamentos vinculados)
-- -----------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', teste.uid('bia@loja-a.com'), false);
set role authenticated;

select teste.ok('atendente vê só a fila geral (sem departamento)',
  (select count(*) = 1 and bool_and(status = 'pendente' and departamento_id is null) from public.atendimentos),
  (select count(*)::text from public.atendimentos));
select teste.ok('atendente não vê contatos de outra empresa',
  not exists (select 1 from public.contatos c join public.empresas e on e.id = c.empresa_id where e.nome = 'Loja B')
  and (select count(*) from public.empresas) = 1);
select teste.ok('atendente não vê usuários de outra empresa',
  not exists (select 1 from public.usuarios where email = 'bruno@loja-b.com'));

select teste.falha('atendente não altera o telefone de um contato',
  $$update public.contatos set numero_telefone = '11999999999'$$, 'permission denied');
select teste.passa('atendente edita nome/e-mail/observações do contato',
  $$update public.contatos set observacoes = 'ok' where nome = 'Juliana Castro'$$);
select teste.falha('atendente não altera atendimentos diretamente',
  $$update public.atendimentos set usuario_id = null$$, 'permission denied');
select teste.falha('atendente não cria atendimentos diretamente',
  $$insert into public.atendimentos (contato_id, canal_id) select contato_id, canal_id from public.atendimentos limit 1$$,
  'permission denied');
select teste.falha('atendente não lê tokens da Meta',
  'select * from public.canais_segredos', 'permission denied');
select teste.falha('atendente não se promove a admin',
  $$update public.usuarios set funcao = 'admin' where email = 'bia@loja-a.com'$$, 'Apenas administradores');
select teste.falha('atendente não convida pessoas',
  $$select public.criar_convite('novo@loja-a.com')$$, 'Apenas administradores');

select id as fila_geral from public.atendimentos limit 1 \gset
select teste.falha('atendente não responde ticket da fila sem assumir',
  format($$insert into public.mensagens (atendimento_id, conteudo) values (%L, 'oi')$$, :'fila_geral'),
  'row-level security');
select teste.falha('atendente não forja remetente nem status',
  format($$insert into public.mensagens (atendimento_id, conteudo, remetente_nome, status_leitura) values (%L, 'oi', 'Ana Admin', 'lida')$$, :'fila_geral'),
  'permission denied');
select teste.falha('atendente não altera status de mensagens',
  $$update public.mensagens set status_leitura = 'lida'$$, 'permission denied');

select teste.passa('atendente assume ticket da fila', format('select public.assumir_atendimento(%L)', :'fila_geral'));
select teste.falha('assumir duas vezes é recusado',
  format('select public.assumir_atendimento(%L)', :'fila_geral'), 'antes de você');
select teste.passa('atendente responde ticket assumido',
  format($$insert into public.mensagens (atendimento_id, conteudo) values (%L, '  Olá, tudo bem?  ')$$, :'fila_geral'));
select teste.ok('servidor define remetente, status e apara o texto',
  exists (select 1 from public.mensagens
          where atendimento_id = :'fila_geral' and remetente_tipo = 'atendente'
            and remetente_nome = 'Bia Atendente' and status_leitura = 'pendente' and conteudo = 'Olá, tudo bem?'));
select teste.ok('histórico registra quem assumiu',
  exists (select 1 from public.mensagens where atendimento_id = :'fila_geral'
          and remetente_tipo = 'sistema' and conteudo = 'Bia Atendente assumiu o atendimento'));
select teste.falha('mensagem vazia é recusada',
  format($$insert into public.mensagens (atendimento_id, conteudo) values (%L, '   ')$$, :'fila_geral'), 'entre 1 e 4096');

select teste.passa('responsável marca como lido', format('select public.marcar_como_lido(%L)', :'fila_geral'));
select teste.ok('contador de não lidas zerado',
  (select nao_lidas = 0 from public.atendimentos where id = :'fila_geral'));

select teste.passa('atendente transfere o próprio ticket para a fila do Suporte',
  format($$select public.transferir_atendimento(%L, (select id from public.departamentos where nome = 'Suporte'), null)$$, :'fila_geral'));
select teste.ok('após transferir para fila de outro departamento, atendente deixa de ver',
  not exists (select 1 from public.atendimentos where id = :'fila_geral'));
reset role;

-- -----------------------------------------------------------------------------
-- Supervisor Sérgio: vê tudo da empresa, nada da outra
-- -----------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('supervisor vê todos os atendimentos da empresa',
  (select count(*) = 7 from public.atendimentos), (select count(*)::text from public.atendimentos));
select teste.falha('supervisor não cria canais (só admin)',
  $$insert into public.canais (nome, numero_whatsapp) values ('Hack', '0')$$, 'row-level security');
update public.usuarios set funcao = 'admin' where email = 'bia@loja-a.com';
select teste.ok('supervisor não muda função de ninguém (0 linhas afetadas)',
  (select funcao = 'atendente' from public.usuarios where email = 'bia@loja-a.com'));
reset role;

-- -----------------------------------------------------------------------------
-- Admin da empresa B tentando acessar a empresa A
-- -----------------------------------------------------------------------------
select id as ticket_a from public.atendimentos a
where a.empresa_id = (select empresa_id from public.usuarios where email = 'ana@loja-a.com') and status = 'pendente' limit 1 \gset
select id as canal_a from public.canais limit 1 \gset

select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('admin de outra empresa não vê nenhum atendimento de A',
  (select count(*) = 0 from public.atendimentos));
select teste.falha('admin de outra empresa não assume ticket de A',
  format('select public.assumir_atendimento(%L)', :'ticket_a'), 'não encontrado');
select teste.falha('admin de outra empresa não transfere ticket de A',
  format('select public.transferir_atendimento(%L, null, null)', :'ticket_a'), 'não encontrado');
select teste.falha('admin de outra empresa não usa canal de A',
  format($$select public.criar_atendimento('55', '85900000001', %L, null, 'oi')$$, :'canal_a'), 'Canal inválido');
select teste.falha('admin de outra empresa não grava token em canal de A',
  format($$select public.definir_token_canal(%L, 'EAAGxxxxxxxxxxxxxxxxxxxxxxxx')$$, :'canal_a'), 'Canal inválido');
select teste.passa('admin B cria canal na própria empresa (empresa forçada pelo servidor)',
  format($$insert into public.canais (nome, numero_whatsapp, phone_number_id_meta) values ('Canal B', '+55 11 4000-0000', 'PNID_B')$$));
select teste.ok('canal criado ficou na empresa B',
  (select e.nome = 'Loja B' from public.canais c join public.empresas e on e.id = c.empresa_id where c.nome = 'Canal B'));
reset role;

-- Modelos aprovados (a conversa iniciada pela equipe sempre começa com um)
select empresa_id as emp_a from public.usuarios where email = 'ana@loja-a.com' \gset
insert into public.modelos_mensagem (empresa_id, canal_id, meta_id, nome, idioma, categoria, status, corpo, qtd_parametros, suportado)
values (:'emp_a', :'canal_a', 'm1', 'boas_vindas', 'pt_BR', 'UTILITY', 'APPROVED', 'Olá {{1}}, seu pedido {{2}} chegou!', 2, true),
       (:'emp_a', :'canal_a', 'm2', 'pendente_aprovacao', 'pt_BR', 'UTILITY', 'PENDING', 'Oi', 0, true),
       (:'emp_a', :'canal_a', 'm3', 'com_imagem', 'pt_BR', 'MARKETING', 'APPROVED', 'Promo', 0, false);
select id as mod_ok from public.modelos_mensagem where nome = 'boas_vindas' \gset
select id as mod_pend from public.modelos_mensagem where nome = 'pendente_aprovacao' \gset
select id as mod_img from public.modelos_mensagem where nome = 'com_imagem' \gset

-- -----------------------------------------------------------------------------
-- Admin A: fluxo completo de criar / encerrar / reabrir
-- -----------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select (public.criar_atendimento('55', '(85) 98000-0099', :'canal_a',
        (select id from public.departamentos where nome = 'Comercial'), null, :'mod_ok', array['Ana', '#1']) ->> 'id') as novo \gset
select teste.ok('criar_atendimento cria contato, ticket ativo e mensagem pendente',
  exists (select 1 from public.atendimentos a join public.contatos c on c.id = a.contato_id
          where a.id = :'novo' and a.status = 'ativo' and c.numero_telefone = '85980000099')
  and exists (select 1 from public.mensagens where atendimento_id = :'novo' and status_leitura = 'pendente'));
select teste.ok('segunda chamada reaproveita o mesmo ticket',
  (public.criar_atendimento('55', '85980000099', :'canal_a', null, null, :'mod_ok', array['Ana', '#2']) ->> 'existente')::boolean);
select teste.ok('número sem o nono dígito acha o mesmo contato',
  (public.criar_atendimento('55', '8580000099', :'canal_a', null, null, :'mod_ok', array['Ana', '#3']) ->> 'id') = :'novo');
select teste.falha('equipe não inicia conversa com texto livre (só com modelo aprovado)',
  format($$select public.criar_atendimento('55', '85980000125', %L, null, 'Olá, tudo bem?')$$, :'canal_a'), 'modelo aprovado');
select teste.passa('admin encerra', format('select public.encerrar_atendimento(%L)', :'novo'));
select teste.passa('admin reabre', format('select public.reabrir_atendimento(%L)', :'novo'));
select teste.falha('admin não rebaixa a si mesmo',
  $$update public.usuarios set funcao = 'atendente' where email = 'ana@loja-a.com'$$, 'própria função');
select teste.passa('admin desativa a atendente',
  $$update public.usuarios set ativo = false where email = 'bia@loja-a.com'$$);
reset role;

select set_config('request.jwt.claim.sub', teste.uid('bia@loja-a.com'), false);
set role authenticated;
select teste.ok('usuário desativado perde todo o acesso',
  (select count(*) = 0 from public.atendimentos) and (select count(*) = 0 from public.contatos));
reset role;

-- -----------------------------------------------------------------------------
-- Backend (service_role): mensagem do cliente herda a empresa do ticket
-- -----------------------------------------------------------------------------
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'novo', 'cliente', 'Cliente', 'Recebido!', 'entregue', 'wamid.TESTE1');
select teste.ok('backend grava mensagem do cliente com empresa correta e incrementa não lidas',
  (select m.empresa_id = a.empresa_id and a.nao_lidas = 1
   from public.mensagens m join public.atendimentos a on a.id = m.atendimento_id
   where m.wa_message_id = 'wamid.TESTE1'));
reset role;

-- -----------------------------------------------------------------------------
-- Sinais de mudança (fila em tempo real) e presença
-- -----------------------------------------------------------------------------
select teste.ok('assumir/transferir gera sinal com o status atual',
  (select status = 'pendente' from public.atendimentos_sinais where atendimento_id = :'fila_geral'));
select alterado_em as sinal_antes from public.atendimentos_sinais where atendimento_id = :'novo' \gset
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'novo', 'cliente', 'Cliente', 'Mais uma', 'entregue', 'wamid.TESTE2');
reset role;
select teste.ok('mensagem nova não gera sinal (evita recarga da equipe a cada mensagem)',
  (select alterado_em = :'sinal_antes'::timestamptz from public.atendimentos_sinais where atendimento_id = :'novo'));

select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('equipe vê sinais da própria empresa',
  (select count(*) > 0 and bool_and(empresa_id = privado.fn_empresa_atual()) from public.atendimentos_sinais));
select teste.falha('front não grava sinais',
  $$insert into public.atendimentos_sinais (atendimento_id, empresa_id, status) values (gen_random_uuid(), gen_random_uuid(), 'ativo')$$,
  'permission denied');
select teste.passa('registrar_presenca funciona', 'select public.registrar_presenca()');
select teste.ok('presença grava o batimento na tabela própria (fora do tempo real)',
  (select p.visto_em > now() - interval '1 minute' from public.presencas p join public.usuarios u on u.id = p.usuario_id where u.email = 'sergio@loja-a.com'));
select teste.falha('front não forja a presença diretamente',
  $$update public.presencas set visto_em = now() + interval '1 day'$$, 'permission denied');
reset role;

select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê sinais de A',
  not exists (select 1 from public.atendimentos_sinais s join public.empresas e on e.id = s.empresa_id where e.nome = 'Loja A'));
reset role;

-- -----------------------------------------------------------------------------
-- Modelos de mensagem (templates) e janela de 24 h
-- -----------------------------------------------------------------------------

select teste.ok('mensagem do cliente registra a abertura da janela de 24 h',
  (select ultima_msg_cliente_em is not null from public.atendimentos where id = :'novo'));

select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('equipe vê os modelos da própria empresa', (select count(*) = 3 from public.modelos_mensagem));
select teste.falha('front não grava modelos',
  $$insert into public.modelos_mensagem (empresa_id, canal_id, meta_id, nome, idioma, status) select empresa_id, canal_id, 'x', 'x', 'pt_BR', 'APPROVED' from public.modelos_mensagem limit 1$$,
  'permission denied');
select teste.passa('enviar_modelo com variáveis',
  format($$select public.enviar_modelo(%L, %L, array['Maria', '#123'])$$, :'novo', :'mod_ok'));
select teste.ok('modelo vira mensagem pendente com o texto montado',
  exists (select 1 from public.mensagens where atendimento_id = :'novo' and tipo = 'template'
          and status_leitura = 'pendente' and conteudo = 'Olá Maria, seu pedido #123 chegou!'
          and modelo_id = :'mod_ok' and modelo_parametros = '["Maria", "#123"]'::jsonb and remetente_nome = 'Ana Admin'));
select teste.falha('modelo não aprovado é recusado',
  format($$select public.enviar_modelo(%L, %L)$$, :'novo', :'mod_pend'), 'não está aprovado');
select teste.falha('modelo com recurso não suportado é recusado',
  format($$select public.enviar_modelo(%L, %L)$$, :'novo', :'mod_img'), 'ainda não envia');
select teste.falha('número errado de variáveis é recusado',
  format($$select public.enviar_modelo(%L, %L, array['Maria'])$$, :'novo', :'mod_ok'), 'precisa de 2');
select teste.falha('variável vazia é recusada',
  format($$select public.enviar_modelo(%L, %L, array['Maria', '  '])$$, :'novo', :'mod_ok'), 'Preencha a variável {{2}}');
select (public.criar_atendimento('55', '85980000123', :'canal_a', null, null, :'mod_ok', array['João', '#9']) ->> 'existente') as existente_novo \gset
select teste.ok('novo atendimento já começa com um modelo',
  :'existente_novo' = 'false'
  and exists (select 1 from public.mensagens m join public.atendimentos a on a.id = m.atendimento_id
              join public.contatos c on c.id = a.contato_id
              where c.numero_telefone = '85980000123' and m.tipo = 'template' and m.conteudo = 'Olá João, seu pedido #9 chegou!'));
select teste.falha('novo atendimento sem modelo é recusado',
  format($$select public.criar_atendimento('55', '85980000124', %L, null, null)$$, :'canal_a'), 'modelo aprovado');
reset role;

select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê os modelos de A', (select count(*) = 0 from public.modelos_mensagem));
select teste.falha('outra empresa não usa modelo de A',
  format($$select public.enviar_modelo(%L, %L, array['x', 'y'])$$, :'novo', :'mod_ok'), 'não pode responder');
reset role;

-- -----------------------------------------------------------------------------
-- Respostas rápidas, notas internas, saudação automática e cronômetro
-- -----------------------------------------------------------------------------
select teste.ok('ticket ativo guarda quando foi assumido',
  (select assumido_em is not null from public.atendimentos where id = :'novo'));

select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('admin cria resposta rápida', $$insert into public.respostas_rapidas (atalho, conteudo) values ('ola', 'Olá! Como posso ajudar?')$$);
select teste.falha('atalho inválido é recusado', $$insert into public.respostas_rapidas (atalho, conteudo) values ('Com Espaço', 'x')$$, 'check');
select teste.passa('admin liga a saudação automática',
  $$update public.empresas set saudacao_automatica = 'Olá {{cliente}}, meu nome é {{atendente}}. Como posso ajudar?' where id = privado.fn_empresa_atual()$$);
select teste.falha('nota não aceita autor forjado', format($$insert into public.anotacoes (atendimento_id, texto, autor_nome) values (%L, 'x', 'Forjado')$$, :'novo'), 'permission denied');
select teste.passa('nota interna no próprio ticket', format($$insert into public.anotacoes (atendimento_id, texto) values (%L, '  Cliente prefere contato à tarde  ')$$, :'novo'));
select teste.ok('nota com autor definido pelo servidor e texto aparado',
  exists (select 1 from public.anotacoes where atendimento_id = :'novo' and autor_nome = 'Ana Admin' and texto = 'Cliente prefere contato à tarde'));
reset role;

select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('supervisor (gestor) vê respostas e notas', (select count(*) = 1 from public.respostas_rapidas) and (select count(*) >= 1 from public.anotacoes));
select teste.passa('supervisor edita resposta rápida', $$update public.respostas_rapidas set conteudo = 'Olá! Em que posso ajudar?' where atalho = 'ola'$$);
select teste.falha('supervisor não muda a saudação (só admin)',
  $$update public.empresas set saudacao_automatica = 'x' where id = privado.fn_empresa_atual() returning 1$$, '___');
reset role;
delete from teste.resultados where nome = 'supervisor não muda a saudação (só admin)';
select teste.ok('supervisor não muda a saudação (só admin)',
  (select saudacao_automatica like 'Olá {{cliente}}%' from public.empresas where nome = 'Loja A'));

select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê respostas nem notas de A',
  (select count(*) = 0 from public.respostas_rapidas) and (select count(*) = 0 from public.anotacoes));
select teste.falha('outra empresa não anota em ticket de A',
  format($$insert into public.anotacoes (atendimento_id, texto) values (%L, 'x')$$, :'novo'), 'inexistente');
reset role;

-- Saudação: ticket na fila com mensagem recente do cliente; Sérgio assume
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp_a', 'Carla Souza', '55', '85980000555');
insert into public.atendimentos (empresa_id, contato_id, canal_id, status)
select :'emp_a', id, :'canal_a', 'pendente' from public.contatos where numero_telefone = '85980000555' returning id as fila_saud \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'fila_saud', 'cliente', 'Carla', 'Oi', 'entregue', 'wamid.SAUD1');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select public.assumir_atendimento(:'fila_saud');
reset role;
select teste.ok('saudação automática enviada ao assumir, com variáveis preenchidas',
  exists (select 1 from public.mensagens where atendimento_id = :'fila_saud' and remetente_nome = 'Automático'
          and status_leitura = 'pendente' and conteudo = 'Olá Carla, meu nome é Sérgio Sup. Como posso ajudar?'));
update public.atendimentos set ultima_msg_cliente_em = now() - interval '2 days', status = 'pendente', usuario_id = null where id = :'fila_saud';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select public.assumir_atendimento(:'fila_saud');
reset role;
select teste.ok('sem saudação quando a janela de 24 h está fechada',
  (select count(*) = 1 from public.mensagens where atendimento_id = :'fila_saud' and remetente_nome = 'Automático'));

-- -----------------------------------------------------------------------------
-- TME, etiquetas e recebimento por equipe
-- -----------------------------------------------------------------------------
select teste.ok('primeiro atendimento registrado (base do TME)',
  (select primeiro_atendimento_em is not null and primeiro_atendimento_em >= criado_em from public.atendimentos where id = :'fila_saud'));

select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('admin cria etiqueta', $$insert into public.etiquetas (nome, cor_identificacao) values ('VIP', '#f5a623')$$);
select id as etq from public.etiquetas where nome = 'VIP' \gset
select id as ct_carla from public.contatos where numero_telefone = '85980000555' \gset
reset role;

select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.passa('equipe marca contato com etiqueta', format($$insert into public.contato_etiquetas (contato_id, etiqueta_id) values (%L, %L)$$, :'ct_carla', :'etq'));
select teste.ok('etiqueta do contato fica na empresa certa',
  (select count(*) = 1 from public.contato_etiquetas where contato_id = :'ct_carla'));
select teste.passa('equipe desmarca etiqueta', format($$delete from public.contato_etiquetas where contato_id = %L and etiqueta_id = %L$$, :'ct_carla', :'etq'));
select teste.falha('Sérgio não liga equipe da qual não faz parte',
  format($$select public.definir_recebimento_equipe(%L, false)$$, (select id from public.departamentos where nome = 'Suporte' and empresa_id = :'emp_a')), 'não faz parte');
reset role;

select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê etiquetas de A', (select count(*) = 0 from public.etiquetas));
select teste.falha('outra empresa não etiqueta contato de A',
  format($$insert into public.contato_etiquetas (contato_id, etiqueta_id) values (%L, %L)$$, :'ct_carla', :'etq'), 'violates');
reset role;

-- Perfil do agente e respostas em grupos
select funcao as funcao_sergio0 from public.usuarios where email = 'sergio@loja-a.com' \gset
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
set role authenticated;
select teste.passa('atendente define o próprio codinome e ramal', $$update public.usuarios set codinome = 'Sérgio', ramal = '2041' where email = 'sergio@loja-a.com'$$);
select teste.falha('ramal só com números', $$update public.usuarios set ramal = '20a' where email = 'sergio@loja-a.com'$$, 'check');
update public.usuarios set codinome = 'Hackeado' where email = 'ana@loja-a.com';
reset role;
update public.usuarios set funcao = :'funcao_sergio0' where email = 'sergio@loja-a.com';
select teste.ok('atendente não muda o codinome de outra pessoa',
  (select codinome is null from public.usuarios where email = 'ana@loja-a.com'));
select teste.ok('codinome e ramal gravados', (select codinome = 'Sérgio' and ramal = '2041' from public.usuarios where email = 'sergio@loja-a.com'));
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor cria resposta rápida num grupo', $$insert into public.respostas_rapidas (atalho, conteudo, grupo) values ('preparo', 'Jejum de 8 horas.', 'Exames')$$);
select teste.passa('gestor liga a assinatura das mensagens', format($$update public.empresas set assinar_mensagens = true where id = %L$$, :'emp_a'));
reset role;
select teste.ok('resposta ficou no grupo', (select grupo = 'Exames' from public.respostas_rapidas where atalho = 'preparo' and empresa_id = :'emp_a'));
update public.empresas set assinar_mensagens = false where id = :'emp_a';

-- Grupos de contatos e vínculos
select id as ct_outro from public.contatos where empresa_id = :'emp_a' and id <> :'ct_carla' order by id limit 1 \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor cria grupo de contatos', $$insert into public.grupos_contatos (nome) values ('Pacientes em tratamento')$$);
select id as grp from public.grupos_contatos where nome = 'Pacientes em tratamento' \gset
reset role;
select funcao as funcao_sergio from public.usuarios where email = 'sergio@loja-a.com' \gset
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
set role authenticated;
select teste.falha('atendente não cria grupo', $$insert into public.grupos_contatos (nome) values ('Meu grupo')$$, 'row-level security');
select teste.passa('atendente inclui contato no grupo', format($$insert into public.grupo_contato_membros (grupo_id, contato_id) values (%L, %L)$$, :'grp', :'ct_carla'));
select teste.ok('membro do grupo fica na empresa do grupo',
  (select empresa_id = :'emp_a'::uuid from public.grupo_contato_membros where contato_id = :'ct_carla'));
delete from public.grupos_contatos where id = :'grp';
select teste.ok('atendente não apaga grupo', exists (select 1 from public.grupos_contatos where id = :'grp'));
select teste.passa('atendente vincula dois contatos', format($$insert into public.contato_vinculos (contato_id, vinculado_id, relacao) values (%L, %L, 'Responsável')$$,
  least(:'ct_carla'::uuid, :'ct_outro'::uuid), greatest(:'ct_carla'::uuid, :'ct_outro'::uuid)));
select teste.falha('vínculo repetido na ordem inversa é recusado', format($$insert into public.contato_vinculos (contato_id, vinculado_id) values (%L, %L)$$,
  greatest(:'ct_carla'::uuid, :'ct_outro'::uuid), least(:'ct_carla'::uuid, :'ct_outro'::uuid)), 'check');
select teste.falha('atendente não muda a empresa do vínculo', $$update public.contato_vinculos set empresa_id = gen_random_uuid()$$, 'permission denied');
reset role;
update public.usuarios set funcao = :'funcao_sergio' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê grupos, membros nem vínculos de A',
  (select count(*) = 0 from public.grupos_contatos) and (select count(*) = 0 from public.grupo_contato_membros)
  and (select count(*) = 0 from public.contato_vinculos));
select teste.falha('outra empresa não põe contato de A no próprio grupo', format($$insert into public.grupo_contato_membros (grupo_id, contato_id) values (%L, %L)$$, :'grp', :'ct_carla'), 'violates');
select teste.falha('outra empresa não vincula contatos de A', format($$insert into public.contato_vinculos (contato_id, vinculado_id) values (%L, %L)$$,
  least(:'ct_carla'::uuid, :'ct_outro'::uuid), greatest(:'ct_carla'::uuid, :'ct_outro'::uuid)), 'violates');
reset role;

-- Atendente que desliga a equipe deixa de ver a fila dela
insert into public.usuario_departamentos (empresa_id, usuario_id, departamento_id)
select :'emp_a', u.id, d.id from public.usuarios u, public.departamentos d
where u.email = 'sergio@loja-a.com' and d.nome = 'Comercial' and d.empresa_id = :'emp_a';
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select count(*) as fila_com from public.atendimentos where status = 'pendente' and departamento_id = (select id from public.departamentos where nome = 'Comercial' and empresa_id = :'emp_a') \gset
select public.definir_recebimento_equipe((select id from public.departamentos where nome = 'Comercial' and empresa_id = :'emp_a'), false);
select teste.ok('com a equipe desligada, a fila dela some',
  :fila_com > 0 and (select count(*) = 0 from public.atendimentos where status = 'pendente'
                     and departamento_id = (select id from public.departamentos where nome = 'Comercial' and empresa_id = :'emp_a')));
reset role;
update public.usuarios set funcao = 'supervisor' where email = 'sergio@loja-a.com';

-- Janela de 24 h para o "Iniciar conversa"
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('janela_contato informa a última mensagem do cliente no canal',
  public.janela_contato('55', '(85) 98000-0099', :'canal_a') is not null);
select teste.ok('janela_contato de número sem conversa é vazia',
  public.janela_contato('55', '85911112222', :'canal_a') is null);
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não descobre a janela de contato de A',
  public.janela_contato('55', '85980000099', :'canal_a') is null);
reset role;

-- -----------------------------------------------------------------------------
-- Fila de espera com posição, tabulação e pausas
-- -----------------------------------------------------------------------------
update public.empresas set fila_mensagem = 'Olá! Você é o número {{posicao}} na fila de espera.', fila_intervalo_min = 10 where id = :'emp_a';
select id as dep_fin from public.departamentos where nome = 'Financeiro' and empresa_id = :'emp_a' \gset
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values
  (:'emp_a', 'Fila Um', '55', '85980000701'), (:'emp_a', 'Fila Dois', '55', '85980000702');
insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, status)
select :'emp_a', id, :'canal_a', :'dep_fin', 'pendente' from public.contatos where numero_telefone = '85980000701' returning id as f1 \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, status)
select :'emp_a', id, :'canal_a', :'dep_fin', 'pendente' from public.contatos where numero_telefone = '85980000702' returning id as f2 \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'f1', 'cliente', 'Fila Um', 'Oi', 'entregue', 'wamid.F1');
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'f2', 'cliente', 'Fila Dois', 'Oi', 'entregue', 'wamid.F2');
reset role;
select teste.ok('cliente que entra na fila recebe a posição na hora',
  exists (select 1 from public.mensagens where atendimento_id = :'f1' and remetente_nome = 'Automático' and conteudo = 'Olá! Você é o número 1 na fila de espera.')
  and exists (select 1 from public.mensagens where atendimento_id = :'f2' and conteudo = 'Olá! Você é o número 2 na fila de espera.'));
select teste.ok('aviso automático não zera o contador de não lidas', (select nao_lidas = 1 from public.atendimentos where id = :'f2'));
select public.processar_fila_espera(); -- avisa também os tickets do seed que estão na fila
select teste.ok('sem mudança de posição, nada é reenviado', public.processar_fila_espera(:'f2') = 0);
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.assumir_atendimento(:'f1');
reset role;
select teste.ok('posição melhorou mas o intervalo mínimo ainda não passou', public.processar_fila_espera(:'f2') = 0);
update public.atendimentos set posicao_avisada_em = now() - interval '11 minutes' where id = :'f2';
select public.processar_fila_espera(:'f2') as enviados_f2 \gset
select teste.ok('após o intervalo, a posição atualizada é enviada',
  :enviados_f2 = 1
  and exists (select 1 from public.mensagens where atendimento_id = :'f2' and conteudo = 'Olá! Você é o número 1 na fila de espera.'));

-- Tabulação
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('admin cadastra motivos', $$insert into public.motivos (tipo, nome, ordem) values ('encerramento', 'Reagendamento', 1), ('encerramento', 'Saber Valores', 2), ('pausa', 'Almoço', 1)$$);
select id as mot_reag from public.motivos where nome = 'Reagendamento' \gset
select id as mot_almoco from public.motivos where nome = 'Almoço' \gset
select teste.falha('com motivos cadastrados, encerrar exige tabulação',
  format('select public.encerrar_atendimento(%L)', :'f1'), 'Escolha o motivo');
select teste.falha('motivo de pausa não serve para encerrar',
  format('select public.encerrar_atendimento(%L, %L)', :'f1', :'mot_almoco'), 'inválido');
select teste.passa('encerrar com motivo', format('select public.encerrar_atendimento(%L, %L)', :'f1', :'mot_reag'));
select teste.ok('motivo gravado no atendimento e no histórico',
  (select motivo_encerramento_id = :'mot_reag' from public.atendimentos where id = :'f1')
  and exists (select 1 from public.mensagens where atendimento_id = :'f1' and conteudo like '%Motivo: Reagendamento'));
-- Pausas
select teste.passa('entrar em pausa com motivo', format('select public.definir_pausa(%L)', :'mot_almoco'));
select teste.ok('pausa registrada', (select not status_online and pausa_motivo = 'Almoço' and pausa_desde is not null from public.usuarios where email = 'ana@loja-a.com'));
select teste.passa('voltar da pausa', 'select public.definir_pausa(null)');
select teste.ok('disponível de novo', (select status_online and pausa_motivo is null from public.usuarios where email = 'ana@loja-a.com'));
select teste.falha('motivo de encerramento não serve para pausa', format('select public.definir_pausa(%L)', :'mot_reag'), 'inválido');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê os motivos de A', (select count(*) = 0 from public.motivos));
select teste.falha('outra empresa não usa motivo de A', format('select public.definir_pausa(%L)', :'mot_almoco'), 'inválido');
reset role;
delete from public.motivos where empresa_id = :'emp_a';

-- -----------------------------------------------------------------------------
-- Variáveis e horário de atendimento
-- -----------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('admin cria variável', $$insert into public.campos_personalizados (rotulo, ordem) values ('Nome do Paciente', 1)$$);
select id as campo_pac from public.campos_personalizados where rotulo = 'Nome do Paciente' \gset
select teste.passa('equipe preenche a variável do atendimento', format($$select public.definir_variavel(%L, %L, '  José da Silva  ')$$, :'novo', :'campo_pac'));
select teste.ok('valor gravado e aparado', (select variaveis ->> :'campo_pac' = 'José da Silva' from public.atendimentos where id = :'novo'));
select teste.passa('valor vazio apaga a variável', format($$select public.definir_variavel(%L, %L, '')$$, :'novo', :'campo_pac'));
select teste.ok('variável apagada', (select not (variaveis ? :'campo_pac') from public.atendimentos where id = :'novo'));
select teste.falha('front não grava variaveis direto', format($$update public.atendimentos set variaveis = '{}' where id = %L$$, :'novo'), 'permission denied');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('outra empresa não preenche variável de A', format($$select public.definir_variavel(%L, %L, 'x')$$, :'novo', :'campo_pac'), 'não encontrado');
reset role;

-- Horário: empresa 07:00–19:30 seg–sex; equipe Financeiro 08:00–12:00 (fuso America/Fortaleza, UTC−3)
update public.empresas set horario_inicio = '07:00', horario_fim = '19:30', dias_semana = '{1,2,3,4,5}',
  mensagem_fora_expediente = 'Nosso horário é das {{inicio}} às {{fim}}. Responderemos assim que possível.' where id = :'emp_a';
update public.departamentos set horario_inicio = '08:00', horario_fim = '12:00' where id = :'dep_fin';
select teste.ok('empresa aberta numa terça às 10h (13h UTC)', privado.fn_em_expediente(:'emp_a', null, '2026-12-01 13:00+00'));
select teste.ok('empresa fechada numa terça às 20h (23h UTC)', not privado.fn_em_expediente(:'emp_a', null, '2026-12-01 23:00+00'));
select teste.ok('empresa fechada no domingo', not privado.fn_em_expediente(:'emp_a', null, '2026-12-06 13:00+00'));
select teste.ok('equipe com horário próprio: fechada às 13h locais', not privado.fn_em_expediente(:'emp_a', :'dep_fin', '2026-12-01 16:00+00'));
select empresa_id as emp_b_id from public.usuarios where email = 'bruno@loja-b.com' \gset
select teste.ok('empresa sem horário configurado está sempre aberta', privado.fn_em_expediente(:'emp_b_id', null, '2026-12-06 03:00+00'));

-- Força "fechado agora" (sem dia útil) e manda mensagem de cliente
update public.empresas set dias_semana = '{}' where id = :'emp_a';
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp_a', 'Noturno', '55', '85980000801');
insert into public.atendimentos (empresa_id, contato_id, canal_id, status)
select :'emp_a', id, :'canal_a', 'pendente' from public.contatos where numero_telefone = '85980000801' returning id as fx \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'fx', 'cliente', 'Noturno', 'Oi', 'entregue', 'wamid.FX1');
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'fx', 'cliente', 'Noturno', 'Alguém?', 'entregue', 'wamid.FX2');
reset role;
select teste.ok('fora do expediente: aviso enviado uma vez, com o horário',
  (select count(*) = 1 from public.mensagens where atendimento_id = :'fx' and remetente_nome = 'Automático'
     and conteudo = 'Nosso horário é das 07:00 às 19:30. Responderemos assim que possível.'));
select teste.ok('fora do expediente: sem mensagem de posição na fila',
  not exists (select 1 from public.mensagens where atendimento_id = :'fx' and conteudo like '%na fila de espera%'));
update public.empresas set dias_semana = '{1,2,3,4,5}', horario_inicio = null, horario_fim = null, mensagem_fora_expediente = null where id = :'emp_a';
update public.departamentos set horario_inicio = null, horario_fim = null where id = :'dep_fin';

-- Transferência com motivo
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('transferir com motivo',
  format($$select public.transferir_atendimento(%L, %L, null, '  Paciente pediu o Financeiro  ')$$, :'novo', :'dep_fin'));
select teste.ok('motivo registrado no histórico do ticket',
  exists (select 1 from public.mensagens where atendimento_id = :'novo' and remetente_tipo = 'sistema'
          and conteudo like '%transferiu para Financeiro · Motivo: Paciente pediu o Financeiro'));
select teste.falha('motivo longo demais é recusado',
  format($$select public.transferir_atendimento(%L, %L, null, %L)$$, :'novo', :'dep_fin', repeat('x', 301)), 'muito longo');
reset role;

-- Resposta com citação
select a.id as tk_resp from public.atendimentos a join public.usuarios u on u.id = a.usuario_id
where u.email = 'ana@loja-a.com' and a.status = 'ativo'
  and exists (select 1 from public.mensagens m where m.atendimento_id = a.id and m.remetente_tipo = 'cliente') limit 1 \gset
select id as msg_citada from public.mensagens where atendimento_id = :'tk_resp' and remetente_tipo = 'cliente' limit 1 \gset
select id as msg_outro from public.mensagens where atendimento_id <> :'tk_resp' limit 1 \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('responder citando mensagem do mesmo atendimento',
  format($$insert into public.mensagens (atendimento_id, conteudo, resposta_a) values (%L, 'Sim, confirmado!', %L)$$, :'tk_resp', :'msg_citada'));
select teste.ok('citação gravada', exists (select 1 from public.mensagens where atendimento_id = :'tk_resp' and resposta_a = :'msg_citada'));
select teste.falha('não cita mensagem de outro atendimento',
  format($$insert into public.mensagens (atendimento_id, conteudo, resposta_a) values (%L, 'x', %L)$$, :'tk_resp', :'msg_outro'), 'citada inválida');
reset role;

-- Avaliação (NPS) ao encerrar
update public.empresas set nps_ativo = true where id = :'emp_a';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
insert into public.motivos (tipo, nome, pesquisa_nps) values ('encerramento', 'Confirmação', true), ('encerramento', 'Atendimento Expirado', false);
select id as m_conf from public.motivos where nome = 'Confirmação' \gset
select id as m_exp from public.motivos where nome = 'Atendimento Expirado' \gset
select public.encerrar_atendimento(:'tk_resp', :'m_conf');
reset role;
select teste.ok('encerrar com motivo que pede pesquisa envia a pergunta NPS',
  (select nps_status = 'aguardando' and nps_enviado_em is not null from public.atendimentos where id = :'tk_resp')
  and exists (select 1 from public.mensagens where atendimento_id = :'tk_resp' and remetente_nome = 'Automático' and conteudo like 'De 0 a 10%'));
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp_a', 'Sem NPS', '55', '85980000901');
insert into public.atendimentos (empresa_id, contato_id, canal_id, status)
select :'emp_a', id, :'canal_a', 'pendente' from public.contatos where numero_telefone = '85980000901' returning id as tk_exp \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'tk_exp', 'cliente', 'Sem NPS', 'Oi', 'entregue', 'wamid.NPS0');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.assumir_atendimento(:'tk_exp');
select public.encerrar_atendimento(:'tk_exp', :'m_exp');
reset role;
select teste.ok('motivo sem pesquisa (ex.: Atendimento Expirado) não envia NPS',
  (select nps_status is null from public.atendimentos where id = :'tk_exp')
  and not exists (select 1 from public.mensagens where atendimento_id = :'tk_exp' and conteudo like 'De 0 a 10%'));
delete from public.motivos where empresa_id = :'emp_a';
update public.empresas set nps_ativo = false where id = :'emp_a';

-- Relatórios (RPC relatorio_atendimentos)
select (now() at time zone 'America/Fortaleza')::date as hoje \gset
select count(*) as total_a from public.atendimentos where empresa_id = :'emp_a'
  and (criado_em at time zone 'America/Fortaleza')::date between :'hoje'::date - 1 and :'hoje'::date + 1 \gset
select id as uid_ana from public.usuarios where email = 'ana@loja-a.com' \gset
select funcao as funcao_sergio1, id as uid_sergio from public.usuarios where email = 'sergio@loja-a.com' \gset
select count(*) as total_sergio from public.atendimentos where usuario_id = :'uid_sergio'
  and (criado_em at time zone 'America/Fortaleza')::date between :'hoje'::date - 1 and :'hoje'::date + 1 \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.relatorio_atendimentos(:'hoje'::date - 1, :'hoje'::date + 1) as rel_ana \gset
select teste.ok('gestor vê o volume da empresa toda no relatório', (:'rel_ana'::jsonb -> 'resumo' ->> 'total')::int = :total_a,
  :'rel_ana'::jsonb ->> 'resumo');
select teste.ok('relatório traz dia, hora, motivos, atendentes e equipes',
  jsonb_array_length(:'rel_ana'::jsonb -> 'por_dia') = 3 and jsonb_array_length(:'rel_ana'::jsonb -> 'por_hora') = 24
  and jsonb_typeof(:'rel_ana'::jsonb -> 'por_motivo') = 'array' and jsonb_array_length(:'rel_ana'::jsonb -> 'por_atendente') >= 1);
select teste.falha('período invertido é recusado', format($$select public.relatorio_atendimentos(%L::date, %L::date - 3)$$, :'hoje', :'hoje'), 'inválido');
select teste.falha('período acima de 1 ano é recusado', format($$select public.relatorio_atendimentos(%L::date - 400, %L::date)$$, :'hoje', :'hoje'), '1 ano');
reset role;
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('atendente vê só os próprios atendimentos, mesmo pedindo os de outra pessoa',
  (public.relatorio_atendimentos(:'hoje'::date - 1, :'hoje'::date + 1, null, :'uid_ana') -> 'resumo' ->> 'total')::int = :total_sergio);
reset role;
update public.usuarios set funcao = :'funcao_sergio1' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não enxerga os números de A',
  (public.relatorio_atendimentos(:'hoje'::date - 1, :'hoje'::date + 1) -> 'resumo' ->> 'total')::int
  = (select count(*) from public.atendimentos)); -- só o que Bruno já pode ver da própria empresa
reset role;
select set_config('request.jwt.claim.sub', '', false);
set role authenticated;
select teste.falha('sem login não há relatório', format($$select public.relatorio_atendimentos(%L::date, %L::date)$$, :'hoje', :'hoje'), '');
reset role;

-- Configurações: canais (WABA e situação do token) e equipe
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('admin informa o WABA do canal', format($$update public.canais set waba_id_meta = '123456789' where id = %L$$, :'canal_a'));
select teste.passa('admin grava o token do canal', format($$select public.definir_token_canal(%L, 'EAAG-token-de-teste-com-mais-de-20')$$, :'canal_a'));
select teste.falha('usuário logado não lê o token (nem pela função do backend)', format($$select public.token_canal(%L)$$, :'canal_a'), 'permission denied');
select teste.falha('usuário logado não cria empresa cliente', $$select privado.fn_criar_empresa_cliente('X', 'x@x.com')$$, 'permission denied');
reset role;
select teste.ok('token vai criptografado para o Vault e não fica em texto na tabela',
  (select token_meta is null and token_vault_id is not null from public.canais_segredos where canal_id = :'canal_a')
  and (select decrypted_secret = 'EAAG-token-de-teste-com-mais-de-20' from vault.decrypted_secrets
       where id = (select token_vault_id from public.canais_segredos where canal_id = :'canal_a')));
set role service_role;
select teste.ok('o backend lê o token pela função', (select public.token_canal(:'canal_a') = 'EAAG-token-de-teste-com-mais-de-20'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('situação do token mostra só a data, para o canal da empresa',
  (select count(*) = 1 and bool_and(token_atualizado_em is not null) from public.situacao_tokens_canais() where canal_id = :'canal_a'));
select teste.ok('a situação do token não traz o valor do token',
  not exists (select 1 from information_schema.routines r join information_schema.parameters p using (specific_name)
              where r.routine_name = 'situacao_tokens_canais' and p.parameter_name ilike '%token_meta%'));
reset role;
select funcao as funcao_sergio2 from public.usuarios where email = 'sergio@loja-a.com' \gset
update public.usuarios set funcao = 'supervisor' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('supervisor não vê a situação dos tokens', $$select * from public.situacao_tokens_canais()$$, 'administradores');
select teste.falha('supervisor não muda função de ninguém', $$update public.usuarios set funcao = 'admin' where email = 'sergio@loja-a.com'$$, 'administradores');
reset role;
update public.usuarios set funcao = :'funcao_sergio2' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê o token de A', not exists (select 1 from public.situacao_tokens_canais() where canal_id = :'canal_a'));
reset role;

-- LGPD: exportar, anonimizar, excluir, prazo de guarda e registros
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone, email) values (:'emp_a', 'Titular Teste', '55', '85980000777', 'titular@x.com')
returning id as ct_lgpd \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp_a', :'ct_lgpd', :'canal_a', 'ativo')
returning id as tk_lgpd \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id, tipo, midia_caminho, midia_mime, midia_nome)
values (:'tk_lgpd', 'cliente', 'Titular Teste', 'Meu exame', 'entregue', 'wamid.LGPD1', 'document', :'emp_a' || '/' || :'tk_lgpd' || '/exame.pdf', 'application/pdf', 'exame.pdf'),
       (:'tk_lgpd', 'cliente', 'Titular Teste', 'Meu CPF é 000', 'entregue', 'wamid.LGPD2', 'text', null, null, null);
reset role;

select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.exportar_dados_contato(:'ct_lgpd') as exp_lgpd \gset
select teste.ok('admin exporta os dados do titular (contato, atendimentos e mensagens)',
  (:'exp_lgpd'::jsonb #>> '{contato,email}') = 'titular@x.com'
  and jsonb_array_length(:'exp_lgpd'::jsonb #> '{atendimentos,0,mensagens}') = 2);
select teste.passa('admin anonimiza o titular mesmo com atendimento em andamento', format($$select public.anonimizar_contato(%L)$$, :'ct_lgpd'));
select teste.ok('anonimizar encerra o atendimento em andamento e marca o contato',
  (select status = 'encerrado' from public.atendimentos where id = :'tk_lgpd')
  and (select anonimizado_em is not null from public.contatos where id = :'ct_lgpd'));
select teste.falha('contato anonimizado não pode ter atendimento reaberto',
  format($$select public.reabrir_atendimento(%L)$$, :'tk_lgpd'), 'anonimizado');
select teste.ok('registros LGPD visíveis para o admin (exportar e anonimizar)',
  (select count(*) = 2 from public.registros_lgpd where contato_id = :'ct_lgpd'));
select teste.falha('ninguém grava registro LGPD pelo painel', format($$insert into public.registros_lgpd (empresa_id, acao) values (%L, 'excluir_contato')$$, :'emp_a'), 'permission denied');
select teste.falha('painel não acessa a fila de arquivos a remover', $$select * from public.midias_remover$$, 'permission denied');
reset role;
select teste.ok('contato anonimizado: sem nome, telefone real e e-mail',
  (select nome = 'Titular anonimizado' and ddi = '0' and email is null and numero_telefone <> '85980000777' from public.contatos where id = :'ct_lgpd'));
select teste.ok('mensagens sem conteúdo e sem arquivo; números do atendimento mantidos',
  (select bool_and(conteudo = '[conteúdo removido (LGPD)]' and midia_caminho is null and remetente_nome = 'Titular') from public.mensagens where atendimento_id = :'tk_lgpd')
  and (select dados_removidos_em is not null and status = 'encerrado' from public.atendimentos where id = :'tk_lgpd'));
select teste.ok('arquivo do titular vai para a fila de remoção do Storage',
  exists (select 1 from public.midias_remover where caminho = :'emp_a' || '/' || :'tk_lgpd' || '/exame.pdf'));

update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não exporta dados pessoais', format($$select public.exportar_dados_contato(%L)$$, :'ct_lgpd'), 'administradores');
select teste.falha('atendente não anonimiza', format($$select public.anonimizar_contato(%L)$$, :'ct_lgpd'), 'administradores');
select teste.ok('atendente não lê os registros LGPD', (select count(*) = 0 from public.registros_lgpd));
reset role;
update public.usuarios set funcao = :'funcao_sergio2' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('outra empresa não exporta contato de A', format($$select public.exportar_dados_contato(%L)$$, :'ct_lgpd'), '');
reset role;

-- Excluir contato: fica registrado e os arquivos vão para a fila
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp_a', 'Para Excluir', '55', '85980000778') returning id as ct_exc \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status) values (:'emp_a', :'ct_exc', :'canal_a', 'encerrado') returning id as tk_exc \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id, tipo, midia_caminho, midia_mime)
values (:'tk_exc', 'cliente', 'Para Excluir', '📷 Imagem', 'entregue', 'wamid.EXC1', 'image', :'emp_a' || '/' || :'tk_exc' || '/f.jpg', 'image/jpeg');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
delete from public.contatos where id = :'ct_exc';
select teste.ok('exclusão de contato registrada (sem guardar o nome inteiro)',
  (select count(*) = 1 and bool_and(detalhe ->> 'nome_iniciais' = 'P.') from public.registros_lgpd where contato_id = :'ct_exc' and acao = 'excluir_contato'));
reset role;
select teste.ok('arquivos do contato excluído vão para a fila', exists (select 1 from public.midias_remover where caminho like '%/' || :'tk_exc' || '/f.jpg'));

-- Prazo de guarda
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp_a', 'Antigo', '55', '85980000779') returning id as ct_ant \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status, encerrado_em) values (:'emp_a', :'ct_ant', :'canal_a', 'encerrado', now() - interval '40 days') returning id as tk_ant \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status, encerrado_em) values (:'emp_a', :'ct_ant', :'canal_a', 'encerrado', now() - interval '5 days') returning id as tk_rec \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id) values
  (:'tk_ant', 'cliente', 'Antigo', 'velho', 'entregue', 'wamid.ANT1'), (:'tk_rec', 'cliente', 'Antigo', 'recente', 'entregue', 'wamid.REC1');
reset role;
update public.atendimentos set encerrado_em = now() - interval '40 days' where id = :'tk_ant';
update public.atendimentos set encerrado_em = now() - interval '5 days' where id = :'tk_rec';
select teste.falha('prazo de guarda tem mínimo de 30 dias', format($$update public.empresas set retencao_dias = 7 where id = %L$$, :'emp_a'), 'check');
update public.empresas set retencao_dias = 30 where id = :'emp_a';
select privado.fn_aplicar_prazo_guarda();
select teste.ok('prazo de guarda limpa só o que passou do prazo',
  (select conteudo from public.mensagens where atendimento_id = :'tk_ant') = '[conteúdo removido (LGPD)]'
  and (select conteudo from public.mensagens where atendimento_id = :'tk_rec') = 'recente'
  and exists (select 1 from public.registros_lgpd where empresa_id = :'emp_a' and acao = 'prazo_de_guarda'));
update public.empresas set retencao_dias = null where id = :'emp_a';

-- Pausas editáveis (janela, limite e histórico), anotações 2.0 e ticks da lista
select funcao as funcao_sergio3, id as uid_sergio3 from public.usuarios where email = 'sergio@loja-a.com' \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('gestor cria pausa com limite de 30 min', $$insert into public.motivos (tipo, nome, duracao_max_min) values ('pausa', 'Café', 30)$$);
select teste.falha('limite de pausa acima de 8 h é recusado', $$insert into public.motivos (tipo, nome, duracao_max_min) values ('pausa', 'Longa', 600)$$, 'check');
reset role;
select id as p_cafe from public.motivos where nome = 'Café' and empresa_id = :'emp_a' \gset
-- janela que nunca inclui o horário atual (das 3 às 2 min "atrás" do agora não serve: usa 1 minuto no futuro)
insert into public.motivos (empresa_id, tipo, nome, horario_inicio, horario_fim)
values (:'emp_a', 'pausa', 'Fora da janela',
        ((now() at time zone 'America/Fortaleza') + interval '2 hours')::time,
        ((now() at time zone 'America/Fortaleza') + interval '3 hours')::time)
returning id as p_janela \gset
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('pausa fora da janela de horário é recusada', format($$select public.definir_pausa(%L)$$, :'p_janela'), 'só pode ser usada');
select teste.passa('atendente entra na pausa Café', format($$select public.definir_pausa(%L)$$, :'p_cafe'));
select teste.ok('perfil mostra a pausa com o limite',
  (select not status_online and pausa_motivo = 'Café' and pausa_limite_min = 30 and pausa_motivo_id = :'p_cafe'::uuid from public.usuarios where id = :'uid_sergio3'));
select teste.ok('pausa aberta fica no histórico', (select count(*) = 1 from public.pausas_registro where usuario_id = :'uid_sergio3' and fim is null));
select teste.falha('atendente não grava histórico direto', format($$insert into public.pausas_registro (empresa_id, usuario_id, motivo_nome) values (%L, %L, 'x')$$, :'emp_a', :'uid_sergio3'), 'permission denied');
update public.motivos set duracao_max_min = 300 where id = :'p_cafe';
select teste.ok('atendente não muda o limite da pausa', (select duracao_max_min = 30 from public.motivos where id = :'p_cafe'));
select public.definir_pausa(null);
select teste.ok('voltar fecha a pausa no histórico e limpa o perfil',
  (select count(*) = 0 from public.pausas_registro where usuario_id = :'uid_sergio3' and fim is null)
  and (select status_online and pausa_limite_min is null from public.usuarios where id = :'uid_sergio3'));
select teste.ok('atendente vê só o próprio histórico de pausas',
  (select count(*) >= 1 and bool_and(usuario_id = :'uid_sergio3'::uuid) from public.pausas_registro));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê pausas de A', (select count(*) = 0 from public.pausas_registro));
reset role;

-- Escala de pausas por atendente
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
-- Sérgio: Café agora (começou há 5 min, 20 min de duração), todos os dias; e um Café às 3h da madrugada que não vale agora
select teste.passa('gestor escala a pausa de um atendente', format($$insert into public.pausas_escala (usuario_id, motivo_id, horario, duracao_min, dias)
  values (%L, %L, ((now() at time zone 'America/Fortaleza') - interval '5 minutes')::time(0), 20, '{1,2,3,4,5,6,7}')$$, :'uid_sergio3', :'p_cafe'));
select teste.falha('dia da semana inválido na escala é recusado', format($$insert into public.pausas_escala (usuario_id, motivo_id, horario, dias) values (%L, %L, '10:00', '{8}')$$, :'uid_sergio3', :'p_cafe'), 'check');
reset role;
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não monta a própria escala', format($$insert into public.pausas_escala (usuario_id, motivo_id, horario) values (%L, %L, '09:00')$$, :'uid_sergio3', :'p_cafe'), 'row-level security');
select teste.passa('atendente inicia a pausa no horário da sua escala', format($$select public.definir_pausa(%L)$$, :'p_cafe'));
select teste.ok('limite da pausa vem da escala (20 min)', (select pausa_limite_min = 20 from public.usuarios where id = :'uid_sergio3'));
select public.definir_pausa(null);
reset role;
update public.pausas_escala set horario = ((now() at time zone 'America/Fortaleza') + interval '3 hours')::time(0) where usuario_id = :'uid_sergio3';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('fora do horário da escala a pausa é recusada', format($$select public.definir_pausa(%L)$$, :'p_cafe'), 'está escalada para');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê a escala de A', (select count(*) = 0 from public.pausas_escala));
reset role;
delete from public.pausas_escala where usuario_id = :'uid_sergio3';

-- Anotações 2.0
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp_a', 'Nota Teste', '55', '84955550001') returning id as ct_nota \gset
insert into public.atendimentos (empresa_id, contato_id, canal_id, status, usuario_id)
values (:'emp_a', :'ct_nota', :'canal_a', 'ativo', (select id from public.usuarios where email = 'ana@loja-a.com')) returning id as tk_nota \gset
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('responsável cria anotação fixada com lembrete',
  format($$insert into public.anotacoes (atendimento_id, texto, tipo, fixada, lembrete_em) values (%L, 'Ligar para confirmar exame', 'pendencia', true, now() + interval '1 hour')$$, :'tk_nota'));
select id as nota1 from public.anotacoes where atendimento_id = :'tk_nota' \gset
update public.anotacoes set texto = 'Ligar para confirmar o exame' where id = :'nota1';
reset role;
select teste.ok('anotação fica no contato e marca a edição',
  (select contato_id = :'ct_nota'::uuid and editado_em is not null and tipo = 'pendencia' and fixada from public.anotacoes where id = :'nota1'));
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('a equipe lê as anotações do contato mesmo sem ver o atendimento',
  (select count(*) = 1 from public.anotacoes where contato_id = :'ct_nota'));
update public.anotacoes set texto = 'alterado por outro' where id = :'nota1';
select teste.falha('ninguém troca o autor da anotação', format($$update public.anotacoes set usuario_id = gen_random_uuid() where id = %L$$, :'nota1'), 'permission denied');
reset role;
select teste.ok('atendente não edita anotação de outra pessoa',
  (select texto = 'Ligar para confirmar o exame' from public.anotacoes where id = :'nota1'));
update public.usuarios set funcao = :'funcao_sergio3' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não lê anotações de A', (select count(*) = 0 from public.anotacoes));
reset role;

-- Ticks da lista: remetente e status da última mensagem
set role service_role;
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'tk_nota', 'atendente', 'Ana', 'Olá!', 'enviada', 'wamid.TICK1') returning id as msg_tick \gset
update public.mensagens set status_leitura = 'lida' where id = :'msg_tick';
reset role;
select teste.ok('prévia da lista sabe quem mandou a última e acompanha o status (lida)',
  (select ultima_remetente = 'atendente' and ultima_status = 'lida' and ultima_mensagem_id = :'msg_tick'::uuid from public.atendimentos where id = :'tk_nota'));

-- Etapa 1: feriados, fuso e histórico das configurações
select funcao as funcao_sergio from public.usuarios where email = 'sergio@loja-a.com' \gset
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('admin cadastra feriado anual (Natal)', $$insert into public.feriados (data, nome, anual) values ('2026-12-25', 'Natal', true)$$);
select teste.passa('admin cadastra feriado de data móvel', $$insert into public.feriados (data, nome) values ('2027-03-26', 'Sexta-feira Santa')$$);
select teste.falha('mesmo dia não é cadastrado duas vezes', $$insert into public.feriados (data, nome) values ('2026-12-25', 'Outro')$$, 'duplicate');
select teste.ok('feriado fica na empresa de quem cadastrou', (select bool_and(empresa_id = :'emp_a'::uuid) from public.feriados));
select teste.passa('admin troca o fuso para outro do Brasil', format($$update public.empresas set fuso = 'America/Sao_Paulo' where id = %L$$, :'emp_a'));
select teste.falha('fuso fora do Brasil é recusado', format($$update public.empresas set fuso = 'Europe/Lisbon' where id = %L$$, :'emp_a'), 'empresas_fuso_brasil');
select teste.passa('admin grava a mensagem de feriado', format($$update public.empresas set fuso = 'America/Fortaleza',
  mensagem_feriado = 'Hoje é {{feriado}} e não há atendimento.' where id = %L$$, :'emp_a'));
select teste.ok('histórico registra quem criou o feriado',
  exists (select 1 from public.config_registros where secao = 'feriados' and acao = 'criou' and item = '25/12/2026 · Natal' and usuario_nome = 'Ana Admin'));
select teste.ok('histórico registra a troca do fuso com o valor anterior e o novo',
  exists (select 1 from public.config_registros where secao = 'empresas' and acao = 'alterou'
          and alteracoes -> 'fuso' = '{"de": "America/Fortaleza", "para": "America/Sao_Paulo"}'::jsonb));
select teste.falha('ninguém grava no histórico pelo painel', format($$insert into public.config_registros (empresa_id, secao, acao) values (%L, 'x', 'criou')$$, :'emp_a'), 'permission denied');
select teste.falha('ninguém apaga o histórico pelo painel', $$delete from public.config_registros$$, 'permission denied');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('atendente vê os feriados da empresa', (select count(*) = 2 from public.feriados));
select teste.falha('atendente não cadastra feriado', $$insert into public.feriados (data, nome) values ('2027-01-06', 'Santos Reis')$$, 'row-level security');
delete from public.feriados;
reset role;
select teste.ok('atendente não apaga feriado', (select count(*) = 2 from public.feriados where empresa_id = :'emp_a'));
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('atendente não lê o histórico das configurações', (select count(*) = 0 from public.config_registros));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('outra empresa não vê feriados nem histórico de A',
  (select count(*) = 0 from public.feriados) and (select count(*) = 0 from public.config_registros where empresa_id = :'emp_a'));
reset role;
-- Feriado no expediente: Natal (sexta, 25/12/2026) às 10h locais com a empresa aberta das 07h às 19h30
update public.empresas set horario_inicio = '07:00', horario_fim = '19:30', dias_semana = '{1,2,3,4,5}' where id = :'emp_a';
select teste.ok('feriado anual fecha o expediente (Natal de 2026)', not privado.fn_em_expediente(:'emp_a', null, '2026-12-25 13:00+00'));
select teste.ok('feriado anual vale nos anos seguintes (Natal de 2028, uma segunda)', not privado.fn_em_expediente(:'emp_a', null, '2028-12-25 13:00+00'));
select teste.ok('dia seguinte ao feriado é normal', privado.fn_em_expediente(:'emp_a', null, '2026-12-24 13:00+00'));
select teste.ok('feriado de data móvel fecha só no ano cadastrado', not privado.fn_em_expediente(:'emp_a', null, '2027-03-26 13:00+00')
  and privado.fn_em_expediente(:'emp_a', null, '2029-03-26 13:00+00'));
select teste.ok('nome do feriado do dia', privado.fn_feriado(:'emp_a', '2027-12-25') = 'Natal');
-- Feriado hoje: o paciente recebe a mensagem de feriado no lugar da de fora do expediente
insert into public.feriados (empresa_id, data, nome) values (:'emp_a', (now() at time zone 'America/Fortaleza')::date, 'Dia de Teste');
update public.empresas set horario_inicio = '00:00', horario_fim = '23:59', dias_semana = '{1,2,3,4,5,6,7}',
  mensagem_fora_expediente = 'Fora do horário.' where id = :'emp_a';
set role service_role;
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp_a', 'Feriado', '55', '85980000802');
insert into public.atendimentos (empresa_id, contato_id, canal_id, status)
select :'emp_a', id, :'canal_a', 'pendente' from public.contatos where numero_telefone = '85980000802' returning id as fer \gset
insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, wa_message_id)
values (:'fer', 'cliente', 'Feriado', 'Oi', 'entregue', 'wamid.FER1');
reset role;
select teste.ok('em feriado o aviso automático usa a mensagem de feriado com o nome',
  (select count(*) = 1 and bool_and(conteudo = 'Hoje é Dia de Teste e não há atendimento.')
   from public.mensagens where atendimento_id = :'fer' and remetente_nome = 'Automático'));
update public.empresas set mensagem_fora_expediente = null, dias_semana = '{1,2,3,4,5}' where id = :'emp_a';
-- Os mesmos feriados não fecham uma empresa sem horário configurado
update public.empresas set horario_inicio = null, horario_fim = null where id = :'emp_a';
select teste.ok('sem horário configurado o feriado não fecha', privado.fn_em_expediente(:'emp_a', null, '2026-12-25 13:00+00'));
update public.empresas set mensagem_feriado = null where id = :'emp_a';
update public.usuarios set funcao = :'funcao_sergio' where email = 'sergio@loja-a.com';
delete from public.feriados where empresa_id = :'emp_a';

-- Painel do fornecedor
select empresa_id as emp_b_forn from public.usuarios where email = 'bruno@loja-b.com' \gset
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('admin de cliente não é fornecedor', not public.fornecedor_eu());
select teste.falha('admin de cliente não lista as empresas do LigaZap', $$select * from public.fornecedor_empresas()$$, 'restrito ao fornecedor');
select teste.falha('admin de cliente não cria empresa', $$select public.fornecedor_criar_empresa('X', 'x@x.com')$$, 'restrito ao fornecedor');
select teste.falha('ninguém se coloca na lista de fornecedores pelo painel', format($$insert into privado.fornecedores (auth_user_id) values (%L)$$, teste.uid('ana@loja-a.com')), 'permission denied');
select teste.falha('ninguém lê o registro do fornecedor direto', $$select * from privado.fornecedor_registros$$, 'permission denied');
reset role;
set role anon;
select teste.falha('anônimo não usa o painel do fornecedor', $$select public.fornecedor_eu()$$, 'permission denied');
reset role;
insert into privado.fornecedores (auth_user_id) values (teste.uid('ana@loja-a.com')::uuid);
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.ok('fornecedor reconhecido', public.fornecedor_eu());
select teste.ok('fornecedor lista todas as empresas, com a própria marcada',
  (select count(*) >= 2 and bool_or(minha and nome = 'Loja A') and bool_or(not minha and nome = 'Loja B') from public.fornecedor_empresas()));
select public.fornecedor_salvar_plano(null, 'profissional', 199.90, 39.90) as plano_pro \gset
select public.fornecedor_salvar_plano(null, 'basico', 100, 30) as plano_basico \gset
select public.fornecedor_criar_empresa('Clínica Nova', 'Dono@Nova.com', :'plano_pro', 3) as nova \gset
reset role;
select teste.ok('fornecedor cria empresa com plano e convite do 1º administrador (14 dias)',
  (select plano = 'profissional' and plano_id = :'plano_pro'::uuid and licencas = 3 and ativa from public.empresas where id = (:'nova'::jsonb ->> 'empresa_id')::uuid)
  and (select count(*) = 1 from public.convites where empresa_id = (:'nova'::jsonb ->> 'empresa_id')::uuid and email = 'dono@nova.com'
       and funcao = 'admin' and expira_em > now() + interval '13 days'
       and token_hash = encode(sha256(convert_to(:'nova'::jsonb ->> 'token', 'UTF8')), 'hex')));
set role authenticated;
select teste.ok('o fornecedor continua sem ler as tabelas de outra empresa (só pelo painel)',
  (select count(*) = 0 from public.empresas where id = (:'nova'::jsonb ->> 'empresa_id')::uuid)
  and (select count(*) = 0 from public.atendimentos where empresa_id = :'emp_b_forn'::uuid));
select teste.falha('e-mail que já tem conta não vira admin de outra empresa', $$select public.fornecedor_criar_empresa('Outra', 'bruno@loja-b.com')$$, 'já possui');
select teste.falha('fornecedor não suspende a própria empresa',
  format($$select public.fornecedor_atualizar_empresa(%L, 'Loja A', null, null, null, false)$$, :'emp_a'), 'empresa em que trabalha');
select teste.passa('fornecedor suspende uma empresa cliente', format($$select public.fornecedor_atualizar_empresa(%L, 'Loja B', %L, null, null, false)$$, :'emp_b_forn', :'plano_basico'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('empresa suspensa perde o acesso na hora', privado.fn_empresa_atual() is null and (select count(*) = 0 from public.atendimentos));
select teste.falha('cliente não usa o painel do fornecedor', $$select public.fornecedor_atualizar_empresa(gen_random_uuid(), 'x', null, null, null, true)$$, 'restrito ao fornecedor');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('fornecedor reativa a empresa', format($$select public.fornecedor_atualizar_empresa(%L, 'Loja B', %L, null, null, true)$$, :'emp_b_forn', :'plano_basico'));
select public.fornecedor_convite_admin(:'emp_b_forn', 'novo.admin@loja-b.com') as tk_adm \gset
select teste.ok('novo convite de administrador gerado', exists (select 1 from public.fornecedor_empresas() where id = :'emp_b_forn'::uuid and convites_pendentes >= 1));
select teste.ok('registro do fornecedor guarda criação, suspensão, reativação e convite',
  (select array_agg(acao order by criado_em) @> array['criou_empresa', 'suspendeu_empresa', 'reativou_empresa', 'convidou_admin'] from public.fornecedor_registros()));
select teste.ok('registro guarda a troca de plano', exists (select 1 from public.fornecedor_registros() where acao = 'suspendeu_empresa' and detalhe -> 'plano' ->> 'para' = 'basico'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('empresa reativada volta a acessar', privado.fn_empresa_atual() = :'emp_b_forn'::uuid);
reset role;

-- Telas de entrada (marcas) guardadas no banco, editadas pelo fornecedor
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('cliente não lista as telas de entrada', $$select * from public.fornecedor_marcas()$$, 'restrito ao fornecedor');
select teste.falha('cliente não grava tela de entrada', $$select public.fornecedor_salvar_marca('loja-b', null, '{"organizacao":"X"}')$$, 'restrito ao fornecedor');
select teste.falha('ninguém lê as telas de entrada direto na tabela', $$select * from privado.marcas_login$$, 'permission denied');
select teste.falha('o painel não lê a tela de entrada pública (só o backend)', $$select public.marca_publica('loja-b')$$, 'permission denied');
reset role;
set role anon;
select teste.falha('anônimo não lê a tela de entrada pelo banco', $$select public.marca_publica('loja-b')$$, 'permission denied');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('endereço da tela de entrada com caractere inválido é recusado', $$select public.fornecedor_salvar_marca('Loja B!', null, '{"organizacao":"X"}')$$, 'Endereço inválido');
select teste.falha('"padrao" é reservado', $$select public.fornecedor_salvar_marca('padrao', null, '{"organizacao":"X"}')$$, 'Endereço inválido');
select teste.falha('tela de entrada sem organização é recusada', $$select public.fornecedor_salvar_marca('loja-b', null, '{"titulo":"Oi"}')$$, 'organização');
select public.fornecedor_salvar_marca(' Loja-B ', :'emp_b_forn',
  jsonb_build_object('organizacao', '  Loja B' || chr(10) || 'Matriz ', 'titulo', repeat('a', 500), 'campo_estranho', 'x', 'texto', 123,
    'chat', jsonb_build_object('cliente1', 'Olá', 'script', '<b>x</b>'),
    'cartoes', '[{"titulo":"A","texto":"a"},{"titulo":"","texto":"b"},{"titulo":"C","texto":"c"}]'::jsonb,
    'recursos', '[{"titulo":"R1","texto":"r1"},{"titulo":"R2","texto":"r2"},{"titulo":"R3","texto":"r3"},{"titulo":"R4","texto":"r4"}]'::jsonb)) as marca_b \gset
select teste.ok('tela de entrada guarda só campos conhecidos, sem quebra de linha e com tamanho máximo',
  (select dados ->> 'organizacao' = 'Loja B Matriz' and char_length(dados ->> 'titulo') = 80 and not dados ? 'campo_estranho'
     and not dados ? 'texto' and dados -> 'chat' = '{"cliente1":"Olá"}'::jsonb
     and jsonb_array_length(dados -> 'cartoes') = 1 and jsonb_array_length(dados -> 'recursos') = 3
     and empresa_nome = 'Loja B' and ativa
   from public.fornecedor_marcas() where chave = 'loja-b'));
select teste.ok('tela de entrada aceita logo PNG, boas-vindas, suporte e rodapé',
  (select dados ->> 'logo' = 'data:image/png;base64,iVBORw0KGgo=' and dados ->> 'boasVindas' = 'Olá, equipe'
     and dados ->> 'suporte' = 'Ramal 2000' and dados ->> 'rodape' = 'Clínica X'
   from (select public.fornecedor_salvar_marca('loja-b', :'emp_b_forn', '{"organizacao":"Loja B","logo":"data:image/png;base64,iVBORw0KGgo=","boasVindas":"Olá, equipe","suporte":"Ramal 2000","rodape":"Clínica X"}') as dados) x));
select teste.falha('logo SVG é recusada', $$select public.fornecedor_salvar_marca('loja-b', null, '{"organizacao":"X","logo":"data:image/svg+xml;base64,PHN2Zz4="}')$$, 'Logo inválida');
select teste.falha('logo que não é imagem é recusada', $$select public.fornecedor_salvar_marca('loja-b', null, '{"organizacao":"X","logo":"javascript:alert(1)"}')$$, 'Logo inválida');
select teste.falha('logo grande demais é recusada', format($$select public.fornecedor_salvar_marca('loja-b', null, '{"organizacao":"X","logo":"data:image/png;base64,%s"}')$$, repeat('A', 150000)), 'Logo inválida');
select teste.passa('fornecedor desativa a tela de entrada', $$select public.fornecedor_salvar_marca('loja-b', null, '{"organizacao":"Loja B"}', false)$$);
reset role;
select teste.ok('backend lê só telas de entrada ativas', public.marca_publica('loja-b') is null and public.marca_publica('nao-existe') is null);
update privado.marcas_login set ativa = true where chave = 'loja-b';
select teste.ok('backend lê a tela de entrada ativa pela chave', public.marca_publica('LOJA-B') ->> 'organizacao' = 'Loja B');
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('fornecedor apaga a tela de entrada', $$select public.fornecedor_apagar_marca('loja-b')$$);
select teste.falha('apagar tela de entrada inexistente avisa', $$select public.fornecedor_apagar_marca('loja-b')$$, 'não encontrada');
select teste.ok('registro do fornecedor guarda criar, alterar e apagar a tela de entrada',
  (select array_agg(acao order by criado_em) @> array['criou_marca', 'alterou_marca', 'apagou_marca'] from public.fornecedor_registros()));
reset role;

-- Planos e licenças (valor fixo por empresa + valor por atendente)
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('plano com valor negativo é recusado', $$select public.fornecedor_salvar_plano(null, 'x', -1, 10)$$, 'negativos');
select teste.falha('dois planos com o mesmo nome são recusados', $$select public.fornecedor_salvar_plano(null, 'basico', 1, 1)$$, 'com esse nome');
select teste.falha('ninguém lê o catálogo de planos direto na tabela', $$select * from public.planos$$, 'permission denied');
select teste.ok('catálogo lista os planos com quantas empresas usam',
  (select count(*) = 1 from public.fornecedor_planos() where nome = 'basico' and valor_base = 100 and valor_atendente = 30 and empresas = 1));
reset role;
select privado.fn_licencas_em_uso(:'emp_b_forn') as uso_b \gset
set role authenticated;
select teste.passa('fornecedor contrata licenças para a empresa (todas em uso)',
  format($$select public.fornecedor_atualizar_empresa(%L, 'Loja B', %L, %s, '2027-12-31', true)$$, :'emp_b_forn', :'plano_basico', :'uso_b'));
select teste.ok('valor mensal = fixo + por atendente × licenças',
  (select valor_mensal = 100 + 30 * :uso_b and licencas = :uso_b and licenca_ate = '2027-12-31' from public.fornecedor_empresas() where id = :'emp_b_forn'::uuid));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.ok('admin do cliente vê o plano, as licenças em uso e o valor',
  (select plano = 'basico' and licencas = :uso_b and em_uso = :uso_b and valor_mensal = 100 + 30 * :uso_b from public.minha_licenca()));
delete from public.convites;
select teste.falha('sem licença livre, o admin do cliente não convida mais ninguém', $$select public.criar_convite('mais1@loja-b.com')$$, 'licenças');
reset role;
insert into public.convites (empresa_id, email, funcao, token_hash, expira_em)
values (:'emp_b_forn', 'extra@loja-b.com', 'atendente', encode(sha256(convert_to('tok-extra-licenca', 'UTF8')), 'hex'), now() + interval '1 day');
select teste.falha('convite antigo não ativa conta além das licenças',
  $$insert into auth.users (email, raw_user_meta_data) values ('extra@loja-b.com', '{"nome": "Extra", "convite": "tok-extra-licenca"}')$$, 'Limite de licenças');
update public.empresas set licencas = :uso_b + 1 where id = :'emp_b_forn';
select teste.passa('com licença livre, o convite ativa a conta',
  $$insert into auth.users (email, raw_user_meta_data) values ('extra@loja-b.com', '{"nome": "Extra", "convite": "tok-extra-licenca"}')$$);
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('não reduz licenças abaixo do que já está em uso',
  format($$select public.fornecedor_atualizar_empresa(%L, 'Loja B', %L, %s, null, true)$$, :'emp_b_forn', :'plano_basico', :uso_b), 'já usa');
reset role;
update public.usuarios set ativo = false where email = 'extra@loja-b.com';
update public.empresas set licencas = :uso_b where id = :'emp_b_forn';
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('reativar usuário sem licença livre é recusado', $$update public.usuarios set ativo = true where email = 'extra@loja-b.com'$$, 'Limite de licenças');
reset role;
update public.usuarios set funcao = 'atendente' where email = 'sergio@loja-a.com';
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.falha('atendente não vê a licença da empresa', $$select * from public.minha_licenca()$$, 'administradores');
reset role;
update public.usuarios set funcao = :'funcao_sergio' where email = 'sergio@loja-a.com';
delete from privado.fornecedores;
update public.empresas set plano = 'teste', plano_id = null, licencas = null, licenca_ate = null where id = :'emp_b_forn';

-- Perfis de permissão, respostas por equipe/anexo e exportar/importar configuração
update public.usuarios set funcao = 'atendente' where id = :'uid_sergio3';
delete from public.usuario_departamentos where usuario_id = :'uid_sergio3';
set role service_role;
insert into public.departamentos (empresa_id, nome) values (:'emp_a', 'Oncologia Perfil') returning id as dep_onco \gset
insert into public.contatos (empresa_id, nome, ddi, numero_telefone) values (:'emp_a', 'Fila Onco', '55', '85980000911');
insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, status)
select :'emp_a', id, :'canal_a', :'dep_onco', 'pendente' from public.contatos where numero_telefone = '85980000911' returning id as t_onco \gset
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('atendente sem perfil não vê a fila de outra equipe', (select count(*) = 0 from public.atendimentos where id = :'t_onco'));
select teste.ok('atendente sem perfil não tem permissões extras', public.minhas_permissoes() = '{}'::text[]);
select teste.falha('atendente não cria perfil de acesso', $$insert into public.perfis_acesso (nome, permissoes) values ('x', '{}')$$, 'row-level security');
select teste.falha('atendente sem permissão não cria resposta rápida', $$insert into public.respostas_rapidas (atalho, conteudo) values ('semperm', 'x')$$, 'row-level security');
select teste.falha('atendente sem permissão não envia arquivo de resposta',
  format($$insert into storage.objects (bucket_id, name) values ('midias', %L)$$, :'emp_a' || '/respostas/' || gen_random_uuid() || '/a.pdf'), 'row-level security');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.falha('permissão desconhecida é recusada', $$insert into public.perfis_acesso (nome, permissoes) values ('Ruim', '{apagar_tudo}')$$, 'check');
insert into public.perfis_acesso (nome, permissoes) values ('Atendente sênior', '{ver_todas_filas,gerenciar_respostas,painel_supervisao}') returning id as perfil_sr \gset
select teste.ok('perfil nasce na empresa de quem criou', (select empresa_id = :'emp_a'::uuid from public.perfis_acesso where id = :'perfil_sr'));
select teste.passa('admin define o perfil do atendente', format($$select public.definir_perfil_acesso(%L, %L)$$, :'uid_sergio3', :'perfil_sr'));
reset role;
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('com o perfil, o atendente vê a fila de todas as equipes', (select count(*) = 1 from public.atendimentos where id = :'t_onco'));
select teste.ok('permissões do perfil chegam ao painel', public.minhas_permissoes() @> '{ver_todas_filas,gerenciar_respostas}'::text[]);
select teste.passa('com o perfil, o atendente vê o painel de supervisão', $$select public.painel_supervisao()$$);
select teste.ok('sem "relatórios da empresa", continua vendo só os próprios números', not privado.fn_tem_permissao('relatorios_empresa'));
select teste.passa('com "gerenciar respostas", cria resposta por equipe', format($$insert into public.respostas_rapidas (atalho, conteudo, departamento_id) values ('onco', 'Olá!', %L)$$, :'dep_onco'));
select teste.falha('anexo da resposta fora da pasta de respostas é recusado',
  format($$insert into public.respostas_rapidas (atalho, conteudo, midia_caminho, midia_mime) values ('ruim', 'x', %L, 'application/pdf')$$, :'emp_a' || '/' || :'t_onco' || '/a.pdf'), 'Arquivo inválido');
select teste.passa('anexo na pasta de respostas da empresa é aceito',
  format($$insert into public.respostas_rapidas (atalho, conteudo, midia_caminho, midia_mime, midia_nome) values ('preparo-onco', 'Segue o preparo.', %L, 'application/pdf', 'preparo.pdf')$$,
         :'emp_a' || '/respostas/' || gen_random_uuid() || '/preparo.pdf'));
select teste.passa('com "gerenciar respostas", envia o arquivo da resposta',
  format($$insert into storage.objects (bucket_id, name) values ('midias', %L)$$, :'emp_a' || '/respostas/' || gen_random_uuid() || '/b.pdf'));
select teste.falha('atendente não define o próprio perfil', format($$select public.definir_perfil_acesso(%L, null)$$, :'uid_sergio3'), 'Apenas administradores');
select teste.falha('atendente não exporta configuração', $$select public.exportar_configuracao()$$, 'Apenas administradores');
reset role;
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select teste.falha('perfil de outra empresa não é atribuído', format($$select public.definir_perfil_acesso((select id from public.usuarios limit 1), %L)$$, :'perfil_sr'), 'Perfil inválido');
select teste.ok('outra empresa não vê os perfis de A', (select count(*) = 0 from public.perfis_acesso));
reset role;
-- Exportar de A e importar em B
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.exportar_configuracao() as cfg_a \gset
reset role;
select teste.ok('exportação traz o formato e as seções', (:'cfg_a'::jsonb ->> 'formato') = 'ligazap-configuracao'
  and (:'cfg_a'::jsonb) ?& array['empresa', 'equipes', 'motivos', 'respostas', 'etiquetas', 'variaveis', 'feriados', 'menu']
  and jsonb_array_length(:'cfg_a'::jsonb -> 'equipes') >= 1);
select teste.ok('exportação não leva arquivos, contatos nem conversas',
  position('midia_caminho' in :'cfg_a') = 0 and position('Fila Onco' in :'cfg_a') = 0 and position('numero_telefone' in :'cfg_a') = 0);
select set_config('request.jwt.claim.sub', teste.uid('bruno@loja-b.com'), false);
set role authenticated;
select public.importar_configuracao(:'cfg_a'::jsonb) as imp1 \gset
select teste.ok('importação em outra empresa cria equipes e respostas lá', (:'imp1'::jsonb ->> 'equipes')::int >= 1 and (:'imp1'::jsonb ->> 'respostas')::int >= 1
  and exists (select 1 from public.departamentos where nome = 'Oncologia Perfil')
  and (select bool_and(empresa_id <> :'emp_a'::uuid) from public.departamentos));
select public.importar_configuracao(:'cfg_a'::jsonb) as imp2 \gset
select teste.ok('importar de novo não duplica nada', (select bool_and(v::int = 0) from jsonb_each_text(:'imp2'::jsonb) as t(k, v)));
select teste.falha('arquivo que não é do LigaZap é recusado', $$select public.importar_configuracao('{"equipes": []}')$$, 'não reconhecido');
reset role;
select teste.ok('importação em B não mexeu em A', (select count(*) = 1 from public.departamentos where nome = 'Oncologia Perfil' and empresa_id = :'emp_a'));
update public.usuarios set funcao = :'funcao_sergio3', perfil_acesso_id = null where id = :'uid_sergio3';

-- Revisão geral: tabela criada depois do script nasce fechada para o anônimo e para o painel
create table public.teste_tabela_nova (id int);
select teste.ok('tabela nova criada fora do schema.sql não fica acessível ao anônimo nem ao painel',
  not has_table_privilege('anon', 'public.teste_tabela_nova', 'select')
  and not has_table_privilege('authenticated', 'public.teste_tabela_nova', 'select'));
drop table public.teste_tabela_nova;

-- -----------------------------------------------------------------------------
-- Funções: Operador (atendente) < Supervisor < Gestor < Administrador
-- -----------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select public.criar_convite('gil@loja-a.com', 'gestor') as token_gil \gset
reset role;
insert into auth.users (email, raw_user_meta_data) values
  ('gil@loja-a.com', jsonb_build_object('nome', 'Gil Gestor', 'convite', :'token_gil'));
select teste.ok('convite de gestor cria a conta com a função gestor',
  (select funcao = 'gestor' from public.usuarios where email = 'gil@loja-a.com'));
select id as u_bia_fn from public.usuarios where email = 'bia@loja-a.com' \gset

-- Supervisor: acompanha e configura o dia a dia (respostas, etiquetas, motivos, variáveis, equipes, pausas e alertas)
select set_config('request.jwt.claim.sub', teste.uid('sergio@loja-a.com'), false);
set role authenticated;
select teste.ok('supervisor: vê o painel de supervisão e os relatórios da empresa',
  public.painel_supervisao() is not null and 'relatorios_empresa' = any (public.minhas_permissoes()));
select teste.ok('supervisor: tem a permissão de gerenciar respostas rápidas',
  'gerenciar_respostas' = any (public.minhas_permissoes()));
select teste.passa('supervisor: cria, edita e apaga resposta rápida',
  $$insert into public.respostas_rapidas (atalho, conteudo) values ('sup-teste', 'Oi');
    update public.respostas_rapidas set conteudo = 'Oi, tudo bem?' where atalho = 'sup-teste';
    delete from public.respostas_rapidas where atalho = 'sup-teste'$$);
select teste.passa('supervisor: cria e apaga motivo e tipo de pausa',
  $$insert into public.motivos (tipo, nome) values ('pausa', 'Pausa do supervisor'), ('encerramento', 'Motivo do supervisor');
    update public.motivos set ordem = 9 where nome = 'Pausa do supervisor';
    delete from public.motivos where nome in ('Pausa do supervisor', 'Motivo do supervisor')$$);
select teste.passa('supervisor: cria e apaga etiqueta e variável',
  $$insert into public.etiquetas (nome) values ('Etiqueta sup');
    delete from public.etiquetas where nome = 'Etiqueta sup';
    insert into public.campos_personalizados (rotulo) values ('Variável sup');
    delete from public.campos_personalizados where rotulo = 'Variável sup'$$);
select teste.passa('supervisor: cria, renomeia e apaga equipe',
  $$insert into public.departamentos (nome) values ('Equipe do supervisor');
    update public.departamentos set nome = 'Equipe do supervisor 2' where nome = 'Equipe do supervisor';
    delete from public.departamentos where nome = 'Equipe do supervisor 2'$$);
insert into public.departamentos (nome) values ('Equipe sup 3');
update public.departamentos set cor_identificacao = '#123456' where nome = 'Equipe sup 3';
select teste.ok('supervisor: a alteração dele vale (a RLS não a ignora em silêncio)',
  exists (select 1 from public.departamentos where nome = 'Equipe sup 3' and cor_identificacao = '#123456'));
delete from public.departamentos where nome = 'Equipe sup 3';
select teste.ok('supervisor: a exclusão dele vale', not exists (select 1 from public.departamentos where nome = 'Equipe sup 3'));
select teste.falha('supervisor: não cria feriado',
  $$insert into public.feriados (data, nome) values ('2027-01-01', 'Feriado do supervisor')$$, 'row-level security');
select teste.passa('supervisor: monta a escala de pausas dos operadores',
  format($$insert into public.pausas_escala (usuario_id, motivo_id, horario, dias)
           select %L, id, '10:00', '{1}' from public.motivos where tipo = 'pausa' and ativo order by nome limit 1$$, :'u_bia_fn'));
update public.pausas_escala set horario = '10:30', duracao_min = 12 where usuario_id = :'u_bia_fn' and horario = '10:00';
select teste.ok('supervisor: muda o horário e a duração da escala',
  exists (select 1 from public.pausas_escala where usuario_id = :'u_bia_fn' and horario = '10:30' and duracao_min = 12));
delete from public.pausas_escala where usuario_id = :'u_bia_fn' and horario = '10:30';
select teste.ok('supervisor: remove a pausa da escala',
  not exists (select 1 from public.pausas_escala where usuario_id = :'u_bia_fn' and horario = '10:30'));
select teste.passa('supervisor: ativa as pausas e os alertas (controles de pausas)', $$select public.definir_controles_pausa(true, true)$$);
select teste.passa('supervisor: muda os avisos do alerta (controles de alertas)', $$select public.definir_alerta_pausa(5, 2, 10)$$);
select teste.falha('supervisor: não testa o assistente', $$select public.simular_assistente('{}', 'oi')$$, 'Apenas administradores e gestores');
update public.empresas set saudacao_automatica = 'Alterada pelo supervisor' where true;
select teste.ok('supervisor: não altera os textos da empresa (a RLS ignora a alteração)',
  (select coalesce(saudacao_automatica, '') <> 'Alterada pelo supervisor' from public.empresas));
reset role;

-- Gestor: configura a operação, sem os poderes do administrador
select set_config('request.jwt.claim.sub', teste.uid('gil@loja-a.com'), false);
set role authenticated;
select teste.ok('gestor: tem todas as permissões, inclusive gerenciar respostas',
  'gerenciar_respostas' = any (public.minhas_permissoes()) and 'painel_supervisao' = any (public.minhas_permissoes()));
select teste.passa('gestor: cria resposta rápida', $$insert into public.respostas_rapidas (atalho, conteudo) values ('gestor-teste', 'Olá')$$);
select teste.passa('gestor: cria pausa', $$insert into public.motivos (tipo, nome, duracao_max_min) values ('pausa', 'Pausa do gestor', 15)$$);
select teste.passa('gestor: cria etiqueta, equipe e feriado',
  $$insert into public.etiquetas (nome) values ('Etiqueta do gestor');
    insert into public.departamentos (nome) values ('Equipe do gestor');
    insert into public.feriados (data, nome) values ('2027-01-01', 'Ano-novo do gestor')$$);
select teste.passa('gestor: monta a escala de pausas',
  format($$insert into public.pausas_escala (usuario_id, motivo_id, horario, dias)
           select %L, id, '10:00', '{1,2,3}' from public.motivos where nome = 'Pausa do gestor'$$, :'u_bia_fn'));
select teste.passa('gestor: ativa as pausas e muda os avisos do alerta',
  $$select public.definir_controles_pausa(true, true); select public.definir_alerta_pausa(5, 2, 10)$$);
select teste.passa('gestor: altera a saudação e o horário de atendimento',
  $$update public.empresas set saudacao_automatica = 'Olá pelo gestor', horario_inicio = '08:00' where true$$);
select teste.ok('gestor: a saudação foi gravada', (select saudacao_automatica = 'Olá pelo gestor' from public.empresas));
select teste.falha('gestor: não muda o nome da empresa', $$update public.empresas set nome = 'Outra' where true$$, 'Apenas administradores alteram os dados da empresa');
select teste.falha('gestor: não desliga o modo sem custo', $$update public.empresas set modo_sem_custo = not modo_sem_custo where true$$, 'Apenas administradores');
select teste.falha('gestor: não muda a saída por inatividade', $$update public.empresas set sessao_inatividade_min = 30 where true$$, 'Apenas administradores');
select teste.falha('gestor: não liga o assistente virtual', $$update public.empresas set assistente_ativo = true where true$$, 'Apenas administradores');
select teste.falha('gestor: não convida pessoas', $$select public.criar_convite('novo@loja-a.com', 'atendente')$$, 'Apenas administradores');
update public.usuarios set funcao = 'gestor' where id = :'u_bia_fn';
select teste.ok('gestor: não muda a função de ninguém (a RLS ignora a alteração)',
  (select funcao = 'atendente' from public.usuarios where id = :'u_bia_fn'));
select teste.falha('gestor: não muda a própria função', $$update public.usuarios set funcao = 'admin' where email = 'gil@loja-a.com'$$, 'Apenas administradores');
select teste.ok('gestor: não vê os convites', (select count(*) = 0 from public.convites));
select teste.falha('gestor: não vê a situação do sistema', $$select public.situacao_sistema()$$, 'Apenas administradores');
select teste.falha('gestor: não exporta a configuração', $$select public.exportar_configuracao()$$, 'Apenas administradores');
select teste.falha('gestor: não cria canal', $$insert into public.canais (nome, numero_whatsapp) values ('Canal do gestor', '+5584000000')$$, 'row-level security');
reset role;

-- Operador: só atende (bia foi desativada antes; volta só para este bloco)
select ativo as bia_ativa from public.usuarios where id = :'u_bia_fn' \gset
update public.usuarios set ativo = true where id = :'u_bia_fn';
select set_config('request.jwt.claim.sub', teste.uid('bia@loja-a.com'), false);
set role authenticated;
select teste.ok('operador: sem permissões extras quando não tem perfil de acesso', cardinality(public.minhas_permissoes()) = 0);
update public.pausas_escala set horario = '11:00' where usuario_id = :'u_bia_fn';
select teste.ok('operador: não muda a escala de pausas (a RLS ignora a alteração)',
  not exists (select 1 from public.pausas_escala where usuario_id = :'u_bia_fn' and horario = '11:00'));
select teste.falha('operador: não vê o painel de supervisão', $$select public.painel_supervisao()$$, 'Apenas administradores');
select teste.falha('operador: não ativa nem desativa as pausas', $$select public.definir_controles_pausa(false, null)$$, 'Apenas administradores, gestores e supervisores');
reset role;
update public.usuarios set ativo = :'bia_ativa' where id = :'u_bia_fn';

-- Administrador: tudo, inclusive a saída por inatividade de até 12 horas
select set_config('request.jwt.claim.sub', teste.uid('ana@loja-a.com'), false);
set role authenticated;
select teste.passa('administrador: saída por inatividade de 12 horas (720 min)',
  $$update public.empresas set sessao_inatividade_min = 720 where true$$);
select teste.falha('administrador: mais de 12 horas é recusado',
  $$update public.empresas set sessao_inatividade_min = 721 where true$$, 'empresas_sessao_inatividade_min_check');
select teste.passa('administrador: muda a função do gestor para supervisor e de volta',
  $$update public.usuarios set funcao = 'supervisor' where email = 'gil@loja-a.com';
    update public.usuarios set funcao = 'gestor' where email = 'gil@loja-a.com'$$);
update public.empresas set sessao_inatividade_min = null where true;
reset role;

-- Acabamento técnico: funções internas fora da API e FKs indexadas
select teste.ok('nenhuma função interna (fn_*) no schema public exposto pela API',
  not exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname like 'fn\_%'));
select teste.ok('anon não usa o schema privado', not has_schema_privilege('anon', 'privado', 'usage'));
select teste.ok('toda chave estrangeira do schema public tem índice que a cobre',
  not exists (select 1 from pg_constraint c where c.contype = 'f' and c.connamespace = 'public'::regnamespace
    and not exists (select 1 from pg_index i where i.indrelid = c.conrelid
      and (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] @> c.conkey
      and (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] <@ c.conkey)),
  (select string_agg(conrelid::regclass || '.' || conname, ', ') from pg_constraint c where c.contype = 'f' and c.connamespace = 'public'::regnamespace
    and not exists (select 1 from pg_index i where i.indrelid = c.conrelid
      and (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] @> c.conkey
      and (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] <@ c.conkey)));

-- -----------------------------------------------------------------------------
-- Relatório
-- -----------------------------------------------------------------------------
\o
\pset footer off
select case when ok then '✅' else '❌' end as " ", nome as teste,
       case when ok then '' else coalesce(detalhe, '') end as detalhe
from teste.resultados order by n;
select count(*) filter (where ok) || ' de ' || count(*) || ' testes passaram' as resumo from teste.resultados;
do $$ begin
  if exists (select 1 from teste.resultados where not ok) then raise exception 'HÁ TESTES FALHANDO'; end if;
end $$;
