# LigaZap: instruções para o Claude Code

LigaZap é um multiatendimento de WhatsApp em SaaS **multiempresa**: uma caixa de entrada
compartilhada por vários atendentes, com fila por departamento, transferências e tempo real.
O produto é comercial. Segurança e isolamento entre empresas vêm antes de conveniência.

Fale com o usuário em **português do Brasil**. Commits, comentários e textos da interface
também ficam em português.

> ⚠️ **Este repositório é PÚBLICO.** Nunca grave token, chave, senha ou segredo em arquivo
> versionado, inclusive neste. IDs de projeto ou conta e URLs podem ir; credenciais, nunca.

---

## Arquitetura

| Camada | Onde | Detalhes |
|---|---|---|
| Front-end | GitHub Pages: https://ligazap.github.io/whatsapp/ | HTML + Tailwind (gerado em `css/tailwind.css` por `npm run css`, config em `tailwind.config.cjs`) + ES Modules em `js/`. Publicado pelo workflow `.github/workflows/ci-pages.yml` (só `index.html`, `dashboard.html`, `fornecedor.html`, `supervisao.html`, `sw.js`, `manifest.webmanifest`, `css/`, `js/`, `img/`, `som/`, `.nojekyll`, mais `agente/` com o .exe compilado pelo CI; ícone em `img/ligazap.svg`). Na publicação, `scripts/versionar-site.mjs` põe `?v=<commit>` em todo import relativo, `src="js/…"` e `href="css/…"` (o Pages guarda cache por 10 min e misturar módulo novo com antigo travava a página); `js/vigia-carga.js` mostra "Recarregar" se o módulo principal não marcar `<html data-iniciado>`. Página nova: incluir o vigia antes do módulo e marcar `data-iniciado` depois dos imports |
| Banco / Auth / Realtime | Supabase, projeto **"Liga WhatsApp"**, ref **`lcrypjoyqcjriplgoawh`** (sa-east-1) | `sql/schema.sql` + `sql/integracao.sql` |
| Backend do webhook | Vercel, projeto **`whatsapp`**: https://whatsapp-ligazap.vercel.app/api/webhook | `backend/` (Root Directory = `backend`). Deploy automático a cada push na `main` |
| WhatsApp | Meta Cloud API, app **Ligazap** (nome no painel da Meta; id `1646875792967465`) | Produção: WABA `1626804632516847`, número **+55 84 93300-5713** (phone_number_id `1543979222121419`) |

> 🛑 **Supabase: use SEMPRE e SÓ o projeto `lcrypjoyqcjriplgoawh`.** A organização do
> Supabase também contém o projeto do **Protocolo** (outro sistema). Não leia nem altere
> nada nele. Escreva o ref explicitamente em todo comando.

### Fluxo de mensagens
- **Entrada:** Meta → `POST /api/webhook` (valida `X-Hub-Signature-256`) → cria ou acha o
  contato e o ticket `pendente` → grava em `mensagens` → o Realtime atualiza o painel.
- **Saída:** o atendente grava a mensagem (`pendente`) → o trigger `trg_mensagens_avisar_envio`
  chama o backend via `pg_net` (URL e segredo vêm do **Vault**) → o backend **reserva** a
  mensagem (`pendente → enviando`, atômico), envia à Graph API e grava `wa_message_id`.
- **Status:** a Meta manda sent/delivered/read/failed, que nunca regridem. Status que chegam
  antes do `wa_message_id` vão para `status_orfaos` e são aplicados ao fim do envio.
- **Modelos (templates):** o backend copia os modelos da Meta para `modelos_mensagem` (de hora em
  hora e pela RPC `sincronizar_modelos`, só admin). Fora da janela de 24 h desde a última mensagem do
  cliente (`atendimentos.ultima_msg_cliente_em`), o painel só permite `enviar_modelo`. O envio usa
  `type: template` com as variáveis do corpo. Modelos com mídia no cabeçalho, botões com variável ou
  variáveis nomeadas ficam com `suportado = false`.
- **Varredura** (`pg_cron`, a cada minuto): reenvia pendentes > 30 s, expira pendentes > 1 h,
  marca como erro envios travados > 5 min (sem reenviar) e limpa órfãos e o diário.

### Arquivos principais
- `sql/schema.sql`: tabelas, triggers, RPCs, grants, RLS, Realtime. **Reexecutável** e preserva dados.
- `sql/integracao.sql`: `fn_avisar_backend`, trigger de envio e agendamentos do pg_cron.
- `sql/seed.sql`: dados de teste de UMA empresa (apaga os dados dessa empresa; nunca rode em cliente real).
- `backend/webhook.js`: núcleo (`processarRequisicao`, `varrerMensagens`); `api/webhook.js` = Vercel; `server.js` = Fastify.
- `js/app.js` (painel), `js/pausas.js`, `js/anotacoes.js`, `js/alertas.js`, `js/notificacoes.js`, `js/login.js`, `js/auth.js`, `js/realtime.js`, `js/modal-atendimento.js`, `js/supabase-client.js`, `js/agenda.js` + `js/config/agenda.js` (agenda e assistente), `js/config/painel.js` (janela de Configurações) + `js/config/comum.js` (padrão de salvar e erros).
- `docs/INTEGRACAO-AGENDA.md`: contrato da agenda para a TI do hospital (caixa de saída `agenda_eventos`, `externo_id`, troca por IA).

---

## Regras de segurança (não quebre)

1. **Isolamento por empresa:** toda tabela de negócio tem `empresa_id`, com FKs compostas
   `(id, empresa_id)`. O front nunca escolhe a empresa: o trigger `fn_forcar_empresa` define pela sessão.
2. **Atendimentos só mudam por RPC** `SECURITY DEFINER` (`criar_atendimento`, `assumir_atendimento`,
   `transferir_atendimento`, `encerrar_atendimento`, `reabrir_atendimento`, `marcar_como_lido`).
   O front tem apenas `select` em `atendimentos`.
3. **Mensagens:** o front só insere `(atendimento_id, conteudo)`. O trigger
   `fn_mensagem_antes_inserir` define remetente, status e horário quando `current_user = 'authenticated'`.
   Esse trigger **não pode** ser `SECURITY DEFINER`, senão `current_user` muda e a proteção some.
4. **Grants por coluna** e `anon` sem acesso a nada. Todo objeto novo: revogue tudo e conceda o mínimo.
5. **Funções internas (`fn_*`) ficam no schema `privado`**, fora da API do PostgREST. Função nova
   chamada pelo front vai em `public` (RPC); auxiliar de política/trigger vai em `privado`, com EXECUTE
   só se a política precisar. Os testes falham se aparecer `fn_*` no `public` ou FK sem índice.
6. **Sem auto-cadastro:** contas só nascem de convite. Empresa cliente nova: `privado.fn_criar_empresa_cliente(nome, email)`
   (só o dono do banco executa; devolve o convite do 1º admin). **Token da Meta no Vault** (`canais_segredos.token_vault_id`);
   o backend lê por `public.token_canal`, executável só pelo `service_role`.
7. Tabelas só do backend (`canais_segredos`, `status_orfaos`, `webhook_registros`): RLS ligada,
   **sem políticas e sem grants** para `authenticated`. O aviso "RLS sem política" do Supabase é proposital.
8. `service_role` **somente** na Vercel. Nunca no front, nunca em arquivo.
9. A CSP fica em `index.html` e `dashboard.html`. Ao trocar o projeto Supabase, atualize `connect-src`.
10. Todo conteúdo exibido passa por `escaparHtml`.

---

## Acesso nas sessões do Claude Code (nuvem)

O ambiente **`ligazap-whatsapp`** guarda credenciais que o proxy injeta sozinho. Você nunca vê
o valor: mande `Authorization: Bearer proxy-injected`.
- `api.supabase.com`: token de acesso pessoal restrito ao projeto. Rodar SQL:
  ```bash
  python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "select 1" | \
  curl -s -X POST https://api.supabase.com/v1/projects/lcrypjoyqcjriplgoawh/database/query \
    -H "Authorization: Bearer proxy-injected" -H "Content-Type: application/json" --data-binary @-
  ```
- `api.vercel.com`: token da Vercel (projeto `whatsapp`, time `team_g4YEccO1omaxy8wPjzaMzI35`).
- Hosts liberados: o Supabase do projeto, `whatsapp-ligazap.vercel.app`, `graph.facebook.com`, CDNs do front.
- **Token da Meta** (System User, permanente): fica no **Vault**. Para chamar a Graph API,
  leia com `select public.token_canal('<canal>')` **dentro do mesmo script** e use direto, sem imprimir.
- **Segredos nunca aparecem na saída.** Para copiar um segredo entre serviços (por exemplo, Vault →
  variável da Vercel), passe o valor por dentro de um script, sem `print`.
- **Peça confirmação ao usuário antes** de qualquer comando que apague ou altere dados no Supabase,
  mude a proteção da Vercel ou mude configuração na Meta. Leituras não precisam de confirmação.

---

## Fluxo de trabalho

### Início de sessão automático
`.claude/hooks/session-start.sh` (registrado em `.claude/settings.json`) roda ao abrir cada sessão na nuvem:
instala as dependências do backend, sobe o Postgres local de testes (exporta `PGHOST`/`PGPORT`/`PGUSER`)
e **confere os vínculos**: GitHub `ligazap/whatsapp`, Supabase `lcrypjoyqcjriplgoawh`, Vercel `whatsapp`
(último deploy) e `/health` do backend. O resumo aparece no contexto da sessão. Se algo vier com ⚠️,
avise o usuário antes de seguir (credencial expirada, host bloqueado, deploy com erro).

### Testes (rode antes de todo commit que mexa no código)
```bash
tests/sql/run.sh                 # banco: 368 de segurança + 467 de integração (Postgres local do hook)
cd backend && npm test           # webhook + conector: 96 testes, com Supabase falso e Meta simulada
```
O CI (`ci-pages.yml`) roda os dois conjuntos a cada push e só publica o front se passarem. O job `contrato-ligasystem`
roda o teste de contrato da API do LigaSystem (`ligazap/agendamento`) com este `backend/conector.js`; não trava a publicação.
**Mudou classes do Tailwind no HTML/JS?** Rode `npm run css` e versione `css/tailwind.css`: o CI confere
se o arquivo está em dia. O `tailwind.css` vem depois do `style.css` (a mesma ordem do antigo CDN).

