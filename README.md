# 💬 LigaZap — Multiatendimento de WhatsApp

Caixa de entrada compartilhada para equipes atenderem os números de WhatsApp da empresa, com fila por departamento, transferências, histórico e atualização em tempo real. **Multiempresa (SaaS):** cada cliente tem os próprios dados, isolados no banco.

| Camada | Tecnologia | Hospedagem |
|---|---|---|
| Front-end (SPA) | HTML5 + Tailwind CSS (gerado em `css/tailwind.css`) + JavaScript ES Modules | GitHub Pages |
| Banco, Auth, Realtime | Supabase (PostgreSQL 15+ com RLS, RPCs e WebSockets) | Supabase |
| Webhook WhatsApp | Node.js 20+ (Vercel Function ou Fastify) | Vercel / Render |

---

## 📁 Estrutura

```
ligazap/
├── index.html               # Login, cadastro (empresa ou convite) e recuperação de senha
├── fornecedor.html          # Painel do fornecedor (empresas clientes, planos, convites)
├── supervisao.html          # Painel de supervisão para TV (fila, equipe e números do dia)
├── dashboard.html           # Painel de atendimento
├── .nojekyll                # Faz o GitHub Pages servir os arquivos como estão
├── css/style.css            # Temas claro/escuro e componentes (+ css/tailwind.css gerado por npm run css)
├── img/                     # Ícone do LigaZap (SVG e PNG)
├── js/
│   ├── supabase-client.js   # ⚙️ URL e chave anon do Supabase (EDITAR)
│   ├── utils.js             # Escape de HTML, datas, ícones, toasts, modais
│   ├── auth.js / login.js   # Login, ativação por convite, sessão, perfil
│   ├── app.js               # Caixa de entrada, chat, ações do ticket
│   ├── realtime.js          # Assinaturas do Supabase Realtime
│   ├── modal-atendimento.js # "Iniciar conversa"
│   ├── contatos.js          # Módulo Contatos (ficha, grupos, vínculos, LGPD)
│   ├── relatorios.js        # Relatórios (TME, TMA, NPS, CSV)
│   ├── agenda.js            # Agenda de consultas (dia, status, nova consulta e remarcação)
│   ├── config-cadastros.js  # Configurações: usuários, equipes, canais, privacidade
│   ├── config/              # Configurações: janela e permissões (painel.js), peças comuns (comum.js), atendimento (motivos, variáveis, etiquetas), mensagens automáticas, horários e as seções sob demanda (primeiros passos, pacotes, empresa, agenda, integração, feriados, automações, modelos, histórico, prévia de textos, aviso de não salvo e busca)
│   ├── pausas.js            # Pausas, escala por atendente e controle do gestor
│   ├── anotacoes.js         # Anotações do paciente (tipos, fixar, lembrete)
│   ├── agendamentos.js      # Mensagens agendadas (repetição, ritmo, arquivo, edição)
│   ├── agendamentos-csv.js  # Importação de contatos por planilha CSV
│   ├── marcas.js            # Textos da tela de entrada de cada empresa (?empresa=)
│   ├── demora.js            # Alerta de demora para a liderança (admin, gestor, supervisor)
│   ├── conversa-extras.js   # Reações, busca, encaminhar, favoritas, dados da mensagem
│   ├── midias.js            # Fotos, áudios, vídeos, documentos e galeria
│   ├── alertas.js / notificacoes.js # Alertas na tela e notificações do navegador
│   └── respostas.js, modelos.js, emojis.js, tema*.js
├── sql/
│   ├── schema.sql           # Tabelas, triggers, RPCs, grants, RLS, Realtime
│   ├── integracao.sql       # Aviso ao backend (pg_net) e varredura (pg_cron)
│   └── seed.sql             # Dados de teste para UMA empresa
├── docs/INTEGRACAO-AGENDA.md # Contrato da agenda para a TI do hospital (caixa de saída, IA paga depois)
├── docs/manual/             # Manuais rápidos (atendente e gestor)
├── docs/lgpd/               # Modelos de documentos da LGPD (revisão jurídica)
├── tests/sql/               # Testes de segurança do banco (Postgres local e CI)
├── .github/workflows/       # CI: testes + publicação só do front-end no Pages
└── backend/
    ├── webhook.js           # Núcleo: Meta → Supabase e Supabase → Meta
    ├── server.js            # Servidor Fastify (Render/VPS)
    ├── api/webhook.js       # Rota da Vercel
    ├── vercel.json          # Tempo máximo da função
    ├── test/                # Testes do webhook (npm test)
    ├── package.json
    └── .env.example
```

