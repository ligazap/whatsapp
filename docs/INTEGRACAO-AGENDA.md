# Integração da agenda do LigaZap com o sistema do hospital

Documento para a equipe de TI que vai ligar o LigaZap à agenda e ao banco de dados do hospital.
Descreve o que já existe, o contrato de dados e o caminho para trocar o assistente por regras
por um assistente com inteligência artificial (pago) mais tarde.

> Repositório público: este documento não tem nenhuma credencial. A chave `service_role`, os tokens da
> Meta e os segredos do Vault ficam só no ambiente de produção do hospital.

---

## 1. Como funciona hoje (versão gratuita)

```
Paciente (WhatsApp) ──► Meta ──► backend (/api/webhook) ──► mensagens
                                                              │ trigger
                                                              ▼
                                         privado.fn_processar_assistente
                                         └─ privado.fn_assistente_passo  (regras: menu numerado)
                                              ├─ lê a agenda: agenda_grade − bloqueios − feriados − consultas
                                              ├─ grava consultas  ──► agenda_eventos (caixa de saída)
                                              └─ responde (mensagens 'pendente' → backend → Meta)
```

- O **assistente virtual** responde quem escreve pela primeira vez (antes do menu de boas-vindas), 24 horas
  por dia: marcar, ver, confirmar, remarcar e cancelar consultas. Funciona **por regras**, sem custo de IA.
- "Atendente", "humano", três respostas não entendidas seguidas ou a opção "Falar com a equipe" passam a
  conversa para a equipe configurada (`empresas.assistente_departamento_id`) e o fluxo normal segue
  (fila, distribuição automática, menu).
- Enquanto o assistente conversa, o atendimento fica em `atendimentos.assistente_status = 'conversando'`
  (grupo "Com o assistente virtual" no painel, fora da fila). Depois: `concluido`, `transferido` ou `expirado`
  (sem resposta por `empresas.assistente_espera_min`).
- **Antes de qualquer dado pessoal**, o assistente pede o aceite da LGPD (uma vez por contato; fica em
  `contatos.consentimento_lgpd_em` e em `registros_lgpd`, ação `consentimento`). Sem aceite, vai para a equipe.
- **Triagem de emergência** em todas as mensagens: sinais de urgência médica recebem a orientação do SAMU 192
  (mais o texto de `empresas.assistente_emergencia`); sinais de risco à vida recebem o CVV 188. A conversa vai na
  hora para a equipe (`assistente_urgente_departamento_id`), com `atendimentos.prioridade = 2` (topo da fila).
- Entende **frases soltas** por regras ("quero um cardiologista amanhã de manhã"): especialidade (nome ou
  `especialidades.sinonimos`), convênio, profissional, dia e período. Responde dúvidas só com os textos da
  **base de conhecimento** (`assistente_conhecimento`) e o **preparo de exames** (`especialidades.orientacoes`).
- Agenda **consultas e exames** (`especialidades.tipo`), para o próprio paciente ou **outra pessoa**
  (`consultas.para_outra_pessoa`), com **CPF** opcional (`empresas.assistente_exigir_cpf`).
- As opções numeradas saem como **botões** (até 3) ou **lista** (até 10) do WhatsApp (`empresas.botoes_interativos`);
  o paciente também pode digitar o número. O toque só vale na última mensagem com botões.
- **Lembrete na véspera** (`empresas.lembrete_*`): no horário escolhido, um modelo aprovado com os botões
  Confirmar / Remarcar / Cancelar vai para as consultas do dia seguinte (uma vez: `consultas.lembrete_enviado_em`).
  A resposta segue com o assistente (confirma, remarca ou pede confirmação do cancelamento) ou vai para a equipe.
- **Modo solicitação** (`empresas.assistente_modo = 'solicitacao'`): quando a agenda real fica no sistema do hospital, o
  assistente não oferece horários; registra um **pedido** em `solicitacoes_agendamento` (especialidade, convênio, profissional
  preferido, dia e período, dados do paciente) e a equipe encaixa o horário pelo painel. No modo agenda, sem horário livre, o
  pedido também é registrado (`motivo = 'sem_horario'`). A consulta marcada a partir do pedido sai na caixa de saída como
  qualquer outra (`agendada`, origem `equipe`). A integração pode ler os pedidos pendentes com a `service_role`
  (`status = 'pendente'`); o CPF do pedido é apagado quando ele é respondido.