### Mudou o banco?
> Ordem obrigatória ao aplicar: **`schema.sql` e depois `integracao.sql`**. O `schema.sql` revoga
> os privilégios de todas as funções e o `integracao.sql` devolve os de `sincronizar_modelos`.

1. Edite `sql/schema.sql` (ou `integracao.sql`), mantendo-o **idempotente**: `if not exists`,
   `create or replace`, `add column if not exists`.
2. Acrescente testes em `tests/sql/10_rls_test.sql` ou `20_integracao_test.sql`. Os stubs do
   Supabase, Vault, pg_net e pg_cron ficam em `tests/sql/00_supabase_stub.sql`.
3. Rode os testes. **Quem aplica em produção é o CI:** ao mesclar na `main` uma mudança em `sql/schema.sql` ou
   `sql/integracao.sql`, o job `banco` (`scripts/aplicar-banco.sh`) aplica os dois, nessa ordem, no projeto
   `lcrypjoyqcjriplgoawh` e confere RLS, grants de anon e funções `fn_*`; só depois o front é publicado. O token fica no
   segredo `SUPABASE_ACCESS_TOKEN` do repositório (sem ele, o job só avisa). Para reaplicar: Actions → "Testes e
   publicação" → Run workflow. A mescla do PR é a confirmação do usuário. O backend (Vercel) publica ao mesmo tempo:
   mudança que o backend novo exige no banco deve ser compatível com o banco antigo por alguns minutos.
4. Rode `get_advisors` (security e performance) se o conector do Supabase estiver disponível.

### Mudou o backend?
Push na `main` → a Vercel publica sozinha. Confira com `GET /health` e pelo diário (`webhook_registros`).

### Notas no Obsidian
O cofre do Obsidian do usuário é o **repositório privado `ligazap/obsidian-cofre`** (sincronizado pelo plugin Obsidian Git;
anexe à sessão com `add_repo` e siga o `CLAUDE.md` dele).
Ao fim de cada etapa, atualize `Projetos/LigaZap/Roteiro.md`, `Pendências.md` e `Decisões.md` lá (leia antes
e preserve o que o usuário editou). Nunca grave segredos nem dados de pacientes no cofre.

### Commits
Mensagens em português, assunto curto no imperativo e corpo explicando o porquê. Atualize o
`README.md` quando o passo a passo de configuração mudar.

---

## Diagnóstico (onde olhar quando algo não funciona)

```sql
-- O que chegou ao backend (Meta, banco, varredura) e por que algo foi recusado. Guarda 7 dias.
select recebido_em, origem, http_status, detalhe from webhook_registros order by id desc limit 20;
-- Mensagens com erro de envio (o motivo também aparece no ⚠ do painel)
select conteudo, status_leitura, erro_detalhe, enviado_em from mensagens
where remetente_tipo = 'atendente' order by enviado_em desc limit 10;
-- Respostas HTTP das chamadas do banco ao backend (pg_net)
select status_code, content, created from net._http_response order by created desc limit 10;
-- Agendamentos e execuções
select jobname, schedule, active from cron.job;
```

### Armadilhas já encontradas
- **Vercel Deployment Protection** ligada na produção = a Meta e o banco recebem um redirecionamento para o
  login, e nada chega. Deve ficar desligada (ou só para Preview).
- **WABA sem o app inscrito:** a Meta não envia webhooks. Confira com
  `GET /{WABA_ID}/subscribed_apps`; inscreva com `POST` no mesmo endpoint. A chave "Assinar webhooks" do painel faz o mesmo.
- **Erro 130497** ("restricted from messaging users in this country"): número de fora do Brasil (por exemplo,
  o de teste +1 555) enviando para usuário brasileiro. Use número brasileiro.
- **Número da empresa não manda mensagem para si mesmo** (erro 100 "Invalid parameter"). Para testar, o
  cliente precisa ser outro número.
- **Token temporário da Meta** expira em cerca de 1 a 24 h. Produção usa o token permanente de System User.
- `SUPABASE_WEBHOOK_SECRET` na Vercel **tem que ser igual** ao segredo `ligazap_webhook_secret` do Vault.
- Janela de 24 h: fora dela, a Meta só aceita **template aprovado**.

---

## Estado atual e próximos passos

- ✅ Etapas A (banco multiempresa, RLS, RPCs, convites), B (tempo real, presença, CSP, deploy) e
  C (integração pg_net/pg_cron/Vault, varredura, testes do webhook) concluídas.
- ✅ Produção configurada: número brasileiro conectado, app inscrito, canal "WhatsApp Principal"
  apontando para `1543979222121419`, token permanente gravado.
- ⏳ **Teste ponta a ponta pendente:** falta um segundo número de WhatsApp para fazer o papel de cliente.
- ⏳ Meta: adicionar **forma de pagamento** (necessária para a empresa iniciar conversas) e fazer a
  **verificação da empresa**.
- ⏳ Recomendado: girar o token permanente da Meta (foi colado no chat) e gravá-lo em Configurações → Canais.
- ✅ Etapa D, parte 1: modelos de mensagem (templates), janela de 24 h no painel e erros da Meta
  em português; diário guarda o conteúdo de `account_update`.
- ✅ Etapa D, parte 2: respostas rápidas ("/" no campo e lista no painel), notas internas,
  saudação automática ao assumir (`empresas.saudacao_automatica`), protocolo e cronômetro
  (`atendimentos.assumido_em`), janela de Configurações (respostas, equipe, saudação).
- 🧭 Referência de UX: o IZ.chat (estrutura e fluxos parecidos com o WhatsApp), com identidade
  visual própria do LigaZap. Nunca use prints com dados reais de pacientes como dado de teste.
- ⏳ O número +55 84 93300-5713 foi **descartado** pelo usuário; um chip novo será comprado.
  Até lá, o que depende da Meta (envio real, sincronizar modelos) fica pendente.
- ✅ Etapa D, parte 3: visual novo inspirado no IZ.chat. Tema claro (padrão) e escuro (botão 🌙,
  `data-tema` no `<html>`, `js/tema-inicial.js`), perfil do atendente com pausa no topo da lista, grupos
  recolhíveis (Em atendimento, Em espera com tempo de espera, Com outros atendentes, Encerrados),
  avatar nas mensagens, seletor de emojis (`js/emojis.js`), histórico do contato e painel direito com
  cronômetro, Variáveis, Anotações e Mensagens predefinidas.
- ✅ Etapa D, parte 4: menu "•••" nos cartões, linha do tempo (duração, TME via
  `atendimentos.primeiro_atendimento_em`, filtros), edição de contato em janela, etiquetas
  (`etiquetas`, `contato_etiquetas`), menu do atendente (alertas sonoros, editar nome, equipes com
  chave liga/desliga em `usuario_departamentos.recebendo` via RPC `definir_recebimento_equipe`).
- ✅ Etapa D, parte 5: "Iniciar conversa" no estilo IZ.chat: equipe, canal, indicador Customer Care
  (janela de 24 h via RPC `janela_contato`), tipos Serviço/Autenticação/Utilidade/Marketing e cartões
  de modelo com pesquisa, ordenação, variáveis e prévia.
- 🧭 Para reproduzir o IZ.chat: preferir vídeo curto de tela + roteiro das regras + manual; nunca
  copiar código/marca deles nem usar dados reais de pacientes.
- ✅ Etapa D, parte 6: fila de espera com posição atualizada (`processar_fila_espera`, pg_cron a cada
  minuto + na hora em que o cliente escreve; `empresas.fila_mensagem` com {{posicao}} e
  `fila_intervalo_min`), tabulação obrigatória quando há motivos (`motivos` tipo encerramento,
  `encerrar_atendimento(id, motivo)`), pausas com motivo (`definir_pausa`, `usuarios.pausa_*`).
  Os motivos reais da Liga ficam só no banco (repositório público).
- ✅ Etapa D, parte 7: Variáveis com botão copiar (Protocolo sem "#", Telefone no formato DDD+número
  sem 55, ex. 84933005713, e campos personalizados `campos_personalizados` + `atendimentos.variaveis`
  via RPC `definir_variavel`); horário de atendimento da empresa com ajuste por equipe
  (`fn_em_expediente`, fuso America/Fortaleza) e mensagem automática fora do expediente
  (`fn_avisar_fora_expediente`, no máximo 1 a cada 12 h por ticket; suspende o aviso de posição).
- ✅ Etapa D, parte 8: Transferir com abas Agentes/Equipes, pesquisa, disponibilidade (inclusive motivo
  da pausa), aviso "Equipe não possui agentes online" e motivo no histórico
  (`transferir_atendimento(id, equipe, agente, motivo)`).
- ✅ Etapa D, parte 9: responder com citação (`mensagens.resposta_a`, só do mesmo atendimento; saída com
  `context.message_id`, entrada lê `context.id` da Meta) e "Ler mais…" em mensagens longas.
- ✅ Etapa D, parte 10: avaliação NPS ao encerrar (`empresas.nps_*`, `motivos.pesquisa_nps` — a Liga não
  envia em "Atendimento Expirado" nem "Sem Resposta do Ativo"); a nota 0–10 respondida em até 24 h é
  gravada no atendimento encerrado pelo backend (`registrarRespostaNps`), sem abrir conversa nova.
- ✅ Etapa D, parte 11: mídias. Bucket privado `midias` (Storage, `<empresa>/<atendimento>/<arquivo>`,
  políticas em `integracao.sql`: ler = vê o atendimento, enviar = pode responder). Envio pelo clipe, **colando
  (Ctrl+V)** ou arrastando, com prévia e legenda; gravação de áudio (OGG/Opus ou MP4; WebM não é aceito pela
  Meta, então o Chrome mostra aviso); balões com imagem/áudio/vídeo/documento por link temporário; Galeria do
  contato. O backend baixa as mídias recebidas para o bucket e envia as nossas por link assinado (1 h).
  `js/midias.js`. Trigger valida o caminho (`fn_uuid_ou_nulo`) e define `tipo` pelo mime.