---

## 🏢 Como funcionam empresas, contas e convites

O LigaZap é vendido por **licença**: **não existe auto-cadastro**. Todo acesso nasce de um convite.

- **Nova empresa cliente (fornecedor):** pelo **Painel do fornecedor** (`fornecedor.html`, atalho no menu do atendente
  para quem é fornecedor). Ele cria a empresa com o plano e mostra o link do convite do **primeiro administrador**
  (vale 14 dias), no formato `https://ligazap.github.io/whatsapp/index.html?convite=TOKEN&email=admin@cliente.com`.
  O painel também troca nome e plano, suspende ou reativa o acesso e gera um novo convite de administrador.
  Ele mostra só dados de cadastro e números agregados, nunca conversas ou pacientes, e registra cada ação.
- **Planos e licenças (licença mista):** no Painel do fornecedor → **Planos**, cada plano tem um **valor fixo por empresa** e um
  **valor por atendente**. Na empresa, escolha o plano e quantas **licenças** (atendentes) ela contratou; o valor mensal é
  `valor fixo + valor por atendente × licenças`. Cada usuário ativo usa uma licença: sem licença livre, o banco não ativa
  convites, não reativa usuários e o admin do cliente não gera convites novos. Em branco = sem limite (cobra pelos usuários ativos).
- **Tela de entrada de cada empresa:** Painel do fornecedor → **Telas de entrada** (textos guardados no banco, sem publicar o
  site). O endereço `https://ligazap.github.io/whatsapp/?empresa=<endereço>` mostra a identidade do cliente e o navegador lembra
  a escolha; sem `?empresa=`, aparece a tela neutra do LigaZap. O login lê os textos pelo backend (`/api/marca`), então o banco
  continua sem acesso anônimo. As marcas embutidas em `js/marcas.js` (padrão e Liga) valem quando o banco não tem o endereço.
  Cada tela aceita **logo** (PNG, JPG ou WebP, reduzida no navegador), boas-vindas, contato de suporte e rodapé. O editor mostra
  uma **prévia ao vivo** e, ao salvar, a próxima abertura do login já mostra a versão nova (sem cache na CDN, com ETag).
  O ícone discreto no canto do login leva ao Painel do fornecedor.
  Os convites gerados já incluem a marca.
- **Implantar um cliente novo (Meta, canal, equipe e validação):** [`docs/manual/IMPLANTACAO.md`](docs/manual/IMPLANTACAO.md).
- **Quem é fornecedor:** uma lista fora da API, que só o dono do banco altera (SQL Editor do Supabase):
  `insert into privado.fornecedores (auth_user_id) select id from auth.users where email = 'voce@exemplo.com';`
  Sem o painel, o mesmo passo de criar empresa é `select privado.fn_criar_empresa_cliente('Nome', 'admin@cliente.com');`.
- **Convite da equipe:** o admin abre ⚙️ **Configurações → Usuários e convites**, informa o e-mail e a função e recebe um **link**.
  O link vale por **7 dias**, é de **uso único** e só funciona com o **mesmo e-mail** do convite. O banco guarda apenas o *hash* do token.
- **Desligar alguém:** Configurações → Usuários e convites → desmarcar **Acesso**. A pessoa perde o acesso na hora.
- **Suspender um cliente:** Painel do fornecedor → Gerenciar → **Suspender acesso** (pede confirmação). Ninguém da empresa acessa mais nada e as automações dela param; os dados ficam guardados.
- **Excluir um cliente de vez:** com o acesso suspenso, Gerenciar → **Excluir empresa** e digite o nome da empresa. Apaga contatos, conversas, arquivos, usuários (com as contas de login), números, tokens e configurações. Não dá para desfazer: exporte antes o que o cliente pedir.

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