- Ao passar para a equipe, deixa um **resumo** em `atendimentos.assistente_resumo` (o painel mostra no topo do chat).
- A equipe usa a aba **Agenda** do painel e configura tudo em **Configurações → Agenda e assistente**
  (há um simulador que não envia nada ao WhatsApp).

Custo da versão gratuita: zero além do que já existe (Supabase, Vercel, Meta). As conversas iniciadas
pelo paciente e respondidas dentro de 24 h são de serviço na Meta.

---

## 2. Tabelas (schema `public`, Supabase)

Todas têm `empresa_id` e chaves estrangeiras compostas `(id, empresa_id)`: um hospital nunca enxerga
dados de outra empresa. O painel acessa com RLS; a integração usa a `service_role`, que ignora RLS,
**então todo comando da integração deve filtrar por `empresa_id`**.

| Tabela | Para quê | Quem grava hoje |
|---|---|---|
| `especialidades` | nome, `tipo` (`consulta` ou `exame`), `orientacoes` (vão na confirmação; nos exames, também o preparo), `sinonimos`, `ativo` | painel (gestores) |
| `assistente_conhecimento` | respostas prontas da base de conhecimento (`titulo`, `palavras`, `resposta`, `ativo`) | painel (gestores) |
| `convenios` | nome, `ativo`. Sem nenhum convênio, o assistente não pergunta | painel |
| `profissionais` | nome, `registro` (ex.: CRM), `especialidade_id`, `ativo` | painel |
| `profissional_convenios` | convênios aceitos; nenhum = aceita todos | painel |
| `agenda_grade` | `dia_semana` (0 = domingo), `hora_inicio`, `hora_fim`, `duracao_min`, no fuso `empresas.fuso` | painel |
| `agenda_bloqueios` | férias/congresso; `profissional_id` nulo = todos | painel |
| `feriados` | dias sem atendimento (já existia) | painel |
| `consultas` | a consulta: `inicio`/`fim` (timestamptz), `status`, `paciente_nome`, `paciente_nascimento`, `paciente_cpf` (11 dígitos), `para_outra_pessoa`, `convenio_id`, `origem`, **`externo_id`**, `codigo` | RPCs e assistente |
| `agenda_eventos` | **caixa de saída** para o hospital | só o banco |

Regras importantes de `consultas`:

- `status`: `agendada`, `confirmada`, `cancelada`, `realizada`, `faltou`.
- `origem`: `assistente` (WhatsApp), `equipe` (painel) ou `integracao` (sistema do hospital).
- Índice único `consultas_horario_ocupado (profissional_id, inicio)` para status `agendada`/`confirmada`:
  o banco recusa dois pacientes no mesmo horário, inclusive em cliques simultâneos.
- `externo_id` é único por empresa: guarde nele o identificador da consulta no sistema do hospital.

---

## 3. Três formas de integrar (escolha uma)

### A. O hospital continua com a agenda dele e o LigaZap é a "vitrine" (recomendado no começo)

1. **Hospital → LigaZap (cadastros e ocupação):** um job do hospital sincroniza especialidades,
   profissionais, grade e bloqueios, e grava como `consultas` (com `origem = 'integracao'` e `externo_id`)
   as consultas marcadas por outros canais (recepção, telefone, site). Assim o assistente só oferece
   horários realmente livres.
2. **LigaZap → Hospital (o que o paciente fez no WhatsApp):** o job lê `agenda_eventos` não processados,
   cria/cancela/remarca no sistema do hospital, grava o `externo_id` na consulta e marca o evento.

### B. A agenda do hospital é a única fonte

Substituir `privado.fn_agenda_livres` (horários livres) e `privado.fn_agenda_marcar` / `fn_agenda_cancelar`
por chamadas à API do hospital. Como o assistente roda dentro do banco, isso exige `pg_net` (assíncrono) ou
mover o assistente para o backend (seção 5). Indicado só se a agenda do hospital tiver API em tempo real.

### C. O LigaZap é a agenda

Usar só o LigaZap (abas Agenda e Configurações) e exportar para o sistema do hospital pela caixa de saída.

---

## 4. Contrato da caixa de saída (`agenda_eventos`)

Cada consulta marcada, cancelada, remarcada ou com status novo gera **um evento**:

| Coluna | Conteúdo |
|---|---|
| `id` | sequencial (`bigserial`); processe em ordem crescente |
| `tipo` | `agendada`, `cancelada`, `remarcada` ou `status` |
| `consulta_id` | id da consulta no LigaZap |
| `dados` | jsonb: `codigo`, `status`, `inicio`, `fim`, `profissional_id`, `especialidade_id`, `convenio_id`, `paciente_nome`, `paciente_nascimento`, `paciente_cpf`, `para_outra_pessoa`, `origem`, `externo_id`, `motivo`, `telefone` (DDI+número) e, na remarcação, `anterior_id`, `anterior_codigo` e `anterior_externo_id` |
| `processado_em` | nulo até a integração marcar |

Leitura e confirmação (com a `service_role`, no servidor do hospital, nunca no navegador):

```http
GET  /rest/v1/agenda_eventos?empresa_id=eq.<EMPRESA>&processado_em=is.null&order=id.asc&limit=100
PATCH /rest/v1/agenda_eventos?id=in.(<ids>)&empresa_id=eq.<EMPRESA>        {"processado_em": "now()"}
PATCH /rest/v1/consultas?id=eq.<CONSULTA>&empresa_id=eq.<EMPRESA>           {"externo_id": "<ID NO HOSPITAL>"}
```

- Processe de forma **idempotente** (o mesmo evento pode ser lido duas vezes se o job cair antes do PATCH):
  use `consulta_id` + `id` do evento como chave no lado do hospital.
- Um evento `remarcada` cancela a consulta antiga e cria a nova (há uma consulta nova com outro `id`).
- Frequência sugerida: a cada 1 minuto. Eventos processados podem ser apagados depois de 30 dias.

Gravação pela integração (horário ocupado por outro canal):

```http
POST /rest/v1/consultas
{ "empresa_id": "<EMPRESA>", "profissional_id": "...", "especialidade_id": "...", "inicio": "...", "fim": "...",
  "paciente_nome": "...", "origem": "integracao", "externo_id": "<ID NO HOSPITAL>", "status": "agendada" }
```

Use `Prefer: resolution=merge-duplicates` com `on_conflict=empresa_id,externo_id` para atualizar em vez de
duplicar. Um conflito no índice `consultas_horario_ocupado` (HTTP 409) significa que o paciente do WhatsApp
pegou aquele horário antes: decidir no hospital quem fica e cancelar o outro.

---

## 4A. Conector sem código (configurado pelo painel)

Alternativa ao job próprio da seção 4: o **LigaZap chama a API do hospital**. O admin configura em
⚙️ Configurações → **Integração da agenda**; o backend (Vercel) faz as chamadas. Use **um ou outro**: com o
conector ligado, não leia a caixa de saída por fora (os eventos seriam enviados duas vezes).

**Configuração** (tabela `integracoes_api`, uma por empresa, sem acesso direto do painel; RPCs `ler_integracao`,
`salvar_integracao`, `definir_segredo_integracao`, `testar_integracao`, `sincronizar_integracao`, só admin):

- URL base **https** e autenticação: `bearer` (Authorization: Bearer), `header` (cabeçalho próprio, ex. `X-Api-Key`),
  `basic` (usuário + senha) ou `nenhuma`. O segredo vai para o **Vault** e só o backend o lê (`segredo_integracao`,
  `service_role`). O histórico de configurações registra só "novo segredo".
- Operações em JSON. Cada uma: `metodo` (GET/POST/PUT/PATCH/DELETE), `caminho` (começa com `/`; sem `..`, `@` ou
  `://`), `query`, `corpo`, `lista` (caminho do array na resposta) e `campos` (destino → origem).