- ✅ Etapa D, parte 12: módulo Contatos (ícone de pessoas na barra lateral, `js/contatos.js`): filtros Em
  atendimento, Em espera, Recentes (30 dias), Todos e por grupo; pesquisa; novo contato; ficha com dados,
  etiquetas, grupos, contatos vinculados e últimos atendimentos; conversar abre o ticket em andamento ou
  inicia um novo. Tabelas `grupos_contatos` (gestores criam), `grupo_contato_membros` e `contato_vinculos`
  (um registro por par, menor id primeiro). "Editar contato" no painel abre a mesma ficha.
- ✅ Etapa D, parte 13: perfil do agente (`usuarios.codinome`, o nome que o cliente vê, e `usuarios.ramal`,
  editáveis em "Editar perfil"); o codinome substitui {{atendente}} na saudação e nas respostas rápidas.
  `empresas.assinar_mensagens` (aba Automáticas, padrão desligado): o backend põe "*Codinome:*" na primeira
  linha dos textos e legendas enviados (não assina automáticas nem modelos). Respostas rápidas em grupos
  (`respostas_rapidas.grupo`), agrupadas no painel, nas Configurações e com o grupo nas sugestões do "/".
- ✅ Etapa D, parte 14: Relatórios (ícone de gráfico, `js/relatorios.js`) pela RPC `relatorio_atendimentos(início,
  fim, equipe, atendente)` (`SECURITY DEFINER`, fuso da empresa, até 1 ano; atendente só vê os próprios
  atendimentos). Indicadores (volume, encerrados, TME, TMA, NPS, mensagens), gráficos por dia, por hora,
  motivos e NPS, tabelas por atendente e equipe, exportação CSV (";" e BOM para o Excel).
- ✅ Visual estilo WhatsApp Web (seção final do `css/style.css`): paleta verde-azulada, lista em linhas, balões com
  rabinho e sem avatar, fundo com padrão próprio (não o do WhatsApp), filtro "Tudo / Não lidas", conversas fixadas
  (até 3, `localStorage` `ligazap.fixadas`). Ícone `img/ligazap.svg` (balão circular coral com a cruz da Liga).
- ✅ Funções do WhatsApp (`js/conversa-extras.js`): reações (RPC `reagir_mensagem` → backend `type: reaction`;
  as do cliente gravam `mensagens.reacao_cliente` sem criar mensagem), ticks azuis ao abrir a conversa
  (`marcar_como_lido` → backend `status: read`, `atendimentos.lido_wa_id`) e "digitando…" (RPC
  `sinalizar_digitando`, 1 a cada 20 s) se `empresas.confirmar_leitura`; menu da mensagem (responder, reagir,
  copiar); cartões de localização e contato (`mensagens.dados`); figurinhas; áudio 1x/1,5x/2x; busca na conversa.
- ✅ Mensagens agendadas (`js/agendamentos.js`): RPCs `criar_agendamento` (1 contato; vários só gestor, até 500,
  até 90 dias; texto ou modelo, `{{nome}}` = primeiro nome) e `cancelar_agendamento`; tabelas `agendamentos` e
  `agendamento_destinos` (leitura: quem agendou e gestores; escrita só por RPC); pg_cron `ligazap-agendamentos`
  chama `privado.fn_processar_agendamentos` a cada minuto (texto só com a janela de 24 h aberta → senão
  "ignorado"; abre atendimento ativo com quem agendou se não houver um aberto). Botão 🕓 no chat, ficha do contato,
  Contatos (aceita grupo) e menu do atendente → "Mensagens agendadas".
- ✅ Lote 2 do WhatsApp: encaminhar (até 5 conversas próprias com janela aberta; mídia copiada no Storage para a
  pasta do destino; `mensagens.encaminhada`), favoritas (`mensagens_favoritas`, cada um vê as suas) e "Dados da
  mensagem" (`mensagens.entregue_em`/`lida_em`, gravados pelo backend a partir dos status da Meta).
- ✅ Lista como no IZ.chat: ticks na prévia
  (`atendimentos.ultima_remetente`/`ultima_status`/`ultima_mensagem_id`, mantidos por trigger, inclusive quando a Meta
  muda o status), conversa sobe ao topo na hora do envio e notificação na área de trabalho (`js/notificacoes.js`,
  ligada no menu do atendente).
- ✅ Painel direito no estilo IZ.chat (cabeçalho, Galeria, Anotações com contador, notas fixadas, Variáveis, Mensagens
  predefinidas) e Anotações 2.0 (`js/anotacoes.js`): do contato (`anotacoes.contato_id`, a empresa lê; escreve quem vê
  o ticket; edita/apaga o autor ou gestor), tipos info/importante/pendência, fixar, concluir, editar e lembrete
  (`lembrete_em`; alerta para o autor via `js/alertas.js`, checado a cada 30 s).
- ✅ Pausas editáveis (`js/pausas.js`, Configurações → Pausas): `motivos` tipo pausa com `duracao_max_min`,
  `horario_inicio`/`horario_fim` (checados em `definir_pausa`, fuso da empresa); histórico `pausas_registro` (só pela
  RPC; cada um vê o seu, gestor vê todos); alertas ao iniciar, 5 min antes do fim e ao estourar (repete a cada 5 min);
  gestores veem "⏸ em pausa" na lista, monitor com quem excedeu e o histórico do dia, e recebem alerta.
- ✅ Escala de pausas por atendente (`pausas_escala`: usuário, pausa, horário, duração opcional, dias; gestores montam,
  a equipe lê). Com escala, `definir_pausa` só deixa iniciar de 10 min antes até o fim do horário da pessoa e usa a
  duração dela como limite. Na hora marcada, alerta no MEIO da tela (`mostrarAlertaCentral` em `js/alertas.js`, som a
  cada 8 s até responder; "Iniciar pausa agora" ou "Lembrar em 5 min"); pausa estourada também abre o alerta central.
  Configurações → Pausas mostra a linha do tempo do dia e marca em vermelho quem da mesma equipe pararia junto.
  Botão ✎ "Editar contato" no topo do chat, entre transferir e encerrar.
- ✅ Etapa 0 (base comercial): cadastro só por convite (`LIGAZAP_SO_CONVITE`), `fn_criar_empresa_cliente` para o
  fornecedor, token da Meta no Vault (migração automática do legado), presença em `presencas` (fora do Realtime;
  o painel lê a cada minuto), eventos de `atendimentos` só de prévia/contadores aplicados sem nova consulta,
  índice `atendimentos (empresa_id, criado_em)`, README atualizado.
- 🧭 Decisões do usuário (dez/2026): licença mista (detalhes depois); conversas simultâneas sem limite; encerrar
  sozinho após **10 min sem resposta do cliente**, enviando a mensagem de encerramento por inatividade; **menu de
  boas-vindas** sim; anotações visíveis à empresa toda (vinculadas ao paciente); **feriados** com sugestões de
  Natal/RN; IA, cobrança, opt-out em massa e plano do Supabase ficam para depois.
- **Roteiro (mapeado a partir da estrutura do IZ.chat, ordem de prioridade):**
  13. Acabamento técnico: planos e cobrança.
- ✅ Acabamento técnico, parte 1: funções `fn_*` no schema `privado` (fora da API), índices em todas as FKs
  e Tailwind gerado estaticamente (sem o CDN de desenvolvimento; CSP sem `cdn.tailwindcss.com`).
- ✅ Acabamento técnico, parte 2: Configurações completas (`js/config-cadastros.js`). Usuários (admin): função,
  acesso ativo/desativado (não pode em si mesmo) e convites pendentes com revogar. Equipes: admin cria, renomeia,
  muda cor e apaga; admin e supervisor escolhem os membros. Canais (admin): nome, número, Phone number ID, WABA
  (`canais.waba_id_meta`), situação, apagar (só sem atendimentos) e **troca do token** pela RPC
  `definir_token_canal`; a RPC `situacao_tokens_canais` diz só se há token e quando mudou (nunca o valor).
- ✅ LGPD: RPCs `exportar_dados_contato` e `anonimizar_contato` (só admin; anonimizar exige atendimentos
  encerrados), exclusão de contato registrada (trigger em `contatos`), `registros_lgpd` (só admin lê; ninguém
  grava pelo painel), fila `midias_remover` (sem acesso do painel) esvaziada pela varredura do backend,
  prazo de guarda `empresas.retencao_dias` (30 a 3650 dias; pg_cron `ligazap-prazo-guarda` às 05:41 UTC limpa
  texto e arquivos de atendimentos encerrados e mantém números para relatórios). Aba Configurações → Privacidade.
  Fora do escopo por enquanto: outros canais (Instagram, Telegram etc.) e ligações.
- ✅ Etapa 1 (Configurações otimizadas): seções novas em `js/config/` baixadas sob demanda (`empresa.js`, `feriados.js`,
  `historico.js`) e cada seção só carrega quando aberta; `alteracoes.js` = padrão único de salvar (blocos `[data-salvavel]`,
  aviso "Alterações não salvas", confirmação ao trocar de seção ou fechar; `fecharModal` respeita `el.antesDeFechar`) e busca
  no menu. Empresa: nome e `fuso` (só fusos do Brasil, constraint `empresas_fuso_brasil`). Feriados (`feriados`: data,
  nome, `anual`; só admin grava, todos leem): com horário configurado, feriado = fora do expediente (`privado.fn_feriado`
  em `fn_em_expediente`) e o aviso usa `empresas.mensagem_feriado` com {{feriado}} (senão a de fora do expediente).
  Sugestões de Natal/RN calculadas no front (Páscoa) para o admin conferir; pontos facultativos vêm desmarcados.
  Histórico `config_registros` (trigger `privado.fn_registrar_config` nas tabelas de configuração; só registra ações com
  `auth.uid()`; só admin lê; ninguém grava; 1 ano, limpo em `fn_aplicar_prazo_guarda`); troca de token registra só "novo token".
