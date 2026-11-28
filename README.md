# 💬 Ligazap — Multiatendimento de WhatsApp

Caixa de entrada compartilhada para equipes atenderem os números de WhatsApp da empresa, com fila por departamento, transferências, histórico e atualização em tempo real. **Multiempresa (SaaS):** cada cliente tem os próprios dados, isolados no banco.

| Camada | Tecnologia | Hospedagem |
|---|---|---|
| Front-end (SPA) | HTML5 + Tailwind CSS (CDN) + JavaScript ES Modules | GitHub Pages |
| Banco, Auth, Realtime | Supabase (PostgreSQL 15+ com RLS, RPCs e WebSockets) | Supabase |
| Webhook WhatsApp | Node.js 20+ (Vercel Function ou Fastify) | Vercel / Render |

---

## 📁 Estrutura

```
ligazap/
├── index.html               # Login, cadastro (empresa ou convite) e recuperação de senha
├── dashboard.html           # Painel de atendimento
├── .nojekyll                # Faz o GitHub Pages servir os arquivos como estão
├── css/style.css            # Tema escuro e componentes
├── js/
│   ├── supabase-client.js   # ⚙️ URL e chave anon do Supabase (EDITAR)
│   ├── tailwind-config.js   # Cores do Tailwind ligadas às variáveis CSS
│   ├── utils.js             # Escape de HTML, datas, ícones, toasts, modais
│   ├── auth.js              # Login, cadastro, sessão, perfil
│   ├── login.js             # Tela de entrada (index.html)
│   ├── app.js               # Caixa de entrada, chat, ações do ticket, convites
│   ├── realtime.js          # Assinaturas do Supabase Realtime
│   └── modal-atendimento.js # Modal "Criar atendimento"
├── sql/
│   ├── schema.sql           # Tabelas, triggers, RPCs, grants, RLS, Realtime
│   └── seed.sql             # Dados de teste para UMA empresa
├── tests/sql/               # Testes de segurança do banco (Postgres local e CI)
├── .github/workflows/       # CI: testes + publicação só do front-end no Pages
└── backend/
    ├── webhook.js           # Núcleo: Meta → Supabase e Supabase → Meta
    ├── server.js            # Servidor Fastify (Render/VPS)
    ├── api/webhook.js       # Rota da Vercel
    ├── package.json
    └── .env.example
```

---

## 🏢 Como funcionam empresas, contas e convites

- **Cadastro sem convite** (tela "Criar conta"): cria uma **empresa nova** e a pessoa vira **admin** dela. Quem se cadastra por conta própria nunca vê dados de outras empresas.
- **Convite:** o admin clica em ⚙️ **Configurações e equipe**, informa o e-mail e a função, e recebe um **link** (`index.html?convite=…`). A pessoa se cadastra por esse link e entra direto na empresa.
  O link vale por **7 dias**, é de **uso único** e só funciona com o **mesmo e-mail** do convite. O banco guarda apenas o *hash* do token.
- **Desligar alguém:** `update usuarios set ativo = false where email = '…';`. A pessoa perde o acesso na hora.
- **Suspender um cliente:** `update empresas set ativa = false where id = '…';`. Ninguém da empresa acessa mais nada.

---

## 🚀 Como colocar no ar