| Operação | Quando | Resposta usada |
|---|---|---|
| `criarAgendamento` | evento `agendada` | `campos.externo_id` (padrão `id||codigo`) vira `consultas.externo_id` |
| `remarcarAgendamento` | evento `remarcada` (sem ela: `cancelarAgendamento` da antiga + `criarAgendamento`). Com ela, o evento `cancelada` da consulta antiga **não é enviado** (um aviso só) e `anterior_externo_id` é o id atual da antiga, lido na hora do envio; a remarcação espera a antiga chegar ao hospital | idem |
| `cancelarAgendamento` | evento `cancelada` | — |
| `atualizarStatus` | evento `status` (confirmada, realizada, faltou) | — |
| `enviarPedido` | pedido de agendamento novo (`solicitacoes_agendamento`) | `externo_id` do pedido |
| `responderOferta` | o paciente respondeu "1" ou "2" a uma oferta de vaga recebida pelos eventos (`waitlist.slot_offered`, `appointment.earlier_slot_offered`, `standby.slot_available`). Parâmetros: `tipo` (`lista_espera`, `antecipacao`, `sobreaviso`), `id` da oferta, `resposta` (`aceitar`/`recusar`), `telefone` (+55…) e `slot_token` (sobreaviso) | `resultado` (`aceita`, `recusada`, `encerrada`, `indisponivel`, `nao_autorizado`, `nao_encontrada`; sem ele, 2xx = feito) e `mensagem_whatsapp`, que vai ao paciente. 4xx não se repete; os outros erros, até 5 vezes; esgotou, o paciente é avisado e a equipe assume (`integracao_ofertas`) |
| `pedidoConversa` | o paciente pediu na conversa algo que o sistema do hospital atende: o link do portal ("meus agendamentos", "meus dados", "portal"; depois de "mais de um paciente", o CPF), o código de indicação ("código de indicação ABC123", "cupom ABC123") respondeu à mensagem de falta (`appointment.no_show`) ou a um convite (`screening.invitation`, `patient.reactivation`, `task_force.invitation`, `lab.critical_followup`, `fit_in_request.declined`, `report.ready`). Parâmetros: `tipo` (`portal`, `indicacao`, `faltoso`), `telefone` (+55…), `cpf`, `codigo`, `texto` (a resposta à falta ou ao convite), `assunto` (`rastreamento`, `reativacao`, `mutirao`, `valor_critico`, `encaixe_recusado`, `laudo`) e `referencia` (o id do convite) | `resultado` (ex.: `enviado`, `varios_pacientes`, `nao_encontrado`, `registrada`, `codigo_invalido`, `ja_registrada`, `sem_atendimento`, `sem_falta`, `complementada`) e `mensagem_whatsapp`, que vai ao paciente. Sem resultado, 2xx = `feito`. 4xx não se repete; os outros erros, até 5 vezes; esgotou, o paciente é avisado e a equipe assume (`integracao_pedidos_conversa`, 30 dias; o CPF e o texto são apagados ao concluir) |
| `lerConfiguracao` | configuração automática: de hora em hora (e ao pedir "Sincronizar") o LigaZap lê as operações no sistema do hospital e substitui as salvas, conferidas pelas mesmas regras da tela. Operação que esta versão do LigaZap não conhece é ignorada; a URL base, a autenticação e o segredo nunca mudam por aqui | `{ operacoes: { … } }` (o mesmo formato do campo Operações). Com o LigaSystem: `GET /configuracao` |
| `listarEspecialidades` / `listarConvenios` / `listarProfissionais` | de hora em hora (se ligado) | `id`, `nome` (+ `tipo`; profissional: `especialidade_id` de lá e `registro`) |
| `listarGrade` (opcional) | junto com os cadastros | `profissional_id` de lá, `dia_semana` (0 = domingo), `hora_inicio`, `hora_fim`, `duracao_min` → a grade dos profissionais da integração passa a vir **só de lá** (`agenda_grade.origem = 'integracao'`, só leitura no painel) |
| `listarOcupados` | a cada 5 min, próximos N dias (se ligado) | `profissional_id` de lá, `inicio`, `fim` → bloqueios `origem = 'integracao'` |

**Linguagem de mapeamento:** `{{parametro}}` em caminho, query e corpo (no caminho o valor é codificado para URL);
`{{status|status}}` traduz pelo mapa `valores.status`; um valor que é só `{{x}}` vazio some do corpo. Em `campos`,
use ponto para descer (`"especialidade.codigo"`), `||` para alternativas e `|mapa` para traduzir.
Parâmetros dos eventos: os da seção 4, com `profissional_id`, `especialidade_id` e `convenio_id` **já trocados pelos
ids do hospital** (`externo_id` dos cadastros), mais `*_nome`, `data` e `hora` (fuso da empresa), `inicio_local`,
`fim_local` e `observacao`. Leitura de ocupados: `dataInicio`, `dataFim` (AAAA-MM-DD) e `inicio`, `fim` (ISO).

**Funcionamento:**
- pg_cron `ligazap-integracoes` (a cada minuto) chama o backend só quando há trabalho
  (`privado.fn_ha_integracao_pendente`). "Sincronizar agora" força uma rodada.