- ✅ Etapa 2 (Agendamentos 2.0): `agendamentos.repetir` (nao/diario/dias_uteis/semanal/mensal) até `repetir_ate` (máx. 1 ano);
  cada envio da série é um agendamento próprio (`serie_id`, `ocorrencia`), criado por `privado.fn_agendar_proxima` quando o
  anterior termina (mensal ancorado no 1º envio; dias úteis pulam fim de semana e feriados; cancelar o próximo encerra a série).
  `por_minuto` (1–200) = ritmo do lote por rodada do pg_cron. Arquivo anexo (`midia_*`) em `<empresa>/agendamentos/<uuid>/`
  (políticas do Storage em `integracao.sql`; leitura por `privado.fn_pode_ver_midia_agendada`); o mesmo arquivo serve a
  várias mensagens, então a fila `midias_remover` só recebe o caminho quando ninguém mais usa. RPC `editar_agendamento`
  (mesmos parâmetros + id; só antes de o envio começar; troca os contatos) e validação comum em
  `privado.fn_validar_agendamento`. Importação de contatos por CSV no front (`js/agendamentos-csv.js`: ";" ou ",", com ou sem
  cabeçalho, acha contato existente com ou sem o 9 e cadastra os novos).
- ✅ Etapa 3 (Automações, Configurações → Automações, `js/config/automacoes.js`): encerramento por inatividade
  (`empresas.inatividade_min`/`_mensagem`/`_motivo_id`; `privado.fn_encerrar_inativos`: ativo + última mensagem da equipe há
  N min; NPS só se o motivo pedir), menu de boas-vindas (`empresas.menu_ativo`/`menu_mensagem`, tabela `menu_opcoes` gravada só
  pela RPC `salvar_menu_opcoes`; `privado.fn_processar_menu` no trigger da mensagem do cliente: conversa nova na fila geral e no
  expediente → menu; aceita número ou nome; 2 repetições e depois fica na fila geral; `atendimentos.menu_status`), distribuição
  automática (`empresas.distribuicao_automatica`; `privado.fn_distribuir`: online há < 3 min em `presencas`, `status_online`,
  membro com `recebendo`; menos conversas ativas primeiro; só no expediente) e alerta de demora para gestores
  (`empresas.alerta_espera_min`, `js/demora.js`, só o nome do paciente). pg_cron `ligazap-automacoes` (a cada minuto) chama
  `privado.fn_automacoes`.
- ✅ Painel do fornecedor (`fornecedor.html` + `js/fornecedor.js`; atalho no menu do atendente só para fornecedor): lista
  privada `privado.fornecedores` (só o dono do banco grava) e registro `privado.fornecedor_registros` (fora da API). RPCs
  `fornecedor_eu`, `fornecedor_empresas` (cadastro + números agregados, nunca conversas), `fornecedor_criar_empresa`
  (usa `fn_criar_empresa_cliente` + plano), `fornecedor_atualizar_empresa` (nome, plano, suspender/reativar; não suspende
  a própria empresa), `fornecedor_convite_admin` (14 dias) e `fornecedor_registros`; todas checam `privado.fn_exigir_fornecedor`.
  Página nova = incluir no `cp` do `ci-pages.yml` e no `content` do `tailwind.config.cjs`.
- ✅ Licença mista (valor fixo por empresa + valor por atendente): catálogo `planos` (nome, `valor_base`, `valor_atendente`,
  `ativo`; RLS sem políticas, só pelas RPCs `fornecedor_planos`/`fornecedor_salvar_plano`), `empresas.plano_id`, `licencas`
  (nulo = sem limite) e `licenca_ate`. Valor mensal = base + por atendente × licenças (sem limite: usuários ativos),
  `privado.fn_valor_mensal`. Cada usuário ativo usa 1 licença: trigger `trg_usuarios_licenca` barra ativar conta/reativar
  usuário além do contratado e `criar_convite` conta ativos + convites pendentes. `fornecedor_criar_empresa(nome, email,
  plano_id, licencas)` e `fornecedor_atualizar_empresa(id, nome, plano_id, licencas, licenca_ate, ativa)` (não reduz abaixo do
  uso). O admin do cliente vê plano, uso e valor em Configurações → Usuários (RPC `minha_licenca`). Cobrança/boletos: depois.
- ✅ Revisão geral (dez/2026): 34 RPCs do painel conferem o login; nenhuma tabela sem RLS, nada para `anon`, sem
  `fn_*` no public, políticas com `(select …)`, sem índice duplicado (checado também em produção). Reforços: permissões
  padrão de objetos futuros fechadas no `schema.sql` (`alter default privileges for role postgres … revoke`) e o backend só
  manda o token da Meta para domínios da Meta ao baixar mídia (`urlDaMeta`) e confere o tamanho real (16 MB).
- ✅ Tela de entrada por empresa (`js/marcas.js`): textos da tela de login por chave (`index.html?empresa=liga`, lembrada no
  navegador em `ligazap.marca`; sem chave = marca "padrao" neutra). Só `textContent`. Convites levam `&empresa=`: o fornecedor
  escolhe a tela de entrada; o convite da equipe usa a marca de quem gerou. **Telas no banco** (dez/2026): `privado.marcas_login`
  (fora da API; chave, `empresa_id` opcional, `dados` jsonb, `ativa`), gravada pelo Painel do fornecedor → Telas de entrada (RPCs
  `fornecedor_marcas`/`fornecedor_salvar_marca`/`fornecedor_apagar_marca`; `privado.fn_marca_limpa` guarda só os campos conhecidos,
  sem caracteres de controle e com tamanho máximo). O login lê por `GET /api/marca?chave=` no backend (RPC `marca_publica`, só
  service_role; `connect-src` do `index.html` inclui o backend). **Atualização imediata** (dez/2026): `/api/marca` responde com
  `Cache-Control: no-cache` + ETag (sha256 do corpo) e 304 quando nada mudou; o login desenha na hora com o cache `ligazap.marca.dados`,
  revalida em segundo plano e reaplica se mudou (chave nova sem cache espera até 2,5 s). `&previa=1` (dentro do iframe do fornecedor)
  não lê o banco nem lembra a marca: recebe o rascunho por `postMessage` (`ligazap-marca`, mesma origem, só da janela pai) a cada tecla.
  Campos: organização, títulos, `boasVindas`, `suporte` (bloco some se vazio), `rodape` e `logo` (data URL PNG/JPEG/WebP, sem SVG,
  ≤ 150 mil caracteres, validada em `fn_marca_limpa` e em `logoValida`; o painel reduz para até 400×120 px).
  **Ícone do fornecedor** discreto em todo login (`#btn-acesso-fornecedor`): liga o modo `?destino=fornecedor` (faixa "Painel do
  fornecedor"); depois do login, `paginaDestino` só aceita a lista fechada `DESTINOS` de `js/auth.js` (sem redirecionamento aberto);
  `exigirSessao(destino)` devolve ao login com o destino. **Painel do fornecedor reformulado** (`fornecedor.html` + `js/fornecedor.js`):
  indicadores, abas Empresas/Telas de entrada/Planos/Registro com contadores, busca e filtro de situação (ativa/vencendo/vencida/
  suspensa), janela "Gerenciar" (uso, contrato, tela de entrada, convite, suspender com confirmação, **excluir empresa**: RPC
  `fornecedor_excluir_empresa(id, nome digitado)` só para empresa já suspensa, nunca a própria nem com fornecedor dentro; apaga tudo
  pelas FKs em cascata, as contas em `auth.users`, os segredos do Vault e põe os arquivos do bucket `midias` na fila `midias_remover`;
  durante a cascata `ligazap.excluindo_empresa` faz `fn_registrar_lgpd` e `fn_atendimento_sinal` não gravarem nada) e editor de tela com prévia ao
  vivo (computador/celular), alterações não salvas e Ctrl+S. Campo vazio = texto da "padrao". `MARCAS` embutidas (padrao, liga) valem quando o banco
  não tem a chave ou o backend não responde. Guia de venda e implantação: `docs/manual/IMPLANTACAO.md`.
- ✅ Opt-out (`contatos.opt_out_em`/`opt_out_origem`): mensagem inteira "SAIR"/"PARAR"/"STOP"/"descadastrar"/"não quero receber"
  (sem acento/pontuação; "CANCELAR" fica de fora porque costuma ser "cancelar a consulta") marca o contato, responde com
  `empresas.optout_mensagem` e registra em `registros_lgpd` (`opt_out`/`opt_in`); "VOLTAR" desfaz (`privado.fn_processar_optout`,
  no trigger da mensagem do cliente, antes do menu). Agendamentos pulam quem saiu ("ignorado") e a pesquisa NPS não vai.
  Gestor marca/desmarca na ficha do contato (RPC `definir_opt_out`). Conversas iniciadas pelo paciente seguem normais.
- ✅ Painel de supervisão para TV (`supervisao.html` + `js/supervisao.js`, menu do atendente só para gestores): RPC
  `painel_supervisao()` (gestor) com fila por equipe (quantidade, maior espera, protocolos), em atendimento, esperando
  resposta, números de hoje no fuso da empresa e situação de cada atendente; nunca nome ou texto de paciente. Atualiza a cada 15 s.
- ✅ Configurações, lote de melhorias (dez/2026):
  1. **Primeiros passos** (`js/config/primeiros-passos.js`): checklist de 11 itens (inclui as pausas) com atalho para cada seção; as Configurações
     do admin abrem nele enquanto a empresa não estiver pronta.
  2. **Pacotes prontos e backup** (`js/config/pacotes.js`, RPCs `exportar_configuracao`/`importar_configuracao`, só admin):
     importar só ACRESCENTA (on conflict do nothing por nome; menu só se não houver); textos da empresa só mudam se vierem.
     Exportação sem contatos, conversas, usuários, arquivos ou token.
  3/4. **Prévia e variáveis** (`js/config/textos.js`): chips "inserir {{x}}", aviso de variável desconhecida/obrigatória e
     balão "como o paciente recebe" nos textos automáticos e nas respostas rápidas.
  7. **Respostas por equipe e com anexo**: `respostas_rapidas.departamento_id` (nula = todas) e `midia_*` em
     `<empresa>/respostas/<uuid>/` (trigger `fn_resposta_antes_gravar`; Storage: lê a empresa, envia quem gerencia respostas).
     No chat, o arquivo é copiado para a pasta da conversa e enviado após confirmação.
  8. **Saúde do número**: RPC `verificar_canal` → backend `verificarCanal` grava `canais.meta_*` (qualidade, limite, nome,
     situação, erro); também roda na sincronização de hora em hora.
  9. **Criar modelos** (Configurações → Modelos de mensagem): RPC `pedir_modelo` valida (nome técnico, {{n}} em sequência,
     exemplo por variável, não começa/termina em variável) e grava `modelos_pedidos`; o backend (`criarModeloNaMeta`) envia à
     Meta e sincroniza. Erro da Meta usa `error_user_msg`. RPCs de backend ficam no `integracao.sql`.
  11. **Perfis de permissão** (`perfis_acesso`, `usuarios.perfil_acesso_id`, RPCs `definir_perfil_acesso`/`minhas_permissoes`):
     permissões extras para atendentes (`ver_todas_filas`, `relatorios_empresa`, `agendar_em_massa`, `gerenciar_contatos`,
     `gerenciar_respostas`, `painel_supervisao`), conferidas no banco por `privado.fn_tem_permissao` (gestor tem todas).
- ✅ Diálogo de confirmação no estilo do WhatsApp Web: `confirmar(texto, {ok, perigo})` em `js/utils.js` (Promise; título =
  primeira parte antes de "\n\n"; Esc cancela, Enter confirma). **Não use `confirm()` nativo.** `fecharModal` aceita
  `antesDeFechar` assíncrono e `podeSair` (alterações não salvas) devolve `true` ou uma Promise.
- ✅ Alertas de pausa com o LigaZap fechado (Web Push + aplicativo instalável): `sw.js` e `manifest.webmanifest` na raiz (entram
  no `cp` do CI), `js/push.js` (chave VAPID **pública**), menu do atendente → "Alertas de pausa com o LigaZap fechado" e "Instalar
  o LigaZap no computador". Tabelas `push_inscricoes` (cada um vê as suas; só pelas RPCs `salvar_inscricao_push`/
  `remover_inscricao_push`) e `push_enviados` (sem acesso do painel). pg_cron `ligazap-push-pausas` (a cada minuto, só se
  `privado.fn_ha_alertas_pausa()`) → backend `push_pausas` → RPC `reservar_alertas_pausa` (só `service_role`; escala na hora,
  5 min antes do fim e estouro a cada 5 min, sem repetir) → `web-push`. Chave privada só na Vercel (`VAPID_PRIVATE_KEY`).
  Precisa do navegador aberto em segundo plano; a notificação do sistema usa o som do Windows. Com o site aberto, a pausa
  tem som próprio (`tocarAlertaPausa`, alertas com `som: 'pausa'`).
