-- =============================================================================
--  LigaZap — Schema do banco de dados (Supabase / PostgreSQL 15+)
--  Execute este arquivo inteiro no Supabase: Dashboard → SQL Editor → New query.
--
--  Modelo multiempresa (SaaS):
--    • Cada cadastro novo (sem convite) cria a sua própria EMPRESA e vira admin dela.
--    • A equipe entra por CONVITE (link com token secreto gerado por um admin).
--    • Toda linha de negócio tem empresa_id; a RLS isola uma empresa da outra.
--    • O front-end NUNCA altera atendimentos diretamente: usa funções RPC
--      (assumir, transferir, encerrar…) que validam a regra de negócio e rodam
--      numa única transação.
--
--  O script é reexecutável (idempotente) para funções, triggers, grants e
--  políticas. Mudanças de ESTRUTURA de tabela em produção devem virar migrações.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. SCHEMA PRIVADO: funções internas (fn_*) ficam fora da API do PostgREST,
--    que só expõe o schema public. O usuário logado recebe apenas USAGE e o
--    EXECUTE das funções que as políticas RLS e os triggers precisam.
create schema if not exists privado;
revoke all on schema privado from public;
grant usage on schema privado to authenticated, service_role;

-- 1. TIPOS ENUMERADOS
-- -----------------------------------------------------------------------------
do $$ begin
  create type public.funcao_usuario as enum ('admin', 'supervisor', 'atendente');
exception when duplicate_object then null; end $$;
-- Gestor (dez/2026): entre o supervisor e o administrador. Fica em comando próprio, fora de transação,
-- porque o valor novo de um enum só pode ser usado depois de gravado.
alter type public.funcao_usuario add value if not exists 'gestor' before 'supervisor';

do $$ begin
  create type public.status_atendimento as enum ('pendente', 'ativo', 'encerrado');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.tipo_remetente as enum ('cliente', 'atendente', 'sistema');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.status_canal as enum ('ativo', 'inativo', 'desconectado');
exception when duplicate_object then null; end $$;

-- pendente  → atendente gravou, backend ainda não pegou
-- enviando  → backend reservou a mensagem e está chamando a Meta (evita envio duplo)
-- enviada   → aceita pela Meta | entregue → chegou no aparelho | lida → visualizada
-- erro      → falha no envio (ver mensagens.erro_detalhe)
do $$ begin
  create type public.status_leitura as enum ('pendente', 'enviando', 'enviada', 'entregue', 'lida', 'erro');
exception when duplicate_object then null; end $$;
alter type public.status_leitura add value if not exists 'enviando' after 'pendente';

-- -----------------------------------------------------------------------------
-- 2. TABELAS
--    Chaves estrangeiras compostas (id, empresa_id) garantem NO BANCO que um
--    atendimento nunca aponte para contato/canal/usuário de outra empresa.
-- -----------------------------------------------------------------------------

-- Empresas (clientes do SaaS)
create table if not exists public.empresas (
  id        uuid primary key default gen_random_uuid(),
  nome      text not null check (char_length(nome) between 1 and 120),
  plano     text not null default 'teste',
  ativa     boolean not null default true,   -- false = empresa suspensa (ninguém acessa)
  criado_em timestamptz not null default now()
);

-- Usuários da plataforma (espelho de auth.users com dados de negócio)
create table if not exists public.usuarios (
  id               uuid primary key default gen_random_uuid(),
  empresa_id       uuid not null references public.empresas (id) on delete cascade,
  supabase_auth_id uuid unique references auth.users (id) on delete cascade,
  nome             text not null check (char_length(nome) between 1 and 120),
  email            text not null unique,
  funcao           public.funcao_usuario not null default 'atendente',
  avatar_url       text,
  status_online    boolean not null default false,
  ativo            boolean not null default true,  -- false = acesso revogado
  criado_em        timestamptz not null default now(),
  unique (id, empresa_id)
);
create index if not exists usuarios_empresa_idx on public.usuarios (empresa_id);

-- Departamentos / setores (Comercial, Suporte, Financeiro…)
create table if not exists public.departamentos (
  id                uuid primary key default gen_random_uuid(),
  empresa_id        uuid not null references public.empresas (id) on delete cascade,
  nome              text not null check (char_length(nome) between 1 and 60),
  cor_identificacao text not null default '#00a884'
                    check (cor_identificacao ~ '^#[0-9a-fA-F]{6}$'),
  criado_em         timestamptz not null default now(),
  unique (empresa_id, nome),
  unique (id, empresa_id)
);

-- Quais departamentos cada atendente atende (controla a visibilidade da fila)
create table if not exists public.usuario_departamentos (
  usuario_id      uuid not null,
  departamento_id uuid not null,
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  primary key (usuario_id, departamento_id),
  foreign key (usuario_id, empresa_id) references public.usuarios (id, empresa_id) on delete cascade,
  foreign key (departamento_id, empresa_id) references public.departamentos (id, empresa_id) on delete cascade
);

-- Números de WhatsApp conectados (WhatsApp Business Cloud API)
create table if not exists public.canais (
  id                   uuid primary key default gen_random_uuid(),
  empresa_id           uuid not null references public.empresas (id) on delete cascade,
  nome                 text not null check (char_length(nome) between 1 and 80),
  numero_whatsapp      text not null,
  phone_number_id_meta text unique,            -- "Phone number ID" do painel da Meta
  status               public.status_canal not null default 'ativo',
  criado_em            timestamptz not null default now(),
  unique (id, empresa_id)
);

-- Token da Meta em tabela separada, SEM nenhum privilégio para o front-end.
-- Só o backend (service_role) lê. Admins gravam pela RPC definir_token_canal().
create table if not exists public.canais_segredos (
  canal_id      uuid primary key references public.canais (id) on delete cascade,
  token_meta    text,              -- legado: migrado para o Vault (token_vault_id) e apagado daqui
  atualizado_em timestamptz not null default now()
);

alter table public.canais_segredos alter column token_meta drop not null;
alter table public.canais_segredos add column if not exists token_vault_id uuid;

-- Contatos (clientes finais de cada empresa)
create table if not exists public.contatos (
  id              uuid primary key default gen_random_uuid(),
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  nome            text not null check (char_length(nome) between 1 and 120),
  ddi             text not null default '55' check (ddi ~ '^[0-9]{1,4}$'),
  numero_telefone text not null check (numero_telefone ~ '^[0-9]{4,15}$'),
  email           text,
  observacoes     text,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  unique (empresa_id, ddi, numero_telefone),
  unique (id, empresa_id)
);

-- Sequência para o código legível do ticket (#1000, #1001…)
create sequence if not exists public.atendimentos_codigo_seq start 1000;

-- Atendimentos (tickets)
create table if not exists public.atendimentos (
  id                 uuid primary key default gen_random_uuid(),
  empresa_id         uuid not null references public.empresas (id) on delete cascade,
  codigo_ticket      text not null
                     default ('#' || nextval('public.atendimentos_codigo_seq')::text),
  contato_id         uuid not null,
  canal_id           uuid not null,
  departamento_id    uuid,
  usuario_id         uuid,
  status             public.status_atendimento not null default 'pendente',
  -- Campos desnormalizados para a caixa de entrada carregar rápido (mantidos por trigger)
  ultima_mensagem    text,
  ultima_mensagem_em timestamptz,
  nao_lidas          integer not null default 0,
  criado_em          timestamptz not null default now(),
  atualizado_em      timestamptz not null default now(),
  encerrado_em       timestamptz,
  unique (empresa_id, codigo_ticket),
  unique (id, empresa_id),
  foreign key (contato_id, empresa_id) references public.contatos (id, empresa_id) on delete cascade,
  foreign key (canal_id, empresa_id) references public.canais (id, empresa_id),
  foreign key (departamento_id, empresa_id)
    references public.departamentos (id, empresa_id) on delete set null (departamento_id),
  foreign key (usuario_id, empresa_id)
    references public.usuarios (id, empresa_id) on delete set null (usuario_id)
);

create index if not exists atendimentos_empresa_status_idx on public.atendimentos (empresa_id, status);
create index if not exists atendimentos_usuario_idx      on public.atendimentos (usuario_id);
create index if not exists atendimentos_departamento_idx on public.atendimentos (departamento_id);
create index if not exists atendimentos_ultima_msg_idx   on public.atendimentos (ultima_mensagem_em desc);
create index if not exists atendimentos_empresa_criado_idx on public.atendimentos (empresa_id, criado_em);  -- relatórios por período

-- Regra de negócio: no máximo UM atendimento aberto por contato em cada canal
create unique index if not exists atendimentos_um_aberto_por_contato
  on public.atendimentos (contato_id, canal_id)
  where status in ('pendente', 'ativo');

-- Mensagens
create table if not exists public.mensagens (
  id                   uuid primary key default gen_random_uuid(),
  empresa_id           uuid not null references public.empresas (id) on delete cascade,
  atendimento_id       uuid not null,
  remetente_tipo       public.tipo_remetente not null,
  remetente_nome       text,
  remetente_usuario_id uuid references public.usuarios (id) on delete set null,
  conteudo             text not null,
  tipo                 text not null default 'text',       -- text, image, audio, document…
  status_leitura       public.status_leitura not null default 'pendente',
  wa_message_id        text unique,                        -- ID "wamid." da Meta (deduplicação)
  erro_detalhe         text,
  enviado_em           timestamptz not null default now(),
  foreign key (atendimento_id, empresa_id)
    references public.atendimentos (id, empresa_id) on delete cascade
);

create index if not exists mensagens_atendimento_idx
  on public.mensagens (atendimento_id, enviado_em desc);
-- Quando o backend reservou a mensagem para envio (detecta envio travado)
alter table public.mensagens add column if not exists processado_em timestamptz;

-- Usado pela varredura de mensagens que ficaram sem envio
create index if not exists mensagens_fila_envio_idx
  on public.mensagens (enviado_em) where status_leitura in ('pendente', 'enviando');

-- Convites para entrar numa empresa (o token em si nunca é gravado, só o hash)
create table if not exists public.convites (
  id          uuid primary key default gen_random_uuid(),
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  email       text not null,
  funcao      public.funcao_usuario not null default 'atendente',
  token_hash  text not null unique,
  criado_por  uuid references public.usuarios (id) on delete set null,
  criado_em   timestamptz not null default now(),
  expira_em   timestamptz not null default now() + interval '7 days',
  usado_em    timestamptz
);
create index if not exists convites_empresa_idx on public.convites (empresa_id);

-- Sinais de mudança de atendimento.
-- O Realtime só entrega eventos de linhas que a pessoa AINDA enxerga: quando outro
-- atendente assume um ticket da fila, quem não é responsável deixa de vê-lo e nunca
-- recebe o UPDATE (o ticket ficaria "fantasma" na fila). Este sinal é visível para
-- toda a empresa e avisa o front-end para recarregar o ticket.
create table if not exists public.atendimentos_sinais (
  atendimento_id uuid primary key,
  empresa_id     uuid not null references public.empresas (id) on delete cascade,
  status         public.status_atendimento not null,
  alterado_em    timestamptz not null default now()
);

-- Status da Meta que chegaram ANTES de o backend gravar o wa_message_id da
-- mensagem (corrida comum: o "sent" chega antes da resposta do envio).
-- Só o backend usa (RLS ligada, nenhuma política, nenhum grant ao front).
create table if not exists public.status_orfaos (
  wa_message_id text not null,
  status        public.status_leitura not null,
  erro_detalhe  text,
  recebido_em   timestamptz not null default now(),
  primary key (wa_message_id, status)
);

-- Diário das chamadas recebidas pelo backend (Meta, banco, varredura), para
-- diagnóstico: mostra se a Meta está chegando e por que algo foi recusado.
-- Guardado por 7 dias. Só o backend usa (RLS ligada, sem políticas nem grants).
create table if not exists public.webhook_registros (
  id          bigint generated always as identity primary key,
  recebido_em timestamptz not null default now(),
  origem      text not null,
  http_status integer not null,
  detalhe     text
);
create index if not exists webhook_registros_recebido_idx on public.webhook_registros (recebido_em desc);

-- Modelos de mensagem (templates) aprovados pela Meta, sincronizados pelo backend.
-- Fora da janela de 24 h desde a última mensagem do cliente, só modelos são aceitos.
alter table public.canais add column if not exists waba_id_meta text;  -- conta do WhatsApp (WABA) do número

create table if not exists public.modelos_mensagem (
  id             uuid primary key default gen_random_uuid(),
  empresa_id     uuid not null references public.empresas (id) on delete cascade,
  canal_id       uuid not null,
  meta_id        text not null,
  nome           text not null,
  idioma         text not null,
  categoria      text,
  status         text not null,                 -- APPROVED, PENDING, REJECTED, PAUSED, DISABLED…
  corpo          text,                          -- texto do corpo com {{1}}, {{2}}…
  qtd_parametros integer not null default 0,
  suportado      boolean not null default true, -- false: cabeçalho com mídia/variável, botão com variável etc.
  componentes    jsonb not null default '[]'::jsonb,
  atualizado_em  timestamptz not null default now(),
  unique (canal_id, nome, idioma),
  foreign key (canal_id, empresa_id) references public.canais (id, empresa_id) on delete cascade
);
create index if not exists modelos_mensagem_empresa_idx on public.modelos_mensagem (empresa_id);

-- Quando o cliente escreveu pela última vez (abre a janela de 24 h)
alter table public.atendimentos add column if not exists ultima_msg_cliente_em timestamptz;
update public.atendimentos a set ultima_msg_cliente_em = m.ultima
from (select atendimento_id, max(enviado_em) as ultima from public.mensagens
      where remetente_tipo = 'cliente' group by atendimento_id) m
where m.atendimento_id = a.id and a.ultima_msg_cliente_em is null;

-- Mensagens enviadas a partir de um modelo
alter table public.mensagens add column if not exists modelo_id uuid references public.modelos_mensagem (id) on delete set null;
alter table public.mensagens add column if not exists modelo_parametros jsonb;

-- Respostas rápidas (mensagens predefinidas), usadas com "/" no campo de mensagem
create table if not exists public.respostas_rapidas (
  id         uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references public.empresas (id) on delete cascade,
  atalho     text not null check (atalho ~ '^[a-z0-9_-]{1,30}$'),
  conteudo   text not null check (char_length(conteudo) between 1 and 4096),
  criado_em  timestamptz not null default now(),
  unique (empresa_id, atalho)
);

-- Notas internas do atendimento (a equipe vê; o cliente nunca recebe)
create table if not exists public.anotacoes (
  id             uuid primary key default gen_random_uuid(),
  empresa_id     uuid not null references public.empresas (id) on delete cascade,
  atendimento_id uuid not null,
  usuario_id     uuid references public.usuarios (id) on delete set null,
  autor_nome     text,
  texto          text not null check (char_length(texto) between 1 and 2000),
  criado_em      timestamptz not null default now(),
  foreign key (atendimento_id, empresa_id) references public.atendimentos (id, empresa_id) on delete cascade
);
create index if not exists anotacoes_atendimento_idx on public.anotacoes (atendimento_id, criado_em);

-- Saudação enviada automaticamente quando alguém assume um ticket da fila.
-- Variáveis: {{atendente}} e {{cliente}} (primeiro nome). Vazio = desligada.
alter table public.empresas add column if not exists saudacao_automatica text
  check (saudacao_automatica is null or char_length(saudacao_automatica) <= 1000);
-- Mensagens automáticas de encerramento (ao finalizar) e de transferência (ao mudar de equipe/atendente)
alter table public.empresas add column if not exists mensagem_encerramento text
  check (mensagem_encerramento is null or char_length(mensagem_encerramento) <= 1000);
alter table public.empresas add column if not exists mensagem_transferencia text
  check (mensagem_transferencia is null or char_length(mensagem_transferencia) <= 1000);
-- Aviso de alta demanda: quando a fila da equipe chega a N pessoas, quem está esperando recebe 1 aviso
alter table public.empresas add column if not exists alta_demanda_limite int
  check (alta_demanda_limite is null or alta_demanda_limite between 2 and 500);
alter table public.empresas add column if not exists alta_demanda_mensagem text
  check (alta_demanda_mensagem is null or char_length(alta_demanda_mensagem) <= 1000);
alter table public.atendimentos add column if not exists alta_demanda_avisada_em timestamptz;
-- Foto do usuário: imagem pequena (o painel reduz para 160 px) guardada como data URL, sem Storage público
do $$ begin
  alter table public.usuarios add constraint usuarios_avatar_check check (avatar_url is null or (
    char_length(avatar_url) <= 60000 and avatar_url ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$'));
exception when duplicate_object then null; end $$;

-- Quando o responsável atual assumiu (cronômetro do atendimento no painel)
alter table public.atendimentos add column if not exists assumido_em timestamptz;

-- Primeira vez que o ticket foi assumido (TME = primeiro_atendimento_em - criado_em)
alter table public.atendimentos add column if not exists primeiro_atendimento_em timestamptz;
update public.atendimentos set primeiro_atendimento_em = coalesce(assumido_em, criado_em)
where primeiro_atendimento_em is null and status <> 'pendente';

-- Etiquetas (tags) de contato
create table if not exists public.etiquetas (
  id                uuid primary key default gen_random_uuid(),
  empresa_id        uuid not null references public.empresas (id) on delete cascade,
  nome              text not null check (char_length(nome) between 1 and 40),
  cor_identificacao text not null default '#53bdeb' check (cor_identificacao ~ '^#[0-9a-fA-F]{6}$'),
  criado_em         timestamptz not null default now(),
  unique (empresa_id, nome),
  unique (id, empresa_id)
);

create table if not exists public.contato_etiquetas (
  contato_id  uuid not null,
  etiqueta_id uuid not null,
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  primary key (contato_id, etiqueta_id),
  foreign key (contato_id, empresa_id) references public.contatos (id, empresa_id) on delete cascade,
  foreign key (etiqueta_id, empresa_id) references public.etiquetas (id, empresa_id) on delete cascade
);

-- Grupos de contatos (ex.: "Pacientes em tratamento", "Fornecedores"); gestores criam, a equipe inclui contatos
create table if not exists public.grupos_contatos (
  id                uuid primary key default gen_random_uuid(),
  empresa_id        uuid not null references public.empresas (id) on delete cascade,
  nome              text not null check (char_length(btrim(nome)) between 1 and 60),
  cor_identificacao text not null default '#00a884' check (cor_identificacao ~ '^#[0-9a-fA-F]{6}$'),
  criado_em         timestamptz not null default now(),
  unique (empresa_id, nome),
  unique (id, empresa_id)
);

create table if not exists public.grupo_contato_membros (
  grupo_id   uuid not null,
  contato_id uuid not null,
  empresa_id uuid not null references public.empresas (id) on delete cascade,
  criado_em  timestamptz not null default now(),
  primary key (grupo_id, contato_id),
  foreign key (grupo_id, empresa_id)   references public.grupos_contatos (id, empresa_id) on delete cascade,
  foreign key (contato_id, empresa_id) references public.contatos (id, empresa_id) on delete cascade
);
create index if not exists grupo_contato_membros_contato_idx on public.grupo_contato_membros (contato_id);

-- Contatos vinculados (ex.: paciente e responsável, dois números da mesma pessoa).
-- Um registro por par, com o menor id primeiro, para não duplicar o vínculo.
create table if not exists public.contato_vinculos (
  contato_id   uuid not null,
  vinculado_id uuid not null,
  empresa_id   uuid not null references public.empresas (id) on delete cascade,
  relacao      text check (relacao is null or char_length(relacao) <= 40),
  criado_em    timestamptz not null default now(),
  primary key (contato_id, vinculado_id),
  check (contato_id < vinculado_id),
  foreign key (contato_id, empresa_id)   references public.contatos (id, empresa_id) on delete cascade,
  foreign key (vinculado_id, empresa_id) references public.contatos (id, empresa_id) on delete cascade
);
create index if not exists contato_vinculos_vinculado_idx on public.contato_vinculos (vinculado_id);

-- LGPD: registro das ações sobre dados pessoais (exportar, anonimizar, excluir, prazo de guarda).
-- Sem FK para o contato: o registro sobrevive à exclusão. Só administradores leem; ninguém grava pelo painel.
create table if not exists public.registros_lgpd (
  id          bigserial primary key,
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  usuario_id  uuid,               -- quem fez (null = rotina automática)
  usuario_nome text,
  acao        text not null check (acao in ('exportar_contato', 'anonimizar_contato', 'excluir_contato', 'prazo_de_guarda')),
  contato_id  uuid,
  detalhe     jsonb not null default '{}'::jsonb,
  criado_em   timestamptz not null default now()
);
create index if not exists registros_lgpd_empresa_idx on public.registros_lgpd (empresa_id, criado_em desc);

-- Arquivos do Storage a apagar (mensagem excluída ou anonimizada). O backend esvazia na varredura.
create table if not exists public.midias_remover (
  caminho    text primary key,
  empresa_id uuid not null,  -- sem FK: precisa aceitar arquivos de uma empresa que está sendo apagada
  pedido_em  timestamptz not null default now()
);
create index if not exists midias_remover_empresa_idx on public.midias_remover (empresa_id);

-- Funções do WhatsApp: reações, dados estruturados (localização, contatos), leitura e "digitando…"
alter table public.mensagens add column if not exists dados jsonb;            -- localização / contatos recebidos
alter table public.mensagens add column if not exists reacao_cliente text;    -- emoji com que o cliente reagiu
alter table public.mensagens add column if not exists reacao_equipe text;     -- emoji com que a empresa reagiu
alter table public.atendimentos add column if not exists lido_wa_id text;     -- última mensagem do cliente marcada como lida na Meta
alter table public.atendimentos add column if not exists digitando_em timestamptz;
alter table public.empresas add column if not exists confirmar_leitura boolean not null default true;

-- Lote 2 do WhatsApp: encaminhada, horários de entrega/leitura e favoritas
alter table public.mensagens add column if not exists encaminhada boolean not null default false;
alter table public.mensagens add column if not exists entregue_em timestamptz;
alter table public.mensagens add column if not exists lida_em timestamptz;

create table if not exists public.mensagens_favoritas (
  usuario_id  uuid not null references public.usuarios (id) on delete cascade,  -- padrão: quem está logado (definido na seção 5.14)
  mensagem_id uuid not null references public.mensagens (id) on delete cascade,
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  criado_em   timestamptz not null default now(),
  primary key (usuario_id, mensagem_id)
);
create index if not exists mensagens_favoritas_mensagem_idx on public.mensagens_favoritas (mensagem_id);
create index if not exists mensagens_favoritas_empresa_idx on public.mensagens_favoritas (empresa_id);

-- Mensagens agendadas (para 1 ou mais contatos). Criadas e canceladas só por RPC; o pg_cron envia.
create table if not exists public.agendamentos (
  id              uuid primary key default gen_random_uuid(),
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  criado_por      uuid references public.usuarios (id) on delete set null,
  canal_id        uuid not null,
  departamento_id uuid,
  enviar_em       timestamptz not null,
  tipo            text not null check (tipo in ('texto', 'modelo')),
  conteudo        text check (conteudo is null or char_length(conteudo) between 1 and 4096),
  modelo_id       uuid references public.modelos_mensagem (id) on delete set null,
  parametros      text[],
  status          text not null default 'agendado' check (status in ('agendado', 'processando', 'concluido', 'cancelado')),
  criado_em       timestamptz not null default now(),
  processado_em   timestamptz,
  unique (id, empresa_id),
  foreign key (canal_id, empresa_id) references public.canais (id, empresa_id) on delete cascade,
  foreign key (departamento_id, empresa_id) references public.departamentos (id, empresa_id) on delete set null (departamento_id)
);
create index if not exists agendamentos_fila_idx on public.agendamentos (enviar_em) where status = 'agendado';
create index if not exists agendamentos_empresa_idx on public.agendamentos (empresa_id, enviar_em desc);
create index if not exists agendamentos_criado_por_idx on public.agendamentos (criado_por);
create index if not exists agendamentos_modelo_idx on public.agendamentos (modelo_id);
create index if not exists agendamentos_canal_idx on public.agendamentos (canal_id, empresa_id);
create index if not exists agendamentos_departamento_idx on public.agendamentos (departamento_id, empresa_id);

create table if not exists public.agendamento_destinos (
  id              uuid primary key default gen_random_uuid(),
  agendamento_id  uuid not null,
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  contato_id      uuid not null,
  status          text not null default 'pendente' check (status in ('pendente', 'enviado', 'ignorado', 'falhou', 'cancelado')),
  atendimento_id  uuid,
  detalhe         text,
  processado_em   timestamptz,
  unique (agendamento_id, contato_id),
  foreign key (agendamento_id, empresa_id) references public.agendamentos (id, empresa_id) on delete cascade,
  foreign key (contato_id, empresa_id) references public.contatos (id, empresa_id) on delete cascade,
  foreign key (atendimento_id, empresa_id) references public.atendimentos (id, empresa_id) on delete set null (atendimento_id)
);
create index if not exists agendamento_destinos_contato_idx on public.agendamento_destinos (contato_id, empresa_id);
create index if not exists agendamento_destinos_atendimento_idx on public.agendamento_destinos (atendimento_id, empresa_id);
create index if not exists agendamento_destinos_empresa_idx on public.agendamento_destinos (empresa_id);
create index if not exists agendamento_destinos_agendamento_idx on public.agendamento_destinos (agendamento_id, empresa_id);
create index if not exists agendamento_destinos_pendentes_idx on public.agendamento_destinos (agendamento_id) where status = 'pendente';

-- Agendamentos 2.0: repetição, ritmo de envio e arquivo anexo.
--   repetir: nao | diario | dias_uteis (seg–sex, pula feriados) | semanal | mensal, até repetir_ate (data local).
--   Cada envio da série é um agendamento próprio (serie_id = o primeiro), criado quando o anterior termina.
--   por_minuto: quantos contatos recebem por minuto (lotes grandes sem disparar tudo de uma vez).
--   midia_*: arquivo em <empresa>/agendamentos/<uuid>/<arquivo>, enviado com o texto como legenda.
alter table public.agendamentos add column if not exists repetir text not null default 'nao';
alter table public.agendamentos add column if not exists repetir_ate date;
alter table public.agendamentos add column if not exists serie_id uuid;
alter table public.agendamentos add column if not exists ocorrencia int not null default 1;
alter table public.agendamentos add column if not exists por_minuto int not null default 200;
alter table public.agendamentos add column if not exists midia_caminho text;
alter table public.agendamentos add column if not exists midia_mime text;
alter table public.agendamentos add column if not exists midia_nome text;
alter table public.agendamentos add column if not exists midia_tamanho bigint;
alter table public.agendamentos add column if not exists editado_em timestamptz;
do $$ begin
  alter table public.agendamentos add constraint agendamentos_repetir_check
    check (repetir in ('nao', 'diario', 'dias_uteis', 'semanal', 'mensal'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.agendamentos add constraint agendamentos_por_minuto_check check (por_minuto between 1 and 200);
exception when duplicate_object then null; end $$;
create index if not exists agendamentos_serie_idx on public.agendamentos (serie_id) where serie_id is not null;
create index if not exists agendamentos_midia_idx on public.agendamentos (midia_caminho) where midia_caminho is not null;

-- Lista como no IZ.chat: quem mandou a última mensagem e o status dela (ticks na prévia)
alter table public.atendimentos add column if not exists ultima_mensagem_id uuid;
alter table public.atendimentos add column if not exists ultima_remetente text;
alter table public.atendimentos add column if not exists ultima_status text;

-- Anotações 2.0: do CONTATO (aparecem em todos os atendimentos dele), com tipo, fixar, lembrete e conclusão
alter table public.anotacoes add column if not exists contato_id uuid;
alter table public.anotacoes add column if not exists tipo text not null default 'info';
alter table public.anotacoes add column if not exists fixada boolean not null default false;
alter table public.anotacoes add column if not exists lembrete_em timestamptz;
alter table public.anotacoes add column if not exists lembrete_avisado_em timestamptz;
alter table public.anotacoes add column if not exists concluida_em timestamptz;
alter table public.anotacoes add column if not exists editado_em timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'anotacoes_tipo_check') then
    alter table public.anotacoes add constraint anotacoes_tipo_check check (tipo in ('info', 'importante', 'pendencia'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'anotacoes_contato_empresa_fkey') then
    update public.anotacoes n set contato_id = a.contato_id from public.atendimentos a where a.id = n.atendimento_id and n.contato_id is null;
    alter table public.anotacoes add constraint anotacoes_contato_empresa_fkey
      foreign key (contato_id, empresa_id) references public.contatos (id, empresa_id) on delete cascade;
  end if;
end $$;
create index if not exists anotacoes_contato_idx on public.anotacoes (contato_id, empresa_id);
create index if not exists anotacoes_lembretes_idx on public.anotacoes (usuario_id, lembrete_em)
  where lembrete_em is not null and lembrete_avisado_em is null;

-- Prazo de guarda das conversas encerradas (null = guardar sem prazo)
alter table public.empresas add column if not exists retencao_dias int
  check (retencao_dias is null or retencao_dias between 30 and 3650);
alter table public.atendimentos add column if not exists dados_removidos_em timestamptz;

-- O atendente escolhe de quais equipes (departamentos) recebe a fila
alter table public.usuario_departamentos add column if not exists recebendo boolean not null default true;

-- Motivos configuráveis por empresa: de encerramento (tabulação) e de pausa
create table if not exists public.motivos (
  id         uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references public.empresas (id) on delete cascade,
  tipo       text not null check (tipo in ('encerramento', 'pausa')),
  nome       text not null check (char_length(nome) between 1 and 80),
  ordem      integer not null default 0,
  ativo      boolean not null default true,
  criado_em  timestamptz not null default now(),
  unique (empresa_id, tipo, nome)
);
alter table public.atendimentos add column if not exists motivo_encerramento_id uuid
  references public.motivos (id) on delete set null;

-- Fila de espera: quando entrou na fila e qual posição já foi avisada ao cliente
alter table public.atendimentos add column if not exists entrou_fila_em timestamptz;
alter table public.atendimentos add column if not exists posicao_avisada integer;
alter table public.atendimentos add column if not exists posicao_avisada_em timestamptz;
update public.atendimentos set entrou_fila_em = criado_em where status = 'pendente' and entrou_fila_em is null;
-- Mensagem com {{posicao}}; vazio = desligada. Atualização no máximo a cada N minutos.
alter table public.empresas add column if not exists fila_mensagem text
  check (fila_mensagem is null or char_length(fila_mensagem) <= 500);
alter table public.empresas add column if not exists fila_intervalo_min integer not null default 10
  check (fila_intervalo_min between 1 and 240);

-- Pausa do atendente com motivo
alter table public.usuarios add column if not exists pausa_motivo text;
alter table public.usuarios add column if not exists pausa_desde timestamptz;

-- Pausas editáveis: duração limite e janela de horário em que a pausa pode ser usada
alter table public.motivos add column if not exists duracao_max_min int check (duracao_max_min is null or duracao_max_min between 1 and 480);
alter table public.motivos add column if not exists horario_inicio time;
alter table public.motivos add column if not exists horario_fim time;
alter table public.usuarios add column if not exists pausa_motivo_id uuid;
alter table public.usuarios add column if not exists pausa_limite_min int;

-- Histórico das pausas (para relatórios e para o gestor ver quem passou do tempo)
-- Escala de pausas POR ATENDENTE: cada pessoa tem o seu horário para cada pausa (evita a equipe
-- inteira em pausa ao mesmo tempo). Sem escala para a pausa, vale a janela geral da pausa.
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'motivos_id_empresa_key') then
    alter table public.motivos add constraint motivos_id_empresa_key unique (id, empresa_id);
  end if;
end $$;
create table if not exists public.pausas_escala (
  id          uuid primary key default gen_random_uuid(),
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  usuario_id  uuid not null,
  motivo_id   uuid not null,
  horario     time not null,
  duracao_min int check (duracao_min is null or duracao_min between 1 and 480),  -- vazio = limite da pausa
  dias        smallint[] not null default '{1,2,3,4,5}' check (dias <@ '{1,2,3,4,5,6,7}' and cardinality(dias) between 1 and 7),
  criado_em   timestamptz not null default now(),
  unique (usuario_id, motivo_id, horario),
  foreign key (usuario_id, empresa_id) references public.usuarios (id, empresa_id) on delete cascade,
  foreign key (motivo_id, empresa_id) references public.motivos (id, empresa_id) on delete cascade
);
create index if not exists pausas_escala_usuario_idx on public.pausas_escala (usuario_id, empresa_id);
create index if not exists pausas_escala_motivo_idx on public.pausas_escala (motivo_id, empresa_id);
create index if not exists pausas_escala_empresa_idx on public.pausas_escala (empresa_id);

create table if not exists public.pausas_registro (
  id           uuid primary key default gen_random_uuid(),
  empresa_id   uuid not null references public.empresas (id) on delete cascade,
  usuario_id   uuid not null,
  motivo_id    uuid references public.motivos (id) on delete set null,
  motivo_nome  text not null,
  limite_min   int,
  inicio       timestamptz not null default now(),
  fim          timestamptz,
  foreign key (usuario_id, empresa_id) references public.usuarios (id, empresa_id) on delete cascade
);
create index if not exists pausas_registro_usuario_idx on public.pausas_registro (usuario_id, empresa_id);
create index if not exists pausas_registro_empresa_idx on public.pausas_registro (empresa_id, inicio desc);
create index if not exists pausas_registro_motivo_idx on public.pausas_registro (motivo_id);
create index if not exists pausas_registro_aberta_idx on public.pausas_registro (usuario_id) where fim is null;


-- Variáveis do atendimento (campos personalizados por empresa, ex.: "Nome do Paciente").
-- Valores ficam em atendimentos.variaveis = {"<campo_id>": "valor"}; o front grava pela RPC definir_variavel.
create table if not exists public.campos_personalizados (
  id         uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references public.empresas (id) on delete cascade,
  rotulo     text not null check (char_length(rotulo) between 1 and 60),
  ordem      integer not null default 0,
  ativo      boolean not null default true,
  criado_em  timestamptz not null default now(),
  unique (empresa_id, rotulo)
);
alter table public.atendimentos add column if not exists variaveis jsonb not null default '{}'::jsonb;

-- Horário de atendimento: padrão da empresa, com ajuste opcional por equipe (nulo = herda).
-- dias_semana: 1 = segunda … 7 = domingo (ISO). Fuso padrão: Nordeste (UTC−3, sem horário de verão).
alter table public.empresas add column if not exists horario_inicio time;
alter table public.empresas add column if not exists horario_fim time;
alter table public.empresas add column if not exists dias_semana smallint[] not null default '{1,2,3,4,5}';
alter table public.empresas add column if not exists fuso text not null default 'America/Fortaleza';
alter table public.empresas add column if not exists mensagem_fora_expediente text
  check (mensagem_fora_expediente is null or char_length(mensagem_fora_expediente) <= 1000);
alter table public.departamentos add column if not exists horario_inicio time;
alter table public.departamentos add column if not exists horario_fim time;
alter table public.departamentos add column if not exists dias_semana smallint[];
alter table public.atendimentos add column if not exists fora_expediente_avisado_em timestamptz;

-- Fuso da empresa: só fusos do Brasil (o painel mostra uma lista)
do $$ begin
  alter table public.empresas add constraint empresas_fuso_brasil check (fuso in (
    'America/Noronha', 'America/Fortaleza', 'America/Recife', 'America/Maceio', 'America/Bahia',
    'America/Araguaina', 'America/Belem', 'America/Santarem', 'America/Sao_Paulo', 'America/Campo_Grande',
    'America/Cuiaba', 'America/Porto_Velho', 'America/Boa_Vista', 'America/Manaus', 'America/Eirunepe',
    'America/Rio_Branco'));
exception when duplicate_object then null; end $$;

-- Feriados: no dia, a empresa fica fora do expediente (só vale com horário configurado).
-- anual = repete todo ano no mesmo dia e mês (datas fixas); datas móveis são cadastradas por ano.
create table if not exists public.feriados (
  id         uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references public.empresas (id) on delete cascade,
  data       date not null,
  nome       text not null check (char_length(nome) between 1 and 80),
  anual      boolean not null default false,
  criado_em  timestamptz not null default now(),
  unique (empresa_id, data)
);
alter table public.empresas add column if not exists mensagem_feriado text
  check (mensagem_feriado is null or char_length(mensagem_feriado) <= 1000);

-- Histórico de alterações das configurações (quem mudou o quê e quando). Gravado só por trigger;
-- administradores leem; guardado por 1 ano.
create table if not exists public.config_registros (
  id           bigserial primary key,
  empresa_id   uuid not null references public.empresas (id) on delete cascade,
  usuario_id   uuid,
  usuario_nome text,
  secao        text not null,
  acao         text not null check (acao in ('criou', 'alterou', 'apagou')),
  item         text,
  alteracoes   jsonb not null default '{}'::jsonb,
  criado_em    timestamptz not null default now()
);
create index if not exists config_registros_empresa_idx on public.config_registros (empresa_id, criado_em desc);

-- Planos e licenças (licença mista) ------------------------------------------
-- Valor mensal = valor fixo da empresa + valor por atendente × licenças contratadas (sem limite = usuários ativos).
-- Cada usuário ativo usa 1 licença. Catálogo e licenças são do fornecedor (só por RPC, fora do painel do cliente).
create table if not exists public.planos (
  id               uuid primary key default gen_random_uuid(),
  nome             text not null unique check (char_length(nome) between 1 and 40),
  valor_base       numeric(10, 2) not null default 0 check (valor_base >= 0),
  valor_atendente  numeric(10, 2) not null default 0 check (valor_atendente >= 0),
  ativo            boolean not null default true,
  criado_em        timestamptz not null default now()
);
alter table public.empresas add column if not exists plano_id uuid references public.planos (id) on delete restrict;
create index if not exists empresas_plano_idx on public.empresas (plano_id);
alter table public.empresas add column if not exists licencas int check (licencas is null or licencas between 1 and 10000);
alter table public.empresas add column if not exists licenca_ate date;

-- Perfis de permissão: permissões EXTRAS para atendentes (administradores e gestores têm todas; supervisores, todas menos gerenciar respostas).
create table if not exists public.perfis_acesso (
  id          uuid primary key default gen_random_uuid(),
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  nome        text not null check (char_length(nome) between 1 and 40),
  permissoes  text[] not null default '{}' check (permissoes <@ array['ver_todas_filas', 'relatorios_empresa', 'agendar_em_massa',
                'gerenciar_contatos', 'gerenciar_respostas', 'painel_supervisao']::text[]),
  criado_em   timestamptz not null default now(),
  unique (empresa_id, nome),
  unique (id, empresa_id)
);
alter table public.usuarios add column if not exists perfil_acesso_id uuid;
do $$ begin
  alter table public.usuarios add constraint usuarios_perfil_acesso_fk
    foreign key (perfil_acesso_id, empresa_id) references public.perfis_acesso (id, empresa_id) on delete set null (perfil_acesso_id);
exception when duplicate_object then null; end $$;
create index if not exists usuarios_perfil_acesso_idx on public.usuarios (perfil_acesso_id, empresa_id);

-- Respostas rápidas por equipe (nula = todas) e com arquivo anexo em <empresa>/respostas/<uuid>/<arquivo>
alter table public.respostas_rapidas add column if not exists departamento_id uuid;
do $$ begin
  alter table public.respostas_rapidas add constraint respostas_departamento_fk
    foreign key (departamento_id, empresa_id) references public.departamentos (id, empresa_id) on delete set null (departamento_id);
exception when duplicate_object then null; end $$;
create index if not exists respostas_departamento_idx on public.respostas_rapidas (departamento_id, empresa_id);
alter table public.respostas_rapidas add column if not exists midia_caminho text;
alter table public.respostas_rapidas add column if not exists midia_mime text;
alter table public.respostas_rapidas add column if not exists midia_nome text check (midia_nome is null or char_length(midia_nome) <= 200);
alter table public.respostas_rapidas add column if not exists midia_tamanho bigint;

-- Saúde do número na Meta (gravada pelo backend: botão "Testar conexão" e a cada hora)
alter table public.canais add column if not exists meta_qualidade text;        -- GREEN, YELLOW, RED, UNKNOWN
alter table public.canais add column if not exists meta_limite text;           -- TIER_250, TIER_1K, TIER_10K…
alter table public.canais add column if not exists meta_nome_verificado text;
alter table public.canais add column if not exists meta_nome_status text;      -- APPROVED, PENDING_REVIEW…
alter table public.canais add column if not exists meta_status text;           -- CONNECTED, FLAGGED, RESTRICTED…
alter table public.canais add column if not exists meta_verificado_em timestamptz;
alter table public.canais add column if not exists meta_erro text;
-- Perfil comercial do número no WhatsApp (o que o paciente vê): lido e alterado pelo backend na Graph API
alter table public.canais add column if not exists meta_perfil jsonb;          -- about, description, address, email, websites, vertical, foto_url
alter table public.canais add column if not exists meta_perfil_em timestamptz;
alter table public.canais add column if not exists meta_perfil_erro text;
-- Pedidos de alteração do perfil (com a foto em base64): só o backend lê; apagados depois do envio
create table if not exists public.canais_perfil_pedidos (
  id         uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references public.empresas (id) on delete cascade,
  canal_id   uuid not null references public.canais (id) on delete cascade,
  dados      jsonb not null default '{}',
  foto       text check (foto is null or char_length(foto) <= 3000000),
  criado_por uuid references public.usuarios (id) on delete set null,
  criado_em  timestamptz not null default now()
);
create index if not exists canais_perfil_pedidos_canal_idx on public.canais_perfil_pedidos (canal_id);
create index if not exists canais_perfil_pedidos_empresa_idx on public.canais_perfil_pedidos (empresa_id);
create index if not exists canais_perfil_pedidos_usuario_idx on public.canais_perfil_pedidos (criado_por);

-- Pedidos de modelo de mensagem feitos pelo painel e enviados à Meta pelo backend
create table if not exists public.modelos_pedidos (
  id          uuid primary key default gen_random_uuid(),
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  canal_id    uuid not null,
  nome        text not null check (nome ~ '^[a-z0-9_]+$' and char_length(nome) <= 512),
  idioma      text not null default 'pt_BR' check (idioma in ('pt_BR', 'en_US', 'es')),
  categoria   text not null check (categoria in ('UTILITY', 'MARKETING')),
  corpo       text not null check (char_length(corpo) between 1 and 1024),
  exemplos    text[] not null default '{}',
  status      text not null default 'pendente' check (status in ('pendente', 'enviado', 'erro')),
  erro        text,
  meta_id     text,
  criado_por  uuid references public.usuarios (id) on delete set null,
  criado_em   timestamptz not null default now(),
  enviado_em  timestamptz,
  foreign key (canal_id, empresa_id) references public.canais (id, empresa_id) on delete cascade
);
create index if not exists modelos_pedidos_canal_idx on public.modelos_pedidos (canal_id, empresa_id);
create index if not exists modelos_pedidos_empresa_idx on public.modelos_pedidos (empresa_id, criado_em desc);
create index if not exists modelos_pedidos_criado_por_idx on public.modelos_pedidos (criado_por);

-- Alertas de pausa com o LigaZap fechado (Web Push): cada navegador/aplicativo instalado que a pessoa
-- autorizou. O endpoint e as chaves são do serviço de push do navegador (não são segredos da empresa,
-- mas só a própria pessoa e o backend leem).
create table if not exists public.push_inscricoes (
  id            uuid primary key default gen_random_uuid(),
  empresa_id    uuid not null references public.empresas (id) on delete cascade,
  usuario_id    uuid not null,
  endpoint      text not null unique check (endpoint ~ '^https://' and char_length(endpoint) <= 1000),
  p256dh        text not null check (char_length(p256dh) <= 200),
  auth          text not null check (char_length(auth) <= 100),
  agente        text check (agente is null or char_length(agente) <= 200),
  criado_em     timestamptz not null default now(),
  usado_em      timestamptz,
  foreign key (usuario_id, empresa_id) references public.usuarios (id, empresa_id) on delete cascade
);
create index if not exists push_inscricoes_usuario_idx on public.push_inscricoes (usuario_id, empresa_id);
create index if not exists push_inscricoes_empresa_idx on public.push_inscricoes (empresa_id);
-- Alertas já enviados (não repete o mesmo aviso se o pg_cron rodar duas vezes no mesmo minuto)
create table if not exists public.push_enviados (
  usuario_id  uuid not null references public.usuarios (id) on delete cascade,
  chave       text not null,
  enviado_em  timestamptz not null default now(),
  primary key (usuario_id, chave)
);
create index if not exists push_enviados_em_idx on public.push_enviados (enviado_em);

-- Pausa da escala dispensada no dia por um gestor (o atendente não pode pular a pausa, só postergar de 5 em 5 min)
create table if not exists public.pausas_dispensas (
  id             uuid primary key default gen_random_uuid(),
  empresa_id     uuid not null references public.empresas (id) on delete cascade,
  escala_id      uuid not null references public.pausas_escala (id) on delete cascade,
  usuario_id     uuid not null references public.usuarios (id) on delete cascade,
  data           date not null,
  dispensado_por uuid references public.usuarios (id) on delete set null,
  criado_em      timestamptz not null default now(),
  unique (escala_id, data)
);
create index if not exists pausas_dispensas_empresa_idx on public.pausas_dispensas (empresa_id, data);
create index if not exists pausas_dispensas_usuario_idx on public.pausas_dispensas (usuario_id);
create index if not exists pausas_dispensas_por_idx on public.pausas_dispensas (dispensado_por);

-- Pausa da escala postergada pelo próprio atendente ("Postergar 5 min"). Fica no banco para que o aviso
-- do novo horário também chegue por Web Push e pelo alerta da área de trabalho, mesmo com o LigaZap fechado.
create table if not exists public.pausas_adiamentos (
  escala_id   uuid not null references public.pausas_escala (id) on delete cascade,
  data        date not null,
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  usuario_id  uuid not null references public.usuarios (id) on delete cascade,
  ate         timestamptz not null,
  vezes       smallint not null default 1 check (vezes between 1 and 500),
  primary key (escala_id, data)
);
create index if not exists pausas_adiamentos_empresa_idx on public.pausas_adiamentos (empresa_id, data);
create index if not exists pausas_adiamentos_usuario_idx on public.pausas_adiamentos (usuario_id);

-- Alerta de pausa no computador (LigaZap-Alerta-Pausa.exe): cada computador autorizado pelo operador.
-- O painel gera o token UMA vez (RPC gerar_agente_pausa) e o arquivo de configuração vai só para o operador;
-- aqui fica apenas o SHA-256 dele. O executável consulta o backend, que procura o hash (RPC agente_pausa_estado,
-- só service_role). Revogar = parar de responder na próxima consulta.
create table if not exists public.agentes_pausa (
  id             uuid primary key default gen_random_uuid(),
  empresa_id     uuid not null references public.empresas (id) on delete cascade,
  usuario_id     uuid not null,
  nome           text not null check (char_length(nome) between 1 and 60),
  token_hash     text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  criado_em      timestamptz not null default now(),
  expira_em      timestamptz not null default now() + interval '365 days',
  ultimo_uso_em  timestamptz,
  versao         text check (versao is null or char_length(versao) <= 20),
  revogado_em    timestamptz,
  foreign key (usuario_id, empresa_id) references public.usuarios (id, empresa_id) on delete cascade
);
create index if not exists agentes_pausa_usuario_idx on public.agentes_pausa (usuario_id, empresa_id);
create index if not exists agentes_pausa_empresa_idx on public.agentes_pausa (empresa_id);

-- Intervalos do alerta de pausa no computador (gestor define em Configurações → Pausas)
alter table public.empresas add column if not exists alerta_pausa_aviso_min int not null default 5
  check (alerta_pausa_aviso_min between 1 and 30);
alter table public.empresas add column if not exists alerta_pausa_repetir_min int not null default 2
  check (alerta_pausa_repetir_min between 1 and 15);
-- 0 desliga: aviso antes do fim = 0 → sem aviso; repetir = 0 → o excedido avisa uma vez só
alter table public.empresas drop constraint if exists empresas_alerta_pausa_aviso_min_check;
alter table public.empresas add constraint empresas_alerta_pausa_aviso_min_check check (alerta_pausa_aviso_min between 0 and 30);
alter table public.empresas drop constraint if exists empresas_alerta_pausa_repetir_min_check;
alter table public.empresas add constraint empresas_alerta_pausa_repetir_min_check check (alerta_pausa_repetir_min between 0 and 15);
-- Aviso prévio da pausa da escala: N min antes do horário (0 = sem aviso prévio)
alter table public.empresas add column if not exists alerta_pausa_previa_min int not null default 10
  check (alerta_pausa_previa_min between 0 and 60);
-- Chaves por empresa (Configurações → Controles de Pausas / Controles de Alertas):
--   pausas_ativas        = o atendente pode entrar em pausa pelo LigaZap (desligada: sem botão de pausa e sem pausa em andamento);
--   alertas_pausa_ativos = o alerta do computador avisa os horários da escala (prévia, horário e adiamento) e conta a pausa.
-- As duas são independentes: com as pausas desligadas, a escala continua avisando o horário pelo alerta do computador.
alter table public.empresas add column if not exists pausas_ativas boolean not null default true;
alter table public.empresas add column if not exists alertas_pausa_ativos boolean not null default true;

-- Modo sem custo (dez/2026): a empresa não gasta com a Meta. Barra os envios cobrados por mensagem: modelos de
-- marketing e de autenticação sempre, e modelos de utilidade fora da janela de 24 h (dentro dela a Meta não cobra).
-- Responder o paciente dentro da janela continua livre. Padrão ligado; só o administrador desliga.
alter table public.empresas add column if not exists modo_sem_custo boolean not null default true;
-- Saída por inatividade do painel (computadores compartilhados): pede a senha de novo depois de N minutos sem uso.
-- Nulo = desligado. O controle é do navegador; o banco só guarda a escolha da empresa.
alter table public.empresas add column if not exists sessao_inatividade_min integer;
alter table public.empresas drop constraint if exists empresas_sessao_inatividade_min_check;
alter table public.empresas add constraint empresas_sessao_inatividade_min_check
  check (sessao_inatividade_min is null or sessao_inatividade_min between 5 and 720);
-- Controle do gestor sobre a pausa em andamento (o alerta do computador informa o operador)
alter table public.pausas_registro add column if not exists ajustado_por_nome text check (char_length(ajustado_por_nome) <= 120);
alter table public.pausas_registro add column if not exists encerrado_por_nome text check (char_length(encerrado_por_nome) <= 120);

-- Lembretes (tarefas pessoais do atendente): cada pessoa vê só os seus. Alerta com som e notificação na hora marcada.
create table if not exists public.lembretes (
  id           uuid primary key default gen_random_uuid(),
  empresa_id   uuid not null references public.empresas (id) on delete cascade,
  usuario_id   uuid not null references public.usuarios (id) on delete cascade,  -- padrão: quem está logado (seção 5.14)
  titulo       text not null check (char_length(btrim(titulo)) between 1 and 200),
  detalhe      text check (detalhe is null or char_length(detalhe) <= 2000),
  quando       timestamptz not null,
  urgencia     text not null default 'normal' check (urgencia in ('normal', 'alta', 'urgente')),
  contato_id   uuid,
  concluido_em timestamptz,
  avisado_em   timestamptz,
  criado_em    timestamptz not null default now(),
  foreign key (contato_id, empresa_id) references public.contatos (id, empresa_id) on delete set null (contato_id)
);
create index if not exists lembretes_usuario_idx on public.lembretes (usuario_id, quando) where concluido_em is null;
create index if not exists lembretes_usuario_fk_idx on public.lembretes (usuario_id);
create index if not exists lembretes_empresa_idx on public.lembretes (empresa_id);
create index if not exists lembretes_contato_idx on public.lembretes (contato_id, empresa_id);

-- Transcrição de áudio feita no navegador (Whisper local, gratuito): o texto fica na mensagem para a equipe ver
alter table public.mensagens add column if not exists transcricao text check (transcricao is null or char_length(transcricao) <= 20000);
alter table public.mensagens add column if not exists transcrito_em timestamptz;

-- =============================================================================
-- Agenda de consultas e assistente virtual (gratuito: conversa por regras, sem IA paga)
--   Cadastros (gestores): especialidades, convênios, profissionais (+ convênios aceitos), grade semanal e bloqueios.
--   Consultas: só pelas RPCs (painel) ou pelo assistente no WhatsApp; nunca dois pacientes no mesmo horário.
--   Integração com o sistema do hospital: ver docs/INTEGRACAO-AGENDA.md (agenda_eventos + externo_id).
-- =============================================================================
alter table public.empresas add column if not exists assistente_ativo boolean not null default false;
alter table public.empresas add column if not exists assistente_nome text not null default 'Assistente virtual'
  check (char_length(btrim(assistente_nome)) between 1 and 40);
alter table public.empresas add column if not exists assistente_saudacao text not null
  default 'Olá{{, cliente}}! Sou o {{assistente}} e posso te ajudar com as suas consultas.'
  check (char_length(assistente_saudacao) between 1 and 1000);
alter table public.empresas add column if not exists assistente_dias smallint not null default 30
  check (assistente_dias between 1 and 180);                       -- até quantos dias à frente o paciente agenda
alter table public.empresas add column if not exists assistente_antecedencia_h smallint not null default 2
  check (assistente_antecedencia_h between 0 and 168);             -- primeiro horário oferecido: daqui a N horas
alter table public.empresas add column if not exists assistente_cancelar_h smallint not null default 2
  check (assistente_cancelar_h between 0 and 168);                 -- cancelar/remarcar pelo robô até N horas antes
alter table public.empresas add column if not exists assistente_espera_min smallint not null default 30
  check (assistente_espera_min between 5 and 1440);                -- sem resposta por N min: o robô encerra
alter table public.empresas add column if not exists assistente_departamento_id uuid;  -- equipe que recebe quem pede atendente
do $$ begin
  alter table public.empresas add constraint empresas_assistente_departamento_fk
    foreign key (assistente_departamento_id, id) references public.departamentos (id, empresa_id) on delete set null (assistente_departamento_id);
exception when duplicate_object then null; end $$;
create index if not exists empresas_assistente_departamento_idx on public.empresas (assistente_departamento_id, id);

-- Situação do robô na conversa: conversando (fora da fila da equipe), concluido, transferido (foi para a equipe), expirado
alter table public.atendimentos add column if not exists assistente_status text
  check (assistente_status is null or assistente_status in ('conversando', 'concluido', 'transferido', 'expirado'));

create table if not exists public.especialidades (
  id          uuid primary key default gen_random_uuid(),
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  nome        text not null check (char_length(btrim(nome)) between 1 and 80),
  orientacoes text check (orientacoes is null or char_length(orientacoes) <= 1000),  -- vai na confirmação da consulta
  ativo       boolean not null default true,
  criado_em   timestamptz not null default now(),
  unique (empresa_id, nome),
  unique (id, empresa_id)
);

create table if not exists public.convenios (
  id         uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references public.empresas (id) on delete cascade,
  nome       text not null check (char_length(btrim(nome)) between 1 and 80),
  ativo      boolean not null default true,
  criado_em  timestamptz not null default now(),
  unique (empresa_id, nome),
  unique (id, empresa_id)
);

create table if not exists public.profissionais (
  id               uuid primary key default gen_random_uuid(),
  empresa_id       uuid not null references public.empresas (id) on delete cascade,
  nome             text not null check (char_length(btrim(nome)) between 1 and 120),
  registro         text check (registro is null or char_length(registro) <= 40),   -- ex.: CRM-RN 1234
  especialidade_id uuid not null,
  ativo            boolean not null default true,
  criado_em        timestamptz not null default now(),
  unique (id, empresa_id),
  foreign key (especialidade_id, empresa_id) references public.especialidades (id, empresa_id)
);
create index if not exists profissionais_especialidade_idx on public.profissionais (especialidade_id, empresa_id);
create index if not exists profissionais_empresa_idx on public.profissionais (empresa_id);

-- Convênios que o profissional atende. Nenhum cadastrado = atende todos.
create table if not exists public.profissional_convenios (
  profissional_id uuid not null,
  convenio_id     uuid not null,
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  primary key (profissional_id, convenio_id),
  foreign key (profissional_id, empresa_id) references public.profissionais (id, empresa_id) on delete cascade,
  foreign key (convenio_id, empresa_id) references public.convenios (id, empresa_id) on delete cascade
);
create index if not exists profissional_convenios_prof_idx on public.profissional_convenios (profissional_id, empresa_id);
create index if not exists profissional_convenios_conv_idx on public.profissional_convenios (convenio_id, empresa_id);
create index if not exists profissional_convenios_empresa_idx on public.profissional_convenios (empresa_id);

-- Grade semanal: em que dias e horários o profissional atende e a duração de cada consulta (fuso da empresa)
create table if not exists public.agenda_grade (
  id              uuid primary key default gen_random_uuid(),
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  profissional_id uuid not null,
  dia_semana      smallint not null check (dia_semana between 0 and 6),  -- 0 = domingo
  hora_inicio     time not null,
  hora_fim        time not null,
  duracao_min     smallint not null default 30 check (duracao_min between 5 and 240),
  criado_em       timestamptz not null default now(),
  check (hora_fim > hora_inicio),
  foreign key (profissional_id, empresa_id) references public.profissionais (id, empresa_id) on delete cascade
);
create index if not exists agenda_grade_prof_idx on public.agenda_grade (profissional_id, empresa_id);
create index if not exists agenda_grade_empresa_idx on public.agenda_grade (empresa_id, dia_semana);

-- Bloqueios (férias, congresso, manutenção). Sem profissional = vale para todos.
create table if not exists public.agenda_bloqueios (
  id              uuid primary key default gen_random_uuid(),
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  profissional_id uuid,
  inicio          timestamptz not null,
  fim             timestamptz not null,
  motivo          text check (motivo is null or char_length(motivo) <= 120),
  criado_em       timestamptz not null default now(),
  check (fim > inicio),
  foreign key (profissional_id, empresa_id) references public.profissionais (id, empresa_id) on delete cascade
);
create index if not exists agenda_bloqueios_prof_idx on public.agenda_bloqueios (profissional_id, empresa_id);
create index if not exists agenda_bloqueios_empresa_idx on public.agenda_bloqueios (empresa_id, inicio);

create table if not exists public.consultas (
  id                  uuid primary key default gen_random_uuid(),
  empresa_id          uuid not null references public.empresas (id) on delete cascade,
  codigo              text not null default upper(substr(md5(gen_random_uuid()::text), 1, 6)),
  contato_id          uuid,
  profissional_id     uuid not null,
  especialidade_id    uuid not null,
  convenio_id         uuid,
  inicio              timestamptz not null,
  fim                 timestamptz not null,
  status              text not null default 'agendada'
                      check (status in ('agendada', 'confirmada', 'cancelada', 'realizada', 'faltou')),
  paciente_nome       text not null check (char_length(btrim(paciente_nome)) between 2 and 120),
  paciente_nascimento date,
  observacao          text check (observacao is null or char_length(observacao) <= 500),
  origem              text not null default 'equipe' check (origem in ('assistente', 'equipe', 'integracao')),
  externo_id          text check (externo_id is null or char_length(externo_id) <= 100),  -- id no sistema do hospital
  atendimento_id      uuid,
  criado_por          uuid references public.usuarios (id) on delete set null,
  criado_em           timestamptz not null default now(),
  status_em           timestamptz not null default now(),
  cancelamento_motivo text check (cancelamento_motivo is null or char_length(cancelamento_motivo) <= 200),
  check (fim > inicio),
  unique (id, empresa_id),
  foreign key (contato_id, empresa_id) references public.contatos (id, empresa_id) on delete set null (contato_id),
  foreign key (profissional_id, empresa_id) references public.profissionais (id, empresa_id),
  foreign key (especialidade_id, empresa_id) references public.especialidades (id, empresa_id),
  foreign key (convenio_id, empresa_id) references public.convenios (id, empresa_id) on delete set null (convenio_id),
  foreign key (atendimento_id, empresa_id) references public.atendimentos (id, empresa_id) on delete set null (atendimento_id)
);
-- Nunca dois pacientes no mesmo horário do mesmo profissional (também protege contra dois cliques ao mesmo tempo)
create unique index if not exists consultas_horario_ocupado on public.consultas (profissional_id, inicio)
  where status in ('agendada', 'confirmada');
create unique index if not exists consultas_externo_idx on public.consultas (empresa_id, externo_id) where externo_id is not null;
create index if not exists consultas_empresa_inicio_idx on public.consultas (empresa_id, inicio);
create index if not exists consultas_contato_idx on public.consultas (contato_id, empresa_id);
create index if not exists consultas_profissional_idx on public.consultas (profissional_id, empresa_id);
create index if not exists consultas_especialidade_idx on public.consultas (especialidade_id, empresa_id);
create index if not exists consultas_convenio_idx on public.consultas (convenio_id, empresa_id);
create index if not exists consultas_atendimento_idx on public.consultas (atendimento_id, empresa_id);
create index if not exists consultas_criado_por_idx on public.consultas (criado_por);

-- Caixa de saída para a integração: cada consulta marcada, cancelada, remarcada ou com status novo vira um evento
-- que o sistema do hospital lê (service_role) e marca como processado. Sem acesso do painel.
create table if not exists public.agenda_eventos (
  id            bigserial primary key,
  empresa_id    uuid not null references public.empresas (id) on delete cascade,
  consulta_id   uuid not null references public.consultas (id) on delete cascade,
  tipo          text not null check (tipo in ('agendada', 'cancelada', 'remarcada', 'status')),
  dados         jsonb not null default '{}',
  criado_em     timestamptz not null default now(),
  processado_em timestamptz
);
create index if not exists agenda_eventos_pendentes_idx on public.agenda_eventos (empresa_id, id) where processado_em is null;
create index if not exists agenda_eventos_consulta_idx on public.agenda_eventos (consulta_id);

-- Conversa em andamento com o assistente (etapa e escolhas). Só o banco usa.
create table if not exists public.assistente_sessoes (
  atendimento_id uuid primary key references public.atendimentos (id) on delete cascade,
  empresa_id     uuid not null references public.empresas (id) on delete cascade,
  estado         jsonb not null default '{}',
  atualizado_em  timestamptz not null default now()
);
create index if not exists assistente_sessoes_empresa_idx on public.assistente_sessoes (empresa_id);

-- -----------------------------------------------------------------------------
-- Assistente, fase 2 (dez/2026): LGPD, triagem de emergência, frases soltas, base de conhecimento,
-- exames e preparo, CPF, consulta para outra pessoa e resumo para a equipe. Tudo por regras (gratuito).
-- -----------------------------------------------------------------------------
alter table public.empresas add column if not exists assistente_lgpd boolean not null default true;   -- pede o aceite antes de agendar
alter table public.empresas add column if not exists assistente_privacidade_url text
  check (assistente_privacidade_url is null or (char_length(assistente_privacidade_url) <= 300 and assistente_privacidade_url ~ '^https://'));
alter table public.empresas add column if not exists assistente_exigir_cpf boolean not null default false;
alter table public.empresas add column if not exists assistente_emergencia text
  check (assistente_emergencia is null or char_length(assistente_emergencia) <= 300);  -- ex.: Pronto-socorro 24 h, entrada pela Rua X
alter table public.empresas add column if not exists assistente_urgente_departamento_id uuid;   -- equipe que recebe os casos urgentes
do $$ begin
  alter table public.empresas add constraint empresas_assistente_urgente_fk
    foreign key (assistente_urgente_departamento_id, id) references public.departamentos (id, empresa_id)
    on delete set null (assistente_urgente_departamento_id);
exception when duplicate_object then null; end $$;
create index if not exists empresas_assistente_urgente_idx on public.empresas (assistente_urgente_departamento_id, id);

-- Aceite da LGPD dado no WhatsApp (o registro detalhado fica em registros_lgpd)
alter table public.contatos add column if not exists consentimento_lgpd_em timestamptz;
-- Prioridade (2 = urgente, marcada pela triagem do assistente) e o resumo que o assistente deixa para a equipe
alter table public.atendimentos add column if not exists prioridade smallint not null default 0 check (prioridade in (0, 1, 2));
alter table public.atendimentos add column if not exists assistente_resumo text
  check (assistente_resumo is null or char_length(assistente_resumo) <= 2000);
-- Exames no mesmo catálogo das consultas; sinônimos ajudam a entender frases soltas ("cardiologista", "coração")
alter table public.especialidades add column if not exists tipo text not null default 'consulta' check (tipo in ('consulta', 'exame'));
alter table public.especialidades add column if not exists sinonimos text check (sinonimos is null or char_length(sinonimos) <= 300);
-- CPF do paciente (só dígitos). Apagado quando a consulta termina (realizada, faltou ou cancelada).
-- Postgres 17: funções com o tipo da linha de consultas como parâmetro impedem o alter. Quando falta alguma coluna,
-- elas saem aqui e são recriadas mais abaixo (fn_agenda_marcar, fn_agenda_evento). Coluna nova em consultas: inclua abaixo.
do $$ declare f regprocedure; begin
  if (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'consultas'
        and column_name in ('paciente_cpf', 'para_outra_pessoa', 'lembrete_enviado_em')) < 3 then
    for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'privado' and 'public.consultas'::regtype = any (p.proargtypes::oid[]) loop
      execute format('drop function %s', f);
    end loop;
  end if;
end $$;
drop function if exists privado.fn_agenda_marcar(uuid, uuid, uuid, timestamptz, uuid, text, date, text, uuid, uuid, text, public.consultas);
alter table public.consultas add column if not exists paciente_cpf text check (paciente_cpf is null or paciente_cpf ~ '^\d{11}$');
alter table public.consultas add column if not exists para_outra_pessoa boolean not null default false;

-- Base de conhecimento: o assistente responde dúvidas só com estes textos (nada inventado)
create table if not exists public.assistente_conhecimento (
  id          uuid primary key default gen_random_uuid(),
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  titulo      text not null check (char_length(btrim(titulo)) between 1 and 60),
  palavras    text check (palavras is null or char_length(palavras) <= 300),   -- separadas por vírgula
  resposta    text not null check (char_length(btrim(resposta)) between 1 and 1000),
  ativo       boolean not null default true,
  criado_em   timestamptz not null default now(),
  unique (empresa_id, titulo)
);
create index if not exists assistente_conhecimento_empresa_idx on public.assistente_conhecimento (empresa_id);

-- -----------------------------------------------------------------------------
-- Assistente, fase 2 (dez/2026): botões e listas do WhatsApp e lembrete na véspera
-- -----------------------------------------------------------------------------
-- Mensagens automáticas com opções numeradas ("*1* - …") saem como botões (até 3) ou lista (até 10).
alter table public.empresas add column if not exists botoes_interativos boolean not null default true;
-- Lembrete na véspera por modelo aprovado (fora da janela de 24 h só modelo é aceito pela Meta)
alter table public.empresas add column if not exists lembrete_ativo boolean not null default false;
alter table public.empresas add column if not exists lembrete_hora time not null default '10:00';
alter table public.empresas add column if not exists lembrete_modelo_id uuid references public.modelos_mensagem (id) on delete set null;
create index if not exists empresas_lembrete_modelo_idx on public.empresas (lembrete_modelo_id);
-- Ordem das variáveis do modelo: {{1}} = 1º item, {{2}} = 2º… (nome, paciente, especialidade, profissional, data,
-- dia_semana, hora, data_completa, codigo, empresa)
alter table public.empresas add column if not exists lembrete_variaveis text[] not null
  default '{nome,especialidade,data,hora,profissional}';
do $$ begin
  alter table public.empresas add constraint empresas_lembrete_variaveis_check check (
    cardinality(lembrete_variaveis) <= 10 and lembrete_variaveis <@ array['nome', 'paciente', 'especialidade', 'profissional',
      'data', 'dia_semana', 'hora', 'data_completa', 'codigo', 'empresa']);
exception when duplicate_object then null; end $$;
alter table public.consultas add column if not exists lembrete_enviado_em timestamptz;
create index if not exists consultas_lembrete_idx on public.consultas (empresa_id, inicio)
  where lembrete_enviado_em is null and status in ('agendada', 'confirmada');
-- Botões de resposta rápida dos modelos criados pelo painel (até 3)
alter table public.modelos_pedidos add column if not exists botoes text[] not null default '{}';

-- -----------------------------------------------------------------------------
-- Assistente, fase 3 (dez/2026): modo solicitação e métricas
-- -----------------------------------------------------------------------------
-- 'agenda' = o paciente escolhe o horário livre; 'solicitacao' = o paciente faz o pedido e a equipe encaixa o horário
alter table public.empresas add column if not exists assistente_modo text not null default 'agenda'
  check (assistente_modo in ('agenda', 'solicitacao'));
-- No modo agenda, sem horário livre: registra o pedido para a equipe (em vez de só transferir)
alter table public.empresas add column if not exists assistente_pedido_sem_horario boolean not null default true;

-- Pedidos de agendamento feitos pelo paciente no WhatsApp. A equipe atende (marca a consulta) ou recusa.
-- Gravação só pelo banco (assistente) e pelas RPCs atender_solicitacao/recusar_solicitacao.
create table if not exists public.solicitacoes_agendamento (
  id                  uuid primary key default gen_random_uuid(),
  empresa_id          uuid not null references public.empresas (id) on delete cascade,
  codigo              text not null default upper(substr(md5(gen_random_uuid()::text), 1, 6)),
  contato_id          uuid,
  atendimento_id      uuid,
  especialidade_id    uuid not null,
  convenio_id         uuid,
  profissional_id     uuid,                              -- preferência do paciente (opcional)
  preferencia_dia     date,
  preferencia_periodo text check (preferencia_periodo in ('manha', 'tarde', 'noite')),
  paciente_nome       text not null check (char_length(btrim(paciente_nome)) between 2 and 120),
  paciente_nascimento date,
  paciente_cpf        text check (paciente_cpf is null or paciente_cpf ~ '^\d{11}$'),   -- apagado quando sai de "pendente"
  para_outra_pessoa   boolean not null default false,
  motivo              text not null default 'modo' check (motivo in ('modo', 'sem_horario')),
  status              text not null default 'pendente' check (status in ('pendente', 'agendada', 'recusada', 'cancelada')),
  consulta_id         uuid,
  resposta            text check (resposta is null or char_length(resposta) <= 300),
  atendido_por        uuid references public.usuarios (id) on delete set null,
  atendido_em         timestamptz,
  criado_em           timestamptz not null default now(),
  unique (id, empresa_id),
  foreign key (contato_id, empresa_id) references public.contatos (id, empresa_id) on delete set null (contato_id),
  foreign key (atendimento_id, empresa_id) references public.atendimentos (id, empresa_id) on delete set null (atendimento_id),
  foreign key (especialidade_id, empresa_id) references public.especialidades (id, empresa_id) on delete cascade,
  foreign key (convenio_id, empresa_id) references public.convenios (id, empresa_id) on delete set null (convenio_id),
  foreign key (profissional_id, empresa_id) references public.profissionais (id, empresa_id) on delete set null (profissional_id),
  foreign key (consulta_id, empresa_id) references public.consultas (id, empresa_id) on delete set null (consulta_id)
);
create index if not exists solicitacoes_empresa_idx on public.solicitacoes_agendamento (empresa_id, status, criado_em);
create index if not exists solicitacoes_contato_idx on public.solicitacoes_agendamento (contato_id, empresa_id);
create index if not exists solicitacoes_atendimento_idx on public.solicitacoes_agendamento (atendimento_id, empresa_id);
create index if not exists solicitacoes_especialidade_idx on public.solicitacoes_agendamento (especialidade_id, empresa_id);
create index if not exists solicitacoes_convenio_idx on public.solicitacoes_agendamento (convenio_id, empresa_id);
create index if not exists solicitacoes_profissional_idx on public.solicitacoes_agendamento (profissional_id, empresa_id);
create index if not exists solicitacoes_consulta_idx on public.solicitacoes_agendamento (consulta_id, empresa_id);
create index if not exists solicitacoes_atendido_por_idx on public.solicitacoes_agendamento (atendido_por);

-- Métricas do assistente: só o tipo do evento e um detalhe curto (etapa, motivo, especialidade). Nunca o texto do paciente.
create table if not exists public.assistente_eventos (
  id             bigint generated always as identity primary key,
  empresa_id     uuid not null references public.empresas (id) on delete cascade,
  atendimento_id uuid,
  tipo           text not null check (tipo in ('inicio', 'agendou', 'remarcou', 'confirmou', 'cancelou', 'solicitou', 'concluiu',
                                               'transferiu', 'urgente', 'expirou', 'nao_entendeu', 'lembrete_enviado',
                                               'lembrete_confirmou', 'lembrete_remarcar', 'lembrete_cancelar')),
  detalhe        text check (detalhe is null or char_length(detalhe) <= 200),
  criado_em      timestamptz not null default now(),
  foreign key (atendimento_id, empresa_id) references public.atendimentos (id, empresa_id) on delete set null (atendimento_id)
);
create index if not exists assistente_eventos_empresa_idx on public.assistente_eventos (empresa_id, criado_em);
create index if not exists assistente_eventos_atendimento_idx on public.assistente_eventos (atendimento_id, empresa_id);

-- -----------------------------------------------------------------------------
-- Conector de API sem código (dez/2026): sincroniza a agenda com o sistema do hospital.
-- Saída: agenda_eventos e pedidos vão para a API do hospital (backend, com o segredo no Vault).
-- Entrada: especialidades, convênios, profissionais e horários ocupados (viram bloqueios).
-- -----------------------------------------------------------------------------
alter table public.especialidades add column if not exists externo_id text check (externo_id is null or char_length(externo_id) <= 100);
alter table public.convenios add column if not exists externo_id text check (externo_id is null or char_length(externo_id) <= 100);
alter table public.profissionais add column if not exists externo_id text check (externo_id is null or char_length(externo_id) <= 100);
create unique index if not exists especialidades_externo_idx on public.especialidades (empresa_id, externo_id) where externo_id is not null;
create unique index if not exists convenios_externo_idx on public.convenios (empresa_id, externo_id) where externo_id is not null;
create unique index if not exists profissionais_externo_idx on public.profissionais (empresa_id, externo_id) where externo_id is not null;
-- Bloqueios trazidos do sistema do hospital (horário ocupado lá): refeitos a cada sincronização
alter table public.agenda_bloqueios add column if not exists origem text not null default 'equipe' check (origem in ('equipe', 'integracao'));
create index if not exists agenda_bloqueios_integracao_idx on public.agenda_bloqueios (empresa_id, inicio) where origem = 'integracao';
-- Grade trazida do sistema do hospital (operação listarGrade): só leitura no painel, refeita a cada sincronização do catálogo
alter table public.agenda_grade add column if not exists origem text not null default 'equipe' check (origem in ('equipe', 'integracao'));
-- Caixa de saída: tentativas do conector (a integração própria do hospital pode ignorar estas colunas)
alter table public.agenda_eventos add column if not exists tentativas smallint not null default 0;
alter table public.agenda_eventos add column if not exists erro text check (erro is null or char_length(erro) <= 300);
alter table public.agenda_eventos add column if not exists proxima_tentativa_em timestamptz;
alter table public.solicitacoes_agendamento add column if not exists integracao_enviado_em timestamptz;
alter table public.solicitacoes_agendamento add column if not exists integracao_tentativas smallint not null default 0;
alter table public.solicitacoes_agendamento add column if not exists externo_id text check (externo_id is null or char_length(externo_id) <= 100);

-- Uma integração por empresa. Sem acesso direto do painel: só pelas RPCs (admin). O segredo fica no Vault.
create table if not exists public.integracoes_api (
  empresa_id           uuid primary key references public.empresas (id) on delete cascade,
  ativo                boolean not null default false,
  base_url             text check (base_url is null or (char_length(base_url) <= 300 and base_url ~ '^https://[A-Za-z0-9.-]+(:\d{1,5})?(/[^\s?#]*)?$')),
  auth_tipo            text not null default 'bearer' check (auth_tipo in ('nenhuma', 'bearer', 'header', 'basic')),
  auth_header          text not null default 'X-Api-Key' check (auth_header ~ '^[A-Za-z0-9-]{1,40}$'
                         and lower(auth_header) not in ('host', 'content-length', 'content-type', 'cookie', 'connection', 'transfer-encoding')),
  auth_usuario         text check (auth_usuario is null or char_length(auth_usuario) <= 100),
  segredo_vault_id     uuid,
  segredo_em           timestamptz,
  operacoes            jsonb not null default '{}' check (jsonb_typeof(operacoes) = 'object' and octet_length(operacoes::text) <= 30000),
  valores              jsonb not null default '{}' check (jsonb_typeof(valores) = 'object' and octet_length(valores::text) <= 10000),
  timeout_s            smallint not null default 8 check (timeout_s between 3 and 20),
  sincronizar_catalogo boolean not null default false,
  sincronizar_ocupados boolean not null default false,
  ocupados_dias        smallint not null default 30 check (ocupados_dias between 1 and 90),
  catalogo_em          timestamptz,
  ocupados_em          timestamptz,
  ultimo_erro          text check (ultimo_erro is null or char_length(ultimo_erro) <= 300),
  ultimo_erro_em       timestamptz,
  teste                jsonb,               -- resultado do último "Testar" (sem dados de paciente)
  sincronizar_ja       boolean not null default false,
  atualizado_em        timestamptz not null default now(),
  atualizado_por       uuid references public.usuarios (id) on delete set null
);
create index if not exists integracoes_api_atualizado_por_idx on public.integracoes_api (atualizado_por);
-- Eventos que o sistema do hospital manda para cá (webhook assinado com HMAC; ver docs/INTEGRACAO-AGENDA.md, seção 4B)
alter table public.integracoes_api add column if not exists eventos_vault_id uuid;
alter table public.integracoes_api add column if not exists eventos_segredo_em timestamptz;

-- Eventos recebidos do sistema do hospital: só o tipo e o que foi feito (nunca telefone ou texto). Deduplica pelo id
-- do evento. Só o backend grava (RPC receber_evento_agenda); a tela lê o resumo por ler_integracao. 30 dias.
create table if not exists public.integracao_eventos_recebidos (
  id          bigint generated always as identity primary key,
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  evento_id   text not null check (char_length(evento_id) between 1 and 80),
  tipo        text not null check (char_length(tipo) <= 60 and tipo ~ '^[a-z_]+\.[a-z_]+$'),
  resultado   text not null check (resultado in ('enviado', 'janela_fechada', 'sem_contato', 'opt_out', 'sem_mensagem')),
  recebido_em timestamptz not null default now(),
  unique (empresa_id, evento_id)
);

-- Lembrete do dia do sistema do hospital (appointment.same_day_reminder): a conversa espera a resposta 1 (confirma)
-- ou 2 (não vem) por 12 h. Com a consulta ligada (externo_id), confirma ou cancela aqui e o conector leva ao sistema;
-- sem ela, vai para a equipe. Só o banco grava. 30 dias.
create table if not exists public.integracao_lembretes_dia (
  id             bigint generated always as identity primary key,
  empresa_id     uuid not null references public.empresas (id) on delete cascade,
  atendimento_id uuid not null references public.atendimentos (id) on delete cascade,
  consulta_id    uuid references public.consultas (id) on delete set null,
  externo_id     text not null check (char_length(externo_id) between 1 and 100),
  protocolo      text check (protocolo is null or char_length(protocolo) <= 40),
  inicio         timestamptz,
  enviado_em     timestamptz not null default now(),
  resposta       text check (resposta is null or resposta in ('confirmou', 'cancelou', 'equipe')),
  respondido_em  timestamptz,
  unique (empresa_id, externo_id)
);
create index if not exists integracao_lembretes_dia_at_idx on public.integracao_lembretes_dia (atendimento_id) where resposta is null;
create index if not exists integracao_lembretes_dia_consulta_idx on public.integracao_lembretes_dia (consulta_id);

-- Ofertas de vaga do sistema do hospital (waitlist.slot_offered, appointment.earlier_slot_offered, standby.slot_available):
-- a conversa espera "1" (aceitar) ou "2" (recusar) até o prazo da oferta (no máximo 24 h). Com a operação responderOferta
-- do conector, o backend leva a resposta ao sistema do hospital e devolve ao paciente a mensagem do resultado; sem ela,
-- vai para a equipe. Só o banco e o backend gravam. 30 dias.
create table if not exists public.integracao_ofertas (
  id                   bigint generated always as identity primary key,
  empresa_id           uuid not null references public.empresas (id) on delete cascade,
  atendimento_id       uuid not null references public.atendimentos (id) on delete cascade,
  tipo                 text not null check (tipo in ('lista_espera', 'antecipacao', 'sobreaviso')),
  externo_id           text not null check (char_length(externo_id) between 1 and 100),
  slot_token           text check (slot_token is null or char_length(slot_token) <= 2000),
  telefone             text not null check (telefone ~ '^\+[0-9]{10,15}$'),
  responder_ate        timestamptz,
  enviado_em           timestamptz not null default now(),
  resposta             text check (resposta is null or resposta in ('aceitar', 'recusar')),
  respondido_em        timestamptz,
  resultado            text check (resultado is null or resultado in ('aceita', 'recusada', 'encerrada', 'indisponivel',
                         'nao_autorizado', 'nao_encontrada', 'equipe', 'falhou')),
  processado_em        timestamptz,
  tentativas           smallint not null default 0,
  proxima_tentativa_em timestamptz,
  erro                 text check (erro is null or char_length(erro) <= 300),
  unique (empresa_id, tipo, externo_id),
  check ((resposta is null) = (respondido_em is null)),
  check (processado_em is null or (resposta is not null and resultado is not null))
);
create index if not exists integracao_ofertas_at_idx on public.integracao_ofertas (atendimento_id);
create index if not exists integracao_ofertas_pendentes_idx on public.integracao_ofertas (empresa_id) where resposta is not null and processado_em is null;

-- Avisos do sistema do hospital que pedem resposta livre (retorno pós-alta, ligação sem sucesso, acompanhante obrigatório):
-- a primeira resposta do paciente em até 48 h vai direto para a equipe, com o resumo do aviso. Só o banco grava. 30 dias.
create table if not exists public.integracao_avisos (
  id              bigint generated always as identity primary key,
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  atendimento_id  uuid not null references public.atendimentos (id) on delete cascade,
  tipo            text not null check (tipo in ('retorno_pos_alta', 'ligacao_sem_sucesso', 'acompanhante')),
  externo_id      text not null check (char_length(externo_id) between 1 and 100),
  resumo          text not null check (char_length(resumo) between 1 and 500),
  enviado_em      timestamptz not null default now(),
  respondido_em   timestamptz,
  unique (empresa_id, tipo, externo_id)
);
create index if not exists integracao_avisos_at_idx on public.integracao_avisos (atendimento_id) where respondido_em is null;
-- Falta (appointment.no_show): a resposta do paciente também vai à busca ativa do sistema do hospital (pedidoConversa).
alter table public.integracao_avisos drop constraint if exists integracao_avisos_tipo_check;
alter table public.integracao_avisos add constraint integracao_avisos_tipo_check
  check (tipo in ('retorno_pos_alta', 'ligacao_sem_sucesso', 'acompanhante', 'falta', 'rastreamento', 'reativacao', 'mutirao', 'valor_critico', 'encaixe_recusado', 'laudo'));

-- Pedidos do paciente na conversa que o sistema do hospital atende: link do portal ("meus agendamentos", "meus dados"),
-- código de indicação e a resposta à mensagem de falta. Com a operação pedidoConversa do conector, o backend leva o pedido e
-- devolve ao paciente a mensagem do resultado (public.concluir_pedido_conversa), que apaga o CPF e o texto. Só o banco e o
-- backend gravam. 30 dias.
create table if not exists public.integracao_pedidos_conversa (
  id                   bigint generated always as identity primary key,
  empresa_id           uuid not null references public.empresas (id) on delete cascade,
  atendimento_id       uuid not null references public.atendimentos (id) on delete cascade,
  tipo                 text not null check (tipo in ('portal', 'indicacao', 'faltoso')),
  telefone             text not null check (telefone ~ '^\+[0-9]{10,15}$'),
  cpf                  text check (cpf is null or cpf ~ '^[0-9]{11}$'),
  codigo               text check (codigo is null or codigo ~ '^[A-Z0-9]{3,20}$'),
  texto                text check (texto is null or char_length(texto) <= 1000),
  criado_em            timestamptz not null default now(),
  resultado            text check (resultado is null or resultado ~ '^[a-z_]{1,40}$'),
  processado_em        timestamptz,
  tentativas           smallint not null default 0,
  proxima_tentativa_em timestamptz,
  erro                 text check (erro is null or char_length(erro) <= 300),
  check ((processado_em is null) = (resultado is null))
);
create index if not exists integracao_pedidos_conversa_at_idx on public.integracao_pedidos_conversa (atendimento_id);
-- Resposta a um convite do hospital (rastreamento, reativação, mutirão...): assunto e referência do aviso
alter table public.integracao_pedidos_conversa add column if not exists assunto text
  check (assunto is null or assunto ~ '^[a-z_]{1,40}$');
alter table public.integracao_pedidos_conversa add column if not exists referencia text
  check (referencia is null or char_length(referencia) between 1 and 100);
alter table public.integracao_pedidos_conversa drop constraint if exists integracao_pedidos_conversa_tipo_check;
alter table public.integracao_pedidos_conversa add constraint integracao_pedidos_conversa_tipo_check
  check (tipo in ('portal', 'indicacao', 'faltoso', 'resposta'));
create index if not exists integracao_pedidos_conversa_emp_idx on public.integracao_pedidos_conversa (empresa_id) where processado_em is null;

-- Diário das chamadas do conector: só operação, situação HTTP, tempo e um resumo do erro. Nunca dados do paciente. 30 dias.
create table if not exists public.integracao_registros (
  id          bigint generated always as identity primary key,
  empresa_id  uuid not null references public.empresas (id) on delete cascade,
  operacao    text not null check (char_length(operacao) <= 40),
  ok          boolean not null,
  http_status smallint,
  duracao_ms  int,
  detalhe     text check (detalhe is null or char_length(detalhe) <= 300),
  criado_em   timestamptz not null default now()
);
create index if not exists integracao_registros_empresa_idx on public.integracao_registros (empresa_id, criado_em);


-- Pacotes prontos aplicados: o que cada pacote criou (ids) e os textos que ele substituiu, para poder remover depois.
-- Sem acesso direto do painel: só pelas RPCs aplicar_pacote/remover_pacote/pacotes_aplicados (admin).
create table if not exists public.pacotes_aplicados (
  id           uuid primary key default gen_random_uuid(),
  empresa_id   uuid not null references public.empresas (id) on delete cascade,
  chave        text not null check (chave ~ '^[a-z0-9_]{1,40}$'),
  nome         text not null check (char_length(nome) between 1 and 80),
  aplicado_por uuid references public.usuarios (id) on delete set null,
  aplicado_em  timestamptz not null default now(),
  criados      jsonb not null default '{}',
  textos_antes jsonb not null default '{}',
  textos_pacote jsonb not null default '{}',
  unique (empresa_id, chave)
);
create index if not exists pacotes_aplicados_usuario_idx on public.pacotes_aplicados (aplicado_por);

-- Opt-out: o paciente pede para não receber mensagens programadas (agendamentos, lembretes, pesquisa).
-- Conversas iniciadas por ele continuam sendo atendidas normalmente.
alter table public.contatos add column if not exists opt_out_em timestamptz;
-- Contato anonimizado (LGPD): nunca mais tem atendimento em andamento (trigger em fn_atendimento_status)
alter table public.contatos add column if not exists anonimizado_em timestamptz;
alter table public.contatos add column if not exists opt_out_origem text
  check (opt_out_origem is null or opt_out_origem in ('paciente', 'equipe'));
alter table public.empresas add column if not exists optout_mensagem text
  default 'Pronto! Você não receberá mais lembretes nem mensagens programadas. Para voltar a receber, envie VOLTAR.'
  check (optout_mensagem is null or char_length(optout_mensagem) <= 1000);
alter table public.empresas add column if not exists optin_mensagem text
  default 'Tudo certo! Você voltou a receber nossos lembretes e avisos.'
  check (optin_mensagem is null or char_length(optin_mensagem) <= 1000);
do $$ begin
  alter table public.registros_lgpd drop constraint if exists registros_lgpd_acao_check;
  alter table public.registros_lgpd add constraint registros_lgpd_acao_check
    check (acao in ('exportar_contato', 'anonimizar_contato', 'excluir_contato', 'prazo_de_guarda', 'opt_out', 'opt_in', 'consentimento'));
end $$;

-- Automações (Etapa 3) -------------------------------------------------------
-- Encerramento por inatividade: atendimento em andamento cuja última mensagem é da equipe e o paciente
-- não respondeu em inatividade_min minutos (nulo = desligado). Envia a mensagem e encerra com o motivo.
alter table public.empresas add column if not exists inatividade_min int
  check (inatividade_min is null or inatividade_min between 5 and 1440);
alter table public.empresas add column if not exists inatividade_mensagem text
  check (inatividade_mensagem is null or char_length(inatividade_mensagem) <= 1000);
alter table public.empresas add column if not exists inatividade_motivo_id uuid;
do $$ begin
  alter table public.empresas add constraint empresas_inatividade_motivo_fk
    foreign key (inatividade_motivo_id, id) references public.motivos (id, empresa_id) on delete set null (inatividade_motivo_id);
exception when duplicate_object then null; end $$;
create index if not exists empresas_inatividade_motivo_idx on public.empresas (inatividade_motivo_id, id);
-- Menu de boas-vindas: no 1º contato o paciente escolhe a equipe pelo número
alter table public.empresas add column if not exists menu_ativo boolean not null default false;
alter table public.empresas add column if not exists menu_mensagem text not null
  default 'Olá! Bem-vindo(a) ao nosso atendimento. Responda com o número da opção desejada:'
  check (char_length(menu_mensagem) between 1 and 1000);
-- Distribuição automática da fila entre quem está disponível; alerta de demora para os gestores
alter table public.empresas add column if not exists distribuicao_automatica boolean not null default false;
alter table public.empresas add column if not exists alerta_espera_min int
  check (alerta_espera_min is null or alerta_espera_min between 1 and 240);

create table if not exists public.menu_opcoes (
  id              uuid primary key default gen_random_uuid(),
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  numero          smallint not null check (numero between 1 and 9),
  rotulo          text not null check (char_length(rotulo) between 1 and 60),
  departamento_id uuid not null,
  resposta        text check (resposta is null or char_length(resposta) <= 500),
  criado_em       timestamptz not null default now(),
  unique (empresa_id, numero),
  foreign key (departamento_id, empresa_id) references public.departamentos (id, empresa_id) on delete cascade
);
create index if not exists menu_opcoes_departamento_idx on public.menu_opcoes (departamento_id, empresa_id);

alter table public.atendimentos add column if not exists menu_status text
  check (menu_status is null or menu_status in ('aguardando', 'escolhido', 'desistiu'));
alter table public.atendimentos add column if not exists menu_tentativas smallint not null default 0;
create index if not exists atendimentos_inatividade_idx on public.atendimentos (ultima_mensagem_em)
  where status = 'ativo' and ultima_remetente = 'atendente';

-- Resposta com citação: a mensagem que esta responde (sempre do mesmo atendimento)
alter table public.mensagens add column if not exists resposta_a uuid references public.mensagens (id) on delete set null;
create index if not exists mensagens_resposta_idx on public.mensagens (resposta_a) where resposta_a is not null;

-- Avaliação (NPS) ao encerrar
alter table public.empresas add column if not exists nps_ativo boolean not null default false;
alter table public.empresas add column if not exists nps_pergunta text not null
  default 'De 0 a 10, quanto você recomendaria o nosso atendimento? Responda apenas com o número.'
  check (char_length(nps_pergunta) between 1 and 500);
alter table public.empresas add column if not exists nps_agradecimento text
  default 'Obrigado pela sua avaliação! 💙'
  check (nps_agradecimento is null or char_length(nps_agradecimento) <= 500);
alter table public.motivos add column if not exists pesquisa_nps boolean not null default true;

-- Perfil do agente: codinome (nome mostrado ao cliente) e ramal interno
alter table public.usuarios add column if not exists codinome text
  check (codinome is null or char_length(btrim(codinome)) between 1 and 60);
alter table public.usuarios add column if not exists ramal text check (ramal is null or ramal ~ '^[0-9]{1,10}$');
-- Assinar as mensagens enviadas ao cliente com o codinome (ex.: "*Ana:*" na primeira linha)
alter table public.empresas add column if not exists assinar_mensagens boolean not null default false;
-- Respostas rápidas organizadas em grupos (ex.: "Agendamento", "Exames")
alter table public.respostas_rapidas add column if not exists grupo text
  check (grupo is null or char_length(btrim(grupo)) between 1 and 40);
alter table public.atendimentos add column if not exists nps_status text
  check (nps_status in ('aguardando', 'respondida', 'ignorada'));
alter table public.atendimentos add column if not exists nps_enviado_em timestamptz;
alter table public.atendimentos add column if not exists nps_nota smallint check (nps_nota between 0 and 10);
alter table public.atendimentos add column if not exists nps_respondida_em timestamptz;

-- Mídias: o arquivo fica no Supabase Storage (bucket privado "midias"), caminho
-- <empresa_id>/<atendimento_id>/<arquivo>. Ver sql/integracao.sql (bucket e políticas).
alter table public.mensagens add column if not exists midia_caminho text;
alter table public.mensagens add column if not exists midia_mime text;
alter table public.mensagens add column if not exists midia_nome text;
alter table public.mensagens add column if not exists midia_tamanho bigint;
create index if not exists mensagens_midia_idx on public.mensagens (atendimento_id) where midia_caminho is not null;
-- O mesmo arquivo pode estar em várias mensagens (agendamento para vários contatos)
create index if not exists mensagens_midia_caminho_idx on public.mensagens (midia_caminho) where midia_caminho is not null;

-- Converte texto em uuid sem erro (usado nas políticas do Storage)
create or replace function privado.fn_uuid_ou_nulo(p text)
returns uuid language plpgsql immutable set search_path = '' as $$
begin
  return p::uuid;
exception when others then
  return null;
end $$;

-- Presença real: o front envia um "batimento" a cada minuto (registrar_presenca).
-- Online = status_online (escolha da pessoa) e visto_em recente.
alter table public.usuarios add column if not exists visto_em timestamptz;  -- legado (ver presencas)
create table if not exists public.presencas (
  usuario_id uuid primary key,
  empresa_id uuid not null,
  visto_em   timestamptz not null default now(),
  foreign key (usuario_id, empresa_id) references public.usuarios (id, empresa_id) on delete cascade
);
create index if not exists presencas_empresa_idx on public.presencas (empresa_id);
create index if not exists presencas_usuario_empresa_idx on public.presencas (usuario_id, empresa_id);

-- -----------------------------------------------------------------------------
-- 3. FUNÇÕES AUXILIARES DE SEGURANÇA (usadas pelas políticas RLS e pelas RPCs)
--    SECURITY DEFINER evita recursão de RLS ao consultar "usuarios".
--    search_path vazio: todo nome é qualificado (proteção contra sequestro).
--    Usuário desativado ou empresa suspensa = sem identidade = sem acesso.
-- -----------------------------------------------------------------------------
create or replace function privado.fn_usuario_atual_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select u.id
  from public.usuarios u
  join public.empresas e on e.id = u.empresa_id
  where u.supabase_auth_id = auth.uid() and u.ativo and e.ativa
$$;

create or replace function privado.fn_empresa_atual()
returns uuid language sql stable security definer set search_path = '' as $$
  select u.empresa_id
  from public.usuarios u
  join public.empresas e on e.id = u.empresa_id
  where u.supabase_auth_id = auth.uid() and u.ativo and e.ativa
$$;

create or replace function privado.fn_is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select u.funcao = 'admin'
    from public.usuarios u join public.empresas e on e.id = u.empresa_id
    where u.supabase_auth_id = auth.uid() and u.ativo and e.ativa
  ), false)
$$;

-- Funções (dez/2026): Operador (atendente) < Supervisor < Gestor < Administrador.
--   • fn_is_gestor() = LIDERANÇA (supervisor, gestor e administrador): vê todos os atendimentos, transfere, encerra e
--     reabre os dos outros, acompanha e controla pausas, painel de supervisão, relatórios da empresa, contatos e grupos,
--     e configura o dia a dia (respostas rápidas, etiquetas, motivos e tipos de pausa, variáveis, equipes, escala,
--     controles de pausas e de alertas);
--   • fn_pode_configurar() = gestor e administrador: o restante da operação (horários, feriados, mensagens automáticas,
--     automações, agenda e assistente);
--   • fn_is_admin() = só o administrador: usuários e funções, canais, modelos, custos, privacidade, integração,
--     dados da empresa, saída por inatividade, situação do sistema, histórico, pacotes e backup.
create or replace function privado.fn_is_gestor()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select u.funcao in ('admin', 'gestor', 'supervisor')
    from public.usuarios u join public.empresas e on e.id = u.empresa_id
    where u.supabase_auth_id = auth.uid() and u.ativo and e.ativa
  ), false)
$$;

create or replace function privado.fn_pode_configurar()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select u.funcao in ('admin', 'gestor')
    from public.usuarios u join public.empresas e on e.id = u.empresa_id
    where u.supabase_auth_id = auth.uid() and u.ativo and e.ativa
  ), false)
$$;

create or replace function privado.fn_meus_departamentos()
returns setof uuid language sql stable security definer set search_path = '' as $$
  select ud.departamento_id
  from public.usuario_departamentos ud
  where ud.usuario_id = privado.fn_usuario_atual_id() and ud.recebendo
$$;

-- 4.4j Permissões: a liderança (supervisor, gestor e administrador) tem todas; o operador tem as do seu perfil de acesso
create or replace function privado.fn_tem_permissao(p_permissao text)
returns boolean language sql stable security definer set search_path = '' as $$
  select privado.fn_is_gestor()
    or exists (
    select 1 from public.usuarios u join public.perfis_acesso pa on pa.id = u.perfil_acesso_id
    where u.id = privado.fn_usuario_atual_id() and p_permissao = any (pa.permissoes))
$$;

-- Regra central de visibilidade de um atendimento (sempre dentro da empresa):
--   • supervisor, gestor e administrador veem tudo da empresa;
--   • atendente vê os atendimentos atribuídos a ele (inclusive encerrados);
--   • atendente vê a FILA (pendentes) dos seus departamentos e a fila geral.
create or replace function privado.fn_pode_ver_atendimento(p_atendimento_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.atendimentos a
    where a.id = p_atendimento_id
      and a.empresa_id = privado.fn_empresa_atual()
      and (
        privado.fn_is_gestor()
        or a.usuario_id = privado.fn_usuario_atual_id()
        or (a.status = 'pendente'
            and (a.departamento_id is null
                 or a.departamento_id in (select privado.fn_meus_departamentos())
                 or privado.fn_tem_permissao('ver_todas_filas')))
      )
  )
$$;

-- Pode ESCREVER para o cliente: ticket ativo e (responsável ou gestor)
create or replace function privado.fn_pode_responder(p_atendimento_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.atendimentos a
    where a.id = p_atendimento_id
      and a.empresa_id = privado.fn_empresa_atual()
      and a.status = 'ativo'
      and (a.usuario_id = privado.fn_usuario_atual_id() or privado.fn_is_gestor())
  )
$$;

-- -----------------------------------------------------------------------------
-- 4. TRIGGERS
--    "current_user = 'authenticated'" identifica chamadas vindas do front-end
--    (PostgREST). Dentro das RPCs SECURITY DEFINER, current_user é o dono da
--    função; no backend é service_role. Assim as regras de "não confie no
--    cliente" valem só para o front-end.
-- -----------------------------------------------------------------------------

-- 4.1 Atualiza "atualizado_em" automaticamente
create or replace function privado.fn_tocar_atualizado_em()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.atualizado_em := now();
  return new;
end $$;

drop trigger if exists trg_atendimentos_atualizado on public.atendimentos;
create trigger trg_atendimentos_atualizado
  before update on public.atendimentos
  for each row execute function privado.fn_tocar_atualizado_em();

drop trigger if exists trg_contatos_atualizado on public.contatos;
create trigger trg_contatos_atualizado
  before update on public.contatos
  for each row execute function privado.fn_tocar_atualizado_em();

-- 4.2 Controla "encerrado_em" conforme o status
create or replace function privado.fn_atendimento_status()
returns trigger language plpgsql set search_path = '' as $$
begin
  -- Contato anonimizado não pode ter atendimento aberto (nem reaberto, assumido ou transferido)
  if new.status <> 'encerrado'
     and exists (select 1 from public.contatos c where c.id = new.contato_id and c.anonimizado_em is not null) then
    raise exception 'Este contato foi anonimizado (LGPD) e não pode ter atendimento em andamento.' using errcode = '55000';
  end if;
  if new.status = 'encerrado' and (tg_op = 'INSERT' or old.status is distinct from 'encerrado') then
    new.encerrado_em := now();
    new.nao_lidas := 0;
  elsif new.status <> 'encerrado' then
    new.encerrado_em := null;
  end if;
  return new;
end $$;

drop trigger if exists trg_atendimentos_status on public.atendimentos;
create trigger trg_atendimentos_status
  before insert or update of status on public.atendimentos
  for each row execute function privado.fn_atendimento_status();

-- 4.2b Marca quando o responsável atual assumiu (cronômetro do atendimento)
create or replace function privado.fn_atendimento_assumido()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.usuario_id is null or new.status <> 'ativo' then
    new.assumido_em := null;
  elsif tg_op = 'INSERT' or new.usuario_id is distinct from old.usuario_id or old.status <> 'ativo' then
    new.assumido_em := now();
  end if;
  if new.assumido_em is not null and new.primeiro_atendimento_em is null then
    new.primeiro_atendimento_em := new.assumido_em;
  end if;
  -- Entrou (ou voltou) para a fila: recomeça a contagem de posição
  if new.status = 'pendente' and (tg_op = 'INSERT' or old.status <> 'pendente') then
    new.entrou_fila_em := now();
    new.posicao_avisada := null;
    new.posicao_avisada_em := null;
  end if;
  return new;
end $$;

drop trigger if exists trg_atendimentos_assumido on public.atendimentos;
create trigger trg_atendimentos_assumido
  before insert or update of usuario_id, status on public.atendimentos
  for each row execute function privado.fn_atendimento_assumido();

-- 4.3 O front-end nunca escolhe a empresa: ela vem sempre da sessão
create or replace function privado.fn_forcar_empresa()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user = 'authenticated' then
    new.empresa_id := privado.fn_empresa_atual();
    if new.empresa_id is null then
      raise exception 'Sessão sem empresa ativa.' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['departamentos', 'usuario_departamentos', 'canais', 'contatos', 'respostas_rapidas',
                           'etiquetas', 'contato_etiquetas', 'motivos', 'campos_personalizados',
                           'grupos_contatos', 'grupo_contato_membros', 'contato_vinculos', 'mensagens_favoritas',
                           'pausas_escala', 'feriados', 'perfis_acesso', 'lembretes',
                           'especialidades', 'convenios', 'profissionais', 'profissional_convenios', 'agenda_grade', 'agenda_bloqueios',
                           'assistente_conhecimento'] loop
    execute format('drop trigger if exists trg_%s_empresa on public.%I', t, t);
    execute format('create trigger trg_%s_empresa before insert on public.%I
                    for each row execute function privado.fn_forcar_empresa()', t, t);
  end loop;
end $$;

-- 4.3b Histórico de alterações das configurações. Só registra o que alguém logado fez pelo painel
--      (auth.uid() presente); rotinas do banco e do backend não entram. TG_ARGV[0] = colunas
--      acompanhadas, separadas por vírgula ('*' = todas). Textos longos ficam cortados em 300 caracteres.
create or replace function privado.fn_registrar_config()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_eu      public.usuarios;
  v_antes   jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) else '{}'::jsonb end;
  v_depois  jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) else '{}'::jsonb end;
  v_linha   jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  v_campos  text[] := string_to_array(coalesce(tg_argv[0], '*'), ',');
  v_ignorar text[] := array['id', 'empresa_id', 'criado_em', 'atualizado_em'];
  v_dif     jsonb := '{}'::jsonb;
  v_item    text;
  v_empresa uuid := (v_linha ->> case when tg_table_name = 'empresas' then 'id' else 'empresa_id' end)::uuid;
  k         text;
begin
  if auth.uid() is null then return null; end if;
  select u.* into v_eu from public.usuarios u where u.supabase_auth_id = auth.uid() and u.empresa_id = v_empresa;
  if not found then return null; end if;
  -- Apagado junto com a empresa: não há onde registrar
  if not exists (select 1 from public.empresas where id = v_empresa) then return null; end if;

  for k in select jsonb_object_keys(v_antes || v_depois) loop
    continue when k = any (v_ignorar) or (v_campos <> array['*'] and not k = any (v_campos));
    if (v_antes -> k) is distinct from (v_depois -> k) then
      v_dif := v_dif || jsonb_build_object(k, jsonb_build_object(
        'de',   case when jsonb_typeof(v_antes -> k) = 'string' then to_jsonb(left(v_antes ->> k, 300)) else v_antes -> k end,
        'para', case when jsonb_typeof(v_depois -> k) = 'string' then to_jsonb(left(v_depois ->> k, 300)) else v_depois -> k end));
    end if;
  end loop;
  if v_dif = '{}'::jsonb then return null; end if;
  if tg_op <> 'UPDATE' then v_dif := '{}'::jsonb; end if;  -- criar/apagar: basta o nome do item

  v_item := case tg_table_name
    when 'usuario_departamentos' then
      (select u.nome from public.usuarios u where u.id = (v_linha ->> 'usuario_id')::uuid) || ' → ' ||
      (select d.nome from public.departamentos d where d.id = (v_linha ->> 'departamento_id')::uuid)
    when 'pausas_escala' then
      (select u.nome from public.usuarios u where u.id = (v_linha ->> 'usuario_id')::uuid) || ' · ' ||
      (select m.nome from public.motivos m where m.id = (v_linha ->> 'motivo_id')::uuid) || ' às ' ||
      left(v_linha ->> 'horario', 5)
    when 'feriados' then to_char((v_linha ->> 'data')::date, 'DD/MM/YYYY') || ' · ' || (v_linha ->> 'nome')
    when 'convites' then v_linha ->> 'email'
    when 'agenda_grade' then
      (select p.nome from public.profissionais p where p.id = (v_linha ->> 'profissional_id')::uuid) || ' · ' ||
      (array['dom','seg','ter','qua','qui','sex','sáb'])[(v_linha ->> 'dia_semana')::int + 1] || ' ' ||
      left(v_linha ->> 'hora_inicio', 5) || '–' || left(v_linha ->> 'hora_fim', 5)
    when 'agenda_bloqueios' then coalesce(v_linha ->> 'motivo', 'Bloqueio') || ' · ' ||
      to_char((v_linha ->> 'inicio')::timestamptz, 'DD/MM/YYYY')
    when 'profissional_convenios' then
      (select p.nome from public.profissionais p where p.id = (v_linha ->> 'profissional_id')::uuid) || ' → ' ||
      (select c.nome from public.convenios c where c.id = (v_linha ->> 'convenio_id')::uuid)
    else coalesce(v_linha ->> 'nome', v_linha ->> 'atalho', v_linha ->> 'rotulo')
  end;

  insert into public.config_registros (empresa_id, usuario_id, usuario_nome, secao, acao, item, alteracoes)
  values (v_empresa, v_eu.id, v_eu.nome, tg_table_name,
          case tg_op when 'INSERT' then 'criou' when 'UPDATE' then 'alterou' else 'apagou' end,
          left(v_item, 200), v_dif);
  return null;
end $$;

do $$
declare
  r record;
begin
  for r in select * from (values
      ('empresas', '*'), ('departamentos', '*'), ('usuario_departamentos', '*'), ('canais', '*'),
      ('usuarios', 'nome,funcao,ativo,codinome,ramal,perfil_acesso_id'), ('respostas_rapidas', '*'), ('etiquetas', '*'),
      ('motivos', '*'), ('campos_personalizados', '*'), ('feriados', '*'), ('pausas_escala', '*'), ('menu_opcoes', '*'), ('perfis_acesso', '*'),
      ('especialidades', '*'), ('convenios', '*'), ('profissionais', '*'), ('profissional_convenios', '*'), ('agenda_grade', '*'), ('agenda_bloqueios', '*'),
      ('assistente_conhecimento', '*'), ('convites', 'email,funcao')) as t(tabela, campos)
  loop
    execute format('drop trigger if exists trg_%s_registrar_config on public.%I', r.tabela, r.tabela);
    execute format('create trigger trg_%s_registrar_config after insert or update or delete on public.%I
                    for each row execute function privado.fn_registrar_config(%L)', r.tabela, r.tabela, r.campos);
  end loop;
end $$;

-- 4.4 Mensagens: empresa herdada do ticket; campos sensíveis definidos pelo servidor
--     (NÃO é security definer: precisa enxergar o current_user real de quem insere)
create or replace function privado.fn_mensagem_antes_inserir()
returns trigger language plpgsql set search_path = '' as $$
begin
  select a.empresa_id into new.empresa_id
  from public.atendimentos a where a.id = new.atendimento_id;
  if new.empresa_id is null then
    raise exception 'Atendimento inexistente.' using errcode = '23503';
  end if;
  -- Só se cita mensagem do mesmo atendimento
  if new.resposta_a is not null and not exists (
    select 1 from public.mensagens m where m.id = new.resposta_a and m.atendimento_id = new.atendimento_id
  ) then
    raise exception 'Mensagem citada inválida.' using errcode = '22023';
  end if;

  if current_user = 'authenticated' then
    new.conteudo := btrim(coalesce(new.conteudo, ''));
    if new.midia_caminho is not null then
      -- Arquivo: precisa estar na pasta desta empresa e deste atendimento
      if split_part(new.midia_caminho, '/', 1) <> new.empresa_id::text
         or split_part(new.midia_caminho, '/', 2) <> new.atendimento_id::text
         or split_part(new.midia_caminho, '/', 3) = '' then
        raise exception 'Arquivo inválido para este atendimento.' using errcode = '22023';
      end if;
      new.tipo := case
        when new.midia_mime like 'image/%' then 'image'
        when new.midia_mime like 'audio/%' then 'audio'
        when new.midia_mime like 'video/%' then 'video'
        else 'document' end;
      if char_length(new.conteudo) > 1024 then
        raise exception 'A legenda deve ter até 1024 caracteres.' using errcode = '22023';
      end if;
      if new.conteudo = '' then
        new.conteudo := case new.tipo when 'image' then '📷 Imagem' when 'audio' then '🎤 Áudio'
                                      when 'video' then '🎬 Vídeo' else '📄 ' || coalesce(new.midia_nome, 'Documento') end;
      end if;
    else
      if char_length(new.conteudo) not between 1 and 4096 then
        raise exception 'A mensagem deve ter entre 1 e 4096 caracteres.' using errcode = '22023';
      end if;
      new.tipo := 'text';
      new.midia_mime := null; new.midia_nome := null; new.midia_tamanho := null;
    end if;
    new.remetente_tipo       := 'atendente';
    new.remetente_usuario_id := privado.fn_usuario_atual_id();
    new.remetente_nome       := (select u.nome from public.usuarios u where u.id = new.remetente_usuario_id);
    new.status_leitura       := 'pendente';
    new.wa_message_id        := null;
    new.erro_detalhe         := null;
    new.enviado_em           := now();
  elsif current_user not in ('anon', 'service_role') and new.remetente_tipo = 'atendente' and new.dados is null
        and new.midia_caminho is null and coalesce(new.tipo, 'text') = 'text' then
    -- Mensagem automática do banco (assistente, menu, avisos): opções numeradas viram botões/lista no WhatsApp
    new.dados := privado.fn_dados_interativo(new.empresa_id, new.id, new.conteudo);
  end if;
  return new;
end $$;

drop trigger if exists trg_mensagens_antes_inserir on public.mensagens;
create trigger trg_mensagens_antes_inserir
  before insert on public.mensagens
  for each row execute function privado.fn_mensagem_antes_inserir();

-- 4.4b Notas internas: empresa vem do ticket; autor e horário definidos pelo servidor
create or replace function privado.fn_anotacao_antes_inserir()
returns trigger language plpgsql set search_path = '' as $$
begin
  select a.empresa_id into new.empresa_id from public.atendimentos a where a.id = new.atendimento_id;
  if new.empresa_id is null then
    raise exception 'Atendimento inexistente.' using errcode = '23503';
  end if;
  select a.contato_id into new.contato_id from public.atendimentos a where a.id = new.atendimento_id;
  if current_user = 'authenticated' then
    new.texto      := btrim(new.texto);
    new.usuario_id := privado.fn_usuario_atual_id();
    new.autor_nome := (select u.nome from public.usuarios u where u.id = new.usuario_id);
    new.criado_em  := now();
    new.lembrete_avisado_em := null;
    new.concluida_em := null;
  end if;
  return new;
end $$;

-- Edição de anotação: marca "editada"; lembrete remarcado volta a avisar
create or replace function privado.fn_anotacao_antes_atualizar()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.texto is distinct from old.texto then
    new.texto := btrim(new.texto);
    new.editado_em := now();
  end if;
  if new.lembrete_em is distinct from old.lembrete_em then
    new.lembrete_avisado_em := null;
  end if;
  return new;
end $$;

drop trigger if exists trg_anotacoes_antes_atualizar on public.anotacoes;
create trigger trg_anotacoes_antes_atualizar
  before update on public.anotacoes
  for each row execute function privado.fn_anotacao_antes_atualizar();

drop trigger if exists trg_anotacoes_antes_inserir on public.anotacoes;
create trigger trg_anotacoes_antes_inserir
  before insert on public.anotacoes
  for each row execute function privado.fn_anotacao_antes_inserir();

-- 4.4b1 Nome do feriado da empresa no dia (nulo = dia normal)
create or replace function privado.fn_feriado(p_empresa_id uuid, p_dia date)
returns text language sql stable security definer set search_path = '' as $$
  select f.nome from public.feriados f
  where f.empresa_id = p_empresa_id
    and (f.data = p_dia
         or (f.anual and extract(month from f.data) = extract(month from p_dia)
                     and extract(day from f.data) = extract(day from p_dia)))
  order by (f.data = p_dia) desc
  limit 1
$$;

-- 4.4b2 Está dentro do horário de atendimento da equipe (ou da empresa)?
--       Sem horário configurado = sempre aberto. Com horário, feriado = fechado.
create or replace function privado.fn_em_expediente(p_empresa_id uuid, p_departamento_id uuid, p_agora timestamptz default now())
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case
      when x.ini is null or x.fim is null then true
      when privado.fn_feriado(p_empresa_id, x.local::date) is not null then false
      else extract(isodow from x.local)::smallint = any (x.dias)
           and x.local::time >= x.ini and x.local::time < x.fim
    end
    from (
      select coalesce(d.horario_inicio, e.horario_inicio) as ini,
             coalesce(d.horario_fim, e.horario_fim) as fim,
             coalesce(d.dias_semana, e.dias_semana) as dias,
             (p_agora at time zone e.fuso) as local
      from public.empresas e
      left join public.departamentos d on d.id = p_departamento_id and d.empresa_id = e.id
      where e.id = p_empresa_id
    ) x
  ), true)
$$;

-- 4.4c Fila de espera: avisa (e atualiza) a posição do cliente na fila da equipe.
--      Chamada pelo pg_cron a cada minuto e na hora em que o cliente escreve.
create or replace function public.processar_fila_espera(p_atendimento_id uuid default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r record;
  v_enviados integer := 0;
begin
  for r in
    with fila as (
      select a.id, a.posicao_avisada, a.posicao_avisada_em, a.ultima_msg_cliente_em,
             e.fila_mensagem, e.fila_intervalo_min,
             row_number() over (partition by a.empresa_id, a.departamento_id
                                order by a.prioridade desc, coalesce(a.entrou_fila_em, a.criado_em), a.criado_em) as posicao
      from public.atendimentos a
      join public.empresas e on e.id = a.empresa_id
      where a.status = 'pendente' and coalesce(btrim(e.fila_mensagem), '') <> ''
        and a.menu_status is distinct from 'aguardando' and a.assistente_status is distinct from 'conversando'                -- ainda escolhendo no menu
        and privado.fn_em_expediente(a.empresa_id, a.departamento_id)   -- fora do horário vale o aviso de expediente
    )
    select * from fila
    where (p_atendimento_id is null or id = p_atendimento_id)
      and ultima_msg_cliente_em > now() - interval '24 hours'      -- janela da Meta aberta
      and (posicao_avisada is null
           or (posicao < posicao_avisada
               and posicao_avisada_em < now() - make_interval(mins => fila_intervalo_min)))
  loop
    insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
    values (r.id, 'atendente', 'Automático', replace(r.fila_mensagem, '{{posicao}}', r.posicao::text), 'pendente');
    update public.atendimentos set posicao_avisada = r.posicao, posicao_avisada_em = now() where id = r.id;
    v_enviados := v_enviados + 1;
  end loop;
  return v_enviados + privado.fn_avisar_alta_demanda(p_atendimento_id);
end $$;

-- 4.4c2 Alta demanda: fila da equipe com N ou mais pessoas → cada uma recebe UM aviso (só no expediente e com a
--       janela de 24 h aberta). {{fila}} = pessoas esperando na fila da equipe.
create or replace function privado.fn_avisar_alta_demanda(p_atendimento_id uuid default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r record;
  v_n integer := 0;
begin
  for r in
    with fila as (
      select a.id, a.alta_demanda_avisada_em, a.ultima_msg_cliente_em, e.alta_demanda_limite, e.alta_demanda_mensagem,
             count(*) over (partition by a.empresa_id, a.departamento_id) as na_fila
      from public.atendimentos a
      join public.empresas e on e.id = a.empresa_id
      where a.status = 'pendente' and e.alta_demanda_limite is not null
        and coalesce(btrim(e.alta_demanda_mensagem), '') <> ''
        and a.menu_status is distinct from 'aguardando' and a.assistente_status is distinct from 'conversando'
        and privado.fn_em_expediente(a.empresa_id, a.departamento_id)
    )
    select * from fila
    where (p_atendimento_id is null or id = p_atendimento_id)
      and na_fila >= alta_demanda_limite and alta_demanda_avisada_em is null
      and ultima_msg_cliente_em > now() - interval '24 hours'
  loop
    if privado.fn_enviar_automatica(r.id, replace(r.alta_demanda_mensagem, '{{fila}}', r.na_fila::text), null) then
      v_n := v_n + 1;
    end if;
    update public.atendimentos set alta_demanda_avisada_em = now() where id = r.id;
  end loop;
  return v_n;
end $$;

-- 4.4d Mensagem automática fora do expediente ({{inicio}} e {{fim}} viram o horário da equipe)
create or replace function privado.fn_avisar_fora_expediente(p_atendimento_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_at    public.atendimentos;
  v_texto text;
  v_ini   time;
  v_fim   time;
  v_feriado text;
  v_msg_feriado text;
begin
  select * into v_at from public.atendimentos where id = p_atendimento_id;
  if v_at.status = 'encerrado' or privado.fn_em_expediente(v_at.empresa_id, v_at.departamento_id) then return; end if;
  if v_at.fora_expediente_avisado_em > now() - interval '12 hours' then return; end if;
  select e.mensagem_fora_expediente, coalesce(d.horario_inicio, e.horario_inicio), coalesce(d.horario_fim, e.horario_fim),
         privado.fn_feriado(e.id, (now() at time zone e.fuso)::date), e.mensagem_feriado
    into v_texto, v_ini, v_fim, v_feriado, v_msg_feriado
  from public.empresas e left join public.departamentos d on d.id = v_at.departamento_id
  where e.id = v_at.empresa_id;
  -- Em feriado, usa a mensagem própria ({{feriado}} vira o nome), se houver
  if v_feriado is not null and coalesce(btrim(v_msg_feriado), '') <> '' then
    v_texto := replace(v_msg_feriado, '{{feriado}}', v_feriado);
  end if;
  if coalesce(btrim(v_texto), '') = '' then return; end if;
  v_texto := replace(replace(v_texto, '{{inicio}}', coalesce(to_char(v_ini, 'HH24:MI'), '')),
                     '{{fim}}', coalesce(to_char(v_fim, 'HH24:MI'), ''));
  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
  values (p_atendimento_id, 'atendente', 'Automático', v_texto, 'pendente');
  update public.atendimentos set fora_expediente_avisado_em = now() where id = p_atendimento_id;
end $$;

-- 4.4e Menu de boas-vindas ----------------------------------------------------
create or replace function privado.fn_texto_menu(p_empresa_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select e.menu_mensagem || E'\n\n' || string_agg('*' || o.numero || '* - ' || o.rotulo, E'\n' order by o.numero)
  from public.empresas e join public.menu_opcoes o on o.empresa_id = e.id
  where e.id = p_empresa_id
  group by e.menu_mensagem
$$;

-- Chamado a cada mensagem do paciente. true = o menu cuidou da mensagem (enviou o menu ou pediu de novo).
-- Só vale para conversa nova na fila geral, dentro do expediente e com a empresa usando o menu.
create or replace function privado.fn_processar_menu(p_atendimento_id uuid, p_texto text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_at    public.atendimentos;
  v_menu  text;
  v_op    public.menu_opcoes;
  v_dep   text;
  v_txt   text := lower(btrim(coalesce(p_texto, '')));
begin
  select * into v_at from public.atendimentos where id = p_atendimento_id for update;
  if v_at.status <> 'pendente' or v_at.departamento_id is not null
     or v_at.menu_status in ('escolhido', 'desistiu')
     or not (select menu_ativo from public.empresas where id = v_at.empresa_id) then
    return false;
  end if;
  v_menu := privado.fn_texto_menu(v_at.empresa_id);
  if v_menu is null then return false; end if;                         -- menu ligado sem opções
  if v_at.menu_status is null then
    if not privado.fn_em_expediente(v_at.empresa_id, null) then return false; end if;  -- vale o aviso de expediente
    insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
    values (p_atendimento_id, 'atendente', 'Automático', v_menu, 'pendente');
    update public.atendimentos set menu_status = 'aguardando', menu_tentativas = 0 where id = p_atendimento_id;
    return true;
  end if;

  -- Aguardando a escolha: aceita "2", "2.", "2)", "opção 2" ou o nome da opção
  select o.* into v_op from public.menu_opcoes o
   where o.empresa_id = v_at.empresa_id
     and (substring(v_txt from '^(?:op[cç][aã]o\s*)?(\d)\s*[.)-]?$')::smallint = o.numero
          or v_txt = lower(o.rotulo))
   limit 1;
  if found then
    select nome into v_dep from public.departamentos where id = v_op.departamento_id;
    perform privado.fn_registrar_sistema(p_atendimento_id, 'Paciente escolheu "' || v_op.rotulo || '" no menu → ' || v_dep);
    update public.atendimentos set departamento_id = v_op.departamento_id, menu_status = 'escolhido' where id = p_atendimento_id;
    insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
    values (p_atendimento_id, 'atendente', 'Automático',
            coalesce(nullif(btrim(replace(coalesce(v_op.resposta, ''), '{{equipe}}', v_dep)), ''),
                     'Certo! Você será atendido(a) pela equipe ' || v_dep || '. Aguarde um momento.'), 'pendente');
    return false;   -- segue o fluxo normal: distribuição e aviso de fila da equipe escolhida
  end if;

  if v_at.menu_tentativas >= 2 then
    perform privado.fn_registrar_sistema(p_atendimento_id, 'Paciente não escolheu uma opção do menu; ficou na fila geral');
    update public.atendimentos set menu_status = 'desistiu' where id = p_atendimento_id;
    return false;
  end if;
  update public.atendimentos set menu_tentativas = menu_tentativas + 1 where id = p_atendimento_id;
  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
  values (p_atendimento_id, 'atendente', 'Automático', 'Não entendi. Responda só com o número da opção:' || E'\n\n' ||
          (select string_agg('*' || numero || '* - ' || rotulo, E'\n' order by numero) from public.menu_opcoes where empresa_id = v_at.empresa_id),
          'pendente');
  return true;
end $$;

-- 4.4f Distribuição automática -------------------------------------------------
-- Entrega conversas da fila a quem está disponível (online há menos de 3 min, sem pausa e recebendo a
-- equipe), sempre para quem tem menos conversas em andamento. Sem limite de conversas por pessoa.
-- p_atendimento_id nulo = toda a fila (pg_cron); só dentro do expediente.
create or replace function privado.fn_distribuir(p_atendimento_id uuid default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r     record;
  v_u   public.usuarios;
  v_n   integer := 0;
begin
  for r in
    select a.id, a.empresa_id, a.departamento_id from public.atendimentos a
    join public.empresas e on e.id = a.empresa_id
    where a.status = 'pendente' and e.distribuicao_automatica and e.ativa
      and (p_atendimento_id is null or a.id = p_atendimento_id)
      and a.menu_status is distinct from 'aguardando' and a.assistente_status is distinct from 'conversando'
      and privado.fn_em_expediente(a.empresa_id, a.departamento_id)
    order by a.prioridade desc, coalesce(a.entrou_fila_em, a.criado_em)
    limit 100
    for update of a skip locked
  loop
    select u.* into v_u from public.usuarios u
    join public.presencas p on p.usuario_id = u.id
    where u.empresa_id = r.empresa_id and u.ativo and u.status_online and p.visto_em > now() - interval '3 minutes'
      and exists (select 1 from public.usuario_departamentos ud
                   where ud.usuario_id = u.id and ud.recebendo
                     and (r.departamento_id is null or ud.departamento_id = r.departamento_id))
    order by (select count(*) from public.atendimentos x where x.usuario_id = u.id and x.status = 'ativo'),
             (select max(x.assumido_em) from public.atendimentos x where x.usuario_id = u.id) nulls first,
             u.id
    limit 1;
    continue when v_u.id is null;
    update public.atendimentos set usuario_id = v_u.id, status = 'ativo' where id = r.id and status = 'pendente';
    perform privado.fn_registrar_sistema(r.id, 'Distribuído automaticamente para ' || v_u.nome);
    perform privado.fn_enviar_saudacao(r.id, v_u);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- 4.4g Encerramento por inatividade (pg_cron, a cada minuto) --------------------
create or replace function privado.fn_encerrar_inativos()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r        record;
  v_n      integer := 0;
  v_motivo public.motivos;
begin
  for r in
    select a.*, e.inatividade_min, e.inatividade_mensagem, e.inatividade_motivo_id, e.nps_ativo, e.nps_pergunta
    from public.atendimentos a
    join public.empresas e on e.id = a.empresa_id
    where a.status = 'ativo' and a.ultima_remetente = 'atendente' and e.inatividade_min is not null and e.ativa
      and a.ultima_mensagem_em < now() - make_interval(mins => e.inatividade_min)
    order by a.ultima_mensagem_em
    limit 200
    for update of a skip locked
  loop
    v_motivo := null;
    if r.inatividade_motivo_id is not null then
      select * into v_motivo from public.motivos where id = r.inatividade_motivo_id and ativo;
    end if;
    if coalesce(btrim(r.inatividade_mensagem), '') <> '' and r.ultima_msg_cliente_em > now() - interval '24 hours' then
      insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
      values (r.id, 'atendente', 'Automático', r.inatividade_mensagem, 'pendente');
    end if;
    perform privado.fn_registrar_sistema(r.id, 'Atendimento encerrado automaticamente após ' || r.inatividade_min
      || ' min sem resposta do paciente' || coalesce(' · Motivo: ' || v_motivo.nome, ''));
    update public.atendimentos set status = 'encerrado', motivo_encerramento_id = v_motivo.id where id = r.id;
    -- Pesquisa só se o motivo pedir (a Liga desliga em "Sem resposta")
    if r.nps_ativo and coalesce(v_motivo.pesquisa_nps, false) and r.ultima_msg_cliente_em > now() - interval '24 hours'
       and not exists (select 1 from public.contatos c where c.id = r.contato_id and c.opt_out_em is not null) then
      insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
      values (r.id, 'atendente', 'Automático', r.nps_pergunta, 'pendente');
      update public.atendimentos set nps_status = 'aguardando', nps_enviado_em = now() where id = r.id;
    end if;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- Rotina do pg_cron: as duas automações que dependem do relógio
create or replace function privado.fn_automacoes()
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform privado.fn_encerrar_inativos();
  perform privado.fn_expirar_assistente();
  perform privado.fn_enviar_lembretes_consulta();
  perform privado.fn_distribuir(null);
end $$;

-- Menu de boas-vindas pelo painel (admin): substitui todas as opções de uma vez
create or replace function public.salvar_menu_opcoes(p_opcoes jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_n int;
begin
  if v_eu.funcao not in ('admin', 'gestor') then
    raise exception 'Apenas administradores e gestores alteram o menu de boas-vindas.' using errcode = '42501';
  end if;
  if jsonb_typeof(coalesce(p_opcoes, '[]')) <> 'array' or jsonb_array_length(coalesce(p_opcoes, '[]')) > 9 then
    raise exception 'O menu tem no máximo 9 opções.' using errcode = '22023';
  end if;
  select count(*) into v_n from jsonb_array_elements(coalesce(p_opcoes, '[]')) o
   where not exists (select 1 from public.departamentos d
                     where d.id = privado.fn_uuid_ou_nulo(o ->> 'departamento_id') and d.empresa_id = v_eu.empresa_id)
      or char_length(btrim(coalesce(o ->> 'rotulo', ''))) not between 1 and 60;
  if v_n > 0 then raise exception 'Cada opção precisa de um nome (até 60 caracteres) e de uma equipe.' using errcode = '22023'; end if;
  delete from public.menu_opcoes where empresa_id = v_eu.empresa_id;
  insert into public.menu_opcoes (empresa_id, numero, rotulo, departamento_id, resposta)
  select v_eu.empresa_id, o.ord::smallint, btrim(o.v ->> 'rotulo'), (o.v ->> 'departamento_id')::uuid,
         nullif(btrim(coalesce(o.v ->> 'resposta', '')), '')
  from jsonb_array_elements(coalesce(p_opcoes, '[]')) with ordinality as o(v, ord);
end $$;

-- 4.4h Opt-out por palavra-chave (mensagem inteira, sem acento/pontuação). "CANCELAR" fica de fora de
--      propósito: num hospital costuma ser "cancelar a consulta". true = a mensagem era o pedido.
create or replace function privado.fn_processar_optout(p_atendimento_id uuid, p_texto text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_txt  text := btrim(regexp_replace(lower(translate(coalesce(p_texto, ''), 'ÁÀÂÃÉÊÍÓÔÕÚÇáàâãéêíóôõúç', 'AAAAEEIOOOUCaaaaeeiooouc')), '[^a-z ]', '', 'g'));
  v_at   public.atendimentos;
  v_c    public.contatos;
  v_msg  text;
  v_sair boolean;
begin
  v_txt := regexp_replace(v_txt, '\s+', ' ', 'g');
  if v_txt in ('sair', 'parar', 'stop', 'descadastrar', 'sair da lista', 'parar mensagens',
               'nao quero receber', 'nao quero mais receber', 'nao quero receber mensagens') then
    v_sair := true;
  elsif v_txt in ('voltar', 'quero receber', 'aceito receber', 'voltar a receber') then
    v_sair := false;
  else
    return false;
  end if;
  select * into v_at from public.atendimentos where id = p_atendimento_id;
  select * into v_c from public.contatos where id = v_at.contato_id for update;
  if not v_sair and v_c.opt_out_em is null then return false; end if;   -- "voltar" sem ter saído: conversa normal

  update public.contatos set opt_out_em = case when v_sair then now() end,
                             opt_out_origem = case when v_sair then 'paciente' end
   where id = v_c.id;
  perform privado.fn_registrar_lgpd(v_c.empresa_id, case when v_sair then 'opt_out' else 'opt_in' end, v_c.id,
                                    jsonb_build_object('origem', 'paciente', 'palavra', upper(v_txt)));
  perform privado.fn_registrar_sistema(p_atendimento_id, case when v_sair
    then 'Paciente pediu para não receber mensagens programadas (' || upper(v_txt) || ')'
    else 'Paciente voltou a aceitar mensagens programadas (' || upper(v_txt) || ')' end);
  select case when v_sair then optout_mensagem else optin_mensagem end into v_msg from public.empresas where id = v_c.empresa_id;
  if coalesce(btrim(v_msg), '') <> '' then
    insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
    values (p_atendimento_id, 'atendente', 'Automático', v_msg, 'pendente');
  end if;
  return true;
end $$;

-- Gestor marca ou desmarca (ex.: o paciente pediu por telefone). Fica no registro da LGPD.
create or replace function public.definir_opt_out(p_contato_id uuid, p_nao_receber boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if not privado.fn_is_gestor() then
    raise exception 'Apenas administradores, gestores e supervisores alteram o recebimento de mensagens.' using errcode = '42501';
  end if;
  update public.contatos set opt_out_em = case when p_nao_receber then coalesce(opt_out_em, now()) end,
                             opt_out_origem = case when p_nao_receber then 'equipe' end
   where id = p_contato_id and empresa_id = v_eu.empresa_id;
  if not found then raise exception 'Contato não encontrado.' using errcode = '22023'; end if;
  perform privado.fn_registrar_lgpd(v_eu.empresa_id, case when p_nao_receber then 'opt_out' else 'opt_in' end,
                                    p_contato_id, jsonb_build_object('origem', 'equipe'));
end $$;

-- 4.4i Painel de supervisão (TV): só números, nomes da equipe e protocolos; nunca nome ou texto de paciente
create or replace function public.painel_supervisao()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_eu   public.usuarios := privado.fn_exigir_usuario();
  v_emp  public.empresas;
  v_ini  timestamptz;
begin
  if not privado.fn_tem_permissao('painel_supervisao') then
    raise exception 'Apenas administradores, gestores e supervisores veem o painel de supervisão.' using errcode = '42501';
  end if;
  select * into v_emp from public.empresas where id = v_eu.empresa_id;
  v_ini := date_trunc('day', now() at time zone v_emp.fuso) at time zone v_emp.fuso;
  return jsonb_build_object(
    'agora', now(),
    'alerta_espera_min', v_emp.alerta_espera_min,
    'em_expediente', privado.fn_em_expediente(v_emp.id, null),
    'fila', coalesce((
      select jsonb_agg(f order by (f ->> 'maior_espera_seg')::numeric desc nulls last) from (
        select jsonb_build_object(
          'equipe', coalesce(d.nome, 'Fila geral'), 'cor', coalesce(d.cor_identificacao, '#667781'),
          'aguardando', count(*),
          'maior_espera_seg', floor(extract(epoch from now() - min(coalesce(a.entrou_fila_em, a.criado_em)))),
          'protocolos', (array_agg(a.codigo_ticket order by coalesce(a.entrou_fila_em, a.criado_em)))[1:6]) as f
        from public.atendimentos a left join public.departamentos d on d.id = a.departamento_id
        where a.empresa_id = v_emp.id and a.status = 'pendente'
        group by d.id, d.nome, d.cor_identificacao) x), '[]'::jsonb),
    'em_atendimento', (select count(*) from public.atendimentos where empresa_id = v_emp.id and status = 'ativo'),
    'esperando_resposta', (select count(*) from public.atendimentos where empresa_id = v_emp.id and status = 'ativo' and ultima_remetente = 'cliente'),
    'maior_espera_resposta_seg', (select floor(extract(epoch from now() - min(ultima_mensagem_em))) from public.atendimentos
                                   where empresa_id = v_emp.id and status = 'ativo' and ultima_remetente = 'cliente'),
    'hoje', (select jsonb_build_object(
        'novos', count(*) filter (where a.criado_em >= v_ini),
        'encerrados', count(*) filter (where a.status = 'encerrado' and a.encerrado_em >= v_ini),
        'tme_seg', floor(avg(extract(epoch from a.primeiro_atendimento_em - a.criado_em)) filter (where a.criado_em >= v_ini and a.primeiro_atendimento_em is not null)),
        'tma_seg', floor(avg(extract(epoch from a.encerrado_em - a.primeiro_atendimento_em)) filter (where a.status = 'encerrado' and a.encerrado_em >= v_ini and a.primeiro_atendimento_em is not null)),
        'nps_media', round(avg(a.nps_nota) filter (where a.nps_nota is not null and a.encerrado_em >= v_ini), 1),
        'nps_respostas', count(a.nps_nota) filter (where a.encerrado_em >= v_ini))
      from public.atendimentos a where a.empresa_id = v_emp.id and (a.criado_em >= v_ini or a.encerrado_em >= v_ini)),
    'atendentes', coalesce((
      select jsonb_agg(jsonb_build_object(
          'nome', coalesce(nullif(btrim(u.codinome), ''), u.nome),
          'estado', case when not u.status_online and u.pausa_desde is not null then 'pausa'
                         when p.visto_em is null or p.visto_em < now() - interval '3 minutes' then 'offline'
                         when not u.status_online then 'pausa' else 'online' end,
          'pausa_motivo', u.pausa_motivo, 'pausa_desde', u.pausa_desde, 'pausa_limite_min', u.pausa_limite_min,
          -- Em pausa com o LigaZap fechado: o painel não consegue avisar a pessoa
          'painel_fechado', (p.visto_em is null or p.visto_em < now() - interval '3 minutes'),
          'alerta_externo', exists (select 1 from public.push_inscricoes pi where pi.usuario_id = u.id) or privado.fn_agente_online(u.id),
          'alerta_desktop', privado.fn_agente_online(u.id),
          'ativos', (select count(*) from public.atendimentos x where x.usuario_id = u.id and x.status = 'ativo'),
          'encerrados_hoje', (select count(*) from public.atendimentos x where x.usuario_id = u.id and x.status = 'encerrado' and x.encerrado_em >= v_ini))
        order by (case when not u.status_online and u.pausa_desde is not null then 1
                       when p.visto_em is null or p.visto_em < now() - interval '3 minutes' then 2 when not u.status_online then 1 else 0 end), u.nome)
      from public.usuarios u left join public.presencas p on p.usuario_id = u.id
      where u.empresa_id = v_emp.id and u.ativo), '[]'::jsonb));
end $$;

create or replace function public.minhas_permissoes()
returns text[] language sql stable security definer set search_path = '' as $$
  select array(select p from unnest(array['ver_todas_filas', 'relatorios_empresa', 'agendar_em_massa', 'gerenciar_contatos',
                                          'gerenciar_respostas', 'painel_supervisao']) p
               where privado.fn_tem_permissao(p))
$$;

create or replace function public.definir_perfil_acesso(p_usuario_id uuid, p_perfil_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores definem perfis de acesso.' using errcode = '42501'; end if;
  if p_perfil_id is not null and not exists (select 1 from public.perfis_acesso where id = p_perfil_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Perfil inválido.' using errcode = '22023';
  end if;
  update public.usuarios set perfil_acesso_id = p_perfil_id where id = p_usuario_id and empresa_id = v_eu.empresa_id;
  if not found then raise exception 'Usuário não encontrado.' using errcode = '22023'; end if;
end $$;

-- Resposta rápida: arquivo só na pasta de respostas da própria empresa
create or replace function privado.fn_resposta_antes_gravar()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.midia_caminho is not null and (
       split_part(new.midia_caminho, '/', 1) <> new.empresa_id::text
       or split_part(new.midia_caminho, '/', 2) <> 'respostas'
       or privado.fn_uuid_ou_nulo(split_part(new.midia_caminho, '/', 3)) is null
       or split_part(new.midia_caminho, '/', 4) = '' or split_part(new.midia_caminho, '/', 5) <> ''
       or coalesce(new.midia_mime, '') = '') then
    raise exception 'Arquivo inválido para a resposta rápida.' using errcode = '22023';
  end if;
  if new.midia_caminho is null then
    new.midia_mime := null; new.midia_nome := null; new.midia_tamanho := null;
  end if;
  return new;
end $$;
drop trigger if exists trg_respostas_antes_gravar on public.respostas_rapidas;
create trigger trg_respostas_antes_gravar before insert or update on public.respostas_rapidas
  for each row execute function privado.fn_resposta_antes_gravar();

-- Arquivo de resposta trocado ou apagado: sai do Storage (as mensagens já enviadas têm cópia própria)
create or replace function privado.fn_resposta_midia_remover()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.midia_caminho is not null and (tg_op = 'DELETE' or new.midia_caminho is distinct from old.midia_caminho) then
    insert into public.midias_remover (caminho, empresa_id) values (old.midia_caminho, old.empresa_id) on conflict (caminho) do nothing;
  end if;
  return null;
end $$;
drop trigger if exists trg_respostas_midia_remover on public.respostas_rapidas;
create trigger trg_respostas_midia_remover after update of midia_caminho or delete on public.respostas_rapidas
  for each row execute function privado.fn_resposta_midia_remover();

-- 4.4k Exportar / importar configurações (admin). Importar só ACRESCENTA: nunca apaga nem
--      sobrescreve o que já existe com o mesmo nome; os textos da empresa só mudam se vierem no arquivo.
create or replace function public.exportar_configuracao()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_e public.empresas;
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores exportam as configurações.' using errcode = '42501'; end if;
  select * into v_e from public.empresas where id = v_eu.empresa_id;
  return jsonb_build_object(
    'formato', 'ligazap-configuracao', 'versao', 1, 'gerado_em', now(),
    'empresa', jsonb_strip_nulls(jsonb_build_object(
      'saudacao_automatica', v_e.saudacao_automatica, 'fila_mensagem', v_e.fila_mensagem, 'fila_intervalo_min', v_e.fila_intervalo_min,
      'mensagem_encerramento', v_e.mensagem_encerramento, 'mensagem_transferencia', v_e.mensagem_transferencia,
      'alta_demanda_limite', v_e.alta_demanda_limite, 'alta_demanda_mensagem', v_e.alta_demanda_mensagem,
      'horario_inicio', v_e.horario_inicio, 'horario_fim', v_e.horario_fim, 'dias_semana', v_e.dias_semana,
      'mensagem_fora_expediente', v_e.mensagem_fora_expediente, 'mensagem_feriado', v_e.mensagem_feriado,
      'nps_ativo', v_e.nps_ativo, 'nps_pergunta', v_e.nps_pergunta, 'nps_agradecimento', v_e.nps_agradecimento,
      'inatividade_min', v_e.inatividade_min, 'inatividade_mensagem', v_e.inatividade_mensagem,
      'menu_ativo', v_e.menu_ativo, 'menu_mensagem', v_e.menu_mensagem, 'alerta_espera_min', v_e.alerta_espera_min,
      'optout_mensagem', v_e.optout_mensagem, 'optin_mensagem', v_e.optin_mensagem,
      'confirmar_leitura', v_e.confirmar_leitura, 'assinar_mensagens', v_e.assinar_mensagens)),
    'equipes', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('nome', d.nome, 'cor', d.cor_identificacao,
        'horario_inicio', d.horario_inicio, 'horario_fim', d.horario_fim)) order by d.nome)
      from public.departamentos d where d.empresa_id = v_e.id), '[]'),
    'motivos', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('tipo', m.tipo, 'nome', m.nome, 'pesquisa_nps', m.pesquisa_nps,
        'duracao_max_min', m.duracao_max_min)) order by m.tipo, m.ordem, m.nome)
      from public.motivos m where m.empresa_id = v_e.id and m.ativo), '[]'),
    'respostas', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('atalho', r.atalho, 'conteudo', r.conteudo, 'grupo', r.grupo,
        'equipe', d.nome)) order by r.atalho)
      from public.respostas_rapidas r left join public.departamentos d on d.id = r.departamento_id where r.empresa_id = v_e.id), '[]'),
    'etiquetas', coalesce((select jsonb_agg(jsonb_build_object('nome', t.nome, 'cor', t.cor_identificacao) order by t.nome)
      from public.etiquetas t where t.empresa_id = v_e.id), '[]'),
    'variaveis', coalesce((select jsonb_agg(jsonb_build_object('rotulo', c.rotulo, 'ordem', c.ordem) order by c.ordem)
      from public.campos_personalizados c where c.empresa_id = v_e.id and c.ativo), '[]'),
    'feriados', coalesce((select jsonb_agg(jsonb_build_object('data', f.data, 'nome', f.nome, 'anual', f.anual) order by f.data)
      from public.feriados f where f.empresa_id = v_e.id), '[]'),
    'menu', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('rotulo', o.rotulo, 'equipe', d.nome, 'resposta', o.resposta)) order by o.numero)
      from public.menu_opcoes o join public.departamentos d on d.id = o.departamento_id where o.empresa_id = v_e.id), '[]'));
end $$;

create or replace function privado.fn_importar_configuracao(p_emp uuid, p_config jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp uuid := p_emp;
  v_criados jsonb := '{}';
  v_ids jsonb;
  e     jsonb := coalesce(p_config -> 'empresa', '{}');
  v_n   jsonb := '{}';
  c     int;
begin
  if coalesce(p_config ->> 'formato', '') <> 'ligazap-configuracao' then
    raise exception 'Arquivo não reconhecido: use um arquivo exportado pelo LigaZap ou um pacote pronto.' using errcode = '22023';
  end if;

  -- Textos e opções da empresa: só os campos que vieram no arquivo
  update public.empresas set
    saudacao_automatica = case when e ? 'saudacao_automatica' then e ->> 'saudacao_automatica' else saudacao_automatica end,
    mensagem_encerramento = case when e ? 'mensagem_encerramento' then e ->> 'mensagem_encerramento' else mensagem_encerramento end,
    mensagem_transferencia = case when e ? 'mensagem_transferencia' then e ->> 'mensagem_transferencia' else mensagem_transferencia end,
    alta_demanda_limite = case when e ? 'alta_demanda_limite' then (e ->> 'alta_demanda_limite')::int else alta_demanda_limite end,
    alta_demanda_mensagem = case when e ? 'alta_demanda_mensagem' then e ->> 'alta_demanda_mensagem' else alta_demanda_mensagem end,
    fila_mensagem = case when e ? 'fila_mensagem' then e ->> 'fila_mensagem' else fila_mensagem end,
    fila_intervalo_min = case when e ? 'fila_intervalo_min' then (e ->> 'fila_intervalo_min')::int else fila_intervalo_min end,
    horario_inicio = case when e ? 'horario_inicio' then (e ->> 'horario_inicio')::time else horario_inicio end,
    horario_fim = case when e ? 'horario_fim' then (e ->> 'horario_fim')::time else horario_fim end,
    dias_semana = case when e ? 'dias_semana' then array(select jsonb_array_elements_text(e -> 'dias_semana')::smallint) else dias_semana end,
    mensagem_fora_expediente = case when e ? 'mensagem_fora_expediente' then e ->> 'mensagem_fora_expediente' else mensagem_fora_expediente end,
    mensagem_feriado = case when e ? 'mensagem_feriado' then e ->> 'mensagem_feriado' else mensagem_feriado end,
    nps_ativo = case when e ? 'nps_ativo' then (e ->> 'nps_ativo')::boolean else nps_ativo end,
    nps_pergunta = case when e ? 'nps_pergunta' then e ->> 'nps_pergunta' else nps_pergunta end,
    nps_agradecimento = case when e ? 'nps_agradecimento' then e ->> 'nps_agradecimento' else nps_agradecimento end,
    inatividade_min = case when e ? 'inatividade_min' then (e ->> 'inatividade_min')::int else inatividade_min end,
    inatividade_mensagem = case when e ? 'inatividade_mensagem' then e ->> 'inatividade_mensagem' else inatividade_mensagem end,
    menu_mensagem = case when e ? 'menu_mensagem' then e ->> 'menu_mensagem' else menu_mensagem end,
    alerta_espera_min = case when e ? 'alerta_espera_min' then (e ->> 'alerta_espera_min')::int else alerta_espera_min end,
    optout_mensagem = case when e ? 'optout_mensagem' then e ->> 'optout_mensagem' else optout_mensagem end,
    optin_mensagem = case when e ? 'optin_mensagem' then e ->> 'optin_mensagem' else optin_mensagem end,
    confirmar_leitura = case when e ? 'confirmar_leitura' then (e ->> 'confirmar_leitura')::boolean else confirmar_leitura end,
    assinar_mensagens = case when e ? 'assinar_mensagens' then (e ->> 'assinar_mensagens')::boolean else assinar_mensagens end
  where id = v_emp;

  with ins as (
    insert into public.departamentos (empresa_id, nome, cor_identificacao, horario_inicio, horario_fim)
    select v_emp, btrim(x ->> 'nome'), coalesce(x ->> 'cor', '#00a884'), (x ->> 'horario_inicio')::time, (x ->> 'horario_fim')::time
    from jsonb_array_elements(coalesce(p_config -> 'equipes', '[]')) x
    where coalesce(btrim(x ->> 'nome'), '') <> ''
    on conflict (empresa_id, nome) do nothing returning id)
  select count(*), coalesce(jsonb_agg(id), '[]') into c, v_ids from ins;
  v_n := v_n || jsonb_build_object('equipes', c);
  v_criados := v_criados || jsonb_build_object('departamentos', v_ids);

  with ins as (
    insert into public.motivos (empresa_id, tipo, nome, pesquisa_nps, duracao_max_min)
    select v_emp, x ->> 'tipo', btrim(x ->> 'nome'), coalesce((x ->> 'pesquisa_nps')::boolean, true), (x ->> 'duracao_max_min')::int
    from jsonb_array_elements(coalesce(p_config -> 'motivos', '[]')) x
    where x ->> 'tipo' in ('encerramento', 'pausa') and coalesce(btrim(x ->> 'nome'), '') <> ''
    on conflict (empresa_id, tipo, nome) do nothing returning id)
  select count(*), coalesce(jsonb_agg(id), '[]') into c, v_ids from ins;
  v_n := v_n || jsonb_build_object('motivos', c);
  v_criados := v_criados || jsonb_build_object('motivos', v_ids);

  with ins as (
    insert into public.respostas_rapidas (empresa_id, atalho, conteudo, grupo, departamento_id)
    select v_emp, lower(btrim(x ->> 'atalho')), x ->> 'conteudo', nullif(btrim(x ->> 'grupo'), ''),
           (select d.id from public.departamentos d where d.empresa_id = v_emp and d.nome = x ->> 'equipe')
    from jsonb_array_elements(coalesce(p_config -> 'respostas', '[]')) x
    where coalesce(x ->> 'atalho', '') ~ '^[a-zA-Z0-9_-]{1,30}$' and coalesce(btrim(x ->> 'conteudo'), '') <> ''
    on conflict (empresa_id, atalho) do nothing returning id)
  select count(*), coalesce(jsonb_agg(id), '[]') into c, v_ids from ins;
  v_n := v_n || jsonb_build_object('respostas', c);
  v_criados := v_criados || jsonb_build_object('respostas_rapidas', v_ids);

  with ins as (
    insert into public.etiquetas (empresa_id, nome, cor_identificacao)
    select v_emp, btrim(x ->> 'nome'), coalesce(x ->> 'cor', '#00a884')
    from jsonb_array_elements(coalesce(p_config -> 'etiquetas', '[]')) x
    where coalesce(btrim(x ->> 'nome'), '') <> ''
    on conflict (empresa_id, nome) do nothing returning id)
  select count(*), coalesce(jsonb_agg(id), '[]') into c, v_ids from ins;
  v_n := v_n || jsonb_build_object('etiquetas', c);
  v_criados := v_criados || jsonb_build_object('etiquetas', v_ids);

  with ins as (
    insert into public.campos_personalizados (empresa_id, rotulo, ordem)
    select v_emp, btrim(x ->> 'rotulo'), coalesce((x ->> 'ordem')::int, 0)
    from jsonb_array_elements(coalesce(p_config -> 'variaveis', '[]')) x
    where coalesce(btrim(x ->> 'rotulo'), '') <> ''
    on conflict (empresa_id, rotulo) do nothing returning id)
  select count(*), coalesce(jsonb_agg(id), '[]') into c, v_ids from ins;
  v_n := v_n || jsonb_build_object('variaveis', c);
  v_criados := v_criados || jsonb_build_object('campos_personalizados', v_ids);

  with ins as (
    insert into public.feriados (empresa_id, data, nome, anual)
    select v_emp, (x ->> 'data')::date, btrim(x ->> 'nome'), coalesce((x ->> 'anual')::boolean, false)
    from jsonb_array_elements(coalesce(p_config -> 'feriados', '[]')) x
    where x ->> 'data' is not null and coalesce(btrim(x ->> 'nome'), '') <> ''
    on conflict (empresa_id, data) do nothing returning id)
  select count(*), coalesce(jsonb_agg(id), '[]') into c, v_ids from ins;
  v_n := v_n || jsonb_build_object('feriados', c);
  v_criados := v_criados || jsonb_build_object('feriados', v_ids);

  -- Menu: só se a empresa ainda não tem opções (não mistura dois menus)
  c := 0;
  if not exists (select 1 from public.menu_opcoes where empresa_id = v_emp) then
    with ins as (
      insert into public.menu_opcoes (empresa_id, numero, rotulo, departamento_id, resposta)
      select v_emp, row_number() over (order by o)::smallint, btrim(x ->> 'rotulo'), d.id, nullif(btrim(x ->> 'resposta'), '')
      from jsonb_array_elements(coalesce(p_config -> 'menu', '[]')) with ordinality as t(x, o)
      join public.departamentos d on d.empresa_id = v_emp and d.nome = x ->> 'equipe'
      where coalesce(btrim(x ->> 'rotulo'), '') <> ''
      limit 9 returning id)
    select count(*), coalesce(jsonb_agg(id), '[]') into c, v_ids from ins;
    v_criados := v_criados || jsonb_build_object('menu_opcoes', v_ids);
  end if;
  v_n := v_n || jsonb_build_object('menu', c);
  return jsonb_build_object('contagem', v_n, 'criados', v_criados);
end $$;

create or replace function public.importar_configuracao(p_config jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores importam configurações.' using errcode = '42501'; end if;
  return privado.fn_importar_configuracao(v_eu.empresa_id, p_config) -> 'contagem';
end $$;

-- Textos da empresa que um pacote pode trocar (a remoção devolve o valor anterior se ninguém mexeu depois)
create or replace function privado.fn_textos_empresa(p_emp uuid, p_chaves text[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(k, j -> k), '{}') from (select to_jsonb(e) j from public.empresas e where e.id = p_emp) x,
         unnest(p_chaves) k where j ? k;
$$;

-- Aplica um pacote pronto e guarda o que ele criou. Aplicar de novo o mesmo pacote: recusado (remova antes).
create or replace function public.aplicar_pacote(p_chave text, p_nome text, p_config jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_eu    public.usuarios := privado.fn_exigir_usuario();
  v_chaves text[] := array(select jsonb_object_keys(coalesce(p_config -> 'empresa', '{}')));
  v_antes jsonb;
  v_r     jsonb;
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores aplicam pacotes.' using errcode = '42501'; end if;
  if coalesce(p_chave, '') !~ '^[a-z0-9_]{1,40}$' or char_length(coalesce(btrim(p_nome), '')) not between 1 and 80 then
    raise exception 'Pacote inválido.' using errcode = '22023';
  end if;
  if exists (select 1 from public.pacotes_aplicados where empresa_id = v_eu.empresa_id and chave = p_chave) then
    raise exception 'Este pacote já está aplicado. Para aplicar de novo, remova-o antes.' using errcode = '23505';
  end if;
  v_antes := privado.fn_textos_empresa(v_eu.empresa_id, v_chaves);
  v_r := privado.fn_importar_configuracao(v_eu.empresa_id, p_config);
  insert into public.pacotes_aplicados (empresa_id, chave, nome, aplicado_por, criados, textos_antes, textos_pacote)
  values (v_eu.empresa_id, p_chave, btrim(p_nome), v_eu.id, v_r -> 'criados', v_antes,
          privado.fn_textos_empresa(v_eu.empresa_id, v_chaves));
  return v_r -> 'contagem';
end $$;

-- Remove o que o pacote criou. Equipes e motivos já usados em atendimentos/pausas ficam (motivos são desativados)
-- para não apagar histórico e relatórios. Textos voltam ao valor anterior se ninguém os alterou depois.
-- Pacote aplicado antes deste controle (sem registro): remove os itens com o mesmo nome do pacote (respostas: mesmo texto).
create or replace function public.remover_pacote(p_chave text, p_config jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_eu   public.usuarios := privado.fn_exigir_usuario();
  v_emp  uuid := v_eu.empresa_id;
  v_p    public.pacotes_aplicados;
  v_cfg  jsonb := coalesce(p_config, '{}');
  v_ids  jsonb;
  v_n    jsonb := '{}';
  v_mant int := 0;
  c      int;
  r      record;
  k      text;
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores removem pacotes.' using errcode = '42501'; end if;
  select * into v_p from public.pacotes_aplicados where empresa_id = v_emp and chave = p_chave for update;
  if found then
    v_ids := v_p.criados;
  else
    if v_cfg = '{}' then raise exception 'Pacote não encontrado.' using errcode = '22023'; end if;
    v_ids := jsonb_build_object(
      'departamentos', (select coalesce(jsonb_agg(d.id), '[]') from public.departamentos d where d.empresa_id = v_emp
                         and d.nome in (select x ->> 'nome' from jsonb_array_elements(coalesce(v_cfg -> 'equipes', '[]')) x)),
      'motivos', (select coalesce(jsonb_agg(m.id), '[]') from public.motivos m where m.empresa_id = v_emp
                   and (m.tipo::text, m.nome) in (select x ->> 'tipo', x ->> 'nome' from jsonb_array_elements(coalesce(v_cfg -> 'motivos', '[]')) x)),
      'respostas_rapidas', (select coalesce(jsonb_agg(rr.id), '[]') from public.respostas_rapidas rr where rr.empresa_id = v_emp
                   and (rr.atalho, rr.conteudo) in (select lower(x ->> 'atalho'), x ->> 'conteudo' from jsonb_array_elements(coalesce(v_cfg -> 'respostas', '[]')) x)),
      'etiquetas', (select coalesce(jsonb_agg(t.id), '[]') from public.etiquetas t where t.empresa_id = v_emp
                   and t.nome in (select x ->> 'nome' from jsonb_array_elements(coalesce(v_cfg -> 'etiquetas', '[]')) x)),
      'campos_personalizados', (select coalesce(jsonb_agg(cp.id), '[]') from public.campos_personalizados cp where cp.empresa_id = v_emp
                   and cp.rotulo in (select x ->> 'rotulo' from jsonb_array_elements(coalesce(v_cfg -> 'variaveis', '[]')) x)),
      'feriados', (select coalesce(jsonb_agg(f.id), '[]') from public.feriados f where f.empresa_id = v_emp
                   and (f.data, f.nome) in (select (x ->> 'data')::date, x ->> 'nome' from jsonb_array_elements(coalesce(v_cfg -> 'feriados', '[]')) x)),
      'menu_opcoes', (select coalesce(jsonb_agg(o.id), '[]') from public.menu_opcoes o where o.empresa_id = v_emp
                   and o.rotulo in (select x ->> 'rotulo' from jsonb_array_elements(coalesce(v_cfg -> 'menu', '[]')) x)));
  end if;

  -- Itens simples: apaga
  with d as (delete from public.respostas_rapidas where empresa_id = v_emp and id in (select (jsonb_array_elements_text(coalesce(v_ids -> 'respostas_rapidas', '[]')))::uuid) returning 1)
  select count(*) into c from d; v_n := v_n || jsonb_build_object('respostas', c);
  with d as (delete from public.menu_opcoes where empresa_id = v_emp and id in (select (jsonb_array_elements_text(coalesce(v_ids -> 'menu_opcoes', '[]')))::uuid) returning 1)
  select count(*) into c from d; v_n := v_n || jsonb_build_object('menu', c);
  with d as (delete from public.etiquetas where empresa_id = v_emp and id in (select (jsonb_array_elements_text(coalesce(v_ids -> 'etiquetas', '[]')))::uuid) returning 1)
  select count(*) into c from d; v_n := v_n || jsonb_build_object('etiquetas', c);
  with d as (delete from public.campos_personalizados where empresa_id = v_emp and id in (select (jsonb_array_elements_text(coalesce(v_ids -> 'campos_personalizados', '[]')))::uuid) returning 1)
  select count(*) into c from d; v_n := v_n || jsonb_build_object('variaveis', c);
  with d as (delete from public.feriados where empresa_id = v_emp and id in (select (jsonb_array_elements_text(coalesce(v_ids -> 'feriados', '[]')))::uuid) returning 1)
  select count(*) into c from d; v_n := v_n || jsonb_build_object('feriados', c);

  -- Motivos: apaga os nunca usados; os usados em atendimentos ou pausas são só desativados (relatórios intactos)
  c := 0;
  for r in select m.id, (exists (select 1 from public.atendimentos a where a.motivo_encerramento_id = m.id)
                         or exists (select 1 from public.pausas_registro pr where pr.motivo_id = m.id)) as usado
           from public.motivos m where m.empresa_id = v_emp
            and m.id in (select (jsonb_array_elements_text(coalesce(v_ids -> 'motivos', '[]')))::uuid) loop
    if r.usado then update public.motivos set ativo = false where id = r.id; v_mant := v_mant + 1;
    else delete from public.motivos where id = r.id; c := c + 1; end if;
  end loop;
  v_n := v_n || jsonb_build_object('motivos', c);

  -- Equipes: apaga só as que nunca tiveram atendimento
  c := 0;
  for r in select d.id, exists (select 1 from public.atendimentos a where a.departamento_id = d.id) as usado
           from public.departamentos d where d.empresa_id = v_emp
            and d.id in (select (jsonb_array_elements_text(coalesce(v_ids -> 'departamentos', '[]')))::uuid) loop
    if r.usado then v_mant := v_mant + 1;
    else delete from public.departamentos where id = r.id; c := c + 1; end if;
  end loop;
  v_n := v_n || jsonb_build_object('equipes', c);

  -- Textos: volta ao valor anterior só se ainda estiver igual ao do pacote
  if v_p.id is not null then
    for k in select jsonb_object_keys(v_p.textos_pacote) loop
      if privado.fn_textos_empresa(v_emp, array[k]) -> k is not distinct from v_p.textos_pacote -> k then
        perform privado.fn_restaurar_texto_empresa(v_emp, k, v_p.textos_antes -> k);
      end if;
    end loop;
    delete from public.pacotes_aplicados where id = v_p.id;
  end if;
  return v_n || jsonb_build_object('mantidos', v_mant);
end $$;

-- Devolve um campo de texto/opção da empresa ao valor anterior (só campos que pacotes podem trocar)
create or replace function privado.fn_restaurar_texto_empresa(p_emp uuid, p_campo text, p_valor jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_campo not in ('saudacao_automatica', 'fila_mensagem', 'fila_intervalo_min', 'mensagem_fora_expediente', 'mensagem_feriado',
                     'nps_pergunta', 'nps_agradecimento', 'inatividade_mensagem', 'menu_mensagem', 'optout_mensagem', 'optin_mensagem',
                     'mensagem_encerramento', 'mensagem_transferencia', 'alerta_espera_min', 'alta_demanda_limite',
                     'alta_demanda_mensagem') then
    return;
  end if;
  execute format('update public.empresas set %I = (jsonb_populate_record(null::public.empresas, jsonb_build_object(%L, $1))).%I where id = $2',
                 p_campo, p_campo, p_campo) using p_valor, p_emp;
end $$;

-- Pacotes aplicados na empresa (para o painel mostrar Aplicar ou Remover)
create or replace function public.pacotes_aplicados()
returns table (chave text, nome text, aplicado_em timestamptz) language plpgsql stable security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores veem os pacotes.' using errcode = '42501'; end if;
  return query select p.chave, p.nome, p.aplicado_em from public.pacotes_aplicados p where p.empresa_id = v_eu.empresa_id order by p.aplicado_em;
end $$;

-- 4.4l Alertas de pausa por Web Push --------------------------------------------
create or replace function public.salvar_inscricao_push(p_endpoint text, p_p256dh text, p_auth text, p_agente text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if coalesce(p_endpoint, '') !~ '^https://' or coalesce(p_p256dh, '') = '' or coalesce(p_auth, '') = '' then
    raise exception 'Inscrição de notificação inválida.' using errcode = '22023';
  end if;
  insert into public.push_inscricoes (empresa_id, usuario_id, endpoint, p256dh, auth, agente)
  values (v_eu.empresa_id, v_eu.id, p_endpoint, p_p256dh, p_auth, left(p_agente, 200))
  on conflict (endpoint) do update set empresa_id = excluded.empresa_id, usuario_id = excluded.usuario_id,
    p256dh = excluded.p256dh, auth = excluded.auth, agente = excluded.agente, criado_em = now();
end $$;

create or replace function public.remover_inscricao_push(p_endpoint text)
returns void language sql security definer set search_path = '' as $$
  delete from public.push_inscricoes where endpoint = p_endpoint and usuario_id = privado.fn_usuario_atual_id();
$$;

-- Algum computador do operador com o alerta de pausa respondendo (consultou há menos de 2 min)?
create or replace function privado.fn_agente_online(p_usuario_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.agentes_pausa a
                 where a.usuario_id = p_usuario_id and a.revogado_em is null and a.expira_em > now()
                   and a.ultimo_uso_em > now() - interval '2 minutes');
$$;

-- Avisos de horário do alerta de pausa, com o momento EXATO de cada um ("disparo"), para todos os usuários. Cada
-- linha tem uma chave única: o mesmo aviso nunca sai duas vezes pelo mesmo canal. Os avisos de PAUSA vão só para o
-- alerta do computador (agente_pausa_estado); o Web Push leva só os lembretes. Não leva dado de paciente.
--   • aviso prévio: N min antes do horário da escala (empresas.alerta_pausa_previa_min; 0 = desligado);
--   • horário da pausa da escala (se ainda não está nessa pausa);
--   • pausa adiada: novo horário;
--   • lembretes.
-- p_ate = quanto à frente olhar (0 = só o que já vale). Já vencidos valem por 2 min (lembrete, 10 min).
-- O início, o "faltam N min" e o estouro da pausa em andamento são contados pelo próprio executável.
create or replace function privado.fn_alertas_pausa_agenda(p_ate interval)
returns table (usuario_id uuid, chave text, titulo text, corpo text, tag text, quando timestamptz, escala_id uuid, disparo timestamptz)
language sql stable set search_path = '' as $$
  -- Aviso prévio (o horário pode ser de ontem, hoje ou amanhã no fuso da empresa: escala que cruza a meia-noite)
  select u.id, 'previa:' || e.id || ':' || x.ocorre::date,
         'Sua pausa começa em ' || em.alerta_pausa_previa_min || ' minuto' || case when em.alerta_pausa_previa_min > 1 then 's' else '' end,
         'Prezado(a) ' || coalesce(nullif(btrim(u.codinome), ''), u.nome) || ', informamos que sua pausa programada ('
           || m.nome || ') está prevista para as ' || to_char(e.horario, 'HH24:MI') || ', com duração de '
           || coalesce(e.duracao_min, m.duracao_max_min, 60) || ' minutos. Recomendamos concluir o atendimento em andamento '
           || 'para iniciá-la no horário previsto.',
         'pausa-previa', x.ocorre at time zone em.fuso, e.id,
         (x.ocorre - make_interval(mins => em.alerta_pausa_previa_min)) at time zone em.fuso
  from public.pausas_escala e
  join public.usuarios u on u.id = e.usuario_id and u.ativo
  join public.motivos m on m.id = e.motivo_id and m.ativo
  join public.empresas em on em.id = e.empresa_id and em.ativa and em.alertas_pausa_ativos and em.alerta_pausa_previa_min > 0
  cross join lateral (select ((now() at time zone em.fuso)::date + d) + e.horario as ocorre from generate_series(-1, 1) d) x
  where extract(isodow from x.ocorre)::smallint = any (e.dias)
    and (x.ocorre - make_interval(mins => em.alerta_pausa_previa_min)) at time zone em.fuso > now() - interval '2 minutes'
    and (x.ocorre - make_interval(mins => em.alerta_pausa_previa_min)) at time zone em.fuso <= now() + p_ate
    and (u.status_online or u.pausa_motivo_id is distinct from e.motivo_id)
    and not exists (select 1 from public.pausas_dispensas d where d.escala_id = e.id and d.data = x.ocorre::date)
  union all
  -- Horário da escala
  select u.id, 'escala:' || e.id || ':' || x.ocorre::date,
         'Horário da sua pausa: ' || m.nome,
         'Prezado(a) ' || coalesce(nullif(btrim(u.codinome), ''), u.nome) || ', chegou o horário da sua pausa programada ('
           || m.nome || '), das ' || to_char(e.horario, 'HH24:MI') || ' às '
           || to_char(e.horario + make_interval(mins => coalesce(e.duracao_min, m.duracao_max_min, 60)), 'HH24:MI')
           || case when em.pausas_ativas then '. Por gentileza, finalize o atendimento em andamento e inicie a pausa.'
                   else '. Por gentileza, conclua o atendimento em andamento antes de se ausentar. Se necessário, adie por 5 minutos.' end,
         'pausa-escala', x.ocorre at time zone em.fuso, e.id, x.ocorre at time zone em.fuso
  from public.pausas_escala e
  join public.usuarios u on u.id = e.usuario_id and u.ativo
  join public.motivos m on m.id = e.motivo_id and m.ativo
  join public.empresas em on em.id = e.empresa_id and em.ativa and em.alertas_pausa_ativos
  cross join lateral (select ((now() at time zone em.fuso)::date + d) + e.horario as ocorre from generate_series(-1, 1) d) x
  where extract(isodow from x.ocorre)::smallint = any (e.dias)
    and x.ocorre at time zone em.fuso > now() - interval '2 minutes'
    and x.ocorre at time zone em.fuso <= now() + p_ate
    and (u.status_online or u.pausa_motivo_id is distinct from e.motivo_id)
    and not exists (select 1 from public.pausas_dispensas d where d.escala_id = e.id and d.data = x.ocorre::date)
  union all
  -- Pausa adiada ("Adiar 5 min"): avisa de novo no horário combinado
  select u.id, 'adiado:' || a.escala_id || ':' || extract(epoch from a.ate)::bigint,
         'Novo horário da sua pausa: ' || m.nome,
         'Prezado(a) ' || coalesce(nullif(btrim(u.codinome), ''), u.nome) || ', o novo horário da sua pausa (' || m.nome
           || ') foi atingido. A pausa já foi adiada ' || a.vezes || ' vez' || case when a.vezes > 1 then 'es' else '' end
           || case when em.pausas_ativas then '. Por gentileza, inicie a pausa ou registre um novo adiamento.'
                   else '. Por gentileza, conclua o atendimento em andamento antes de se ausentar ou registre um novo adiamento.' end,
         'pausa-escala', a.ate, e.id, a.ate
  from public.pausas_adiamentos a
  join public.pausas_escala e on e.id = a.escala_id
  join public.usuarios u on u.id = a.usuario_id and u.ativo
  join public.motivos m on m.id = e.motivo_id and m.ativo
  join public.empresas em on em.id = a.empresa_id and em.ativa and em.alertas_pausa_ativos
  where a.data >= (now() at time zone em.fuso)::date - 1
    and a.ate > now() - interval '2 minutes' and a.ate <= now() + p_ate
    and (u.status_online or u.pausa_motivo_id is distinct from e.motivo_id)
    and not exists (select 1 from public.pausas_dispensas d where d.escala_id = e.id and d.data = a.data)
  union all
  -- Lembretes (a chave muda quando o lembrete é adiado, então o novo horário também avisa)
  select l.usuario_id, 'lembrete:' || l.id || ':' || extract(epoch from l.quando)::bigint,
         case l.urgencia when 'urgente' then 'URGENTE: ' when 'alta' then 'Importante: ' else 'Lembrete: ' end || l.titulo,
         coalesce(nullif(left(l.detalhe, 140), ''), 'Abra o LigaZap para ver o lembrete.'), 'lembrete', l.quando, null::uuid, l.quando
  from public.lembretes l
  join public.usuarios u on u.id = l.usuario_id and u.ativo
  join public.empresas em on em.id = l.empresa_id and em.ativa
  where l.concluido_em is null and l.quando > now() - interval '10 minutes' and l.quando <= now() + p_ate;
$$;

-- Avisos que valem AGORA (Web Push e executáveis antigos)
drop function if exists privado.fn_alertas_pausa_candidatos();
create or replace function privado.fn_alertas_pausa_candidatos()
returns table (usuario_id uuid, chave text, titulo text, corpo text, tag text, quando timestamptz, escala_id uuid)
language sql stable set search_path = '' as $$
  select c.usuario_id, c.chave, c.titulo, c.corpo, c.tag, c.quando, c.escala_id
  from privado.fn_alertas_pausa_agenda(interval '0') c;
$$;

-- Web Push: só LEMBRETES (o aviso de pausa é exclusivo do alerta do computador). Quem tem inscrição e NÃO está com
-- o alerta do computador respondendo, já marcando como enviado. Só o backend (service_role), pelo pg_cron a cada minuto.
create or replace function public.reservar_alertas_pausa()
returns table (usuario_id uuid, titulo text, corpo text, tag text)
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.push_enviados where enviado_em < now() - interval '2 days';
  delete from public.pausas_adiamentos where data < current_date - 2;
  return query
  with com_inscricao as (
    select c.* from privado.fn_alertas_pausa_candidatos() c
    where c.tag = 'lembrete'
      and exists (select 1 from public.push_inscricoes pi where pi.usuario_id = c.usuario_id)
      -- Com o alerta do computador respondendo, ele mostra o lembrete: o push não duplica
      and not privado.fn_agente_online(c.usuario_id)
  ),
  novos as (
    insert into public.push_enviados (usuario_id, chave)
    select c.usuario_id, c.chave from com_inscricao c
    on conflict do nothing
    returning push_enviados.usuario_id, push_enviados.chave
  )
  select c.usuario_id, c.titulo, c.corpo, c.tag from com_inscricao c join novos n on n.usuario_id = c.usuario_id and n.chave = c.chave;
end $$;

-- pg_cron: só chama o backend quando há algum aviso pendente para quem tem inscrição (sem gravar nada aqui)
create or replace function privado.fn_ha_alertas_pausa()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from privado.fn_alertas_pausa_candidatos() c
                 where c.tag = 'lembrete'
                   and exists (select 1 from public.push_inscricoes pi where pi.usuario_id = c.usuario_id)
                   and not privado.fn_agente_online(c.usuario_id)
                   and not exists (select 1 from public.push_enviados pe where pe.usuario_id = c.usuario_id and pe.chave = c.chave));
$$;

-- O utilitário em PowerShell (meus_alertas_pausa) foi substituído pelo LigaZap-Alerta-Pausa.exe
drop function if exists public.meus_alertas_pausa();

-- Gera o token de um computador. Devolve o token UMA vez (o banco guarda só o SHA-256). Até 5 ativos por pessoa.
create or replace function public.gerar_agente_pausa(p_nome text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_eu    public.usuarios := privado.fn_exigir_usuario();
  v_token text;
  v_a     public.agentes_pausa;
begin
  delete from public.agentes_pausa where usuario_id = v_eu.id
    and (revogado_em < now() - interval '30 days' or expira_em < now() - interval '30 days');
  if (select count(*) from public.agentes_pausa where usuario_id = v_eu.id and revogado_em is null and expira_em > now()) >= 5 then
    raise exception 'Você já tem 5 computadores com o alerta de pausa. Remova um antes de gerar outro.' using errcode = '22023';
  end if;
  -- 2 UUIDs v4 = 244 bits aleatórios do gerador seguro do Postgres
  v_token := 'lzp_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into public.agentes_pausa (empresa_id, usuario_id, nome, token_hash)
  values (v_eu.empresa_id, v_eu.id, coalesce(nullif(btrim(left(p_nome, 60)), ''), 'Computador'),
          encode(sha256(convert_to(v_token, 'UTF8')), 'hex'))
  returning * into v_a;
  return jsonb_build_object('id', v_a.id, 'nome', v_a.nome, 'token', v_token, 'expira_em', v_a.expira_em);
end $$;

-- Desliga um computador: o próprio operador ou um gestor da empresa
create or replace function public.revogar_agente_pausa(p_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  update public.agentes_pausa set revogado_em = now()
  where id = p_id and empresa_id = v_eu.empresa_id and revogado_em is null
    and (usuario_id = v_eu.id or privado.fn_is_gestor());
  if not found then raise exception 'Computador não encontrado.' using errcode = '22023'; end if;
end $$;

-- Intervalos do alerta (gestor): aviso prévio N min antes da pausa da escala (0 = sem), avisar M min antes do fim
-- e repetir o aviso de estouro a cada R min
drop function if exists public.definir_alerta_pausa(integer, integer);
create or replace function public.definir_alerta_pausa(p_aviso_min integer, p_repetir_min integer, p_previa_min integer default 10)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if not privado.fn_is_gestor() then
    raise exception 'Apenas administradores, gestores e supervisores mudam os avisos do alerta de pausa.' using errcode = '42501';
  end if;
  if p_aviso_min is null or p_aviso_min not between 0 and 30 then
    raise exception 'O aviso antes do fim vai de 0 (desligado) a 30 minutos.' using errcode = '22023';
  end if;
  if p_repetir_min is null or p_repetir_min not between 0 and 15 then
    raise exception 'A repetição do aviso de tempo excedido vai de 0 (avisa uma vez) a 15 minutos.' using errcode = '22023';
  end if;
  if p_previa_min is null or p_previa_min not between 0 and 60 then
    raise exception 'O aviso antes da pausa vai de 0 (desligado) a 60 minutos.' using errcode = '22023';
  end if;
  update public.empresas set alerta_pausa_aviso_min = p_aviso_min, alerta_pausa_repetir_min = p_repetir_min,
         alerta_pausa_previa_min = p_previa_min
  where id = v_eu.empresa_id;
end $$;

-- Liga/desliga as pausas e os alertas de pausa da empresa (gestor). Nulo = mantém. Ao desligar as pausas, quem
-- está em pausa volta a ficar disponível (registrado com o nome do gestor) e os adiamentos de hoje deixam de valer.
create or replace function public.definir_controles_pausa(p_pausas_ativas boolean default null, p_alertas_ativos boolean default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_eu   public.usuarios := privado.fn_exigir_usuario();
  v_nome text;
begin
  if not privado.fn_is_gestor() then
    raise exception 'Apenas administradores, gestores e supervisores ativam ou desativam as pausas e os alertas.' using errcode = '42501';
  end if;
  update public.empresas set pausas_ativas = coalesce(p_pausas_ativas, pausas_ativas),
         alertas_pausa_ativos = coalesce(p_alertas_ativos, alertas_pausa_ativos)
  where id = v_eu.empresa_id;
  if p_pausas_ativas is false then
    v_nome := left(coalesce(nullif(btrim(v_eu.codinome), ''), v_eu.nome), 120);
    update public.pausas_registro set fim = now(), encerrado_por_nome = v_nome
    where empresa_id = v_eu.empresa_id and fim is null;
    update public.usuarios set status_online = true, pausa_motivo = null, pausa_desde = null,
           pausa_motivo_id = null, pausa_limite_min = null
    where empresa_id = v_eu.empresa_id and pausa_desde is not null;
  end if;
end $$;

-- Computador autorizado pelo token (só o hash), com usuário e empresa ativos; nulo se não vale
create or replace function privado.fn_agente_valido(p_token_hash text)
returns public.agentes_pausa language sql stable security definer set search_path = '' as $$
  select a.* from public.agentes_pausa a
  join public.usuarios u on u.id = a.usuario_id and u.empresa_id = a.empresa_id and u.ativo
  join public.empresas em on em.id = a.empresa_id and em.ativa
  where coalesce(p_token_hash, '') ~ '^[0-9a-f]{64}$'
    and a.token_hash = p_token_hash and a.revogado_em is null and a.expira_em > now();
$$;

-- Versão "a.b.c" do executável menor que a mínima (sem versão ou fora do formato = não pede atualização)
create or replace function privado.fn_versao_antiga(p_versao text, p_minima text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(p_versao, '') ~ '^\d{1,4}\.\d{1,4}\.\d{1,4}$'
     and string_to_array(p_versao, '.')::int[] < string_to_array(p_minima, '.')::int[];
$$;

-- Estado da pausa para o LigaZap-Alerta-Pausa.exe. Só o backend chama (service_role), com o SHA-256 do token.
-- Token revogado, vencido, de usuário desativado ou de empresa suspensa = null (o backend responde 401).
-- O executável calcula "faltam N min" e o estouro com o próprio relógio, corrigido por "agora".
create or replace function public.agente_pausa_estado(p_token_hash text, p_versao text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_a  public.agentes_pausa := privado.fn_agente_valido(p_token_hash);
  v_u  public.usuarios;
  v_em public.empresas;
begin
  if v_a.id is null then return null; end if;
  select * into v_u from public.usuarios where id = v_a.usuario_id;
  select * into v_em from public.empresas where id = v_a.empresa_id;
  -- Grava o "visto" no máximo a cada 45 s (o executável consulta a cada 20 s)
  if v_a.ultimo_uso_em is null or v_a.ultimo_uso_em < now() - interval '45 seconds'
     or v_a.versao is distinct from coalesce(left(p_versao, 20), v_a.versao) then
    update public.agentes_pausa set ultimo_uso_em = now(), versao = coalesce(left(p_versao, 20), versao) where id = v_a.id;
  end if;
  return jsonb_build_object(
    'agora', now(),
    'computador', v_a.nome,
    'operador', coalesce(nullif(btrim(v_u.codinome), ''), v_u.nome),
    'empresa', v_em.nome,
    'aviso_antes_min', v_em.alerta_pausa_aviso_min,
    'repetir_min', v_em.alerta_pausa_repetir_min,
    'previa_min', v_em.alerta_pausa_previa_min,
    -- Chaves da empresa: com os alertas desligados, o executável não conta a pausa nem avisa a escala (só lembretes);
    -- com as pausas desligadas, a escala avisa o horário, mas sem "Iniciar pausa agora"
    'alertas_ativos', v_em.alertas_pausa_ativos,
    'pausas_ativas', v_em.pausas_ativas,
    'em_pausa', (v_em.alertas_pausa_ativos and v_em.pausas_ativas and not v_u.status_online and v_u.pausa_desde is not null),
    'pausa_motivo', v_u.pausa_motivo, 'pausa_desde', v_u.pausa_desde, 'pausa_limite_min', v_u.pausa_limite_min,
    -- Ajuste do limite feito pela supervisão na pausa em andamento (o executável informa o operador)
    'pausa_ajustada_por', (select r.ajustado_por_nome from public.pausas_registro r
                           where r.usuario_id = v_u.id and r.fim is null order by r.inicio desc limit 1),
    -- Pausa encerrada pela supervisão há pouco (o executável informa uma vez)
    'pausa_encerrada', (select jsonb_build_object('por', r.encerrado_por_nome, 'em', r.fim, 'motivo', r.motivo_nome)
                        from public.pausas_registro r
                        where r.usuario_id = v_u.id and r.encerrado_por_nome is not null and r.fim > now() - interval '10 minutes'
                        order by r.fim desc limit 1),
    -- Aviso prévio, horário da escala, pausa adiada e lembretes: o executável mostra cada chave uma vez.
    -- Pausas desligadas: a escala vai em "escala_adiar" (e não em "escala_id"), então nenhuma versão do executável
    -- oferece "Iniciar pausa agora"; a 1.3.0 ou mais nova usa esse campo para "Adiar 5 minutos".
    'alertas', coalesce((select jsonb_agg(x.a order by x.quando) from (
                           select jsonb_build_object('chave', c.chave, 'titulo', c.titulo, 'corpo', c.corpo, 'tag', c.tag, 'quando', c.quando,
                                                     'escala_id', case when v_em.pausas_ativas then c.escala_id end,
                                                     'escala_adiar', c.escala_id) as a, c.quando
                           from privado.fn_alertas_pausa_candidatos() c
                           where c.usuario_id = v_u.id and c.tag in ('pausa-previa', 'pausa-escala', 'lembrete')
                           union all
                           -- Executável antigo: pede a atualização uma vez por dia (aparece como lembrete em qualquer versão)
                           select jsonb_build_object('chave', 'atualizar:1.4.0:' || (now() at time zone v_em.fuso)::date, 'tag', 'lembrete',
                                    'titulo', 'Atualize o alerta de pausa',
                                    'corpo', 'Há uma nova versão do alerta de pausa, com avisos no horário exato e atualização automática. No LigaZap, abra '
                                             || 'Configurações → Minhas preferências → Alerta de pausa no computador → Baixar o alerta configurado. Depois, '
                                             || 'clique com o botão direito neste ícone → Sair e abra o arquivo baixado.',
                                    'quando', now()), now()
                           where privado.fn_versao_antiga(p_versao, '1.4.0')) x), '[]'::jsonb),
    -- Avisos dos próximos 15 minutos com o momento exato ("disparo"): o executável 1.4.0 ou mais novo mostra cada um no
    -- segundo certo pelo próprio relógio (corrigido por "agora"), sem esperar a consulta seguinte (a cada 20 s)
    'proximos', coalesce((select jsonb_agg(jsonb_build_object('chave', c.chave, 'titulo', c.titulo, 'corpo', c.corpo, 'tag', c.tag,
                                                              'quando', c.quando, 'disparo', c.disparo,
                                                              'escala_id', case when v_em.pausas_ativas then c.escala_id end,
                                                              'escala_adiar', c.escala_id) order by c.disparo)
                          from privado.fn_alertas_pausa_agenda(interval '15 minutes') c
                          where c.usuario_id = v_u.id and c.disparo > now()), '[]'::jsonb));
end $$;

-- Botões da janela do executável: "Iniciar pausa agora" e "Adiar 5 min" na pausa da escala da própria pessoa.
-- Só o backend chama (service_role), com o SHA-256 do token. Nulo = token não vale (401).
create or replace function public.agente_pausa_acao(p_token_hash text, p_acao text, p_escala_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_a   public.agentes_pausa := privado.fn_agente_valido(p_token_hash);
  v_e   public.pausas_escala;
  v_ate timestamptz;
begin
  if v_a.id is null then return null; end if;
  select * into v_e from public.pausas_escala where id = p_escala_id and usuario_id = v_a.usuario_id;
  if not found then raise exception 'Pausa da escala não encontrada.' using errcode = '22023'; end if;
  if p_acao = 'iniciar' then
    perform privado.fn_definir_pausa(v_a.usuario_id, v_e.motivo_id);
    return jsonb_build_object('ok', true, 'mensagem', 'Pausa iniciada. Bom descanso.');
  elsif p_acao = 'adiar' then
    v_ate := privado.fn_postergar_pausa(v_a.usuario_id, v_e.id, 5);
    return jsonb_build_object('ok', true, 'ate', v_ate, 'mensagem', 'Pausa adiada por 5 minutos.');
  end if;
  raise exception 'Ação inválida.' using errcode = '22023';
end $$;

-- Gestor controla a pausa em andamento de alguém da empresa: estender o limite (1 a 120 min) ou encerrar a pausa
-- (a pessoa volta a ficar disponível). Fica registrado no histórico com o nome do gestor, e o alerta do
-- computador da pessoa informa a mudança.
create or replace function public.controlar_pausa(p_usuario_id uuid, p_acao text, p_minutos integer default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_eu   public.usuarios := privado.fn_exigir_usuario();
  v_u    public.usuarios;
  v_nome text;
  v_lim  int;
begin
  if not privado.fn_is_gestor() then
    raise exception 'Apenas administradores, gestores e supervisores controlam a pausa de outra pessoa.' using errcode = '42501';
  end if;
  select * into v_u from public.usuarios where id = p_usuario_id and empresa_id = v_eu.empresa_id and ativo;
  if not found then raise exception 'Atendente não encontrado.' using errcode = '22023'; end if;
  if v_u.status_online or v_u.pausa_desde is null then
    raise exception 'Esta pessoa não está em pausa.' using errcode = '22023';
  end if;
  v_nome := left(coalesce(nullif(btrim(v_eu.codinome), ''), v_eu.nome), 120);
  if p_acao = 'estender' then
    if p_minutos is null or p_minutos not between 1 and 120 then
      raise exception 'Estenda de 1 a 120 minutos.' using errcode = '22023';
    end if;
    -- Sem limite: passa a valer o tempo já usado + os minutos dados
    v_lim := least(coalesce(v_u.pausa_limite_min, ceil(extract(epoch from now() - v_u.pausa_desde) / 60)::int) + p_minutos, 1440);
    update public.usuarios set pausa_limite_min = v_lim where id = v_u.id;
    update public.pausas_registro set limite_min = v_lim, ajustado_por_nome = v_nome where usuario_id = v_u.id and fim is null;
  elsif p_acao = 'encerrar' then
    update public.pausas_registro set fim = now(), encerrado_por_nome = v_nome where usuario_id = v_u.id and fim is null;
    update public.usuarios set status_online = true, pausa_motivo = null, pausa_desde = null,
           pausa_motivo_id = null, pausa_limite_min = null where id = v_u.id;
  else
    raise exception 'Ação inválida.' using errcode = '22023';
  end if;
end $$;

-- "Postergar 5 min" da escala: grava o novo horário de hoje (só a própria escala; de 1 a 30 min a partir de agora)
create or replace function privado.fn_postergar_pausa(p_usuario_id uuid, p_escala_id uuid, p_minutos integer)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  v_e   public.pausas_escala;
  v_dia date;
  v_ate timestamptz;
begin
  if p_minutos is null or p_minutos not between 1 and 30 then
    raise exception 'Postergue de 1 a 30 minutos.' using errcode = '22023';
  end if;
  select * into v_e from public.pausas_escala where id = p_escala_id and usuario_id = p_usuario_id;
  if not found then raise exception 'Pausa da escala não encontrada.' using errcode = '22023'; end if;
  v_dia := (now() at time zone (select fuso from public.empresas where id = v_e.empresa_id))::date;
  v_ate := now() + make_interval(mins => p_minutos);
  insert into public.pausas_adiamentos (escala_id, data, empresa_id, usuario_id, ate)
  values (v_e.id, v_dia, v_e.empresa_id, p_usuario_id, v_ate)
  on conflict (escala_id, data) do update set ate = excluded.ate, vezes = least(public.pausas_adiamentos.vezes + 1, 500);
  return v_ate;
end $$;

create or replace function public.postergar_pausa(p_escala_id uuid, p_minutos integer default 5)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  return privado.fn_postergar_pausa(v_eu.id, p_escala_id, p_minutos);
end $$;

-- Gestor dispensa (ou devolve) a pausa da escala de hoje de um atendente
create or replace function public.dispensar_pausa(p_escala_id uuid, p_dispensar boolean default true)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_eu  public.usuarios := privado.fn_exigir_usuario();
  v_e   public.pausas_escala;
  v_dia date := (now() at time zone (select fuso from public.empresas where id = v_eu.empresa_id))::date;
begin
  if not privado.fn_is_gestor() then
    raise exception 'Apenas administradores, gestores e supervisores dispensam pausas.' using errcode = '42501';
  end if;
  select * into v_e from public.pausas_escala where id = p_escala_id and empresa_id = v_eu.empresa_id;
  if not found then raise exception 'Pausa da escala não encontrada.' using errcode = '22023'; end if;
  if p_dispensar then
    insert into public.pausas_dispensas (empresa_id, escala_id, usuario_id, data, dispensado_por)
    values (v_eu.empresa_id, v_e.id, v_e.usuario_id, v_dia, v_eu.id) on conflict (escala_id, data) do nothing;
  else
    delete from public.pausas_dispensas where escala_id = v_e.id and data = v_dia;
  end if;
end $$;

-- Transcrição do áudio (feita no navegador de quem vê a conversa): grava uma vez, só em áudio, só quem vê o atendimento
create or replace function public.salvar_transcricao(p_mensagem_id uuid, p_texto text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_m public.mensagens;
begin
  select * into v_m from public.mensagens where id = p_mensagem_id and empresa_id = v_eu.empresa_id;
  if not found or not privado.fn_pode_ver_atendimento(v_m.atendimento_id) then
    raise exception 'Mensagem não encontrada.' using errcode = '42501';
  end if;
  if v_m.tipo <> 'audio' then raise exception 'Só áudios são transcritos.' using errcode = '22023'; end if;
  if char_length(coalesce(btrim(p_texto), '')) not between 1 and 20000 then
    raise exception 'Transcrição vazia ou longa demais.' using errcode = '22023';
  end if;
  update public.mensagens set transcricao = btrim(p_texto), transcrito_em = now()
   where id = p_mensagem_id and transcricao is null;
  return found;
end $$;

-- 4.5 Ao inserir mensagem: atualiza prévia, horário e contador de não lidas do ticket
create or replace function privado.fn_mensagem_apos_inserir()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_txt text;
begin
  if new.remetente_tipo in ('cliente', 'atendente') then
    update public.atendimentos set
      ultima_mensagem    = left(new.conteudo, 280),
      ultima_mensagem_em = new.enviado_em,
      ultima_mensagem_id = new.id,
      ultima_remetente   = new.remetente_tipo::text,
      ultima_status      = new.status_leitura::text,
      -- Mensagens automáticas (sem usuário) não zeram o contador de não lidas da equipe
      nao_lidas          = case when new.remetente_tipo = 'cliente' then nao_lidas + 1
                                when new.remetente_usuario_id is null then nao_lidas else 0 end,
      ultima_msg_cliente_em = case when new.remetente_tipo = 'cliente'
                                   then greatest(coalesce(ultima_msg_cliente_em, new.enviado_em), new.enviado_em)
                                   else ultima_msg_cliente_em end
    where id = new.atendimento_id;
  end if;
  -- Opt-out ("SAIR"/"VOLTAR"): responde e não segue para menu, distribuição ou aviso de fila
  if new.remetente_tipo = 'cliente' and privado.fn_processar_optout(new.atendimento_id, new.conteudo) then
    return new;
  end if;
  -- Toque num botão/lista: vira o número da opção (só na última mensagem com botões)
  if new.remetente_tipo = 'cliente' then
    v_txt := privado.fn_resposta_interativa(new.atendimento_id, new.dados, new.conteudo);
  end if;
  -- Botão do lembrete da véspera (Confirmar / Remarcar / Cancelar)
  if new.remetente_tipo = 'cliente' and privado.fn_processar_lembrete(new.atendimento_id, new.dados, new.id) then
    return new;
  end if;
  -- Resposta 1/2 à oferta de vaga do sistema do hospital (lista de espera, antecipação, sobreaviso)
  if new.remetente_tipo = 'cliente' and privado.fn_processar_oferta(new.atendimento_id, v_txt) then
    return new;
  end if;
  -- Resposta 1/2 ao lembrete do dia do sistema do hospital
  if new.remetente_tipo = 'cliente' and privado.fn_processar_lembrete_dia(new.atendimento_id, v_txt) then
    return new;
  end if;
  -- Pedido que o sistema do hospital atende (link do portal, código de indicação)
  if new.remetente_tipo = 'cliente' and privado.fn_processar_pedido_conversa(new.atendimento_id, v_txt) then
    return new;
  end if;
  -- Resposta livre a um aviso do sistema do hospital (retorno pós-alta, ligação sem sucesso, acompanhante, falta): vai para a equipe
  if new.remetente_tipo = 'cliente' then
    perform privado.fn_processar_aviso_agenda(new.atendimento_id, v_txt);
  end if;
  -- Assistente virtual de agendamento: enquanto conversa com ele, a conversa fica fora da fila da equipe
  if new.remetente_tipo = 'cliente' and privado.fn_processar_assistente(new.atendimento_id, v_txt, new.id) then
    return new;
  end if;
  -- Menu de boas-vindas: enquanto o paciente escolhe, nada de aviso de fila nem distribuição
  if new.remetente_tipo = 'cliente' and privado.fn_processar_menu(new.atendimento_id, v_txt) then
    return new;
  end if;
  -- Fora do expediente: avisa o cliente (no máximo uma vez a cada 12 h por ticket)
  if new.remetente_tipo = 'cliente' then
    perform privado.fn_avisar_fora_expediente(new.atendimento_id);
  end if;
  -- Distribuição automática: entrega a conversa da fila a quem está disponível
  if new.remetente_tipo = 'cliente' then
    perform privado.fn_distribuir(new.atendimento_id);
  end if;
  -- Cliente escreveu e está na fila sem aviso de posição: avisa na hora
  if new.remetente_tipo = 'cliente' and exists (
    select 1 from public.atendimentos a
    where a.id = new.atendimento_id and a.status = 'pendente' and a.posicao_avisada is null
  ) then
    perform public.processar_fila_espera(new.atendimento_id);
  end if;
  return new;
end $$;

-- Ticks da prévia: o status da última mensagem acompanha a Meta (enviada → entregue → lida)
create or replace function privado.fn_mensagem_status_lista()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.atendimentos set ultima_status = new.status_leitura::text
   where id = new.atendimento_id and ultima_mensagem_id = new.id and ultima_status is distinct from new.status_leitura::text;
  return null;
end $$;

drop trigger if exists trg_mensagens_status_lista on public.mensagens;
create trigger trg_mensagens_status_lista
  after update of status_leitura on public.mensagens
  for each row when (old.status_leitura is distinct from new.status_leitura)
  execute function privado.fn_mensagem_status_lista();

drop trigger if exists trg_mensagens_apos_inserir on public.mensagens;
create trigger trg_mensagens_apos_inserir
  after insert on public.mensagens
  for each row execute function privado.fn_mensagem_apos_inserir();

-- 4.6 Cadastro no Supabase Auth → perfil em "usuarios"
--     • Com convite válido (token + mesmo e-mail): entra na empresa do convite.
--     • Sem convite: cria uma empresa nova e vira admin dela.
--     Nunca "adota" um perfil existente pelo e-mail (evita sequestro de conta).
create or replace function privado.fn_handle_novo_usuario()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_meta    jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  v_token   text  := nullif(btrim(v_meta ->> 'convite'), '');
  v_nome    text  := left(coalesce(nullif(btrim(v_meta ->> 'nome'), ''), split_part(new.email, '@', 1)), 120);
  v_convite public.convites;
  v_empresa uuid;
begin
  if v_token is not null then
    select * into v_convite
    from public.convites c
    where c.token_hash = encode(sha256(convert_to(v_token, 'UTF8')), 'hex')
      and c.usado_em is null
      and c.expira_em > now()
      and lower(c.email) = lower(new.email)
    for update;

    if not found then
      raise exception 'LIGAZAP_CONVITE_INVALIDO' using errcode = '22023';
    end if;

    insert into public.usuarios (empresa_id, supabase_auth_id, nome, email, funcao)
    values (v_convite.empresa_id, new.id, v_nome, lower(new.email), v_convite.funcao);

    update public.convites set usado_em = now() where id = v_convite.id;
  else
    -- O LigaZap é vendido por licença: ninguém abre empresa sozinho.
    -- Empresas novas nascem pela função do fornecedor privado.fn_criar_empresa_cliente (convite do 1º admin).
    raise exception 'LIGAZAP_SO_CONVITE' using errcode = '42501';
  end if;
  return new;
end $$;

-- Fornecedor (uso interno, fora da API): cria a empresa cliente e devolve o convite do primeiro admin.
-- Só o dono do banco executa (SQL Editor ou, no futuro, o painel do fornecedor pelo backend).
create or replace function privado.fn_criar_empresa_cliente(p_nome text, p_email_admin text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_nome  text := btrim(coalesce(p_nome, ''));
  v_email text := lower(btrim(coalesce(p_email_admin, '')));
  v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_emp   uuid;
begin
  if char_length(v_nome) not between 1 and 120 then raise exception 'Nome da empresa inválido.' using errcode = '22023'; end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'E-mail inválido.' using errcode = '22023'; end if;
  if exists (select 1 from public.usuarios where email = v_email) then
    raise exception 'Este e-mail já possui uma conta no LigaZap.' using errcode = '23505';
  end if;
  insert into public.empresas (nome) values (v_nome) returning id into v_emp;
  insert into public.convites (empresa_id, email, funcao, token_hash, expira_em)
  values (v_emp, v_email, 'admin', encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), now() + interval '14 days');
  return v_token;
end $$;

-- 4.6c Painel do fornecedor (quem vende o LigaZap) -----------------------------------
-- Quem é fornecedor fica numa lista FORA da API (schema privado), gravada só pelo dono do banco:
--   insert into privado.fornecedores (auth_user_id) select id from auth.users where email = '...';
-- O painel vê só dados de cadastro e números agregados das empresas, nunca conversas nem pacientes.
create table if not exists privado.fornecedores (
  auth_user_id uuid primary key references auth.users (id) on delete cascade,
  criado_em    timestamptz not null default now()
);
create table if not exists privado.fornecedor_registros (
  id           bigserial primary key,
  auth_user_id uuid,
  email        text,
  acao         text not null,
  empresa_id   uuid,
  detalhe      jsonb not null default '{}'::jsonb,
  criado_em    timestamptz not null default now()
);
create index if not exists fornecedor_registros_em_idx on privado.fornecedor_registros (criado_em desc);
revoke all on privado.fornecedores, privado.fornecedor_registros from public, anon, authenticated;
revoke all on sequence privado.fornecedor_registros_id_seq from public, anon, authenticated;

create or replace function privado.fn_is_fornecedor()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from privado.fornecedores where auth_user_id = auth.uid())
$$;

create or replace function privado.fn_exigir_fornecedor()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not privado.fn_is_fornecedor() then
    raise exception 'Acesso restrito ao fornecedor do LigaZap.' using errcode = '42501';
  end if;
end $$;

create or replace function privado.fn_registrar_fornecedor(p_acao text, p_empresa_id uuid, p_detalhe jsonb default '{}')
returns void language sql security definer set search_path = '' as $$
  insert into privado.fornecedor_registros (auth_user_id, email, acao, empresa_id, detalhe)
  values (auth.uid(), (select email from auth.users where id = auth.uid()), p_acao, p_empresa_id, coalesce(p_detalhe, '{}'));
$$;

create or replace function public.fornecedor_eu()
returns boolean language sql stable security definer set search_path = '' as $$
  select privado.fn_is_fornecedor()
$$;

-- Licenças em uso (usuários ativos) e limite: usado ao ativar conta, reativar usuário e convidar
create or replace function privado.fn_licencas_em_uso(p_empresa_id uuid)
returns int language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.usuarios where empresa_id = p_empresa_id and ativo
$$;

create or replace function privado.fn_conferir_licenca()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_lim int; v_uso int;
begin
  if not new.ativo or (tg_op = 'UPDATE' and old.ativo) then return new; end if;
  select licencas into v_lim from public.empresas where id = new.empresa_id;
  if v_lim is null then return new; end if;
  select count(*) into v_uso from public.usuarios where empresa_id = new.empresa_id and ativo and id <> new.id;
  if v_uso >= v_lim then
    raise exception 'Limite de licenças atingido (% de % em uso). Desative alguém ou fale com o fornecedor para contratar mais atendentes.', v_uso, v_lim
      using errcode = '23514', hint = 'LIGAZAP_SEM_LICENCA';
  end if;
  return new;
end $$;

drop trigger if exists trg_usuarios_licenca on public.usuarios;
create trigger trg_usuarios_licenca
  before insert or update of ativo on public.usuarios
  for each row execute function privado.fn_conferir_licenca();

create or replace function privado.fn_valor_mensal(p_empresa_id uuid)
returns numeric language sql stable security definer set search_path = '' as $$
  select coalesce(p.valor_base, 0) + coalesce(p.valor_atendente, 0) * coalesce(e.licencas, privado.fn_licencas_em_uso(e.id))
  from public.empresas e left join public.planos p on p.id = e.plano_id
  where e.id = p_empresa_id
$$;

-- Assinaturas antigas (plano só como texto): substituídas pelas de baixo
drop function if exists public.fornecedor_empresas();
drop function if exists public.fornecedor_criar_empresa(text, text, text);
drop function if exists public.fornecedor_atualizar_empresa(uuid, text, text, boolean);

create or replace function public.fornecedor_empresas()
returns table (id uuid, nome text, plano text, plano_id uuid, licencas int, licenca_ate date, valor_mensal numeric,
               ativa boolean, criado_em timestamptz, usuarios int, admins int, convites_pendentes int, canais int,
               atendimentos_30d int, ultimo_acesso timestamptz, minha boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform privado.fn_exigir_fornecedor();
  return query
  select e.id, e.nome, e.plano, e.plano_id, e.licencas, e.licenca_ate, privado.fn_valor_mensal(e.id),
         e.ativa, e.criado_em,
         privado.fn_licencas_em_uso(e.id),
         (select count(*)::int from public.usuarios u where u.empresa_id = e.id and u.ativo and u.funcao = 'admin'),
         (select count(*)::int from public.convites c where c.empresa_id = e.id and c.usado_em is null and c.expira_em > now()),
         (select count(*)::int from public.canais c where c.empresa_id = e.id and c.status <> 'inativo'),
         (select count(*)::int from public.atendimentos a where a.empresa_id = e.id and a.criado_em > now() - interval '30 days'),
         (select max(p.visto_em) from public.presencas p where p.empresa_id = e.id),
         exists (select 1 from public.usuarios u where u.empresa_id = e.id and u.supabase_auth_id = auth.uid())
  from public.empresas e
  order by e.criado_em desc;
end $$;

-- Catálogo de planos (fornecedor)
create or replace function public.fornecedor_planos()
returns table (id uuid, nome text, valor_base numeric, valor_atendente numeric, ativo boolean, empresas int)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform privado.fn_exigir_fornecedor();
  return query
  select p.id, p.nome, p.valor_base, p.valor_atendente, p.ativo,
         (select count(*)::int from public.empresas e where e.plano_id = p.id)
  from public.planos p order by p.ativo desc, p.valor_base, p.nome;
end $$;

create or replace function public.fornecedor_salvar_plano(p_id uuid, p_nome text, p_valor_base numeric, p_valor_atendente numeric, p_ativo boolean default true)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_antes public.planos;
begin
  perform privado.fn_exigir_fornecedor();
  if char_length(btrim(coalesce(p_nome, ''))) not between 1 and 40 then raise exception 'Nome do plano inválido.' using errcode = '22023'; end if;
  if coalesce(p_valor_base, -1) < 0 or coalesce(p_valor_atendente, -1) < 0 then
    raise exception 'Os valores do plano não podem ser negativos.' using errcode = '22023';
  end if;
  if p_id is null then
    insert into public.planos (nome, valor_base, valor_atendente, ativo)
    values (btrim(p_nome), round(p_valor_base, 2), round(p_valor_atendente, 2), coalesce(p_ativo, true))
    returning id into v_id;
    perform privado.fn_registrar_fornecedor('criou_plano', null,
      jsonb_build_object('plano', btrim(p_nome), 'valor_base', round(p_valor_base, 2), 'valor_atendente', round(p_valor_atendente, 2)));
  else
    select * into v_antes from public.planos where id = p_id for update;
    if not found then raise exception 'Plano não encontrado.' using errcode = '22023'; end if;
    update public.planos set nome = btrim(p_nome), valor_base = round(p_valor_base, 2), valor_atendente = round(p_valor_atendente, 2),
           ativo = coalesce(p_ativo, ativo) where id = p_id returning id into v_id;
    update public.empresas set plano = btrim(p_nome) where plano_id = p_id;
    perform privado.fn_registrar_fornecedor('alterou_plano', null,
      jsonb_build_object('plano', btrim(p_nome),
        'valor_base', jsonb_build_object('de', v_antes.valor_base, 'para', round(p_valor_base, 2)),
        'valor_atendente', jsonb_build_object('de', v_antes.valor_atendente, 'para', round(p_valor_atendente, 2))));
  end if;
  return v_id;
exception when unique_violation then
  raise exception 'Já existe um plano com esse nome.' using errcode = '23505';
end $$;

-- Nova empresa cliente: plano do catálogo, licenças contratadas e convite do 1º administrador (14 dias)
create or replace function public.fornecedor_criar_empresa(p_nome text, p_email_admin text, p_plano_id uuid default null, p_licencas int default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_token text; v_emp uuid; v_plano public.planos;
begin
  perform privado.fn_exigir_fornecedor();
  if p_plano_id is not null then
    select * into v_plano from public.planos where id = p_plano_id and ativo;
    if not found then raise exception 'Plano inválido ou desativado.' using errcode = '22023'; end if;
  end if;
  if p_licencas is not null and p_licencas not between 1 and 10000 then
    raise exception 'Licenças: de 1 a 10.000 (ou em branco, para sem limite).' using errcode = '22023';
  end if;
  v_token := privado.fn_criar_empresa_cliente(p_nome, p_email_admin);
  select c.empresa_id into v_emp from public.convites c
   where c.token_hash = encode(sha256(convert_to(v_token, 'UTF8')), 'hex');
  update public.empresas set plano_id = v_plano.id, plano = coalesce(v_plano.nome, 'sem plano'), licencas = p_licencas
   where id = v_emp;
  perform privado.fn_registrar_fornecedor('criou_empresa', v_emp,
    jsonb_strip_nulls(jsonb_build_object('nome', btrim(p_nome), 'email_admin', lower(btrim(p_email_admin)),
      'plano', v_plano.nome, 'licencas', p_licencas)));
  return jsonb_build_object('empresa_id', v_emp, 'token', v_token);
end $$;

-- Nome, plano, licenças, validade e situação (suspender tira o acesso de toda a empresa na hora)
create or replace function public.fornecedor_atualizar_empresa(
  p_empresa_id uuid, p_nome text, p_plano_id uuid, p_licencas int, p_licenca_ate date, p_ativa boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare v_antes public.empresas; v_plano public.planos; v_uso int;
begin
  perform privado.fn_exigir_fornecedor();
  select * into v_antes from public.empresas where id = p_empresa_id for update;
  if not found then raise exception 'Empresa não encontrada.' using errcode = '22023'; end if;
  if char_length(btrim(coalesce(p_nome, ''))) not between 1 and 120 then raise exception 'Nome da empresa inválido.' using errcode = '22023'; end if;
  if p_plano_id is not null then
    select * into v_plano from public.planos where id = p_plano_id;
    if not found then raise exception 'Plano inválido.' using errcode = '22023'; end if;
    if not v_plano.ativo and p_plano_id is distinct from v_antes.plano_id then
      raise exception 'Esse plano está desativado para novas contratações.' using errcode = '22023';
    end if;
  end if;
  if p_licencas is not null then
    if p_licencas not between 1 and 10000 then raise exception 'Licenças: de 1 a 10.000 (ou em branco, para sem limite).' using errcode = '22023'; end if;
    v_uso := privado.fn_licencas_em_uso(p_empresa_id);
    if p_licencas < v_uso then
      raise exception 'A empresa já usa % licenças. Peça para desativarem usuários antes de reduzir para %.', v_uso, p_licencas using errcode = '22023';
    end if;
  end if;
  if not p_ativa and exists (select 1 from public.usuarios u where u.empresa_id = p_empresa_id and u.supabase_auth_id = auth.uid()) then
    raise exception 'Você não pode suspender a empresa em que trabalha.' using errcode = '22023';
  end if;
  update public.empresas set nome = btrim(p_nome), plano_id = p_plano_id, plano = coalesce(v_plano.nome, 'sem plano'),
         licencas = p_licencas, licenca_ate = p_licenca_ate, ativa = coalesce(p_ativa, ativa)
   where id = p_empresa_id;
  perform privado.fn_registrar_fornecedor(
    case when v_antes.ativa and not p_ativa then 'suspendeu_empresa'
         when not v_antes.ativa and p_ativa then 'reativou_empresa' else 'alterou_empresa' end,
    p_empresa_id,
    jsonb_strip_nulls(jsonb_build_object(
      'nome', case when v_antes.nome is distinct from btrim(p_nome) then jsonb_build_object('de', v_antes.nome, 'para', btrim(p_nome)) end,
      'plano', case when v_antes.plano_id is distinct from p_plano_id then jsonb_build_object('de', v_antes.plano, 'para', coalesce(v_plano.nome, 'sem plano')) end,
      'licencas', case when v_antes.licencas is distinct from p_licencas then jsonb_build_object('de', v_antes.licencas, 'para', p_licencas) end,
      'licenca_ate', case when v_antes.licenca_ate is distinct from p_licenca_ate then jsonb_build_object('de', v_antes.licenca_ate, 'para', p_licenca_ate) end)));
end $$;

-- Excluir empresa cliente DE VEZ (fornecedor). Sem volta: apaga contatos, conversas, usuários e configurações
-- (FKs com cascata), as contas de login dos usuários, os tokens do Vault e põe os arquivos do Storage na fila
-- midias_remover (o backend apaga). Travas: só empresa já SUSPENSA, nome digitado igual, nunca a própria
-- empresa nem uma com fornecedor. O registro do fornecedor guarda só nome e números, nunca dados de pacientes.
create or replace function public.fornecedor_excluir_empresa(p_empresa_id uuid, p_confirmacao text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp public.empresas; v_auth uuid[]; v_vault uuid[]; v_arquivos int; v_resumo jsonb;
begin
  perform privado.fn_exigir_fornecedor();
  select * into v_emp from public.empresas where id = p_empresa_id for update;
  if not found then raise exception 'Empresa não encontrada.' using errcode = '22023'; end if;
  if exists (select 1 from public.usuarios u where u.empresa_id = p_empresa_id and u.supabase_auth_id = auth.uid()) then
    raise exception 'Você não pode excluir a empresa em que trabalha.' using errcode = '22023';
  end if;
  if v_emp.ativa then
    raise exception 'Suspenda o acesso da empresa antes de excluí-la.' using errcode = '22023';
  end if;
  if lower(btrim(coalesce(p_confirmacao, ''))) is distinct from lower(btrim(v_emp.nome)) then
    raise exception 'Digite o nome da empresa exatamente como aparece para confirmar.' using errcode = '22023';
  end if;
  if exists (select 1 from public.usuarios u join privado.fornecedores f on f.auth_user_id = u.supabase_auth_id
              where u.empresa_id = p_empresa_id) then
    raise exception 'Há um fornecedor nesta empresa. Tire-o da lista de fornecedores antes de excluir.' using errcode = '22023';
  end if;

  select array_agg(u.supabase_auth_id) filter (where u.supabase_auth_id is not null) into v_auth
    from public.usuarios u where u.empresa_id = p_empresa_id;
  select array_agg(x) filter (where x is not null) into v_vault from (
    select s.token_vault_id as x from public.canais_segredos s join public.canais c on c.id = s.canal_id where c.empresa_id = p_empresa_id
    union all
    select i.segredo_vault_id from public.integracoes_api i where i.empresa_id = p_empresa_id
    union all
    select i.eventos_vault_id from public.integracoes_api i where i.empresa_id = p_empresa_id) t;
  v_resumo := jsonb_build_object(
    'nome', v_emp.nome,
    'usuarios', (select count(*) from public.usuarios where empresa_id = p_empresa_id),
    'contatos', (select count(*) from public.contatos where empresa_id = p_empresa_id),
    'atendimentos', (select count(*) from public.atendimentos where empresa_id = p_empresa_id),
    'canais', (select count(*) from public.canais where empresa_id = p_empresa_id));

  -- Arquivos: a fila não tem FK, então sobrevive à exclusão; o backend apaga pelo Storage.
  insert into public.midias_remover (caminho, empresa_id)
  select o.name, p_empresa_id from storage.objects o
   where o.bucket_id = 'midias' and o.name like p_empresa_id::text || '/%'
     and not exists (select 1 from public.midias_remover r where r.caminho = o.name);
  get diagnostics v_arquivos = row_count;

  -- Sem auditoria de configuração/LGPD durante a exclusão: os registros seriam apagados com a empresa.
  perform set_config('ligazap.excluindo_empresa', p_empresa_id::text, true);
  delete from public.empresas where id = p_empresa_id;
  perform set_config('ligazap.excluindo_empresa', '', true);

  if v_vault is not null then delete from vault.secrets where id = any (v_vault); end if;
  if v_auth is not null then
    delete from auth.users au where au.id = any (v_auth)
      and not exists (select 1 from public.usuarios u where u.supabase_auth_id = au.id);
  end if;

  v_resumo := v_resumo || jsonb_build_object('arquivos', v_arquivos);
  perform privado.fn_registrar_fornecedor('excluiu_empresa', null, v_resumo || jsonb_build_object('empresa_id', p_empresa_id));
  return v_resumo;
end $$;

-- Para o administrador do cliente: o próprio plano, licenças em uso e valor mensal
create or replace function public.minha_licenca()
returns table (plano text, valor_base numeric, valor_atendente numeric, licencas int, em_uso int,
               convites_pendentes int, valor_mensal numeric, licenca_ate date)
language plpgsql stable security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then raise exception 'Apenas administradores veem a licença.' using errcode = '42501'; end if;
  return query
  select coalesce(p.nome, e.plano), p.valor_base, p.valor_atendente, e.licencas, privado.fn_licencas_em_uso(e.id),
         (select count(*)::int from public.convites c where c.empresa_id = e.id and c.usado_em is null and c.expira_em > now()),
         case when p.id is null then null else privado.fn_valor_mensal(e.id) end, e.licenca_ate
  from public.empresas e left join public.planos p on p.id = e.plano_id
  where e.id = v_eu.empresa_id;
end $$;

-- Novo convite de administrador (ex.: o primeiro venceu ou o cliente trocou de responsável)
create or replace function public.fornecedor_convite_admin(p_empresa_id uuid, p_email text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
begin
  perform privado.fn_exigir_fornecedor();
  if not exists (select 1 from public.empresas where id = p_empresa_id) then
    raise exception 'Empresa não encontrada.' using errcode = '22023';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'E-mail inválido.' using errcode = '22023'; end if;
  if exists (select 1 from public.usuarios where email = v_email) then
    raise exception 'Este e-mail já possui uma conta no LigaZap.' using errcode = '23505';
  end if;
  -- Convite anterior para o mesmo e-mail nesta empresa deixa de valer
  delete from public.convites where empresa_id = p_empresa_id and email = v_email and usado_em is null;
  insert into public.convites (empresa_id, email, funcao, token_hash, expira_em)
  values (p_empresa_id, v_email, 'admin', encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), now() + interval '14 days');
  perform privado.fn_registrar_fornecedor('convidou_admin', p_empresa_id, jsonb_build_object('email', v_email));
  return v_token;
end $$;

create or replace function public.fornecedor_registros(p_limite int default 100)
returns table (criado_em timestamptz, email text, acao text, empresa_id uuid, empresa_nome text, detalhe jsonb)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform privado.fn_exigir_fornecedor();
  return query
  select r.criado_em, r.email, r.acao, r.empresa_id, e.nome, r.detalhe
  from privado.fornecedor_registros r left join public.empresas e on e.id = r.empresa_id
  order by r.id desc limit least(greatest(coalesce(p_limite, 100), 1), 500);
end $$;

-- 4.6d Telas de entrada por empresa (marcas) ------------------------------------------
-- Textos da tela de login (antes do login). Ficam FORA da API (schema privado): o fornecedor grava
-- pelas RPCs abaixo e o site lê pelo backend (/api/marca, service_role), então o anon continua sem
-- acesso a nada. Só textos, nunca HTML; o front aplica com textContent. Sem dados reais de pacientes.
create table if not exists privado.marcas_login (
  chave         text primary key check (chave ~ '^[a-z0-9-]{2,40}$' and chave <> 'padrao'),
  empresa_id    uuid references public.empresas (id) on delete set null,
  dados         jsonb not null default '{}'::jsonb,
  ativa         boolean not null default true,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create index if not exists marcas_login_empresa_idx on privado.marcas_login (empresa_id);
revoke all on privado.marcas_login from public, anon, authenticated;

-- Só os campos conhecidos, sem caracteres de controle e com tamanho máximo
create or replace function privado.fn_marca_texto(p jsonb, p_max int)
returns text language sql immutable set search_path = '' as $$
  select nullif(left(btrim(regexp_replace(case when jsonb_typeof(p) = 'string' then p #>> '{}' else '' end,
    '[[:cntrl:]]+', ' ', 'g')), p_max), '')
$$;

create or replace function privado.fn_marca_limpa(p jsonb)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare
  v_campos constant jsonb := '{"nome":40,"organizacao":80,"selo":60,"sobretitulo":90,"titulo":80,"destaque":60,
    "texto":400,"formulario":160,"emailExemplo":80,"boasVindas":60,"suporte":200,"rodape":120}';
  v_chat constant jsonb := '{"canal":60,"equipe":40,"protocolo":12,"cliente1":200,"autor":60,"resposta":240,
    "cliente2":200,"sistema":100}';
  r jsonb := '{}'; c jsonb := '{}'; lista jsonb; k text; v text; v2 text; item jsonb;
begin
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'Dados da tela de entrada inválidos.' using errcode = '22023';
  end if;
  for k in select jsonb_object_keys(v_campos) loop
    v := privado.fn_marca_texto(p -> k, (v_campos ->> k)::int);
    if v is not null then r := r || jsonb_build_object(k, v); end if;
  end loop;
  if jsonb_typeof(p -> 'chat') = 'object' then
    for k in select jsonb_object_keys(v_chat) loop
      v := privado.fn_marca_texto(p -> 'chat' -> k, (v_chat ->> k)::int);
      if v is not null then c := c || jsonb_build_object(k, v); end if;
    end loop;
    if c <> '{}' then r := r || jsonb_build_object('chat', c); end if;
  end if;
  if jsonb_typeof(p -> 'cartoes') = 'array' then
    lista := '[]';
    for item in select e from jsonb_array_elements(p -> 'cartoes') with ordinality a(e, n) where n <= 2 order by n loop
      v := privado.fn_marca_texto(item -> 'titulo', 40); v2 := privado.fn_marca_texto(item -> 'texto', 80);
      if v is not null and v2 is not null then lista := lista || jsonb_build_array(jsonb_build_object('titulo', v, 'texto', v2)); end if;
    end loop;
    if jsonb_array_length(lista) > 0 then r := r || jsonb_build_object('cartoes', lista); end if;
  end if;
  if jsonb_typeof(p -> 'recursos') = 'array' then
    lista := '[]';
    for item in select e from jsonb_array_elements(p -> 'recursos') with ordinality a(e, n) where n <= 3 order by n loop
      v := privado.fn_marca_texto(item -> 'titulo', 60); v2 := privado.fn_marca_texto(item -> 'texto', 160);
      if v is not null and v2 is not null then lista := lista || jsonb_build_array(jsonb_build_object('titulo', v, 'texto', v2)); end if;
    end loop;
    if jsonb_array_length(lista) > 0 then r := r || jsonb_build_object('recursos', lista); end if;
  end if;
  -- Logo: só imagem PNG, JPEG ou WebP já reduzida no navegador (data URL). SVG fica de fora (pode conter script).
  if jsonb_typeof(p -> 'logo') = 'string' and p ->> 'logo' <> '' then
    if p ->> 'logo' !~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$' or char_length(p ->> 'logo') > 150000 then
      raise exception 'Logo inválida: use PNG, JPG ou WebP de até 100 KB.' using errcode = '22023';
    end if;
    r := r || jsonb_build_object('logo', p ->> 'logo');
  end if;
  if r ->> 'organizacao' is null then
    raise exception 'Informe o nome da organização (aparece no topo da tela de entrada).' using errcode = '22023';
  end if;
  return r;
end $$;

create or replace function public.fornecedor_marcas()
returns table (chave text, empresa_id uuid, empresa_nome text, dados jsonb, ativa boolean, atualizado_em timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform privado.fn_exigir_fornecedor();
  return query
  select m.chave, m.empresa_id, e.nome, m.dados, m.ativa, m.atualizado_em
  from privado.marcas_login m left join public.empresas e on e.id = m.empresa_id
  order by m.chave;
end $$;

create or replace function public.fornecedor_salvar_marca(p_chave text, p_empresa_id uuid, p_dados jsonb, p_ativa boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_chave text := lower(btrim(coalesce(p_chave, '')));
  v_dados jsonb := privado.fn_marca_limpa(p_dados);
  v_nova boolean;
begin
  perform privado.fn_exigir_fornecedor();
  if v_chave !~ '^[a-z0-9-]{2,40}$' or v_chave = 'padrao' then
    raise exception 'Endereço inválido: use de 2 a 40 letras minúsculas, números ou "-" (ex.: hospital-sao-lucas).' using errcode = '22023';
  end if;
  if p_empresa_id is not null and not exists (select 1 from public.empresas where id = p_empresa_id) then
    raise exception 'Empresa não encontrada.' using errcode = '22023';
  end if;
  v_nova := not exists (select 1 from privado.marcas_login where chave = v_chave);
  insert into privado.marcas_login as m (chave, empresa_id, dados, ativa)
  values (v_chave, p_empresa_id, v_dados, coalesce(p_ativa, true))
  on conflict (chave) do update
    set empresa_id = excluded.empresa_id, dados = excluded.dados, ativa = excluded.ativa, atualizado_em = now();
  perform privado.fn_registrar_fornecedor(case when v_nova then 'criou_marca' else 'alterou_marca' end,
    p_empresa_id, jsonb_build_object('marca', v_chave));
  return v_dados;
end $$;

create or replace function public.fornecedor_apagar_marca(p_chave text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_emp uuid;
begin
  perform privado.fn_exigir_fornecedor();
  delete from privado.marcas_login where chave = lower(btrim(coalesce(p_chave, ''))) returning empresa_id into v_emp;
  if not found then raise exception 'Tela de entrada não encontrada.' using errcode = '22023'; end if;
  perform privado.fn_registrar_fornecedor('apagou_marca', v_emp, jsonb_build_object('marca', lower(btrim(p_chave))));
end $$;

-- Leitura pública da tela de entrada: só o backend (service_role) chama, em /api/marca
create or replace function public.marca_publica(p_chave text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select dados from privado.marcas_login where chave = lower(btrim(coalesce(p_chave, ''))) and ativa
$$;

drop trigger if exists trg_auth_novo_usuario on auth.users;
create trigger trg_auth_novo_usuario
  after insert on auth.users
  for each row execute function privado.fn_handle_novo_usuario();

-- 4.7 Sinal para a equipe quando um ticket muda de dono, status ou departamento
--     (novas mensagens NÃO geram sinal: só mudanças que alteram quem enxerga o ticket)
create or replace function privado.fn_atendimento_sinal()
returns trigger language plpgsql security definer set search_path = '' as $$
declare r public.atendimentos := coalesce(new, old);
begin
  -- Empresa sendo excluída (fornecedor_excluir_empresa): o sinal sumiria junto e quebraria a FK
  if tg_op = 'DELETE' and current_setting('ligazap.excluindo_empresa', true) = r.empresa_id::text then return null; end if;
  insert into public.atendimentos_sinais (atendimento_id, empresa_id, status, alterado_em)
  values (r.id, r.empresa_id, r.status, clock_timestamp())
  on conflict (atendimento_id) do update
    set status = excluded.status, alterado_em = excluded.alterado_em;
  return null;
end $$;

drop trigger if exists trg_atendimentos_sinal_ins_del on public.atendimentos;
create trigger trg_atendimentos_sinal_ins_del
  after insert or delete on public.atendimentos
  for each row execute function privado.fn_atendimento_sinal();

drop trigger if exists trg_atendimentos_sinal_upd on public.atendimentos;
create trigger trg_atendimentos_sinal_upd
  after update of status, usuario_id, departamento_id on public.atendimentos
  for each row
  when (old.status is distinct from new.status
        or old.usuario_id is distinct from new.usuario_id
        or old.departamento_id is distinct from new.departamento_id)
  execute function privado.fn_atendimento_sinal();

-- 4.8 Usuários: só admin muda função/ativo, e nunca de si mesmo
--     (impede escalada de privilégio e que a empresa fique sem admin)
create or replace function privado.fn_usuarios_proteger()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user = 'authenticated'
     and (new.funcao is distinct from old.funcao or new.ativo is distinct from old.ativo) then
    if not privado.fn_is_admin() then
      raise exception 'Apenas administradores podem alterar função ou acesso.' using errcode = '42501';
    end if;
    if old.id = privado.fn_usuario_atual_id() then
      raise exception 'Você não pode alterar a sua própria função ou acesso.' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists trg_usuarios_proteger on public.usuarios;
create trigger trg_usuarios_proteger
  before update on public.usuarios
  for each row execute function privado.fn_usuarios_proteger();

-- 4.8b Empresa: o gestor altera só os textos e regras da operação (horários, mensagens automáticas, automações);
--      dados da empresa, fuso, prazo de guarda, custos, saída por inatividade, assistente virtual e lembrete da
--      véspera continuam só do administrador. Não pode ser SECURITY DEFINER (current_user precisa ser o do painel).
create or replace function privado.fn_empresas_proteger()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_livres text[] := array['saudacao_automatica', 'fila_mensagem', 'fila_intervalo_min', 'horario_inicio', 'horario_fim',
    'dias_semana', 'mensagem_fora_expediente', 'mensagem_feriado', 'nps_ativo', 'nps_pergunta', 'nps_agradecimento',
    'assinar_mensagens', 'confirmar_leitura', 'inatividade_min', 'inatividade_mensagem', 'inatividade_motivo_id',
    'menu_ativo', 'menu_mensagem', 'distribuicao_automatica', 'alerta_espera_min', 'optout_mensagem', 'optin_mensagem',
    'mensagem_encerramento', 'mensagem_transferencia', 'alta_demanda_limite', 'alta_demanda_mensagem'];
begin
  if current_user = 'authenticated' and not privado.fn_is_admin()
     and (to_jsonb(new) - v_livres) is distinct from (to_jsonb(old) - v_livres) then
    raise exception 'Apenas administradores alteram os dados da empresa, o fuso, o prazo de guarda, os custos, a saída por inatividade, o assistente virtual e o lembrete da véspera.'
      using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists trg_empresas_proteger on public.empresas;
create trigger trg_empresas_proteger
  before update on public.empresas
  for each row execute function privado.fn_empresas_proteger();

-- -----------------------------------------------------------------------------
-- 5. FUNÇÕES RPC (chamadas pelo front-end com supabase.rpc)
--    Cada uma valida permissão + regra de negócio e roda numa transação.
--    Erros usam mensagens em português, exibidas diretamente na interface.
-- -----------------------------------------------------------------------------

-- Helper interno: mensagem de sistema no histórico do ticket
create or replace function privado.fn_registrar_sistema(p_atendimento_id uuid, p_texto text)
returns void language sql security definer set search_path = '' as $$
  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
  values (p_atendimento_id, 'sistema', 'Sistema', p_texto, 'lida');
$$;

-- Helper interno: exige sessão válida e devolve o perfil
create or replace function privado.fn_exigir_usuario()
returns public.usuarios language plpgsql stable security definer set search_path = '' as $$
declare v public.usuarios;
begin
  select * into v from public.usuarios where id = privado.fn_usuario_atual_id();
  if not found then
    raise exception 'Sessão inválida ou acesso desativado.' using errcode = '42501';
  end if;
  return v;
end $$;

-- Helper interno: grava uma mensagem de MODELO aprovado (valida e monta o texto)
create or replace function privado.fn_inserir_modelo(
  p_atendimento_id uuid, p_modelo_id uuid, p_parametros text[], p_eu public.usuarios
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_modelo public.modelos_mensagem;
  v_canal  uuid;
  v_params text[] := coalesce(p_parametros, array[]::text[]);
  v_texto  text;
  v_id     uuid;
begin
  select canal_id into v_canal from public.atendimentos
  where id = p_atendimento_id and empresa_id = p_eu.empresa_id;

  select * into v_modelo from public.modelos_mensagem
  where id = p_modelo_id and empresa_id = p_eu.empresa_id;
  if not found or v_modelo.canal_id is distinct from v_canal then
    raise exception 'Modelo inválido para este canal.' using errcode = '22023';
  end if;
  if v_modelo.status <> 'APPROVED' then
    raise exception 'O modelo "%" não está aprovado pela Meta.', v_modelo.nome using errcode = '22023';
  end if;
  if not v_modelo.suportado then
    raise exception 'O modelo "%" usa recursos que o LigaZap ainda não envia (mídia ou botões com variáveis).', v_modelo.nome
      using errcode = '22023';
  end if;
  if coalesce(array_length(v_params, 1), 0) <> v_modelo.qtd_parametros then
    raise exception 'O modelo "%" precisa de % variável(is).', v_modelo.nome, v_modelo.qtd_parametros using errcode = '22023';
  end if;
  -- Modo sem custo: não deixa sair mensagem que a Meta cobraria
  perform privado.fn_exigir_envio_gratuito(v_modelo,
    (select contato_id from public.atendimentos where id = p_atendimento_id));

  v_texto := coalesce(v_modelo.corpo, v_modelo.nome);
  for i in 1 .. coalesce(array_length(v_params, 1), 0) loop
    v_params[i] := btrim(coalesce(v_params[i], ''));
    if char_length(v_params[i]) not between 1 and 1024 then
      raise exception 'Preencha a variável {{%}} (até 1024 caracteres).', i using errcode = '22023';
    end if;
    v_texto := replace(v_texto, '{{' || i || '}}', v_params[i]);
  end loop;

  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id,
                                conteudo, tipo, status_leitura, modelo_id, modelo_parametros)
  values (p_atendimento_id, 'atendente', p_eu.nome, p_eu.id,
          v_texto, 'template', 'pendente', v_modelo.id, to_jsonb(v_params))
  returning id into v_id;
  return v_id;
end $$;

-- 5.0 Enviar um modelo aprovado num ticket (fora da janela de 24 h, por exemplo)
create or replace function public.enviar_modelo(p_atendimento_id uuid, p_modelo_id uuid, p_parametros text[] default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if not privado.fn_pode_responder(p_atendimento_id) then
    raise exception 'Você não pode responder a este atendimento.' using errcode = '42501';
  end if;
  return privado.fn_inserir_modelo(p_atendimento_id, p_modelo_id, p_parametros, v_eu);
end $$;

-- 5.1 Criar atendimento ativo (modal "Novo atendimento").
--     Mensagem inicial: texto livre (p_mensagem) OU modelo aprovado (p_modelo_id + p_parametros).
drop function if exists public.criar_atendimento(text, text, uuid, uuid, text);
create or replace function public.criar_atendimento(
  p_ddi text, p_numero text, p_canal_id uuid, p_departamento_id uuid, p_mensagem text default null,
  p_modelo_id uuid default null, p_parametros text[] default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_eu        public.usuarios := privado.fn_exigir_usuario();
  v_numero    text := regexp_replace(coalesce(p_numero, ''), '\D', '', 'g');
  v_ddi       text := regexp_replace(coalesce(p_ddi, ''), '\D', '', 'g');
  v_variantes text[];
  v_canal     public.canais;
  v_contato   uuid;
  v_at        public.atendimentos;
  v_existente boolean := false;
begin
  if v_ddi !~ '^[0-9]{1,4}$' or v_numero !~ '^[0-9]{4,15}$' then
    raise exception 'Número de telefone inválido.' using errcode = '22023';
  end if;
  select * into v_canal from public.canais
  where id = p_canal_id and empresa_id = v_eu.empresa_id;
  if not found then raise exception 'Canal inválido.' using errcode = '22023'; end if;
  if v_canal.status = 'inativo' then raise exception 'Este canal está inativo.' using errcode = '22023'; end if;

  -- A conversa iniciada pela equipe sempre começa com um modelo aprovado (p_mensagem fica só por compatibilidade)
  if p_modelo_id is null then
    raise exception 'Escolha um modelo aprovado: a conversa iniciada pela equipe sempre começa com um modelo aprovado pela Meta.'
      using errcode = '22023';
  end if;

  if p_departamento_id is not null and not exists (
    select 1 from public.departamentos where id = p_departamento_id and empresa_id = v_eu.empresa_id
  ) then
    raise exception 'Equipe inválida.' using errcode = '22023';
  end if;

  -- Celular BR com e sem o nono dígito (a Meta às vezes envia sem)
  v_variantes := array[v_numero];
  if v_ddi = '55' and length(v_numero) = 11 and substr(v_numero, 3, 1) = '9' then
    v_variantes := v_variantes || (substr(v_numero, 1, 2) || substr(v_numero, 4));
  elsif v_ddi = '55' and length(v_numero) = 10 and substr(v_numero, 3, 1) ~ '[6-9]' then
    v_variantes := v_variantes || (substr(v_numero, 1, 2) || '9' || substr(v_numero, 3));
  end if;

  select id into v_contato from public.contatos
  where empresa_id = v_eu.empresa_id and ddi = v_ddi and numero_telefone = any (v_variantes)
  order by (numero_telefone = v_numero) desc
  limit 1;

  if v_contato is null then
    insert into public.contatos (empresa_id, nome, ddi, numero_telefone)
    values (v_eu.empresa_id, '+' || v_ddi || ' ' || v_numero, v_ddi, v_numero)
    on conflict (empresa_id, ddi, numero_telefone) do nothing
    returning id into v_contato;
    if v_contato is null then  -- corrida: outro atendente criou no mesmo instante
      select id into v_contato from public.contatos
      where empresa_id = v_eu.empresa_id and ddi = v_ddi and numero_telefone = v_numero;
    end if;
  end if;

  select * into v_at from public.atendimentos
  where contato_id = v_contato and canal_id = p_canal_id and status in ('pendente', 'ativo')
  for update;

  if found then
    v_existente := true;
    if v_at.status = 'pendente' then
      update public.atendimentos
      set usuario_id = v_eu.id, status = 'ativo',
          departamento_id = coalesce(p_departamento_id, departamento_id)
      where id = v_at.id;
      perform privado.fn_registrar_sistema(v_at.id, v_eu.nome || ' assumiu o atendimento');
    elsif v_at.usuario_id is distinct from v_eu.id then
      raise exception 'Este contato já está em atendimento (%) com outro atendente neste canal.', v_at.codigo_ticket
        using errcode = '23505';
    end if;
  else
    begin
      insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, usuario_id, status)
      values (v_eu.empresa_id, v_contato, p_canal_id, p_departamento_id, v_eu.id, 'ativo')
      returning * into v_at;
    exception when unique_violation then
      raise exception 'Outro atendente abriu um atendimento para este contato agora mesmo. Tente novamente.'
        using errcode = '23505';
    end;
    perform privado.fn_registrar_sistema(v_at.id, 'Atendimento iniciado por ' || v_eu.nome);
  end if;

  -- Mensagem inicial (modelo aprovado): "pendente" → o backend envia pela Cloud API
  perform privado.fn_inserir_modelo(v_at.id, p_modelo_id, p_parametros, v_eu);

  return jsonb_build_object('id', v_at.id, 'codigo', v_at.codigo_ticket, 'existente', v_existente);
end $$;

-- Helper interno: envia uma mensagem automática ("Automático") com as variáveis preenchidas.
-- Só com a janela de 24 h aberta (fora dela a Meta recusaria o texto livre). Texto vazio = desligada.
-- Variáveis: {{cliente}} (primeiro nome), {{atendente}} (codinome de p_eu), {{protocolo}}, {{equipe}}.
create or replace function privado.fn_enviar_automatica(p_atendimento_id uuid, p_texto text, p_eu public.usuarios,
  p_equipe text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_at      public.atendimentos;
  v_cliente text;
  v_texto   text := btrim(coalesce(p_texto, ''));
begin
  if v_texto = '' then return false; end if;
  select * into v_at from public.atendimentos where id = p_atendimento_id;
  if not found or v_at.ultima_msg_cliente_em is null or v_at.ultima_msg_cliente_em < now() - interval '24 hours' then
    return false;
  end if;
  select nome into v_cliente from public.contatos where id = v_at.contato_id;
  v_cliente := case when v_cliente ~ '^[+0-9 ()-]+$' then '' else split_part(btrim(v_cliente), ' ', 1) end;
  v_texto := replace(v_texto, '{{cliente}}', v_cliente);
  v_texto := replace(v_texto, '{{atendente}}', coalesce(nullif(btrim((p_eu).codinome), ''), (p_eu).nome, ''));
  v_texto := replace(v_texto, '{{protocolo}}', coalesce(v_at.codigo_ticket, ''));
  v_texto := replace(v_texto, '{{equipe}}', coalesce(p_equipe,
    (select nome from public.departamentos where id = v_at.departamento_id), 'atendimento'));
  v_texto := btrim(regexp_replace(v_texto, '\s+([,.!?])', '\1', 'g'));
  insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura)
  values (p_atendimento_id, 'atendente', 'Automático', (p_eu).id, left(v_texto, 4096), 'pendente');
  return true;
end $$;

-- Helper interno: saudação automática ao assumir (só com a janela de 24 h aberta)
create or replace function privado.fn_enviar_saudacao(p_atendimento_id uuid, p_eu public.usuarios)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_texto   text;
  v_at      public.atendimentos;
  v_cliente text;
begin
  select saudacao_automatica into v_texto from public.empresas where id = p_eu.empresa_id;
  perform privado.fn_enviar_automatica(p_atendimento_id, v_texto, p_eu);
end $$;

-- 5.2 Assumir da fila (atômico: dois atendentes nunca assumem o mesmo ticket)
create or replace function public.assumir_atendimento(p_atendimento_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if not privado.fn_pode_ver_atendimento(p_atendimento_id) then
    raise exception 'Atendimento não encontrado.' using errcode = '42501';
  end if;
  update public.atendimentos set usuario_id = v_eu.id, status = 'ativo'
  where id = p_atendimento_id and status = 'pendente';
  if not found then
    raise exception 'Outro atendente assumiu este atendimento antes de você.' using errcode = '40001';
  end if;
  perform privado.fn_registrar_sistema(p_atendimento_id, v_eu.nome || ' assumiu o atendimento');
  perform privado.fn_enviar_saudacao(p_atendimento_id, v_eu);
end $$;

-- 5.3 Transferir para departamento e/ou atendente
drop function if exists public.transferir_atendimento(uuid, uuid, uuid);
create or replace function public.transferir_atendimento(
  p_atendimento_id uuid, p_departamento_id uuid, p_usuario_id uuid, p_motivo text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  v_eu      public.usuarios := privado.fn_exigir_usuario();
  v_at      public.atendimentos;
  v_dep     text;
  v_destino text;
begin
  select * into v_at from public.atendimentos where id = p_atendimento_id for update;
  if not found or not privado.fn_pode_ver_atendimento(p_atendimento_id) then
    raise exception 'Atendimento não encontrado.' using errcode = '42501';
  end if;
  if v_at.status = 'encerrado' then
    raise exception 'Reabra o atendimento antes de transferir.' using errcode = '22023';
  end if;
  if v_at.status = 'ativo' and v_at.usuario_id is distinct from v_eu.id and not privado.fn_is_gestor() then
    raise exception 'Apenas o responsável ou um gestor pode transferir este atendimento.' using errcode = '42501';
  end if;

  if p_departamento_id is not null then
    select nome into v_dep from public.departamentos
    where id = p_departamento_id and empresa_id = v_at.empresa_id;
    if not found then raise exception 'Equipe inválida.' using errcode = '22023'; end if;
  end if;

  if p_usuario_id is not null then
    select nome into v_destino from public.usuarios
    where id = p_usuario_id and empresa_id = v_at.empresa_id and ativo;
    if not found then raise exception 'Atendente de destino inválido.' using errcode = '22023'; end if;
  end if;

  if char_length(coalesce(p_motivo, '')) > 300 then
    raise exception 'Motivo muito longo (máx. 300 caracteres).' using errcode = '22023';
  end if;
  perform privado.fn_registrar_sistema(p_atendimento_id,
    v_eu.nome || ' transferiu para ' || coalesce(v_dep, 'Fila geral') || coalesce(' → ' || v_destino, '')
    || coalesce(' · Motivo: ' || nullif(btrim(p_motivo), ''), ''));

  update public.atendimentos
  set departamento_id = p_departamento_id,
      usuario_id      = p_usuario_id,
      status          = case when p_usuario_id is null then 'pendente' else 'ativo' end::public.status_atendimento
  where id = p_atendimento_id;
  -- Aviso ao paciente quando muda a equipe ou o atendente
  if p_departamento_id is distinct from v_at.departamento_id or p_usuario_id is distinct from v_at.usuario_id then
    perform privado.fn_enviar_automatica(p_atendimento_id,
      (select mensagem_transferencia from public.empresas where id = v_at.empresa_id), v_eu, coalesce(v_dep, 'atendimento'));
  end if;
end $$;

-- 5.4 Encerrar
drop function if exists public.encerrar_atendimento(uuid);
create or replace function public.encerrar_atendimento(p_atendimento_id uuid, p_motivo_id uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_at public.atendimentos; v_motivo text;
        v_pesquisa boolean := true; v_emp public.empresas;
begin
  select * into v_at from public.atendimentos
  where id = p_atendimento_id and empresa_id = v_eu.empresa_id for update;
  if not found or v_at.status <> 'ativo'
     or (v_at.usuario_id is distinct from v_eu.id and not privado.fn_is_gestor()) then
    raise exception 'Você não pode encerrar este atendimento.' using errcode = '42501';
  end if;
  -- Tabulação: se a empresa tem motivos de encerramento, um deles é obrigatório
  if p_motivo_id is not null then
    select nome, pesquisa_nps into v_motivo, v_pesquisa from public.motivos
    where id = p_motivo_id and empresa_id = v_eu.empresa_id and tipo = 'encerramento' and ativo;
    if not found then raise exception 'Motivo de encerramento inválido.' using errcode = '22023'; end if;
  elsif exists (select 1 from public.motivos where empresa_id = v_eu.empresa_id and tipo = 'encerramento' and ativo) then
    raise exception 'Escolha o motivo do encerramento (tabulação).' using errcode = '22023';
  end if;
  perform privado.fn_registrar_sistema(p_atendimento_id,
    'Atendimento encerrado por ' || v_eu.nome || coalesce(' · Motivo: ' || v_motivo, ''));
  -- Mensagem de encerramento (antes de fechar, para sair na ordem certa: despedida e depois a pesquisa)
  select * into v_emp from public.empresas where id = v_eu.empresa_id;
  perform privado.fn_enviar_automatica(p_atendimento_id, v_emp.mensagem_encerramento, v_eu);
  update public.atendimentos set status = 'encerrado', motivo_encerramento_id = p_motivo_id where id = p_atendimento_id;

  -- Pesquisa de satisfação: empresa com NPS ligado, motivo que pede pesquisa e janela de 24 h aberta
  if v_emp.nps_ativo and v_pesquisa and v_at.ultima_msg_cliente_em > now() - interval '24 hours'
     and not exists (select 1 from public.contatos c where c.id = v_at.contato_id and c.opt_out_em is not null) then
    insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
    values (p_atendimento_id, 'atendente', 'Automático', v_emp.nps_pergunta, 'pendente');
    update public.atendimentos set nps_status = 'aguardando', nps_enviado_em = now() where id = p_atendimento_id;
  end if;
end $$;

-- 5.5 Reabrir (volta para quem reabriu)
create or replace function public.reabrir_atendimento(p_atendimento_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_at public.atendimentos;
begin
  select * into v_at from public.atendimentos
  where id = p_atendimento_id and empresa_id = v_eu.empresa_id for update;
  if not found or v_at.status <> 'encerrado'
     or (v_at.usuario_id is distinct from v_eu.id and not privado.fn_is_gestor()) then
    raise exception 'Você não pode reabrir este atendimento.' using errcode = '42501';
  end if;
  begin
    update public.atendimentos set status = 'ativo', usuario_id = v_eu.id where id = p_atendimento_id;
  exception when unique_violation then
    raise exception 'Já existe outro atendimento aberto para este contato neste canal.' using errcode = '23505';
  end;
  perform privado.fn_registrar_sistema(p_atendimento_id, 'Atendimento reaberto por ' || v_eu.nome);
end $$;

-- 5.6 Marcar como lido — só o responsável (espiar a fila não zera o contador)
create or replace function public.marcar_como_lido(p_atendimento_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  update public.atendimentos set nao_lidas = 0
  where id = p_atendimento_id and usuario_id = v_eu.id and status = 'ativo' and nao_lidas > 0;
  if found then
    update public.mensagens set status_leitura = 'lida'
    where atendimento_id = p_atendimento_id and remetente_tipo = 'cliente' and status_leitura <> 'lida';
    -- Ticks azuis para o cliente (se a empresa mostra a leitura)
    if (select confirmar_leitura from public.empresas where id = v_eu.empresa_id) then
      perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'lido', 'atendimento_id', p_atendimento_id));
    end if;
  end if;
end $$;

-- 5.6b "Digitando…" para o cliente (no máximo 1 aviso a cada 20 s; só quem pode responder, com a janela aberta)
create or replace function public.sinalizar_digitando(p_atendimento_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if not privado.fn_pode_responder(p_atendimento_id) then return; end if;
  if not (select confirmar_leitura from public.empresas where id = v_eu.empresa_id) then return; end if;
  update public.atendimentos set digitando_em = now()
   where id = p_atendimento_id and status = 'ativo'
     and ultima_msg_cliente_em > now() - interval '24 hours'
     and (digitando_em is null or digitando_em < now() - interval '20 seconds');
  if found then
    perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'digitando', 'atendimento_id', p_atendimento_id));
  end if;
end $$;

-- 5.6c Reagir a uma mensagem com um emoji (null tira a reação). Vai ao cliente como no WhatsApp.
create or replace function public.reagir_mensagem(p_mensagem_id uuid, p_emoji text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_eu public.usuarios := privado.fn_exigir_usuario();
  v_m  public.mensagens;
  v_at public.atendimentos;
  v_emoji text := nullif(btrim(coalesce(p_emoji, '')), '');
begin
  select * into v_m from public.mensagens where id = p_mensagem_id and empresa_id = v_eu.empresa_id;
  if not found then raise exception 'Mensagem não encontrada.' using errcode = '22023'; end if;
  if not privado.fn_pode_responder(v_m.atendimento_id) then
    raise exception 'Assuma o atendimento para reagir.' using errcode = '42501';
  end if;
  if v_m.wa_message_id is null or v_m.remetente_tipo = 'sistema' then
    raise exception 'Esta mensagem ainda não chegou ao WhatsApp do cliente.' using errcode = '22023';
  end if;
  if v_emoji is not null and (char_length(v_emoji) > 16 or v_emoji ~ '[[:alnum:][:space:]]') then
    raise exception 'Reação inválida: use um emoji.' using errcode = '22023';
  end if;
  select * into v_at from public.atendimentos where id = v_m.atendimento_id;
  if v_at.ultima_msg_cliente_em is null or v_at.ultima_msg_cliente_em < now() - interval '24 hours' then
    raise exception 'A janela de 24 h está fechada: não é possível reagir.' using errcode = '55000';
  end if;
  update public.mensagens set reacao_equipe = v_emoji where id = v_m.id;
  perform privado.fn_avisar_backend(jsonb_build_object('tipo', 'reacao', 'mensagem_id', v_m.id));
end $$;

-- 5.7 Convidar alguém para a empresa (admin). Devolve o token UMA vez.
create or replace function public.criar_convite(p_email text, p_funcao public.funcao_usuario default 'atendente')
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_eu    public.usuarios := privado.fn_exigir_usuario();
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores podem convidar pessoas.' using errcode = '42501';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'E-mail inválido.' using errcode = '22023';
  end if;
  if exists (select 1 from public.usuarios where email = v_email) then
    raise exception 'Este e-mail já possui uma conta no LigaZap.' using errcode = '23505';
  end if;

  delete from public.convites where empresa_id = v_eu.empresa_id and email = v_email and usado_em is null;
  -- Licenças: quem já está ativo + convites ainda válidos não podem passar do contratado
  if (select licencas from public.empresas where id = v_eu.empresa_id) is not null
     and privado.fn_licencas_em_uso(v_eu.empresa_id)
         + (select count(*) from public.convites where empresa_id = v_eu.empresa_id and usado_em is null and expira_em > now())
         >= (select licencas from public.empresas where id = v_eu.empresa_id) then
    raise exception 'Todas as licenças estão em uso ou reservadas por convites pendentes. Revogue um convite, desative alguém ou fale com o fornecedor para contratar mais atendentes.'
      using errcode = '23514', hint = 'LIGAZAP_SEM_LICENCA';
  end if;
  insert into public.convites (empresa_id, email, funcao, token_hash, criado_por)
  values (v_eu.empresa_id, v_email, coalesce(p_funcao, 'atendente'),
          encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), v_eu.id);
  return v_token;
end $$;

-- 5.8 Gravar/trocar o token da Meta de um canal (admin). O token nunca volta ao front.
create or replace function public.definir_token_canal(p_canal_id uuid, p_token text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_segredo uuid;
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores podem configurar canais.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.canais where id = p_canal_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Canal inválido.' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_token, ''))) < 20 then
    raise exception 'Token inválido.' using errcode = '22023';
  end if;
  -- O token vai CRIPTOGRAFADO para o Vault; a tabela guarda só o id do segredo
  select token_vault_id into v_segredo from public.canais_segredos where canal_id = p_canal_id;
  if v_segredo is null then
    v_segredo := vault.create_secret(btrim(p_token), 'ligazap_token_canal_' || p_canal_id::text, 'Token da Meta do canal');
  else
    perform vault.update_secret(v_segredo, btrim(p_token));
  end if;
  insert into public.canais_segredos (canal_id, token_vault_id, token_meta) values (p_canal_id, v_segredo, null)
  on conflict (canal_id) do update set token_vault_id = excluded.token_vault_id, token_meta = null, atualizado_em = now();
  -- Histórico: registra só que o token mudou (nunca o valor)
  insert into public.config_registros (empresa_id, usuario_id, usuario_nome, secao, acao, item, alteracoes)
  select v_eu.empresa_id, v_eu.id, v_eu.nome, 'canais', 'alterou', c.nome,
         '{"token": {"de": "•••", "para": "novo token"}}'::jsonb
  from public.canais c where c.id = p_canal_id;
end $$;

-- 5.8b Situação do token de cada canal (admin): só diz SE existe e quando mudou, nunca o valor
create or replace function public.situacao_tokens_canais()
returns table (canal_id uuid, token_atualizado_em timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores podem ver a configuração dos canais.' using errcode = '42501';
  end if;
  return query
    select s.canal_id, s.atualizado_em
    from public.canais_segredos s join public.canais c on c.id = s.canal_id
    where c.empresa_id = v_eu.empresa_id;
end $$;

-- Token do canal para o BACKEND (service_role): lê do Vault. Ninguém mais executa.
create or replace function public.token_canal(p_canal_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select d.decrypted_secret from vault.decrypted_secrets d where d.id = s.token_vault_id),
    s.token_meta)  -- legado, até a migração rodar
  from public.canais_segredos s where s.canal_id = p_canal_id
$$;

-- Migração: tokens antigos (texto puro) vão para o Vault e saem da tabela
do $$
declare r record; v_id uuid;
begin
  for r in select canal_id, token_meta from public.canais_segredos where token_meta is not null and token_vault_id is null loop
    v_id := vault.create_secret(r.token_meta, 'ligazap_token_canal_' || r.canal_id::text, 'Token da Meta do canal');
    update public.canais_segredos set token_vault_id = v_id, token_meta = null where canal_id = r.canal_id;
  end loop;
end $$;

-- 5.9 Presença: batimento a cada minuto enquanto o painel está aberto
create or replace function public.registrar_presenca()
returns void language sql security definer set search_path = '' as $$
  -- Tabela própria, FORA do Realtime: o batimento de cada pessoa não vira evento para a equipe inteira
  insert into public.presencas (usuario_id, empresa_id, visto_em)
  select u.id, u.empresa_id, now() from public.usuarios u where u.id = privado.fn_usuario_atual_id()
  on conflict (usuario_id) do update set visto_em = excluded.visto_em;
$$;

-- 5.10 O próprio atendente liga/desliga o recebimento da fila de uma equipe sua
create or replace function public.definir_recebimento_equipe(p_departamento_id uuid, p_recebendo boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  update public.usuario_departamentos set recebendo = coalesce(p_recebendo, true)
  where usuario_id = v_eu.id and departamento_id = p_departamento_id;
  if not found then
    raise exception 'Você não faz parte desta equipe.' using errcode = '42501';
  end if;
end $$;

-- 5.12 Pausa com motivo (p_motivo_id nulo = voltar a ficar disponível)
create or replace function privado.fn_definir_pausa(p_usuario_id uuid, p_motivo_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_eu    public.usuarios;
  v_m      public.motivos;
  v_esc    public.pausas_escala;
  v_local  timestamp;
  v_agora  time;
  v_limite int;
begin
  select * into v_eu from public.usuarios where id = p_usuario_id and ativo;
  if not found then raise exception 'Usuário inválido.' using errcode = '42501'; end if;
  -- Fecha a pausa em aberto (voltar ou trocar de pausa)
  update public.pausas_registro set fim = now() where usuario_id = v_eu.id and fim is null;
  if p_motivo_id is null then
    update public.usuarios set status_online = true, pausa_motivo = null, pausa_desde = null,
           pausa_motivo_id = null, pausa_limite_min = null where id = v_eu.id;
    return;
  end if;
  if not (select pausas_ativas from public.empresas where id = v_eu.empresa_id) then
    raise exception 'As pausas estão desativadas nesta empresa. O alerta apenas informa o horário da sua pausa.' using errcode = '22023';
  end if;
  select * into v_m from public.motivos
  where id = p_motivo_id and empresa_id = v_eu.empresa_id and tipo = 'pausa' and ativo;
  if not found then raise exception 'Motivo de pausa inválido.' using errcode = '22023'; end if;
  v_local := now() at time zone (select fuso from public.empresas where id = v_eu.empresa_id);
  v_agora := v_local::time;
  v_limite := v_m.duracao_max_min;

  -- Escala do atendente: pode iniciar de 10 min antes do horário até o fim da pausa escalada
  if exists (select 1 from public.pausas_escala where usuario_id = v_eu.id and motivo_id = v_m.id) then
    select e.* into v_esc from public.pausas_escala e
     where e.usuario_id = v_eu.id and e.motivo_id = v_m.id
       -- Ocorrência de hoje ou de ontem (pausa de plantão que cruza a meia-noite), em data e hora completas
       and exists (select 1 from (values (0), (1)) d(k)
                   where extract(isodow from (v_local::date - d.k))::smallint = any (e.dias)
                     and v_local >= (v_local::date - d.k) + e.horario - interval '10 minutes'
                     and v_local <= (v_local::date - d.k) + e.horario
                                    + make_interval(mins => coalesce(e.duracao_min, v_m.duracao_max_min, 60)))
     order by e.horario limit 1;
    if v_esc.id is null then
      raise exception 'Sua pausa "%" está escalada para %. Ela pode ser iniciada a partir de 10 minutos antes.', v_m.nome,
        (select string_agg(to_char(e.horario, 'HH24:MI'), ', ' order by e.horario) from public.pausas_escala e
          where e.usuario_id = v_eu.id and e.motivo_id = v_m.id and extract(isodow from v_local)::smallint = any (e.dias))
        using errcode = '22023';
    end if;
    v_limite := coalesce(v_esc.duracao_min, v_m.duracao_max_min);
  elsif v_m.horario_inicio is not null and v_m.horario_fim is not null then
    if not (case when v_m.horario_inicio <= v_m.horario_fim
                 then v_agora between v_m.horario_inicio and v_m.horario_fim
                 else v_agora >= v_m.horario_inicio or v_agora <= v_m.horario_fim end) then
      raise exception 'A pausa "%" só pode ser usada das % às %.', v_m.nome,
        to_char(v_m.horario_inicio, 'HH24:MI'), to_char(v_m.horario_fim, 'HH24:MI') using errcode = '22023';
    end if;
  end if;
  insert into public.pausas_registro (empresa_id, usuario_id, motivo_id, motivo_nome, limite_min)
  values (v_eu.empresa_id, v_eu.id, v_m.id, v_m.nome, v_limite);
  update public.usuarios set status_online = false, pausa_motivo = v_m.nome, pausa_desde = now(),
         pausa_motivo_id = v_m.id, pausa_limite_min = v_limite where id = v_eu.id;
end $$;

-- O próprio atendente inicia (motivo) ou encerra (nulo) a pausa pelo painel
create or replace function public.definir_pausa(p_motivo_id uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  perform privado.fn_definir_pausa(v_eu.id, p_motivo_id);
end $$;

-- 5.13 Variáveis do atendimento: quem enxerga o ticket preenche (vazio apaga)
create or replace function public.definir_variavel(p_atendimento_id uuid, p_campo_id uuid, p_valor text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_valor text := btrim(coalesce(p_valor, ''));
begin
  if not privado.fn_pode_ver_atendimento(p_atendimento_id) then
    raise exception 'Atendimento não encontrado.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.campos_personalizados where id = p_campo_id and empresa_id = v_eu.empresa_id and ativo) then
    raise exception 'Variável inválida.' using errcode = '22023';
  end if;
  if char_length(v_valor) > 500 then raise exception 'Valor muito longo (máx. 500).' using errcode = '22023'; end if;
  update public.atendimentos
  set variaveis = case when v_valor = '' then variaveis - p_campo_id::text
                       else variaveis || jsonb_build_object(p_campo_id::text, v_valor) end
  where id = p_atendimento_id;
end $$;

-- 5.11 Janela de 24 h de um número neste canal (para o "Iniciar conversa").
--      Devolve só o horário da última mensagem do cliente, dentro da própria empresa.
create or replace function public.janela_contato(p_ddi text, p_numero text, p_canal_id uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
  select max(a.ultima_msg_cliente_em)
  from public.atendimentos a
  join public.contatos c on c.id = a.contato_id
  where a.empresa_id = privado.fn_empresa_atual()
    and c.ddi = regexp_replace(coalesce(p_ddi, ''), '\D', '', 'g')
    and c.numero_telefone = regexp_replace(coalesce(p_numero, ''), '\D', '', 'g')
    and a.canal_id = p_canal_id
$$;

-- 5.13 LGPD -------------------------------------------------------------------
create or replace function privado.fn_registrar_lgpd(p_empresa uuid, p_acao text, p_contato uuid, p_detalhe jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_id uuid := privado.fn_usuario_atual_id();
begin
  -- Empresa sendo excluída (fornecedor_excluir_empresa): o registro sumiria junto e quebraria a FK
  if current_setting('ligazap.excluindo_empresa', true) = p_empresa::text then return; end if;
  insert into public.registros_lgpd (empresa_id, usuario_id, usuario_nome, acao, contato_id, detalhe)
  values (p_empresa, v_id, (select nome from public.usuarios where id = v_id), p_acao, p_contato, coalesce(p_detalhe, '{}'));
end $$;

-- Mensagem apagada ou sem a mídia: o arquivo entra na fila de remoção do Storage
create or replace function privado.fn_mensagem_midia_remover()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.midia_caminho is not null and (tg_op = 'DELETE' or new.midia_caminho is distinct from old.midia_caminho)
     -- Arquivo compartilhado (agendamento para vários contatos): só sai quando ninguém mais usa
     and not exists (select 1 from public.mensagens m where m.midia_caminho = old.midia_caminho)
     and not exists (select 1 from public.agendamentos a where a.midia_caminho = old.midia_caminho and a.status = 'agendado') then
    insert into public.midias_remover (caminho, empresa_id) values (old.midia_caminho, old.empresa_id)
    on conflict (caminho) do nothing;
  end if;
  return null;
end $$;

drop trigger if exists trg_mensagens_midia_remover on public.mensagens;
create trigger trg_mensagens_midia_remover
  after update of midia_caminho or delete on public.mensagens
  for each row execute function privado.fn_mensagem_midia_remover();

-- Exclusão de contato (pelo painel, só gestores pela RLS) fica registrada
create or replace function privado.fn_contato_excluido()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if privado.fn_usuario_atual_id() is not null then
    perform privado.fn_registrar_lgpd(old.empresa_id, 'excluir_contato', old.id,
      jsonb_build_object('nome_iniciais', left(old.nome, 1) || '.', 'final_telefone', right(old.numero_telefone, 4)));
  end if;
  return null;
end $$;

drop trigger if exists trg_contatos_excluido on public.contatos;
create trigger trg_contatos_excluido
  after delete on public.contatos
  for each row execute function privado.fn_contato_excluido();

-- Apaga o conteúdo das mensagens de um conjunto de atendimentos (mantém datas e números para relatórios)
create or replace function privado.fn_limpar_conteudo_atendimentos(p_ids uuid[])
returns int language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  update public.mensagens
     set conteudo = '[conteúdo removido (LGPD)]', midia_caminho = null, midia_nome = null,
         midia_mime = null, midia_tamanho = null, modelo_parametros = null,
         remetente_nome = case when remetente_tipo = 'cliente' then 'Titular' else remetente_nome end
   where atendimento_id = any(p_ids);
  get diagnostics v_n = row_count;
  update public.anotacoes set texto = '[anotação removida (LGPD)]' where atendimento_id = any(p_ids);
  update public.atendimentos
     set ultima_mensagem = '[conteúdo removido]', variaveis = '{}'::jsonb, dados_removidos_em = now()
   where id = any(p_ids);
  return v_n;
end $$;

-- Exportar tudo o que a empresa guarda de um contato (direito de acesso do titular). Só admin.
create or replace function public.exportar_dados_contato(p_contato_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_eu public.usuarios := privado.fn_exigir_usuario();
  v_c  public.contatos;
  v_res jsonb;
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores podem exportar dados pessoais.' using errcode = '42501';
  end if;
  select * into v_c from public.contatos where id = p_contato_id and empresa_id = v_eu.empresa_id;
  if not found then raise exception 'Contato não encontrado.' using errcode = '22023'; end if;

  select jsonb_build_object(
    'gerado_em', now(),
    'empresa', (select nome from public.empresas where id = v_eu.empresa_id),
    'contato', jsonb_build_object('nome', v_c.nome, 'ddi', v_c.ddi, 'telefone', v_c.numero_telefone,
                                  'email', v_c.email, 'observacoes', v_c.observacoes, 'criado_em', v_c.criado_em),
    'etiquetas', (select coalesce(jsonb_agg(e.nome order by e.nome), '[]') from public.contato_etiquetas ce
                  join public.etiquetas e on e.id = ce.etiqueta_id where ce.contato_id = v_c.id),
    'grupos', (select coalesce(jsonb_agg(g.nome order by g.nome), '[]') from public.grupo_contato_membros m
               join public.grupos_contatos g on g.id = m.grupo_id where m.contato_id = v_c.id),
    'consultas', (select coalesce(jsonb_agg(jsonb_build_object(
        'codigo', c.codigo, 'inicio', c.inicio, 'situacao', c.status, 'paciente', c.paciente_nome,
        'nascimento', c.paciente_nascimento, 'observacao', c.observacao,
        'profissional', (select nome from public.profissionais where id = c.profissional_id),
        'especialidade', (select nome from public.especialidades where id = c.especialidade_id)) order by c.inicio), '[]')
      from public.consultas c where c.contato_id = v_c.id),
    'pedidos_agendamento', (select coalesce(jsonb_agg(jsonb_build_object(
        'protocolo', x.codigo, 'criado_em', x.criado_em, 'situacao', x.status, 'paciente', x.paciente_nome,
        'nascimento', x.paciente_nascimento, 'preferencia_dia', x.preferencia_dia, 'preferencia_periodo', x.preferencia_periodo,
        'resposta', x.resposta,
        'especialidade', (select nome from public.especialidades where id = x.especialidade_id)) order by x.criado_em), '[]')
      from public.solicitacoes_agendamento x where x.contato_id = v_c.id),
    'atendimentos', (select coalesce(jsonb_agg(jsonb_build_object(
        'protocolo', a.codigo_ticket, 'status', a.status, 'aberto_em', a.criado_em, 'encerrado_em', a.encerrado_em,
        'equipe', (select nome from public.departamentos where id = a.departamento_id),
        'variaveis', a.variaveis, 'avaliacao_nps', a.nps_nota,
        'mensagens', (select coalesce(jsonb_agg(jsonb_build_object(
            'em', m.enviado_em, 'de', case m.remetente_tipo when 'cliente' then 'titular' else m.remetente_tipo::text end,
            'texto', m.conteudo, 'arquivo', m.midia_nome) order by m.enviado_em), '[]')
          from public.mensagens m where m.atendimento_id = a.id and m.remetente_tipo <> 'sistema')
      ) order by a.criado_em), '[]') from public.atendimentos a where a.contato_id = v_c.id)
  ) into v_res;

  perform privado.fn_registrar_lgpd(v_eu.empresa_id, 'exportar_contato', v_c.id, '{}');
  return v_res;
end $$;

-- Anonimizar um contato (direito de eliminação): some com nome, telefone, e-mail, textos e arquivos;
-- ficam só datas e números (relatórios). Só admin; exige os atendimentos encerrados.
create or replace function public.anonimizar_contato(p_contato_id uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare
  v_eu  public.usuarios := privado.fn_exigir_usuario();
  v_c   public.contatos;
  v_ids uuid[];
  v_n   int;
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores podem anonimizar dados pessoais.' using errcode = '42501';
  end if;
  select * into v_c from public.contatos where id = p_contato_id and empresa_id = v_eu.empresa_id for update;
  if not found then raise exception 'Contato não encontrado.' using errcode = '22023'; end if;
  -- Atendimentos em andamento são encerrados sem mensagem ao paciente; envios agendados para ele, cancelados
  update public.atendimentos set status = 'encerrado' where contato_id = v_c.id and status <> 'encerrado';
  update public.agendamento_destinos set status = 'cancelado', processado_em = now(), detalhe = 'Contato anonimizado (LGPD)'
   where contato_id = v_c.id and status = 'pendente';
  -- Consultas: as futuras são canceladas; o nome e a data de nascimento somem de todas
  update public.consultas set status = 'cancelada', status_em = now(), cancelamento_motivo = 'Contato anonimizado (LGPD)'
   where contato_id = v_c.id and status in ('agendada', 'confirmada');
  update public.consultas set paciente_nome = 'Titular anonimizado', paciente_nascimento = null, paciente_cpf = null, observacao = null
   where contato_id = v_c.id;
  update public.solicitacoes_agendamento set status = 'cancelada', atendido_em = coalesce(atendido_em, now())
   where contato_id = v_c.id and status = 'pendente';
  update public.solicitacoes_agendamento set paciente_nome = 'Titular anonimizado', paciente_nascimento = null, paciente_cpf = null,
         resposta = null
   where contato_id = v_c.id;

  select coalesce(array_agg(id), '{}') into v_ids from public.atendimentos where contato_id = v_c.id;
  v_n := privado.fn_limpar_conteudo_atendimentos(v_ids);
  delete from public.contato_etiquetas where contato_id = v_c.id;
  delete from public.grupo_contato_membros where contato_id = v_c.id;
  delete from public.contato_vinculos where v_c.id in (contato_id, vinculado_id);
  -- Telefone aleatório que não é número de verdade (DDI 0): se a pessoa escrever de novo, vira um contato novo
  update public.contatos
     set nome = 'Titular anonimizado', ddi = '0',
         numero_telefone = lpad((floor(random() * 1e14))::bigint::text, 14, '0'),
         email = null, observacoes = null, anonimizado_em = now()
   where id = v_c.id;

  perform privado.fn_registrar_lgpd(v_eu.empresa_id, 'anonimizar_contato', v_c.id,
    jsonb_build_object('atendimentos', coalesce(array_length(v_ids, 1), 0), 'mensagens', v_n));
  return v_n;
end $$;

-- Contatos anonimizados antes da marca anonimizado_em: marca e encerra o que ficou aberto (idempotente)
update public.contatos set anonimizado_em = coalesce(atualizado_em, now())
 where anonimizado_em is null and ddi = '0' and nome = 'Titular anonimizado';
update public.atendimentos a set status = 'encerrado'
  from public.contatos c
 where c.id = a.contato_id and c.anonimizado_em is not null and a.status <> 'encerrado';

-- Prazo de guarda: limpa o conteúdo de atendimentos encerrados há mais de N dias (pg_cron, diário)
create or replace function privado.fn_aplicar_prazo_guarda()
returns void language plpgsql security definer set search_path = '' as $$
declare
  e   record;
  v_ids uuid[];
  v_n int;
begin
  for e in select id, retencao_dias from public.empresas where retencao_dias is not null loop
    select coalesce(array_agg(id), '{}') into v_ids from (
      select id from public.atendimentos
       where empresa_id = e.id and status = 'encerrado' and dados_removidos_em is null
         and encerrado_em < now() - make_interval(days => e.retencao_dias)
       limit 2000) x;
    if array_length(v_ids, 1) > 0 then
      v_n := privado.fn_limpar_conteudo_atendimentos(v_ids);
      insert into public.registros_lgpd (empresa_id, acao, detalhe)
      values (e.id, 'prazo_de_guarda', jsonb_build_object('dias', e.retencao_dias, 'atendimentos', array_length(v_ids, 1), 'mensagens', v_n));
    end if;
  end loop;
  -- Histórico de alterações das configurações: guarda 1 ano
  delete from public.config_registros where criado_em < now() - interval '1 year';
  -- Métricas do assistente (sem dados de paciente): 2 anos. Pedidos de agendamento respondidos: 1 ano.
  delete from public.assistente_eventos where criado_em < now() - interval '2 years';
  -- Diário do conector de API: 30 dias
  delete from public.integracao_registros where criado_em < now() - interval '30 days';
  delete from public.integracao_eventos_recebidos where recebido_em < now() - interval '30 days';
  delete from public.integracao_lembretes_dia where enviado_em < now() - interval '30 days';
  delete from public.integracao_ofertas where enviado_em < now() - interval '30 days';
  delete from public.integracao_avisos where enviado_em < now() - interval '30 days';
  delete from public.integracao_pedidos_conversa where criado_em < now() - interval '30 days';
  delete from public.solicitacoes_agendamento where status <> 'pendente' and coalesce(atendido_em, criado_em) < now() - interval '1 year';
end $$;

-- Favoritas: o dono é sempre quem está logado (a função só existe a partir daqui)
alter table public.mensagens_favoritas alter column usuario_id set default privado.fn_usuario_atual_id();
alter table public.lembretes alter column usuario_id set default privado.fn_usuario_atual_id();

-- 5.14 Mensagens agendadas ----------------------------------------------------
-- Primeiro nome do contato para {{nome}} (nome que é só telefone vira vazio)
create or replace function privado.fn_primeiro_nome(p_nome text)
returns text language sql immutable set search_path = '' as $$
  select case when coalesce(p_nome, '') ~ '^[+0-9 ()-]*$' then '' else split_part(btrim(p_nome), ' ', 1) end
$$;

-- Validação comum de criar e editar (erros em português, para o painel mostrar)
create or replace function privado.fn_validar_agendamento(
  v_eu public.usuarios, p_enviar_em timestamptz, p_canal_id uuid, p_departamento_id uuid, v_ids uuid[],
  v_texto text, p_modelo_id uuid, p_parametros text[], p_repetir text, p_repetir_ate date, p_por_minuto int,
  p_midia_caminho text, p_midia_mime text
) returns void language plpgsql stable security definer set search_path = '' as $$
declare
  v_n      int := coalesce(array_length(v_ids, 1), 0);
  v_modelo public.modelos_mensagem;
  v_fuso   text := (select fuso from public.empresas where id = v_eu.empresa_id);
begin
  if v_n = 0 then raise exception 'Escolha pelo menos um contato.' using errcode = '22023'; end if;
  if v_n > 500 then raise exception 'Agende para no máximo 500 contatos por vez.' using errcode = '22023'; end if;
  if v_n > 1 and not privado.fn_tem_permissao('agendar_em_massa') then
    raise exception 'Apenas administradores, gestores e supervisores agendam para vários contatos.' using errcode = '42501';
  end if;
  if p_enviar_em is null or p_enviar_em < now() - interval '1 minute' then
    raise exception 'Escolha uma data e hora no futuro.' using errcode = '22023';
  end if;
  if p_enviar_em > now() + interval '90 days' then
    raise exception 'Agende para no máximo 90 dias à frente.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.canais where id = p_canal_id and empresa_id = v_eu.empresa_id and status <> 'inativo') then
    raise exception 'Canal inválido.' using errcode = '22023';
  end if;
  if p_departamento_id is not null and not exists (
    select 1 from public.departamentos where id = p_departamento_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Equipe inválida.' using errcode = '22023';
  end if;
  if (select count(*) from public.contatos where id = any (v_ids) and empresa_id = v_eu.empresa_id) <> v_n then
    raise exception 'Contato inválido.' using errcode = '22023';
  end if;
  if coalesce(p_repetir, 'nao') not in ('nao', 'diario', 'dias_uteis', 'semanal', 'mensal') then
    raise exception 'Repetição inválida.' using errcode = '22023';
  end if;
  if coalesce(p_repetir, 'nao') <> 'nao' then
    if p_repetir_ate is null then
      raise exception 'Informe até quando a mensagem se repete.' using errcode = '22023';
    end if;
    if p_repetir_ate < (p_enviar_em at time zone v_fuso)::date then
      raise exception 'A data final da repetição precisa ser depois do primeiro envio.' using errcode = '22023';
    end if;
    if p_repetir_ate > (now() at time zone v_fuso)::date + 366 then
      raise exception 'A repetição pode durar no máximo 1 ano.' using errcode = '22023';
    end if;
  end if;
  -- Ritmo menor protege a qualidade do número na Meta (agendamentos antigos podiam ir até 200 por minuto)
  if coalesce(p_por_minuto, 20) not between 1 and 60 then
    raise exception 'O ritmo de envio deve ser de 1 a 60 contatos por minuto.' using errcode = '22023';
  end if;
  -- Agendamento só com modelo aprovado: texto livre e arquivo ficam de fora para não arriscar o número
  if p_midia_caminho is not null then
    raise exception 'Agendamentos não aceitam arquivo anexo: use um modelo aprovado.' using errcode = '22023';
  end if;
  if p_modelo_id is null then
    raise exception 'Escolha um modelo aprovado: mensagens agendadas usam sempre um modelo aprovado pela Meta.' using errcode = '22023';
  end if;
  if p_modelo_id is not null then
    select * into v_modelo from public.modelos_mensagem where id = p_modelo_id and empresa_id = v_eu.empresa_id;
    if not found or v_modelo.canal_id <> p_canal_id or v_modelo.status <> 'APPROVED' or not v_modelo.suportado then
      raise exception 'Modelo inválido, não aprovado ou não suportado para este canal.' using errcode = '22023';
    end if;
    if coalesce(array_length(p_parametros, 1), 0) <> v_modelo.qtd_parametros then
      raise exception 'O modelo "%" precisa de % variável(is).', v_modelo.nome, v_modelo.qtd_parametros using errcode = '22023';
    end if;
    -- Modo sem custo: marketing e autenticação são sempre cobrados; utilidade só sai para quem estiver com a janela aberta
    if privado.fn_modo_sem_custo(v_eu.empresa_id) and privado.fn_categoria_cobrada(v_modelo.categoria) then
      raise exception 'Modo sem custo ligado: modelos de % são cobrados pela Meta em todo envio. Use um modelo de utilidade ou peça ao administrador para desligar o modo sem custo (Configurações → Custos da Meta).',
        privado.fn_categoria_nome(v_modelo.categoria) using errcode = '22023';
    end if;
  end if;
end $$;

-- Assinatura antiga (sem repetição, ritmo e arquivo): substituída pela de baixo
drop function if exists public.criar_agendamento(timestamptz, uuid, uuid, uuid[], text, uuid, text[]);

create or replace function public.criar_agendamento(
  p_enviar_em timestamptz, p_canal_id uuid, p_departamento_id uuid, p_contatos uuid[],
  p_conteudo text default null, p_modelo_id uuid default null, p_parametros text[] default null,
  p_repetir text default 'nao', p_repetir_ate date default null, p_por_minuto int default 20,
  p_midia_caminho text default null, p_midia_mime text default null, p_midia_nome text default null,
  p_midia_tamanho bigint default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_eu    public.usuarios := privado.fn_exigir_usuario();
  v_ids   uuid[] := (select array_agg(distinct x) from unnest(coalesce(p_contatos, '{}')) x where x is not null);
  v_id    uuid;
  v_texto text := nullif(btrim(coalesce(p_conteudo, '')), '');
  v_midia text := nullif(btrim(coalesce(p_midia_caminho, '')), '');
begin
  perform privado.fn_validar_agendamento(v_eu, p_enviar_em, p_canal_id, p_departamento_id, v_ids, v_texto,
    p_modelo_id, p_parametros, p_repetir, p_repetir_ate, p_por_minuto, v_midia, p_midia_mime);

  insert into public.agendamentos (empresa_id, criado_por, canal_id, departamento_id, enviar_em, tipo, conteudo, modelo_id, parametros,
                                   repetir, repetir_ate, por_minuto, midia_caminho, midia_mime, midia_nome, midia_tamanho)
  values (v_eu.empresa_id, v_eu.id, p_canal_id, p_departamento_id, greatest(p_enviar_em, now()),
          case when p_modelo_id is null then 'texto' else 'modelo' end,
          case when p_modelo_id is null then v_texto end, p_modelo_id, p_parametros,
          coalesce(p_repetir, 'nao'), case when coalesce(p_repetir, 'nao') <> 'nao' then p_repetir_ate end,
          coalesce(p_por_minuto, 20), v_midia, case when v_midia is not null then p_midia_mime end,
          case when v_midia is not null then left(p_midia_nome, 200) end, case when v_midia is not null then p_midia_tamanho end)
  returning id into v_id;
  update public.agendamentos set serie_id = v_id where id = v_id;
  insert into public.agendamento_destinos (agendamento_id, empresa_id, contato_id)
  select v_id, v_eu.empresa_id, unnest(v_ids);
  return v_id;
end $$;

-- Editar um agendamento que ainda não começou a sair (quem agendou ou gestor). Os contatos são substituídos.
create or replace function public.editar_agendamento(
  p_agendamento_id uuid, p_enviar_em timestamptz, p_canal_id uuid, p_departamento_id uuid, p_contatos uuid[],
  p_conteudo text default null, p_modelo_id uuid default null, p_parametros text[] default null,
  p_repetir text default 'nao', p_repetir_ate date default null, p_por_minuto int default 20,
  p_midia_caminho text default null, p_midia_mime text default null, p_midia_nome text default null,
  p_midia_tamanho bigint default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  v_eu    public.usuarios := privado.fn_exigir_usuario();
  v_ag    public.agendamentos;
  v_ids   uuid[] := (select array_agg(distinct x) from unnest(coalesce(p_contatos, '{}')) x where x is not null);
  v_texto text := nullif(btrim(coalesce(p_conteudo, '')), '');
  v_midia text := nullif(btrim(coalesce(p_midia_caminho, '')), '');
begin
  select * into v_ag from public.agendamentos
   where id = p_agendamento_id and empresa_id = v_eu.empresa_id and status = 'agendado'
     and (criado_por = v_eu.id or privado.fn_is_gestor())
  for update;
  if not found then
    raise exception 'Agendamento não encontrado ou já enviado.' using errcode = '22023';
  end if;
  if exists (select 1 from public.agendamento_destinos where agendamento_id = v_ag.id and status <> 'pendente') then
    raise exception 'O envio já começou: cancele e crie outro agendamento.' using errcode = '22023';
  end if;
  perform privado.fn_validar_agendamento(v_eu, p_enviar_em, p_canal_id, p_departamento_id, v_ids, v_texto,
    p_modelo_id, p_parametros, p_repetir, p_repetir_ate, p_por_minuto, v_midia, p_midia_mime);

  update public.agendamentos set
    canal_id = p_canal_id, departamento_id = p_departamento_id, enviar_em = greatest(p_enviar_em, now()),
    tipo = case when p_modelo_id is null then 'texto' else 'modelo' end,
    conteudo = case when p_modelo_id is null then v_texto end, modelo_id = p_modelo_id, parametros = p_parametros,
    repetir = coalesce(p_repetir, 'nao'), repetir_ate = case when coalesce(p_repetir, 'nao') <> 'nao' then p_repetir_ate end,
    por_minuto = coalesce(p_por_minuto, 20), midia_caminho = v_midia,
    midia_mime = case when v_midia is not null then p_midia_mime end,
    midia_nome = case when v_midia is not null then left(p_midia_nome, 200) end,
    midia_tamanho = case when v_midia is not null then p_midia_tamanho end,
    editado_em = now()
  where id = v_ag.id;
  -- Arquivo trocado ou removido: o antigo sai do Storage se ninguém mais o usa
  perform privado.fn_liberar_midia_agendamento(v_ag.midia_caminho, v_ag.empresa_id);

  delete from public.agendamento_destinos where agendamento_id = v_ag.id and not (contato_id = any (v_ids));
  insert into public.agendamento_destinos (agendamento_id, empresa_id, contato_id)
  select v_ag.id, v_eu.empresa_id, x from unnest(v_ids) x
  on conflict (agendamento_id, contato_id) do nothing;
end $$;

-- Arquivo de agendamento que ninguém mais usa vai para a fila de remoção do Storage
create or replace function privado.fn_liberar_midia_agendamento(p_caminho text, p_empresa_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_caminho is null
     or exists (select 1 from public.agendamentos where midia_caminho = p_caminho and status = 'agendado')
     or exists (select 1 from public.mensagens where midia_caminho = p_caminho) then
    return;
  end if;
  insert into public.midias_remover (caminho, empresa_id) values (p_caminho, p_empresa_id)
  on conflict (caminho) do nothing;
end $$;

-- Política do Storage: arquivo de agendamento visível a quem vê o agendamento (quem agendou ou gestor)
-- ou a quem vê alguma conversa que recebeu esse arquivo
create or replace function privado.fn_pode_ver_midia_agendada(p_caminho text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.agendamentos a
                  where a.midia_caminho = p_caminho and a.empresa_id = privado.fn_empresa_atual()
                    and (a.criado_por = privado.fn_usuario_atual_id() or privado.fn_is_gestor()))
      or exists (select 1 from public.mensagens m
                  where m.midia_caminho = p_caminho and privado.fn_pode_ver_atendimento(m.atendimento_id))
$$;

-- Cancelar o próximo envio também encerra a repetição
create or replace function public.cancelar_agendamento(p_agendamento_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_ag public.agendamentos;
begin
  update public.agendamentos set status = 'cancelado', processado_em = now()
   where id = p_agendamento_id and empresa_id = v_eu.empresa_id and status = 'agendado'
     and (criado_por = v_eu.id or privado.fn_is_gestor())
  returning * into v_ag;
  if not found then
    raise exception 'Agendamento não encontrado ou já enviado.' using errcode = '22023';
  end if;
  update public.agendamento_destinos set status = 'cancelado', processado_em = now()
   where agendamento_id = p_agendamento_id and status = 'pendente';
  perform privado.fn_liberar_midia_agendamento(v_ag.midia_caminho, v_ag.empresa_id);
end $$;

-- Próximo envio de uma série (chamado quando um envio termina). Pula para depois de agora se o
-- processamento atrasou; "dias úteis" pula sábado, domingo e feriados da empresa.
create or replace function privado.fn_agendar_proxima(p_ag public.agendamentos)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_fuso   text := (select fuso from public.empresas where id = p_ag.empresa_id);
  v_inicio timestamp;
  v_local  timestamp := p_ag.enviar_em at time zone v_fuso;
  v_n      int := p_ag.ocorrencia;
  v_id     uuid;
begin
  if p_ag.repetir = 'nao' or p_ag.repetir_ate is null then return null; end if;
  select a.enviar_em at time zone v_fuso into v_inicio from public.agendamentos a where a.id = coalesce(p_ag.serie_id, p_ag.id);
  v_inicio := coalesce(v_inicio, v_local);
  loop
    v_n := v_n + 1;
    v_local := case p_ag.repetir
      when 'mensal'  then v_inicio + make_interval(months => v_n - 1)   -- a partir do 1º, para o dia 31 não "andar"
      when 'semanal' then v_local + interval '7 days'
      else v_local + interval '1 day' end;
    if p_ag.repetir = 'dias_uteis' then
      while extract(isodow from v_local) > 5 or privado.fn_feriado(p_ag.empresa_id, v_local::date) is not null loop
        v_local := v_local + interval '1 day';
      end loop;
    end if;
    exit when (v_local at time zone v_fuso) > now() or v_local::date > p_ag.repetir_ate;
  end loop;
  if v_local::date > p_ag.repetir_ate then return null; end if;

  insert into public.agendamentos (empresa_id, criado_por, canal_id, departamento_id, enviar_em, tipo, conteudo, modelo_id, parametros,
                                   repetir, repetir_ate, serie_id, ocorrencia, por_minuto, midia_caminho, midia_mime, midia_nome, midia_tamanho)
  values (p_ag.empresa_id, p_ag.criado_por, p_ag.canal_id, p_ag.departamento_id, v_local at time zone v_fuso, p_ag.tipo, p_ag.conteudo,
          p_ag.modelo_id, p_ag.parametros, p_ag.repetir, p_ag.repetir_ate, coalesce(p_ag.serie_id, p_ag.id), v_n, p_ag.por_minuto,
          p_ag.midia_caminho, p_ag.midia_mime, p_ag.midia_nome, p_ag.midia_tamanho)
  returning id into v_id;
  insert into public.agendamento_destinos (agendamento_id, empresa_id, contato_id)
  select v_id, p_ag.empresa_id, d.contato_id from public.agendamento_destinos d where d.agendamento_id = p_ag.id;
  return v_id;
end $$;

-- pg_cron, a cada minuto: envia os agendamentos vencidos (até por_minuto contatos por agendamento por rodada)
create or replace function privado.fn_processar_agendamentos()
returns void language plpgsql security definer set search_path = '' as $$
declare
  ag     public.agendamentos;
  d      public.agendamento_destinos;
  v_eu   public.usuarios;
  v_c    public.contatos;
  v_at   public.atendimentos;
  v_jan  timestamptz;
  v_par  text[];
  v_nome text;
  v_txt  text;
begin
  for ag in select * from public.agendamentos where status = 'agendado' and enviar_em <= now()
            order by enviar_em limit 20 for update skip locked loop
    select * into v_eu from public.usuarios where id = ag.criado_por;
    if v_eu.id is null or not v_eu.ativo then
      update public.agendamento_destinos set status = 'falhou', detalhe = 'Quem agendou não tem mais acesso.', processado_em = now()
       where agendamento_id = ag.id and status = 'pendente';
      update public.agendamentos set status = 'concluido', processado_em = now() where id = ag.id;
      perform privado.fn_liberar_midia_agendamento(ag.midia_caminho, ag.empresa_id);
      continue;
    end if;

    for d in select * from public.agendamento_destinos where agendamento_id = ag.id and status = 'pendente'
             order by id limit ag.por_minuto loop
      begin
        select * into v_c from public.contatos where id = d.contato_id;
        if v_c.opt_out_em is not null then
          update public.agendamento_destinos set status = 'ignorado', processado_em = now(),
                 detalhe = 'O contato pediu para não receber mensagens programadas (SAIR).'
           where id = d.id;
          continue;
        end if;
        v_nome := privado.fn_primeiro_nome(v_c.nome);
        select * into v_at from public.atendimentos
         where contato_id = d.contato_id and canal_id = ag.canal_id and status in ('pendente', 'ativo') for update;
        select max(ultima_msg_cliente_em) into v_jan from public.atendimentos
         where contato_id = d.contato_id and canal_id = ag.canal_id;

        if ag.tipo = 'modelo' and privado.fn_envio_cobrado(ag.empresa_id, ag.modelo_id, d.contato_id) then
          update public.agendamento_destinos set status = 'ignorado', processado_em = now(),
                 detalhe = 'Modo sem custo: este envio seria cobrado pela Meta (janela de 24 h fechada ou modelo de marketing).'
           where id = d.id;
          continue;
        end if;

        if ag.tipo = 'texto' and (v_jan is null or v_jan < now() - interval '24 hours') then
          update public.agendamento_destinos set status = 'ignorado', processado_em = now(),
                 detalhe = 'Janela de 24 h fechada: para este contato, agende com um modelo aprovado.'
           where id = d.id;
          continue;
        end if;

        if v_at.id is null then
          insert into public.atendimentos (empresa_id, contato_id, canal_id, departamento_id, usuario_id, status)
          values (ag.empresa_id, d.contato_id, ag.canal_id, ag.departamento_id, v_eu.id, 'ativo')
          returning * into v_at;
          perform privado.fn_registrar_sistema(v_at.id, 'Mensagem agendada por ' || v_eu.nome);
        end if;

        if ag.tipo = 'modelo' then
          select array_agg(replace(x, '{{nome}}', v_nome) order by o) into v_par
            from unnest(coalesce(ag.parametros, '{}')) with ordinality as t(x, o);
          perform privado.fn_inserir_modelo(v_at.id, ag.modelo_id, v_par, v_eu);
        else
          v_txt := btrim(regexp_replace(replace(coalesce(ag.conteudo, ''), '{{nome}}', v_nome), '\s+([,.!?])', '\1', 'g'));
          if ag.midia_caminho is not null then
            -- Arquivo: o texto vira a legenda; o tipo segue o mime (como no envio pelo painel)
            insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura,
                                          tipo, midia_caminho, midia_mime, midia_nome, midia_tamanho)
            values (v_at.id, 'atendente', v_eu.nome, v_eu.id,
                    coalesce(nullif(left(v_txt, 1024), ''), case
                      when ag.midia_mime like 'image/%' then '📷 Imagem' when ag.midia_mime like 'audio/%' then '🎤 Áudio'
                      when ag.midia_mime like 'video/%' then '🎬 Vídeo' else '📄 ' || coalesce(ag.midia_nome, 'Documento') end),
                    'pendente',
                    case when ag.midia_mime like 'image/%' then 'image' when ag.midia_mime like 'audio/%' then 'audio'
                         when ag.midia_mime like 'video/%' then 'video' else 'document' end,
                    ag.midia_caminho, ag.midia_mime, ag.midia_nome, ag.midia_tamanho);
          else
            insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, remetente_usuario_id, conteudo, status_leitura)
            values (v_at.id, 'atendente', v_eu.nome, v_eu.id, left(v_txt, 4096), 'pendente');
          end if;
        end if;
        update public.agendamento_destinos set status = 'enviado', atendimento_id = v_at.id, processado_em = now() where id = d.id;
      exception when others then
        update public.agendamento_destinos set status = 'falhou', detalhe = left(sqlerrm, 300), processado_em = now() where id = d.id;
      end;
    end loop;

    if not exists (select 1 from public.agendamento_destinos where agendamento_id = ag.id and status = 'pendente') then
      update public.agendamentos set status = 'concluido', processado_em = now() where id = ag.id;
      if privado.fn_agendar_proxima(ag) is null then
        perform privado.fn_liberar_midia_agendamento(ag.midia_caminho, ag.empresa_id);
      end if;
    end if;
  end loop;
end $$;

-- 5.12 Relatórios (TMA, TME, volume, motivos, NPS) de um período, no fuso da empresa.
--      Admin e supervisor veem a empresa toda (com filtros por equipe e atendente);
--      o atendente vê só os atendimentos em que ele é ou foi o responsável.
--      TME = criação → primeiro atendimento; TMA = primeiro atendimento → encerramento.
create or replace function public.relatorio_atendimentos(
  p_inicio date, p_fim date, p_departamento_id uuid default null, p_usuario_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_eu   public.usuarios := privado.fn_exigir_usuario();
  v_fuso text;
  v_de   timestamptz;
  v_ate  timestamptz;
  v_res  jsonb;
begin
  if p_inicio is null or p_fim is null or p_fim < p_inicio then
    raise exception 'Período inválido.' using errcode = '22023';
  end if;
  if p_fim - p_inicio > 366 then
    raise exception 'Escolha um período de até 1 ano.' using errcode = '22023';
  end if;
  if not privado.fn_tem_permissao('relatorios_empresa') then
    p_usuario_id := v_eu.id; -- atendente: só os próprios números
  end if;
  select fuso into v_fuso from public.empresas where id = v_eu.empresa_id;
  v_de  := (p_inicio::timestamp) at time zone v_fuso;
  v_ate := ((p_fim + 1)::timestamp) at time zone v_fuso;

  with base as (
    select a.*,
           extract(epoch from (a.primeiro_atendimento_em - a.criado_em)) as tme_s,
           case when a.status = 'encerrado' and a.primeiro_atendimento_em is not null
                then extract(epoch from (a.encerrado_em - a.primeiro_atendimento_em)) end as tma_s,
           (a.criado_em at time zone v_fuso) as local_em
    from public.atendimentos a
    where a.empresa_id = v_eu.empresa_id
      and a.criado_em >= v_de and a.criado_em < v_ate
      and (p_departamento_id is null or a.departamento_id = p_departamento_id)
      and (p_usuario_id is null or a.usuario_id = p_usuario_id)
  ),
  msgs as (
    select m.remetente_tipo, count(*) as n
    from public.mensagens m join base b on b.id = m.atendimento_id
    where m.remetente_tipo in ('cliente', 'atendente')
    group by m.remetente_tipo
  )
  select jsonb_build_object(
    'resumo', (select jsonb_build_object(
        'total', count(*),
        'encerrados', count(*) filter (where status = 'encerrado'),
        'em_atendimento', count(*) filter (where status = 'ativo'),
        'em_espera', count(*) filter (where status = 'pendente'),
        'sem_atendimento', count(*) filter (where status = 'encerrado' and primeiro_atendimento_em is null),
        'tme_s', round(avg(tme_s)), 'tma_s', round(avg(tma_s)),
        'nps_respostas', count(nps_nota),
        'nps_media', round(avg(nps_nota)::numeric, 1),
        'nps_promotores', count(*) filter (where nps_nota >= 9),
        'nps_neutros', count(*) filter (where nps_nota between 7 and 8),
        'nps_detratores', count(*) filter (where nps_nota <= 6),
        'msgs_recebidas', coalesce((select n from msgs where remetente_tipo = 'cliente'), 0),
        'msgs_enviadas', coalesce((select n from msgs where remetente_tipo = 'atendente'), 0))
      from base),
    'por_dia', (select coalesce(jsonb_agg(jsonb_build_object('dia', d::date, 'total', coalesce(x.total, 0),
                    'encerrados', coalesce(x.encerrados, 0)) order by d), '[]')
      from generate_series(p_inicio, p_fim, interval '1 day') d
      left join (select local_em::date as dia, count(*) as total, count(*) filter (where status = 'encerrado') as encerrados
                 from base group by 1) x on x.dia = d::date),
    'por_hora', (select coalesce(jsonb_agg(jsonb_build_object('hora', h, 'total', coalesce(x.total, 0)) order by h), '[]')
      from generate_series(0, 23) h
      left join (select extract(hour from local_em)::int as hora, count(*) as total from base group by 1) x on x.hora = h),
    'por_motivo', (select coalesce(jsonb_agg(jsonb_build_object('motivo', coalesce(mo.nome, 'Sem tabulação'), 'total', x.total)
                    order by x.total desc), '[]')
      from (select motivo_encerramento_id, count(*) as total from base where status = 'encerrado' group by 1) x
      left join public.motivos mo on mo.id = x.motivo_encerramento_id),
    'por_atendente', (select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'nome', coalesce(u.nome, 'Sem responsável'),
                    'total', x.total, 'encerrados', x.encerrados, 'tme_s', x.tme_s, 'tma_s', x.tma_s,
                    'nps_media', x.nps_media, 'nps_respostas', x.nps_respostas) order by x.total desc), '[]')
      from (select usuario_id, count(*) as total, count(*) filter (where status = 'encerrado') as encerrados,
                   round(avg(tme_s)) as tme_s, round(avg(tma_s)) as tma_s,
                   round(avg(nps_nota)::numeric, 1) as nps_media, count(nps_nota) as nps_respostas
            from base group by 1) x
      left join public.usuarios u on u.id = x.usuario_id),
    'por_equipe', (select coalesce(jsonb_agg(jsonb_build_object('nome', coalesce(d.nome, 'Fila geral'),
                    'total', x.total, 'tme_s', x.tme_s, 'tma_s', x.tma_s) order by x.total desc), '[]')
      from (select departamento_id, count(*) as total, round(avg(tme_s)) as tme_s, round(avg(tma_s)) as tma_s
            from base group by 1) x
      left join public.departamentos d on d.id = x.departamento_id)
  ) into v_res;
  return v_res;
end $$;

-- -----------------------------------------------------------------------------
-- Índices das chaves estrangeiras (inclusive as compostas com empresa_id):
-- agilizam junções, exclusões em cascata e a verificação das FKs.
-- -----------------------------------------------------------------------------
create index if not exists usuario_departamentos_empresa_id_fk_idx on public.usuario_departamentos (empresa_id);
create index if not exists usuario_departamentos_usuario_id_empresa_id_fk_idx on public.usuario_departamentos (usuario_id, empresa_id);
create index if not exists usuario_departamentos_departamento_id_empresa_id_fk_idx on public.usuario_departamentos (departamento_id, empresa_id);
create index if not exists canais_empresa_id_fk_idx on public.canais (empresa_id);
create index if not exists atendimentos_usuario_id_empresa_id_fk_idx on public.atendimentos (usuario_id, empresa_id);
create index if not exists atendimentos_motivo_encerramento_id_fk_idx on public.atendimentos (motivo_encerramento_id);
create index if not exists atendimentos_contato_id_empresa_id_fk_idx on public.atendimentos (contato_id, empresa_id);
create index if not exists atendimentos_canal_id_empresa_id_fk_idx on public.atendimentos (canal_id, empresa_id);
create index if not exists atendimentos_departamento_id_empresa_id_fk_idx on public.atendimentos (departamento_id, empresa_id);
create index if not exists mensagens_modelo_id_fk_idx on public.mensagens (modelo_id);
create index if not exists mensagens_empresa_id_fk_idx on public.mensagens (empresa_id);
create index if not exists mensagens_remetente_usuario_id_fk_idx on public.mensagens (remetente_usuario_id);
create index if not exists mensagens_atendimento_id_empresa_id_fk_idx on public.mensagens (atendimento_id, empresa_id);
create index if not exists convites_criado_por_fk_idx on public.convites (criado_por);
create index if not exists atendimentos_sinais_empresa_id_fk_idx on public.atendimentos_sinais (empresa_id);
create index if not exists modelos_mensagem_canal_id_empresa_id_fk_idx on public.modelos_mensagem (canal_id, empresa_id);
create index if not exists anotacoes_empresa_id_fk_idx on public.anotacoes (empresa_id);
create index if not exists anotacoes_atendimento_id_empresa_id_fk_idx on public.anotacoes (atendimento_id, empresa_id);
create index if not exists anotacoes_usuario_id_fk_idx on public.anotacoes (usuario_id);
create index if not exists contato_etiquetas_empresa_id_fk_idx on public.contato_etiquetas (empresa_id);
create index if not exists contato_etiquetas_etiqueta_id_empresa_id_fk_idx on public.contato_etiquetas (etiqueta_id, empresa_id);
create index if not exists contato_etiquetas_contato_id_empresa_id_fk_idx on public.contato_etiquetas (contato_id, empresa_id);
create index if not exists grupo_contato_membros_grupo_id_empresa_id_fk_idx on public.grupo_contato_membros (grupo_id, empresa_id);
create index if not exists grupo_contato_membros_contato_id_empresa_id_fk_idx on public.grupo_contato_membros (contato_id, empresa_id);
create index if not exists grupo_contato_membros_empresa_id_fk_idx on public.grupo_contato_membros (empresa_id);
create index if not exists contato_vinculos_empresa_id_fk_idx on public.contato_vinculos (empresa_id);
create index if not exists contato_vinculos_vinculado_id_empresa_id_fk_idx on public.contato_vinculos (vinculado_id, empresa_id);
create index if not exists contato_vinculos_contato_id_empresa_id_fk_idx on public.contato_vinculos (contato_id, empresa_id);

-- -----------------------------------------------------------------------------
-- 5.20 Agenda de consultas e assistente virtual (conversa por regras, gratuito)
-- -----------------------------------------------------------------------------
-- Texto do paciente sem acento, pontuação e espaços repetidos (mantém números e "/")
create or replace function privado.fn_assistente_norm(p_texto text)
returns text language sql immutable set search_path = '' as $$
  select btrim(regexp_replace(regexp_replace(lower(translate(coalesce(p_texto, ''),
    'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇáàâãäéèêëíìîïóòôõöúùûüç', 'AAAAAEEEEIIIIOOOOOUUUUCaaaaaeeeeiiiiooooouuuuc')),
    '[^a-z0-9/ ]', ' ', 'g'), '\s+', ' ', 'g'))
$$;

-- "qua, 10/12 às 14:30" no fuso da empresa
create or replace function privado.fn_data_br(p_quando timestamptz, p_fuso text)
returns text language sql stable set search_path = '' as $$
  select (array['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'])[extract(dow from p_quando at time zone p_fuso)::int + 1]
         || ', ' || to_char(p_quando at time zone p_fuso, 'DD/MM "às" HH24:MI')
$$;

-- Horários livres: grade semanal do profissional, menos feriados da empresa, bloqueios e consultas marcadas.
-- Filtros opcionais (nulo = todos). Convênio: profissional sem convênios cadastrados atende todos.
create or replace function privado.fn_agenda_livres(p_empresa_id uuid, p_especialidade_id uuid, p_profissional_id uuid,
  p_convenio_id uuid, p_de timestamptz, p_ate timestamptz, p_limite int default 5, p_pular int default 0)
returns table (profissional_id uuid, profissional text, especialidade_id uuid, inicio timestamptz, fim timestamptz)
language sql stable security definer set search_path = '' as $$
  with e as (select coalesce(fuso, 'America/Fortaleza') as fuso from public.empresas where id = p_empresa_id),
  dias as (
    select d::date as dia from e,
      generate_series((p_de at time zone e.fuso)::date, (p_ate at time zone e.fuso)::date, interval '1 day') d
    where privado.fn_feriado(p_empresa_id, d::date) is null
  ),
  slots as (
    select distinct on (p.id, h.local)
           p.id as profissional_id, p.nome as profissional, p.especialidade_id,
           (h.local at time zone e.fuso) as inicio,
           (h.local at time zone e.fuso) + make_interval(mins => g.duracao_min) as fim
    from e cross join dias
    join public.agenda_grade g on g.empresa_id = p_empresa_id and g.dia_semana = extract(dow from dias.dia)
    join public.profissionais p on p.id = g.profissional_id and p.ativo
    join public.especialidades s on s.id = p.especialidade_id and s.ativo
    cross join lateral generate_series(dias.dia + g.hora_inicio, dias.dia + g.hora_fim - make_interval(mins => g.duracao_min),
                                       make_interval(mins => g.duracao_min)) as h(local)
    where (p_especialidade_id is null or p.especialidade_id = p_especialidade_id)
      and (p_profissional_id is null or p.id = p_profissional_id)
      and (p_convenio_id is null
           or not exists (select 1 from public.profissional_convenios pc where pc.profissional_id = p.id)
           or exists (select 1 from public.profissional_convenios pc where pc.profissional_id = p.id and pc.convenio_id = p_convenio_id))
    order by p.id, h.local
  )
  select sl.profissional_id, sl.profissional, sl.especialidade_id, sl.inicio, sl.fim from slots sl
  where sl.inicio >= p_de and sl.inicio <= p_ate
    and not exists (select 1 from public.agenda_bloqueios b where b.empresa_id = p_empresa_id
                    and (b.profissional_id is null or b.profissional_id = sl.profissional_id)
                    and b.inicio < sl.fim and b.fim > sl.inicio)
    and not exists (select 1 from public.consultas c where c.profissional_id = sl.profissional_id
                    and c.status in ('agendada', 'confirmada') and c.inicio < sl.fim and c.fim > sl.inicio)
  order by sl.inicio, sl.profissional
  offset greatest(p_pular, 0) limit least(greatest(p_limite, 1), 200)
$$;

-- Caixa de saída da integração (ver docs/INTEGRACAO-AGENDA.md)
create or replace function privado.fn_agenda_evento(p_c public.consultas, p_tipo text, p_extra jsonb default '{}')
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.agenda_eventos (empresa_id, consulta_id, tipo, dados)
  values (p_c.empresa_id, p_c.id, p_tipo, jsonb_build_object(
    'codigo', p_c.codigo, 'status', p_c.status, 'inicio', p_c.inicio, 'fim', p_c.fim,
    'profissional_id', p_c.profissional_id, 'especialidade_id', p_c.especialidade_id, 'convenio_id', p_c.convenio_id,
    'paciente_nome', p_c.paciente_nome, 'paciente_nascimento', p_c.paciente_nascimento, 'origem', p_c.origem,
    'externo_id', p_c.externo_id, 'motivo', p_c.cancelamento_motivo,
    'paciente_cpf', p_c.paciente_cpf, 'para_outra_pessoa', p_c.para_outra_pessoa,
    'telefone', (select c.ddi || c.numero_telefone from public.contatos c where c.id = p_c.contato_id)) || coalesce(p_extra, '{}'));
end $$;

-- Marca a consulta num horário livre. p_anterior = remarcação (o evento sai como "remarcada").
create or replace function privado.fn_agenda_marcar(p_empresa_id uuid, p_contato_id uuid, p_profissional_id uuid,
  p_inicio timestamptz, p_convenio_id uuid, p_nome text, p_nascimento date, p_origem text,
  p_atendimento_id uuid default null, p_usuario_id uuid default null, p_observacao text default null,
  p_anterior public.consultas default null, p_cpf text default null, p_outra_pessoa boolean default false)
returns public.consultas language plpgsql security definer set search_path = '' as $$
declare v_l record; v_c public.consultas;
begin
  if char_length(btrim(coalesce(p_nome, ''))) < 2 then
    raise exception 'Informe o nome do paciente.' using errcode = '22023';
  end if;
  if p_nascimento is not null and (p_nascimento > current_date or p_nascimento < date '1900-01-01') then
    raise exception 'Data de nascimento inválida.' using errcode = '22023';
  end if;
  p_cpf := nullif(regexp_replace(coalesce(p_cpf, ''), '\D', '', 'g'), '');
  if p_cpf is not null and not privado.fn_cpf_valido(p_cpf) then
    raise exception 'CPF inválido.' using errcode = '22023';
  end if;
  if p_convenio_id is not null and not exists (select 1 from public.convenios
                                                where id = p_convenio_id and empresa_id = p_empresa_id and ativo) then
    raise exception 'Convênio inválido.' using errcode = '22023';
  end if;
  select l.* into v_l from privado.fn_agenda_livres(p_empresa_id, null, p_profissional_id, p_convenio_id, p_inicio, p_inicio, 1) l
   where l.inicio = p_inicio;
  if not found then
    raise exception 'Este horário não está disponível.' using errcode = '22023';
  end if;
  begin
    insert into public.consultas (empresa_id, contato_id, profissional_id, especialidade_id, convenio_id, inicio, fim,
                                  paciente_nome, paciente_nascimento, observacao, origem, atendimento_id, criado_por,
                                  paciente_cpf, para_outra_pessoa)
    values (p_empresa_id, p_contato_id, p_profissional_id, v_l.especialidade_id, p_convenio_id, v_l.inicio, v_l.fim,
            left(regexp_replace(btrim(p_nome), '\s+', ' ', 'g'), 120), p_nascimento,
            nullif(btrim(coalesce(p_observacao, '')), ''), p_origem, p_atendimento_id, p_usuario_id,
            p_cpf, coalesce(p_outra_pessoa, false))
    returning * into v_c;
  exception when unique_violation then
    raise exception 'Esse horário acabou de ser ocupado. Escolha outro.' using errcode = '23505';
  end;
  if p_anterior.id is null then
    perform privado.fn_agenda_evento(v_c, 'agendada');
  else
    perform privado.fn_agenda_evento(v_c, 'remarcada',
      jsonb_build_object('anterior_id', p_anterior.id, 'anterior_codigo', p_anterior.codigo, 'anterior_externo_id', p_anterior.externo_id));
  end if;
  return v_c;
end $$;

create or replace function privado.fn_agenda_cancelar(p_id uuid, p_empresa_id uuid, p_motivo text, p_evento boolean default true)
returns public.consultas language plpgsql security definer set search_path = '' as $$
declare v_c public.consultas;
begin
  update public.consultas set status = 'cancelada', status_em = now(),
         cancelamento_motivo = left(nullif(btrim(coalesce(p_motivo, '')), ''), 200)
   where id = p_id and empresa_id = p_empresa_id and status in ('agendada', 'confirmada')
  returning * into v_c;
  if not found then
    raise exception 'Consulta não encontrada ou já encerrada.' using errcode = '22023';
  end if;
  if p_evento then perform privado.fn_agenda_evento(v_c, 'cancelada'); end if;
  return v_c;
end $$;

-- CPF só enquanto a consulta está em aberto (minimização): realizada, faltou ou cancelada → apaga
create or replace function privado.fn_consulta_limpar_cpf()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status in ('realizada', 'faltou', 'cancelada') then new.paciente_cpf := null; end if;
  return new;
end $$;
drop trigger if exists trg_consultas_limpar_cpf on public.consultas;
create trigger trg_consultas_limpar_cpf before update of status on public.consultas
  for each row execute function privado.fn_consulta_limpar_cpf();

-- RPCs do painel (qualquer pessoa da equipe agenda; cadastros são de gestores, pelas tabelas)
create or replace function public.agenda_horarios_livres(p_especialidade_id uuid, p_profissional_id uuid,
  p_convenio_id uuid, p_dia date)
returns table (profissional_id uuid, profissional text, inicio timestamptz, fim timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_fuso text;
begin
  select coalesce(e.fuso, 'America/Fortaleza') into v_fuso from public.empresas e where e.id = v_eu.empresa_id;
  return query
    select l.profissional_id, l.profissional, l.inicio, l.fim
    from privado.fn_agenda_livres(v_eu.empresa_id, p_especialidade_id, p_profissional_id, p_convenio_id,
           greatest(now(), p_dia::timestamp at time zone v_fuso),
           ((p_dia + 1)::timestamp at time zone v_fuso) - interval '1 second', 200) l;
end $$;

drop function if exists public.marcar_consulta(uuid, uuid, timestamptz, uuid, text, date, text, uuid);
create or replace function public.marcar_consulta(p_contato_id uuid, p_profissional_id uuid, p_inicio timestamptz,
  p_convenio_id uuid, p_paciente_nome text, p_nascimento date, p_observacao text default null, p_atendimento_id uuid default null,
  p_cpf text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_c public.consultas;
begin
  if p_contato_id is not null and not exists (select 1 from public.contatos where id = p_contato_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Contato não encontrado.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.profissionais where id = p_profissional_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Profissional não encontrado.' using errcode = '22023';
  end if;
  if p_inicio is null or p_inicio < now() then
    raise exception 'Escolha um horário futuro.' using errcode = '22023';
  end if;
  if p_atendimento_id is not null and not privado.fn_pode_ver_atendimento(p_atendimento_id) then
    p_atendimento_id := null;
  end if;
  v_c := privado.fn_agenda_marcar(v_eu.empresa_id, p_contato_id, p_profissional_id, p_inicio, p_convenio_id,
                                  p_paciente_nome, p_nascimento, 'equipe', p_atendimento_id, v_eu.id, p_observacao, null, p_cpf);
  return v_c.id;
end $$;

create or replace function public.cancelar_consulta(p_id uuid, p_motivo text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario();
begin
  perform privado.fn_agenda_cancelar(p_id, v_eu.empresa_id, coalesce(nullif(btrim(coalesce(p_motivo, '')), ''), 'Cancelada pela equipe'));
end $$;

create or replace function public.definir_status_consulta(p_id uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_c public.consultas;
begin
  if p_status not in ('agendada', 'confirmada', 'realizada', 'faltou') then
    raise exception 'Situação inválida.' using errcode = '22023';
  end if;
  update public.consultas set status = p_status, status_em = now()
   where id = p_id and empresa_id = v_eu.empresa_id and status <> 'cancelada' and status <> p_status
  returning * into v_c;
  if found then perform privado.fn_agenda_evento(v_c, 'status'); end if;
end $$;

create or replace function public.remarcar_consulta(p_id uuid, p_profissional_id uuid, p_inicio timestamptz)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_old public.consultas; v_c public.consultas;
begin
  if p_inicio is null or p_inicio < now() then
    raise exception 'Escolha um horário futuro.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.profissionais where id = p_profissional_id and empresa_id = v_eu.empresa_id) then
    raise exception 'Profissional não encontrado.' using errcode = '22023';
  end if;
  v_old := privado.fn_agenda_cancelar(p_id, v_eu.empresa_id, 'Remarcada', true);
  v_c := privado.fn_agenda_marcar(v_eu.empresa_id, v_old.contato_id, p_profissional_id, p_inicio, v_old.convenio_id,
                                  v_old.paciente_nome, v_old.paciente_nascimento, 'equipe', v_old.atendimento_id, v_eu.id,
                                  v_old.observacao, v_old, v_old.paciente_cpf, v_old.para_outra_pessoa);
  return v_c.id;
end $$;

-- Pedidos de agendamento (modo solicitação): a equipe encaixa o horário ou recusa. O paciente é avisado pela
-- mesma conversa se a janela de 24 h estiver aberta; senão o painel orienta a avisar com um modelo aprovado.
create or replace function privado.fn_solicitacao_limpar_cpf()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status <> 'pendente' then new.paciente_cpf := null; end if;
  return new;
end $$;
drop trigger if exists trg_solicitacoes_limpar_cpf on public.solicitacoes_agendamento;
create trigger trg_solicitacoes_limpar_cpf before update of status on public.solicitacoes_agendamento
  for each row execute function privado.fn_solicitacao_limpar_cpf();

create or replace function public.atender_solicitacao(p_id uuid, p_profissional_id uuid, p_inicio timestamptz,
  p_observacao text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_eu   public.usuarios := privado.fn_exigir_usuario();
  v_s    public.solicitacoes_agendamento;
  v_c    public.consultas;
  v_fuso text;
  v_ori  text;
  v_rot  text;
  v_ok   boolean := false;
begin
  select * into v_s from public.solicitacoes_agendamento where id = p_id and empresa_id = v_eu.empresa_id for update;
  if not found or v_s.status <> 'pendente' then
    raise exception 'Pedido não encontrado ou já respondido.' using errcode = '22023';
  end if;
  if p_inicio is null or p_inicio < now() then
    raise exception 'Escolha um horário futuro.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.profissionais where id = p_profissional_id and empresa_id = v_eu.empresa_id
                 and especialidade_id = v_s.especialidade_id) then
    raise exception 'Escolha um profissional da especialidade pedida.' using errcode = '22023';
  end if;
  v_c := privado.fn_agenda_marcar(v_eu.empresa_id, v_s.contato_id, p_profissional_id, p_inicio, v_s.convenio_id,
                                  v_s.paciente_nome, v_s.paciente_nascimento, 'equipe', v_s.atendimento_id, v_eu.id,
                                  p_observacao, null, v_s.paciente_cpf, v_s.para_outra_pessoa);
  update public.solicitacoes_agendamento set status = 'agendada', consulta_id = v_c.id, atendido_por = v_eu.id, atendido_em = now(),
         resposta = left(nullif(btrim(coalesce(p_observacao, '')), ''), 300)
   where id = v_s.id;
  if v_s.atendimento_id is not null then
    select coalesce(fuso, 'America/Fortaleza') into v_fuso from public.empresas where id = v_eu.empresa_id;
    select coalesce(btrim(s.orientacoes), ''), case when s.tipo = 'exame' then 'Exame' else 'Consulta' end into v_ori, v_rot
      from public.especialidades s where s.id = v_c.especialidade_id;
    v_ok := privado.fn_enviar_automatica(v_s.atendimento_id,
      '✅ *' || v_rot || ' agendad' || case when v_rot = 'Exame' then 'o' else 'a' end || '!* (pedido ' || v_s.codigo || ')' || E'\n\n' ||
      '*Código:* ' || v_c.codigo || E'\n' ||
      '*Data:* ' || privado.fn_data_br(v_c.inicio, v_fuso) || E'\n' ||
      '*Profissional:* ' || (select nome from public.profissionais where id = v_c.profissional_id) || E'\n' ||
      case when v_rot = 'Exame' then '*Exame:* ' else '*Especialidade:* ' end ||
      (select nome from public.especialidades where id = v_c.especialidade_id) ||
      case when v_ori <> '' then E'\n\n' || v_ori else '' end || E'\n\n' ||
      'Para confirmar, remarcar ou cancelar, é só mandar uma mensagem e escolher "Minhas consultas".', v_eu);
    perform privado.fn_registrar_sistema(v_s.atendimento_id,
      'Pedido de agendamento ' || v_s.codigo || ' atendido: consulta ' || v_c.codigo || ' (' || coalesce(v_eu.nome, '') || ')');
  end if;
  return jsonb_build_object('consulta_id', v_c.id, 'codigo', v_c.codigo, 'avisado', v_ok);
end $$;

create or replace function public.recusar_solicitacao(p_id uuid, p_motivo text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_eu public.usuarios := privado.fn_exigir_usuario();
  v_s  public.solicitacoes_agendamento;
  v_ok boolean := false;
begin
  p_motivo := btrim(regexp_replace(coalesce(p_motivo, ''), '\s+', ' ', 'g'));
  if char_length(p_motivo) not between 3 and 300 then
    raise exception 'Escreva o motivo para o paciente (de 3 a 300 caracteres).' using errcode = '22023';
  end if;
  update public.solicitacoes_agendamento set status = 'recusada', resposta = p_motivo, atendido_por = v_eu.id, atendido_em = now()
   where id = p_id and empresa_id = v_eu.empresa_id and status = 'pendente'
  returning * into v_s;
  if not found then
    raise exception 'Pedido não encontrado ou já respondido.' using errcode = '22023';
  end if;
  if v_s.atendimento_id is not null then
    v_ok := privado.fn_enviar_automatica(v_s.atendimento_id,
      'Sobre o seu pedido de agendamento (protocolo ' || v_s.codigo || '): não conseguimos marcar por aqui. ' || p_motivo ||
      E'\n\nSe quiser, responda esta mensagem para falar com a nossa equipe.', v_eu);
    perform privado.fn_registrar_sistema(v_s.atendimento_id,
      'Pedido de agendamento ' || v_s.codigo || ' recusado (' || coalesce(v_eu.nome, '') || ')');
  end if;
  return jsonb_build_object('avisado', v_ok);
end $$;

-- Métricas do assistente no período (fuso da empresa, até 1 ano). Gestores ou quem tem "relatorios_empresa".
create or replace function public.metricas_assistente(p_inicio date, p_fim date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_eu   public.usuarios := privado.fn_exigir_usuario();
  v_fuso text;
  v_de   timestamptz;
  v_ate  timestamptz;
  v_res  jsonb;
begin
  if p_inicio is null or p_fim is null or p_fim < p_inicio then
    raise exception 'Período inválido.' using errcode = '22023';
  end if;
  if p_fim - p_inicio > 366 then
    raise exception 'Escolha um período de até 1 ano.' using errcode = '22023';
  end if;
  if not privado.fn_tem_permissao('relatorios_empresa') then
    raise exception 'Sem permissão para ver as métricas do assistente.' using errcode = '42501';
  end if;
  select coalesce(fuso, 'America/Fortaleza') into v_fuso from public.empresas where id = v_eu.empresa_id;
  v_de  := (p_inicio::timestamp) at time zone v_fuso;
  v_ate := ((p_fim + 1)::timestamp) at time zone v_fuso;

  with ev as (
    select e.*, (e.criado_em at time zone v_fuso) as local_em,
           e.tipo in ('agendou', 'remarcou', 'confirmou', 'cancelou', 'solicitou', 'concluiu') as resolveu
    from public.assistente_eventos e
    where e.empresa_id = v_eu.empresa_id and e.criado_em >= v_de and e.criado_em < v_ate
  )
  select jsonb_build_object(
    'conversas',    (select count(*) from ev where tipo = 'inicio'),
    'resolvidas',   (select count(*) from ev where resolveu),
    'transferidas', (select count(*) from ev where tipo = 'transferiu'),
    'urgentes',     (select count(*) from ev where tipo = 'urgente'),
    'expiradas',    (select count(*) from ev where tipo = 'expirou'),
    'nao_entendeu', (select count(*) from ev where tipo = 'nao_entendeu'),
    'por_tipo',     (select coalesce(jsonb_object_agg(tipo, n), '{}') from (select tipo, count(*) n from ev group by tipo) x),
    'motivos',      (select coalesce(jsonb_agg(jsonb_build_object('motivo', detalhe, 'n', n) order by n desc), '[]') from (
                       select coalesce(detalhe, 'Sem motivo') detalhe, count(*) n from ev where tipo in ('transferiu', 'urgente')
                       group by 1 order by 2 desc limit 10) x),
    'etapas_nao_entendeu', (select coalesce(jsonb_agg(jsonb_build_object('etapa', detalhe, 'n', n) order by n desc), '[]') from (
                       select coalesce(detalhe, '?') detalhe, count(*) n from ev where tipo in ('nao_entendeu', 'expirou')
                       group by 1 order by 2 desc limit 10) x),
    'especialidades', (select coalesce(jsonb_agg(jsonb_build_object('nome', detalhe, 'agendou', a, 'solicitou', s) order by a + s desc), '[]') from (
                       select detalhe, count(*) filter (where tipo in ('agendou', 'remarcou')) a, count(*) filter (where tipo = 'solicitou') s
                       from ev where tipo in ('agendou', 'remarcou', 'solicitou') and detalhe is not null
                       group by 1 order by 2 + 3 desc limit 15) x),
    'por_dia',      (select coalesce(jsonb_agg(jsonb_build_object('dia', d, 'conversas', c, 'resolvidas', r, 'transferidas', t) order by d), '[]') from (
                       select local_em::date d, count(*) filter (where tipo = 'inicio') c, count(*) filter (where resolveu) r,
                              count(*) filter (where tipo in ('transferiu', 'urgente')) t
                       from ev group by 1) x),
    'por_hora',     (select coalesce(jsonb_agg(jsonb_build_object('hora', h, 'n', n) order by h), '[]') from (
                       select extract(hour from local_em)::int h, count(*) n from ev where tipo = 'inicio' group by 1) x),
    'lembretes',    jsonb_build_object(
                       'enviados',  (select count(*) from ev where tipo = 'lembrete_enviado'),
                       'confirmou', (select count(*) from ev where tipo = 'lembrete_confirmou'),
                       'remarcar',  (select count(*) from ev where tipo = 'lembrete_remarcar'),
                       'cancelar',  (select count(*) from ev where tipo = 'lembrete_cancelar')),
    'pedidos',      (select jsonb_build_object(
                       'total', count(*),
                       'pendentes', count(*) filter (where status = 'pendente'),
                       'agendados', count(*) filter (where status = 'agendada'),
                       'recusados', count(*) filter (where status = 'recusada'),
                       'sem_horario', count(*) filter (where motivo = 'sem_horario'),
                       'resposta_media_h', round((avg(extract(epoch from (atendido_em - criado_em))) filter (where atendido_em is not null) / 3600)::numeric, 1))
                     from public.solicitacoes_agendamento
                     where empresa_id = v_eu.empresa_id and criado_em >= v_de and criado_em < v_ate)
  ) into v_res;
  return v_res;
end $$;

-- ---------------------------------------------------------------------------
-- Conector de API sem código (admin configura; o backend executa)
-- ---------------------------------------------------------------------------
alter table public.integracoes_api add column if not exists ativado_em timestamptz;   -- só eventos depois daqui vão para a API
alter table public.integracoes_api add column if not exists config_em timestamptz;    -- última leitura da configuração automática (lerConfiguracao)

-- Operações que o conector entende (ver docs/INTEGRACAO-AGENDA.md, seção "Conector sem código")
create or replace function privado.fn_integracao_operacoes()
returns text[] language sql immutable set search_path = '' as $$
  select array['criarAgendamento', 'remarcarAgendamento', 'cancelarAgendamento', 'atualizarStatus', 'enviarPedido', 'responderOferta',
               'pedidoConversa', 'lerConfiguracao', 'listarEspecialidades', 'listarConvenios', 'listarProfissionais', 'listarGrade', 'listarOcupados']
$$;

-- Configuração para a tela (admin): nunca devolve o segredo, só se ele existe e quando mudou
create or replace function public.ler_integracao()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_i public.integracoes_api; v_ops jsonb;
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores veem a integração.' using errcode = '42501';
  end if;
  select * into v_i from public.integracoes_api where empresa_id = v_eu.empresa_id;
  v_ops := coalesce(v_i.operacoes, '{}');
  return jsonb_build_object(
    'ativo', coalesce(v_i.ativo, false), 'base_url', v_i.base_url, 'auth_tipo', coalesce(v_i.auth_tipo, 'bearer'),
    'auth_header', coalesce(v_i.auth_header, 'X-Api-Key'), 'auth_usuario', v_i.auth_usuario,
    'tem_segredo', v_i.segredo_vault_id is not null, 'segredo_em', v_i.segredo_em,
    'empresa_id', v_eu.empresa_id, 'tem_segredo_eventos', v_i.eventos_vault_id is not null, 'segredo_eventos_em', v_i.eventos_segredo_em,
    'eventos_recebidos', (select coalesce(jsonb_object_agg(r.resultado, r.n), '{}') from (
                            select resultado, count(*) as n from public.integracao_eventos_recebidos
                             where empresa_id = v_eu.empresa_id and recebido_em > now() - interval '7 days' group by resultado) r),
    'lembretes_dia', (select jsonb_build_object('enviados', count(*), 'confirmaram', count(*) filter (where resposta = 'confirmou'),
                              'cancelaram', count(*) filter (where resposta = 'cancelou'), 'equipe', count(*) filter (where resposta = 'equipe'))
                         from public.integracao_lembretes_dia where empresa_id = v_eu.empresa_id and enviado_em > now() - interval '7 days'),
    'operacoes', v_ops, 'valores', coalesce(v_i.valores, '{}'), 'timeout_s', coalesce(v_i.timeout_s, 8),
    'sincronizar_catalogo', coalesce(v_i.sincronizar_catalogo, false), 'sincronizar_ocupados', coalesce(v_i.sincronizar_ocupados, false),
    'ocupados_dias', coalesce(v_i.ocupados_dias, 30), 'catalogo_em', v_i.catalogo_em, 'ocupados_em', v_i.ocupados_em,
    'ultimo_erro', v_i.ultimo_erro, 'ultimo_erro_em', v_i.ultimo_erro_em, 'teste', v_i.teste, 'ativado_em', v_i.ativado_em,
    'eventos_pendentes', (select count(*) from public.agenda_eventos e where e.empresa_id = v_eu.empresa_id and e.processado_em is null
                            and e.tentativas < 10 and v_i.ativado_em is not null and e.criado_em >= v_i.ativado_em),
    'eventos_com_erro', (select count(*) from public.agenda_eventos e where e.empresa_id = v_eu.empresa_id and e.processado_em is null
                            and e.tentativas > 0 and v_i.ativado_em is not null and e.criado_em >= v_i.ativado_em),
    'pedidos_pendentes', case when v_ops ? 'enviarPedido' then (select count(*) from public.solicitacoes_agendamento s
                            where s.empresa_id = v_eu.empresa_id and s.integracao_enviado_em is null and s.integracao_tentativas < 10
                              and v_i.ativado_em is not null and s.criado_em >= v_i.ativado_em) else 0 end,
    'registros', (select coalesce(jsonb_agg(jsonb_build_object('operacao', r.operacao, 'ok', r.ok, 'http_status', r.http_status,
                            'duracao_ms', r.duracao_ms, 'detalhe', r.detalhe, 'em', r.criado_em) order by r.id desc), '[]')
                  from (select * from public.integracao_registros r0 where r0.empresa_id = v_eu.empresa_id order by r0.id desc limit 30) r));
end $$;

-- Confere as operações do conector (salvas pela tela ou trazidas do sistema do hospital por lerConfiguracao)
create or replace function privado.fn_validar_operacoes(v_ops jsonb)
returns void language plpgsql immutable set search_path = '' as $$
declare k text; o jsonb;
begin
  for k, o in select * from jsonb_each(v_ops) loop
    if not k = any (privado.fn_integracao_operacoes()) then
      raise exception 'Operação desconhecida: %.', k using errcode = '22023';
    end if;
    if jsonb_typeof(o) <> 'object' or coalesce(o ->> 'metodo', '') not in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')
       or coalesce(o ->> 'caminho', '') !~ '^/\S*$' or char_length(o ->> 'caminho') > 300 or o ->> 'caminho' ~ '(://|\.\.|@)' then
      raise exception 'Operação %: informe "metodo" (GET, POST, PUT, PATCH ou DELETE) e "caminho" começando com /, sem "://", ".." ou "@".', k
        using errcode = '22023';
    end if;
    if (o ? 'query' and jsonb_typeof(o -> 'query') <> 'object') or (o ? 'campos' and jsonb_typeof(o -> 'campos') <> 'object')
       or (o ? 'lista' and jsonb_typeof(o -> 'lista') <> 'string') then
      raise exception 'Operação %: "query" e "campos" são objetos e "lista" é um texto.', k using errcode = '22023';
    end if;
  end loop;
end $$;

create or replace function public.salvar_integracao(p jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_eu   public.usuarios := privado.fn_exigir_usuario();
  v_ops  jsonb := coalesce(p -> 'operacoes', '{}');
  v_val  jsonb := coalesce(p -> 'valores', '{}');
  v_url  text := nullif(btrim(regexp_replace(coalesce(p ->> 'base_url', ''), '/+$', '')), '');
  v_ativo boolean := coalesce((p ->> 'ativo')::boolean, false);
  v_antes public.integracoes_api;
  k text; o jsonb;
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores configuram a integração.' using errcode = '42501';
  end if;
  if jsonb_typeof(v_ops) <> 'object' or jsonb_typeof(v_val) <> 'object' then
    raise exception 'Operações e valores precisam ser objetos JSON.' using errcode = '22023';
  end if;
  perform privado.fn_validar_operacoes(v_ops);
  if v_ativo and (v_url is null or v_ops = '{}'::jsonb) then
    raise exception 'Para ligar, informe a URL base e pelo menos uma operação.' using errcode = '22023';
  end if;
  select * into v_antes from public.integracoes_api where empresa_id = v_eu.empresa_id;
  insert into public.integracoes_api as i (empresa_id, ativo, base_url, auth_tipo, auth_header, auth_usuario, operacoes, valores, timeout_s,
                                     sincronizar_catalogo, sincronizar_ocupados, ocupados_dias, atualizado_por, atualizado_em, ativado_em)
  values (v_eu.empresa_id, v_ativo, v_url, coalesce(p ->> 'auth_tipo', 'bearer'), coalesce(nullif(btrim(p ->> 'auth_header'), ''), 'X-Api-Key'),
          nullif(btrim(coalesce(p ->> 'auth_usuario', '')), ''), v_ops, v_val, coalesce((p ->> 'timeout_s')::smallint, 8),
          coalesce((p ->> 'sincronizar_catalogo')::boolean, false), coalesce((p ->> 'sincronizar_ocupados')::boolean, false),
          coalesce((p ->> 'ocupados_dias')::smallint, 30), v_eu.id, now(), case when v_ativo then now() end)
  on conflict (empresa_id) do update set
    ativo = excluded.ativo, base_url = excluded.base_url, auth_tipo = excluded.auth_tipo, auth_header = excluded.auth_header,
    auth_usuario = excluded.auth_usuario, operacoes = excluded.operacoes, valores = excluded.valores, timeout_s = excluded.timeout_s,
    sincronizar_catalogo = excluded.sincronizar_catalogo, sincronizar_ocupados = excluded.sincronizar_ocupados,
    ocupados_dias = excluded.ocupados_dias, atualizado_por = excluded.atualizado_por, atualizado_em = now(),
    -- ligou agora: só o que acontecer daqui em diante vai para a API (nada de despejar o histórico)
    ativado_em = case when excluded.ativo and not i.ativo then now() when excluded.ativo then i.ativado_em end;
  -- Desligou a sincronização de horários ocupados: os bloqueios trazidos de lá saem
  if not coalesce((p ->> 'sincronizar_ocupados')::boolean, false) or not v_ativo then
    delete from public.agenda_bloqueios where empresa_id = v_eu.empresa_id and origem = 'integracao';
  end if;
  insert into public.config_registros (empresa_id, usuario_id, usuario_nome, secao, acao, item, alteracoes)
  values (v_eu.empresa_id, v_eu.id, v_eu.nome, 'integracoes_api', case when v_antes.empresa_id is null then 'criou' else 'alterou' end,
          'Integração com o sistema do hospital', jsonb_strip_nulls(jsonb_build_object(
            'ativo', case when v_antes.ativo is distinct from v_ativo then jsonb_build_object('de', v_antes.ativo, 'para', v_ativo) end,
            'base_url', case when v_antes.base_url is distinct from v_url then jsonb_build_object('de', v_antes.base_url, 'para', v_url) end,
            'operacoes', case when v_antes.operacoes is distinct from v_ops then jsonb_build_object('de', '…', 'para', 'alteradas') end)));
end $$;

-- Segredo da API (token, chave ou senha): vai para o Vault; vazio = apaga
create or replace function public.definir_segredo_integracao(p_segredo text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_id uuid; v_s text := btrim(coalesce(p_segredo, ''));
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores configuram a integração.' using errcode = '42501';
  end if;
  if v_s <> '' and char_length(v_s) not between 4 and 4000 then
    raise exception 'Segredo inválido.' using errcode = '22023';
  end if;
  insert into public.integracoes_api (empresa_id, atualizado_por) values (v_eu.empresa_id, v_eu.id) on conflict (empresa_id) do nothing;
  select segredo_vault_id into v_id from public.integracoes_api where empresa_id = v_eu.empresa_id for update;
  if v_s = '' then
    if v_id is not null then delete from vault.secrets where id = v_id; end if;
    update public.integracoes_api set segredo_vault_id = null, segredo_em = null where empresa_id = v_eu.empresa_id;
  elsif v_id is null then
    v_id := vault.create_secret(v_s, 'ligazap_integracao_' || v_eu.empresa_id::text, 'Segredo da API do sistema de agenda');
    update public.integracoes_api set segredo_vault_id = v_id, segredo_em = now() where empresa_id = v_eu.empresa_id;
  else
    perform vault.update_secret(v_id, v_s);
    update public.integracoes_api set segredo_em = now() where empresa_id = v_eu.empresa_id;
  end if;
  insert into public.config_registros (empresa_id, usuario_id, usuario_nome, secao, acao, item, alteracoes)
  values (v_eu.empresa_id, v_eu.id, v_eu.nome, 'integracoes_api', 'alterou', 'Integração com o sistema do hospital',
          jsonb_build_object('token', jsonb_build_object('de', '•••', 'para', case when v_s = '' then 'removido' else 'novo segredo' end)));
end $$;

-- Para o BACKEND (service_role): segredo da API, lido do Vault
create or replace function public.segredo_integracao(p_empresa_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select d.decrypted_secret from public.integracoes_api i join vault.decrypted_secrets d on d.id = i.segredo_vault_id
  where i.empresa_id = p_empresa_id
$$;

-- Segredo dos eventos que o sistema do hospital manda para cá (admin): vai para o Vault e nunca volta para a tela
create or replace function public.definir_segredo_eventos_agenda(p_segredo text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_id uuid; v_s text := btrim(coalesce(p_segredo, ''));
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores configuram a integração.' using errcode = '42501';
  end if;
  if v_s <> '' and char_length(v_s) not between 16 and 4000 then
    raise exception 'O segredo dos eventos precisa ter pelo menos 16 caracteres.' using errcode = '22023';
  end if;
  insert into public.integracoes_api (empresa_id, atualizado_por) values (v_eu.empresa_id, v_eu.id) on conflict (empresa_id) do nothing;
  select eventos_vault_id into v_id from public.integracoes_api where empresa_id = v_eu.empresa_id for update;
  if v_s = '' then
    if v_id is not null then delete from vault.secrets where id = v_id; end if;
    update public.integracoes_api set eventos_vault_id = null, eventos_segredo_em = null where empresa_id = v_eu.empresa_id;
  elsif v_id is null then
    v_id := vault.create_secret(v_s, 'ligazap_eventos_agenda_' || v_eu.empresa_id::text, 'Segredo dos eventos do sistema de agenda');
    update public.integracoes_api set eventos_vault_id = v_id, eventos_segredo_em = now() where empresa_id = v_eu.empresa_id;
  else
    perform vault.update_secret(v_id, v_s);
    update public.integracoes_api set eventos_segredo_em = now() where empresa_id = v_eu.empresa_id;
  end if;
  insert into public.config_registros (empresa_id, usuario_id, usuario_nome, secao, acao, item, alteracoes)
  values (v_eu.empresa_id, v_eu.id, v_eu.nome, 'integracoes_api', 'alterou', 'Eventos do sistema do hospital',
          jsonb_build_object('segredo', jsonb_build_object('de', '•••', 'para', case when v_s = '' then 'removido' else 'novo segredo' end)));
end $$;

-- Para o BACKEND (service_role): segredo que confere a assinatura dos eventos
create or replace function public.segredo_eventos_agenda(p_empresa_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select d.decrypted_secret from public.integracoes_api i join vault.decrypted_secrets d on d.id = i.eventos_vault_id
  where i.empresa_id = p_empresa_id
$$;

-- Para o BACKEND (service_role): evento do sistema do hospital com uma mensagem pronta para o paciente.
-- Modo gratuito: só sai como mensagem automática na conversa com a janela de 24 h aberta (texto livre fora dela a
-- Meta não aceita). Sem contato, com opt-out ou com a janela fechada, só registra. Repetido = 'duplicado' (nada muda).
drop function if exists public.receber_evento_agenda(uuid, text, text, text, text);
create or replace function public.receber_evento_agenda(p_empresa_id uuid, p_evento_id text, p_tipo text, p_telefone text, p_mensagem text,
  p_dados jsonb default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_d    text := regexp_replace(coalesce(p_telefone, ''), '\D', '', 'g');
  v_num  text; v_vars text[]; v_c public.contatos; v_at uuid; v_res text; v_id bigint; v_ext text; v_ini timestamptz;
  v_tof  text; v_ate timestamptz;
begin
  if p_empresa_id is null or not exists (select 1 from public.empresas where id = p_empresa_id) then
    raise exception 'Empresa não encontrada.' using errcode = '22023';
  end if;
  insert into public.integracao_eventos_recebidos (empresa_id, evento_id, tipo, resultado)
  values (p_empresa_id, left(btrim(coalesce(p_evento_id, '')), 80), left(coalesce(p_tipo, ''), 60), 'sem_mensagem')
  on conflict (empresa_id, evento_id) do nothing returning id into v_id;
  if v_id is null then return 'duplicado'; end if;

  if btrim(coalesce(p_mensagem, '')) = '' then
    v_res := 'sem_mensagem';
  else
    -- telefone do Brasil (+55 DDD número), com e sem o nono dígito
    if v_d ~ '^55[0-9]{10,11}$' then
      v_num := substr(v_d, 3);
      v_vars := array[v_num];
      if char_length(v_num) = 11 and substr(v_num, 3, 1) = '9' then v_vars := v_vars || (substr(v_num, 1, 2) || substr(v_num, 4)); end if;
      if char_length(v_num) = 10 then v_vars := v_vars || (substr(v_num, 1, 2) || '9' || substr(v_num, 3)); end if;
      select * into v_c from public.contatos where empresa_id = p_empresa_id and ddi = '55' and numero_telefone = any (v_vars) limit 1;
    end if;
    if v_c.id is null then
      v_res := 'sem_contato';
    elsif v_c.opt_out_em is not null then
      v_res := 'opt_out';
    else
      select a.id into v_at from public.atendimentos a
       where a.empresa_id = p_empresa_id and a.contato_id = v_c.id and a.ultima_msg_cliente_em > now() - interval '24 hours'
       order by a.ultima_msg_cliente_em desc limit 1;
      v_res := case when v_at is not null and privado.fn_enviar_automatica(v_at, left(p_mensagem, 4096), null::public.usuarios)
                    then 'enviado' else 'janela_fechada' end;
    end if;
  end if;
  update public.integracao_eventos_recebidos set resultado = v_res where id = v_id;
  -- Lembrete do dia: a conversa passa a esperar a resposta 1 ou 2 (ver fn_processar_lembrete_dia)
  v_ext := left(btrim(coalesce(p_dados ->> 'id', '')), 100);
  if v_res = 'enviado' and p_tipo = 'appointment.same_day_reminder' and v_ext <> '' then
    if coalesce(p_dados ->> 'inicio', '') ~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}' then
      begin v_ini := (p_dados ->> 'inicio')::timestamptz; exception when others then v_ini := null; end;
    end if;
    insert into public.integracao_lembretes_dia (empresa_id, atendimento_id, consulta_id, externo_id, protocolo, inicio)
    values (p_empresa_id, v_at,
            (select q.id from public.consultas q where q.empresa_id = p_empresa_id and q.externo_id = v_ext and q.contato_id = v_c.id),
            v_ext, left(nullif(btrim(coalesce(p_dados ->> 'protocolo', '')), ''), 40), v_ini)
    on conflict (empresa_id, externo_id) do update
       set atendimento_id = excluded.atendimento_id, consulta_id = excluded.consulta_id, inicio = excluded.inicio,
           enviado_em = now(), resposta = null, respondido_em = null;
  end if;
  -- Oferta de vaga: a conversa passa a esperar 1 (aceitar) ou 2 (recusar) até o prazo (ver fn_processar_oferta)
  v_tof := p_dados ->> 'tipo';
  if v_res = 'enviado' and p_tipo in ('waitlist.slot_offered', 'appointment.earlier_slot_offered', 'standby.slot_available')
     and v_tof in ('lista_espera', 'antecipacao', 'sobreaviso') and v_ext <> '' then
    if coalesce(p_dados ->> 'responder_ate', '') ~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}' then
      begin v_ate := (p_dados ->> 'responder_ate')::timestamptz; exception when others then v_ate := null; end;
    end if;
    insert into public.integracao_ofertas (empresa_id, atendimento_id, tipo, externo_id, slot_token, telefone, responder_ate)
    values (p_empresa_id, v_at, v_tof, v_ext, left(nullif(p_dados ->> 'slot_token', ''), 2000), '+' || v_d,
            least(coalesce(v_ate, now() + interval '24 hours'), now() + interval '24 hours'))
    on conflict (empresa_id, tipo, externo_id) do update
       set atendimento_id = excluded.atendimento_id, slot_token = excluded.slot_token, telefone = excluded.telefone,
           responder_ate = excluded.responder_ate, enviado_em = now(), resposta = null, respondido_em = null, resultado = null,
           processado_em = null, tentativas = 0, proxima_tentativa_em = null, erro = null;
  end if;
  -- Aviso com resposta livre: a próxima mensagem do paciente vai para a equipe com o resumo (ver fn_processar_aviso_agenda)
  if v_res = 'enviado' and p_tipo in ('discharge.followup_needed', 'callback.unreachable', 'appointment.companion_reminder', 'appointment.no_show',
                                      'screening.invitation', 'patient.reactivation', 'task_force.invitation', 'lab.critical_followup',
                                      'fit_in_request.declined', 'report.ready')
     and v_tof in ('retorno_pos_alta', 'ligacao_sem_sucesso', 'acompanhante', 'falta', 'rastreamento', 'reativacao', 'mutirao', 'valor_critico', 'encaixe_recusado', 'laudo') and v_ext <> ''
     and btrim(coalesce(p_dados ->> 'resumo', '')) <> '' then
    insert into public.integracao_avisos (empresa_id, atendimento_id, tipo, externo_id, resumo)
    values (p_empresa_id, v_at, v_tof, v_ext, left(btrim(p_dados ->> 'resumo'), 500))
    on conflict (empresa_id, tipo, externo_id) do update
       set atendimento_id = excluded.atendimento_id, resumo = excluded.resumo, enviado_em = now(), respondido_em = null;
  end if;
  return v_res;
end $$;

-- Resposta à oferta de vaga: "1" aceita, "2" recusa. true = tratado (não segue para assistente/menu/fila). Com a operação
-- responderOferta do conector, o backend leva a resposta ao sistema do hospital e responde ao paciente com o resultado
-- (public.concluir_oferta_agenda); sem ela, a equipe recebe a conversa com o resumo. Um lembrete do dia mais novo
-- que a oferta tem a vez.
create or replace function privado.fn_processar_oferta(p_atendimento_id uuid, p_texto text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_n    int := case when coalesce(p_texto, '') ~ '^\s*1\s*$' then 1 when coalesce(p_texto, '') ~ '^\s*2\s*$' then 2 end;
  v_o    public.integracao_ofertas;
  v_emp  public.empresas;
  v_api  boolean;
  v_nome text;
begin
  if v_n is null then return false; end if;
  select * into v_o from public.integracao_ofertas
   where atendimento_id = p_atendimento_id and resposta is null and enviado_em > now() - interval '24 hours'
     and (responder_ate is null or responder_ate > now())
   order by enviado_em desc limit 1 for update;
  if not found then return false; end if;
  if exists (select 1 from public.integracao_lembretes_dia l
              where l.atendimento_id = p_atendimento_id and l.resposta is null and l.enviado_em > v_o.enviado_em
                and l.enviado_em > now() - interval '12 hours' and (l.inicio is null or l.inicio > now())) then
    return false;
  end if;
  select * into v_emp from public.empresas where id = v_o.empresa_id;
  select coalesce(i.ativo and i.base_url is not null and i.operacoes ? 'responderOferta', false) into v_api
    from public.integracoes_api i where i.empresa_id = v_o.empresa_id;
  v_nome := case v_o.tipo when 'lista_espera' then 'vaga da lista de espera' when 'antecipacao' then 'vaga mais cedo' else 'vaga de hoje (sobreaviso)' end;
  if coalesce(v_api, false) then
    update public.integracao_ofertas set resposta = case v_n when 1 then 'aceitar' else 'recusar' end, respondido_em = now() where id = v_o.id;
    perform privado.fn_registrar_sistema(p_atendimento_id, 'Oferta de ' || v_nome || ': o paciente respondeu ' || v_n ||
      case v_n when 1 then ' (quer a vaga)' else ' (recusou)' end || '. Enviando ao sistema do hospital.');
    if v_n = 1 then
      perform privado.fn_enviar_automatica(p_atendimento_id, '⏳ Recebemos o seu "1". Estamos confirmando a vaga e já respondemos aqui.', null::public.usuarios);
    end if;
    return true;
  end if;
  -- Sem a operação no conector: a equipe registra no sistema do hospital
  update public.integracao_ofertas set resposta = case v_n when 1 then 'aceitar' else 'recusar' end, respondido_em = now(),
         resultado = 'equipe', processado_em = now() where id = v_o.id;
  perform privado.fn_registrar_sistema(p_atendimento_id, 'Oferta de ' || v_nome || ': o paciente ' ||
    case v_n when 1 then 'quer a vaga' else 'recusou' end || '. Registre no sistema do hospital.');
  update public.atendimentos set
         assistente_resumo = left('Oferta de ' || v_nome || ': o paciente ' || case v_n when 1 then 'respondeu 1 e quer a vaga'
           else 'respondeu 2 e recusou' end || '. Registre no sistema do hospital.', 2000),
         departamento_id = coalesce(departamento_id, v_emp.assistente_departamento_id)
   where id = p_atendimento_id;
  perform privado.fn_enviar_automatica(p_atendimento_id, case v_n when 1 then '✅ Obrigado! Avisamos a recepção, que vai confirmar a vaga com você.'
    else 'Tudo bem, avisamos a recepção. Obrigado por responder.' end, null::public.usuarios);
  return false;    -- segue para a fila da equipe
end $$;

-- Para o BACKEND: o resultado da resposta à oferta no sistema do hospital. Grava, responde ao paciente com a mensagem do
-- hospital e registra na conversa; se não deu certo, deixa o resumo para a equipe. Idempotente (só a primeira vale).
create or replace function public.concluir_oferta_agenda(p_empresa_id uuid, p_id bigint, p_resultado text, p_mensagem text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_o   public.integracao_ofertas;
  v_emp public.empresas;
  v_ok  boolean := p_resultado in ('aceita', 'recusada', 'encerrada');
begin
  if p_resultado is null or p_resultado not in ('aceita', 'recusada', 'encerrada', 'indisponivel', 'nao_autorizado', 'nao_encontrada', 'falhou') then
    raise exception 'Resultado inválido.' using errcode = '22023';
  end if;
  update public.integracao_ofertas set resultado = p_resultado, processado_em = now(), erro = null, proxima_tentativa_em = null
   where id = p_id and empresa_id = p_empresa_id and resposta is not null and processado_em is null
  returning * into v_o;
  if not found then return false; end if;
  if btrim(coalesce(p_mensagem, '')) <> '' then
    perform privado.fn_enviar_automatica(v_o.atendimento_id, left(p_mensagem, 4096), null::public.usuarios);
  end if;
  perform privado.fn_registrar_sistema(v_o.atendimento_id, 'Oferta de vaga: resultado no sistema do hospital = ' || p_resultado || '.');
  if not v_ok then
    select * into v_emp from public.empresas where id = v_o.empresa_id;
    update public.atendimentos set
           assistente_resumo = left('Oferta de vaga: a resposta ' || case v_o.resposta when 'aceitar' then '1 (quer a vaga)' else '2 (recusou)' end ||
             ' não foi confirmada pelo sistema do hospital (' || p_resultado || '). Fale com o paciente.', 2000),
           departamento_id = coalesce(departamento_id, v_emp.assistente_departamento_id)
     where id = v_o.atendimento_id;
  end if;
  return true;
end $$;

-- Resposta ao lembrete do dia: "1" confirma, "2" avisa que não vem. true = tratado (não segue para assistente/menu/fila).
-- Com a consulta ligada: confirma ou cancela aqui (o evento vai ao sistema do hospital pelo conector). Sem ela: a
-- equipe recebe a conversa com o resumo e registra no sistema do hospital.
create or replace function privado.fn_processar_lembrete_dia(p_atendimento_id uuid, p_texto text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_n   int := case when coalesce(p_texto, '') ~ '^\s*1\s*$' then 1 when coalesce(p_texto, '') ~ '^\s*2\s*$' then 2 end;
  v_l   public.integracao_lembretes_dia;
  v_c   public.consultas;
  v_emp public.empresas;
  v_h   text;
begin
  if v_n is null then return false; end if;
  select * into v_l from public.integracao_lembretes_dia
   where atendimento_id = p_atendimento_id and resposta is null and enviado_em > now() - interval '12 hours'
     and (inicio is null or inicio > now())
   order by enviado_em desc limit 1 for update;
  if not found then return false; end if;
  select * into v_emp from public.empresas where id = v_l.empresa_id;
  v_h := case when v_l.inicio is null then '' else ' das ' || to_char(v_l.inicio at time zone coalesce(v_emp.fuso, 'America/Fortaleza'), 'HH24:MI') end;
  if v_l.consulta_id is not null then
    select * into v_c from public.consultas where id = v_l.consulta_id and status in ('agendada', 'confirmada') and inicio > now() for update;
  end if;

  if v_c.id is not null and v_n = 1 then
    if v_c.status = 'agendada' then
      update public.consultas set status = 'confirmada', status_em = now() where id = v_c.id returning * into v_c;
      perform privado.fn_agenda_evento(v_c, 'status');
    end if;
    update public.integracao_lembretes_dia set resposta = 'confirmou', respondido_em = now() where id = v_l.id;
    perform privado.fn_enviar_automatica(p_atendimento_id, '✅ Presença confirmada para hoje' || v_h || '. Até já!', null::public.usuarios);
    perform privado.fn_registrar_sistema(p_atendimento_id, 'Paciente confirmou pelo lembrete do dia a consulta ' || v_c.codigo);
    return true;
  elsif v_c.id is not null then
    v_c := privado.fn_agenda_cancelar(v_c.id, v_c.empresa_id, 'Paciente avisou pelo lembrete do dia que não vem');
    update public.integracao_lembretes_dia set resposta = 'cancelou', respondido_em = now() where id = v_l.id;
    perform privado.fn_enviar_automatica(p_atendimento_id,
      'Tudo bem, cancelamos o seu horário de hoje' || v_h || ' e a vaga vai para outro paciente. Para marcar outro dia, é só responder aqui.', null::public.usuarios);
    perform privado.fn_registrar_sistema(p_atendimento_id, 'Paciente avisou pelo lembrete do dia que não vem: consulta ' || v_c.codigo || ' cancelada');
    return true;
  end if;

  -- Sem a consulta ligada: a equipe registra no sistema do hospital
  update public.integracao_lembretes_dia set resposta = 'equipe', respondido_em = now() where id = v_l.id;
  perform privado.fn_registrar_sistema(p_atendimento_id, 'Lembrete do dia: o paciente ' ||
    case v_n when 1 then 'confirmou presença' else 'avisou que não vem' end || coalesce(' (protocolo ' || v_l.protocolo || ')', '') ||
    '. Registre no sistema do hospital.');
  update public.atendimentos set
         assistente_resumo = left('Lembrete do dia: o paciente ' || case v_n when 1 then 'confirmou presença' else 'avisou que não vem' end ||
           ' no atendimento' || v_h || coalesce(' (protocolo ' || v_l.protocolo || ')', '') || '. Registre no sistema do hospital.', 2000),
         departamento_id = coalesce(departamento_id, v_emp.assistente_departamento_id)
   where id = p_atendimento_id;
  perform privado.fn_enviar_automatica(p_atendimento_id, case v_n when 1 then '✅ Obrigado! Avisamos a recepção que você vem.'
    else 'Tudo bem, avisamos a recepção que você não vem hoje. Para marcar outro dia, é só responder aqui.' end, null::public.usuarios);
  return false;    -- segue para a fila da equipe
end $$;

-- Resposta a um aviso do sistema do hospital que pede resposta livre (integracao_avisos): a primeira mensagem do paciente em
-- até 48 h vai direto para a equipe (sem menu nem assistente), com o resumo do aviso na conversa. Devolve false: segue para a
-- fila. Avisos mais novos têm a vez; só um por resposta.
create or replace function privado.fn_processar_aviso_agenda(p_atendimento_id uuid, p_texto text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_a   public.integracao_avisos;
  v_emp public.empresas;
  v_tel text;
  v_api boolean := false;
begin
  if btrim(coalesce(p_texto, '')) = '' then return false; end if;
  select * into v_a from public.integracao_avisos
   where atendimento_id = p_atendimento_id and respondido_em is null and enviado_em > now() - interval '48 hours'
   order by enviado_em desc limit 1 for update;
  if not found then return false; end if;
  update public.integracao_avisos set respondido_em = now()
   where atendimento_id = p_atendimento_id and respondido_em is null;
  select * into v_emp from public.empresas where id = v_a.empresa_id;
  -- Com a operação pedidoConversa: a resposta à falta entra na busca ativa do hospital e a resposta a um convite (rastreamento,
  -- reativação, mutirão, valor crítico, encaixe recusado, laudo) na aba Respostas do WhatsApp; o hospital responde ao paciente
  if v_a.tipo in ('falta', 'rastreamento', 'reativacao', 'mutirao', 'valor_critico', 'encaixe_recusado', 'laudo') and exists (select 1 from public.integracoes_api i where i.empresa_id = v_a.empresa_id and i.ativo
                                       and i.base_url is not null and i.operacoes ? 'pedidoConversa') then
    select '+' || c.ddi || c.numero_telefone into v_tel
      from public.atendimentos a join public.contatos c on c.id = a.contato_id where a.id = p_atendimento_id;
    if v_tel ~ '^\+[0-9]{10,15}$' then
      insert into public.integracao_pedidos_conversa (empresa_id, atendimento_id, tipo, telefone, texto, assunto, referencia)
      values (v_a.empresa_id, p_atendimento_id, case when v_a.tipo = 'falta' then 'faltoso' else 'resposta' end, v_tel, left(btrim(p_texto), 1000),
              case when v_a.tipo <> 'falta' then v_a.tipo end, case when v_a.tipo <> 'falta' then left(v_a.externo_id, 100) end);
      v_api := true;
    end if;
  end if;
  perform privado.fn_registrar_sistema(p_atendimento_id, v_a.resumo || ' O paciente respondeu ao aviso: siga com ele por aqui.'
    || case when v_api and v_a.tipo = 'falta' then ' A resposta foi registrada na busca ativa do sistema do hospital.'
            when v_api then ' A resposta foi registrada no sistema do hospital (aba Respostas do WhatsApp).' else '' end);
  update public.atendimentos set
         assistente_resumo = left(v_a.resumo || ' O paciente respondeu ao aviso.', 2000),
         departamento_id = coalesce(departamento_id, v_emp.assistente_departamento_id),
         -- sem departamento definido: não abre o menu de boas-vindas (a conversa já tem assunto)
         menu_status = case when departamento_id is null and v_emp.assistente_departamento_id is null
                            then coalesce(menu_status, 'escolhido') else menu_status end
   where id = p_atendimento_id;
  if not v_api then    -- com a API, quem responde é o sistema do hospital
    perform privado.fn_enviar_automatica(p_atendimento_id, '✅ Recebemos! A equipe do hospital continua com você por aqui.', null::public.usuarios);
  end if;
  return false;    -- segue para a fila da equipe
end $$;

-- Pedido do paciente que o sistema do hospital atende (integracao_pedidos_conversa), só com a operação pedidoConversa:
--  - "meus agendamentos", "meus dados", "portal"...: o link pessoal do portal do paciente;
--  - "código de indicação ABC123", "cupom ABC123": registra a indicação no atendimento particular;
--  - o CPF (11 números) logo depois de "mais de um paciente com este número": o link do titular.
-- true = tratado (não segue para assistente/menu/fila); o backend leva ao hospital e responde ao paciente.
create or replace function privado.fn_processar_pedido_conversa(p_atendimento_id uuid, p_texto text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_t    text := privado.fn_assistente_norm(p_texto);
  v_at   public.atendimentos;
  v_tel  text;
  v_tipo text;
  v_cpf  text;
  v_cod  text;
  v_m    text[];
begin
  if btrim(coalesce(p_texto, '')) = '' or char_length(p_texto) > 80 then return false; end if;
  select * into v_at from public.atendimentos where id = p_atendimento_id;
  if not exists (select 1 from public.integracoes_api i where i.empresa_id = v_at.empresa_id and i.ativo and i.base_url is not null
                   and i.operacoes ? 'pedidoConversa') then
    return false;
  end if;
  if p_texto ~ '^\s*[0-9.\s-]+\s*$' and char_length(regexp_replace(p_texto, '\D', '', 'g')) = 11
     and exists (select 1 from public.integracao_pedidos_conversa p
                  where p.atendimento_id = p_atendimento_id and p.tipo = 'portal' and p.resultado = 'varios_pacientes'
                    and p.processado_em > now() - interval '30 minutes'
                    and not exists (select 1 from public.integracao_pedidos_conversa q where q.atendimento_id = p_atendimento_id and q.id > p.id)) then
    v_tipo := 'portal';
    v_cpf := regexp_replace(p_texto, '\D', '', 'g');
  elsif v_t in ('portal', 'portal do paciente', 'meu portal', 'link do portal', 'acessar o portal', 'meus agendamentos',
                'minhas consultas', 'meus exames', 'meus laudos', 'meus resultados', 'meus dados') then
    v_tipo := 'portal';
  else
    v_m := regexp_match(v_t, '^(?:meu )?(?:codigo de indicacao|codigo indicacao|cupom|indicacao)(?: e)? ([a-z0-9]{3,20})$');
    if v_m is not null then
      v_tipo := 'indicacao';
      v_cod := upper(v_m[1]);
    end if;
  end if;
  if v_tipo is null then return false; end if;
  if exists (select 1 from public.integracao_pedidos_conversa p where p.atendimento_id = p_atendimento_id and p.tipo = v_tipo
               and p.processado_em is null and p.criado_em > now() - interval '10 minutes') then
    perform privado.fn_enviar_automatica(p_atendimento_id, '⏳ Já estamos cuidando do seu pedido e respondemos aqui.', null::public.usuarios);
    return true;
  end if;
  select '+' || c.ddi || c.numero_telefone into v_tel from public.contatos c where c.id = v_at.contato_id;
  if v_tel is null or v_tel !~ '^\+[0-9]{10,15}$' then return false; end if;
  insert into public.integracao_pedidos_conversa (empresa_id, atendimento_id, tipo, telefone, cpf, codigo)
  values (v_at.empresa_id, p_atendimento_id, v_tipo, v_tel, v_cpf, v_cod);
  perform privado.fn_registrar_sistema(p_atendimento_id, case v_tipo
    when 'portal' then 'O paciente pediu o link do portal: pedido enviado ao sistema do hospital.'
    else 'O paciente informou o código de indicação ' || v_cod || ': pedido enviado ao sistema do hospital.' end);
  perform privado.fn_enviar_automatica(p_atendimento_id, case v_tipo
    when 'portal' then '⏳ Um instante: já enviamos aqui o link do seu portal.'
    else '⏳ Um instante: estamos registrando o código ' || v_cod || '.' end, null::public.usuarios);
  return true;
end $$;

-- Para o BACKEND: o resultado do pedido da conversa no sistema do hospital. Grava (apagando o CPF e o texto), responde ao
-- paciente com a mensagem de lá e registra na conversa; se não deu certo, deixa o resumo para a equipe. Só a primeira vale.
create or replace function public.concluir_pedido_conversa(p_empresa_id uuid, p_id bigint, p_resultado text, p_mensagem text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_p   public.integracao_pedidos_conversa;
  v_emp public.empresas;
  v_nome text;
begin
  if p_resultado is null or p_resultado !~ '^[a-z_]{1,40}$' then
    raise exception 'Resultado inválido.' using errcode = '22023';
  end if;
  update public.integracao_pedidos_conversa set resultado = p_resultado, processado_em = now(), erro = null, proxima_tentativa_em = null,
         cpf = null, texto = null
   where id = p_id and empresa_id = p_empresa_id and processado_em is null
  returning * into v_p;
  if not found then return false; end if;
  if btrim(coalesce(p_mensagem, '')) <> '' then
    perform privado.fn_enviar_automatica(v_p.atendimento_id, left(p_mensagem, 4096), null::public.usuarios);
  end if;
  v_nome := case v_p.tipo when 'portal' then 'Link do portal' when 'indicacao' then 'Código de indicação' else 'Resposta à falta' end;
  perform privado.fn_registrar_sistema(v_p.atendimento_id, v_nome || ': resultado no sistema do hospital = ' || p_resultado || '.');
  if v_p.tipo <> 'faltoso' and p_resultado in ('nao_encontrado', 'cadastro_incompleto', 'indisponivel', 'falhou') then
    select * into v_emp from public.empresas where id = v_p.empresa_id;
    update public.atendimentos set
           assistente_resumo = left(v_nome || ': o sistema do hospital não atendeu o pedido (' || p_resultado || '). Fale com o paciente.', 2000),
           departamento_id = coalesce(departamento_id, v_emp.assistente_departamento_id)
     where id = v_p.atendimento_id;
  end if;
  return true;
end $$;

-- Para o BACKEND: configuração automática. Com a operação lerConfiguracao, o sistema do hospital informa as operações
-- (GET /configuracao) e elas substituem as salvas, conferidas pelas mesmas regras da tela. A URL base, a autenticação e o
-- segredo nunca mudam por aqui. A própria lerConfiguracao fica sempre. Devolve as operações que entraram e as que saíram.
create or replace function public.integracao_aplicar_configuracao(p_empresa_id uuid, p_operacoes jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_i    public.integracoes_api;
  v_ops  jsonb;
  v_novas text[];
  v_sairam text[];
begin
  if jsonb_typeof(p_operacoes) is distinct from 'object' or p_operacoes = '{}'::jsonb then
    raise exception 'Operações inválidas.' using errcode = '22023';
  end if;
  select * into v_i from public.integracoes_api where empresa_id = p_empresa_id for update;
  if not found or not (v_i.operacoes ? 'lerConfiguracao') then return null; end if;
  -- ignora o que esta versão do LigaZap ainda não conhece (o hospital pode estar à frente)
  select coalesce(jsonb_object_agg(k, o), '{}') into v_ops from jsonb_each(p_operacoes) as e(k, o)
   where k = any (privado.fn_integracao_operacoes()) and k <> 'lerConfiguracao';
  v_ops := v_ops || jsonb_build_object('lerConfiguracao', v_i.operacoes -> 'lerConfiguracao');
  perform privado.fn_validar_operacoes(v_ops);
  if v_ops = v_i.operacoes then return jsonb_build_object('alterou', false); end if;
  select coalesce(array_agg(k order by k), '{}') into v_novas from jsonb_object_keys(v_ops) k where not v_i.operacoes ? k;
  select coalesce(array_agg(k order by k), '{}') into v_sairam from jsonb_object_keys(v_i.operacoes) k where not v_ops ? k;
  update public.integracoes_api set operacoes = v_ops, atualizado_em = now() where empresa_id = p_empresa_id;
  insert into public.config_registros (empresa_id, usuario_id, usuario_nome, secao, acao, item, alteracoes)
  values (p_empresa_id, null, 'Sistema do hospital (configuração automática)', 'integracoes_api', 'alterou',
          'Integração com o sistema do hospital', jsonb_build_object('operacoes',
            jsonb_strip_nulls(jsonb_build_object('novas', nullif(to_jsonb(v_novas), '[]'::jsonb), 'sairam', nullif(to_jsonb(v_sairam), '[]'::jsonb),
                                                 'alteradas', 'sim'))));
  return jsonb_build_object('alterou', true, 'novas', to_jsonb(v_novas), 'sairam', to_jsonb(v_sairam));
end $$;

-- Há trabalho para o conector? (pg_cron só chama o backend quando sim)
create or replace function privado.fn_ha_integracao_pendente()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.integracoes_api i
    where i.ativo and i.base_url is not null and (
      i.sincronizar_ja
      or (i.sincronizar_catalogo and coalesce(i.catalogo_em, '-infinity') < now() - interval '1 hour')
      or (i.operacoes ? 'lerConfiguracao' and coalesce(i.config_em, '-infinity') < now() - interval '1 hour')
      or (i.sincronizar_ocupados and i.operacoes ? 'listarOcupados' and coalesce(i.ocupados_em, '-infinity') < now() - interval '5 minutes')
      or exists (select 1 from public.agenda_eventos e where e.empresa_id = i.empresa_id and e.processado_em is null
                 and e.criado_em >= i.ativado_em and e.tentativas < 10 and coalesce(e.proxima_tentativa_em, '-infinity') <= now())
      or (i.operacoes ? 'enviarPedido' and exists (select 1 from public.solicitacoes_agendamento s where s.empresa_id = i.empresa_id
                 and s.integracao_enviado_em is null and s.criado_em >= i.ativado_em and s.integracao_tentativas < 10))
      or (i.operacoes ? 'responderOferta' and exists (select 1 from public.integracao_ofertas o where o.empresa_id = i.empresa_id
                 and o.resposta is not null and o.processado_em is null and o.tentativas < 5
                 and coalesce(o.proxima_tentativa_em, '-infinity') <= now()))
      or (i.operacoes ? 'pedidoConversa' and exists (select 1 from public.integracao_pedidos_conversa p where p.empresa_id = i.empresa_id
                 and p.processado_em is null and p.tentativas < 5 and coalesce(p.proxima_tentativa_em, '-infinity') <= now()))))
$$;

-- Para o BACKEND: catálogo vindo do sistema do hospital. Liga por externo_id (ou pelo mesmo nome, na primeira vez),
-- atualiza o nome e desativa o que sumiu de lá. Itens: [{ id, nome, tipo?, especialidade_id?, registro?, ativo? }]
create or replace function public.integracao_aplicar_catalogo(p_empresa_id uuid, p_tipo text, p_itens jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  it jsonb; v_ext text; v_nome text; v_id uuid; v_esp uuid; v_ok text[] := '{}';
  v_criados int := 0; v_atual int := 0; v_ign int := 0; v_desat int := 0;
begin
  if p_tipo not in ('especialidades', 'convenios', 'profissionais') or jsonb_typeof(p_itens) <> 'array' then
    raise exception 'Catálogo inválido.' using errcode = '22023';
  end if;
  for it in select * from jsonb_array_elements(p_itens) limit 2000 loop
    v_ext := left(nullif(btrim(it ->> 'id'), ''), 100);
    v_nome := left(nullif(btrim(regexp_replace(coalesce(it ->> 'nome', ''), '\s+', ' ', 'g')), ''), case when p_tipo = 'profissionais' then 120 else 80 end);
    if v_ext is null or v_nome is null then v_ign := v_ign + 1; continue; end if;
    begin
      if p_tipo = 'especialidades' then
        select id into v_id from public.especialidades where empresa_id = p_empresa_id and externo_id = v_ext;
        if v_id is null then
          select id into v_id from public.especialidades where empresa_id = p_empresa_id and externo_id is null and lower(nome) = lower(v_nome);
        end if;
        if v_id is null then
          insert into public.especialidades (empresa_id, nome, externo_id, tipo)
          values (p_empresa_id, v_nome, v_ext, case when it ->> 'tipo' = 'exame' then 'exame' else 'consulta' end);
          v_criados := v_criados + 1;
        else
          update public.especialidades set nome = v_nome, externo_id = v_ext, ativo = coalesce((it ->> 'ativo')::boolean, true),
                 tipo = case when it ->> 'tipo' in ('consulta', 'exame') then it ->> 'tipo' else tipo end
           where id = v_id;
          v_atual := v_atual + 1;
        end if;
      elsif p_tipo = 'convenios' then
        select id into v_id from public.convenios where empresa_id = p_empresa_id and externo_id = v_ext;
        if v_id is null then
          select id into v_id from public.convenios where empresa_id = p_empresa_id and externo_id is null and lower(nome) = lower(v_nome);
        end if;
        if v_id is null then
          insert into public.convenios (empresa_id, nome, externo_id) values (p_empresa_id, v_nome, v_ext);
          v_criados := v_criados + 1;
        else
          update public.convenios set nome = v_nome, externo_id = v_ext, ativo = coalesce((it ->> 'ativo')::boolean, true) where id = v_id;
          v_atual := v_atual + 1;
        end if;
      else
        select id into v_esp from public.especialidades where empresa_id = p_empresa_id and externo_id = nullif(it ->> 'especialidade_id', '');
        if v_esp is null then v_ign := v_ign + 1; continue; end if;
        select id into v_id from public.profissionais where empresa_id = p_empresa_id and externo_id = v_ext;
        if v_id is null then
          select id into v_id from public.profissionais where empresa_id = p_empresa_id and externo_id is null
             and lower(nome) = lower(v_nome) and especialidade_id = v_esp;
        end if;
        if v_id is null then
          insert into public.profissionais (empresa_id, nome, especialidade_id, externo_id, registro)
          values (p_empresa_id, v_nome, v_esp, v_ext, left(nullif(btrim(it ->> 'registro'), ''), 40));
          v_criados := v_criados + 1;
        else
          update public.profissionais set nome = v_nome, especialidade_id = v_esp, externo_id = v_ext,
                 registro = coalesce(left(nullif(btrim(it ->> 'registro'), ''), 40), registro),
                 ativo = coalesce((it ->> 'ativo')::boolean, true)
           where id = v_id;
          v_atual := v_atual + 1;
        end if;
      end if;
      v_ok := v_ok || v_ext;
    exception when unique_violation or check_violation or foreign_key_violation then
      v_ign := v_ign + 1;
    end;
    v_id := null;
  end loop;
  -- O que sumiu do sistema do hospital fica desativado (nunca apagado: há consultas ligadas)
  if cardinality(v_ok) > 0 then
    if p_tipo = 'especialidades' then
      update public.especialidades set ativo = false where empresa_id = p_empresa_id and externo_id is not null and ativo and not externo_id = any (v_ok);
    elsif p_tipo = 'convenios' then
      update public.convenios set ativo = false where empresa_id = p_empresa_id and externo_id is not null and ativo and not externo_id = any (v_ok);
    else
      update public.profissionais set ativo = false where empresa_id = p_empresa_id and externo_id is not null and ativo and not externo_id = any (v_ok);
    end if;
    get diagnostics v_desat = row_count;
  end if;
  return jsonb_build_object('criados', v_criados, 'atualizados', v_atual, 'desativados', v_desat, 'ignorados', v_ign);
end $$;

-- Para o BACKEND: horários ocupados no sistema do hospital viram bloqueios (refeitos na janela consultada).
-- Itens: [{ profissional_id (id de lá), inicio, fim }]
create or replace function public.integracao_aplicar_ocupados(p_empresa_id uuid, p_de timestamptz, p_ate timestamptz, p_itens jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_n int := 0; v_ign int := 0;
begin
  if p_ate <= p_de or p_ate - p_de > interval '91 days' or jsonb_typeof(p_itens) <> 'array' then
    raise exception 'Janela inválida.' using errcode = '22023';
  end if;
  delete from public.agenda_bloqueios where empresa_id = p_empresa_id and origem = 'integracao' and inicio < p_ate and fim > p_de;
  insert into public.agenda_bloqueios (empresa_id, profissional_id, inicio, fim, motivo, origem)
  select p_empresa_id, p.id, x.inicio, x.fim, 'Ocupado no sistema do hospital', 'integracao'
  from (select (it ->> 'profissional_id') as ext, privado.fn_ts_ou_nulo(it ->> 'inicio') as inicio, privado.fn_ts_ou_nulo(it ->> 'fim') as fim
        from jsonb_array_elements(p_itens) it limit 20000) x
  join public.profissionais p on p.empresa_id = p_empresa_id and p.externo_id = x.ext
  where x.inicio is not null and x.fim > x.inicio and x.fim - x.inicio <= interval '24 hours' and x.fim > p_de and x.inicio < p_ate;
  get diagnostics v_n = row_count;
  select count(*) - v_n into v_ign from jsonb_array_elements(p_itens);
  return jsonb_build_object('bloqueios', v_n, 'ignorados', greatest(v_ign, 0));
end $$;

-- Grade do sistema do hospital (listarGrade). Os profissionais ligados à integração (com externo_id) passam a ter
-- SÓ a grade de lá: a grade da equipe deles e a grade anterior da integração são trocadas pela lista recebida.
-- Itens: profissional_id (id lá), dia_semana (0 = domingo), hora_inicio, hora_fim (HH:MM), duracao_min (5–240).
create or replace function public.integracao_aplicar_grade(p_empresa_id uuid, p_itens jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_n int := 0; v_total int := 0;
begin
  if jsonb_typeof(p_itens) <> 'array' then raise exception 'Grade inválida.' using errcode = '22023'; end if;
  select count(*) into v_total from jsonb_array_elements(p_itens);
  delete from public.agenda_grade g
   where g.empresa_id = p_empresa_id
     and (g.origem = 'integracao'
          or g.profissional_id in (select p.id from public.profissionais p where p.empresa_id = p_empresa_id and p.externo_id is not null));
  insert into public.agenda_grade (empresa_id, profissional_id, dia_semana, hora_inicio, hora_fim, duracao_min, origem)
  select p_empresa_id, p.id, x.dia, x.ini, x.fim, x.dur, 'integracao'
  from (select it ->> 'profissional_id' as ext,
               case when (it ->> 'dia_semana') ~ '^[0-6]$' then (it ->> 'dia_semana')::smallint end as dia,
               case when (it ->> 'hora_inicio') ~ '^\d{2}:\d{2}(:\d{2})?$' then (it ->> 'hora_inicio')::time end as ini,
               case when (it ->> 'hora_fim') ~ '^\d{2}:\d{2}(:\d{2})?$' then (it ->> 'hora_fim')::time end as fim,
               case when (it ->> 'duracao_min') ~ '^\d{1,3}$' then (it ->> 'duracao_min')::smallint end as dur
          from jsonb_array_elements(p_itens) it limit 5000) x
  join public.profissionais p on p.empresa_id = p_empresa_id and p.externo_id = x.ext
  where x.dia is not null and x.ini is not null and x.fim > x.ini and x.dur between 5 and 240;
  get diagnostics v_n = row_count;
  return jsonb_build_object('grades', v_n, 'ignorados', greatest(v_total - v_n, 0));
end $$;

create or replace function privado.fn_ts_ou_nulo(p text)
returns timestamptz language plpgsql stable set search_path = '' as $$
begin
  return p::timestamptz;
exception when others then return null;
end $$;

-- Motor do assistente: recebe a etapa (estado) e o texto do paciente e devolve
-- { respostas: [...], estado: {...}, acao: continuar | transferir | encerrar }.
-- p_simular = teste pelo painel: nada é gravado e "Minhas consultas" fica vazio.
-- ---------------------------------------------------------------------------
-- Assistente: auxiliares por regras (gratuitas). Nenhuma delas executa ação: só interpretam o texto.
-- ---------------------------------------------------------------------------

-- CPF com dígitos verificadores válidos (só números ou com pontuação)
create or replace function privado.fn_cpf_valido(p_cpf text)
returns boolean language plpgsql immutable set search_path = '' as $$
declare d text := regexp_replace(coalesce(p_cpf, ''), '\D', '', 'g'); s int; r int; i int;
begin
  if char_length(d) <> 11 or d ~ '^(\d)\1{10}$' then return false; end if;
  for k in 9..10 loop
    s := 0;
    for i in 1..k loop s := s + substr(d, i, 1)::int * (k + 2 - i); end loop;
    r := (s * 10) % 11;
    if r = 10 then r := 0; end if;
    if r <> substr(d, k + 1, 1)::int then return false; end if;
  end loop;
  return true;
end $$;

-- Troca os CPFs válidos do texto por ***.456.789-** (minimização, LGPD art. 6º, III). Celulares ficam como estão.
create or replace function privado.fn_mascarar_cpf(p_texto text)
returns text language plpgsql immutable set search_path = '' as $$
declare v text := coalesce(p_texto, ''); m text; d text;
begin
  for m in select (regexp_matches(v, '\d{3}\.?\d{3}\.?\d{3}\s*-?\s*\d{2}', 'g'))[1] loop
    d := regexp_replace(m, '\D', '', 'g');
    if privado.fn_cpf_valido(d) then
      v := replace(v, m, '***.' || substr(d, 4, 3) || '.' || substr(d, 7, 3) || '-**');
    end if;
  end loop;
  return v;
end $$;

-- Triagem por palavras-chave, conservadora. NÃO é avaliação clínica: só orienta a procurar socorro.
-- nivel 'alto' = orienta e passa para a equipe como urgente; 'aviso' = termo citado em contexto de agendamento.
create or replace function privado.fn_assistente_emergencia(p_texto text)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare
  t text := ' ' || privado.fn_assistente_norm(p_texto) || ' ';
  v text;
  mental text[] := array['suicid', 'me matar', 'tirar minha vida', 'tirar a minha vida', 'quero morrer', 'acabar com a minha vida',
    'acabar com minha vida', 'me machucar', 'nao quero mais viver', 'nao aguento mais viver', 'vou me matar'];
  medico text[] := array['dor no peito', 'dor forte no peito', 'aperto no peito', 'infarto', 'parada cardiaca',
    'falta de ar', 'nao consigo respirar', 'nao consegue respirar', 'dificuldade para respirar', 'dificuldade de respirar', 'sufocando',
    'desmaiou', 'desmaiando', 'desmaio', 'inconsciente', 'nao acorda', 'convulsao', 'convulsionando', 'convulsionou',
    'avc', 'derrame', 'boca torta', 'perdeu a forca', 'perda de forca', 'fala enrolada',
    'sangramento forte', 'sangramento intenso', 'hemorragia', 'muito sangue', 'vomitando sangue',
    'envenenamento', 'envenenado', 'overdose', 'engasgado', 'engasgou', 'queimadura grave', 'acidente grave',
    'picada de cobra', 'reacao alergica grave', 'garganta fechando', 'febre alta em bebe', 'bebe roxo'];
begin
  if btrim(t) = '' then return null; end if;
  foreach v in array mental loop
    if position(v in t) > 0 then return jsonb_build_object('tipo', 'saude_mental', 'nivel', 'alto', 'termo', v); end if;
  end loop;
  foreach v in array medico loop
    if position(' ' || v || ' ' in t) > 0 then
      return jsonb_build_object('tipo', 'medica', 'termo', v, 'nivel',
        case when t ~ '\m(marcar|agendar|agendamento|consulta|retorno|exame|remarcar|cancelar|acompanhamento|historico|tive|teve|ja tive|pos)\M'
             then 'aviso' else 'alto' end);
    end if;
  end loop;
  return null;
end $$;

-- Entende frases soltas: intenção + especialidade/exame, convênio, profissional, dia e período.
-- Ex.: "pediatra sexta de tarde pela Unimed" → agendar, Pediatria, Unimed, próxima sexta, tarde.
create or replace function privado.fn_assistente_entender(p_empresa_id uuid, p_texto text, p_fuso text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  t      text := privado.fn_assistente_norm(p_texto);
  v_int  text := 'outro';
  v_hoje date := (now() at time zone coalesce(p_fuso, 'America/Fortaleza'))::date;
  v_dia  date;
  v_per  text;
  v_esp  uuid; v_tipo text; v_n int;
  v_conv uuid; v_prof uuid;
  v_m    text[];
  v_dow  int;
begin
  if t = '' then return jsonb_build_object('intencao', 'outro'); end if;
  v_int := case
    when t ~ '\m(atendente|humano|pessoa de verdade|falar com alguem|falar com uma pessoa|operador|recepcao|recepcionista|secretaria)\M' then 'atendente'
    when t ~ '\m(cancel\w*|desmarc\w*)\M' then 'cancelar'
    when t ~ '\m(remarc\w*|reagend\w*|adiar|trocar (o |de )?horario|mudar (o |de )?horario|mudar (a |de )?data)\M' then 'remarcar'
    when t ~ '\m(confirmar (a )?(minha )?(presenca|consulta|exame)|vou comparecer|confirmo (a )?presenca)\M' then 'confirmar'
    when t ~ '\m(meus? (agendamentos?|horarios?|exames? marcados?)|minhas? consultas?|minha consulta|quando e (a )?minha|ver (minhas|meus))\M' then 'minhas'
    when t ~ '\m(preparo|jejum|como me preparar|precisa de jejum|precisa jejum)\M' then 'preparo'
    when t ~ '\m(endereco|onde fica|como chegar|estacionamento|horario de funcionamento|que horas abre|que horas fecha|aceita|aceitam|convenios? aceitos?|plano de saude|telefone|resultado|resultados|documentos?|levar)\M' then 'informacao'
    when t ~ '\m(exame|exames|ultrassom|ultrassonografia|ultra som|raio x|raiox|tomografia|ressonancia|hemograma|ecocardiograma|eletrocardiograma|mamografia|coleta|endoscopia|colonoscopia)\M' then 'agendar_exame'
    when t ~ '\m(marcar|agendar|agendamento|consulta|medico|medica|doutor|doutora|especialista|retorno|pediatra|psiquiatra|clinico geral|\w+logista|\w+logia)\M' then 'agendar_consulta'
    when t ~ '\m(obrigad\w*|valeu|agradeco|grato|grata)\M' then 'agradecimento'
    when t ~ '^(oi+|ola|bom dia|boa tarde|boa noite|e ai|opa|tudo bem)\M' then 'saudacao'
    else 'outro' end;

  -- Especialidade ou exame: nome ou sinônimo no texto, ou palavra com o mesmo começo ("cardiologista" ~ "cardiologia")
  select min(x.id::text)::uuid, min(x.tipo), count(*) into v_esp, v_tipo, v_n
  from (select x0.* from (
    select s.id, s.tipo, max(case when position(privado.fn_assistente_norm(s.nome) in t) > 0 then 3 else 1 end) as pontos
    from public.especialidades s
    cross join lateral regexp_split_to_table(privado.fn_assistente_norm(s.nome || ' ' || replace(coalesce(s.sinonimos, ''), ',', ' ')), ' ') a(w)
    cross join lateral regexp_split_to_table(t, ' ') b(w)
    where s.empresa_id = p_empresa_id and s.ativo
      and char_length(a.w) >= 4 and char_length(b.w) >= 4
      and a.w not in ('consulta', 'exame', 'exames', 'geral', 'clinica', 'medica', 'medico')
      and (a.w = b.w or (char_length(a.w) >= 6 and char_length(b.w) >= 6 and left(a.w, 6) = left(b.w, 6)))
    group by s.id, s.tipo
  ) x0
  cross join lateral (select 1) y
  where x0.pontos = (select max(pontos) from (
    select max(case when position(privado.fn_assistente_norm(s.nome) in t) > 0 then 3 else 1 end) as pontos
    from public.especialidades s
    cross join lateral regexp_split_to_table(privado.fn_assistente_norm(s.nome || ' ' || replace(coalesce(s.sinonimos, ''), ',', ' ')), ' ') a(w)
    cross join lateral regexp_split_to_table(t, ' ') b(w)
    where s.empresa_id = p_empresa_id and s.ativo
      and char_length(a.w) >= 4 and char_length(b.w) >= 4
      and a.w not in ('consulta', 'exame', 'exames', 'geral', 'clinica', 'medica', 'medico')
      and (a.w = b.w or (char_length(a.w) >= 6 and char_length(b.w) >= 6 and left(a.w, 6) = left(b.w, 6)))
    group by s.id) z)
  ) x;
  if v_n <> 1 then v_esp := null; v_tipo := null; end if;
  if v_esp is not null and v_int in ('outro', 'saudacao', 'agendar_consulta', 'agendar_exame') then
    v_int := case when v_tipo = 'exame' then 'agendar_exame' else 'agendar_consulta' end;
  end if;

  -- Convênio citado pelo nome inteiro ("pela Unimed")
  select min(c.id::text)::uuid, count(*) into v_conv, v_n from public.convenios c
   where c.empresa_id = p_empresa_id and c.ativo and char_length(privado.fn_assistente_norm(c.nome)) >= 3
     and (' ' || t || ' ') like '% ' || privado.fn_assistente_norm(c.nome) || ' %';
  if v_n <> 1 then v_conv := null; end if;

  -- Profissional: "com o Dr. Fulano" / "doutora Fulana"
  if t ~ '\m(dr|dra|doutor|doutora|com o|com a)\M' then
    select min(p.id::text)::uuid, count(distinct p.id) into v_prof, v_n from public.profissionais p
    cross join lateral regexp_split_to_table(privado.fn_assistente_norm(p.nome), ' ') a(w)
    where p.empresa_id = p_empresa_id and p.ativo and char_length(a.w) >= 4 and a.w not in ('doutor', 'doutora')
      and (' ' || t || ' ') like '% ' || a.w || ' %';
    if v_n <> 1 then v_prof := null; end if;
  end if;

  -- Dia: hoje, amanhã, depois de amanhã, dia da semana, "dia 15", 15/12
  if t ~ '\mdepois de amanha\M' then v_dia := v_hoje + 2;
  elsif t ~ '\mamanha\M' then v_dia := v_hoje + 1;
  elsif t ~ '\mhoje\M' then v_dia := v_hoje;
  else
    v_dow := case when t ~ '\mdomingo\M' then 0 when t ~ '\msegunda\M' then 1 when t ~ '\mterca\M' then 2
                  when t ~ '\mquarta\M' then 3 when t ~ '\mquinta\M' then 4 when t ~ '\msexta\M' then 5
                  when t ~ '\msabado\M' then 6 end;
    if v_dow is not null then
      v_dia := v_hoje + ((v_dow - extract(dow from v_hoje)::int + 7) % 7);
      if t ~ '\m(proxima|que vem)\M' and v_dia = v_hoje then v_dia := v_dia + 7; end if;
    else
      v_m := regexp_match(t, '\m(\d{1,2})/(\d{1,2})(?:/(\d{2,4}))?\M');
      begin
        if v_m is not null then
          v_dia := make_date(coalesce(case when char_length(v_m[3]) = 2 then 2000 + v_m[3]::int else v_m[3]::int end,
                                      extract(year from v_hoje)::int), v_m[2]::int, v_m[1]::int);
          if v_m[3] is null and v_dia < v_hoje then v_dia := v_dia + interval '1 year'; end if;
        else
          v_m := regexp_match(t, '\mdia (\d{1,2})\M');
          if v_m is not null then
            v_dia := make_date(extract(year from v_hoje)::int, extract(month from v_hoje)::int, v_m[1]::int);
            if v_dia < v_hoje then v_dia := (v_dia + interval '1 month')::date; end if;
          end if;
        end if;
      exception when others then v_dia := null;
      end;
    end if;
  end if;
  if v_dia < v_hoje then v_dia := null; end if;

  v_per := case when t ~ '\m(manha|cedo)\M' then 'manha' when t ~ '\mtarde\M' then 'tarde' when t ~ '\mnoite\M' then 'noite' end;
  if v_int = 'outro' and (v_dia is not null or v_per is not null) then v_int := 'data'; end if;

  return jsonb_strip_nulls(jsonb_build_object('intencao', v_int, 'esp', v_esp, 'tipo', v_tipo, 'conv', v_conv, 'prof', v_prof,
                                              'dia', v_dia, 'periodo', v_per));
end $$;

-- Base de conhecimento: o tópico que casa com o texto (palavras-chave ou título). Nunca inventa.
create or replace function privado.fn_assistente_resposta_base(p_empresa_id uuid, p_texto text)
returns uuid language sql stable security definer set search_path = '' as $$
  select k.id from public.assistente_conhecimento k
  cross join lateral (select count(*) as n from regexp_split_to_table(
           privado.fn_assistente_norm(k.titulo) || ',' || coalesce(k.palavras, ''), ',') w(p)
         where char_length(btrim(privado.fn_assistente_norm(w.p))) >= 3
           and (' ' || privado.fn_assistente_norm(p_texto) || ' ') like '% ' || btrim(privado.fn_assistente_norm(w.p)) || ' %') m
  where k.empresa_id = p_empresa_id and k.ativo and m.n > 0
  order by m.n desc, k.titulo
  limit 1
$$;

-- Resumo para a equipe: o que o paciente já escolheu, sem CPF
create or replace function privado.fn_assistente_resumo(p_e jsonb, p_motivo text, p_texto text, p_fuso text)
returns text language sql stable security definer set search_path = '' as $$
  select left(concat_ws(E'\n',
    'Motivo: ' || p_motivo,
    'Etapa: ' || coalesce(p_e ->> 'etapa', 'início'),
    case when p_e ? 'esp' then (case when s.tipo = 'exame' then 'Exame: ' else 'Especialidade: ' end) || s.nome end,
    case when p_e ->> 'conv' is not null then 'Convênio: ' || c.nome end,
    case when p_e ->> 'prof' is not null then 'Profissional: ' || p.nome end,
    case when p_e -> 'slot' ->> 'i' is not null then 'Horário escolhido: ' || privado.fn_data_br((p_e -> 'slot' ->> 'i')::timestamptz, p_fuso)
         when p_e ->> 'dia' is not null then 'Dia desejado: ' || to_char((p_e ->> 'dia')::date, 'DD/MM') end,
    case when p_e ->> 'periodo' is not null then 'Período: ' || replace(p_e ->> 'periodo', 'manha', 'manhã') end,
    case when p_e ->> 'nome' is not null then 'Paciente: ' || (p_e ->> 'nome') ||
         case when (p_e ->> 'outro')::boolean then ' (outra pessoa)' else '' end end,
    case when p_e ->> 'remarcar' is not null then 'Remarcação de consulta já marcada' end,
    case when btrim(coalesce(p_texto, '')) <> '' then 'Última mensagem: "' || left(privado.fn_mascarar_cpf(p_texto), 200) || '"' end), 2000)
  from (select 1) x
  left join public.especialidades s on s.id = (p_e ->> 'esp')::uuid
  left join public.convenios c on c.id = (p_e ->> 'conv')::uuid
  left join public.profissionais p on p.id = (p_e ->> 'prof')::uuid
$$;

-- Resultado padrão de "passar para a equipe"
create or replace function privado.fn_assistente_transferir(p_resp text[], p_e jsonb, p_motivo text, p_texto text, p_fuso text,
  p_urgente boolean default false)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('respostas', to_jsonb(p_resp), 'estado', '{}'::jsonb, 'acao', 'transferir',
                            'motivo', p_motivo, 'urgente', p_urgente,
                            'resumo', privado.fn_assistente_resumo(p_e, p_motivo, p_texto, p_fuso))
$$;

create or replace function privado.fn_assistente_passo(p_empresa_id uuid, p_contato_id uuid, p_estado jsonb,
  p_texto text, p_simular boolean default false, p_atendimento_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp    public.empresas;
  v_e      jsonb := coalesce(p_estado, '{}'::jsonb);
  v_etapa  text := coalesce(p_estado ->> 'etapa', 'inicio');
  v_txt    text := privado.fn_assistente_norm(p_texto);
  v_bruto  text := btrim(regexp_replace(coalesce(p_texto, ''), '\s+', ' ', 'g'));
  v_num    int;
  v_resp   text[] := '{}';
  v_acao   text := 'continuar';
  v_ok     boolean := true;
  v_livre  boolean := false;   -- interpretar como frase solta (início, menu, depois do aceite)
  v_mascarar boolean := false;
  v_opts   jsonb;
  v_lista  text;
  v_n      int;
  v_id     uuid;
  v_c      public.consultas;
  v_old    public.consultas;
  v_de     timestamptz;
  v_ate    timestamptz;
  v_dia    date;
  v_m      text[];
  v_ano    int;
  v_fuso   text;
  v_cli    text;
  v_txt2   text;
  v_ent    jsonb;
  v_alerta jsonb;
  v_chave  text;
  v_rot    text;
  v_guarda int := 0;
  v_fim    text := E'\n\n_0 - Voltar ao início_';
  v_equipe text := 'Certo! Vou te encaminhar para a nossa equipe. Aguarde um momento, por favor.';
  v_sol    boolean;   -- modo solicitação: o paciente faz o pedido e a equipe encaixa o horário
begin
  select * into v_emp from public.empresas where id = p_empresa_id;
  v_sol := v_emp.assistente_modo = 'solicitacao';
  v_fuso := coalesce(v_emp.fuso, 'America/Fortaleza');
  v_num := (substring(v_txt from '^(?:opcao |numero |n )?(\d{1,2})$'))::int;

  -- 0) Triagem de emergência: sempre primeiro, inclusive antes do aceite da LGPD
  v_alerta := privado.fn_assistente_emergencia(p_texto);
  if v_alerta ->> 'nivel' = 'alto' then
    if v_alerta ->> 'tipo' = 'saude_mental' then
      v_resp := v_resp || ('💙 Sinto muito que você esteja passando por isso. Você não precisa enfrentar isso sozinho(a).' || E'\n\n' ||
        'Se houver risco imediato, ligue *192 (SAMU)* ou vá ao pronto-socorro mais próximo.' || E'\n\n' ||
        'Você também pode conversar agora, de graça e com sigilo, com o *CVV pelo 188* (24 horas) ou em cvv.org.br.' || E'\n\n' ||
        'Já estou chamando uma pessoa da nossa equipe para falar com você.');
    else
      v_resp := v_resp || ('🚨 *Atenção:* pelo que você descreveu, pode ser uma situação de urgência.' || E'\n\n' ||
        '➡️ Ligue agora para o *SAMU (192)* ou procure o pronto-socorro mais próximo.' ||
        coalesce(E'\n🏥 ' || nullif(btrim(v_emp.assistente_emergencia), ''), '') || E'\n\n' ||
        'Não espere por uma consulta agendada. Já estou avisando a nossa equipe.');
    end if;
    return privado.fn_assistente_transferir(v_resp, v_e || jsonb_build_object('etapa', v_etapa),
      'POSSÍVEL EMERGÊNCIA (' || case when v_alerta ->> 'tipo' = 'saude_mental' then 'saúde mental' else 'médica' end ||
      ') · termo: "' || (v_alerta ->> 'termo') || '"', p_texto, v_fuso, true);
  elsif v_alerta ->> 'nivel' = 'aviso' then
    v_resp := v_resp || ('⚠️ Se você estiver com sintomas *agora* (como dor no peito, falta de ar ou fraqueza súbita), ligue *192* ou procure o pronto-socorro. Para consultas de acompanhamento, sigo te ajudando por aqui.'::text);
  end if;

  -- Comandos que valem em qualquer etapa
  if v_txt ~ '^(quero )?(falar com )?(um |uma |o |a )?(atendente|humano|pessoa|atendimento humano|secretaria|recepcao|recepcionista)$' then
    return privado.fn_assistente_transferir(v_resp || v_equipe, v_e, 'Paciente pediu para falar com a equipe', p_texto, v_fuso);
  end if;
  if v_etapa not in ('inicio', 'lgpd') and (v_txt in ('menu', 'inicio', 'voltar', 'recomecar', 'comecar de novo') or v_num = 0) then
    v_e := v_e - array['opts', 'tipo', 'esp', 'conv', 'prof', 'dia', 'periodo', 'pular', 'slot', 'outro', 'nome', 'nasc', 'cpf',
                       'remarcar', 'consulta', 'tent', 'sol', 'pref', 'motivo'];
    v_etapa := 'menu'; v_ok := null;   -- null = não interpreta, só mostra o menu
  end if;

  -- Aceite da LGPD antes de tratar dados pessoais e de saúde
  if v_emp.assistente_lgpd and v_etapa = 'inicio' and not coalesce((v_e ->> 'lgpd')::boolean, false)
     and (p_simular or p_contato_id is null
          or not exists (select 1 from public.contatos where id = p_contato_id and consentimento_lgpd_em is not null)) then
    if p_contato_id is not null then
      select case when nome ~ '^[+0-9 ()-]+$' then '' else split_part(btrim(nome), ' ', 1) end into v_cli
      from public.contatos where id = p_contato_id;
    end if;
    v_cli := coalesce(v_cli, '');
    v_txt2 := replace(replace(replace(replace(v_emp.assistente_saudacao, '{{, cliente}}', case when v_cli <> '' then ', ' || v_cli else '' end),
                      '{{cliente}}', v_cli), '{{assistente}}', v_emp.assistente_nome), '{{empresa}}', v_emp.nome);
    v_resp := v_resp || btrim(regexp_replace(v_txt2, '\s+([,.!?])', '\1', 'g'));
    v_e := v_e || jsonb_build_object('pend', left(privado.fn_mascarar_cpf(v_bruto), 300));
    v_etapa := 'lgpd'; v_ok := null;
  end if;

  -- 1) Interpreta a resposta da etapa atual
  if v_ok then
    case v_etapa
    when 'lgpd' then
      if v_num = 1 or v_txt ~ '^(sim|s|concordo|aceito|ok|autorizo|pode|pode sim|claro|concordo sim)$' then
        if not p_simular and p_contato_id is not null then
          update public.contatos set consentimento_lgpd_em = now() where id = p_contato_id and consentimento_lgpd_em is null;
          perform privado.fn_registrar_lgpd(p_empresa_id, 'consentimento', p_contato_id,
            jsonb_build_object('canal', 'whatsapp', 'atendimento_id', p_atendimento_id, 'finalidade', 'agendamento'));
        end if;
        v_e := v_e || jsonb_build_object('lgpd', true);
        v_resp := v_resp || ('Obrigado! ✅'::text);
        v_txt := privado.fn_assistente_norm(v_e ->> 'pend'); v_num := null;
        v_e := v_e - 'pend';
        v_livre := true;
      elsif v_num = 2 or v_txt ~ '^(nao|n|nao concordo|nao aceito|nao autorizo)$' then
        return privado.fn_assistente_transferir(v_resp || ('Tudo bem, respeitamos a sua decisão. Sem o seu consentimento eu não consigo agendar por aqui, ' ||
          'mas a nossa equipe pode te atender. Vou te encaminhar, aguarde um momento.'), v_e, 'Paciente não deu o consentimento da LGPD no assistente',
          p_texto, v_fuso);
      else v_ok := false;
      end if;
    when 'inicio' then
      if p_contato_id is not null then
        select case when nome ~ '^[+0-9 ()-]+$' then '' else split_part(btrim(nome), ' ', 1) end into v_cli
        from public.contatos where id = p_contato_id;
      end if;
      v_cli := coalesce(v_cli, '');
      v_txt2 := replace(replace(replace(replace(v_emp.assistente_saudacao, '{{, cliente}}', case when v_cli <> '' then ', ' || v_cli else '' end),
                        '{{cliente}}', v_cli), '{{assistente}}', v_emp.assistente_nome), '{{empresa}}', v_emp.nome);
      v_resp := v_resp || btrim(regexp_replace(v_txt2, '\s+([,.!?])', '\1', 'g'));
      v_livre := true;
    when 'menu' then
      v_opts := coalesce(v_e -> 'opts', '[]');
      if v_num between 1 and jsonb_array_length(v_opts) then
        v_chave := v_opts ->> (v_num - 1);
        if v_chave = 'atendente' then
          return privado.fn_assistente_transferir(v_resp || v_equipe, v_e, 'Paciente pediu para falar com a equipe', p_texto, v_fuso);
        end if;
        v_e := v_e - 'opts';
        v_etapa := case v_chave when 'consulta' then 'especialidade' when 'exame' then 'especialidade' else v_chave end;
        if v_chave in ('consulta', 'exame') then v_e := v_e || jsonb_build_object('tipo', v_chave); end if;
      else
        v_livre := true;
      end if;
    when 'especialidade', 'convenio', 'minhas' then
      v_opts := coalesce(v_e -> 'opts', '[]');
      v_id := null;
      if v_num between 1 and jsonb_array_length(v_opts) then
        v_id := (v_opts ->> (v_num - 1))::uuid;
      elsif char_length(v_txt) >= 3 and v_etapa <> 'minhas' then
        select min(x.id::text)::uuid, count(*) into v_id, v_n from (
          select s.id from public.especialidades s where v_etapa = 'especialidade' and s.empresa_id = p_empresa_id
             and s.id::text in (select jsonb_array_elements_text(v_opts)) and privado.fn_assistente_norm(s.nome) like '%' || v_txt || '%'
          union all
          select c.id from public.convenios c where v_etapa = 'convenio' and c.empresa_id = p_empresa_id
             and c.id::text in (select jsonb_array_elements_text(v_opts)) and privado.fn_assistente_norm(c.nome) like '%' || v_txt || '%') x;
        if v_n <> 1 then v_id := null; end if;
        if v_id is null and v_etapa = 'especialidade' then   -- "cardiologista", sinônimos
          v_ent := privado.fn_assistente_entender(p_empresa_id, v_txt, v_fuso);
          if v_opts ? (v_ent ->> 'esp') then v_id := (v_ent ->> 'esp')::uuid; end if;
        end if;
      end if;
      if v_id is null then v_ok := false;
      elsif v_etapa = 'especialidade' then v_e := v_e || jsonb_build_object('esp', v_id); v_etapa := 'convenio';
      elsif v_etapa = 'convenio' then v_e := v_e || jsonb_build_object('conv', v_id); v_etapa := 'profissional';
      else v_e := v_e || jsonb_build_object('consulta', v_id); v_etapa := 'consulta';
      end if;
    when 'profissional' then
      v_opts := coalesce(v_e -> 'opts', '[]');
      if v_num = 1 then
        v_e := v_e || jsonb_build_object('prof', null, 'pular', 0); v_etapa := 'horario';
      elsif v_num between 2 and jsonb_array_length(v_opts) then
        v_e := v_e || jsonb_build_object('prof', v_opts -> (v_num - 1), 'pular', 0); v_etapa := 'horario';
      else
        select min(p.id::text), count(*) into v_txt2, v_n from public.profissionais p
         where p.empresa_id = p_empresa_id and p.id::text in (select jsonb_array_elements_text(v_opts))
           and char_length(v_txt) >= 3 and privado.fn_assistente_norm(p.nome) like '%' || v_txt || '%';
        if v_n = 1 then v_e := v_e || jsonb_build_object('prof', v_txt2, 'pular', 0); v_etapa := 'horario';
        elsif v_txt ~ '\m(qualquer|tanto faz|primeiro|o que tiver)\M' then
          v_e := v_e || jsonb_build_object('prof', null, 'pular', 0); v_etapa := 'horario';
        else v_ok := false; end if;
      end if;
    when 'horario' then
      v_opts := coalesce(v_e -> 'opts', '[]');
      if v_num between 1 and jsonb_array_length(v_opts) then
        v_e := v_e || jsonb_build_object('slot', v_opts -> (v_num - 1));
        v_etapa := case when v_e ? 'remarcar' then 'confirmar' else 'quem' end;
      elsif v_num = 9 then
        v_e := v_e || jsonb_build_object('pular', coalesce((v_e ->> 'pular')::int, 0) + 5);
      else
        v_ent := privado.fn_assistente_entender(p_empresa_id, v_txt, v_fuso);
        if v_ent ? 'dia' or v_ent ? 'periodo' then
          v_e := v_e || jsonb_build_object('pular', 0, 'dia', v_ent -> 'dia', 'periodo', v_ent -> 'periodo');
        else v_ok := false;
        end if;
      end if;
    when 'quem' then
      if v_num = 1 or v_txt ~ '^(sim|s|eu|pra mim|para mim|e pra mim|e para mim|sou eu|minha|meu)$' then
        v_e := v_e || jsonb_build_object('outro', false); v_etapa := 'nome';
      elsif v_num = 2 or v_txt ~ '\m(nao|outra pessoa|outro|filh[oa]|mae|pai|espos[oa]|marido|mulher|avo|neto|neta|irma[o]?|crianca|bebe)\M' then
        v_e := v_e || jsonb_build_object('outro', true); v_etapa := 'nome';
      else v_ok := false;
      end if;
    when 'nome' then
      if char_length(regexp_replace(v_txt, '[^a-z]', '', 'g')) >= 3 and char_length(v_bruto) <= 120 and v_bruto !~ '\d' then
        v_e := v_e || jsonb_build_object('nome', v_bruto); v_etapa := 'nascimento';
      else v_ok := false;
      end if;
    when 'nascimento' then
      v_m := regexp_match(v_txt, '^(\d{1,2})[/ ]?(\d{1,2})[/ ]?(\d{2}|\d{4})$');
      v_dia := null;
      if v_m is not null then
        begin
          v_ano := v_m[3]::int;
          if v_ano < 100 then
            v_ano := v_ano + case when v_ano > extract(year from now())::int % 100 then 1900 else 2000 end;
          end if;
          v_dia := make_date(v_ano, v_m[2]::int, v_m[1]::int);
        exception when others then v_dia := null;
        end;
      end if;
      if v_dia is null or v_dia > current_date or v_dia < date '1900-01-01' then v_ok := false;
      else
        v_e := v_e || jsonb_build_object('nasc', v_dia);
        v_etapa := case when v_emp.assistente_exigir_cpf then 'cpf' else 'confirmar' end;
      end if;
    when 'cpf' then
      v_txt2 := regexp_replace(v_bruto, '\D', '', 'g');
      if privado.fn_cpf_valido(v_txt2) then
        v_e := v_e || jsonb_build_object('cpf', v_txt2); v_mascarar := true; v_etapa := 'confirmar';
      elsif v_txt ~ '\m(nao tenho|nao tem|nao possui|sem cpf|nao sei)\M' then
        v_e := v_e || jsonb_build_object('cpf', null); v_etapa := 'confirmar';
      else v_ok := false;
      end if;
    when 'preferencia' then
      if v_num in (1, 2, 3) then
        v_e := v_e || jsonb_build_object('pref', true, 'dia', null,
                                         'periodo', case v_num when 1 then 'manha' when 2 then 'tarde' end);
        v_etapa := 'quem';
      else
        v_ent := privado.fn_assistente_entender(p_empresa_id, v_txt, v_fuso);
        if v_ent ? 'dia' or v_ent ? 'periodo' then
          v_e := v_e || jsonb_build_object('pref', true, 'dia', v_ent -> 'dia', 'periodo', v_ent -> 'periodo'); v_etapa := 'quem';
        elsif v_txt ~ '\m(qualquer|tanto faz|o que tiver|primeiro)\M' then
          v_e := v_e || jsonb_build_object('pref', true, 'dia', null, 'periodo', null); v_etapa := 'quem';
        else v_ok := false;
        end if;
      end if;
    when 'confirmar' then
      if coalesce((v_e ->> 'sol')::boolean, false) then
        if v_num = 1 or v_txt in ('sim', 'confirmar', 'confirmo', 'ok', 'enviar') then
          if p_simular then
            v_txt2 := 'TESTE';
          else
            insert into public.solicitacoes_agendamento (empresa_id, contato_id, atendimento_id, especialidade_id, convenio_id,
                     profissional_id, preferencia_dia, preferencia_periodo, paciente_nome, paciente_nascimento, paciente_cpf,
                     para_outra_pessoa, motivo)
            values (p_empresa_id, p_contato_id, p_atendimento_id, (v_e ->> 'esp')::uuid, (v_e ->> 'conv')::uuid,
                    (v_e ->> 'prof')::uuid, (v_e ->> 'dia')::date, v_e ->> 'periodo',
                    left(regexp_replace(btrim(v_e ->> 'nome'), '\s+', ' ', 'g'), 120), (v_e ->> 'nasc')::date, v_e ->> 'cpf',
                    coalesce((v_e ->> 'outro')::boolean, false), coalesce(v_e ->> 'motivo', 'modo'))
            returning codigo into v_txt2;
          end if;
          v_resp := v_resp || ('📝 *Pedido registrado!*' || E'\n\n' || '*Protocolo do pedido:* ' || v_txt2 || E'\n\n' ||
            'A nossa equipe vai verificar a agenda e confirmar o dia e o horário com você *por aqui*. ' ||
            'Não é preciso mandar o pedido de novo.' ||
            case when p_simular then E'\n\n_(Simulação: nada foi gravado.)_' else '' end);
          return jsonb_build_object('respostas', to_jsonb(v_resp), 'estado', '{}'::jsonb, 'acao', 'encerrar', 'mascarar', v_mascarar,
                                    'resumo', 'pedido de agendamento ' || v_txt2 || ' registrado');
        elsif v_num = 2 then
          v_e := v_e - 'pref' - 'dia' - 'periodo'; v_etapa := 'preferencia';
        else v_ok := false;
        end if;
      elsif v_num = 1 or v_txt in ('sim', 'confirmar', 'confirmo', 'ok') then
        begin
          if v_e ? 'remarcar' then
            select * into v_old from public.consultas where id = (v_e ->> 'remarcar')::uuid and empresa_id = p_empresa_id;
          end if;
          if p_simular then
            if not exists (select 1 from privado.fn_agenda_livres(p_empresa_id, null, (v_e -> 'slot' ->> 'p')::uuid,
                             (v_e ->> 'conv')::uuid, (v_e -> 'slot' ->> 'i')::timestamptz, (v_e -> 'slot' ->> 'i')::timestamptz, 1)) then
              raise exception 'Este horário não está disponível.' using errcode = '22023';
            end if;
            v_c.codigo := 'TESTE'; v_c.inicio := (v_e -> 'slot' ->> 'i')::timestamptz;
            v_c.profissional_id := (v_e -> 'slot' ->> 'p')::uuid; v_c.especialidade_id := (v_e ->> 'esp')::uuid;
          else
            if v_old.id is not null then
              v_old := privado.fn_agenda_cancelar(v_old.id, p_empresa_id, 'Remarcada pelo paciente (WhatsApp)', true);
            end if;
            v_c := privado.fn_agenda_marcar(p_empresa_id, p_contato_id, (v_e -> 'slot' ->> 'p')::uuid,
                     (v_e -> 'slot' ->> 'i')::timestamptz, (v_e ->> 'conv')::uuid, v_e ->> 'nome', (v_e ->> 'nasc')::date,
                     'assistente', p_atendimento_id, null, null, v_old,
                     coalesce(v_e ->> 'cpf', v_old.paciente_cpf), coalesce((v_e ->> 'outro')::boolean, v_old.para_outra_pessoa, false));
          end if;
          select coalesce(s.orientacoes, ''), case when s.tipo = 'exame' then 'Exame' else 'Consulta' end into v_txt2, v_rot
            from public.especialidades s where s.id = v_c.especialidade_id;
          v_resp := v_resp || ('✅ *' || v_rot || case when v_old.id is null then ' agendad' else ' remarcad' end ||
            case when v_rot = 'Exame' then 'o!*' else 'a!*' end || E'\n\n' ||
            '*Código:* ' || v_c.codigo || E'\n' ||
            '*Data:* ' || privado.fn_data_br(v_c.inicio, v_fuso) || E'\n' ||
            '*Profissional:* ' || (select nome from public.profissionais where id = v_c.profissional_id) || E'\n' ||
            case when v_rot = 'Exame' then '*Exame:* ' else '*Especialidade:* ' end ||
            (select nome from public.especialidades where id = v_c.especialidade_id) ||
            case when btrim(v_txt2) <> '' then E'\n\n' || btrim(v_txt2) else '' end || E'\n\n' ||
            'Para confirmar, remarcar ou cancelar, é só mandar uma mensagem e escolher "Minhas consultas".' ||
            case when p_simular then E'\n\n_(Simulação: nada foi gravado.)_' else '' end);
          return jsonb_build_object('respostas', to_jsonb(v_resp), 'estado', '{}'::jsonb, 'acao', 'encerrar', 'mascarar', v_mascarar,
                                    'resumo', lower(v_rot) || ' ' || v_c.codigo || case when v_old.id is null then ' agendad' else ' remarcad' end ||
                                    case when v_rot = 'Exame' then 'o' else 'a' end);
        exception when sqlstate '23505' or sqlstate '22023' then
          v_resp := v_resp || ('Que pena, esse horário não está mais disponível. Escolha outro, por favor.'::text);
          v_e := v_e - 'slot' || jsonb_build_object('pular', 0); v_etapa := 'horario';
        end;
      elsif v_num = 2 then
        v_e := v_e - 'slot'; v_etapa := 'horario';
      else v_ok := false;
      end if;
    when 'consulta' then
      select * into v_c from public.consultas where id = (v_e ->> 'consulta')::uuid and empresa_id = p_empresa_id
         and contato_id is not distinct from p_contato_id and status in ('agendada', 'confirmada') and inicio > now();
      if not found then
        v_resp := v_resp || ('Essa consulta não está mais ativa.'::text); v_e := '{}'::jsonb; v_etapa := 'minhas';
      elsif v_num = 1 then
        if v_c.status <> 'confirmada' then
          update public.consultas set status = 'confirmada', status_em = now() where id = v_c.id returning * into v_c;
          perform privado.fn_agenda_evento(v_c, 'status');
        end if;
        return jsonb_build_object('respostas', to_jsonb(v_resp || ('✅ Presença confirmada para ' || privado.fn_data_br(v_c.inicio, v_fuso) ||
                                    '. Até lá!')), 'estado', '{}'::jsonb, 'acao', 'encerrar', 'resumo', 'consulta ' || v_c.codigo || ' confirmada');
      elsif v_num in (2, 3) then
        if v_c.inicio < now() + make_interval(hours => v_emp.assistente_cancelar_h) then
          return privado.fn_assistente_transferir(v_resp || ('Como a consulta é em menos de ' || v_emp.assistente_cancelar_h ||
                   ' hora(s), vou te encaminhar para a nossa equipe resolver. Aguarde um momento, por favor.'),
                   v_e || jsonb_build_object('etapa', v_etapa), 'Paciente quer ' || case when v_num = 2 then 'remarcar' else 'cancelar' end ||
                   ' a consulta ' || v_c.codigo || ' em cima da hora', p_texto, v_fuso);
        end if;
        if v_num = 2 then
          v_e := jsonb_build_object('remarcar', v_c.id, 'esp', v_c.especialidade_id, 'conv', v_c.convenio_id,
                                    'prof', v_c.profissional_id, 'nome', v_c.paciente_nome, 'nasc', v_c.paciente_nascimento, 'pular', 0,
                                    'lgpd', v_e -> 'lgpd');
          v_etapa := 'horario';
        else
          v_etapa := 'cancelar';
        end if;
      else v_ok := false;
      end if;
    when 'cancelar' then
      if v_num = 1 or v_txt in ('sim', 'cancelar') then
        if not p_simular then
          begin
            v_c := privado.fn_agenda_cancelar((v_e ->> 'consulta')::uuid, p_empresa_id, 'Cancelada pelo paciente (WhatsApp)', true);
          exception when sqlstate '22023' then null;
          end;
        end if;
        return jsonb_build_object('respostas', to_jsonb(v_resp || 'Consulta cancelada. Se quiser marcar outra, é só mandar uma mensagem.'::text),
                                  'estado', '{}'::jsonb, 'acao', 'encerrar', 'resumo', 'consulta cancelada');
      elsif v_num = 2 or v_txt in ('nao') then
        v_resp := v_resp || ('Tudo bem, a consulta continua marcada.'::text); v_e := v_e - 'consulta'; v_etapa := 'menu';
      else v_ok := false;
      end if;
    when 'preparo', 'info' then
      v_opts := coalesce(v_e -> 'opts', '[]');
      v_id := null;
      if v_num between 1 and jsonb_array_length(v_opts) then
        v_id := (v_opts ->> (v_num - 1))::uuid;
      elsif v_etapa = 'info' then
        v_id := privado.fn_assistente_resposta_base(p_empresa_id, v_txt);
      else
        v_ent := privado.fn_assistente_entender(p_empresa_id, v_txt, v_fuso);
        if v_opts ? (v_ent ->> 'esp') then v_id := (v_ent ->> 'esp')::uuid; end if;
      end if;
      if v_id is null then v_ok := false;
      else
        if v_etapa = 'info' then
          select k.resposta into v_txt2 from public.assistente_conhecimento k where k.id = v_id and k.empresa_id = p_empresa_id;
        else
          select '📋 *Preparo para ' || s.nome || E'*\n\n' || btrim(s.orientacoes) into v_txt2
            from public.especialidades s where s.id = v_id and s.empresa_id = p_empresa_id;
        end if;
        v_resp := v_resp || coalesce(v_txt2, '');
        v_e := v_e - 'opts'; v_etapa := 'menu';
      end if;
    else
      v_etapa := 'menu';
    end case;
  end if;

  -- Frase solta (início, menu, depois do aceite): entende a intenção e já adianta as escolhas
  if v_livre then
    v_ent := privado.fn_assistente_entender(p_empresa_id, v_txt, v_fuso);
    v_chave := v_ent ->> 'intencao';
    v_ok := true;
    if v_chave = 'atendente' then
      return privado.fn_assistente_transferir(v_resp || v_equipe, v_e, 'Paciente pediu para falar com a equipe', p_texto, v_fuso);
    elsif v_chave in ('cancelar', 'remarcar', 'confirmar', 'minhas') then
      v_etapa := 'minhas';
    elsif v_chave = 'preparo' then
      v_etapa := 'preparo';
      if v_ent ->> 'tipo' = 'exame' and exists (select 1 from public.especialidades
                                                where id = (v_ent ->> 'esp')::uuid and btrim(coalesce(orientacoes, '')) <> '') then
        select '📋 *Preparo para ' || s.nome || E'*\n\n' || btrim(s.orientacoes) into v_txt2
          from public.especialidades s where s.id = (v_ent ->> 'esp')::uuid;
        v_resp := v_resp || v_txt2; v_etapa := 'menu';
      end if;
    elsif v_chave = 'informacao' then
      v_id := privado.fn_assistente_resposta_base(p_empresa_id, v_txt);
      if v_id is not null then
        v_resp := v_resp || (select k.resposta from public.assistente_conhecimento k where k.id = v_id);
        v_etapa := 'menu';
      elsif exists (select 1 from public.assistente_conhecimento where empresa_id = p_empresa_id and ativo) then
        v_etapa := 'info';
      else
        v_resp := v_resp || ('Não tenho essa informação por aqui. Se quiser, escolha *Falar com um atendente* no menu.'::text);
        v_etapa := 'menu';
      end if;
    elsif v_chave in ('agendar_consulta', 'agendar_exame') or v_ent ? 'esp' then
      v_e := v_e || jsonb_build_object('tipo', coalesce(v_ent ->> 'tipo', case when v_chave = 'agendar_exame' then 'exame' else 'consulta' end),
                                       'pular', 0)
                 || jsonb_strip_nulls(jsonb_build_object('esp', v_ent -> 'esp', 'conv', v_ent -> 'conv', 'prof', v_ent -> 'prof',
                                                         'dia', v_ent -> 'dia', 'periodo', v_ent -> 'periodo'));
      v_etapa := 'especialidade';
    elsif v_chave = 'agradecimento' and v_etapa = 'menu' then
      return jsonb_build_object('respostas', to_jsonb(v_resp || 'Por nada! 😊 Sempre que precisar, é só mandar uma mensagem.'::text),
                                'estado', '{}'::jsonb, 'acao', 'encerrar', 'resumo', 'paciente agradeceu');
    elsif v_etapa = 'menu' and v_chave not in ('saudacao') and coalesce(p_estado ->> 'etapa', 'inicio') = 'menu' then
      v_ok := false;    -- já estava no menu e não entendeu
    else
      v_etapa := 'menu';
    end if;
  elsif v_ok is false and v_txt !~ '^\d+$' and v_etapa not in ('nome', 'nascimento', 'cpf', 'lgpd') then
    -- Fora das opções: o paciente mudou de assunto? ("quero cancelar", "onde fica", "falar com atendente")
    v_ent := privado.fn_assistente_entender(p_empresa_id, v_txt, v_fuso);
    v_chave := v_ent ->> 'intencao';
    if v_chave = 'atendente' then
      return privado.fn_assistente_transferir(v_resp || v_equipe, v_e || jsonb_build_object('etapa', v_etapa),
        'Paciente pediu para falar com a equipe', p_texto, v_fuso);
    elsif v_chave in ('cancelar', 'remarcar', 'confirmar', 'minhas') and v_etapa not in ('minhas', 'consulta', 'cancelar') then
      v_e := jsonb_build_object('lgpd', v_e -> 'lgpd'); v_etapa := 'minhas'; v_ok := true;
    elsif v_chave = 'informacao' and privado.fn_assistente_resposta_base(p_empresa_id, v_txt) is not null then
      v_resp := v_resp || (select k.resposta from public.assistente_conhecimento k
                           where k.id = privado.fn_assistente_resposta_base(p_empresa_id, v_txt));
      v_resp := v_resp || ('Voltando ao que estávamos fazendo:'::text);
      v_ok := true;
    end if;
  end if;

  -- Não entendeu: repete a pergunta; na 3ª vez seguida, passa para a equipe
  if v_ok is false then
    if coalesce((v_e ->> 'tent')::int, 0) >= 2 then
      return privado.fn_assistente_transferir(v_resp || 'Não consegui entender. Vou te encaminhar para a nossa equipe, aguarde um momento.'::text,
        v_e || jsonb_build_object('etapa', v_etapa), 'O assistente não entendeu 3 respostas seguidas', p_texto, v_fuso);
    end if;
    v_e := v_e || jsonb_build_object('tent', coalesce((v_e ->> 'tent')::int, 0) + 1);
    v_resp := v_resp || ('Não entendi. 🙂 ' || case v_etapa
      when 'nome' then 'Envie só o nome completo do paciente, sem números.'
      when 'nascimento' then 'Envie a data no formato dia/mês/ano, por exemplo 25/03/1980.'
      when 'cpf' then 'Envie os 11 números do CPF (ex.: 123.456.789-09). Se o paciente não tiver CPF, responda *NÃO TENHO*.'
      when 'lgpd' then 'Responda *1* para concordar ou *2* se não concordar.'
      when 'horario' then 'Responda com o número de um horário, ou escreva o dia que prefere (ex.: sexta de manhã).'
      when 'preferencia' then 'Responda *1*, *2* ou *3*, ou escreva o dia que prefere (ex.: sexta de manhã).'
      when 'menu' then 'Responda com o número de uma opção, ou escreva o que precisa (ex.: quero marcar cardiologista).'
      else 'Responda com o número de uma das opções.' end);
  else
    v_e := v_e - 'tent';
  end if;

  -- 2) Mostra a pergunta da etapa (pula as que não têm escolha ou já foram respondidas)
  <<mostrar>>
  loop
    v_guarda := v_guarda + 1;
    exit when v_guarda > 10;
    case v_etapa
    when 'lgpd' then
      v_resp := v_resp || ('🔒 Antes de começarmos: para agendar, vamos usar seus dados pessoais e de saúde (como nome, data de nascimento' ||
        case when v_emp.assistente_exigir_cpf then ', CPF' else '' end ||
        ' e os dados da consulta) *apenas para o seu atendimento*, conforme a LGPD.' ||
        coalesce(E'\n\nPolítica de privacidade: ' || v_emp.assistente_privacidade_url, '') ||
        E'\n\nVocê concorda?\n\n*1* - Concordo\n*2* - Não concordo' ||
        E'\n\n_Se preferir, escreva "atendente" a qualquer momento._');
      exit;
    when 'menu' then
      select coalesce(jsonb_agg(k.chave order by k.ordem), '[]'),
             string_agg('*' || k.n || '* - ' || k.rotulo, E'\n' order by k.ordem)
        into v_opts, v_lista
      from (select k0.*, row_number() over (order by k0.ordem) as n from (values
              (1, 'consulta', 'Agendar consulta', exists (select 1 from public.especialidades s where s.empresa_id = p_empresa_id and s.ativo
                     and s.tipo = 'consulta' and (v_sol or exists (select 1 from public.profissionais p join public.agenda_grade g
                                                  on g.profissional_id = p.id where p.especialidade_id = s.id and p.ativo)))),
              (2, 'exame', 'Agendar exame', exists (select 1 from public.especialidades s where s.empresa_id = p_empresa_id and s.ativo
                     and s.tipo = 'exame' and (v_sol or exists (select 1 from public.profissionais p join public.agenda_grade g
                                               on g.profissional_id = p.id where p.especialidade_id = s.id and p.ativo)))),
              (3, 'minhas', 'Minhas consultas (confirmar, remarcar ou cancelar)', true),
              (4, 'preparo', 'Preparo de exames', exists (select 1 from public.especialidades s where s.empresa_id = p_empresa_id and s.ativo
                     and s.tipo = 'exame' and btrim(coalesce(s.orientacoes, '')) <> '')),
              (5, 'info', 'Informações (endereço, horários, convênios)',
                     exists (select 1 from public.assistente_conhecimento k where k.empresa_id = p_empresa_id and k.ativo)),
              (6, 'atendente', 'Falar com um atendente', true)) k0(ordem, chave, rotulo, mostra)
            where k0.mostra) k;
      v_e := v_e || jsonb_build_object('opts', v_opts);
      v_resp := v_resp || ('Como posso ajudar? Responda com o número:' || E'\n\n' || v_lista ||
                           E'\n\n_Você também pode escrever o que precisa, por exemplo: "cardiologista sexta de manhã"._');
      exit;
    when 'especialidade' then
      v_rot := coalesce(v_e ->> 'tipo', 'consulta');
      if v_e ->> 'esp' is not null then
        if exists (select 1 from public.especialidades s where s.id = (v_e ->> 'esp')::uuid and s.empresa_id = p_empresa_id and s.ativo) then
          select s.tipo into v_rot from public.especialidades s where s.id = (v_e ->> 'esp')::uuid;
          v_e := v_e || jsonb_build_object('tipo', v_rot); v_etapa := 'convenio'; continue mostrar;
        end if;
        v_e := v_e - 'esp';
      end if;
      select coalesce(jsonb_agg(s.id order by s.nome), '[]'),
             string_agg('*' || x.n || '* - ' || s.nome, E'\n' order by s.nome), count(*)
        into v_opts, v_lista, v_n
      from (select s0.*, row_number() over (order by s0.nome) as n from public.especialidades s0
            where s0.empresa_id = p_empresa_id and s0.ativo and s0.tipo = v_rot
              and (v_sol or exists (select 1 from public.profissionais p join public.agenda_grade g on g.profissional_id = p.id
                                    where p.especialidade_id = s0.id and p.ativo))) x
      join public.especialidades s on s.id = x.id;
      if v_n = 0 then
        return privado.fn_assistente_transferir(v_resp || ('No momento não há agenda de ' || case when v_rot = 'exame' then 'exames' else 'consultas' end ||
          ' disponível por aqui. Vou te encaminhar para a nossa equipe.'), v_e || jsonb_build_object('etapa', v_etapa),
          'Sem agenda de ' || v_rot || ' cadastrada no assistente', p_texto, v_fuso);
      elsif v_n = 1 then
        v_e := v_e || jsonb_build_object('esp', v_opts -> 0); v_etapa := 'convenio'; continue mostrar;
      end if;
      v_e := v_e || jsonb_build_object('opts', v_opts);
      v_resp := v_resp || (case when v_rot = 'exame' then 'Qual *exame*?' else 'Qual *especialidade*?' end || E'\n\n' || v_lista || v_fim);
      exit;
    when 'convenio' then
      if v_e ? 'conv' then v_etapa := 'profissional'; continue mostrar; end if;
      select coalesce(jsonb_agg(c.id order by c.nome), '[]'), string_agg('*' || c.n || '* - ' || c.nome, E'\n' order by c.nome), count(*)
        into v_opts, v_lista, v_n
      from (select c0.*, row_number() over (order by c0.nome) as n from public.convenios c0
            where c0.empresa_id = p_empresa_id and c0.ativo) c;
      if v_n = 0 then
        v_e := v_e || jsonb_build_object('conv', null); v_etapa := 'profissional'; continue mostrar;
      end if;
      v_e := v_e || jsonb_build_object('opts', v_opts);
      v_resp := v_resp || ('Qual o seu *convênio*?' || E'\n\n' || v_lista || v_fim);
      exit;
    when 'profissional' then
      if v_sol and not v_e ? 'remarcar' then
        if v_e ->> 'prof' is not null and not exists (select 1 from public.profissionais p where p.id = (v_e ->> 'prof')::uuid
                                                      and p.ativo and p.especialidade_id = (v_e ->> 'esp')::uuid) then
          v_e := v_e - 'prof';
        end if;
        v_e := v_e || jsonb_build_object('sol', true); v_etapa := 'preferencia'; continue mostrar;
      end if;
      if v_e ? 'prof' then
        if v_e ->> 'prof' is null or exists (select 1 from public.profissionais p where p.id = (v_e ->> 'prof')::uuid and p.ativo
                                               and p.especialidade_id = (v_e ->> 'esp')::uuid) then
          v_etapa := 'horario'; continue mostrar;
        end if;
        v_e := v_e - 'prof';
      end if;
      select coalesce(jsonb_agg(p.id order by p.nome), '[]'), string_agg('*' || (p.n + 1) || '* - ' || p.nome, E'\n' order by p.nome), count(*)
        into v_opts, v_lista, v_n
      from (select p0.*, row_number() over (order by p0.nome) as n from public.profissionais p0
            where p0.empresa_id = p_empresa_id and p0.ativo and p0.especialidade_id = (v_e ->> 'esp')::uuid
              and exists (select 1 from public.agenda_grade g where g.profissional_id = p0.id)
              and ((v_e ->> 'conv') is null
                   or not exists (select 1 from public.profissional_convenios pc where pc.profissional_id = p0.id)
                   or exists (select 1 from public.profissional_convenios pc where pc.profissional_id = p0.id
                              and pc.convenio_id = (v_e ->> 'conv')::uuid))) p;
      if v_n = 0 and v_emp.assistente_pedido_sem_horario and not v_e ? 'remarcar' then
        v_resp := v_resp || ('Não há horários disponíveis por aqui para essa especialidade com o seu convênio.'::text);
        v_e := v_e - 'opts' - 'prof' || jsonb_build_object('sol', true, 'motivo', 'sem_horario');
        v_etapa := 'preferencia'; continue mostrar;
      elsif v_n = 0 then
        return privado.fn_assistente_transferir(v_resp || 'Não encontrei profissional dessa especialidade para o seu convênio. Vou te encaminhar para a nossa equipe.'::text,
          v_e || jsonb_build_object('etapa', v_etapa), 'Sem profissional para a especialidade e o convênio escolhidos', p_texto, v_fuso);
      elsif v_n = 1 then
        v_e := v_e || jsonb_build_object('prof', v_opts -> 0, 'pular', 0); v_etapa := 'horario'; continue mostrar;
      end if;
      v_e := v_e || jsonb_build_object('opts', jsonb_build_array(null) || v_opts);
      v_resp := v_resp || ('Com qual *profissional*?' || E'\n\n*1* - Primeiro horário disponível (qualquer profissional)\n' || v_lista || v_fim);
      exit;
    when 'horario' then
      v_dia := (v_e ->> 'dia')::date;
      v_de := now() + make_interval(hours => v_emp.assistente_antecedencia_h);
      v_ate := now() + make_interval(days => v_emp.assistente_dias);
      if v_dia is not null then
        v_de := greatest(v_de, v_dia::timestamp at time zone v_fuso);
        v_ate := least(v_ate, ((v_dia + 1)::timestamp at time zone v_fuso) - interval '1 second');
      end if;
      select coalesce(jsonb_agg(jsonb_build_object('p', l.profissional_id, 'i', l.inicio) order by l.n), '[]'),
             string_agg('*' || (l.n - coalesce((v_e ->> 'pular')::int, 0)) || '* - ' || privado.fn_data_br(l.inicio, v_fuso) ||
                        case when (v_e ->> 'prof') is null then ' · ' || l.profissional else '' end, E'\n' order by l.n),
             count(*)
        into v_opts, v_lista, v_n
      from (select f.*, row_number() over (order by f.inicio, f.profissional) as n
            from privado.fn_agenda_livres(p_empresa_id, (v_e ->> 'esp')::uuid, (v_e ->> 'prof')::uuid, (v_e ->> 'conv')::uuid,
                                          v_de, v_ate, 200, 0) f
            where v_e ->> 'periodo' is null
               or (v_e ->> 'periodo' = 'manha' and extract(hour from f.inicio at time zone v_fuso) < 12)
               or (v_e ->> 'periodo' = 'tarde' and extract(hour from f.inicio at time zone v_fuso) between 12 and 17)
               or (v_e ->> 'periodo' = 'noite' and extract(hour from f.inicio at time zone v_fuso) >= 18)) l
      where l.n > coalesce((v_e ->> 'pular')::int, 0) and l.n <= coalesce((v_e ->> 'pular')::int, 0) + 5;
      if v_n = 0 then
        if coalesce((v_e ->> 'pular')::int, 0) > 0 then
          v_resp := v_resp || ('Não há mais horários nesse período. Veja os primeiros de novo:'::text);
          v_e := v_e || jsonb_build_object('pular', 0); continue mostrar;
        elsif v_e ->> 'periodo' is not null then
          v_resp := v_resp || ('Não há horários livres ' || case v_e ->> 'periodo' when 'manha' then 'pela manhã' when 'tarde' then 'à tarde' else 'à noite' end ||
                               case when v_dia is not null then ' em ' || to_char(v_dia, 'DD/MM') else '' end || '. Veja os outros disponíveis:');
          v_e := v_e - 'periodo'; continue mostrar;
        elsif v_dia is not null then
          v_resp := v_resp || ('Não há horários livres em ' || to_char(v_dia, 'DD/MM') || '. Veja os próximos disponíveis:');
          v_e := v_e - 'dia'; continue mostrar;
        end if;
        if v_emp.assistente_pedido_sem_horario and not v_e ? 'remarcar' then
          v_resp := v_resp || ('Não há horários livres por aqui nos próximos ' || v_emp.assistente_dias || ' dias.');
          v_e := v_e - 'opts' || jsonb_build_object('sol', true, 'motivo', 'sem_horario');
          v_etapa := 'preferencia'; continue mostrar;
        end if;
        return privado.fn_assistente_transferir(v_resp || ('Não há horários livres nos próximos ' || v_emp.assistente_dias ||
                                  ' dias. Vou te encaminhar para a nossa equipe.'), v_e || jsonb_build_object('etapa', v_etapa),
                                  'Sem horários livres no período do assistente', p_texto, v_fuso);
      end if;
      v_e := v_e || jsonb_build_object('opts', v_opts);
      v_resp := v_resp || ('Escolha o *horário*' ||
                           case when v_dia is not null or v_e ->> 'periodo' is not null then ' (' ||
                             concat_ws(', ', to_char(v_dia, 'DD/MM'),
                               case v_e ->> 'periodo' when 'manha' then 'manhã' when 'tarde' then 'tarde' when 'noite' then 'noite' end) || ')'
                           else '' end ||
                           E':\n\n' || v_lista || E'\n\n*9* - Ver mais horários\nOu escreva o dia que prefere (ex.: ' ||
                           to_char((now() at time zone v_fuso)::date + 7, 'DD/MM') || ' ou "sexta à tarde").' || v_fim);
      exit;
    when 'preferencia' then
      if coalesce((v_e ->> 'pref')::boolean, false) or v_e ->> 'dia' is not null or v_e ->> 'periodo' is not null then
        v_e := v_e || jsonb_build_object('pref', true); v_etapa := 'quem'; continue mostrar;
      end if;
      v_resp := v_resp || ('Vou registrar o seu *pedido de agendamento* e a nossa equipe confirma o horário com você por aqui.' ||
        E'\n\nQual período você prefere?\n\n*1* - Manhã\n*2* - Tarde\n*3* - Qualquer horário' ||
        E'\n\nOu escreva o dia que prefere (ex.: sexta de manhã).' || v_fim);
      exit;
    when 'quem' then
      v_resp := v_resp || (E'O atendimento é para você?\n\n*1* - Sim, para mim\n*2* - Para outra pessoa (filho, mãe, pai…)'::text || v_fim);
      exit;
    when 'nome' then
      v_resp := v_resp || (case when (v_e ->> 'outro')::boolean then 'Qual o *nome completo* do paciente?'
                                else 'Qual o seu *nome completo*?' end);
      exit;
    when 'nascimento' then
      v_resp := v_resp || (case when (v_e ->> 'outro')::boolean then 'Qual a *data de nascimento* do paciente? (ex.: 25/03/1980)'
                                else 'Qual a sua *data de nascimento*? (ex.: 25/03/1980)' end);
      exit;
    when 'cpf' then
      v_resp := v_resp || (case when (v_e ->> 'outro')::boolean then 'Qual o *CPF* do paciente?' else 'Qual o seu *CPF*?' end ||
                           E' Usamos só para localizar o cadastro.\n\n_Se o paciente não tiver CPF, responda NÃO TENHO._');
      exit;
    when 'confirmar' then
      if coalesce((v_e ->> 'sol')::boolean, false) then
        select case when s.tipo = 'exame' then 'Exame' else 'Especialidade' end into v_rot from public.especialidades s where s.id = (v_e ->> 'esp')::uuid;
        v_resp := v_resp || ('Confira o *pedido*:' || E'\n\n' ||
          '*' || coalesce(v_rot, 'Especialidade') || ':* ' || coalesce((select nome from public.especialidades where id = (v_e ->> 'esp')::uuid), '') || E'\n' ||
          coalesce('*Profissional:* ' || (select nome from public.profissionais where id = (v_e ->> 'prof')::uuid) || E'\n', '') ||
          coalesce('*Convênio:* ' || (select nome from public.convenios where id = (v_e ->> 'conv')::uuid) || E'\n', '') ||
          '*Preferência:* ' || coalesce(nullif(concat_ws(', ', to_char((v_e ->> 'dia')::date, 'DD/MM'),
             case v_e ->> 'periodo' when 'manha' then 'manhã' when 'tarde' then 'tarde' when 'noite' then 'noite' end), ''),
             'qualquer horário') || E'\n' ||
          '*Paciente:* ' || coalesce(v_e ->> 'nome', '') ||
          coalesce(' (' || to_char((v_e ->> 'nasc')::date, 'DD/MM/YYYY') || ')', '') ||
          coalesce(E'\n*CPF:* ***.' || substr(v_e ->> 'cpf', 4, 3) || '.' || substr(v_e ->> 'cpf', 7, 3) || '-**', '') ||
          E'\n\n*1* - Enviar pedido\n*2* - Mudar a preferência' || v_fim);
        exit;
      end if;
      select case when s.tipo = 'exame' then 'Exame' else 'Especialidade' end into v_rot from public.especialidades s where s.id = (v_e ->> 'esp')::uuid;
      v_resp := v_resp || (case when v_e ? 'remarcar' then 'Confira a *remarcação*:' else 'Confira os dados:' end || E'\n\n' ||
        '*' || coalesce(v_rot, 'Especialidade') || ':* ' || coalesce((select nome from public.especialidades where id = (v_e ->> 'esp')::uuid), '') || E'\n' ||
        '*Profissional:* ' || coalesce((select nome from public.profissionais where id = (v_e -> 'slot' ->> 'p')::uuid), '') || E'\n' ||
        '*Data:* ' || privado.fn_data_br((v_e -> 'slot' ->> 'i')::timestamptz, v_fuso) || E'\n' ||
        coalesce('*Convênio:* ' || (select nome from public.convenios where id = (v_e ->> 'conv')::uuid) || E'\n', '') ||
        '*Paciente:* ' || coalesce(v_e ->> 'nome', '') ||
        coalesce(' (' || to_char((v_e ->> 'nasc')::date, 'DD/MM/YYYY') || ')', '') ||
        coalesce(E'\n*CPF:* ***.' || substr(v_e ->> 'cpf', 4, 3) || '.' || substr(v_e ->> 'cpf', 7, 3) || '-**', '') ||
        E'\n\n*1* - Confirmar\n*2* - Escolher outro horário' || v_fim);
      exit;
    when 'minhas' then
      select coalesce(jsonb_agg(c.id order by c.inicio), '[]'),
             string_agg('*' || c.n || '* - ' || privado.fn_data_br(c.inicio, v_fuso) || ' · ' || s.nome || ' · ' || p.nome ||
                        ' (' || c.paciente_nome || ')' || case when c.status = 'confirmada' then ' ✔' else '' end, E'\n' order by c.inicio),
             count(*)
        into v_opts, v_lista, v_n
      from (select c0.*, row_number() over (order by c0.inicio) as n from public.consultas c0
            where p_contato_id is not null and c0.contato_id = p_contato_id and c0.empresa_id = p_empresa_id
              and c0.status in ('agendada', 'confirmada') and c0.inicio > now()
            order by c0.inicio limit 9) c
      join public.especialidades s on s.id = c.especialidade_id
      join public.profissionais p on p.id = c.profissional_id;
      select string_agg(x.codigo, ', ' order by x.criado_em) into v_txt2 from public.solicitacoes_agendamento x
       where p_contato_id is not null and x.contato_id = p_contato_id and x.empresa_id = p_empresa_id and x.status = 'pendente';
      if v_txt2 is not null then
        v_resp := v_resp || ('📝 Pedido de agendamento em análise (protocolo ' || v_txt2 || '). A nossa equipe vai confirmar o horário por aqui.');
      end if;
      if v_n = 0 then
        v_resp := v_resp || ('Não encontrei consultas futuras marcadas para este número.'::text);
        v_e := v_e - 'opts'; v_etapa := 'menu'; continue mostrar;
      end if;
      v_e := v_e || jsonb_build_object('opts', v_opts);
      v_resp := v_resp || ('Suas *consultas*:' || E'\n\n' || v_lista || E'\n\nResponda com o número da consulta.' || v_fim);
      exit;
    when 'consulta' then
      select * into v_c from public.consultas where id = (v_e ->> 'consulta')::uuid;
      v_resp := v_resp || ('*' || privado.fn_data_br(v_c.inicio, v_fuso) || '* · ' ||
        (select nome from public.profissionais where id = v_c.profissional_id) || ' (' || v_c.paciente_nome || ')' || E'\n\n' ||
        E'*1* - Confirmar presença\n*2* - Remarcar\n*3* - Cancelar' || v_fim);
      exit;
    when 'cancelar' then
      select * into v_c from public.consultas where id = (v_e ->> 'consulta')::uuid;
      v_resp := v_resp || ('Tem certeza de que deseja *cancelar* a consulta de ' || privado.fn_data_br(v_c.inicio, v_fuso) ||
                           E'?\n\n*1* - Sim, cancelar\n*2* - Não');
      exit;
    when 'preparo' then
      select coalesce(jsonb_agg(x.id order by x.nome), '[]'), string_agg('*' || x.n || '* - ' || x.nome, E'\n' order by x.nome), count(*)
        into v_opts, v_lista, v_n
      from (select s.id, s.nome, row_number() over (order by s.nome) as n from public.especialidades s
            where s.empresa_id = p_empresa_id and s.ativo and s.tipo = 'exame' and btrim(coalesce(s.orientacoes, '')) <> '') x;
      if v_n = 0 then
        v_resp := v_resp || ('Ainda não há orientações de preparo cadastradas. Se quiser, fale com um atendente.'::text);
        v_etapa := 'menu'; continue mostrar;
      end if;
      v_e := v_e || jsonb_build_object('opts', v_opts);
      v_resp := v_resp || ('Preparo de qual *exame*?' || E'\n\n' || v_lista || v_fim);
      exit;
    when 'info' then
      select coalesce(jsonb_agg(x.id order by x.titulo), '[]'), string_agg('*' || x.n || '* - ' || x.titulo, E'\n' order by x.titulo), count(*)
        into v_opts, v_lista, v_n
      from (select k.id, k.titulo, row_number() over (order by k.titulo) as n from public.assistente_conhecimento k
            where k.empresa_id = p_empresa_id and k.ativo) x;
      if v_n = 0 then v_etapa := 'menu'; continue mostrar; end if;
      v_e := v_e || jsonb_build_object('opts', v_opts);
      v_resp := v_resp || ('Sobre o que você quer saber?' || E'\n\n' || v_lista || v_fim);
      exit;
    else
      v_etapa := 'menu';
    end case;
  end loop;

  return jsonb_build_object('respostas', to_jsonb(v_resp), 'estado', v_e || jsonb_build_object('etapa', v_etapa), 'acao', v_acao,
                            'mascarar', v_mascarar);
end $$;

-- Métricas: registra um evento do assistente (sem texto do paciente)
create or replace function privado.fn_assistente_evento(p_empresa_id uuid, p_atendimento_id uuid, p_tipo text, p_detalhe text default null)
returns void language sql security definer set search_path = '' as $$
  insert into public.assistente_eventos (empresa_id, atendimento_id, tipo, detalhe)
  values (p_empresa_id, p_atendimento_id, p_tipo, left(nullif(btrim(coalesce(p_detalhe, '')), ''), 200))
$$;

-- Chamado a cada mensagem do paciente (antes do menu de boas-vindas). true = o assistente cuidou da mensagem.
-- Só conversa nova (fila geral, sem equipe e sem menu) ou já com o assistente; parou quando alguém assumiu ou transferiu.
drop function if exists privado.fn_processar_assistente(uuid, text);
create or replace function privado.fn_processar_assistente(p_atendimento_id uuid, p_texto text, p_mensagem_id uuid default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_at     public.atendimentos;
  v_emp    public.empresas;
  v_estado jsonb;
  v_r      jsonb;
  v_txt    text;
  v_urg    boolean;
begin
  select * into v_at from public.atendimentos where id = p_atendimento_id for update;
  if not found or v_at.status <> 'pendente' or v_at.usuario_id is not null then return false; end if;
  if v_at.assistente_status is not null and v_at.assistente_status <> 'conversando' then return false; end if;
  if v_at.assistente_status is null and (v_at.departamento_id is not null or v_at.menu_status is not null) then return false; end if;
  select * into v_emp from public.empresas where id = v_at.empresa_id;
  if not v_emp.assistente_ativo then
    if v_at.assistente_status = 'conversando' then      -- desligaram no meio da conversa: vai para a equipe
      update public.atendimentos set assistente_status = 'transferido' where id = p_atendimento_id;
      delete from public.assistente_sessoes where atendimento_id = p_atendimento_id;
    end if;
    return false;
  end if;

  select estado into v_estado from public.assistente_sessoes where atendimento_id = p_atendimento_id;
  v_r := privado.fn_assistente_passo(v_at.empresa_id, v_at.contato_id, v_estado, p_texto, false, p_atendimento_id);
  -- Métricas (só tipo e detalhe curto; o texto do paciente nunca entra)
  if v_at.assistente_status is null then
    perform privado.fn_assistente_evento(v_at.empresa_id, p_atendimento_id, 'inicio', null);
  end if;
  if v_r ->> 'acao' = 'transferir' then
    perform privado.fn_assistente_evento(v_at.empresa_id, p_atendimento_id,
      case when coalesce((v_r ->> 'urgente')::boolean, false) then 'urgente' else 'transferiu' end,
      regexp_replace(regexp_replace(split_part(coalesce(v_r ->> 'motivo', ''), ' · ', 1), ' [A-Z0-9]{6}( |$)', ' ', 'g'), '\s+$', ''));
  elsif v_r ->> 'acao' = 'encerrar' then
    perform privado.fn_assistente_evento(v_at.empresa_id, p_atendimento_id,
      case when v_r ->> 'resumo' ~ '^pedido' then 'solicitou'
           when v_r ->> 'resumo' ~ 'remarcad' then 'remarcou'
           when v_r ->> 'resumo' ~ 'agendad' then 'agendou'
           when v_r ->> 'resumo' ~ 'confirmada' then 'confirmou'
           when v_r ->> 'resumo' ~ 'cancelada' then 'cancelou'
           else 'concluiu' end,
      case when v_r ->> 'resumo' ~ '^pedido|agendad|remarcad'
           then (select nome from public.especialidades where id = privado.fn_uuid_ou_nulo(v_estado ->> 'esp')) end);
  elsif coalesce((v_r -> 'estado' ->> 'tent')::int, 0) > coalesce((v_estado ->> 'tent')::int, 0) then
    perform privado.fn_assistente_evento(v_at.empresa_id, p_atendimento_id, 'nao_entendeu', v_r -> 'estado' ->> 'etapa');
  end if;
  v_txt := array_to_string(array(select jsonb_array_elements_text(v_r -> 'respostas')), E'\n\n');
  -- CPF digitado pelo paciente: a mensagem fica gravada com o número mascarado (o completo vai só para a consulta)
  if coalesce((v_r ->> 'mascarar')::boolean, false) and p_mensagem_id is not null then
    update public.mensagens set conteudo = privado.fn_mascarar_cpf(conteudo) where id = p_mensagem_id;
    update public.atendimentos set ultima_mensagem = left(privado.fn_mascarar_cpf(ultima_mensagem), 280)
     where id = p_atendimento_id and ultima_mensagem_id = p_mensagem_id;
  end if;
  if btrim(coalesce(v_txt, '')) <> '' then
    insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, status_leitura)
    values (p_atendimento_id, 'atendente', v_emp.assistente_nome, left(v_txt, 4096), 'pendente');
  end if;

  if v_r ->> 'acao' = 'transferir' then
    delete from public.assistente_sessoes where atendimento_id = p_atendimento_id;
    v_urg := coalesce((v_r ->> 'urgente')::boolean, false);
    perform privado.fn_registrar_sistema(p_atendimento_id,
      case when v_urg then 'URGENTE: assistente virtual encaminhou a conversa para a equipe'
           else 'Assistente virtual encaminhou a conversa para a equipe' end
      || coalesce(' · ' || (v_r ->> 'motivo'), ''));
    update public.atendimentos set assistente_status = 'transferido',
           assistente_resumo = left(nullif(btrim(v_r ->> 'resumo'), ''), 2000),
           prioridade = case when v_urg then 2 else prioridade end,
           departamento_id = case when v_urg
             then coalesce(v_emp.assistente_urgente_departamento_id, v_emp.assistente_departamento_id, departamento_id)
             else coalesce(v_emp.assistente_departamento_id, departamento_id) end,
           -- urgência sem equipe definida: não passa pelo menu de boas-vindas
           menu_status = case when v_urg and coalesce(v_emp.assistente_urgente_departamento_id,
                                v_emp.assistente_departamento_id, departamento_id) is null
                              then 'desistiu' else menu_status end
     where id = p_atendimento_id;
    return false;     -- segue o fluxo normal (menu, expediente, distribuição, aviso de fila)
  elsif v_r ->> 'acao' = 'encerrar' then
    delete from public.assistente_sessoes where atendimento_id = p_atendimento_id;
    perform privado.fn_registrar_sistema(p_atendimento_id,
      'Atendimento concluído pelo assistente virtual' || coalesce(' · ' || (v_r ->> 'resumo'), ''));
    update public.atendimentos set assistente_status = 'concluido', status = 'encerrado' where id = p_atendimento_id;
    return true;
  end if;
  insert into public.assistente_sessoes (atendimento_id, empresa_id, estado)
  values (p_atendimento_id, v_at.empresa_id, v_r -> 'estado')
  on conflict (atendimento_id) do update set estado = excluded.estado, atualizado_em = now();
  if v_at.assistente_status is null then
    update public.atendimentos set assistente_status = 'conversando' where id = p_atendimento_id;
  end if;
  return true;
end $$;

-- Alguém assumiu, transferiu ou encerrou a conversa que estava com o assistente: ele para.
create or replace function privado.fn_atendimento_assistente()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.assistente_status = 'conversando' and new.assistente_status = 'conversando'
     and (new.usuario_id is not null or new.departamento_id is distinct from old.departamento_id or new.status <> 'pendente') then
    new.assistente_status := 'transferido';
  end if;
  return new;
end $$;
drop trigger if exists trg_atendimentos_assistente on public.atendimentos;
create trigger trg_atendimentos_assistente
  before update of usuario_id, departamento_id, status on public.atendimentos
  for each row execute function privado.fn_atendimento_assistente();

-- Paciente parou de responder ao assistente: encerra (pg_cron, em fn_automacoes)
create or replace function privado.fn_expirar_assistente()
returns int language plpgsql security definer set search_path = '' as $$
declare r record; v_n int := 0;
begin
  for r in
    select a.id, a.empresa_id, (select s.estado ->> 'etapa' from public.assistente_sessoes s where s.atendimento_id = a.id) as etapa
    from public.atendimentos a join public.empresas e on e.id = a.empresa_id
    where a.status = 'pendente' and a.assistente_status = 'conversando'
      and coalesce(a.ultima_msg_cliente_em, a.criado_em) < now() - make_interval(mins => e.assistente_espera_min)
    for update of a skip locked
  loop
    perform privado.fn_enviar_automatica(r.id,
      'Como não tivemos resposta, encerrei esta conversa. Quando quiser, é só mandar uma mensagem. 🙂', null::public.usuarios);
    perform privado.fn_registrar_sistema(r.id, 'Conversa com o assistente virtual encerrada por falta de resposta');
    perform privado.fn_assistente_evento(r.empresa_id, r.id, 'expirou', r.etapa);
    update public.atendimentos set assistente_status = 'expirado', status = 'encerrado' where id = r.id;
    v_n := v_n + 1;
  end loop;
  delete from public.assistente_sessoes s
   where not exists (select 1 from public.atendimentos a where a.id = s.atendimento_id
                     and a.status = 'pendente' and a.assistente_status = 'conversando');
  return v_n;
end $$;

-- ---------------------------------------------------------------------------
-- Botões e listas do WhatsApp (mensagens interativas)
-- ---------------------------------------------------------------------------
-- Lê as opções numeradas de um texto automático ("*1* - Cardiologia", "_0 - Voltar ao início_") e devolve
-- { corpo, tipo: botoes | lista, opcoes: [{ n, titulo, descricao }] } ou null quando não cabe nos limites da Meta
-- (botão: até 3, título até 20; lista: até 10 linhas, título até 24, descrição até 72; corpo até 1024).
-- O texto completo continua em mensagens.conteudo: é o que o painel mostra e o que sai se a Meta recusar.
create or replace function privado.fn_interativo(p_texto text)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare
  v_linha text; v_m text[]; v_corpo text[] := '{}'; v_ops jsonb := '[]'; v_txt text; v_tit text; v_desc text;
  v_botoes boolean := true; v_n int := 0; v_curto text; v_corpo_txt text;
begin
  if p_texto is null then return null; end if;
  foreach v_linha in array regexp_split_to_array(p_texto, E'\n') loop
    v_m := coalesce(regexp_match(btrim(v_linha), '^\*(\d{1,2})\* - (.+)$'), regexp_match(btrim(v_linha), '^_(\d{1,2}) - (.+)_$'));
    if v_m is null then v_corpo := v_corpo || v_linha; continue; end if;
    v_n := v_n + 1;
    v_txt := btrim(replace(replace(v_m[2], '*', ''), '_', ''));
    v_curto := btrim(regexp_replace(v_txt, '\s*\([^)]*\)\s*$', ''));          -- "Para outra pessoa (filho…)" → "Para outra pessoa"
    if char_length(v_curto) > 20 or v_curto = '' then v_botoes := false; end if;
    if position(' · ' in v_txt) > 0 and position(' · ' in v_txt) <= 25 then   -- "qua, 10/12 às 08:00 · Dr. X"
      v_tit := split_part(v_txt, ' · ', 1); v_desc := substr(v_txt, position(' · ' in v_txt) + 3);
    elsif char_length(v_txt) <= 24 then v_tit := v_txt; v_desc := null;
    else v_tit := left(v_txt, 23) || '…'; v_desc := v_txt;
    end if;
    v_ops := v_ops || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('n', v_m[1]::int, 'titulo', v_tit, 'curto', v_curto,
                                                                              'descricao', left(v_desc, 72))));
  end loop;
  if v_n = 0 or v_n > 10 then return null; end if;
  v_corpo_txt := btrim(regexp_replace(array_to_string(v_corpo, E'\n'), '\n{3,}', E'\n\n', 'g'), E' \n\t');
  if v_corpo_txt = '' then v_corpo_txt := 'Escolha uma opção:'; end if;
  if char_length(v_corpo_txt) > 1024 then return null; end if;
  if v_botoes and v_n <= 3 then
    return jsonb_build_object('tipo', 'botoes', 'corpo', v_corpo_txt,
      'opcoes', (select jsonb_agg(jsonb_build_object('n', o -> 'n', 'titulo', o ->> 'curto')) from jsonb_array_elements(v_ops) o));
  end if;
  return jsonb_build_object('tipo', 'lista', 'corpo', v_corpo_txt,
    'opcoes', (select jsonb_agg(o - 'curto') from jsonb_array_elements(v_ops) o));
end $$;

-- Chamado pelo trigger antes de gravar mensagens automáticas (assistente, menu, avisos): anexa os botões em dados.
-- ref = início do id da mensagem; o toque do paciente só vale se for nesta mensagem (a última com botões).
create or replace function privado.fn_dados_interativo(p_empresa_id uuid, p_mensagem_id uuid, p_texto text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v jsonb;
begin
  if not coalesce((select botoes_interativos from public.empresas where id = p_empresa_id), false) then return null; end if;
  v := privado.fn_interativo(p_texto);
  if v is null then return null; end if;
  return jsonb_build_object('interativo', v || jsonb_build_object('ref', left(p_mensagem_id::text, 8)));
end $$;

-- Toque num botão ou item de lista: devolve o número da opção se a resposta for da última mensagem com botões
-- do atendimento; senão, o texto do botão (vale como se o paciente tivesse digitado).
create or replace function privado.fn_resposta_interativa(p_atendimento_id uuid, p_dados jsonb, p_texto text)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_m text[]; v_ref text;
begin
  v_m := regexp_match(coalesce(p_dados ->> 'resposta_id', ''), '^op:([0-9a-f]{8})\|(\d{1,2})$');
  if v_m is null then return p_texto; end if;
  select m.dados -> 'interativo' ->> 'ref' into v_ref from public.mensagens m
   where m.atendimento_id = p_atendimento_id and m.remetente_tipo = 'atendente' and m.dados ? 'interativo'
   order by m.enviado_em desc limit 1;
  return case when v_ref = v_m[1] then v_m[2] else p_texto end;
end $$;

-- ---------------------------------------------------------------------------
-- Lembrete na véspera (modelo aprovado com botões Confirmar / Remarcar / Cancelar)
-- ---------------------------------------------------------------------------
-- Resposta a um botão do lembrete (payload "lembrete:<acao>:<consulta>"). true = tratado (não segue para menu/fila).
create or replace function privado.fn_processar_lembrete(p_atendimento_id uuid, p_dados jsonb, p_mensagem_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_m   text[];
  v_at  public.atendimentos;
  v_emp public.empresas;
  v_c   public.consultas;
  v_num int;
  v_dt  text;
  v_rot text;
begin
  v_m := regexp_match(coalesce(p_dados ->> 'resposta_id', ''), '^lembrete:(confirmar|remarcar|cancelar):([0-9a-f-]{36})$');
  if v_m is null then return false; end if;
  select * into v_at from public.atendimentos where id = p_atendimento_id for update;
  select * into v_c from public.consultas where id = v_m[2]::uuid and empresa_id = v_at.empresa_id
     and contato_id is not distinct from v_at.contato_id;
  if not found then return false; end if;
  select * into v_emp from public.empresas where id = v_at.empresa_id;
  v_num := case v_m[1] when 'confirmar' then 1 when 'remarcar' then 2 else 3 end;
  perform privado.fn_assistente_evento(v_at.empresa_id, p_atendimento_id,
    case v_num when 1 then 'lembrete_confirmou' when 2 then 'lembrete_remarcar' else 'lembrete_cancelar' end, null);
  v_dt := privado.fn_data_br(v_c.inicio, coalesce(v_emp.fuso, 'America/Fortaleza'));

  -- Com o assistente: ele segue a conversa na etapa da consulta (mesmas regras de prazo e confirmação)
  if v_emp.assistente_ativo and v_at.status = 'pendente' and v_at.usuario_id is null
     and (v_at.assistente_status = 'conversando'
          or (v_at.assistente_status is null and v_at.departamento_id is null and v_at.menu_status is null)) then
    insert into public.assistente_sessoes (atendimento_id, empresa_id, estado)
    values (p_atendimento_id, v_at.empresa_id, jsonb_build_object('etapa', 'consulta', 'consulta', v_c.id, 'lgpd', true))
    on conflict (atendimento_id) do update set estado = excluded.estado, atualizado_em = now();
    if privado.fn_processar_assistente(p_atendimento_id, v_num::text, p_mensagem_id) then return true; end if;
    return false;
  end if;

  -- Sem o assistente: confirma na hora; remarcar e cancelar vão para a equipe com um resumo
  if v_num = 1 and v_c.status in ('agendada', 'confirmada') and v_c.inicio > now() then
    if v_c.status = 'agendada' then
      update public.consultas set status = 'confirmada', status_em = now() where id = v_c.id returning * into v_c;
      perform privado.fn_agenda_evento(v_c, 'status');
    end if;
    perform privado.fn_enviar_automatica(p_atendimento_id, '✅ Presença confirmada para ' || v_dt || '. Até lá!', null::public.usuarios);
    perform privado.fn_registrar_sistema(p_atendimento_id, 'Paciente confirmou pelo lembrete a consulta ' || v_c.codigo);
    -- Conversa aberta só por este toque: encerra, para não ocupar a fila
    if v_at.status = 'pendente' and v_at.usuario_id is null
       and (select count(*) from public.mensagens where atendimento_id = p_atendimento_id and remetente_tipo = 'cliente') = 1 then
      update public.atendimentos set status = 'encerrado' where id = p_atendimento_id;
    end if;
    return true;
  end if;
  v_rot := case v_num when 1 then 'confirmar' when 2 then 'remarcar' else 'cancelar' end;
  perform privado.fn_registrar_sistema(p_atendimento_id, 'Paciente pediu pelo lembrete para ' || v_rot || ' a consulta ' || v_c.codigo);
  update public.atendimentos set
         assistente_resumo = left('Lembrete da véspera: o paciente quer ' || v_rot || ' a consulta ' || v_c.codigo || ' (' || v_dt || ', ' ||
           coalesce((select nome from public.profissionais where id = v_c.profissional_id), '') || ', ' || v_c.paciente_nome || ').', 2000),
         departamento_id = coalesce(departamento_id, v_emp.assistente_departamento_id),
         menu_status = coalesce(menu_status, 'desistiu')
   where id = p_atendimento_id;
  perform privado.fn_enviar_automatica(p_atendimento_id,
    'Recebemos o seu pedido para ' || v_rot || ' a consulta de ' || v_dt || '. Nossa equipe vai falar com você em instantes.', null::public.usuarios);
  return false;    -- segue para a fila da equipe
end $$;

-- Valor de uma variável do lembrete (lembrete_variaveis)
create or replace function privado.fn_lembrete_valor(p_chave text, p_c public.consultas, p_fuso text, p_empresa text)
returns text language sql stable security definer set search_path = '' as $$
  select coalesce(nullif(btrim(case p_chave
    when 'nome' then split_part(btrim(p_c.paciente_nome), ' ', 1)
    when 'paciente' then p_c.paciente_nome
    when 'especialidade' then (select nome from public.especialidades where id = p_c.especialidade_id)
    when 'profissional' then (select nome from public.profissionais where id = p_c.profissional_id)
    when 'data' then to_char(p_c.inicio at time zone p_fuso, 'DD/MM')
    when 'dia_semana' then (array['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'])
                            [extract(dow from p_c.inicio at time zone p_fuso)::int + 1]
    when 'hora' then to_char(p_c.inicio at time zone p_fuso, 'HH24:MI')
    when 'data_completa' then privado.fn_data_br(p_c.inicio, p_fuso)
    when 'codigo' then p_c.codigo
    when 'empresa' then p_empresa
  end), ''), '-')
$$;

-- pg_cron (em fn_automacoes): na hora escolhida, envia o lembrete das consultas de amanhã (uma vez por consulta).
-- Pula quem pediu para não receber mensagens (opt-out), contatos anonimizados e consultas marcadas há menos de 2 h.
create or replace function privado.fn_enviar_lembretes_consulta()
returns int language plpgsql security definer set search_path = '' as $$
declare
  e      public.empresas;
  v_mod  public.modelos_mensagem;
  v_fuso text;
  v_agora timestamp;
  c      public.consultas;
  v_at   uuid;
  v_par  text[];
  v_txt  text;
  v_pay  jsonb;
  v_n    int := 0;
  i      int;
begin
  for e in select * from public.empresas where lembrete_ativo and lembrete_modelo_id is not null and ativa loop
    select * into v_mod from public.modelos_mensagem
     where id = e.lembrete_modelo_id and empresa_id = e.id and status = 'APPROVED' and suportado;
    if not found then continue; end if;
    v_fuso := coalesce(e.fuso, 'America/Fortaleza');
    v_agora := now() at time zone v_fuso;
    if v_agora::time < e.lembrete_hora then continue; end if;
    -- Botões de resposta rápida do modelo → ação pelo texto do botão
    select coalesce(jsonb_agg(case
             when privado.fn_assistente_norm(b ->> 'text') ~ 'confirm|sim|vou' then 'confirmar'
             when privado.fn_assistente_norm(b ->> 'text') ~ 'remarc|reagend|outro horario|mudar' then 'remarcar'
             when privado.fn_assistente_norm(b ->> 'text') ~ 'cancel|desmarc|nao vou' then 'cancelar' end order by o), '[]')
      into v_pay
      from jsonb_array_elements(v_mod.componentes) comp, jsonb_array_elements(coalesce(comp -> 'buttons', '[]')) with ordinality x(b, o)
     where comp ->> 'type' = 'BUTTONS' and b ->> 'type' = 'QUICK_REPLY';

    for c in
      select q.* from public.consultas q join public.contatos k on k.id = q.contato_id
       where q.empresa_id = e.id and q.status in ('agendada', 'confirmada') and q.lembrete_enviado_em is null
         and (q.inicio at time zone v_fuso)::date = v_agora::date + 1 and q.criado_em < now() - interval '2 hours'
         and k.opt_out_em is null and k.anonimizado_em is null
       order by q.inicio limit 200
       for update of q skip locked
    loop
      -- Modo sem custo: só lembra quem está com a janela de 24 h aberta (de graça); os outros ficam sem lembrete
      if privado.fn_envio_cobrado(e.id, v_mod.id, c.contato_id) then continue; end if;
      select a.id into v_at from public.atendimentos a
       where a.contato_id = c.contato_id and a.canal_id = v_mod.canal_id and a.status <> 'encerrado'
       order by a.criado_em desc limit 1;
      if v_at is null then   -- conversa só para o lembrete, já encerrada: a resposta do paciente abre uma nova
        insert into public.atendimentos (empresa_id, contato_id, canal_id, status, encerrado_em)
        values (e.id, c.contato_id, v_mod.canal_id, 'encerrado', now()) returning id into v_at;
      end if;
      v_par := '{}';
      for i in 1 .. v_mod.qtd_parametros loop
        v_par := v_par || privado.fn_lembrete_valor(coalesce(e.lembrete_variaveis[i], 'nome'), c, v_fuso, e.nome);
      end loop;
      v_txt := coalesce(v_mod.corpo, v_mod.nome);
      for i in 1 .. coalesce(array_length(v_par, 1), 0) loop
        v_txt := replace(v_txt, '{{' || i || '}}', v_par[i]);
      end loop;
      insert into public.mensagens (atendimento_id, remetente_tipo, remetente_nome, conteudo, tipo, status_leitura,
                                    modelo_id, modelo_parametros, dados)
      values (v_at, 'atendente', 'Lembrete automático', left(v_txt, 4096), 'template', 'pendente', v_mod.id, to_jsonb(v_par),
              jsonb_build_object('lembrete_consulta', c.id,
                'botoes_payload', (select coalesce(jsonb_agg(case when p #>> '{}' is null then null
                                                                  else 'lembrete:' || (p #>> '{}') || ':' || c.id end order by o), '[]')
                                     from jsonb_array_elements(v_pay) with ordinality y(p, o))));
      update public.consultas set lembrete_enviado_em = now() where id = c.id;
      perform privado.fn_assistente_evento(e.id, v_at, 'lembrete_enviado',
        (select nome from public.especialidades where id = c.especialidade_id));
      v_n := v_n + 1;
    end loop;
  end loop;
  return v_n;
end $$;

-- Testar o assistente pelo painel (gestores): mesma conversa, sem WhatsApp e sem gravar nada
create or replace function public.simular_assistente(p_estado jsonb, p_texto text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_eu public.usuarios := privado.fn_exigir_usuario(); v_r jsonb;
begin
  if v_eu.funcao not in ('admin', 'gestor') then
    raise exception 'Apenas administradores e gestores testam o assistente.' using errcode = '42501';
  end if;
  if char_length(coalesce(p_texto, '')) > 1000 then
    raise exception 'Mensagem longa demais.' using errcode = '22023';
  end if;
  -- "interativo" = como os botões/lista apareceriam no WhatsApp (o painel desenha e o clique manda o número)
  v_r := privado.fn_assistente_passo(v_eu.empresa_id, null, p_estado, p_texto, true);
  return v_r || jsonb_strip_nulls(jsonb_build_object('interativo', (select privado.fn_dados_interativo(v_eu.empresa_id, gen_random_uuid(),
    array_to_string(array(select jsonb_array_elements_text(v_r -> 'respostas')), E'\n\n'))) -> 'interativo'));
end $$;


-- -----------------------------------------------------------------------------
-- Modo sem custo (dez/2026): o que a Meta cobra
--   • marketing e autenticação: todo envio de modelo;
--   • utilidade: só fora da janela de 24 h (dentro dela é grátis); categoria desconhecida conta como utilidade;
--   • resposta livre dentro da janela: grátis (não passa por aqui).
-- -----------------------------------------------------------------------------
create or replace function privado.fn_modo_sem_custo(p_empresa_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select modo_sem_custo from public.empresas where id = p_empresa_id), true);
$$;

create or replace function privado.fn_categoria_cobrada(p_categoria text)
returns boolean language sql immutable set search_path = '' as $$
  select upper(coalesce(p_categoria, '')) in ('MARKETING', 'AUTHENTICATION');
$$;

create or replace function privado.fn_categoria_nome(p_categoria text)
returns text language sql immutable set search_path = '' as $$
  select case upper(coalesce(p_categoria, '')) when 'MARKETING' then 'marketing' when 'AUTHENTICATION' then 'autenticação'
              when 'UTILITY' then 'utilidade' else 'categoria desconhecida' end;
$$;

-- Janela de 24 h aberta para o contato no canal (o cliente escreveu há menos de 24 h)?
create or replace function privado.fn_janela_aberta(p_contato_id uuid, p_canal_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select max(ultima_msg_cliente_em) from public.atendimentos
                    where contato_id = p_contato_id and canal_id = p_canal_id), '-infinity') > now() - interval '24 hours';
$$;

-- Este envio de modelo seria cobrado e a empresa está no modo sem custo?
create or replace function privado.fn_envio_cobrado(p_empresa_id uuid, p_modelo_id uuid, p_contato_id uuid)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_m public.modelos_mensagem;
begin
  if not privado.fn_modo_sem_custo(p_empresa_id) then return false; end if;
  select * into v_m from public.modelos_mensagem where id = p_modelo_id;
  if not found then return false; end if;
  return privado.fn_categoria_cobrada(v_m.categoria) or not privado.fn_janela_aberta(p_contato_id, v_m.canal_id);
end $$;

-- Usada no envio de modelo pelo painel (iniciar conversa, modelo no chat e agendamentos): recusa com o motivo
create or replace function privado.fn_exigir_envio_gratuito(p_modelo public.modelos_mensagem, p_contato_id uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not privado.fn_modo_sem_custo(p_modelo.empresa_id) then return; end if;
  if privado.fn_categoria_cobrada(p_modelo.categoria) then
    raise exception 'Modo sem custo ligado: modelos de % são cobrados pela Meta em todo envio. Use um modelo de utilidade com o paciente que escreveu nas últimas 24 h, ou peça ao administrador para desligar o modo sem custo (Configurações → Custos da Meta).',
      privado.fn_categoria_nome(p_modelo.categoria) using errcode = '22023';
  end if;
  if not privado.fn_janela_aberta(p_contato_id, p_modelo.canal_id) then
    raise exception 'Modo sem custo ligado: este paciente não escreve há mais de 24 horas, e a Meta cobra pela mensagem iniciada pela empresa. Aguarde o paciente escrever ou peça ao administrador para desligar o modo sem custo (Configurações → Custos da Meta).'
      using errcode = '22023';
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- Situação do sistema (dez/2026, só administrador): um resumo para saber se está tudo funcionando.
-- Nunca devolve texto de mensagem nem nome de paciente: só contagens, horários, protocolos e motivos de erro.
-- -----------------------------------------------------------------------------
create or replace function public.situacao_sistema()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_eu public.usuarios := privado.fn_exigir_usuario();
  v_e  uuid := v_eu.empresa_id;
begin
  if v_eu.funcao <> 'admin' then
    raise exception 'Apenas administradores veem a situação do sistema.' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'agora', now(),
    'modo_sem_custo', privado.fn_modo_sem_custo(v_e),
    'canais', (select coalesce(jsonb_agg(jsonb_build_object(
        'nome', c.nome, 'status', c.status, 'qualidade', c.meta_qualidade, 'situacao_meta', c.meta_status,
        'verificado_em', c.meta_verificado_em, 'erro', c.meta_erro,
        'token', exists (select 1 from public.canais_segredos s
                          where s.canal_id = c.id and (s.token_vault_id is not null or s.token_meta is not null)),
        'ultima_recebida', (select max(a.ultima_msg_cliente_em) from public.atendimentos a where a.canal_id = c.id),
        'ultima_enviada', (select max(m.enviado_em) from public.mensagens m join public.atendimentos a on a.id = m.atendimento_id
                            where a.canal_id = c.id and m.remetente_tipo = 'atendente'
                              and m.status_leitura in ('enviada', 'entregue', 'lida')
                              and m.enviado_em > now() - interval '30 days')
      ) order by c.nome), '[]') from public.canais c where c.empresa_id = v_e),
    'envios', (select jsonb_build_object(
        'erros_24h', count(*) filter (where m.status_leitura = 'erro' and m.enviado_em > now() - interval '24 hours'),
        'erros_7d', count(*) filter (where m.status_leitura = 'erro'),
        'presos', count(*) filter (where m.status_leitura in ('pendente', 'enviando') and m.enviado_em < now() - interval '5 minutes'))
      from public.mensagens m
      where m.empresa_id = v_e and m.remetente_tipo = 'atendente' and m.enviado_em > now() - interval '7 days'),
    'ultimos_erros', (select coalesce(jsonb_agg(jsonb_build_object('em', x.enviado_em, 'protocolo', x.codigo_ticket,
                                                                   'motivo', left(coalesce(x.erro_detalhe, 'Sem detalhe'), 200))
                                                order by x.enviado_em desc), '[]')
      from (select m.enviado_em, m.erro_detalhe, a.codigo_ticket
              from public.mensagens m join public.atendimentos a on a.id = m.atendimento_id
             where m.empresa_id = v_e and m.remetente_tipo = 'atendente' and m.status_leitura = 'erro'
               and m.enviado_em > now() - interval '7 days'
             order by m.enviado_em desc limit 5) x),
    'agendamentos', (select jsonb_build_object(
        'falhas_7d', count(*) filter (where d.status = 'falhou'),
        'ignorados_7d', count(*) filter (where d.status = 'ignorado'),
        'enviados_7d', count(*) filter (where d.status = 'enviado'))
      from public.agendamento_destinos d where d.empresa_id = v_e and d.processado_em > now() - interval '7 days'),
    'integracao', (select jsonb_build_object('ativa', i.ativo, 'ultimo_erro', i.ultimo_erro, 'ultimo_erro_em', i.ultimo_erro_em,
        'falhas_24h', (select count(*) from public.integracao_registros r
                        where r.empresa_id = v_e and not r.ok and r.criado_em > now() - interval '24 hours'))
      from public.integracoes_api i where i.empresa_id = v_e),
    'alertas_pausa', jsonb_build_object(
        'usuarios', (select count(*) from public.usuarios u where u.empresa_id = v_e and u.ativo),
        'com_alerta', (select count(distinct u.id) from public.usuarios u
                        where u.empresa_id = v_e and u.ativo and privado.fn_agente_online(u.id)),
        'ativos', (select alertas_pausa_ativos from public.empresas where id = v_e)),
    'espaco', jsonb_build_object(
        'arquivos', (select count(*) from public.mensagens m where m.empresa_id = v_e and m.midia_caminho is not null),
        'arquivos_mb', (select round(coalesce(sum(m.midia_tamanho), 0) / 1048576.0, 1) from public.mensagens m
                         where m.empresa_id = v_e and m.midia_caminho is not null))
  );
end $$;

-- -----------------------------------------------------------------------------
-- 6. PRIVILÉGIOS (camada extra além da RLS)
--    Começa do zero e libera só o necessário, coluna a coluna.
-- -----------------------------------------------------------------------------
-- Objetos criados no futuro pelo dono do banco (ex.: pelo painel do Supabase) também nascem fechados:
-- sem isto, uma tabela nova ficaria acessível ao anônimo até alguém rodar este script.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'postgres') and pg_has_role(current_user, 'postgres', 'member') then
    alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
    alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
    alter default privileges for role postgres in schema public revoke execute on functions from public, anon, authenticated;
    alter default privileges for role postgres in schema privado revoke all on tables from anon, authenticated;
    alter default privileges for role postgres in schema privado revoke execute on functions from public, anon, authenticated;
  end if;
end $$;
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
revoke all on all functions in schema privado from public, anon, authenticated;

grant select                        on public.empresas to authenticated;
grant update (nome, saudacao_automatica, fila_mensagem, fila_intervalo_min,
              horario_inicio, horario_fim, dias_semana, mensagem_fora_expediente,
              nps_ativo, nps_pergunta, nps_agradecimento, assinar_mensagens, retencao_dias,
              confirmar_leitura, fuso, mensagem_feriado, inatividade_min, inatividade_mensagem,
              inatividade_motivo_id, menu_ativo, menu_mensagem, distribuicao_automatica,
              alerta_espera_min, optout_mensagem, optin_mensagem, mensagem_encerramento,
              mensagem_transferencia, alta_demanda_limite, alta_demanda_mensagem,
              assistente_ativo, assistente_nome, assistente_saudacao, assistente_dias, assistente_antecedencia_h,
              assistente_cancelar_h, assistente_espera_min, assistente_departamento_id,
              assistente_lgpd, assistente_privacidade_url, assistente_exigir_cpf, assistente_emergencia,
              assistente_urgente_departamento_id,
              botoes_interativos, lembrete_ativo, lembrete_hora, lembrete_modelo_id, lembrete_variaveis,
              assistente_modo, assistente_pedido_sem_horario, modo_sem_custo, sessao_inatividade_min) on public.empresas to authenticated;
grant select                        on public.menu_opcoes to authenticated;
grant select, delete                on public.feriados to authenticated;
grant insert (data, nome, anual), update (data, nome, anual) on public.feriados to authenticated;
grant select                        on public.config_registros to authenticated;
-- Agenda: toda a empresa lê; gestores cadastram (políticas); consultas só pelas RPCs
grant select, delete on public.especialidades, public.convenios, public.profissionais, public.profissional_convenios,
                        public.agenda_grade, public.agenda_bloqueios to authenticated;
grant insert (nome, orientacoes, ativo, tipo, sinonimos), update (nome, orientacoes, ativo, tipo, sinonimos)
  on public.especialidades to authenticated;
grant select, delete on public.assistente_conhecimento to authenticated;
grant insert (titulo, palavras, resposta, ativo), update (titulo, palavras, resposta, ativo)
  on public.assistente_conhecimento to authenticated;
grant insert (nome, ativo), update (nome, ativo) on public.convenios to authenticated;
grant insert (nome, registro, especialidade_id, ativo), update (nome, registro, especialidade_id, ativo) on public.profissionais to authenticated;
grant insert (profissional_id, convenio_id) on public.profissional_convenios to authenticated;
grant insert (profissional_id, dia_semana, hora_inicio, hora_fim, duracao_min),
      update (dia_semana, hora_inicio, hora_fim, duracao_min) on public.agenda_grade to authenticated;
grant insert (profissional_id, inicio, fim, motivo), update (profissional_id, inicio, fim, motivo) on public.agenda_bloqueios to authenticated;
grant select on public.consultas to authenticated;
-- Pedidos de agendamento: a empresa lê; gravação só pelas RPCs. assistente_eventos: só pela RPC metricas_assistente
grant select on public.solicitacoes_agendamento to authenticated;
-- agenda_eventos e assistente_sessoes: NENHUM privilégio para o front-end
grant select                        on public.registros_lgpd to authenticated;
-- midias_remover: NENHUM privilégio para o front-end (só o backend)

grant select, delete                on public.usuarios to authenticated;
grant update (nome, avatar_url, status_online, funcao, ativo, codinome, ramal) on public.usuarios to authenticated;

grant select, delete                on public.departamentos to authenticated;
grant insert (nome, cor_identificacao),
      update (nome, cor_identificacao, horario_inicio, horario_fim, dias_semana) on public.departamentos to authenticated;

grant select, delete                on public.usuario_departamentos to authenticated;
grant insert (usuario_id, departamento_id) on public.usuario_departamentos to authenticated;

grant select, delete                on public.canais to authenticated;
grant insert (nome, numero_whatsapp, phone_number_id_meta, waba_id_meta, status),
      update (nome, numero_whatsapp, phone_number_id_meta, waba_id_meta, status) on public.canais to authenticated;
-- canais_segredos: NENHUM privilégio para o front-end (de propósito)

grant select, delete                on public.contatos to authenticated;
grant insert (nome, ddi, numero_telefone, email, observacoes) on public.contatos to authenticated;
-- Telefone NÃO é editável pelo front: trocar o número desviaria as respostas do ticket
grant update (nome, email, observacoes) on public.contatos to authenticated;

-- Atendimentos: só leitura (e exclusão por admin). Mudanças apenas via RPC.
grant select, delete                on public.atendimentos to authenticated;

-- Mensagens: o front só informa o ticket e o texto; o resto é definido pelo trigger
grant select                        on public.mensagens to authenticated;
grant insert (atendimento_id, conteudo, resposta_a, midia_caminho, midia_mime, midia_nome, midia_tamanho, encaminhada) on public.mensagens to authenticated;
grant select, delete                on public.mensagens_favoritas to authenticated;
grant insert (mensagem_id)          on public.mensagens_favoritas to authenticated;
grant select, delete                on public.lembretes to authenticated;
grant insert (titulo, detalhe, quando, urgencia, contato_id) on public.lembretes to authenticated;
grant update (titulo, detalhe, quando, urgencia, contato_id, concluido_em, avisado_em) on public.lembretes to authenticated;
grant select                        on public.pausas_dispensas to authenticated;
grant select (escala_id, data, ate, vezes) on public.pausas_adiamentos to authenticated;
-- agentes_pausa: nunca o token_hash
-- usuario_id: o gestor vê quem está com o alerta ativo (Controles de Alertas, monitor de pausas e escala)
grant select (id, usuario_id, nome, criado_em, expira_em, ultimo_uso_em, versao, revogado_em) on public.agentes_pausa to authenticated;
grant select                        on public.agendamentos, public.agendamento_destinos to authenticated;

grant select, delete                on public.convites to authenticated;

grant select                        on public.atendimentos_sinais to authenticated;

grant select, delete                on public.respostas_rapidas to authenticated;
grant insert (atalho, conteudo, grupo, departamento_id, midia_caminho, midia_mime, midia_nome, midia_tamanho),
      update (atalho, conteudo, grupo, departamento_id, midia_caminho, midia_mime, midia_nome, midia_tamanho) on public.respostas_rapidas to authenticated;
grant select, delete                on public.perfis_acesso to authenticated;
grant select                        on public.modelos_pedidos to authenticated;
grant select                        on public.push_inscricoes to authenticated;
-- push_enviados: NENHUM privilégio para o front-end (só o backend)
grant insert (nome, permissoes), update (nome, permissoes) on public.perfis_acesso to authenticated;

grant select, delete                on public.anotacoes to authenticated;

grant select, delete                on public.campos_personalizados to authenticated;
grant insert (rotulo, ordem, ativo), update (rotulo, ordem, ativo) on public.campos_personalizados to authenticated;

grant select, delete                on public.motivos to authenticated;
grant insert (tipo, nome, ordem, ativo, pesquisa_nps, duracao_max_min, horario_inicio, horario_fim),
      update (nome, ordem, ativo, pesquisa_nps, duracao_max_min, horario_inicio, horario_fim) on public.motivos to authenticated;
grant select                        on public.pausas_registro to authenticated;
grant select                        on public.presencas to authenticated;
grant select, delete                on public.pausas_escala to authenticated;
grant insert (usuario_id, motivo_id, horario, duracao_min, dias),
      update (horario, duracao_min, dias) on public.pausas_escala to authenticated;

grant select, delete                on public.etiquetas to authenticated;
grant insert (nome, cor_identificacao), update (nome, cor_identificacao) on public.etiquetas to authenticated;
grant select, delete                on public.contato_etiquetas to authenticated;
grant insert (contato_id, etiqueta_id) on public.contato_etiquetas to authenticated;
grant select, delete                on public.grupos_contatos to authenticated;
grant insert (nome, cor_identificacao), update (nome, cor_identificacao) on public.grupos_contatos to authenticated;
grant select, delete                on public.grupo_contato_membros to authenticated;
grant insert (grupo_id, contato_id) on public.grupo_contato_membros to authenticated;
grant select, delete                on public.contato_vinculos to authenticated;
grant insert (contato_id, vinculado_id, relacao), update (relacao) on public.contato_vinculos to authenticated;
grant insert (atendimento_id, texto, tipo, fixada, lembrete_em) on public.anotacoes to authenticated;
grant update (texto, tipo, fixada, lembrete_em, lembrete_avisado_em, concluida_em) on public.anotacoes to authenticated;

-- Modelos: só leitura (o backend sincroniza com a Meta)
grant select                        on public.modelos_mensagem to authenticated;

-- Funções usadas pelas políticas RLS (precisam ser executáveis pelo usuário logado)
grant execute on function
  privado.fn_usuario_atual_id(), privado.fn_empresa_atual(), privado.fn_is_admin(),
  privado.fn_is_gestor(), privado.fn_pode_configurar(), privado.fn_meus_departamentos(),
  privado.fn_pode_ver_atendimento(uuid), privado.fn_pode_responder(uuid), privado.fn_uuid_ou_nulo(text),
  privado.fn_pode_ver_midia_agendada(text), privado.fn_tem_permissao(text)
to authenticated;

-- RPCs públicas da aplicação
grant execute on function
  public.criar_atendimento(text, text, uuid, uuid, text, uuid, text[]),
  public.enviar_modelo(uuid, uuid, text[]),
  public.assumir_atendimento(uuid),
  public.transferir_atendimento(uuid, uuid, uuid, text),
  public.encerrar_atendimento(uuid, uuid),
  public.definir_pausa(uuid),
  public.definir_variavel(uuid, uuid, text),
  public.reabrir_atendimento(uuid),
  public.marcar_como_lido(uuid),
  public.criar_convite(text, public.funcao_usuario),
  public.definir_token_canal(uuid, text),
  public.situacao_tokens_canais(),
  public.registrar_presenca(),
  public.definir_recebimento_equipe(uuid, boolean),
  public.janela_contato(text, text, uuid),
  public.relatorio_atendimentos(date, date, uuid, uuid),
  public.exportar_dados_contato(uuid),
  public.sinalizar_digitando(uuid),
  public.reagir_mensagem(uuid, text),
  public.criar_agendamento(timestamptz, uuid, uuid, uuid[], text, uuid, text[], text, date, int, text, text, text, bigint),
  public.salvar_menu_opcoes(jsonb), public.definir_opt_out(uuid, boolean), public.painel_supervisao(),
  public.minhas_permissoes(), public.definir_perfil_acesso(uuid, uuid),
  public.salvar_inscricao_push(text, text, text, text), public.remover_inscricao_push(text), public.exportar_configuracao(), public.importar_configuracao(jsonb),
  public.aplicar_pacote(text, text, jsonb), public.remover_pacote(text, jsonb), public.pacotes_aplicados(),
  public.dispensar_pausa(uuid, boolean), public.salvar_transcricao(uuid, text),
  public.postergar_pausa(uuid, integer), public.gerar_agente_pausa(text), public.revogar_agente_pausa(uuid),
  public.definir_alerta_pausa(integer, integer, integer), public.controlar_pausa(uuid, text, integer),
  public.definir_controles_pausa(boolean, boolean), public.situacao_sistema(),
  public.fornecedor_eu(), public.fornecedor_empresas(), public.fornecedor_criar_empresa(text, text, uuid, int),
  public.fornecedor_atualizar_empresa(uuid, text, uuid, int, date, boolean), public.fornecedor_convite_admin(uuid, text),
  public.fornecedor_excluir_empresa(uuid, text),
  public.fornecedor_planos(), public.fornecedor_salvar_plano(uuid, text, numeric, numeric, boolean), public.minha_licenca(),
  public.fornecedor_registros(int),
  public.fornecedor_marcas(), public.fornecedor_salvar_marca(text, uuid, jsonb, boolean), public.fornecedor_apagar_marca(text),
  public.editar_agendamento(uuid, timestamptz, uuid, uuid, uuid[], text, uuid, text[], text, date, int, text, text, text, bigint),
  public.cancelar_agendamento(uuid),
  public.anonimizar_contato(uuid),
  public.agenda_horarios_livres(uuid, uuid, uuid, date),
  public.marcar_consulta(uuid, uuid, timestamptz, uuid, text, date, text, uuid, text),
  public.cancelar_consulta(uuid, text), public.definir_status_consulta(uuid, text),
  public.remarcar_consulta(uuid, uuid, timestamptz), public.simular_assistente(jsonb, text),
  public.atender_solicitacao(uuid, uuid, timestamptz, text), public.recusar_solicitacao(uuid, text),
  public.metricas_assistente(date, date),
  public.ler_integracao(), public.salvar_integracao(jsonb), public.definir_segredo_integracao(text),
  public.definir_segredo_eventos_agenda(text)
to authenticated;

-- O trigger de cadastro em auth.users é disparado pelo serviço de Auth
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant usage on schema privado to supabase_auth_admin;
    grant execute on function privado.fn_handle_novo_usuario() to supabase_auth_admin;
  end if;
end $$;

-- Token da Meta: só o backend lê (do Vault)
revoke all on function public.token_canal(uuid) from public, anon, authenticated;
grant execute on function public.token_canal(uuid) to service_role;
revoke all on function public.reservar_alertas_pausa() from public, anon, authenticated;
grant execute on function public.reservar_alertas_pausa() to service_role;
revoke all on function public.agente_pausa_estado(text, text), public.agente_pausa_acao(text, text, uuid) from public, anon, authenticated;
grant execute on function public.agente_pausa_estado(text, text), public.agente_pausa_acao(text, text, uuid) to service_role;
revoke all on function public.marca_publica(text) from public, anon, authenticated;
grant execute on function public.marca_publica(text) to service_role;
-- Conector de API: só o backend lê o segredo e aplica o que veio do sistema do hospital
revoke all on function public.segredo_eventos_agenda(uuid), public.receber_evento_agenda(uuid, text, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.segredo_eventos_agenda(uuid), public.receber_evento_agenda(uuid, text, text, text, text, jsonb)
  to service_role;
revoke all on function public.concluir_oferta_agenda(uuid, bigint, text, text) from public, anon, authenticated;
grant execute on function public.concluir_oferta_agenda(uuid, bigint, text, text) to service_role;
revoke all on function public.concluir_pedido_conversa(uuid, bigint, text, text) from public, anon, authenticated;
revoke all on function public.integracao_aplicar_configuracao(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.integracao_aplicar_configuracao(uuid, jsonb) to service_role;
grant execute on function public.concluir_pedido_conversa(uuid, bigint, text, text) to service_role;
revoke all on function public.segredo_integracao(uuid), public.integracao_aplicar_catalogo(uuid, text, jsonb),
  public.integracao_aplicar_ocupados(uuid, timestamptz, timestamptz, jsonb), public.integracao_aplicar_grade(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.segredo_integracao(uuid), public.integracao_aplicar_catalogo(uuid, text, jsonb),
  public.integracao_aplicar_ocupados(uuid, timestamptz, timestamptz, jsonb), public.integracao_aplicar_grade(uuid, jsonb)
  to service_role;
revoke all on function privado.fn_criar_empresa_cliente(text, text) from public, anon, authenticated;

-- O backend (service_role) precisa de acesso total às tabelas
grant all on all tables    in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- -----------------------------------------------------------------------------
-- 7. ROW LEVEL SECURITY
-- -----------------------------------------------------------------------------
alter table public.empresas              enable row level security;
alter table public.usuarios              enable row level security;
alter table public.departamentos         enable row level security;
alter table public.usuario_departamentos enable row level security;
alter table public.canais                enable row level security;
alter table public.canais_segredos       enable row level security;
alter table public.contatos              enable row level security;
alter table public.atendimentos          enable row level security;
alter table public.mensagens             enable row level security;
alter table public.convites              enable row level security;
alter table public.atendimentos_sinais   enable row level security;
alter table public.status_orfaos         enable row level security;
alter table public.webhook_registros     enable row level security;
alter table public.registros_lgpd        enable row level security;
alter table public.midias_remover        enable row level security;  -- sem políticas: só o backend
alter table public.mensagens_favoritas   enable row level security;
alter table public.lembretes             enable row level security;
alter table public.especialidades        enable row level security;
alter table public.assistente_conhecimento enable row level security;
alter table public.convenios             enable row level security;
alter table public.profissionais         enable row level security;
alter table public.profissional_convenios enable row level security;
alter table public.agenda_grade          enable row level security;
alter table public.agenda_bloqueios      enable row level security;
alter table public.consultas             enable row level security;
alter table public.agenda_eventos        enable row level security;  -- sem políticas: só o banco e a integração (service_role)
alter table public.assistente_sessoes    enable row level security;  -- sem políticas: só o banco
alter table public.solicitacoes_agendamento enable row level security;
alter table public.assistente_eventos    enable row level security;  -- sem políticas: só pela RPC metricas_assistente
alter table public.integracoes_api       enable row level security;  -- sem políticas: só pelas RPCs (admin) e o backend
alter table public.integracao_registros  enable row level security;  -- sem políticas: só pela RPC ler_integracao
alter table public.integracao_eventos_recebidos enable row level security;  -- sem políticas: só o backend (RPC) e o resumo de ler_integracao
alter table public.integracao_lembretes_dia enable row level security;  -- sem políticas: só o banco (RPC e gatilho) e o resumo de ler_integracao
alter table public.integracao_ofertas enable row level security;        -- sem políticas: só o banco (RPC e gatilho) e o backend
alter table public.integracao_avisos enable row level security;         -- sem políticas: só o banco (RPC e gatilho)
alter table public.integracao_pedidos_conversa enable row level security; -- sem políticas: só o banco (RPC e gatilho) e o backend
alter table public.pausas_dispensas      enable row level security;
alter table public.pausas_adiamentos     enable row level security;
alter table public.agentes_pausa         enable row level security;
alter table public.agendamentos          enable row level security;
alter table public.agendamento_destinos  enable row level security;
alter table public.pausas_registro       enable row level security;
alter table public.pausas_escala         enable row level security;
alter table public.presencas             enable row level security;
alter table public.modelos_mensagem      enable row level security;
alter table public.respostas_rapidas     enable row level security;
alter table public.anotacoes             enable row level security;
alter table public.etiquetas             enable row level security;
alter table public.motivos               enable row level security;
alter table public.campos_personalizados enable row level security;
alter table public.contato_etiquetas     enable row level security;
alter table public.grupos_contatos       enable row level security;
alter table public.grupo_contato_membros enable row level security;
alter table public.contato_vinculos      enable row level security;
alter table public.feriados              enable row level security;
alter table public.menu_opcoes           enable row level security;
alter table public.perfis_acesso         enable row level security;
alter table public.modelos_pedidos       enable row level security;
alter table public.push_inscricoes       enable row level security;
alter table public.push_enviados         enable row level security;  -- sem políticas: só o backend
alter table public.pacotes_aplicados     enable row level security;  -- sem políticas: só pelas RPCs de pacotes
alter table public.canais_perfil_pedidos enable row level security;  -- sem políticas: só o backend
alter table public.planos                enable row level security;  -- sem políticas: só pelas RPCs do fornecedor
alter table public.config_registros      enable row level security;

-- Remove políticas antigas (permite reexecutar o script)
do $$
declare p record;
begin
  for p in select policyname, tablename from pg_policies
           where schemaname = 'public'
             and tablename in ('empresas','usuarios','departamentos','usuario_departamentos','canais',
                               'canais_segredos','contatos','atendimentos','mensagens','convites',
                               'atendimentos_sinais','modelos_mensagem','respostas_rapidas','anotacoes',
                               'etiquetas','contato_etiquetas','motivos',
                               'campos_personalizados','grupos_contatos','grupo_contato_membros',
                               'contato_vinculos','registros_lgpd','mensagens_favoritas','agendamentos',
                               'agendamento_destinos','pausas_registro','pausas_escala','presencas',
                               'feriados','config_registros','menu_opcoes','perfis_acesso','modelos_pedidos','push_inscricoes',
                               'lembretes','pausas_dispensas','pausas_adiamentos','agentes_pausa','especialidades','convenios','profissionais',
                               'profissional_convenios','agenda_grade','agenda_bloqueios','consultas',
                               'assistente_conhecimento','solicitacoes_agendamento')
  loop
    execute format('drop policy if exists %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- EMPRESAS: cada um vê só a própria; gestor e administrador alteram (o gestor só as regras da operação: trigger trg_empresas_proteger)
create policy empresas_select on public.empresas for select to authenticated
  using (id = (select privado.fn_empresa_atual()));
create policy empresas_update on public.empresas for update to authenticated
  using (id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()))
  with check (id = (select privado.fn_empresa_atual()));

-- USUÁRIOS: a equipe da empresa se enxerga (transferências e presença)
create policy usuarios_select on public.usuarios for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy usuarios_update on public.usuarios for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and (supabase_auth_id = (select auth.uid()) or (select privado.fn_is_admin())))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy usuarios_delete on public.usuarios for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and (select privado.fn_is_admin())
         and id <> (select privado.fn_usuario_atual_id()));

-- DEPARTAMENTOS: leitura para a empresa; escrita pela liderança (supervisor, gestor e administrador)
create policy departamentos_select on public.departamentos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy departamentos_insert on public.departamentos for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));
create policy departamentos_update on public.departamentos for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy departamentos_delete on public.departamentos for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));

-- USUÁRIO × DEPARTAMENTO: leitura para a empresa; escrita por supervisor, gestor e administrador
create policy usuario_dep_select on public.usuario_departamentos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy usuario_dep_insert on public.usuario_departamentos for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));
create policy usuario_dep_delete on public.usuario_departamentos for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));

-- CANAIS: leitura para a empresa; escrita só admin
create policy canais_select on public.canais for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy canais_insert on public.canais for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));
create policy canais_update on public.canais for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy canais_delete on public.canais for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));

-- CANAIS_SEGREDOS: RLS ligada e nenhuma política → front-end não acessa nada

-- CONTATOS: agenda compartilhada pela equipe da empresa; exclusão só por gestores
create policy contatos_select on public.contatos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy contatos_insert on public.contatos for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy contatos_update on public.contatos for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy contatos_delete on public.contatos for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_tem_permissao('gerenciar_contatos')));

-- ATENDIMENTOS: leitura conforme a regra de visibilidade; alterações só via RPC
create policy atendimentos_select on public.atendimentos for select to authenticated
  using (
    empresa_id = (select privado.fn_empresa_atual())
    and (
      (select privado.fn_is_gestor())
      or usuario_id = (select privado.fn_usuario_atual_id())
      or (status = 'pendente'
          and (departamento_id is null
               or departamento_id in (select privado.fn_meus_departamentos())
               or (select privado.fn_tem_permissao('ver_todas_filas'))))
    )
  );
create policy atendimentos_delete on public.atendimentos for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));

-- MENSAGENS: herdam a visibilidade do atendimento
create policy mensagens_select on public.mensagens for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and privado.fn_pode_ver_atendimento(atendimento_id));
-- Só responde quem é responsável pelo ticket ativo (ou gestor)
create policy mensagens_insert on public.mensagens for insert to authenticated
  with check (remetente_tipo = 'atendente' and privado.fn_pode_responder(atendimento_id));

-- CONVITES: só admin da empresa vê e revoga
create policy convites_select on public.convites for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));
create policy convites_delete on public.convites for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));

-- MODELOS: a equipe da empresa vê os modelos dos seus canais
create policy modelos_select on public.modelos_mensagem for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));

-- RESPOSTAS RÁPIDAS: toda a equipe usa; a liderança mantém (permissão gerenciar_respostas, também por perfil)
create policy respostas_select on public.respostas_rapidas for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy respostas_insert on public.respostas_rapidas for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_tem_permissao('gerenciar_respostas')));
create policy respostas_update on public.respostas_rapidas for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_tem_permissao('gerenciar_respostas')))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy respostas_delete on public.respostas_rapidas for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_tem_permissao('gerenciar_respostas')));

-- ANOTAÇÕES: são do contato; a equipe da empresa lê as de qualquer contato (continuidade entre
-- atendimentos); escreve quem vê o ticket; edita e apaga o autor ou um gestor
create policy anotacoes_select on public.anotacoes for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy anotacoes_update on public.anotacoes for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and (usuario_id = (select privado.fn_usuario_atual_id()) or (select privado.fn_is_gestor())))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy anotacoes_insert on public.anotacoes for insert to authenticated
  with check (privado.fn_pode_ver_atendimento(atendimento_id));
create policy anotacoes_delete on public.anotacoes for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and (usuario_id = (select privado.fn_usuario_atual_id()) or (select privado.fn_is_gestor())));

-- VARIÁVEIS (campos personalizados): a equipe vê; a liderança mantém
create policy campos_select on public.campos_personalizados for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy campos_insert on public.campos_personalizados for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));
create policy campos_update on public.campos_personalizados for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy campos_delete on public.campos_personalizados for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));

-- MOTIVOS (tabulação e pausa): a equipe usa; a liderança mantém
create policy motivos_select on public.motivos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy motivos_insert on public.motivos for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));
create policy motivos_update on public.motivos for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy motivos_delete on public.motivos for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));

-- ETIQUETAS: a equipe vê e marca contatos; a liderança cria e edita
create policy etiquetas_select on public.etiquetas for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy etiquetas_insert on public.etiquetas for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));
create policy etiquetas_update on public.etiquetas for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy etiquetas_delete on public.etiquetas for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));
create policy contato_etiquetas_select on public.contato_etiquetas for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy contato_etiquetas_insert on public.contato_etiquetas for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy contato_etiquetas_delete on public.contato_etiquetas for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));

-- GRUPOS DE CONTATOS: a equipe vê e inclui contatos; quem tem gerenciar_contatos (supervisor, gestor, administrador ou perfil) criam, editam e apagam grupos
create policy grupos_contatos_select on public.grupos_contatos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy grupos_contatos_insert on public.grupos_contatos for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_tem_permissao('gerenciar_contatos')));
create policy grupos_contatos_update on public.grupos_contatos for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_tem_permissao('gerenciar_contatos')))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy grupos_contatos_delete on public.grupos_contatos for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_tem_permissao('gerenciar_contatos')));
create policy grupo_contato_membros_select on public.grupo_contato_membros for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy grupo_contato_membros_insert on public.grupo_contato_membros for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy grupo_contato_membros_delete on public.grupo_contato_membros for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));

-- VÍNCULOS ENTRE CONTATOS: a equipe da empresa vê, cria, edita a relação e desfaz
create policy contato_vinculos_select on public.contato_vinculos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy contato_vinculos_insert on public.contato_vinculos for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy contato_vinculos_update on public.contato_vinculos for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy contato_vinculos_delete on public.contato_vinculos for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));

-- REGISTROS LGPD: só administradores da empresa leem; gravação só pelas funções do banco
create policy registros_lgpd_select on public.registros_lgpd for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));

-- AGENDA (cadastros): a empresa toda lê; gestores e administradores cadastram
create policy assistente_conhecimento_select on public.assistente_conhecimento for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy assistente_conhecimento_insert on public.assistente_conhecimento for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy assistente_conhecimento_update on public.assistente_conhecimento for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy assistente_conhecimento_delete on public.assistente_conhecimento for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy especialidades_select on public.especialidades for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy especialidades_insert on public.especialidades for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy especialidades_update on public.especialidades for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy especialidades_delete on public.especialidades for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy convenios_select on public.convenios for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy convenios_insert on public.convenios for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy convenios_update on public.convenios for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy convenios_delete on public.convenios for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy profissionais_select on public.profissionais for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy profissionais_insert on public.profissionais for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy profissionais_update on public.profissionais for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy profissionais_delete on public.profissionais for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy profissional_convenios_select on public.profissional_convenios for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy profissional_convenios_insert on public.profissional_convenios for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy profissional_convenios_delete on public.profissional_convenios for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy agenda_grade_select on public.agenda_grade for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy agenda_grade_insert on public.agenda_grade for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()) and origem = 'equipe');
create policy agenda_grade_update on public.agenda_grade for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()) and origem = 'equipe')
  with check (empresa_id = (select privado.fn_empresa_atual()) and origem = 'equipe');
create policy agenda_grade_delete on public.agenda_grade for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()) and origem = 'equipe');
create policy agenda_bloqueios_select on public.agenda_bloqueios for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy agenda_bloqueios_insert on public.agenda_bloqueios for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy agenda_bloqueios_update on public.agenda_bloqueios for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy agenda_bloqueios_delete on public.agenda_bloqueios for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
-- CONSULTAS: a empresa toda lê; gravação só pelas RPCs e pelo assistente
create policy consultas_select on public.consultas for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy solicitacoes_agendamento_select on public.solicitacoes_agendamento for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));

-- FERIADOS: a empresa toda lê; gestores e administradores cadastram
create policy feriados_select on public.feriados for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy feriados_insert on public.feriados for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));
create policy feriados_update on public.feriados for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy feriados_delete on public.feriados for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_pode_configurar()));

-- INSCRIÇÕES DE PUSH: cada pessoa vê só as suas (gravação pelas RPCs)
create policy push_inscricoes_select on public.push_inscricoes for select to authenticated
  using (usuario_id = (select privado.fn_usuario_atual_id()));

-- PEDIDOS DE MODELO: só administradores leem; criação só pela RPC pedir_modelo
create policy modelos_pedidos_select on public.modelos_pedidos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));

-- PERFIS DE ACESSO: a empresa lê (o painel mostra as permissões); só administradores criam e alteram
create policy perfis_acesso_select on public.perfis_acesso for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy perfis_acesso_insert on public.perfis_acesso for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));
create policy perfis_acesso_update on public.perfis_acesso for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy perfis_acesso_delete on public.perfis_acesso for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));

-- MENU DE BOAS-VINDAS: a empresa lê; gravação só pela RPC salvar_menu_opcoes (admin)
create policy menu_opcoes_select on public.menu_opcoes for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));

-- HISTÓRICO DAS CONFIGURAÇÕES: só administradores leem; ninguém grava pelo painel
create policy config_registros_select on public.config_registros for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_admin()));

-- FAVORITAS: cada pessoa vê e mexe só nas suas, e só em mensagens que pode ver
create policy favoritas_select on public.mensagens_favoritas for select to authenticated
  using (usuario_id = (select privado.fn_usuario_atual_id()));
create policy favoritas_insert on public.mensagens_favoritas for insert to authenticated
  with check (usuario_id = (select privado.fn_usuario_atual_id())
              and exists (select 1 from public.mensagens m where m.id = mensagem_id
                          and m.empresa_id = (select privado.fn_empresa_atual())
                          and privado.fn_pode_ver_atendimento(m.atendimento_id)));
create policy favoritas_delete on public.mensagens_favoritas for delete to authenticated
  using (usuario_id = (select privado.fn_usuario_atual_id()));

-- LEMBRETES: cada pessoa vê e mexe só nos seus
create policy lembretes_select on public.lembretes for select to authenticated
  using (usuario_id = (select privado.fn_usuario_atual_id()));
create policy lembretes_insert on public.lembretes for insert to authenticated
  with check (usuario_id = (select privado.fn_usuario_atual_id()) and empresa_id = (select privado.fn_empresa_atual()));
create policy lembretes_update on public.lembretes for update to authenticated
  using (usuario_id = (select privado.fn_usuario_atual_id()))
  with check (usuario_id = (select privado.fn_usuario_atual_id()));
create policy lembretes_delete on public.lembretes for delete to authenticated
  using (usuario_id = (select privado.fn_usuario_atual_id()));

-- DISPENSAS DE PAUSA: o próprio atendente e os gestores veem; gravação só pela RPC dispensar_pausa
create policy pausas_dispensas_select on public.pausas_dispensas for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and (usuario_id = (select privado.fn_usuario_atual_id()) or (select privado.fn_is_gestor())));

-- ADIAMENTOS DE PAUSA: cada um vê os seus; gravação só pela RPC postergar_pausa
create policy pausas_adiamentos_select on public.pausas_adiamentos for select to authenticated
  using (usuario_id = (select privado.fn_usuario_atual_id()));

-- ALERTA DE PAUSA NO COMPUTADOR: cada um vê os seus (sem o hash do token); gestores veem os da empresa
create policy agentes_pausa_select on public.agentes_pausa for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and (usuario_id = (select privado.fn_usuario_atual_id()) or (select privado.fn_is_gestor())));

-- AGENDAMENTOS: quem agendou e os gestores veem; criar e cancelar só por RPC
create policy agendamentos_select on public.agendamentos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and (criado_por = (select privado.fn_usuario_atual_id()) or (select privado.fn_is_gestor())));
create policy agendamento_destinos_select on public.agendamento_destinos for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and exists (select 1 from public.agendamentos a where a.id = agendamento_id));

-- PAUSAS (histórico): cada um vê as suas; gestores veem as da equipe. Gravação só pela RPC definir_pausa
create policy pausas_registro_select on public.pausas_registro for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual())
         and (usuario_id = (select privado.fn_usuario_atual_id()) or (select privado.fn_is_gestor())));

-- PRESENÇA: a equipe da empresa vê quem está online; só a RPC registrar_presenca grava
create policy presencas_select on public.presencas for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));

-- ESCALA DE PAUSAS: a equipe vê (para combinar horários); a liderança (supervisor, gestor e administrador) monta
create policy pausas_escala_select on public.pausas_escala for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));
create policy pausas_escala_insert on public.pausas_escala for insert to authenticated
  with check (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));
create policy pausas_escala_update on public.pausas_escala for update to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()))
  with check (empresa_id = (select privado.fn_empresa_atual()));
create policy pausas_escala_delete on public.pausas_escala for delete to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()) and (select privado.fn_is_gestor()));

-- SINAIS: toda a equipe da empresa (só id + status, sem dados do cliente)
create policy sinais_select on public.atendimentos_sinais for select to authenticated
  using (empresa_id = (select privado.fn_empresa_atual()));

-- -----------------------------------------------------------------------------
-- 8. REALTIME — publica as tabelas no canal de WebSockets do Supabase
--    (o Realtime respeita as políticas RLS acima)
-- -----------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.atendimentos;
exception when duplicate_object then null; when undefined_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.mensagens;
exception when duplicate_object then null; when undefined_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.usuarios;
exception when duplicate_object then null; when undefined_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.atendimentos_sinais;
exception when duplicate_object then null; when undefined_object then null; end $$;

-- =============================================================================
-- Fim do schema. Próximos passos:
--   1) Crie sua conta pela tela de login (ela cria a sua empresa e você vira admin);
--   2) Rode sql/seed.sql para popular dados de teste na sua empresa.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Limpeza: versões antigas das funções internas no schema public (antes de 2026-12).
-- Só apaga o que não tem mais dependência; o integracao.sql repete a limpeza
-- depois de recriar as políticas do Storage e o trigger de envio.
-- -----------------------------------------------------------------------------
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as assinatura from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.proname like 'fn\_%' loop
    begin
      execute format('drop function %s', f.assinatura);
    exception when dependent_objects_still_exist then
      raise notice 'LigaZap: % ainda em uso; será removida pelo integracao.sql', f.assinatura;
    end;
  end loop;
end $$;