- Só eventos criados **depois de ligar** (`integracoes_api.ativado_em`) são enviados.
- Ordem por consulta: se um evento falha, os seguintes da mesma consulta esperam. Nova tentativa em 2, 4, 8…
  minutos (até 6 h), no máximo 10 vezes (`agenda_eventos.tentativas`, `erro`, `proxima_tentativa_em`).
- Cadastros: liga pelo `externo_id` (ou pelo mesmo nome, na primeira vez), cria o que falta e **desativa** o que
  sumiu (nunca apaga). Ocupados: a janela é refeita a cada leitura; desligar a opção apaga esses bloqueios.

**Segurança:** só https; recusa `localhost`, redes privadas, link-local, CGNAT e afins (o nome é resolvido antes);
não segue redirecionamento; tempo máximo de 3 a 20 s; resposta de até 1 MB. O diário `integracao_registros`
(30 dias) guarda só operação, HTTP, tempo e um resumo do erro com CPF mascarado; nunca corpo nem dados do paciente.
"Testar" mostra até 3 itens já mapeados e só os **nomes** dos campos recebidos.

---

## 4B. Eventos do sistema do hospital (webhook de entrada)

O caminho inverso do conector: o sistema de agenda avisa o LigaZap do que acontece lá (autorização pedida ao convênio,
comprovante, convite de mutirão, retorno a marcar…) com o texto pronto para o paciente. O LigaSystem já manda neste formato.

**Configurar (admin):** Configurações → Integração da agenda → *Eventos do sistema do hospital*: copie o endereço
(`https://whatsapp-ligazap.vercel.app/api/webhook?empresa=<id da empresa>`) e gere o segredo (mostrado uma vez só; fica no
Vault). Cadastre os dois no sistema do hospital (no LigaSystem: a assinatura de webhook da empresa, com `active = true`).

**Requisição:**
```
POST /api/webhook?empresa=<id>
Content-Type: application/json
X-LigaSystem-Signature: t=<unix>,v1=<hex de HMAC-SHA256(segredo, t + "." + corpo)>
{ "event_id": "…", "event_type": "appointment.authorization_requested", "data": {
    "paciente": { "telefone": "+5584999990001" }, "mensagem_whatsapp": "…" } }
```
- Assinatura conferida com o segredo da empresa, com até 5 minutos de diferença no `t`. Sem segredo, assinatura errada ou
  antiga → `401`. Sem `?empresa=` válido → `400`.
- O banco (RPC `receber_evento_agenda`, só `service_role`) decide e responde `200 { ok, resultado }`:
  `enviado` (mensagem automática na conversa com a **janela de 24 h aberta**), `janela_fechada` (texto livre fora da janela
  a Meta não aceita; no modo gratuito não sai modelo pago), `sem_contato` (telefone fora do Brasil ou sem contato), `opt_out`
  (o paciente pediu para sair), `sem_mensagem` (evento só informativo) ou `duplicado` (o mesmo `event_id` de novo).
- Erro do banco → `500`: o sistema do hospital tenta de novo, e o `event_id` evita mensagem repetida.
- Registro `integracao_eventos_recebidos` (30 dias) e diário `webhook_registros` (`origem = 'agenda-eventos'`) guardam só o
  tipo e o resultado, nunca telefone ou texto. A tela mostra o resumo de 7 dias.

**Lembrete do dia (`appointment.same_day_reminder`):** o LigaSystem manda, horas antes, só para quem ainda não confirmou, com
"Responda 1 para confirmar ou 2 se não puder vir". O backend repassa ao banco só `id`, `protocolo` e `inicio` do agendamento
(`p_dados`). Com a mensagem enviada, a conversa espera a resposta por 12 h (`integracao_lembretes_dia`, 30 dias):
- **Consulta ligada** (a consulta do LigaZap com `externo_id` = `id` do agendamento lá, do mesmo contato): `1` confirma e `2`
  cancela (motivo "Paciente avisou pelo lembrete do dia que não vem"). O evento `status`/`cancelada` vai ao sistema do
  hospital pelo conector (`atualizarStatus`/`cancelarAgendamento`), como qualquer mudança feita aqui.
- **Sem consulta ligada** (agendamento feito direto no sistema do hospital): o paciente recebe a confirmação de recebimento e a
  conversa vai para a equipe com o resumo e o protocolo, para registrar lá (no LigaSystem: confirmar, ou *Liberar vaga* na aba
  Lembrete do dia).
