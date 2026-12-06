# Produto de agendamento (vendido junto com o LigaZap): ponto de partida

Documento para **iniciar o novo projeto** sem retrabalho. O que já existe no LigaZap, a arquitetura recomendada, o
contrato entre os dois sistemas, o modelo de dados inicial, a licença e o roteiro do MVP. Nada aqui contém
segredo nem dado de paciente (repositório público).

---

## 1. O que já existe no LigaZap e será reaproveitado

| Já pronto no LigaZap | Onde | Uso no produto novo |
|---|---|---|
| Agenda simples (especialidades, convênios, profissionais, grade, bloqueios, consultas) | `sql/schema.sql`, aba Agenda (`js/agenda.js`) | Modelo de dados de referência (seção 4) |
| Assistente virtual por regras (marca, remarca, cancela, confirma pelo WhatsApp) | `privado.fn_assistente_passo` | Continua no LigaZap: é o "balcão" do produto novo |
| Lembrete na véspera com botões (confirmar/remarcar/cancelar) | `privado.fn_enviar_lembretes_consulta` | Idem: o produto novo só informa as consultas |
| Pedidos de agendamento (modo solicitação) | `solicitacoes_agendamento` | Viram "pedidos" na fila do produto novo |
| **Conector de API sem código** | `backend/conector.js`, seção 4A de `docs/INTEGRACAO-AGENDA.md` | **É a ponte**: o produto novo expõe a API que o conector já sabe chamar |
| Caixa de saída `agenda_eventos` e `externo_id` | seção 4 de `docs/INTEGRACAO-AGENDA.md` | Garantia de entrega, ordem e reenvio |
| Licença mista, painel do fornecedor, convites, multiempresa, RLS | `planos`, `fornecedor.html` | Mesmo padrão comercial |

Conclusão: o LigaZap **já está pronto para conversar com uma agenda externa**. O produto novo nasce como "a agenda
externa oficial", sem mudança obrigatória no LigaZap.

## 2. Arquitetura recomendada

**Produto separado, integrado pelo contrato do conector.**

```
 Paciente ──WhatsApp──▶ LigaZap (atendimento + assistente)          Agenda LigaZap (produto novo)
                          │  conector (backend/conector.js)  ──https──▶  API REST /v1 (Vercel)
                          │  criarAgendamento, remarcar, cancelar,       │
                          │  atualizarStatus, enviarPedido               ▼
                          │◀── listarEspecialidades/Convenios/          Supabase próprio (multiempresa, RLS)
                          │    Profissionais, listarOcupados ──────     Painel da recepção/médicos (web)
```

Por que separado:
- **Vende sozinho ou junto.** Um hospital que já tem atendimento por outro canal compra só a agenda; quem tem o
  LigaZap liga o conector em Configurações → Integração da agenda.
- **Isolamento.** Falha ou carga de um não derruba o outro; banco, chaves e deploy independentes.
- **Zero mudança obrigatória no LigaZap.** O conector já cobre criar, remarcar, cancelar, status, pedidos, cadastros e
  horários ocupados.

Alternativa (não recomendada agora): módulo dentro do LigaZap, no mesmo banco. É mais rápido para o primeiro cliente,
mas prende a venda ao LigaZap e deixa o `schema.sql` ainda maior.

**Mesma pilha** (equipe e CI reaproveitados): HTML + Tailwind gerado + ES Modules, Supabase (Auth, RLS, pg_cron, Vault),
backend em Node na Vercel, testes SQL com Postgres local e `node --test`, GitHub Pages para o front.

## 3. Contrato entre os sistemas (API do produto novo)

O produto novo implementa as operações que o conector chama (seção 4A de `docs/INTEGRACAO-AGENDA.md`). Sugestão de
rotas, já no formato que o conector aceita sem mapeamento especial:

| Operação do conector | Rota sugerida | Resposta |
|---|---|---|
| `criarAgendamento` | `POST /v1/agendamentos` | `{ "id": "..." }` (vira `consultas.externo_id` no LigaZap) |
| `remarcarAgendamento` | `PATCH /v1/agendamentos/{{externo_id}}` | `{ "id": "..." }` |
| `cancelarAgendamento` | `POST /v1/agendamentos/{{externo_id}}/cancelar` | `204` |
| `atualizarStatus` | `POST /v1/agendamentos/{{externo_id}}/status` | `204` |
| `enviarPedido` | `POST /v1/pedidos` | `{ "id": "..." }` |
| `listarEspecialidades` / `listarConvenios` / `listarProfissionais` | `GET /v1/especialidades` etc. | `{ "itens": [{ "id", "nome", ... }] }` |
| `listarOcupados` | `GET /v1/ocupados?inicio=&fim=` | `{ "itens": [{ "profissional_id", "inicio", "fim" }] }` |

