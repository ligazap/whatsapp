-- =============================================================================
--  MultiAtende — Dados de teste (seed)
--  ⚠️  ATENÇÃO: este script APAGA canais, departamentos, contatos, atendimentos
--      e mensagens antes de inserir os dados de exemplo. NÃO rode em produção.
--
--  Pré-requisito: execute schema.sql e crie pelo menos uma conta na tela de
--  login. Essa primeira conta (admin) recebe os atendimentos "ativos" do seed
--  e é vinculada a todos os departamentos.
--
--  Rode este seed ANTES de configurar o Database Webhook de envio no Supabase.
--  (Por segurança, o backend só envia mensagens com status "pendente", e o
--   seed usa "lida"/"enviada", então nada é disparado para números reais.)
-- =============================================================================

truncate table
  public.mensagens,
  public.atendimentos,
  public.contatos,
  public.usuario_departamentos,
  public.departamentos,
  public.canais
restart identity cascade;

alter sequence public.atendimentos_codigo_seq restart with 1000;

do $$
declare
  v_admin   uuid;
  v_nome    text;
  d_com uuid; d_sup uuid; d_fin uuid; d_pos uuid;
  c_pri uuid; c_sup uuid;
  ct1 uuid; ct2 uuid; ct3 uuid; ct4 uuid; ct5 uuid; ct6 uuid; ct7 uuid;
  a1 uuid; a2 uuid; a3 uuid; a4 uuid; a5 uuid; a6 uuid; a7 uuid;
