-- =============================================================================
--  LigaZap — Dados de teste (seed)
--
--  Popula UMA empresa com departamentos, canais, contatos, tickets e mensagens.
--  ⚠️  APAGA os canais, departamentos, contatos, atendimentos e mensagens
--      DESSA empresa antes de inserir. Outras empresas não são tocadas.
--      Não rode na empresa de um cliente real.
--
--  Empresa alvo: a do e-mail abaixo. Se ficar vazio, usa a empresa do
--  primeiro usuário cadastrado.
--
--  Rode este seed ANTES de configurar o Database Webhook de envio no Supabase.
--  (O backend só envia mensagens com status "pendente", e o seed usa
--   "lida"/"enviada"/"entregue", então nada é disparado.)
--  Os telefones usam a faixa fictícia 9 0000-00xx.
-- =============================================================================

do $$
declare
  v_email_admin text := '';   -- ex.: 'voce@empresa.com'

  v_admin uuid; v_nome text; v_emp uuid;
  d_com uuid; d_sup uuid; d_fin uuid; d_pos uuid;
  c_pri uuid; c_sup uuid;
  ct1 uuid; ct2 uuid; ct3 uuid; ct4 uuid; ct5 uuid; ct6 uuid; ct7 uuid;
  a1 uuid; a2 uuid; a3 uuid; a4 uuid; a5 uuid; a6 uuid; a7 uuid;
