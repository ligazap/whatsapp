/**
 * ajuda.js
 * Botão "?" da barra lateral: janela com "Como usar" (passo a passo por tela, abre no assunto da tela atual)
 * e "Novidades" (o que mudou em cada versão). As novidades ainda não vistas acendem um ponto no botão
 * (localStorage ligazap.novidades.visto) e abrem sozinhas uma vez depois de uma atualização.
 */
import { abrirModal, escaparHtml, icone } from './utils.js';

/** Passo a passo de cada tela. `id` = data-view da barra lateral (ou um assunto próprio). */
const TOPICOS = [
  { id: 'atendimentos', icone: 'mensagem', titulo: 'Atendimentos', passos: [
    'Conversas em espera ficam no grupo <b>Em espera</b>: abra e clique em <b>Assumir</b> para responder.',
    'Digite <b>/</b> no campo de mensagem para usar uma resposta rápida.',
    'Para enviar arquivo, use o clipe, cole com <b>Ctrl+V</b> ou arraste para a conversa. O microfone grava áudio.',
    'Passe o mouse sobre uma mensagem para responder com citação, reagir ou copiar.',
    'No topo do chat: transferir, editar contato, histórico, <b>exportar conversa (PDF)</b> e encerrar (com o motivo).',
    'A Meta só aceita texto livre até 24 h depois da última mensagem do paciente. Depois disso, a conversa espera o paciente escrever (ou um modelo aprovado, se a empresa permitir envios pagos).',
    '<b>Ctrl+K</b> procura conversas; o filtro <b>Não lidas</b> fica no topo da lista; dá para fixar até 3 conversas pelo menu •••.',
  ] },
  { id: 'iniciar', icone: 'mais', titulo: 'Iniciar conversa', passos: [
    'Use o botão <b>+</b> no topo da lista de conversas.',
    'Informe o número com DDD, escolha o canal e a equipe. O quadro "Janela de 24 h" mostra se o paciente escreveu recentemente.',
    'A conversa sempre começa com um <b>modelo aprovado pela Meta</b>. Escolha o modelo e preencha as variáveis.',
    'Com o <b>modo sem custo</b> ligado, só é possível iniciar conversa com quem escreveu nas últimas 24 h, usando modelo de utilidade.',
  ] },
  { id: 'contatos', icone: 'usuarios', titulo: 'Contatos', passos: [
    'Filtre por Em atendimento, Em espera, Recentes, Todos ou por grupo, e pesquise pelo nome ou número.',
    'A ficha do contato reúne dados, etiquetas, grupos, contatos vinculados e os últimos atendimentos.',
    'Quem responde <b>SAIR</b> deixa de receber mensagens programadas; <b>VOLTAR</b> desfaz.',
  ] },
  { id: 'agendadas', icone: 'relogio', titulo: 'Mensagens agendadas', passos: [
    'Abra pelo relógio da barra lateral (lista) ou pelo relógio ao lado do campo de mensagem (agendar para o paciente da conversa).',
    'Agendamentos usam sempre um modelo aprovado. Dá para repetir (diário, dias úteis, semanal, mensal) e importar contatos por CSV.',
    'Com o modo sem custo, a mensagem só sai para quem escreveu nas últimas 24 h; os demais ficam como "ignorado".',
  ] },
  { id: 'agenda', icone: 'calendario', titulo: 'Agenda de consultas', passos: [
    'A aba Agenda mostra as consultas do dia por profissional, com confirmar, remarcar, cancelar e falta.',
    'Em <b>Pedidos</b> ficam as solicitações feitas pelo assistente virtual para a equipe encaixar o horário.',
    'No chat, o botão de calendário marca uma consulta para o paciente da conversa.',
  ] },
  { id: 'lembretes', icone: 'alarme', titulo: 'Lembretes', passos: [
    'Crie tarefas com data, hora e urgência; na hora marcada aparece um alerta com som.',
    'Adie, conclua ou edite pela lista. As tarefas de hoje aparecem também na tela inicial.',
    'Para receber o lembrete com o LigaZap fechado: Configurações → Minhas preferências → Lembretes com o LigaZap fechado.',
  ] },
  { id: 'transcricao', icone: 'microfone', titulo: 'Transcrição de ligações', passos: [
    'Escolha a entrada de áudio (headset, viva-voz ou "Mixagem estéreo") e clique em iniciar.',
    'O texto aparece enquanto as pessoas falam. Ao terminar, salve no atendimento: vira uma anotação interna.',
    'Durante a transcrição, a saída por inatividade não fecha o LigaZap.',
  ] },
  { id: 'pausas', icone: 'pausa', titulo: 'Pausas e alerta no computador', passos: [
    'Se a empresa usa pausas, o botão de pausa fica ao lado do seu nome; escolha o motivo para ficar indisponível.',
    'O aviso da pausa chega pelo <b>alerta de pausa no computador</b> (Windows): Configurações → Minhas preferências → Alerta de pausa no computador → <b>Baixar o alerta configurado</b> e abra o arquivo. Ele avisa 10 minutos antes e no minuto exato da pausa, e se atualiza sozinho.',
    'Supervisor, gestor e administrador acompanham quem está em pausa (<b>Equipe em pausa</b>, na lista de conversas): estendem, encerram ou dispensam a pausa do dia.',
    '<b>Supervisor</b>, gestor e administrador montam a <b>escala</b> (horário de pausa de cada operador), cadastram os tipos de pausa e ajustam os avisos em Configurações → Controles de Pausas e Controles de Alertas; o quadro <b>Como começar</b> mostra os passos.',
    'Cada alerta tem o seu som: <b>pausa</b> (sino), <b>lembrete</b> (marimba) e <b>aviso</b> urgente (bipes). Ouça em Minhas preferências.',
    'A escala vale também para plantão noturno (ex.: pausa às 23:30 que termina depois da meia-noite).',
  ] },
  { id: 'funcoes', icone: 'usuarios', titulo: 'Funções e acessos', passos: [
    'As funções vão do nível 1 ao 4: cada uma tem tudo o que a anterior tem e mais as permissões abaixo. A lista completa fica em Configurações → Usuários e convites.',
    '<b>Operador</b> (1): assume conversas da fila das suas equipes, responde, transfere, encerra e reabre os próprios atendimentos, inicia conversas com modelo aprovado, marca consultas e cria lembretes. Um perfil de permissão pode liberar extras.',
    '<b>Supervisor</b> (2): vê todas as filas e conversas, transfere, encerra e reabre conversas de outros, vê relatórios e o painel de supervisão e mantém respostas rápidas, etiquetas, motivos, variáveis, equipes, escala de pausas e os controles de pausas e de alertas.',
    '<b>Gestor</b> (3): configura o atendimento automático: horários, feriados, mensagens automáticas, automações, agenda e assistente.',
    '<b>Administrador</b> (4): responde pela conta: usuários, convites, funções e perfis de permissão, dados da empresa, canais e modelos do WhatsApp, custos da Meta, integração, privacidade (LGPD) e segurança.',
  ] },
  { id: 'configuracoes', icone: 'ajustes', titulo: 'Configurações', passos: [
    '<b>Minhas preferências</b> (todos): sons, notificações, lembretes com o LigaZap fechado e alerta de pausa.',
    'Administrador: comece por <b>Primeiros passos</b>; a lista mostra o que falta para a empresa ficar pronta.',
    '<b>Custos da Meta</b>: o modo sem custo impede qualquer envio cobrado pela Meta.',
    '<b>Situação do sistema</b>: número do WhatsApp, envios com erro, agendamentos, integração e alertas numa tela só.',
    '<b>Saída por inatividade</b>: pede a senha de novo depois de um tempo sem uso (bom para computadores compartilhados).',
  ] },
  { id: 'lgpd', icone: 'cadeado', titulo: 'Privacidade (LGPD)', passos: [
    'Use os dados dos pacientes só para o atendimento. Não copie conversas para outros aplicativos.',
    'O PDF exportado contém dados de saúde: guarde junto ao prontuário e não envie por canais abertos.',
    'Pedidos do paciente sobre os próprios dados (cópia ou exclusão) vão para o administrador: Configurações → Privacidade.',
  ] },
];

