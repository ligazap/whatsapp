-- =============================================================================
--  MultiAtende — Schema do banco de dados (Supabase / PostgreSQL)
--  Execute este arquivo inteiro no Supabase: Dashboard → SQL Editor → New query.
--  O script é idempotente: pode ser executado mais de uma vez sem quebrar.
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. TIPOS ENUMERADOS
-- -----------------------------------------------------------------------------
do $$ begin
  create type public.funcao_usuario as enum ('admin', 'supervisor', 'atendente');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.status_atendimento as enum ('pendente', 'ativo', 'encerrado');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.tipo_remetente as enum ('cliente', 'atendente', 'sistema');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.status_canal as enum ('ativo', 'inativo', 'desconectado');
exception when duplicate_object then null; end $$;

-- pendente  → atendente gravou, backend ainda não enviou à Meta
-- enviada   → aceita pela Meta | entregue → chegou no aparelho | lida → visualizada
-- erro      → falha no envio (ver mensagens.erro_detalhe)
do $$ begin
  create type public.status_leitura as enum ('pendente', 'enviada', 'entregue', 'lida', 'erro');
exception when duplicate_object then null; end $$;

-- -----------------------------------------------------------------------------
-- 2. TABELAS
-- -----------------------------------------------------------------------------

-- Usuários da plataforma (espelho de auth.users com dados de negócio)
create table if not exists public.usuarios (
  id               uuid primary key default gen_random_uuid(),
  supabase_auth_id uuid unique references auth.users (id) on delete cascade,
  nome             text not null,
  email            text not null unique,
  funcao           public.funcao_usuario not null default 'atendente',
  avatar_url       text,
  status_online    boolean not null default false,
  criado_em        timestamptz not null default now()
);

-- Departamentos / setores (Comercial, Suporte, Financeiro…)
create table if not exists public.departamentos (
  id                uuid primary key default gen_random_uuid(),
  nome              text not null unique,
  cor_identificacao text not null default '#00a884'
                    check (cor_identificacao ~ '^#[0-9a-fA-F]{6}$'),
  criado_em         timestamptz not null default now()
);

-- Quais departamentos cada atendente atende (controla a visibilidade da fila)
create table if not exists public.usuario_departamentos (
  usuario_id      uuid not null references public.usuarios (id) on delete cascade,
  departamento_id uuid not null references public.departamentos (id) on delete cascade,
  primary key (usuario_id, departamento_id)
);

-- Números de WhatsApp conectados (WhatsApp Business Cloud API)
create table if not exists public.canais (
  id                   uuid primary key default gen_random_uuid(),
  nome                 text not null,
  numero_whatsapp      text not null,
  phone_number_id_meta text unique,            -- "Phone number ID" do painel da Meta
  token_meta           text,                   -- Token permanente (NUNCA exposto ao front-end)
  status               public.status_canal not null default 'ativo',
  criado_em            timestamptz not null default now()
);

-- Contatos (clientes finais)
create table if not exists public.contatos (
  id              uuid primary key default gen_random_uuid(),
  nome            text not null,
  ddi             text not null default '55' check (ddi ~ '^[0-9]{1,4}$'),
  numero_telefone text not null check (numero_telefone ~ '^[0-9]{4,15}$'),
  email           text,
  observacoes     text,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  unique (ddi, numero_telefone)
);