begin
  select id, nome, empresa_id into v_admin, v_nome, v_emp
  from public.usuarios
  where (v_email_admin = '' or email = lower(v_email_admin))
  order by criado_em limit 1;

  if v_emp is null then
    raise exception 'Nenhum usuário encontrado. Crie sua conta na tela de login e rode o seed novamente.';
  end if;

  -- Limpa só a empresa alvo ---------------------------------------------------
  delete from public.atendimentos          where empresa_id = v_emp;  -- mensagens vão em cascata
  delete from public.contatos              where empresa_id = v_emp;
  delete from public.canais                where empresa_id = v_emp;  -- segredos vão em cascata
  delete from public.usuario_departamentos where empresa_id = v_emp;
  delete from public.departamentos         where empresa_id = v_emp;

  -- Departamentos ----------------------------------------------------------
  insert into public.departamentos (empresa_id, nome, cor_identificacao) values (v_emp, 'Comercial',  '#00a884') returning id into d_com;
  insert into public.departamentos (empresa_id, nome, cor_identificacao) values (v_emp, 'Suporte',    '#53bdeb') returning id into d_sup;
  insert into public.departamentos (empresa_id, nome, cor_identificacao) values (v_emp, 'Financeiro', '#f5a623') returning id into d_fin;
  insert into public.departamentos (empresa_id, nome, cor_identificacao) values (v_emp, 'Pós-venda',  '#c084fc') returning id into d_pos;

  insert into public.usuario_departamentos (empresa_id, usuario_id, departamento_id)
  select v_emp, v_admin, id from public.departamentos where empresa_id = v_emp;

  -- Canais (troque phone_number_id_meta pelo real; o token vai pela RPC definir_token_canal)
  insert into public.canais (empresa_id, nome, numero_whatsapp, phone_number_id_meta, status)
  values (v_emp, 'WhatsApp Principal', '+55 (85) 4000-1000', 'SUBSTITUA_' || left(v_emp::text, 8) || '_1', 'ativo')
  returning id into c_pri;
  insert into public.canais (empresa_id, nome, numero_whatsapp, phone_number_id_meta, status)
  values (v_emp, 'WhatsApp Suporte', '+55 (85) 4000-2000', 'SUBSTITUA_' || left(v_emp::text, 8) || '_2', 'ativo')
  returning id into c_sup;

  -- Contatos ---------------------------------------------------------------
  insert into public.contatos (empresa_id, nome, ddi, numero_telefone, email, observacoes)
  values (v_emp, 'Mariana Albuquerque', '55', '85900000001', 'mariana@exemplo.com', 'Interessada no plano anual.') returning id into ct1;
  insert into public.contatos (empresa_id, nome, ddi, numero_telefone, email)
  values (v_emp, 'Rafael Monteiro', '55', '11900000002', 'rafael@exemplo.com') returning id into ct2;
  insert into public.contatos (empresa_id, nome, ddi, numero_telefone)
  values (v_emp, 'Juliana Castro', '55', '21900000003') returning id into ct3;
  insert into public.contatos (empresa_id, nome, ddi, numero_telefone, email, observacoes)
  values (v_emp, 'Carlos Henrique', '55', '85900000004', 'carlos@exemplo.com', 'Cliente desde 2021. Prefere contato à tarde.') returning id into ct4;
  insert into public.contatos (empresa_id, nome, ddi, numero_telefone)
  values (v_emp, 'Fernanda Lima', '55', '31900000005') returning id into ct5;
  insert into public.contatos (empresa_id, nome, ddi, numero_telefone, email)
  values (v_emp, 'João Pedro Sousa', '351', '910000006', 'joao@exemplo.pt') returning id into ct6;
  insert into public.contatos (empresa_id, nome, ddi, numero_telefone)
  values (v_emp, 'Patrícia Gomes', '55', '85900000007') returning id into ct7;

  -- Atendimentos -----------------------------------------------------------
  -- Fila (pendentes)
  insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, status, criado_em)
  values (v_emp, ct1, c_pri, d_com, 'pendente', now() - interval '25 minutes') returning id into a1;
  insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, status, criado_em)
  values (v_emp, ct2, c_sup, d_sup, 'pendente', now() - interval '12 minutes') returning id into a2;
  insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, status, criado_em)
  values (v_emp, ct3, c_pri, null, 'pendente', now() - interval '4 minutes') returning id into a3;

  -- Em atendimento com o admin
  insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, usuario_id, status, criado_em)
  values (v_emp, ct4, c_pri, d_com, v_admin, 'ativo', now() - interval '2 hours') returning id into a4;
  insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, usuario_id, status, criado_em)
  values (v_emp, ct5, c_pri, d_fin, v_admin, 'ativo', now() - interval '1 day') returning id into a5;
  insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, usuario_id, status, criado_em)
  values (v_emp, ct7, c_sup, d_pos, v_admin, 'ativo', now() - interval '40 minutes') returning id into a7;

  -- Será encerrado no fim (depois das mensagens, para não zerar a prévia)
  insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, usuario_id, status, criado_em)
  values (v_emp, ct6, c_sup, d_sup, v_admin, 'ativo', now() - interval '3 days') returning id into a6;

  -- Mensagens (empresa_id é preenchido pelo trigger a partir do ticket) ------
  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a1, 'cliente', 'Mariana Albuquerque', 'Oi, boa tarde! Vi o anúncio de vocês no Instagram.', 'entregue', now() - interval '25 minutes'),
    (a1, 'cliente', 'Mariana Albuquerque', 'Queria saber os valores do plano anual para 5 usuários 🙏', 'entregue', now() - interval '24 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a2, 'cliente', 'Rafael Monteiro', 'Bom dia. O sistema está apresentando erro 502 ao exportar relatórios.', 'entregue', now() - interval '12 minutes'),
    (a2, 'cliente', 'Rafael Monteiro', 'Já tentei limpar o cache e outro navegador.', 'entregue', now() - interval '11 minutes'),
    (a2, 'cliente', 'Rafael Monteiro', 'É urgente, temos fechamento hoje.', 'entregue', now() - interval '10 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura, enviado_em) values
    (a3, 'cliente', 'Juliana Castro', 'Olá! Vocês atendem aos sábados?', 'entregue', now() - interval '4 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura, enviado_em) values
    (a4, 'sistema',   'Sistema', null, v_nome || ' assumiu o atendimento', 'lida', now() - interval '2 hours'),
    (a4, 'cliente',   'Carlos Henrique', null, 'Olá, gostaria de fazer um upgrade no meu plano.', 'lida', now() - interval '119 minutes'),
    (a4, 'atendente', v_nome, v_admin, 'Olá, Carlos! Tudo bem? Claro, posso te ajudar com isso. Hoje você está no plano Essencial, certo?', 'lida', now() - interval '115 minutes'),
    (a4, 'cliente',   'Carlos Henrique', null, 'Isso! Quero passar para o Profissional.', 'lida', now() - interval '110 minutes'),
    (a4, 'atendente', v_nome, v_admin, 'Perfeito. O Profissional sai por R$ 189/mês e inclui 10 atendentes e relatórios avançados.' || chr(10) || 'Posso gerar o link de pagamento?', 'entregue', now() - interval '105 minutes'),
    (a4, 'cliente',   'Carlos Henrique', null, 'Pode sim! Manda por aqui mesmo.', 'entregue', now() - interval '3 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura, enviado_em) values
    (a5, 'sistema',   'Sistema', null, v_nome || ' assumiu o atendimento', 'lida', now() - interval '1 day'),
    (a5, 'cliente',   'Fernanda Lima', null, 'Preciso da segunda via do boleto de novembro.', 'lida', now() - interval '1 day'),
    (a5, 'atendente', v_nome, v_admin, 'Oi, Fernanda! Segue a segunda via: https://exemplo.com/boleto/123', 'lida', now() - interval '23 hours');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura, enviado_em) values
    (a7, 'sistema',   'Sistema', null, v_nome || ' assumiu o atendimento', 'lida', now() - interval '40 minutes'),
    (a7, 'cliente',   'Patrícia Gomes', null, 'Recebi o produto, mas veio na cor errada 😕', 'lida', now() - interval '39 minutes'),
    (a7, 'atendente', v_nome, v_admin, 'Poxa, Patrícia, sinto muito! Pode me enviar o número do pedido?', 'enviada', now() - interval '35 minutes');

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura, enviado_em) values
    (a6, 'cliente',   'João Pedro Sousa', null, 'Olá, consigo integrar com a minha loja Shopify?', 'lida', now() - interval '3 days'),
    (a6, 'atendente', v_nome, v_admin, 'Olá, João! Sim, temos integração nativa. Enviei o tutorial no seu e-mail.', 'lida', now() - interval '3 days' + interval '5 minutes'),
    (a6, 'cliente',   'João Pedro Sousa', null, 'Obrigado, funcionou!', 'lida', now() - interval '3 days' + interval '30 minutes'),
    (a6, 'sistema',   'Sistema', null, 'Atendimento encerrado por ' || v_nome, 'lida', now() - interval '3 days' + interval '31 minutes');

  update public.atendimentos set status = 'encerrado' where id = a6;

  -- Contadores coerentes com as mensagens "lidas" do seed
  update public.atendimentos set nao_lidas = 0 where id in (a5, a7);
  update public.atendimentos set nao_lidas = 1 where id = a4;

  raise notice 'Seed concluído na empresa % (admin: %).', v_emp, v_nome;
end $$;