/** O que mudou, da mais nova para a mais antiga. `versao` precisa ser única e crescente. */
export const NOVIDADES = [
  { versao: '2026.12.14-1', data: '14/12/2026', titulo: 'Lembrete do dia do sistema do hospital', itens: [
    'O sistema do hospital pode mandar, horas antes, um <b>lembrete do dia</b> para quem ainda não confirmou. O paciente responde <b>1</b> (confirma) ou <b>2</b> (não vem).',
    'Se a consulta está ligada ao sistema do hospital, o LigaZap confirma ou cancela sozinho e avisa o sistema; senão, a conversa vai para a equipe com o protocolo.',
  ] },
  { versao: '2026.12.13-1', data: '13/12/2026', titulo: 'Avisos do sistema do hospital', itens: [
    'Em <b>Configurações → Integração da agenda</b>, o bloco <b>Eventos do sistema do hospital</b> mostra o endereço e gera o segredo para o sistema de agenda avisar o LigaZap.',
    'A mensagem pronta (ex.: autorização pedida ao convênio) sai na conversa do paciente como automática, <b>só com a janela de 24 h aberta</b> e nunca para quem pediu para sair.',
  ] },
  { versao: '2026.12.06-9', data: '06/12/2026', titulo: 'Supervisor configura o dia a dia', itens: [
    'O <b>supervisor</b> agora cria e edita <b>respostas rápidas</b>, <b>etiquetas</b>, <b>motivos</b>, <b>variáveis</b> e <b>equipes</b>, e ajusta os <b>Controles de Pausas</b> e de <b>Alertas</b>.',
    'Horários, feriados, mensagens automáticas, automações e agenda continuam com o gestor e o administrador.',
  ] },
  { versao: '2026.12.06-8', data: '06/12/2026', titulo: 'Volta para onde você estava', itens: [
    'Ao <b>atualizar a página</b>, o LigaZap reabre a mesma tela: a conversa, a aba da barra lateral, o filtro da lista e a seção das Configurações.',
    'O texto que você começou a digitar fica guardado como <b>rascunho</b> em cada conversa por até 24 horas (e é apagado ao sair do LigaZap).',
    'Na tela inicial, os atalhos <b>Em atendimento com você</b> e <b>Pacientes em espera</b> voltam a lista para "Tudo" e abrem o grupo.',
    'Configurações → Usuários e convites: o quadro <b>O que cada função faz</b> foi refeito, do nível 1 (Operador) ao 4 (Administrador).',
  ] },
  { versao: '2026.12.06-7', data: '06/12/2026', titulo: 'Tela de entrada com a cara de cada empresa', itens: [
    'O login de cada empresa pode ter <b>logo</b>, boas-vindas, contato de <b>suporte</b> e rodapé próprios.',
    'Mudanças na tela de entrada aparecem na <b>próxima abertura</b> do login, sem esperar.',
  ] },
  { versao: '2026.12.06-6', data: '06/12/2026', titulo: 'Sons novos e alerta de pausa no horário exato', itens: [
    'Sons próprios para cada alerta: <b>pausa</b> (sino), <b>lembrete</b> (marimba) e <b>aviso</b> urgente (bipes). Ouça em Configurações → Minhas preferências.',
    'O <b>supervisor</b> agora monta e edita a escala de pausas dos operadores.',
    'Alerta de pausa no computador <b>1.4.0</b>: avisos no segundo exato (10 minutos antes e no horário da pausa), download <b>já configurado</b> em um clique e <b>atualização automática</b>.',
    'Lembretes do site também tocam no minuto exato.',
  ] },
  { versao: '2026.12.06-5', data: '06/12/2026', titulo: 'Função Gestor e pausas revisadas', itens: [
    'Nova função <b>Gestor</b>: configura a operação (respostas, equipes, escala, horários, mensagens e agenda) sem acesso a usuários, canais, custos e segurança. O administrador escolhe a função em Configurações → Usuários.',
    'O <b>Supervisor</b> agora só acompanha: vê filas, pausas e relatórios, mas não altera as configurações.',
    'Atendente passou a se chamar <b>Operador</b>. Veja o que cada função faz em Ajuda → Funções e acessos.',
    '<b>Controles de Pausas</b> com o quadro <b>Como começar</b>, e escala que cruza a meia-noite (plantão noturno).',
    '<b>Saída por inatividade</b> agora vai até <b>12 horas</b>.',
  ] },
  { versao: '2026.12.06-4', data: '06/12/2026', titulo: 'Modo sem custo, segurança e ajuda', itens: [
    '<b>Modo sem custo</b> (Configurações → Custos da Meta): nenhuma mensagem cobrada pela Meta sai do LigaZap. Vem ligado.',
    '<b>Situação do sistema</b> para o administrador: número, envios com erro, agendamentos, integração e alertas.',
    '<b>Saída por inatividade</b>: depois do tempo escolhido sem uso, o LigaZap pede a senha de novo.',
    '<b>Exportar conversa (PDF)</b> no topo do chat, para anexar ao prontuário.',
    'Esta janela de <b>Ajuda e Novidades</b> e as Configurações mais fáceis de usar no celular.',
    'Alerta de pausa no computador 1.3.2: as mensagens indicam o caminho novo (Configurações → Minhas preferências). Baixe de novo quando o programa pedir.',
  ] },
  { versao: '2026.12.06-3', data: '06/12/2026', titulo: 'Menu do atendente mais simples', itens: [
    'Mensagens agendadas, favoritas e painel de supervisão ganharam atalho na barra lateral.',
    'Sons, notificações, lembretes e alerta de pausa ficam em Configurações → Minhas preferências.',
  ] },
  { versao: '2026.12.06-2', data: '06/12/2026', titulo: 'Pausas e alertas por empresa', itens: [
    'Controles de Pausas e Controles de Alertas separados, cada um com Ativar e Desativar.',
    'Alerta de pausa no computador 1.3.1: botões padronizados e avisos que aceitam 0 (desligado).',
  ] },
  { versao: '2026.12.06-1', data: '06/12/2026', titulo: 'Transcrição de ligações', itens: [
    'Transcrição em tempo real da ligação pela entrada de áudio do computador, salva como anotação do atendimento.',
  ] },
];