### 4. Backend do webhook (Vercel)
1. Em [vercel.com](https://vercel.com) → **Add New → Project**, importe o repositório.
2. **Root Directory = `backend`**. Framework Preset: *Other*. Não precisa de comando de build.
3. Em **Environment Variables**, cadastre:

   | Variável | Valor |
   |---|---|
   | `SUPABASE_URL` | Project URL do Supabase |
   | `SUPABASE_SERVICE_ROLE_KEY` | Project Settings → API Keys → **secret** / `service_role` (**nunca** no front-end) |
   | `META_VERIFY_TOKEN` | um texto aleatório que você inventa (repete no painel da Meta) |
   | `META_APP_SECRET` | Meta → App Settings → Basic → App Secret |
   | `SUPABASE_WEBHOOK_SECRET` | um texto longo e aleatório (repete no Vault, passo 6) |
   | `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | par de chaves dos lembretes com o site fechado (Web Push) (`npx web-push generate-vapid-keys`). A pública também vai em `js/push.js`; a privada só aqui |

   Para gerar valores aleatórios: `openssl rand -hex 32`.
4. **Deploy**. A URL do webhook será `https://SEU-PROJETO.vercel.app/api/webhook`.
   - Em **Settings → Deployment Protection**, deixe **Vercel Authentication desligada** (ou só para *Preview*). Se ela proteger a produção, a Meta e o Supabase recebem um redirecionamento para o login da Vercel e nada chega ao backend. O backend tem a própria proteção (assinatura da Meta e segredo do banco).
5. Teste: abrir `https://SEU-PROJETO.vercel.app/api/webhook?hub.mode=subscribe&hub.verify_token=SEU_META_VERIFY_TOKEN&hub.challenge=ok` deve mostrar `ok`.

> Alternativa: Render/VPS com `backend/server.js` (Fastify), rota `/webhook`. No Render gratuito o serviço "dorme", mas a varredura do passo 6 reenvia o que ficar para trás.

### 5. Meta (WhatsApp Business Cloud API)
1. Em [developers.facebook.com](https://developers.facebook.com) → **My Apps → Create App** → tipo **Business**, e adicione o produto **WhatsApp**.
2. Em **WhatsApp → API Setup**, a Meta oferece um **número de teste** gratuito. Adicione o seu celular em *"To"* (até 5 números de teste) e confirme o código.
3. Em **WhatsApp → Configuration → Webhook → Edit**:
   - *Callback URL*: a URL do passo 4
   - *Verify token*: o mesmo `META_VERIFY_TOKEN`
   - Depois de salvar, em **Webhook fields**, assine **messages**.
4. Copie o **Phone number ID** (em API Setup). O token temporário da tela expira em 24h; para produção, gere um **token permanente** (Business Settings → System Users → Generate token, com `whatsapp_business_messaging` e `whatsapp_business_management`).
5. No SQL Editor, associe o número a um canal da sua empresa e grave o token:
   ```sql
   update canais set phone_number_id_meta = 'SEU_PHONE_NUMBER_ID' where nome = 'WhatsApp Principal';

   insert into canais_segredos (canal_id, token_meta)
   select id, 'EAAG...' from canais where phone_number_id_meta = 'SEU_PHONE_NUMBER_ID'
   on conflict (canal_id) do update set token_meta = excluded.token_meta, atualizado_em = now();
   ```

### 6. Integração banco → backend (envio e varredura)
Quando um atendente responde, o banco grava a mensagem como `pendente` e **avisa o backend na hora** (trigger com `pg_net`). O backend **reserva** a mensagem (`pendente → enviando`, de forma atômica: avisos repetidos não duplicam o envio), envia à Meta e atualiza o status: ✓ enviada, ✓✓ entregue, ✓✓ azul lida, ⚠ erro.

A cada minuto, uma **varredura** (`pg_cron`) cobre falhas: reenvia mensagens pendentes há mais de 30 s, marca como erro as pendentes há mais de 1 h e os envios travados (sem reenviar, para não duplicar) e aplica status da Meta que chegaram fora de ordem.

1. **Database → Extensions**: ligue **pg_net** e **pg_cron**.
2. No SQL Editor, guarde a URL e o segredo no **Vault** (ficam criptografados):
   ```sql
   select vault.create_secret('https://SEU-PROJETO.vercel.app/api/webhook', 'ligazap_backend_url');
   select vault.create_secret('MESMO-VALOR-DO-SUPABASE_WEBHOOK_SECRET', 'ligazap_webhook_secret');
   ```
3. Rode o `sql/integracao.sql` inteiro.
4. Confira:
   ```sql
   select jobname, schedule, active from cron.job;                                   -- ligazap-varredura
   select status_code, content, created from net._http_response order by created desc limit 5;  -- 200
   ```

> Não configure também um "Database Webhook" pelo painel: o `integracao.sql` já faz esse papel.

### Recursos do painel
- **Respostas rápidas:** digite `/` no campo de mensagem (↑ ↓ escolhem, Enter insere) ou clique na lista do painel de detalhes. Cadastro em ⚙️ Configurações → Respostas rápidas (administrador e gestor). Variáveis: `{{cliente}}` e `{{atendente}}`.
- **Notas internas:** no painel de detalhes; a equipe vê e o cliente nunca recebe.
- **Saudação automática:** ⚙️ Configurações → Saudação (admin). É enviada quando alguém assume uma conversa da fila, se o cliente escreveu nas últimas 24 h.
- **Protocolo e cronômetro:** o painel mostra o protocolo do atendimento e há quanto tempo o responsável atual o assumiu.
- **Agenda e assistente virtual (gratuito, por regras):** ⚙️ Configurações → Agenda e assistente: cadastre especialidades, convênios, profissionais, grade semanal e bloqueios, teste no simulador e ligue o assistente (admin). Ele responde o paciente no WhatsApp 24 h: marca, mostra, confirma, remarca e cancela consultas e passa para a equipe quando o paciente pede um atendente. Pede o aceite da LGPD antes de usar dados, faz triagem de emergência (SAMU 192 / CVV 188, conversa marcada como URGENTE), entende frases soltas ("cardiologista amanhã de manhã"), responde pela base de conhecimento, agenda exames com preparo, consultas para outra pessoa e pede CPF (opcional, mascarado). No **modo solicitação** o paciente deixa um pedido (especialidade, convênio, período preferido) e a equipe encaixa o horário em **Agenda → Pedidos**; no modo agenda, quando não há horário livre, o pedido também é registrado. As opções saem como botões e listas do WhatsApp, e o lembrete na véspera (modelo aprovado com Confirmar/Remarcar/Cancelar) é configurado no mesmo lugar. A equipe acompanha na aba **Agenda** e vê o resumo do assistente no topo do chat. Integração com o sistema do hospital: [`docs/INTEGRACAO-AGENDA.md`](docs/INTEGRACAO-AGENDA.md).
- **Integração da agenda sem código:** ⚙️ Configurações → Integração da agenda (admin): URL **https** da API do hospital, autenticação (token, chave em cabeçalho ou usuário e senha; o segredo fica no Vault) e as operações em JSON. As consultas marcadas, remarcadas e canceladas e os pedidos vão para lá; especialidades, convênios, profissionais e horários ocupados vêm de lá. Tem "Testar" (mostra o que chegou já mapeado), "Sincronizar agora", situação e diário das chamadas sem dados do paciente. Detalhes na seção 4A do mesmo documento.

- **Modo sem custo (padrão ligado):** ⚙️ Configurações → Custos da Meta (admin). O LigaZap só envia o que a Meta não cobra: respostas dentro da janela de 24 h, mensagens automáticas e modelos de utilidade com a janela aberta. Iniciar conversa, agendamentos e lembrete na véspera para quem não escreveu nas últimas 24 h são recusados pelo banco, e os modelos de marketing e autenticação ficam escondidos. A tabela da seção mostra o que é grátis e o que é cobrado.
- **Situação do sistema:** ⚙️ Configurações → Situação do sistema (admin): número do WhatsApp, envios com erro, agendamentos, integração, alertas de pausa e espaço dos arquivos, sem dados de pacientes.
- **Saída por inatividade:** ⚙️ Configurações → Saída por inatividade (admin): depois de 5 min a 8 h sem uso (contado em todas as abas), o LigaZap avisa 1 min antes e pede a senha de novo. Não sai durante uma transcrição de ligação.
- **Exportar conversa (PDF):** botão no topo do chat; abre a impressão do navegador (Salvar como PDF) com mensagens e anotações, para anexar ao prontuário.
- **Ajuda e Novidades:** botão **?** da barra lateral, com o passo a passo da tela aberta e o que mudou em cada versão. Manuais de uma página em [`docs/manual/`](docs/manual/README.md) e modelos de Termos de uso, Política de privacidade e Acordo de tratamento de dados em [`docs/lgpd/`](docs/lgpd/README.md) (para revisão jurídica).

### 7. Modelos de mensagem (templates)
Pela regra da Meta, a empresa só pode mandar **texto livre** até 24 h depois da última mensagem do cliente. Fora dessa janela, e para **iniciar** conversas, é preciso um **modelo aprovado**.

1. Crie os modelos no **WhatsApp Manager** da Meta (business.facebook.com → WhatsApp Manager → Modelos de mensagem) e aguarde a aprovação.
2. Informe a conta do WhatsApp (WABA) do canal, uma vez só:
   ```sql
   update canais set waba_id_meta = 'ID_DA_CONTA_DO_WHATSAPP' where nome = 'WhatsApp Principal';
   ```
3. Os modelos são sincronizados de hora em hora. Para sincronizar na hora, o admin clica em **"↻ Sincronizar com a Meta"** na janela de modelos do chat.
4. No painel, o botão 📄 ao lado do campo de mensagem abre os modelos. Com a janela fechada, o campo de texto fica bloqueado e só os modelos podem ser enviados. O "Novo atendimento" já começa com um modelo.

O LigaZap envia modelos com texto e variáveis no corpo ({{1}}, {{2}}…), cabeçalho de texto fixo, rodapé e botões fixos. Modelos com imagem, vídeo ou documento no cabeçalho, botões com variável ou variáveis nomeadas aparecem como não suportados.

### 8. Alerta de pausa no computador (cada atendente, uma vez por computador Windows)
Os avisos de pausa do LigaZap são **só** do **LigaZap-Alerta-Pausa.exe** (pasta [`agente-pausa-ligazap/`](agente-pausa-ligazap/README.md)):
um programa de cerca de 400 KB que fica perto do relógio do Windows e abre uma janela por cima de tudo, com som e mensagem
formal, sem depender do navegador. O site não alerta a pausa (mostra só o tempo no perfil).
1. No painel: **Configurações** → **Minhas preferências** → **Alerta de pausa no computador** → **Baixar o alerta configurado**.
   O painel baixa o .exe publicado e acrescenta no fim do arquivo a configuração da pessoa (token só do alerta).
2. Abra o arquivo baixado. Ele se instala em `%LOCALAPPDATA%\LigaZap` **sem** a configuração (que fica cifrada pelo Windows),
   apaga o arquivo baixado e passa a ligar com o Windows. Se aparecer "O Windows protegeu o computador": **Mais informações → Executar assim mesmo**.
3. **Atualização automática** (1.4.0+): a cada 6 h o alerta lê `agente/versao.json`, baixa a versão nova, confere o SHA-256 e troca
   sozinho (nunca durante um aviso). Abrir um .exe mais novo com um antigo aberto também troca sem precisar sair pelo ícone.
   Alternativa: programa e `ligazap-alerta.json` separados ("Outra forma" na mesma janela).

Avisos no **segundo exato** (o servidor manda os próximos 15 min em `proximos`, com `disparo`, e o .exe dispara pelo relógio
corrigido pelo do servidor): **10 min antes** da pausa da escala (configurável, 0 = desligado), no **horário** dela (com **Iniciar pausa agora** e
**Adiar 5 min**), N min **antes do fim** e quando o tempo é **excedido** (repete a cada M min). Configurações → **Controles de Alertas**
(tempos dos avisos, explicação de cada um, instalação e situação do alerta por pessoa).

**Chaves por empresa** (RPC `definir_controles_pausa`, só gestores, padrão ligadas): **Controles de Pausas → Ativar/Desativar**
liga a pausa pelo LigaZap (desativada: sem botão de pausa, quem estava em pausa volta a ficar disponível e a escala continua
avisando o horário pelo .exe, só com **Estou ciente** e **Adiar 5 minutos**); **Controles de Alertas → Ativar/Desativar** liga os avisos de
pausa do .exe (desativados: o .exe só mostra lembretes). O alerta no computador fica disponível para todas as empresas. A liderança (supervisor, gestor e administrador) **monta a escala**, **estende** (+5/+10/+15 min) ou **encerra** a pausa em andamento em
**Equipe em pausa** (RPC `controlar_pausa`) e muda horário e duração na escala; o .exe da pessoa informa a mudança.
Sons: `som/pausa.wav` (sino), `som/lembrete.wav` (marimba) e `som/aviso.wav` (bipes), próprios (síntese), também dentro do .exe.
O Web Push (Configurações → Minhas preferências → **Lembretes com o LigaZap fechado**) leva só os lembretes.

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

### Testes
Banco: roda `schema.sql` e `integracao.sql` (duas vezes cada, para provar que são reexecutáveis), o `seed.sql` e mais de 700 verificações de RLS e integração num Postgres local, com uma imitação mínima do Supabase (`tests/sql/00_supabase_stub.sql`):

```bash
PGHOST=localhost PGUSER=postgres tests/sql/run.sh
```

Webhook: payloads no formato da Cloud API, com Supabase falso em memória e Meta simulada:

```bash
cd backend && npm test
```

Os dois rodam automaticamente no GitHub Actions a cada push.

---

## 🔐 Modelo de segurança

| Perfil | Enxerga (sempre só dentro da própria empresa) |
|---|---|
| **admin** (Administrador) | Tudo. Usuários, convites e funções, canais, custos, privacidade, integração e segurança |
| **gestor** (Gestor) | Tudo do supervisor + configura a operação (respostas, motivos, equipes, escala, alertas, horários, mensagens, automações, agenda). Não mexe em usuários, canais, custos nem segurança |
| **supervisor** (Supervisor) | Todos os atendimentos, relatórios, painel de supervisão, pausas da equipe, **escala de pausas** e membros das equipes. Não altera as demais configurações |
| **atendente** (Operador) | Os seus atendimentos (inclusive encerrados) + a fila dos seus departamentos + a fila geral |

No banco: `privado.fn_is_admin()` = administrador; `privado.fn_pode_configurar()` = administrador e gestor;
`privado.fn_is_gestor()` = liderança (administrador, gestor e supervisor). O trigger `privado.fn_empresas_proteger`
limita as colunas de `empresas` que o gestor altera (textos e regras da operação).

- **Isolamento por empresa** em todas as tabelas: RLS + chaves estrangeiras compostas `(id, empresa_id)`. Um ticket nunca aponta para contato, canal ou usuário de outra empresa, nem mesmo por um bug no backend.
- O front-end **nunca escolhe a empresa**: um trigger a define pela sessão.
- **Atendimentos só mudam por RPC** (`assumir_atendimento`, `transferir_atendimento`, `encerrar_atendimento`, `reabrir_atendimento`, `marcar_como_lido`, `criar_atendimento`). Cada uma valida a permissão e roda numa transação.
- **Mensagens:** o front só informa *ticket + texto*. Remetente, status e horário são definidos pelo banco. Só responde quem é responsável pelo ticket ativo (ou um gestor). Ninguém se passa por outro atendente nem forja mensagens "de sistema" ou "de cliente".
- **Contatos:** o telefone não pode ser editado pelo front (trocar o número desviaria as respostas de um ticket).
- **Token da Meta** criptografado no **Vault** do Supabase (a tabela `canais_segredos` guarda só o id do segredo). Só o backend lê, pela função `token_canal`, executável apenas pelo `service_role`. O painel troca o token, mas nunca o lê de volta.
- **Sem auto-cadastro:** contas só nascem de convite (licença vendida pelo fornecedor).
- **Privilégios por coluna** e `anon` sem acesso a nenhuma tabela ou função.
- Usuário desativado ou empresa suspensa = sem acesso imediato.
- Ninguém muda a **própria** função (evita escalada e empresa sem admin).
- **CSP** restringe scripts e conexões às origens do projeto; o link de convite some da barra de endereço após ser lido.
- O webhook exige **`X-Hub-Signature-256`** da Meta e o segredo do banco (guardado no Vault) nos avisos de envio e na varredura.
- Todo conteúdo exibido passa por `escaparHtml` (proteção contra XSS).

---

## ⚠️ Limitações conhecidas

- **Janela de 24h da Meta:** a mensagem inicial do "Criar atendimento" só é entregue se o cliente falou com você nas últimas 24h. Fora disso, a Meta exige **template aprovado**.
- O Tailwind é gerado estaticamente: depois de mudar classes no HTML ou no JS, rode `npm run css` (ou `npm run css:observar` enquanto edita) e versione `css/tailwind.css`. O CI recusa o push se o arquivo estiver desatualizado.
- **Alerta de pausa no computador:** só para Windows. O .exe não é assinado digitalmente, então o SmartScreen avisa na
  primeira vez. Ele precisa de acesso HTTPS a `whatsapp-ligazap.vercel.app`. Sem ele, o aviso depende do navegador aberto.
- **Supabase Free** pausa o projeto após 7 dias sem uso e tem limite de 500 MB.

## 🧭 Roteiro
- **Etapa A – Banco** ✅ multiempresa, convites, RPCs, RLS revisada e testes
- **Etapa B – Front-end** ✅ sinais de mudança (fila sempre atualizada), presença por batimento, CSP, deploy só do front via GitHub Actions
- **Etapa C – Webhook** ✅ integração via pg_net/pg_cron/Vault, varredura de mensagens presas, corrida do status "sent", testes automatizados · ⏳ deploy na Vercel e conexão com a Meta
- **Etapa D – Comercial** ✅ templates, mídias, contatos, relatórios, configurações completas, LGPD, funções do WhatsApp, agendamentos, pausas com escala
- **Etapa 1 – Configurações otimizadas** ✅ seção Empresa (nome e fuso), feriados com sugestões de Natal/RN, histórico de alterações, aviso de alterações não salvas, busca e carregamento por seção
- **Etapa 2 – Agendamentos 2.0** ✅ repetição (diária, dias úteis, semanal, mensal), edição, ritmo de envio, arquivo anexo e importação de contatos por CSV
- **Etapa 3 – Automações** ✅ menu de boas-vindas, distribuição automática, encerramento por inatividade e alerta de demora
- **Painel do fornecedor** ✅ empresas clientes, plano, suspender/reativar, convites de administrador e registro das ações
- **Licença mista** ✅ planos com valor fixo + valor por atendente, limite de licenças e validade
- **Supervisão e opt-out** ✅ painel para TV com fila, equipe e números do dia; paciente sai das mensagens programadas com SAIR e volta com VOLTAR
- **Configurações, lote 2** ✅ primeiros passos, pacotes prontos e backup, prévia das mensagens e variáveis, respostas por equipe e com anexo, saúde do número, criação de modelos e perfis de permissão
- **Agenda e assistente virtual** ✅ consultas com grade, bloqueios e convênios; assistente por regras no WhatsApp (LGPD, triagem de emergência, frases soltas, base de conhecimento, exames, CPF, botões e listas, lembrete na véspera, modo solicitação com pedidos para a equipe, métricas em Relatórios); caixa de saída para o sistema do hospital
- **Próximas:** modo solicitação · métricas do assistente · conector de API · assistente com IA (paga) · cobrança automática (boletos/Pix)
