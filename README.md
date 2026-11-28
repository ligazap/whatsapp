# 💬 MultiAtende — Multiatendimento de WhatsApp

Caixa de entrada compartilhada para várias pessoas atenderem os números de WhatsApp da empresa, com fila por departamento, transferências, histórico e atualização em tempo real.

| Camada | Tecnologia | Hospedagem |
|---|---|---|
| Front-end (SPA) | HTML5 + Tailwind CSS (CDN) + JavaScript ES Modules | GitHub Pages (gratuito) |
| Banco, Auth, Realtime | Supabase (PostgreSQL + RLS + WebSockets) | Supabase Free |
| Webhook WhatsApp | Node.js 20+ (Vercel Function ou Fastify) | Vercel / Render (gratuito) |

---

## 📁 Estrutura

```
multiatende/
├── index.html               # Login, cadastro e recuperação de senha
├── dashboard.html           # Painel de atendimento
├── .nojekyll                # Faz o GitHub Pages servir os arquivos como estão
├── css/
│   └── style.css            # Tema escuro e componentes
├── js/
│   ├── supabase-client.js   # ⚙️ URL e chave anon do Supabase (EDITAR)
│   ├── tailwind-config.js   # Cores do Tailwind ligadas às variáveis CSS
│   ├── utils.js             # Escape de HTML, datas, ícones, toasts, modais
│   ├── auth.js              # Login, logout, sessão, perfil, presença
│   ├── app.js               # Caixa de entrada, chat, ações do ticket
│   ├── realtime.js          # Assinaturas do Supabase Realtime
│   └── modal-atendimento.js # Modal "Criar atendimento"
├── sql/
│   ├── schema.sql           # Tabelas, triggers, RLS, Realtime
│   └── seed.sql             # Dados de teste
└── backend/
    ├── webhook.js           # Núcleo: Meta → Supabase e Supabase → Meta
    ├── server.js            # Servidor Fastify (Render/VPS)
    ├── api/webhook.js       # Rota da Vercel
    ├── package.json
    └── .env.example
```

---

## 🚀 Como colocar no ar