Regras do contrato:
- **Autenticação:** chave por empresa (`Authorization: Bearer`), guardada no Vault do LigaZap (`definir_segredo_integracao`).
  No produto novo, guarde só o hash da chave (mesmo padrão do token do alerta de pausa).
- **Idempotência:** aceite o cabeçalho `Idempotency-Key` (o `id` do evento do LigaZap) para que um reenvio não duplique
  a consulta.
- **Somente https**, sem redirecionamento, resposta abaixo de 1 MB (limites que o conector já impõe).
- **Dados mínimos:** nome, telefone, data de nascimento e, se a empresa exigir, CPF. Nada de conversa do WhatsApp.
- **Volta (webhook do produto novo → LigaZap)**, fase 2: avisar o paciente quando a recepção remarca ou cancela pelo painel
  da agenda. Hoje o LigaZap lê os ocupados a cada 5 min. Para avisos imediatos, criar no LigaZap a rota
  `POST /api/agenda-evento` (assinada com HMAC), que grava a mudança e dispara a mensagem automática.

## 4. Modelo de dados inicial do produto novo

Mesmas regras do LigaZap: toda tabela com `empresa_id`, FKs compostas `(id, empresa_id)`, RLS, grants por coluna,
funções internas no schema `privado`, sem auto-cadastro.

- `empresas`, `usuarios` (funções: admin, recepção, profissional), `convites`
- `unidades` (endereço, fuso), `salas`
- `especialidades` (tipo consulta/exame, preparo), `convenios`, `profissionais` (+ `profissional_convenios`, `profissional_unidades`)
- `grades` (dia, início, fim, duração, unidade, sala), `bloqueios` (férias, feriados, manutenção)
- `pacientes` (nome, nascimento, telefone, CPF opcional e mascarado, consentimento LGPD)
- `agendamentos` (status agendado/confirmado/cancelado/realizado/faltou, origem `ligazap`/`recepcao`/`site`,
  `idempotencia`, índice único contra horário duplo por profissional)
- `pedidos` (pendente/agendado/recusado), `lista_espera`
- `chaves_api` (hash, empresa, criada_em, revogada_em), `eventos_saida` (para o webhook de volta), `registros_api` (diário sem dados de paciente)

Regra de horários livres = grade − feriados − bloqueios − agendamentos ativos (a mesma de `privado.fn_agenda_livres`).

## 5. Licença e venda conjunta

- Produto novo com **licença própria** no mesmo modelo do LigaZap: valor fixo por empresa + valor por profissional
  (ou por agenda ativa).
- **Pacote "LigaZap + Agenda"**: desconto no plano combinado. No LigaZap, um campo futuro `planos.modulos` (por exemplo
  `{"agenda_externa": true}`) pode liberar a tela de Integração da agenda só para quem comprou. Não é necessário para
  começar: hoje a tela já é só do administrador.
- Painel do fornecedor: replicar o `fornecedor.html` no produto novo (criar empresa, plano, licenças, suspender).

## 6. Roteiro do MVP (sugestão de fases)

1. **Base** (1 a 2 semanas): repositório, Supabase próprio, multiempresa, convites, RLS, CI com testes SQL.
2. **Agenda da recepção:** cadastros, grade, bloqueios, visão do dia/semana por profissional, marcar/remarcar/cancelar.
3. **API /v1 + chaves:** as rotas da seção 3. Validar ligando o conector do LigaZap num ambiente de teste.
4. **Pedidos e lista de espera:** pedidos vindos do assistente; encaixe automático quando abre horário.
5. **Confirmação e faltas:** painel de confirmados, relatório de faltas, webhook de volta para o LigaZap.
6. **Portal do profissional** (agenda pessoal) e, depois, agendamento pelo site.

## 7. Checklist para abrir o projeto novo

- [ ] Nome e domínio do produto (ex.: "Agenda LigaZap")
- [ ] Repositório novo (pedir ao usuário antes de criar), público ou privado
- [ ] Projeto Supabase novo na mesma organização (nunca usar o do Protocolo nem misturar com o `lcrypjoyqcjriplgoawh`)
- [ ] Projeto Vercel novo para a API
- [ ] Copiar do LigaZap: `CLAUDE.md` (regras de segurança), `tests/sql/00_supabase_stub.sql`, hook de início de sessão, `ci-pages.yml`
- [ ] Definir o contrato final da seção 3 e escrever os testes do conector contra ele (o LigaZap já tem `backend/conector.js` e testes)
- [ ] Revisão jurídica (LGPD: o produto novo será operador de dados de saúde)
- [ ] Nota no Obsidian: `Projetos/Agenda/` (Roteiro, Pendências, Decisões)
