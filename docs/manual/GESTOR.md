# Manual rápido do supervisor, do gestor e do administrador

Tudo fica em **Configurações** (engrenagem na barra lateral). No celular, a seção é escolhida na lista do topo.

## Funções
| Função | O que faz |
|---|---|
| **Operador** | Atende as próprias conversas e a fila das suas equipes. Ganha extras com um perfil de permissão. |
| **Supervisor** | Acompanha: todas as filas e conversas, transferências, painel de supervisão, relatórios, equipe em pausa (estender, encerrar, dispensar a pausa do dia) e membros das equipes. **Controla os horários de pausa:** monta e edita a escala dos operadores. Não altera as demais configurações. |
| **Gestor** | Tudo do supervisor e configura a operação: respostas, motivos, variáveis, etiquetas, equipes, pausas e escala, alertas, horários, feriados, mensagens automáticas, automações e agenda. |
| **Administrador** | Acesso total: usuários, convites e funções, canais e modelos, custos da Meta, dados da empresa, privacidade, integração, saída por inatividade, situação do sistema e histórico. |

A função é escolhida pelo administrador em **Configurações → Usuários** (na lista ou no convite).

## Para começar (administrador)
1. **Primeiros passos:** checklist com o que falta; cada item leva à seção certa.
2. **Canais:** número, Phone number ID, WABA e token da Meta. Use **Testar conexão** para ver a qualidade do número.
3. **Equipes e Usuários:** crie as equipes, convide as pessoas (o convite vale 7 dias) e defina as funções.
4. **Horário de atendimento e Feriados:** fora do horário, o paciente recebe a mensagem automática.
5. **Mensagens automáticas:** saudação, fila, transferência, encerramento, fora do horário e alta demanda.
6. **Motivos de encerramento, Respostas rápidas, Etiquetas e Variáveis.**

## Sem gastos com a Meta
**Custos da Meta → Modo sem custo** (vem ligado). Com ele, o LigaZap só envia o que é grátis: respostas dentro de
24 h, mensagens automáticas e modelos de utilidade com a janela aberta. Iniciar conversa e agendamentos para quem não
escreveu nas últimas 24 h ficam bloqueados, e modelos de marketing e autenticação ficam escondidos.

## Acompanhar o trabalho
- **Painel de supervisão (TV):** ícone de TV na barra lateral; fila, esperas e situação da equipe, sem dados de pacientes.
- **Relatórios:** volume, tempos médios (TME e TMA), satisfação, motivos e assistente virtual, com exportação CSV.
- **Situação do sistema** (administrador): número, envios com erro, agendamentos, integração e alertas de pausa.
- **Histórico de alterações:** quem mudou cada configuração.

## Pausas
Em **Controles de Pausas**, o quadro **Como começar** mostra os passos e marca o que já está feito:
1. Ative (ou desative) a pausa no LigaZap.
2. Cadastre as pausas (ex.: Almoço 60 min, Lanche 15 min) e, se quiser, o horário em que podem ser usadas.
3. Monte a escala de cada pessoa (horário, duração e dias). Vale para plantão noturno, que cruza a meia-noite.
4. Confira a linha do tempo: barras vermelhas = pessoas da mesma equipe paradas ao mesmo tempo.
5. Em **Controles de Alertas**, ajuste os tempos dos avisos e peça para cada pessoa baixar o alerta já configurado
   (Minhas preferências → Alerta de pausa no computador → **Baixar o alerta configurado**). Depois ele se atualiza sozinho.

Gestor e administrador cadastram as pausas, ativam/desativam e ajustam os avisos. O **supervisor controla os horários**:
monta e edita a escala de cada operador, **dispensa a pausa do dia** de alguém e, no monitor "Equipe em pausa" (lista de
conversas), **estende ou encerra** a pausa em andamento.

O alerta no computador avisa **10 minutos antes** (aviso prévio, ajustável) e **no minuto exato** do horário da escala: o
servidor envia os próximos avisos com o horário e o programa dispara pelo relógio do computador, corrigido pelo do servidor.

## Segurança e LGPD
- **Saída por inatividade:** pede a senha de novo depois do tempo escolhido sem uso (de 10 minutos a 12 horas).
- **Privacidade:** prazo de guarda, exportar ou anonimizar os dados de um paciente.
- **Usuários:** desative na hora quem sai da empresa.
- Modelos de Termos de uso, Política de privacidade e Acordo de tratamento de dados: pasta `docs/lgpd` (revise com o jurídico).