-- Sequência para o código legível do ticket (#1000, #1001…)
create sequence if not exists public.atendimentos_codigo_seq start 1000;

-- Atendimentos (tickets)
create table if not exists public.atendimentos (
  id                 uuid primary key default gen_random_uuid(),
  codigo_ticket      text not null unique
                     default ('#' || nextval('public.atendimentos_codigo_seq')::text),
  contato_id         uuid not null references public.contatos (id) on delete cascade,
  canal_id           uuid not null references public.canais (id) on delete restrict,
  departamento_id    uuid references public.departamentos (id) on delete set null,
  usuario_id         uuid references public.usuarios (id) on delete set null,
  status             public.status_atendimento not null default 'pendente',
  -- Campos desnormalizados para a caixa de entrada carregar rápido (mantidos por trigger)
  ultima_mensagem    text,
  ultima_mensagem_em timestamptz,
  nao_lidas          integer not null default 0,
  criado_em          timestamptz not null default now(),
  atualizado_em      timestamptz not null default now(),
  encerrado_em       timestamptz
);

create index if not exists atendimentos_status_idx       on public.atendimentos (status);
create index if not exists atendimentos_usuario_idx      on public.atendimentos (usuario_id);
create index if not exists atendimentos_departamento_idx on public.atendimentos (departamento_id);
create index if not exists atendimentos_ultima_msg_idx   on public.atendimentos (ultima_mensagem_em desc);

-- Regra de negócio: no máximo UM atendimento aberto por contato em cada canal
create unique index if not exists atendimentos_um_aberto_por_contato
  on public.atendimentos (contato_id, canal_id)
  where status in ('pendente', 'ativo');

-- Mensagens
create table if not exists public.mensagens (
  id                   uuid primary key default gen_random_uuid(),
  atendimento_id       uuid not null references public.atendimentos (id) on delete cascade,
  remetente_tipo       public.tipo_remetente not null,
  remetente_nome       text,
  remetente_usuario_id uuid references public.usuarios (id) on delete set null,
  conteudo             text not null,
  tipo                 text not null default 'text',       -- text, image, audio, document…
  status_leitura       public.status_leitura not null default 'pendente',
  wa_message_id        text unique,                        -- ID "wamid." da Meta (deduplicação)
  erro_detalhe         text,
  enviado_em           timestamptz not null default now()
);

create index if not exists mensagens_atendimento_idx
  on public.mensagens (atendimento_id, enviado_em desc);

-- -----------------------------------------------------------------------------
-- 3. FUNÇÕES AUXILIARES DE SEGURANÇA (usadas pelas políticas RLS)
--    SECURITY DEFINER evita recursão de RLS ao consultar "usuarios".
-- -----------------------------------------------------------------------------
create or replace function public.fn_usuario_atual_id()
returns uuid language sql stable security definer set search_path = public as $$
  select id from public.usuarios where supabase_auth_id = auth.uid()
$$;

create or replace function public.fn_funcao_atual()
returns public.funcao_usuario language sql stable security definer set search_path = public as $$
  select funcao from public.usuarios where supabase_auth_id = auth.uid()
$$;

create or replace function public.fn_is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select funcao = 'admin' from public.usuarios where supabase_auth_id = auth.uid()), false)
$$;

create or replace function public.fn_is_gestor()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select funcao in ('admin', 'supervisor')
                   from public.usuarios where supabase_auth_id = auth.uid()), false)
$$;

create or replace function public.fn_meus_departamentos()
returns setof uuid language sql stable security definer set search_path = public as $$
  select ud.departamento_id
  from public.usuario_departamentos ud
  join public.usuarios u on u.id = ud.usuario_id
  where u.supabase_auth_id = auth.uid()
$$;

-- Regra central de visibilidade de um atendimento:
--   • admin/supervisor veem tudo;
--   • atendente vê os atendimentos atribuídos a ele (inclusive encerrados);
--   • atendente vê a FILA (pendentes) dos seus departamentos e a fila geral (sem departamento).
create or replace function public.fn_pode_ver_atendimento(p_atendimento_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.atendimentos a
    where a.id = p_atendimento_id
      and (
        public.fn_is_gestor()
        or a.usuario_id = public.fn_usuario_atual_id()
        or (a.status = 'pendente'
            and (a.departamento_id is null
                 or a.departamento_id in (select public.fn_meus_departamentos())))
      )
  )
$$;

-- -----------------------------------------------------------------------------
-- 4. TRIGGERS
-- -----------------------------------------------------------------------------

-- 4.1 Atualiza "atualizado_em" automaticamente
create or replace function public.fn_tocar_atualizado_em()
returns trigger language plpgsql as $$
begin
  new.atualizado_em := now();
  return new;
end $$;

drop trigger if exists trg_atendimentos_atualizado on public.atendimentos;
create trigger trg_atendimentos_atualizado
  before update on public.atendimentos
  for each row execute function public.fn_tocar_atualizado_em();

drop trigger if exists trg_contatos_atualizado on public.contatos;
create trigger trg_contatos_atualizado
  before update on public.contatos
  for each row execute function public.fn_tocar_atualizado_em();

-- 4.2 Controla "encerrado_em" conforme o status
create or replace function public.fn_atendimento_status()
returns trigger language plpgsql as $$
begin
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
  for each row execute function public.fn_atendimento_status();