- ✅ Ícones de cor única: os emojis coloridos da interface viraram ícones de traço do conjunto `ICONES` (`js/utils.js`).
  No meio do texto use `ic(nome, 'ic-tom' | 'ic-so')` (1 em, cor do texto; `ic-tom` = verde-azulado do LigaZap) e, no HTML,
  `<span data-icone="nome" data-icone-classe="ic"></span>`. **Não use emoji como ícone.** Ficam como emoji só os
  conteúdos de mensagem (reações, seletor de emojis, textos enviados ao paciente) e o ícone verde do WhatsApp. Os rótulos de
  mídia gravados nas mensagens ("📷 Imagem" etc.) são dados: na lista aparecem como ícone por `comIconeDeMidia`.
- ✅ Iniciar conversa **só com modelo aprovado** (sem texto livre): o modal tem só as categorias Autenticação/Utilidade/
  Marketing e `criar_atendimento` recusa chamada sem `p_modelo_id` (`p_mensagem` ficou só por compatibilidade).
- ✅ Cartões da lista sem data: no canto vai o horário (HH:MM) da última mensagem; o tempo de espera (fila) fica no rodapé; equipe com a cor dela
  (`departamentos.cor_identificacao`), selo do WhatsApp no avatar e barra de destaque à esquerda (selecionada/não lida).
- ✅ Revisão de textos (dez/2026): ortografia, regência e coerência da interface e das mensagens de erro do banco
  ("equipe" no lugar de "departamento" na interface; "automaticamente" no lugar de "sozinho").
- ✅ Agendamentos **só com modelo aprovado** (sem texto livre nem arquivo, para não arriscar o número): `privado.fn_validar_agendamento`
  recusa sem `p_modelo_id` ou com arquivo; ritmo de 1 a 60 por minuto (padrão 20; os antigos podiam ir a 200). Os agendamentos
  de texto já existentes continuam sendo enviados pelo pg_cron (testes usam `teste.agendar_legado`). O painel mostra aviso em
  modelos de marketing e "Boas práticas" contra restrição do número.
- ✅ Aviso da janela de 24 h no padrão do WhatsApp (amarelo-claro, link para o modelo) e campo de mensagem sem o bug de altura
  0 px (`autoAjustarAltura` ignora campo escondido; rascunho some com a janela fechada). Mensagens predefinidas no painel com
  chips por grupo e lista com rolagem própria. Ficha do contato com rodapé em duas partes (LGPD à esquerda, ações à direita).
- ✅ Anonimização (LGPD) encerra os atendimentos em andamento (sem mensagem ao paciente) e cancela envios agendados;
  `contatos.anonimizado_em` + trava em `privado.fn_atendimento_status` impedem reabrir, assumir ou transferir atendimento
  de contato anonimizado. `perguntar(texto, {valor, exigir})` em `js/utils.js` substitui o `prompt()` nativo (variáveis e
  "digite ANONIMIZAR").
- ✅ Mensagens automáticas novas: `empresas.mensagem_transferencia` (ao mudar equipe/atendente, com {{equipe}}) e
  `empresas.mensagem_encerramento` (ao finalizar, antes do NPS; não sai na inatividade); {{protocolo}} também na saudação.
  Envio comum por `privado.fn_enviar_automatica` (só com a janela de 24 h aberta).
- ✅ Pacotes prontos com Aplicar/Remover: RPCs `aplicar_pacote(chave, nome, config)` / `remover_pacote(chave, config)` /
  `pacotes_aplicados()` (só admin) e tabela `pacotes_aplicados` (sem acesso direto; guarda ids criados e textos antes/depois).
  Remover apaga o que o pacote criou; equipes com atendimentos e motivos já usados ficam (motivos desativados); textos voltam ao
  anterior se ninguém os editou. Pacote aplicado antes do registro é reconhecido pelas respostas iguais e removido por nome.
  Núcleo da importação em `privado.fn_importar_configuracao` (devolve contagem e ids). Pacotes têm feriados nacionais fixos.
- ✅ Aviso de alta demanda (Configurações → Mensagens automáticas): `empresas.alta_demanda_limite` (2–500, nulo = desligado) e
  `alta_demanda_mensagem` ({{fila}} = pessoas na fila da equipe); `privado.fn_avisar_alta_demanda`, chamada no fim de
  `processar_fila_espera` (cliente escreve + pg_cron), avisa cada atendimento uma vez (`atendimentos.alta_demanda_avisada_em`),
  só no expediente e com a janela aberta.
- ✅ Foto do usuário (menu do atendente → Editar perfil): reduzida no navegador para 160 px JPEG (`fotoQuadrada` em `js/utils.js`)
  e salva em `usuarios.avatar_url` como data URL (constraint `usuarios_avatar_check`: só data:image jpeg/png/webp, até 60 mil
  caracteres; sem Storage público). `conteudoAvatar(nome, url)` mostra foto ou iniciais (perfil, transferência, monitor de pausas).
  O paciente não vê essa foto: no WhatsApp ele vê a foto do número da empresa (definida na Meta).
- ✅ Tela inicial nova (sem conversa aberta, `#chat-vazio`): logo, saudação com o nome, números do momento (comigo, em espera,
  não lidas, clicáveis), dica do próximo passo e atalhos (iniciar conversa, agendadas, contatos, Ctrl K). Atualiza em `renderizarLista`.
- ✅ `definir_pausa` aceita escala que cruza a meia-noite (plantão noturno): compara data e hora completas de hoje e de ontem.
- ✅ Perfil do número no WhatsApp (Configurações → Canais → "Perfil no WhatsApp"): foto, recado (139), descrição (512), endereço,
  e-mail, até 2 sites e categoria. RPCs `ler_perfil_whatsapp`/`salvar_perfil_whatsapp` (só admin, em `integracao.sql`) →
  backend `perfil_canal` (`perfilDoCanal`): foto pela API de upload retomável do app (`META_APP_ID`, padrão o id do app Ligazap)
  → `profile_picture_handle` → `POST /{phone_number_id}/whatsapp_business_profile`; depois lê e grava `canais.meta_perfil`
  (+ `meta_perfil_em`, `meta_perfil_erro`, que usa o `error_user_msg` da Meta). Pedido com a foto (data URL ≤ ~2 MB, 640 px) em
  `canais_perfil_pedidos` (só o backend lê; apagado após o envio). O nome exibido só muda pela Meta.
- ✅ Topo do perfil do atendente: nome da empresa inteiro (até 2 linhas) + ramal; a função fica na dica e no cabeçalho do menu.
- ✅ Aviso de pausa com o som da LigaZap (`som/pausa.mp3`, enviado pelo usuário; `tocarAlertaPausa` toca o MP3 e cai no toque
  sintetizado se o navegador bloquear). Alerta da escala só com "Iniciar pausa agora" e "Postergar 5 min" (sem limite); **dispensar**
  a pausa do dia é só de gestor (RPC `dispensar_pausa(escala, dispensar)`, tabela `pausas_dispensas`; botão em Configurações → Pausas
  → escala). Pausa dispensada não alerta no painel nem pelo push.