### 1. Supabase
1. Crie um projeto em [supabase.com](https://supabase.com).
2. Abra **SQL Editor → New query**, cole todo o `sql/schema.sql` e execute.
3. Em **Authentication → Providers → Email**, decida se quer exigir confirmação de e-mail. Para testar rápido, desligue o "Confirm email".
4. Em **Authentication → URL Configuration**, coloque em *Site URL* a URL do seu GitHub Pages (ex.: `https://seuusuario.github.io/multiatende/`) e adicione-a também em *Redirect URLs*.
5. Copie a **Project URL** e a **anon public key** (Project Settings → API) para `js/supabase-client.js`.

### 2. Primeiro acesso e dados de teste
1. Abra o `index.html` (veja "Rodar localmente" abaixo) e **crie sua conta**. A primeira conta vira **admin** automaticamente.
2. Volte ao SQL Editor e execute o `sql/seed.sql`. Ele cria departamentos, 2 canais, contatos e tickets em todos os estados.
3. Recarregue o painel.

> Para criar mais atendentes, cadastre-os pela tela de login ou em **Authentication → Users → Add user**. Para promover alguém:
> ```sql
> update usuarios set funcao = 'supervisor' where email = 'pessoa@empresa.com';
> -- vincular a um departamento (controla qual fila a pessoa enxerga)
> insert into usuario_departamentos (usuario_id, departamento_id)
> select u.id, d.id from usuarios u, departamentos d
> where u.email = 'pessoa@empresa.com' and d.nome = 'Suporte';
> ```

### 3. GitHub Pages
1. Suba a pasta para um repositório no GitHub. A pasta `backend/` pode ficar no mesmo repositório: o Pages serve só os arquivos estáticos, e nada de secreto fica nela, porque o `.env` está no `.gitignore`.
2. Vá em **Settings → Pages → Build and deployment → Deploy from a branch → `main` / root**.
3. Acesse `https://seuusuario.github.io/NOME-DO-REPO/`.

### 4. Backend do webhook

**Opção A: Vercel**
1. Importe o repositório na Vercel e defina **Root Directory = `backend`**.
2. Cadastre as variáveis do `.env.example` em *Settings → Environment Variables*.
3. A URL do webhook será `https://SEU-PROJETO.vercel.app/api/webhook`.

**Opção B: Render (Web Service)**
1. *Root Directory* `backend`, *Build* `npm install`, *Start* `npm start`.
2. Cadastre as variáveis de ambiente.
3. A URL será `https://SEU-SERVICO.onrender.com/webhook`. No plano gratuito o serviço "dorme"; a Meta reenvia os eventos, mas a primeira mensagem pode atrasar.

### 5. Meta (WhatsApp Business Cloud API)
1. Em [developers.facebook.com](https://developers.facebook.com), crie um App do tipo *Business* e adicione o produto **WhatsApp**.
2. Em **WhatsApp → Configuration → Webhook**, informe a URL do backend e o mesmo `META_VERIFY_TOKEN`. Assine o campo **messages**.
3. Copie o **Phone number ID** e gere um **token permanente** (System User no Business Manager).
4. Atualize o canal no Supabase:
   ```sql
   update canais set phone_number_id_meta = '1234567890', token_meta = 'EAAG...'
   where nome = 'WhatsApp Principal';
   ```

### 6. Envio de mensagens (Supabase → backend → Meta)
Quando um atendente responde, o front grava a mensagem com `status_leitura = 'pendente'`. Um **Database Webhook** do Supabase avisa o backend, que envia à Meta e atualiza o status (✓ enviada, ✓✓ entregue, ✓✓ azul lida, ⚠ erro).

Em **Database → Webhooks → Create a new hook**:
- Tabela: `mensagens` · Evento: **Insert**
- Tipo: HTTP Request · Método: **POST** · URL: a URL do backend
- HTTP Headers: `x-webhook-secret: <mesmo valor de SUPABASE_WEBHOOK_SECRET>`

---

## 💻 Rodar localmente

Os módulos ES precisam ser servidos por HTTP; abrir o arquivo direto com `file://` não funciona.

```bash
# front-end
npx serve .            # ou: python3 -m http.server 5500

# backend
cd backend && cp .env.example .env && npm install && npm run dev
# Para a Meta alcançar sua máquina: npx ngrok http 3000
```

---

## 🔐 Modelo de segurança

| Perfil | Enxerga |
|---|---|
| **admin** | Tudo. Único que gerencia canais, departamentos e funções |
| **supervisor** | Todos os atendimentos; vincula atendentes a departamentos |
| **atendente** | Os seus atendimentos (inclusive encerrados) + a fila dos seus departamentos + a fila geral |

- **RLS** em todas as tabelas; as mensagens herdam a visibilidade do ticket.
- `token_meta` **não é legível pelo front-end** (privilégio por coluna). Só o backend, com `service_role`, consegue ler.
- O front só pode **atualizar o status de leitura** das mensagens, nunca o conteúdo.
- O front **não insere mensagens como "cliente"**: só o webhook insere.
- Um trigger impede que um usuário altere a **própria função**.
- O webhook valida **`X-Hub-Signature-256`** da Meta e o segredo do Database Webhook.
- Um **índice único parcial** garante um único ticket aberto por contato em cada canal.
- Todo conteúdo exibido passa por `escaparHtml` (proteção contra XSS).

---

## ⚠️ Limitações conhecidas desta primeira rodada

- **Janela de 24h da Meta:** a mensagem inicial do "Criar atendimento" só é entregue se o cliente falou com você nas últimas 24h. Fora disso, a Meta exige **template aprovado**. O erro aparece no balão (⚠, passe o mouse para ver o detalhe). O suporte a templates é o próximo passo natural.
- Mídias recebidas (foto, áudio, documento) aparecem como texto descritivo. Baixar e exibir o arquivo exige o Supabase Storage.
- O Tailwind via CDN é ótimo para desenvolver; em produção, prefira o build com Tailwind CLI para carregar mais rápido.
- Os módulos Contatos, Relatórios e Configurações estão no menu, mas ainda não foram implementados.

## 🧭 Próximos passos sugeridos
1. Templates do WhatsApp (envio fora da janela de 24h)
2. Mídias com Supabase Storage (receber e enviar)
3. Respostas rápidas, etiquetas e notas internas
4. Tela de configurações (canais, departamentos, usuários)
5. Relatórios: TMA, TME, volume por departamento e por atendente
6. Distribuição automática da fila (round-robin entre online)