begin
  select id, nome into v_admin, v_nome from public.usuarios order by criado_em limit 1;
  v_nome := coalesce(v_nome, 'Atendente');

  -- Departamentos ----------------------------------------------------------
  insert into public.departamentos (nome, cor_identificacao) values ('Comercial',  '#00a884') returning id into d_com;
  insert into public.departamentos (nome, cor_identificacao) values ('Suporte',    '#53bdeb') returning id into d_sup;
  insert into public.departamentos (nome, cor_identificacao) values ('Financeiro', '#f5a623') returning id into d_fin;
  insert into public.departamentos (nome, cor_identificacao) values ('Pós-venda',  '#c084fc') returning id into d_pos;

  if v_admin is not null then
    insert into public.usuario_departamentos (usuario_id, departamento_id)
    select v_admin, id from public.departamentos;
  end if;

  -- Canais (substitua phone_number_id_meta e token_meta pelos dados reais da Meta)
  insert into public.canais (nome, numero_whatsapp, phone_number_id_meta, token_meta, status)
  values ('WhatsApp Principal', '+55 (85) 4000-1000', 'SUBSTITUA_PHONE_NUMBER_ID_1', 'SUBSTITUA_TOKEN_META', 'ativo')
  returning id into c_pri;

  insert into public.canais (nome, numero_whatsapp, phone_number_id_meta, token_meta, status)
  values ('WhatsApp Suporte', '+55 (85) 4000-2000', 'SUBSTITUA_PHONE_NUMBER_ID_2', 'SUBSTITUA_TOKEN_META', 'ativo')
  returning id into c_sup;

  -- Contatos ---------------------------------------------------------------
  insert into public.contatos (nome, ddi, numero_telefone, email, observacoes)
  values ('Mariana Albuquerque', '55', '85991234567', 'mariana@email.com', 'Interessada no plano anual.')
  returning id into ct1;
  insert into public.contatos (nome, ddi, numero_telefone, email)
  values ('Rafael Monteiro', '55', '11987654321', 'rafael.monteiro@empresa.com.br') returning id into ct2;
  insert into public.contatos (nome, ddi, numero_telefone)
  values ('Juliana Castro', '55', '21998887766') returning id into ct3;
  insert into public.contatos (nome, ddi, numero_telefone, email, observacoes)
  values ('Carlos Henrique', '55', '85988776655', 'carlos.h@email.com', 'Cliente desde 2021. Prefere contato à tarde.')
  returning id into ct4;
  insert into public.contatos (nome, ddi, numero_telefone)
  values ('Fernanda Lima', '55', '31977665544') returning id into ct5;
  insert into public.contatos (nome, ddi, numero_telefone, email)
  values ('João Pedro Sousa', '351', '912345678', 'joao.sousa@mail.pt') returning id into ct6;
  insert into public.contatos (nome, ddi, numero_telefone)
  values ('Patrícia Gomes', '55', '85996543210') returning id into ct7;

  -- Atendimentos -----------------------------------------------------------
  -- Fila (pendentes)
  insert into public.atendimentos (contato_id, canal_id, departamento_id, status, criado_em)
  values (ct1, c_pri, d_com, 'pendente', now() - interval '25 minutes') returning id into a1;
  insert into public.atendimentos (contato_id, canal_id, departamento_id, status, criado_em)
  values (ct2, c_sup, d_sup, 'pendente', now() - interval '12 minutes') returning id into a2;
  insert into public.atendimentos (contato_id, canal_id, departamento_id, status, criado_em)
  values (ct3, c_pri, null, 'pendente', now() - interval '4 minutes') returning id into a3;

  -- Em atendimento (atribuídos ao admin, se existir)
  insert into public.atendimentos (contato_id, canal_id, departamento_id, usuario_id, status, criado_em)
  values (ct4, c_pri, d_com, v_admin,
          case when v_admin is null then 'pendente' else 'ativo' end::public.status_atendimento,
          now() - interval '2 hours') returning id into a4;
  insert into public.atendimentos (contato_id, canal_id, departamento_id, usuario_id, status, criado_em)
  values (ct5, c_pri, d_fin, v_admin,
          case when v_admin is null then 'pendente' else 'ativo' end::public.status_atendimento,
          now() - interval '1 day') returning id into a5;
  insert into public.atendimentos (contato_id, canal_id, departamento_id, usuario_id, status, criado_em)
  values (ct7, c_sup, d_pos, v_admin,
          case when v_admin is null then 'pendente' else 'ativo' end::public.status_atendimento,
          now() - interval '40 minutes') returning id into a7;

  -- Encerrado
  insert into public.atendimentos (contato_id, canal_id, departamento_id, usuario_id, status, criado_em)
  values (ct6, c_sup, d_sup, v_admin, 'pendente', now() - interval '3 days') returning id into a6;

  -- Mensagens --------------------------------------------------------------
  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a1, 'cliente', 'Mariana Albuquerque', 'Oi, boa tarde! Vi o anúncio de vocês no Instagram.', 'entregue', now() - interval '25 minutes'),
    (a1, 'cliente', 'Mariana Albuquerque', 'Queria saber os valores do plano anual para 5 usuários 🙏', 'entregue', now() - interval '24 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a2, 'cliente', 'Rafael Monteiro', 'Bom dia. O sistema está apresentando erro 502 ao exportar relatórios.', 'entregue', now() - interval '12 minutes'),
    (a2, 'cliente', 'Rafael Monteiro', 'Já tentei limpar o cache e outro navegador.', 'entregue', now() - interval '11 minutes'),
    (a2, 'cliente', 'Rafael Monteiro', 'É urgente, temos fechamento hoje.', 'entregue', now() - interval '10 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a3, 'cliente', 'Juliana Castro', 'Olá! Vocês atendem aos sábados?', 'entregue', now() - interval '4 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a4, 'sistema',   'Sistema', v_nome || ' assumiu o atendimento', 'lida', now() - interval '2 hours'),
    (a4, 'cliente',   'Carlos Henrique', 'Olá, gostaria de fazer um upgrade no meu plano.', 'lida', now() - interval '119 minutes'),
    (a4, 'atendente', v_nome, 'Olá, Carlos! Tudo bem? Claro, posso te ajudar com isso. Hoje você está no plano Essencial, certo?', 'lida', now() - interval '115 minutes'),
    (a4, 'cliente',   'Carlos Henrique', 'Isso! Quero passar para o Profissional.', 'lida', now() - interval '110 minutes'),
    (a4, 'atendente', v_nome, 'Perfeito. O Profissional sai por R$ 189/mês e inclui 10 atendentes e relatórios avançados.' || chr(10) || 'Posso gerar o link de pagamento?', 'entregue', now() - interval '105 minutes'),
    (a4, 'cliente',   'Carlos Henrique', 'Pode sim! Manda por aqui mesmo.', 'entregue', now() - interval '3 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a5, 'sistema',   'Sistema', v_nome || ' assumiu o atendimento', 'lida', now() - interval '1 day'),
    (a5, 'cliente',   'Fernanda Lima', 'Preciso da segunda via do boleto de novembro.', 'lida', now() - interval '1 day'),
    (a5, 'atendente', v_nome, 'Oi, Fernanda! Segue a segunda via: https://exemplo.com/boleto/123', 'lida', now() - interval '23 hours');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a7, 'sistema',   'Sistema', v_nome || ' assumiu o atendimento', 'lida', now() - interval '40 minutes'),
    (a7, 'cliente',   'Patrícia Gomes', 'Recebi o produto, mas veio na cor errada 😕', 'lida', now() - interval '39 minutes'),
    (a7, 'atendente', v_nome, 'Poxa, Patrícia, sinto muito! Pode me enviar o número do pedido?', 'enviada', now() - interval '35 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a6, 'cliente',   'João Pedro Sousa', 'Olá, consigo integrar com a minha loja Shopify?', 'lida', now() - interval '3 days'),
    (a6, 'atendente', v_nome, 'Olá, João! Sim, temos integração nativa. Enviei o tutorial no seu e-mail.', 'lida', now() - interval '3 days' + interval '5 minutes'),
    (a6, 'cliente',   'João Pedro Sousa', 'Obrigado, funcionou!', 'lida', now() - interval '3 days' + interval '30 minutes'),
    (a6, 'sistema',   'Sistema', 'Atendimento encerrado por ' || v_nome, 'lida', now() - interval '3 days' + interval '31 minutes');

  -- Encerra a6 (depois das mensagens, para não zerar a prévia)
  update public.atendimentos set status = 'encerrado', usuario_id = v_admin where id = a6;

  -- Ajusta contadores coerentes com as mensagens "lidas" do seed
  update public.atendimentos set nao_lidas = 0 where id in (a5, a7);
  update public.atendimentos set nao_lidas = 1 where id = a4;

  raise notice 'Seed concluído. Admin vinculado: %', coalesce(v_admin::text, 'nenhum (crie uma conta e rode o seed novamente)');
end $$;