- ✅ Lembretes (aba com ícone de despertador, `js/lembretes.js`): tabela `lembretes` (cada um vê os seus; `usuario_id` padrão =
  quem está logado; empresa forçada), urgência normal/alta/urgente (selo com bandeira), paciente opcional, concluir/adiar/editar.
  Na hora: alerta central com o som da pausa + notificação; com o LigaZap fechado, push (entra em `reservar_alertas_pausa`, tag
  `lembrete`, chave muda ao adiar). Contador na barra lateral e "Tarefas de hoje" na tela inicial.
- ✅ Transcrição de ligações (aba com microfone, dez/2026, para o CallWe): **sem captura de tela** (nada de `getDisplayMedia`), só a
  entrada de áudio permitida no navegador (microfone/headset ou "Mixagem estéreo"/cabo virtual que receba o som da chamada).
  `js/transcricao.js` (tela, sessão da ligação em `sessionStorage`, salvar) + dois motores com a mesma interface
  (`iniciar/pausar/parar`, callbacks `aoEstado/aoParcial/aoFinal/aoFalha`): `js/transcricao-fala.js` = Web Speech API pt-BR
  contínua com parciais, reinício automático no `onend`, espera crescente em erro de rede, vigia de sessão presa e parcial
  consolidado ao cair (no Chrome o áudio vai ao serviço do Google, e a tela avisa); `js/transcricao-local.js` = Whisper via
  `js/transcricao-worker.js` + `js/captura-worklet.js` (privado; texto a cada pausa; reamostra se o navegador não abrir 16 kHz).
  4 erros de rede seguidos, serviço bloqueado ou navegador sem `SpeechRecognition` → troca para o local na mesma ligação, com
  marco na transcrição. Entrada de áudio escolhível e "captar o som do computador" (desliga o cancelamento de eco).
  "Salvar no atendimento" grava em `anotacoes` (partes de até 2000 caracteres; só as falas novas desde o último salvamento).
  Áudios do WhatsApp continuam no Whisper (chave `ligazap.transcricao`, RPC `salvar_transcricao` em `mensagens.transcricao`).
  Neste ambiente de testes o huggingface.co é bloqueado.
- ✅ Agenda de consultas e assistente virtual **gratuito, por regras** (para o hospital): `especialidades` (com `orientacoes`),
  `convenios`, `profissionais` (+ `profissional_convenios`; nenhum = aceita todos), `agenda_grade` (dia 0–6, início, fim,
  duração; fuso da empresa), `agenda_bloqueios` (sem profissional = todos) e `consultas` (status agendada/confirmada/cancelada/
  realizada/faltou; origem assistente/equipe/integracao; `externo_id`; índice único contra horário duplo). Horários livres =
  grade − feriados − bloqueios − consultas ativas (`privado.fn_agenda_livres`). RPCs do painel: `agenda_horarios_livres`,
  `marcar_consulta`, `cancelar_consulta`, `definir_status_consulta`, `remarcar_consulta`, `simular_assistente`. O assistente
  (`empresas.assistente_*`, só admin liga) roda no trigger da mensagem do cliente depois do opt-out e antes do menu:
  `privado.fn_processar_assistente` → `privado.fn_assistente_passo` (máquina de estados em `assistente_sessoes.estado`; **é o
  ponto de troca por IA paga**); "atendente"/3 erros → `assistente_departamento_id`; `atendimentos.assistente_status`
  (conversando/concluido/transferido/expirado; "conversando" fica fora da fila e no grupo "Com o assistente virtual");
  expira por `fn_expirar_assistente` em `fn_automacoes`. Caixa de saída `agenda_eventos` (sem acesso do painel; a
  integração lê com service_role e marca `processado_em`). Aba Agenda (`js/agenda.js`), botão "Marcar consulta" no chat e
  Configurações → Agenda e assistente (`js/config/agenda.js`, com simulador). Contrato: `docs/INTEGRACAO-AGENDA.md`.
- ✅ Assistente, fase 1 (dez/2026, tudo por regras e gratuito): aceite da LGPD (`empresas.assistente_lgpd`, `_privacidade_url`;
  `contatos.consentimento_lgpd_em` + `registros_lgpd` ação `consentimento`; o pedido original segue depois do aceite), triagem de
  emergência em toda mensagem (`privado.fn_assistente_emergencia`: SAMU 192 / CVV 188, transferência urgente para
  `assistente_urgente_departamento_id`, `atendimentos.prioridade = 2` no topo da fila e da distribuição), frases soltas
  (`privado.fn_assistente_entender`: intenção, especialidade por nome/`especialidades.sinonimos`, convênio, profissional, dia e
  período), base de conhecimento (`assistente_conhecimento`, gestores gravam; só responde com o texto cadastrado), exames
  (`especialidades.tipo`) e preparo, "para quem é" (`consultas.para_outra_pessoa`), CPF opcional (`empresas.assistente_exigir_cpf`,
  `privado.fn_cpf_valido`/`fn_mascarar_cpf`; mensagem do paciente regravada mascarada; `consultas.paciente_cpf` apagado por
  `trg_consultas_limpar_cpf` quando a consulta termina) e resumo para a equipe (`atendimentos.assistente_resumo`, faixa no topo do
  chat, selo URGENTE na lista). `fn_processar_assistente(atendimento, texto, mensagem_id)`.
- ✅ Assistente, fase 2 (dez/2026): **botões e listas do WhatsApp** (`empresas.botoes_interativos`, padrão ligado). Mensagens
  automáticas gravadas pelo banco com opções "*N* - texto" / "_0 - …_" ganham `mensagens.dados.interativo` no trigger antes de inserir
  (`privado.fn_interativo` + `fn_dados_interativo`; só quando `current_user` não é authenticated/anon/service_role): até 3 opções curtas
  = botões, até 10 = lista; `ref` = 8 primeiros caracteres do id da mensagem. O backend (`montarInterativo`) manda `type: interactive`
  com ids `op:<ref>|<n>` e, se a Meta recusar, reenvia como texto. Toque chega em `dados.resposta_id` (`dadosEstruturados`) e
  `privado.fn_resposta_interativa` vira o número só se for a última mensagem com botões. **Lembrete na véspera** (`empresas.lembrete_ativo`,
  `lembrete_hora`, `lembrete_modelo_id`, `lembrete_variaveis`): `privado.fn_enviar_lembretes_consulta` em `fn_automacoes` envia modelo
  com `dados.botoes_payload` (`lembrete:<acao>:<consulta>`, pelo texto do botão) e marca `consultas.lembrete_enviado_em`; a conversa
  do lembrete nasce encerrada. Resposta: `privado.fn_processar_lembrete` (com o assistente, etapa "consulta"; sem ele, confirma ou passa
  à equipe com resumo). `pedir_modelo(..., p_botoes)` cria modelos com respostas rápidas (`modelos_pedidos.botoes`). **PG 17:** coluna
  nova em `consultas` exige incluir o nome na lista do bloco "Postgres 17" do schema.sql (derruba e recria as funções com o tipo da linha).
- ✅ Assistente, fase 3 (dez/2026): **modo solicitação** (`empresas.assistente_modo` agenda/solicitacao). No modo solicitação o assistente
  pula profissional e horário e pergunta o período (etapa `preferencia`: manhã/tarde/qualquer ou um dia) e, depois de quem/nome/nascimento/
  CPF, grava em `solicitacoes_agendamento` (status pendente/agendada/recusada/cancelada; `codigo` = protocolo; a empresa lê, ninguém grava
  pelo painel; CPF apagado ao sair de pendente por `trg_solicitacoes_limpar_cpf`) e encerra a conversa. No modo agenda, sem profissional ou
  horário livre vira pedido com `motivo = 'sem_horario'` se `empresas.assistente_pedido_sem_horario` (padrão ligado; remarcação continua
  indo para a equipe). Equipe: aba Agenda → **Pedidos** → RPCs `atender_solicitacao(id, profissional, inicio, obs)` (marca por
  `fn_agenda_marcar`, origem equipe; avisa pela conversa do pedido com `fn_enviar_automatica` só com a janela de 24 h aberta, devolve
  `avisado`) e `recusar_solicitacao(id, motivo)`. "Minhas consultas" avisa dos pedidos em análise. LGPD: entra em `exportar_dados_contato`
  e `anonimizar_contato`; respondidos somem após 1 ano (`fn_aplicar_prazo_guarda`). **Métricas**: `assistente_eventos` (tipo + detalhe curto,
  nunca texto do paciente; sem acesso do painel; 2 anos) gravados por `privado.fn_assistente_evento` em `fn_processar_assistente` (inicio,
  agendou/remarcou/confirmou/cancelou/solicitou/concluiu pelo resumo, transferiu/urgente pelo motivo sem códigos, nao_entendeu pela etapa),
  `fn_expirar_assistente`, lembretes (enviado e resposta). RPC `metricas_assistente(inicio, fim)` (gestor ou `relatorios_empresa`) →
  Relatórios, seção "Assistente virtual" (também no CSV).
- ✅ Assistente, fase 4 (dez/2026): **conector de API sem código** (`backend/conector.js`, Configurações → Integração da agenda,
  `js/config/integracao.js`). `integracoes_api` (1 por empresa, RLS sem políticas; RPCs `ler_integracao`/`salvar_integracao`/
  `definir_segredo_integracao` só admin; segredo no Vault, lido só por `segredo_integracao` com service_role) com URL https, auth
  (bearer/header/basic/nenhuma) e `operacoes` em JSON (`metodo`, `caminho`, `query`, `corpo`, `lista`, `campos`; `{{param}}`,
  `{{x|mapa}}`, `a||b`, caminhos com ponto). Saída: `agenda_eventos` criados depois de `ativado_em` → criar/remarcar/cancelar/
  atualizarStatus (ids de lá via `externo_id` em especialidades/convênios/profissionais; falha = 2^n min, até 10 tentativas,
  segura os eventos seguintes da mesma consulta) e `enviarPedido`. Entrada: `integracao_aplicar_catalogo` (liga por externo_id ou
  nome, desativa o que sumiu) e `integracao_aplicar_ocupados` (bloqueios `origem = 'integracao'`). pg_cron `ligazap-integracoes`
  só chama o backend se `privado.fn_ha_integracao_pendente()`; `testar_integracao`/`sincronizar_integracao` no `integracao.sql`.
  Backend recusa http, IP interno (DNS resolvido antes), redirecionamento, > 1 MB; diário `integracao_registros` (30 dias) sem
  corpo nem dados do paciente. Contrato: `docs/INTEGRACAO-AGENDA.md` seção 4A.