-- 4.3 Ao inserir mensagem: atualiza prévia, horário e contador de não lidas do ticket
create or replace function public.fn_mensagem_apos_inserir()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.remetente_tipo in ('cliente', 'atendente') then
    update public.atendimentos set
      ultima_mensagem    = left(new.conteudo, 280),
      ultima_mensagem_em = new.enviado_em,
      nao_lidas          = case when new.remetente_tipo = 'cliente' then nao_lidas + 1 else 0 end
    where id = new.atendimento_id;
  end if;
  return new;
end $$;

drop trigger if exists trg_mensagens_apos_inserir on public.mensagens;
create trigger trg_mensagens_apos_inserir
  after insert on public.mensagens
  for each row execute function public.fn_mensagem_apos_inserir();

-- 4.4 Cria o perfil em "usuarios" quando alguém se cadastra no Supabase Auth.
--     O PRIMEIRO usuário cadastrado vira admin automaticamente.
create or replace function public.fn_handle_novo_usuario()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.usuarios (supabase_auth_id, nome, email, funcao)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data ->> 'nome', ''), split_part(new.email, '@', 1)),
    new.email,
    case when exists (select 1 from public.usuarios) then 'atendente'::public.funcao_usuario
         else 'admin'::public.funcao_usuario end
  )
  on conflict (email) do update set supabase_auth_id = excluded.supabase_auth_id;
  return new;
end $$;

drop trigger if exists trg_auth_novo_usuario on auth.users;
create trigger trg_auth_novo_usuario
  after insert on auth.users
  for each row execute function public.fn_handle_novo_usuario();

-- 4.5 Impede que um usuário comum altere a própria função (escalada de privilégio)
create or replace function public.fn_usuarios_proteger()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null  -- chamadas via SQL Editor/service_role não têm auth.uid()
     and not public.fn_is_admin()
     and (new.funcao is distinct from old.funcao
          or new.email is distinct from old.email
          or new.supabase_auth_id is distinct from old.supabase_auth_id) then
    raise exception 'Apenas administradores podem alterar função, e-mail ou vínculo de login.';
  end if;
  return new;
end $$;

drop trigger if exists trg_usuarios_proteger on public.usuarios;
create trigger trg_usuarios_proteger
  before update on public.usuarios
  for each row execute function public.fn_usuarios_proteger();

-- -----------------------------------------------------------------------------
-- 5. PRIVILÉGIOS (camada extra além da RLS)
-- -----------------------------------------------------------------------------
-- Visitantes anônimos não acessam nada.
revoke all on all tables in schema public from anon;

grant select, insert, update, delete on
  public.usuarios, public.departamentos, public.usuario_departamentos,
  public.contatos, public.atendimentos
to authenticated;

-- Canais: o front-end NUNCA lê o token_meta (privilégio por coluna).
revoke all on public.canais from authenticated;
grant select (id, nome, numero_whatsapp, phone_number_id_meta, status, criado_em)
  on public.canais to authenticated;
grant insert, update, delete on public.canais to authenticated;

-- Mensagens: o front-end pode ler e inserir; atualizar apenas o status de leitura.
revoke all on public.mensagens from authenticated;
grant select, insert on public.mensagens to authenticated;
grant update (status_leitura) on public.mensagens to authenticated;

grant usage, select on sequence public.atendimentos_codigo_seq to authenticated;

-- -----------------------------------------------------------------------------
-- 6. ROW LEVEL SECURITY
-- -----------------------------------------------------------------------------
alter table public.usuarios              enable row level security;
alter table public.departamentos         enable row level security;
alter table public.usuario_departamentos enable row level security;
alter table public.canais                enable row level security;
alter table public.contatos              enable row level security;
alter table public.atendimentos          enable row level security;
alter table public.mensagens             enable row level security;