const CHAVE_VISTO = 'ligazap.novidades.visto';
const lerVisto = () => { try { return localStorage.getItem(CHAVE_VISTO) ?? ''; } catch { return NOVIDADES[0].versao; } };
const marcarVisto = () => { try { localStorage.setItem(CHAVE_VISTO, NOVIDADES[0].versao); } catch { /* ignora */ } };
export const temNovidade = () => lerVisto() !== NOVIDADES[0].versao;

let modal = null;
let topicoAtual = 'atendimentos';
let opcoes = {};

function montar() {
  modal = document.createElement('div');
  modal.id = 'modal-ajuda';
  modal.className = 'modal hidden';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'titulo-modal-ajuda');
  modal.innerHTML = `
    <div class="modal-caixa ajuda-caixa">
      <header class="modal-cabecalho">
        <div>
          <h3 id="titulo-modal-ajuda" class="text-lg font-semibold flex items-center gap-2">${icone('info', 'w-5 h-5')}Ajuda</h3>
          <p class="text-xs text-suave mt-0.5">Passo a passo de cada tela e o que mudou no LigaZap.</p>
        </div>
        <button type="button" class="btn-icone -mr-2 -mt-1" data-fechar-modal title="Fechar (Esc)">${icone('fechar')}</button>
      </header>
      <div class="ajuda-abas" role="tablist">
        <button type="button" role="tab" data-aba-ajuda="como">Como usar</button>
        <button type="button" role="tab" data-aba-ajuda="novidades">Novidades</button>
      </div>
      <div class="ajuda-corpo">
        <div data-painel-ajuda="como" class="ajuda-como">
          <nav class="ajuda-topicos" aria-label="Assuntos">${TOPICOS.map((t) => `
            <button type="button" data-topico="${t.id}">${icone(t.icone, 'w-4 h-4')}<span>${escaparHtml(t.titulo)}</span></button>`).join('')}</nav>
          <article id="ajuda-texto" class="ajuda-texto"></article>
        </div>
        <div data-painel-ajuda="novidades" class="ajuda-novidades hidden">${NOVIDADES.map((n) => `
          <section><h4>${escaparHtml(n.titulo)} <small>${escaparHtml(n.data)}</small></h4>
            <ul>${n.itens.map((i) => `<li>${i}</li>`).join('')}</ul></section>`).join('')}</div>
      </div>
    </div>`;
  modal.addEventListener('click', (ev) => {
    const aba = ev.target.closest('[data-aba-ajuda]')?.dataset.abaAjuda;
    if (aba) mostrarAba(aba);
    const t = ev.target.closest('[data-topico]')?.dataset.topico;
    if (t) mostrarTopico(t);
  });
  document.body.appendChild(modal);
}