- ✅ Conector: **eventos de entrada do sistema do hospital** (dez/2026). `POST /api/webhook?empresa=<id>` com
  `X-LigaSystem-Signature` (HMAC-SHA256 de `t.corpo`, 5 min) → `receberEventoAgenda` (backend) → RPC `receber_evento_agenda`
  (service_role): `data.mensagem_whatsapp` vira mensagem automática (`fn_enviar_automatica`) na conversa do contato achado pelo
  telefone (+55, com e sem o 9) só com a janela de 24 h aberta; opt-out, sem contato ou janela fechada só registram; `event_id`
  deduplica. Segredo por empresa no Vault (`integracoes_api.eventos_vault_id`; RPCs `definir_segredo_eventos_agenda` admin e
  `segredo_eventos_agenda` service_role). Registro `integracao_eventos_recebidos` (sem telefone nem texto; RLS sem políticas;
  30 dias). Tela: bloco "Eventos do sistema do hospital" em Integração da agenda. Contrato: `docs/INTEGRACAO-AGENDA.md` seção 4B.
  Lembrete do dia (`appointment.same_day_reminder`): `p_dados` (id, protocolo, início) → `integracao_lembretes_dia`; a resposta 1/2
  é tratada no gatilho de mensagens por `privado.fn_processar_lembrete_dia` (confirma/cancela a consulta ligada pelo `externo_id`, senão equipe).
  Avisos com resposta livre (`discharge.followup_needed`, `callback.unreachable`, `appointment.companion_reminder`): o backend
  (`AVISOS` em `webhook.js`) manda tipo, id e resumo sem dados do paciente → `integracao_avisos`; a primeira resposta em 48 h vai
  para a equipe com o resumo (`privado.fn_processar_aviso_agenda`, depois do lembrete do dia no gatilho de mensagens).
- ✅ Conector: **remarcação em um aviso só** (dez/2026). Com `remarcarAgendamento` configurada, o `cancelada` da consulta antiga
  (o que tem um `remarcada` com `dados.anterior_id` = ela) é marcado processado sem envio; `anterior_externo_id` é lido de
  `consultas` na hora do envio e o `remarcada` espera enquanto a antiga tem evento pendente. Sem a operação, nada muda.
- ✅ Conector: **grade da agenda externa** (dez/2026). Operação opcional `listarGrade` (lida junto com os cadastros, depois dos
  profissionais) → RPC `integracao_aplicar_grade(empresa, itens)` (só service_role): para profissionais com `externo_id`, troca a grade
  inteira pela de lá (`agenda_grade.origem = 'integracao'`); leitura com erro não mexe na grade. Políticas de `agenda_grade` só deixam o
  painel inserir/alterar/apagar `origem = 'equipe'`; Agenda e assistente mostra a grade de lá só para leitura. Usada pelo LigaSystem.
- ✅ Aviso de pausa fora da tela (dez/2026). **Aba minimizada:** `js/atencao.js` (título piscando "(!) …", faixa "Enquanto
  você estava em outra janela" ao voltar, `#btn-pausa` pulsando com `btn-atencao`/`pausa-alerta`, faixa fixa `#aviso-alertas`
  quando a permissão está bloqueada/não pedida ou o push está desligado; "Agora não" adia 8 h, mas bloqueado não some);
  `notificar(..., forcar)` usa `registration.showNotification` com `requireInteraction` e ignora o "off" das notificações de
  mensagens; o som da pausa toca mesmo com "Desativar sons de mensagens". Tags da notificação do painel = tags do push
  (`pausa-inicio`, `pausa-escala`, `pausa-fim`, `pausa-estouro`, `lembrete`), então uma substitui a outra. **Push:**
  candidatos num só lugar, `privado.fn_alertas_pausa_candidatos()` (+ pausa iniciada e pausa postergada), usado por
  `reservar_alertas_pausa` e `fn_ha_alertas_pausa`. "Postergar 5 min" grava em `pausas_adiamentos` (RPC
  `postergar_pausa`; cada um lê os seus). Supervisão: pausa conta como pausa mesmo offline, com `painel_fechado`/`alerta_externo`;
  o monitor de pausas do gestor marca "LigaZap fechado".
- ✅ **Alerta de pausa no computador** (dez/2026, substitui o utilitário PowerShell): `agente-pausa-ligazap/` = `LigaZap-Alerta-Pausa.exe`
  (C# 5 para o `csc.exe` do .NET Framework 4 do Windows; `build.cmd` no Windows, `build.sh`/`testes/rodar.sh` com Mono; regras de
  aviso em `RegrasPausa`, testadas). Bandeja + janela TopMost com som (WAV embutido) e FlashWindowEx; consulta a cada 20 s
  `GET /api/agente-pausa` (backend `processarAgentePausa`: confere `lzp_`+64 hex, sha256, RPC `agente_pausa_estado(hash, versao)` só
  `service_role`; 401 = revogado/vencido/usuário ou empresa inativa). Conta o tempo localmente corrigido pelo `agora` do servidor
  (funciona sem rede), espera crescente 20 s→2 min, config cifrada por DPAPI em `%APPDATA%\LigaZap\alerta-pausa.dat`, cópia em
  `%LOCALAPPDATA%\LigaZap\` e HKCU Run. Tabela `agentes_pausa` (só hash; painel lê as colunas sem `token_hash`, a própria pessoa ou
  gestor), RPCs `gerar_agente_pausa(nome)` (token aparece uma vez, até 5 por pessoa, 1 ano), `revogar_agente_pausa(id)` e
  `definir_alerta_pausa(aviso 0–30, repetir 0–15; 0 desliga)` em `empresas.alerta_pausa_aviso_min`/`_repetir_min`. `privado.fn_agente_online`
  (sinal < 2 min) suprime o Web Push da pausa e alimenta `painel_supervisao.alerta_desktop`. Painel: `js/agente-pausa.js` (menu do
  atendente → "Alerta de pausa no computador": baixar, gerar `ligazap-alerta.json`, lista e remover; `agenteAtivo()`), faixa em
  `js/atencao.js` (no Windows, sem o .exe ativo) e `definirAgentePausa` em `js/alertas.js` (com o .exe ativo, avisos de pausa sem
  som nem notificação). CI: job `agente` (windows-latest) compila e testa; `publicar` põe `agente/LigaZap-Alerta-Pausa.exe` e
  `agente/versao.json` (SHA-256) no site. Ao mudar o .exe, suba `Versao` em `src/AlertaPausa.cs`.
- ✅ Configurações reorganizadas (dez/2026, só front): a janela saiu do `app.js` para `js/config/painel.js` (abrir, trocar de
  seção, carregar sob demanda com `aria-busy`, permissões do menu e títulos de grupo escondidos quando vazios). Menu em 7 grupos:
  Empresa · Atendimento · Equipe e pessoas · Mensagens e automações · WhatsApp · Agenda · Segurança. `js/config/comum.js` = padrão
  de toda seção: `salvarEmpresa` (UPDATE em `empresas` com `.select('id')`; 0 linhas = barrado pela RLS → avisa em vez de dizer
  "salvo"), `avisarErro`/`mensagemErro` (códigos do Postgres em português), `comEspera`/`aoClicar`/`aoEnviar` (trava duplo clique),
  `vazio`, `intervaloValido`, `inteiroEntre`. Seções novas: `atendimento.js` (motivos e variáveis com ordem por setas, desativar
  como ação principal e apagar com aviso; etiquetas com troca de cor), `mensagens.js` e `horarios.js` (validam TUDO antes de
  gravar). Seção nova = item `.config-item[data-config]` + painel `[data-painel-config]` + carregador em `MODULOS` (painel.js) ou
  em `secoes` (app.js); `data-so-admin` no item = só administrador.
- ✅ **Pausa só pelo .exe** (dez/2026): o site não alerta mais a pausa (sem janela, som, título piscando nem Web Push de pausa;
  o push leva só lembretes; a faixa `#aviso-alertas` só aparece no Windows sem o .exe ativo). Aviso prévio
  `empresas.alerta_pausa_previa_min` (padrão 10, 0 = desligado; `definir_alerta_pausa(aviso, repetir, previa)`). Candidatos em
  `privado.fn_alertas_pausa_candidatos()` = prévia, horário da escala, adiado e lembrete, com `quando` e `escala_id` e textos formais
  ("Prezado(a) …"); início, fim e excedido são contados pelo .exe. Botões do .exe "Iniciar pausa agora"/"Adiar 5 min" →
  `POST /api/agente-pausa` {acao, escala_id} → RPC `agente_pausa_acao` (só service_role; núcleos `privado.fn_definir_pausa` e
  `privado.fn_postergar_pausa`; token validado por `privado.fn_agente_valido`). Gestor: RPC `controlar_pausa(usuario, 'estender'|'encerrar',
  minutos)` (grava `pausas_registro.ajustado_por_nome`/`encerrado_por_nome`; o estado do .exe traz `pausa_ajustada_por` e `pausa_encerrada`),
  botões no monitor "Equipe em pausa", edição de horário/duração na escala e selo do alerta no computador por pessoa. Exe 1.1.0: janela
  sem borda com degradê por tipo, contagem ao vivo, barra, borda pulsando no excedido e aviso no canto (`JanelaAviso`) para informações.