-- Remove políticas antigas (permite reexecutar o script)
do $$
declare p record;
begin
  for p in select policyname, tablename from pg_policies
           where schemaname = 'public'
             and tablename in ('usuarios','departamentos','usuario_departamentos','canais',
                               'contatos','atendimentos','mensagens')
  loop
    execute format('drop policy if exists %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- USUÁRIOS: todos da equipe se enxergam (necessário para transferências e presença)
create policy usuarios_select on public.usuarios for select to authenticated using (true);
create policy usuarios_insert on public.usuarios for insert to authenticated
  with check ((select public.fn_is_admin()));
create policy usuarios_update on public.usuarios for update to authenticated
  using (supabase_auth_id = (select auth.uid()) or (select public.fn_is_admin()))
  with check (supabase_auth_id = (select auth.uid()) or (select public.fn_is_admin()));
create policy usuarios_delete on public.usuarios for delete to authenticated
  using ((select public.fn_is_admin()));

-- DEPARTAMENTOS: leitura para todos; escrita só admin
create policy departamentos_select on public.departamentos for select to authenticated using (true);
create policy departamentos_insert on public.departamentos for insert to authenticated
  with check ((select public.fn_is_admin()));
create policy departamentos_update on public.departamentos for update to authenticated
  using ((select public.fn_is_admin())) with check ((select public.fn_is_admin()));
create policy departamentos_delete on public.departamentos for delete to authenticated
  using ((select public.fn_is_admin()));

-- USUÁRIO × DEPARTAMENTO: leitura para todos; escrita por admin/supervisor
create policy usuario_dep_select on public.usuario_departamentos for select to authenticated using (true);
create policy usuario_dep_insert on public.usuario_departamentos for insert to authenticated
  with check ((select public.fn_is_gestor()));
create policy usuario_dep_delete on public.usuario_departamentos for delete to authenticated
  using ((select public.fn_is_gestor()));

-- CANAIS: leitura para todos (sem token, ver privilégios); escrita só admin
create policy canais_select on public.canais for select to authenticated using (true);
create policy canais_insert on public.canais for insert to authenticated
  with check ((select public.fn_is_admin()));
create policy canais_update on public.canais for update to authenticated
  using ((select public.fn_is_admin())) with check ((select public.fn_is_admin()));
create policy canais_delete on public.canais for delete to authenticated
  using ((select public.fn_is_admin()));

-- CONTATOS: a agenda é compartilhada pela equipe; exclusão só por gestores
create policy contatos_select on public.contatos for select to authenticated using (true);
create policy contatos_insert on public.contatos for insert to authenticated with check (true);
create policy contatos_update on public.contatos for update to authenticated using (true) with check (true);
create policy contatos_delete on public.contatos for delete to authenticated
  using ((select public.fn_is_gestor()));

-- ATENDIMENTOS
create policy atendimentos_select on public.atendimentos for select to authenticated
  using (
    (select public.fn_is_gestor())
    or usuario_id = (select public.fn_usuario_atual_id())
    or (status = 'pendente'
        and (departamento_id is null
             or departamento_id in (select public.fn_meus_departamentos())))
  );

create policy atendimentos_insert on public.atendimentos for insert to authenticated
  with check (
    (select public.fn_is_gestor())
    or usuario_id is null
    or usuario_id = (select public.fn_usuario_atual_id())
  );

-- Quem enxerga pode agir (assumir da fila, transferir, encerrar).
-- WITH CHECK (true) permite transferir o ticket para outra pessoa/departamento.
create policy atendimentos_update on public.atendimentos for update to authenticated
  using (
    (select public.fn_is_gestor())
    or usuario_id = (select public.fn_usuario_atual_id())
    or (status = 'pendente'
        and (departamento_id is null
             or departamento_id in (select public.fn_meus_departamentos())))
  )
  with check (true);

create policy atendimentos_delete on public.atendimentos for delete to authenticated
  using ((select public.fn_is_admin()));

-- MENSAGENS: herdam a visibilidade do atendimento
create policy mensagens_select on public.mensagens for select to authenticated
  using (public.fn_pode_ver_atendimento(atendimento_id));

-- O front-end nunca insere mensagens "de cliente" (só o webhook, via service_role)
create policy mensagens_insert on public.mensagens for insert to authenticated
  with check (
    remetente_tipo in ('atendente', 'sistema')
    and public.fn_pode_ver_atendimento(atendimento_id)
  );

create policy mensagens_update on public.mensagens for update to authenticated
  using (public.fn_pode_ver_atendimento(atendimento_id))
  with check (public.fn_pode_ver_atendimento(atendimento_id));

-- -----------------------------------------------------------------------------
-- 7. REALTIME — publica as tabelas no canal de WebSockets do Supabase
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

-- =============================================================================
-- Fim do schema. Próximos passos:
--   1) Crie sua conta pela tela de login (o 1º usuário vira admin);
--   2) Rode sql/seed.sql para popular dados de teste.
-- =============================================================================