function mostrarTopico(id) {
  const t = TOPICOS.find((x) => x.id === id) ?? TOPICOS[0];
  topicoAtual = t.id;
  modal.querySelectorAll('[data-topico]').forEach((b) => b.classList.toggle('ativo', b.dataset.topico === t.id));
  // Os passos são textos fixos deste arquivo (com <b> de propósito), nunca dados digitados por alguém
  modal.querySelector('#ajuda-texto').innerHTML = `<h4>${escaparHtml(t.titulo)}</h4><ol>${t.passos.map((p) => `<li>${p}</li>`).join('')}</ol>`;
}

function mostrarAba(aba) {
  modal.querySelectorAll('[data-aba-ajuda]').forEach((b) => {
    b.classList.toggle('ativo', b.dataset.abaAjuda === aba);
    b.setAttribute('aria-selected', String(b.dataset.abaAjuda === aba));
  });
  modal.querySelectorAll('[data-painel-ajuda]').forEach((p) => p.classList.toggle('hidden', p.dataset.painelAjuda !== aba));
  if (aba === 'novidades') { marcarVisto(); opcoes.aoVerNovidades?.(); }
}

/** Abre a ajuda. `aba` = 'como' | 'novidades'; `topico` = assunto (padrão: a tela atual). */
export function abrirAjuda({ aba = 'como', topico } = {}) {
  if (!modal) montar();
  mostrarTopico(topico ?? opcoes.telaAtual?.() ?? topicoAtual);
  mostrarAba(aba);
  abrirModal(modal);
}

/**
 * @param {object} o
 * @param {() => string} [o.telaAtual]       assunto da tela aberta (ex.: 'contatos')
 * @param {() => void}   [o.aoVerNovidades]  apaga o ponto do botão
 */
export function inicializarAjuda(o = {}) {
  opcoes = o;
}