### 1. Supabase
1. Crie um projeto em [supabase.com](https://supabase.com).
2. Abra **SQL Editor → New query**, cole todo o `sql/schema.sql` e execute.
3. Em **Authentication → Providers → Email**, mantenha **"Confirm email" ligado** em produção. Para testar rápido, pode desligar.
4. Em **Authentication → URL Configuration**:
   - *Site URL*: a URL do GitHub Pages (ex.: `https://seuusuario.github.io/ligazap/`)
   - *Redirect URLs*: `https://seuusuario.github.io/ligazap/**` (com o `**` no fim) e, para testes locais, `http://localhost:5500/**`
5. Copie a **Project URL** e a **anon public key** (Project Settings → API) para `js/supabase-client.js`.

### 2. Primeiro acesso e dados de teste
1. Abra o `index.html` (veja "Rodar localmente" abaixo) e **crie sua conta** informando o nome da empresa.
2. No SQL Editor, execute o `sql/seed.sql`. Ele popula **a sua empresa** com departamentos, 2 canais, contatos e tickets em todos os estados. Para escolher outra empresa, preencha `v_email_admin` no topo do arquivo.
3. Recarregue o painel.

> Para vincular um atendente a um departamento (isso controla qual fila ele enxerga):
> ```sql
> insert into usuario_departamentos (empresa_id, usuario_id, departamento_id)
> select u.empresa_id, u.id, d.id from usuarios u
> join departamentos d on d.empresa_id = u.empresa_id
> where u.email = 'pessoa@empresa.com' and d.nome = 'Suporte';
> ```

### 3. GitHub Pages (via GitHub Actions)
1. Em **Settings → Pages → Build and deployment → Source**, escolha **GitHub Actions**.
2. A cada push na `main`, o workflow `.github/workflows/ci-pages.yml` roda os testes de segurança do banco e, se passarem, publica **somente** `index.html`, `dashboard.html`, `css/` e `js/`. As pastas `sql/`, `backend/` e `tests/` não ficam públicas no site.
3. Acesse `https://seuusuario.github.io/NOME-DO-REPO/`.
4. **CSP:** as páginas só aceitam conexões com o Supabase listado na tag `Content-Security-Policy` (`index.html` e `dashboard.html`). Se trocar de projeto Supabase, atualize o endereço ali também.

> **Ao atualizar o `schema.sql`, rode o arquivo inteiro de novo no SQL Editor** *antes* do front-end novo ir ao ar. Ele é reexecutável e preserva os dados.

### 4. Backend do webhook

**Opção A: Vercel (recomendada, não "dorme")**
1. Importe o repositório na Vercel e defina **Root Directory = `backend`**.
2. Cadastre as variáveis do `.env.example` em *Settings → Environment Variables*.
3. A URL do webhook será `https://SEU-PROJETO.vercel.app/api/webhook`.

**Opção B: Render (Web Service)**
1. *Root Directory* `backend`, *Build* `npm install`, *Start* `npm start`.
2. Cadastre as variáveis de ambiente.
3. A URL será `https://SEU-SERVICO.onrender.com/webhook`. No plano gratuito o serviço "dorme", e a primeira mensagem pode atrasar ou ficar presa em 🕓. A varredura automática de pendentes entra na Etapa C.

### 5. Meta (WhatsApp Business Cloud API)
1. Em [developers.facebook.com](https://developers.facebook.com), crie um App do tipo *Business* e adicione o produto **WhatsApp**.
2. Em **WhatsApp → Configuration → Webhook**, informe a URL do backend e o mesmo `META_VERIFY_TOKEN`. Assine o campo **messages**.
3. Copie o **App Secret** (App Settings → Basic) para `META_APP_SECRET`. **Ele é obrigatório:** sem ele, o backend recusa todos os eventos.
4. Copie o **Phone number ID** e gere um **token permanente** (System User no Business Manager).
5. Cadastre o canal. O `phone_number_id_meta` é uma coluna normal; o **token** fica numa tabela que o front-end não consegue ler:
   ```sql
   update canais set phone_number_id_meta = '1234567890' where nome = 'WhatsApp Principal';

   insert into canais_segredos (canal_id, token_meta)
   select id, 'EAAG...' from canais where phone_number_id_meta = '1234567890'
   on conflict (canal_id) do update set token_meta = excluded.token_meta, atualizado_em = now();
   ```
   Logado como admin, também dá para usar a RPC `definir_token_canal(canal_id, token)`.

### 6. Envio de mensagens (Supabase → backend → Meta)
Quando um atendente responde, o banco grava a mensagem com `status_leitura = 'pendente'`. Um **Database Webhook** do Supabase avisa o backend. O backend **reserva** a mensagem (`pendente → enviando`, de forma atômica, para que reentregas não dupliquem o envio), envia à Meta e atualiza o status: ✓ enviada, ✓✓ entregue, ✓✓ azul lida, ⚠ erro.

Em **Database → Webhooks → Create a new hook**:
- Tabela: `mensagens` · Evento: **Insert**
- Tipo: HTTP Request · Método: **POST** · URL: a URL do backend
- HTTP Headers: `x-webhook-secret: <mesmo valor de SUPABASE_WEBHOOK_SECRET>`
- Timeout: o máximo permitido

---

## 💻 Rodar localmente

Os módulos ES precisam ser servidos por HTTP; abrir o arquivo direto com `file://` não funciona.

```bash
# front-end
python3 -m http.server 5500     # ou: npx serve .

# backend
cd backend && cp .env.example .env && npm install && npm run dev
# Para a Meta alcançar sua máquina: npx ngrok http 3000
```

### Testes de segurança do banco
Rodam o `schema.sql` (duas vezes, para provar que é reexecutável), o `seed.sql` e mais de 50 verificações de RLS num Postgres local, com uma imitação mínima do Supabase (`tests/sql/00_supabase_stub.sql`):

```bash
PGHOST=localhost PGUSER=postgres tests/sql/run.sh
```

---

## 🔐 Modelo de segurança

| Perfil | Enxerga (sempre só dentro da própria empresa) |
|---|---|
| **admin** | Tudo. Gerencia canais, departamentos, funções e convites |
| **supervisor** | Todos os atendimentos; vincula atendentes a departamentos |
| **atendente** | Os seus atendimentos (inclusive encerrados) + a fila dos seus departamentos + a fila geral |

- **Isolamento por empresa** em todas as tabelas: RLS + chaves estrangeiras compostas `(id, empresa_id)`. Um ticket nunca aponta para contato, canal ou usuário de outra empresa, nem mesmo por um bug no backend.
- O front-end **nunca escolhe a empresa**: um trigger a define pela sessão.
- **Atendimentos só mudam por RPC** (`assumir_atendimento`, `transferir_atendimento`, `encerrar_atendimento`, `reabrir_atendimento`, `marcar_como_lido`, `criar_atendimento`). Cada uma valida a permissão e roda numa transação.
- **Mensagens:** o front só informa *ticket + texto*. Remetente, status e horário são definidos pelo banco. Só responde quem é responsável pelo ticket ativo (ou um gestor). Ninguém se passa por outro atendente nem forja mensagens "de sistema" ou "de cliente".
- **Contatos:** o telefone não pode ser editado pelo front (trocar o número desviaria as respostas de um ticket).
- **Token da Meta** em `canais_segredos`, sem nenhum privilégio para o front-end.
- **Privilégios por coluna** e `anon` sem acesso a nenhuma tabela ou função.
- Usuário desativado ou empresa suspensa = sem acesso imediato.
- Ninguém muda a **própria** função (evita escalada e empresa sem admin).
- **CSP** restringe scripts e conexões às origens do projeto; o link de convite some da barra de endereço após ser lido.
- O webhook exige **`X-Hub-Signature-256`** da Meta e o segredo do Database Webhook.
- Todo conteúdo exibido passa por `escaparHtml` (proteção contra XSS).

---

## ⚠️ Limitações conhecidas

- **Janela de 24h da Meta:** a mensagem inicial do "Criar atendimento" só é entregue se o cliente falou com você nas últimas 24h. Fora disso, a Meta exige **template aprovado**.
- Mídias recebidas aparecem como texto descritivo (falta Supabase Storage).
- O Tailwind via CDN é ótimo para desenvolver; em produção, prefira o build com Tailwind CLI.
- Contatos e Relatórios ainda não foram implementados. Em Configurações, por enquanto, só existe o convite de pessoas.
- **Supabase Free** pausa o projeto após 7 dias sem uso e tem limite de 500 MB.

## 🧭 Roteiro
- **Etapa A – Banco** ✅ multiempresa, convites, RPCs, RLS revisada e testes
- **Etapa B – Front-end** ✅ sinais de mudança (fila sempre atualizada), presença por batimento, CSP, deploy só do front via GitHub Actions
- **Etapa C – Webhook** varredura de mensagens presas, corrida do status "sent", testes com payloads reais, deploy
- **Etapa D – Comercial** templates, mídias, tela de configurações completa, relatórios, planos/cobrança, LGPD