- Outras mensagens não mudam nada; cada lembrete vale para uma resposta. A tela mostra o resumo de 7 dias.

**Avisos com resposta livre** (`discharge.followup_needed` retorno pós-alta, `callback.unreachable` ligação sem sucesso,
`appointment.companion_reminder` acompanhante obrigatório): a mensagem do hospital pede uma resposta escrita. O backend repassa
ao banco só o tipo, o id e um **resumo** do assunto (procedimento, prazo, assunto do pedido; nunca nome ou telefone). Com a
mensagem enviada, a **primeira resposta do paciente em até 48 h** vai direto para a equipe (sem menu de boas-vindas nem
assistente), com o resumo na conversa e uma confirmação ao paciente ("A equipe do hospital continua com você por aqui")
(`integracao_avisos`, 30 dias). A equipe registra no sistema do hospital (abas Retorno pós-alta, Pedidos de ligação e
Acompanhante). Fora da janela de 24 h o aviso não sai (modo gratuito): resultado `janela_fechada`.

## 5. Trocar o assistente por regras por uma IA paga (depois)

O ponto de troca é **uma função**: `privado.fn_assistente_passo(empresa, contato, estado, texto, simular, atendimento)`.
Ela recebe o estado da conversa (jsonb) e o texto do paciente e devolve:

```json
{ "respostas": ["texto 1", "texto 2"], "acao": "continuar | encerrar | transferir", "estado": { ... } }
```

Caminho sugerido:

1. Criar no backend (Vercel) a rota `assistente` que chama o modelo de IA com **ferramentas** que espelham
   as RPCs já existentes: `agenda_horarios_livres`, `marcar_consulta`, `cancelar_consulta`, `remarcar_consulta`,
   "minhas consultas" e "transferir para a equipe". A IA conversa; quem grava continua sendo o banco
   (mesmas validações, mesmo índice contra horário duplo, mesma caixa de saída).
2. Em `privado.fn_processar_assistente`, quando a empresa tiver `assistente_modo = 'ia'` (coluna a criar),
   chamar o backend por `pg_net` (como já é feito no envio de mensagens) em vez de `fn_assistente_passo`.
   O backend grava as respostas em `mensagens` como hoje.
3. Manter as regras como **reserva**: se a IA falhar ou demorar, a conversa cai no fluxo por regras ou vai
   para a equipe.

Cuidados que valem para a versão com IA:

- **Política da Meta:** assistentes de IA de uso geral não são permitidos no WhatsApp Business; um assistente
  com tarefa definida (agendamento) e opção de falar com humano é aceito. Mantenha o "falar com atendente".
- **LGPD e saúde:** dados de saúde são sensíveis. Contrato de operador com o fornecedor de IA, sem uso dos
  dados para treino, região de processamento informada no relatório de impacto (RIPD) e mínimo de dados
  no prompt (nunca diagnóstico, prontuário ou resultados de exame).
- **Custo:** cobrado por uso (tokens) do fornecedor de IA, além das conversas da Meta.

---

## 6. LGPD (já implementado)

- `anonimizar_contato` cancela as consultas em aberto do contato e apaga nome, nascimento e CPF nas consultas.
- Aceite registrado antes de tratar dados (base legal: consentimento e tutela da saúde), com link opcional da política
  de privacidade (`empresas.assistente_privacidade_url`).
- **CPF minimizado:** validado, gravado só em `consultas.paciente_cpf`, mascarado (`***.456.789-**`) na conversa e no
  resumo, e apagado quando a consulta termina (realizada, faltou ou cancelada). Leia o CPF da caixa de saída logo que
  o evento chegar.
- A triagem de emergência **não faz diagnóstico**: só orienta procurar o SAMU/pronto-socorro ou o CVV e chama a equipe.
- `exportar_dados_contato` inclui as consultas.
- O painel só mostra consultas a quem é da empresa; atendentes veem a agenda toda (necessário para remarcar),
  e só gestores mudam cadastros. A `service_role` da integração fica só no servidor do hospital.

## 7. Próximos passos previstos

- ✅ Modo solicitação (pedido de horário para a equipe confirmar) e métricas do assistente.
- ✅ Conector de API sem código (seção 4A).
- Depois: consulta de horários livres em tempo real na API do hospital (forma B) e assistente com IA paga.