- ✅ **Pausa opcional por empresa** (dez/2026): `empresas.pausas_ativas` e `empresas.alertas_pausa_ativos` (padrão ligadas), RPC
  `definir_controles_pausa(pausas, alertas)` (gestor; nulo mantém; desligar as pausas encerra as em andamento com o nome do gestor).
  Pausas desligadas: `fn_definir_pausa` recusa entrar em pausa, o painel esconde o botão e o "em pausa"; a escala segue avisando pelo
  .exe (sem "Iniciar pausa agora"). Alertas desligados: `fn_alertas_pausa_candidatos` só devolve lembretes e `agente_pausa_estado`
  manda `em_pausa = false`. Configurações em duas seções: **Controles de Pausas** (`pausas`) e **Controles de Alertas** (`alertas`:
  tempos, cada aviso, instalação e alerta por pessoa), cada uma com Ativar/Desativar. Exe 1.2.0 lê `alertas_ativos`/`pausas_ativas`.
  Pausas desligadas: `agente_pausa_estado` manda a escala em `escala_adiar` (não em `escala_id`), então nenhuma versão oferece
  "Iniciar pausa agora"; textos da escala sem "inicie a pausa". Exe 1.3.0: botões padronizados ("Estou ciente", "Adiar 5 minutos";
  ação principal primeiro); `privado.fn_versao_antiga(versao, '1.3.1')` faz o estado pedir a atualização 1x por dia (tag lembrete);
  Controles de Alertas marca "versão antiga" por pessoa. Ao lançar versão nova do .exe, suba a mínima no SQL e em `js/pausas.js`.
- ✅ Correções (dez/2026): o painel não tinha grant em `agentes_pausa.usuario_id`, então a consulta do selo falhava e todos apareciam
  "sem alerta" (agora a coluna é liberada; a RLS já limita a si mesmo ou ao gestor). Avisos aceitam 0 (constraints 0–30 e 0–15):
  aviso antes do fim = 0 desliga, repetir = 0 mostra o excedido uma vez só (exe 1.3.1; versão mínima 1.3.1).
- ✅ Menu do atendente enxuto (dez/2026, só front + texto do aviso de atualização): o menu ficou com Editar perfil, **Minhas
  preferências**, Painel do fornecedor, Sair e Equipes (receber fila). Barra lateral ganhou atalhos para Mensagens agendadas
  (`#rail-agendadas`), Mensagens favoritas (`#rail-favoritas`) e Painel de supervisão (TV) (`#rail-supervisao`, só com
  `pode('painel_supervisao')`; ícone `tv`); Configurações agora aparece para todos. Seção nova **Minhas preferências**
  (grupo "Você", `data-todos` = visível para qualquer pessoa; padrão ao abrir para atendente): sons, notificações de mensagens,
  lembretes com o LigaZap fechado (push), alerta de pausa no computador (selo Ativo/Sem sinal/Não instalado) e instalar o
  aplicativo, com selo Ligado/Desligado (`marcarPreferencia` no app.js). "Adicionar contato / iniciar conversa" saiu (duplicava
  o botão + da lista). Textos que apontavam para "menu do atendente → Alerta de pausa" agora dizem Configurações → Minhas preferências.
- ✅ **Modo 100% gratuito** (dez/2026): `empresas.modo_sem_custo` (padrão **ligado**; Configurações → Custos da Meta, só admin).
  O banco recusa o que a Meta cobra: `privado.fn_exigir_envio_gratuito` em `fn_inserir_modelo` (marketing/autenticação sempre;
  utilidade com a janela de 24 h fechada, `fn_janela_aberta`), `fn_validar_agendamento` recusa marketing/autenticação,
  `fn_processar_agendamentos` marca "ignorado" e `fn_enviar_lembretes_consulta` pula quem tem a janela fechada (`fn_envio_cobrado`).
  O painel esconde/trava o que é pago (`js/empresa-atual.js`: `modoSemCusto`, `modelosPermitidos`). Testes ligam o modo como
  desligado no topo do `10_rls_test.sql`. **Situação do sistema** (RPC `situacao_sistema()`, admin; `js/config/situacao.js`, sem
  dados de pacientes). **Saída por inatividade** (`empresas.sessao_inatividade_min` 5–720 = 12 h, a Liga usa 720, nulo = desligado; `js/inatividade.js`,
  atividade compartilhada entre abas por `localStorage` `ligazap.atividade`, aviso 1 min antes, não sai com transcrição ativa).
  **Exportar conversa (PDF)** pela impressão do navegador (`js/exportar-conversa.js`, `#area-impressao`). Configurações no celular
  viram uma lista de seleção (`.config-nav-celular`). **Ajuda e Novidades** (`js/ajuda.js`, botão "?" da barra lateral): ao lançar algo
  visível, acrescente uma entrada no topo de `NOVIDADES` (versão nova = ponto no botão e abre 1x). Exe 1.3.2 (textos apontam para
  Minhas preferências; versão mínima 1.3.2). Manuais em `docs/manual/` e modelos LGPD em `docs/lgpd/` (para revisão jurídica).
- ✅ **4 funções** (dez/2026): enum `funcao_usuario` = admin, **gestor**, supervisor, atendente (na interface: Administrador, Gestor,
  Supervisor, **Operador**). Banco: `privado.fn_is_admin()` = admin; `privado.fn_pode_configurar()` = admin e gestor (39 políticas de
  configuração: equipes, motivos/pausas, variáveis, etiquetas, feriados, escala, agenda e base do assistente, `empresas_update`);
  `privado.fn_is_gestor()` = liderança (admin, gestor e supervisor: todas as filas, transferir/encerrar de outros, `controlar_pausa`,
  `dispensar_pausa`, opt-out, membros das equipes). `fn_tem_permissao`: quem configura tem tudo; supervisor tudo menos
  `gerenciar_respostas`. Trigger `privado.fn_empresas_proteger` (não pode ser SECURITY DEFINER): fora o admin, só muda as colunas
  de `empresas` da lista `v_livres` (textos e regras da operação). `definir_controles_pausa`/`definir_alerta_pausa`/`salvar_menu_opcoes`/
  `simular_assistente` = admin e gestor. Painel: `ehGestor()` = liderança, `podeConfigurar()` = admin e gestor; item de Configurações
  com `data-so-config` = só quem configura, sem atributo = liderança (Equipes, Controles de Pausas e de Alertas, em leitura para o
  supervisor), `data-so-admin` = só admin. Controles de Pausas com **Como começar** (`renderizarComoComecar`, 5 passos marcados) e a
  janela da escala cruza a meia-noite também no menu (`janelaEscala` olha ontem/hoje/amanhã). Primeiros passos com 11 itens.
- ✅ **Sons, horário exato e alerta fácil** (dez/2026): sons próprios por síntese em `som/` (`pausa.wav` sino, `lembrete.wav` marimba,
  `aviso.wav` bipes; o `pausa.mp3` antigo saiu) via `tocarAlerta(tipo)` em `js/utils.js` (`mostrarAlerta({som: 'pausa'|'lembrete'|'aviso'})`,
  `mostrarAlertaCentral({som})`; "Ouvir" em Minhas preferências); os mesmos WAV dentro do .exe (`Janelas.SomDoTipo`). Horário exato:
  `privado.fn_alertas_pausa_agenda(p_ate)` (fonte única, com `disparo`; `fn_alertas_pausa_candidatos()` = agenda(0)) e
  `agente_pausa_estado` manda `proximos` (15 min) que o exe 1.4.0 dispara no segundo certo (`Agenda.Vencidos`); lembretes do site e das
  anotações agendam `setTimeout` para o horário. Exe 1.4.0: download já configurado (`Embutida`, painel acrescenta a config no fim do
  .exe), instala-se sem ela e apaga o baixado; atualização automática por `agente/versao.json` + SHA-256 (`Atualizacao`) e troca de
  versão aberta por `trocar-versao.txt`. Versão mínima 1.4.0 (SQL e `VERSAO_ATUAL_AGENTE`). **Escala de pausas = liderança**
  (`pausas_escala` insert/update/delete com `fn_is_gestor`): o supervisor monta e edita a escala; cadastro, chaves e tempos dos
  avisos continuam com gestor/admin. Plano do produto de agendamento: `docs/PRODUTO-AGENDAMENTO.md`.
- ✅ **Volta para onde estava e rascunhos** (dez/2026, só front): `js/sessao-tela.js`. Ao atualizar, `restaurarTela()` (fim do `iniciar`
  em `app.js`) reabre a conversa, o módulo da barra lateral, o filtro Tudo/Não lidas e a seção das Configurações, guardados em
  `sessionStorage` `ligazap.tela` no `pagehide`/aba escondida. Rascunho por conversa em `localStorage` `ligazap.rascunhos` (por usuário,
  24 h, até 50; salvo ao digitar, ao inserir resposta rápida e ao trocar de conversa; apagado ao enviar; não aparece com a janela de 24 h
  fechada). `limparSessaoTela()` no logout e na saída por inatividade (depois disso nada mais é gravado). Atalhos da tela inicial
  "Em atendimento com você"/"Pacientes em espera" voltam o filtro para Tudo (`aplicarFiltroLista`) e abrem o grupo; a conversa aberta
  continua visível no filtro "Não lidas". Quadro "O que cada função faz" (Usuários e convites) com níveis 1–4 e listas conferidas no banco.
- ✅ **Supervisor configura o dia a dia** (dez/2026): respostas rápidas, etiquetas, motivos (encerramento e tipos de pausa), variáveis
  (`campos_personalizados`), equipes (`departamentos`) e os controles de pausas e de alertas (`definir_controles_pausa`,
  `definir_alerta_pausa`) passaram de `fn_pode_configurar` para `fn_is_gestor` (liderança). `fn_tem_permissao` = liderança tem todas
  (o supervisor ganhou `gerenciar_respostas`). Continuam só com gestor/admin: horários, feriados, mensagens automáticas, automações,
  agenda e assistente (`data-so-config`). Painel: os itens respostas/etiquetas/motivos/variáveis ficaram sem atributo (= liderança;
  respostas também pelo perfil); `inicializarPausas({ podeConfigurar: ehGestor })`; `pode()` = `ehGestor() || permissão do perfil`.

