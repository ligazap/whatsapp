/**
 * pausas.js
 * Sistema de pausas do atendente:
 *   • Configurações → Controles de Pausas (supervisor, gestor e administrador configuram, acompanham, dispensam a pausa
 *     do dia e estende/encerra a pausa em andamento): criar, editar, ativar/desativar e excluir, com
 *     duração limite e janela de horário em que a pausa pode ser usada; aviso prévio e de fim;
 *   • menu de pausa: mostra o limite e bloqueia pausas fora da janela (o banco também confere);
 *   • AVISOS da pausa: só pelo LigaZap-Alerta-Pausa.exe (10 min antes, no horário da escala, perto do fim e
 *     quando excede). O site mostra apenas o tempo no perfil; não abre alerta nem toca som de pausa;
 *   • liderança (administrador, gestor e supervisor): "Em pausa" na lista, com quem passou do tempo, alerta quando alguém excede e CONTROLE da
 *     pausa em andamento (estender +5/+10/+15 ou encerrar, RPC controlar_pausa) e da escala (horário e duração);
 *   • ESCALA por atendente (cada um com o seu horário) e linha do tempo do dia com quem ficaria em pausa junto;
 *   • chaves da empresa (RPC definir_controles_pausa): Configurações → Controles de Pausas (pausa pelo LigaZap) e
 *     Controles de Alertas (alerta do computador: tempos, explicação de cada aviso, instalação e situação por pessoa).
 *     São independentes: com as pausas desativadas, a escala continua avisando o horário pelo alerta do computador.
 * O histórico fica em pausas_registro (gravado só pelas RPCs definir_pausa e controlar_pausa).
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, icone, ic, formatarHora, confirmar, conteudoAvatar } from './utils.js';
import { mostrarAlerta } from './alertas.js';
import { limparDestaquePausa } from './atencao.js';
import { intervalosAlerta, carregar as recarregarAgente, controlesPausa, definirControles, abrirAgentePausa } from './agente-pausa.js';

const ONLINE_AGENTE_MS = 150000;
const TOLERANCIA_MIN = 10; // a pausa da escala pode começar até 10 min antes (regra do banco)

const $ = (id) => document.getElementById(id);
let ctx = null;
let pausasCfg = [];
let escala = [];          // pausas_escala da empresa (com nome do usuário e da pausa)
let equipesDe = new Map(); // usuario_id → Set(departamento_id)
const DIAS = ['', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];
const avisados = new Set(); // "<usuario>|<inicio>|<marco>": cada alerta sai uma vez
let dispensas = new Set();   // escalas dispensadas hoje por um gestor (não alertam)
let versoesAntigas = new Set(); // usuários com algum computador numa versão antiga do .exe
let agentes = new Map();     // usuario_id → último sinal do alerta no computador (gestor)
let editandoEscala = null;   // id da escala em edição (gestor)

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.perfil
 * @param {() => boolean} opcoes.ehGestor  liderança: acompanha, dispensa e controla a pausa em andamento
 * @param {() => boolean} opcoes.podeConfigurar  liderança (supervisor, gestor e administrador): cadastro, escala, chaves e tempos
 * @param {() => Array} opcoes.usuarios
 * @param {() => Promise<void>} opcoes.voltarDaPausa
 * @param {(motivoId: string) => Promise<void>} opcoes.pausarPor
 */
export function inicializarPausas(opcoes) {
  ctx = opcoes;
  $('form-escala').addEventListener('submit', adicionarEscala);
  $('form-escala').addEventListener('click', (ev) => ev.target.closest('[data-dia-escala]')?.classList.toggle('ativo'));
  $('lista-escala').addEventListener('click', removerEscala);
  $('monitor-agora').addEventListener('click', controlarPausa);
  $('escala-dia').addEventListener('change', renderizarLinhaDoTempo);
  carregarEscala();
  setInterval(carregarEscala, 5 * 60000);
  $('form-pausa').addEventListener('submit', criarPausa);
  $('lista-pausas-config').addEventListener('change', mudarPausa);
  $('lista-pausas-config').addEventListener('click', excluirPausa);
  $('chip-pausas').addEventListener('click', abrirMonitor);
  $('form-alerta-pausa').addEventListener('submit', salvarAlertaPausa);
  $('controle-pausas').addEventListener('click', mudarControle);
  $('controle-alertas').addEventListener('click', mudarControle);
  $('btn-config-agente').addEventListener('click', () => abrirAgentePausa());
  $('pausas-passos')?.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-ir-alertas]')) document.querySelector('.config-nav [data-config="alertas"]')?.click();
  });
  setInterval(tique, 1000);
}

// ---------------------------------------------------------------- utilidades
const hhmm = (t) => (t ? String(t).slice(0, 5) : '');
export function relogio(ms) {
  const s = Math.max(0, Math.floor(Math.abs(ms) / 1000));
  const h = Math.floor(s / 3600);
  const p = (n) => String(n).padStart(2, '0');
  return `${h ? `${h}:` : ''}${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

/** A pausa pode ser usada agora? (janela no horário local do navegador; o banco confere no fuso da empresa) */
export function dentroDaJanela(m, agora = new Date()) {
  if (!m.horario_inicio || !m.horario_fim) return true;
  const atual = agora.toTimeString().slice(0, 5);
  const ini = hhmm(m.horario_inicio);
  const fim = hhmm(m.horario_fim);
  return ini <= fim ? atual >= ini && atual <= fim : atual >= ini || atual <= fim;
}

export function descreverPausa(m) {
  const partes = [];
  if (m.duracao_max_min) partes.push(`até ${m.duracao_max_min} min`);
  if (m.horario_inicio && m.horario_fim) partes.push(`das ${hhmm(m.horario_inicio)} às ${hhmm(m.horario_fim)}`);
  return partes.join(' · ');
}

// ---------------------------------------------------------------- menu de pausa
/** HTML dos itens do menu "Pausar por qual motivo?". */
export function htmlMenuPausas(motivos) {
  return motivos.map((m) => {
    const minha = minhaEscala().filter((e) => e.motivo_id === m.id);
    const hoje = minha.filter((e) => e.dias.includes(diaIso()));
    const pode = minha.length ? minha.some((e) => janelaEscala(e, m).aberta) : dentroDaJanela(m); // inclui a de ontem que cruza a meia-noite
    const desc = minha.length
      ? (hoje.length ? `sua: ${hoje.map((e) => `${hhmm(e.horario)} (${e.duracao_min ?? m.duracao_max_min ?? 60} min)`).join(', ')}` : 'não escalada para hoje')
      : descreverPausa(m);
    return `<button type="button" class="menu-item menu-pausa-item" data-pausa="${m.id}" ${pode ? '' : 'disabled'}
        title="${pode ? '' : 'Fora do horário permitido para esta pausa'}">
        ${icone('pausa', 'w-4 h-4')}
        <span class="flex-1 min-w-0 text-left"><span class="block">${escaparHtml(m.nome)}</span>
          ${desc ? `<small class="block text-suave">${escaparHtml(desc)}${pode ? '' : ' · indisponível agora'}</small>` : ''}</span>
      </button>`;
  }).join('');
}

/** Voltou da pausa: tira o destaque do botão. (Os avisos da pausa são do alerta no computador.) */
export function avisarFim() {
  limparDestaquePausa();
  $('btn-pausa')?.classList.remove('pausa-alerta');
}

// ---------------------------------------------------------------- relógio (1 s)
function tique() {
  if (!ctx?.perfil()) return;
  const p = ctx.perfil();
  const status = $('perfil-status');
  if (!p.status_online && p.pausa_desde) {
    const decorrido = Date.now() - new Date(p.pausa_desde).getTime();
    const limite = p.pausa_limite_min ? p.pausa_limite_min * 60000 : null;
    const excedido = limite != null && decorrido > limite;
    status.innerHTML = `${ic('pausa')}${escaparHtml(p.pausa_motivo ?? 'Em pausa')} · <span class="${excedido ? 'pausa-excedida' : ''}">${
      limite == null ? relogio(decorrido) : excedido ? `+${relogio(decorrido - limite)} excedido` : `faltam ${relogio(limite - decorrido)}`}</span>`;
    status.classList.toggle('pausa-estourada', excedido);
    $('btn-pausa')?.classList.toggle('pausa-alerta', excedido); // botão de voltar em destaque enquanto passa do tempo
  } else {
    status.classList.remove('pausa-estourada');
    $('btn-pausa')?.classList.remove('pausa-alerta');
  }
  if (ctx.ehGestor() && Date.now() % 15000 < 1000) atualizarMonitor();
}

// ---------------------------------------------------------------- monitor do gestor
/** Sem presença há mais de 2,5 min: o LigaZap da pessoa está fechado e o painel não consegue avisá-la. */
const painelFechado = (u) => !u.visto_em || Date.now() - new Date(u.visto_em).getTime() > 150000;

function emPausa() {
  return ctx.usuarios().filter((u) => u.ativo !== false && !u.status_online && u.pausa_desde && u.id !== ctx.perfil().id);
}

export function atualizarMonitor() {
  if (!ctx) return;
  const chip = $('chip-pausas');
  if (!ctx.ehGestor() || !controlesPausa().pausas) { chip.classList.add('hidden'); return; }
  const lista = emPausa();
  const agora = Date.now();
  const excedidos = lista.filter((u) => u.pausa_limite_min && agora - new Date(u.pausa_desde).getTime() > u.pausa_limite_min * 60000);
  chip.classList.toggle('hidden', !lista.length);
  chip.classList.toggle('excedido', excedidos.length > 0);
  chip.innerHTML = `${ic('pausa')}${lista.length} em pausa${excedidos.length ? ` · ${excedidos.length} ${ic('alerta', 'ic-so')}` : ''}`;
  chip.title = excedidos.length ? `${excedidos.length} pessoa(s) passaram do tempo de pausa. Clique para ver.` : 'Equipe em pausa';
  for (const u of excedidos) {
    const chave = `${u.id}|${u.pausa_desde}|gestor`;
    if (avisados.has(chave)) continue;
    avisados.add(chave);
    mostrarAlerta({
      som: 'pausa',
      id: `pausa-gestor-${u.id}`, tipo: 'perigo',
      titulo: `${u.nome} passou do tempo de pausa`,
      texto: `${u.pausa_motivo ?? 'Pausa'}: limite de ${u.pausa_limite_min} min.${situacaoAgente(u.id) !== 'ativo' ? ' O alerta no computador dessa pessoa não está ativo: o aviso pode não ter chegado até ela.' : ''} Você pode estender ou encerrar a pausa.`,
      acao: { rotulo: 'Controlar a pausa', fn: abrirMonitor },
    });
  }
  if (!$('modal-monitor-pausas').classList.contains('hidden')) renderizarMonitor();
}

async function abrirMonitor() {
  abrirModal($('modal-monitor-pausas'));
  renderizarMonitor();
  carregarAgentes().then(renderizarMonitor);
  const inicioDia = new Date(); inicioDia.setHours(0, 0, 0, 0);
  const { data } = await supabase.from('pausas_registro')
    .select('motivo_nome, limite_min, inicio, fim, usuario:usuarios ( nome )')
    .gte('inicio', inicioDia.toISOString()).order('inicio', { ascending: false }).limit(200);
  $('monitor-historico').innerHTML = (data ?? []).length ? `
    <table class="rel-tabela"><thead><tr><th>Atendente</th><th>Pausa</th><th>Início</th><th>Duração</th><th>Limite</th></tr></thead><tbody>
    ${data.map((r) => {
    const dur = (r.fim ? new Date(r.fim) : new Date()) - new Date(r.inicio);
    const passou = r.limite_min && dur > r.limite_min * 60000;
    return `<tr><td>${escaparHtml(r.usuario?.nome ?? '—')}</td><td>${escaparHtml(r.motivo_nome)}</td><td>${formatarHora(r.inicio)}</td>
      <td class="${passou ? 'pausa-excedida' : ''}">${relogio(dur)}${r.fim ? '' : ' (agora)'}</td><td>${r.limite_min ? `${r.limite_min} min` : '—'}</td></tr>`;
  }).join('')}</tbody></table>` : '<p class="text-sm text-suave">Nenhuma pausa hoje.</p>';
}

function renderizarMonitor() {
  const agora = Date.now();
  const lista = emPausa().sort((a, b) => new Date(a.pausa_desde) - new Date(b.pausa_desde));
  $('monitor-agora').innerHTML = lista.length ? lista.map((u) => {
    const dec = agora - new Date(u.pausa_desde).getTime();
    const lim = u.pausa_limite_min ? u.pausa_limite_min * 60000 : null;
    const pct = lim ? Math.min(100, (dec / lim) * 100) : 0;
    const passou = lim != null && dec > lim;
    const retorno = lim ? formatarHora(new Date(new Date(u.pausa_desde).getTime() + lim).toISOString()) : null;
    return `<div class="monitor-linha ${passou ? 'excedido' : ''}" data-monitor-usuario="${escaparHtml(u.id)}">
      <span class="avatar avatar-sm">${conteudoAvatar(u.nome, u.avatar_url)}</span>
      <span class="flex-1 min-w-0"><b class="block truncate">${escaparHtml(u.nome)}</b>
        <small class="text-suave">${escaparHtml(u.pausa_motivo ?? 'Pausa')} · desde ${formatarHora(u.pausa_desde)}${retorno ? ` · retorno ${retorno}` : ''}</small>
        <span class="flex flex-wrap items-center gap-1.5 mt-0.5">${seloAgente(u.id)}${painelFechado(u) ? `<small class="monitor-fechado">${ic('alerta', 'ic-so')}LigaZap fechado</small>` : ''}</span>
        ${lim ? `<span class="monitor-barra"><span style="width:${pct}%"></span></span>` : ''}
        <span class="monitor-controles" role="group" aria-label="Controlar a pausa de ${escaparHtml(u.nome)}">
          <button type="button" class="btn btn-secundario btn-sm" data-estender="5" title="Estender a pausa em 5 minutos">+5 min</button>
          <button type="button" class="btn btn-secundario btn-sm" data-estender="10" title="Estender a pausa em 10 minutos">+10 min</button>
          <button type="button" class="btn btn-secundario btn-sm" data-estender="15" title="Estender a pausa em 15 minutos">+15 min</button>
          <button type="button" class="btn btn-perigo btn-sm" data-encerrar-pausa title="Encerrar a pausa: a pessoa volta a ficar disponível">Encerrar pausa</button>
        </span></span>
      <span class="text-right text-sm font-semibold ${passou ? 'pausa-excedida' : ''}">${passou ? `+${relogio(dec - lim)}` : lim ? relogio(lim - dec) : relogio(dec)}<small class="block font-normal text-suave">${passou ? 'excedido' : lim ? `restantes de ${u.pausa_limite_min} min` : 'sem limite'}</small></span>
    </div>`;
  }).join('') : '<p class="text-sm text-suave">Ninguém em pausa agora.</p>';
}

/** Gestor estende (+N min) ou encerra a pausa em andamento. O alerta no computador da pessoa informa a mudança. */
async function controlarPausa(ev) {
  const b = ev.target.closest('[data-estender], [data-encerrar-pausa]');
  if (!b) return;
  const uid = b.closest('[data-monitor-usuario]')?.dataset.monitorUsuario;
  const u = ctx.usuarios().find((x) => x.id === uid);
  if (!u) return;
  const encerrar = b.hasAttribute('data-encerrar-pausa');
  const min = Number(b.dataset.estender);
  if (encerrar && !await confirmar(`Encerrar a pausa de ${u.nome}?\n\nA pessoa volta a ficar disponível e passa a receber atendimentos. O alerta no computador dela informa que a pausa foi encerrada pela supervisão.`, { ok: 'Encerrar pausa', perigo: true })) return;
  const grupo = b.parentElement;
  grupo.querySelectorAll('button').forEach((x) => { x.disabled = true; });
  const { error } = await supabase.rpc('controlar_pausa', { p_usuario_id: uid, p_acao: encerrar ? 'encerrar' : 'estender', p_minutos: encerrar ? null : min });
  grupo.querySelectorAll('button').forEach((x) => { x.disabled = false; });
  if (error) return toast(error.message, 'erro', 6000);
  if (encerrar) Object.assign(u, { status_online: true, pausa_desde: null, pausa_motivo: null, pausa_limite_min: null });
  else {
    const usado = Math.ceil((Date.now() - new Date(u.pausa_desde).getTime()) / 60000);
    u.pausa_limite_min = Math.min((u.pausa_limite_min ?? usado) + min, 1440);
  }
  toast(encerrar ? `Pausa de ${u.nome} encerrada.` : `Pausa de ${u.nome} estendida em ${min} minutos (retorno às ${
    formatarHora(new Date(new Date(u.pausa_desde).getTime() + u.pausa_limite_min * 60000).toISOString())}).`, 'sucesso', 4000);
  atualizarMonitor();
  renderizarMonitor();
}

// ---------------------------------------------------------------- Configurações → Pausas
/** Avisos da pausa (empresa), usados pelo LigaZap-Alerta-Pausa.exe: antes da pausa, antes do fim e repetição do excedido. */
async function salvarAlertaPausa(ev) {
  ev.preventDefault();
  const b = ev.submitter;
  if (b) b.disabled = true;
  const { error } = await supabase.rpc('definir_alerta_pausa', {
    p_aviso_min: Number($('alerta-pausa-aviso').value), p_repetir_min: Number($('alerta-pausa-repetir').value),
    p_previa_min: Number($('alerta-pausa-previa').value),
  });
  if (b) b.disabled = false;
  if (error) return toast(error.message, 'erro', 6000);
  await recarregarAgente();
  renderizarTiposAlerta();
  toast('Avisos de pausa salvos. Os alertas dos computadores passam a usar em até 1 minuto.', 'sucesso', 4000);
}

export async function carregarPausasConfig() {
  const { data, error } = await supabase.from('motivos')
    .select('id, nome, ordem, ativo, duracao_max_min, horario_inicio, horario_fim')
    .eq('tipo', 'pausa').order('ordem').order('nome');
  pausasCfg = error ? [] : data;
  const gestor = ctx.podeConfigurar(); // cadastro: liderança (a RLS confere)
  $('bloco-pausa-nova').classList.toggle('hidden', !gestor);
  $('pausas-somente-leitura').classList.toggle('hidden', gestor);
  $('lista-pausas-config').innerHTML = pausasCfg.length ? `
    <div class="pausa-cab"><span>Nome</span><span>Limite (min)</span><span>Pode usar das</span><span>até</span><span>Ativa</span><span></span></div>
    ${pausasCfg.map((m) => `
      <div class="pausa-linha ${m.ativo ? '' : 'inativa'}" data-pausa-id="${m.id}">
        <input class="campo campo-sm" maxlength="80" value="${escaparHtml(m.nome)}" data-campo-pausa="nome" ${gestor ? '' : 'disabled'} aria-label="Nome da pausa" />
        <input class="campo campo-sm" type="number" min="1" max="480" placeholder="sem limite" value="${m.duracao_max_min ?? ''}" data-campo-pausa="duracao_max_min" ${gestor ? '' : 'disabled'} aria-label="Limite em minutos" />
        <input class="campo campo-sm" type="time" value="${hhmm(m.horario_inicio)}" data-campo-pausa="horario_inicio" ${gestor ? '' : 'disabled'} aria-label="Início da janela" />
        <input class="campo campo-sm" type="time" value="${hhmm(m.horario_fim)}" data-campo-pausa="horario_fim" ${gestor ? '' : 'disabled'} aria-label="Fim da janela" />
        <label class="chave-pausa"><input type="checkbox" data-campo-pausa="ativo" ${m.ativo ? 'checked' : ''} ${gestor ? '' : 'disabled'} /><span></span></label>
        ${gestor ? `<button type="button" class="nota-acao text-red-500" data-excluir-pausa="${m.id}" title="Excluir">${icone('fechar', 'w-4 h-4')}</button>` : '<span></span>'}
      </div>`).join('')}` : `<p class="text-sm text-suave">Nenhuma pausa cadastrada. Sem pausas, o botão ${ic('pausa', 'ic-so')} faz uma pausa simples, sem motivo.</p>`;
  renderizarControle('pausas');
  await carregarEscala();
  $('escala-dia').value = String(diaIso());
  renderizarEscalaConfig();
}

// ---------------------------------------------------------------- chaves da empresa (Ativar / Desativar)
const CONTROLES = {
  pausas: {
    titulo: 'Pausa no LigaZap',
    ligado: 'Os atendentes entram em pausa pelo botão <b>Pausar</b>, com motivo, limite de tempo e escala. Supervisores, gestores e administradores acompanham quem está em pausa e podem estender ou encerrar.',
    desligado: 'O botão de pausa some do LigaZap e ninguém entra em pausa pelo sistema. A escala abaixo continua valendo para o <b>alerta de pausa no computador</b>, que avisa o horário de cada pessoa (se os alertas estiverem ativados).',
    desligar: 'Desativar a pausa no LigaZap?\n\nO botão de pausa some para todos e quem estiver em pausa agora volta a ficar disponível (fica registrado no histórico com o seu nome). A escala continua avisando o horário pelo alerta do computador.',
  },
  alertas: {
    titulo: 'Alerta de pausa no computador',
    ligado: 'O alerta do computador avisa antes da pausa, no horário da escala, perto do fim e quando o tempo é excedido.',
    desligado: 'O alerta do computador não avisa mais as pausas (antes, no horário, perto do fim nem o excedido). Ele continua mostrando os lembretes pessoais de cada atendente.',
    desligar: 'Desativar os alertas de pausa?\n\nOs computadores deixam de avisar a pausa (antes, no horário, perto do fim e o excedido) em até 1 minuto. Os lembretes pessoais continuam chegando.',
  },
};

function renderizarControle(qual) {
  const el = $(`controle-${qual}`);
  const ligado = controlesPausa()[qual];
  const c = CONTROLES[qual];
  const gestor = ctx.podeConfigurar();
  el.classList.toggle('desligado', !ligado);
  el.innerHTML = `
    <span class="controle-icone" aria-hidden="true">${icone(qual === 'pausas' ? 'pausa' : 'computador', 'w-5 h-5')}</span>
    <div class="flex-1 min-w-0">
      <div class="flex flex-wrap items-center gap-2"><b>${c.titulo}</b>
        <span class="controle-situacao">${ligado ? 'Ativado' : 'Desativado'}</span></div>
      <p>${ligado ? c.ligado : c.desligado}</p>
    </div>
    <div class="controle-botoes" role="group" aria-label="${escaparHtml(c.titulo)}">
      <button type="button" data-ligar="1" class="${ligado ? 'ativo' : ''}" aria-pressed="${ligado}" ${gestor ? '' : 'disabled'}>Ativar</button>
      <button type="button" data-ligar="0" class="${ligado ? '' : 'ativo'}" aria-pressed="${!ligado}" ${gestor ? '' : 'disabled'}>Desativar</button>
    </div>${gestor ? '' : '<p class="controle-quem">Só supervisor, gestor e administrador ativam ou desativam.</p>'}`;
  // Pausas desligadas: o cadastro e a escala continuam editáveis (a escala alimenta o alerta do computador)
  if (qual === 'alertas') {
    for (const el2 of $('form-alerta-pausa').elements) el2.disabled = !gestor || !ligado;
    $('form-alerta-pausa').classList.toggle('opacity-60', !ligado);
  }
}

async function mudarControle(ev) {
  const b = ev.target.closest('[data-ligar]');
  if (!b || b.disabled || b.classList.contains('ativo')) return;
  const qual = b.closest('[data-controle]').dataset.controle;
  const ligar = b.dataset.ligar === '1';
  if (!ligar && !await confirmar(CONTROLES[qual].desligar, { ok: 'Desativar', perigo: true })) return;
  b.disabled = true;
  const { error } = await supabase.rpc('definir_controles_pausa', qual === 'pausas' ? { p_pausas_ativas: ligar } : { p_alertas_ativos: ligar });
  b.disabled = false;
  if (error) return toast(error.message, 'erro', 6000);
  definirControles({ [qual]: ligar });
  renderizarControle(qual);
  renderizarComoComecar();
  if (qual === 'alertas') renderizarTiposAlerta();
  toast(`${CONTROLES[qual].titulo}: ${ligar ? 'ativado' : 'desativado'}.`, 'sucesso', 3000);
}

// ---------------------------------------------------------------- Configurações → Controles de Alertas
function renderizarTiposAlerta() {
  const iv = intervalosAlerta();
  const ligado = controlesPausa().alertas;
  const pausas = controlesPausa().pausas;
  const itens = [
    ['relogio', 'Aviso prévio', iv.previa > 0 ? `${iv.previa} min antes da pausa da escala: "Sua pausa começa em ${iv.previa} minutos", com contagem regressiva.` : 'Desligado (0 min).', ligado && iv.previa > 0],
    ['pausa', 'Horário da pausa', `No horário da escala: mensagem formal com o horário de início e fim, ${pausas ? 'com os botões <b>Iniciar pausa agora</b> e <b>Adiar 5 minutos</b>' : 'só com <b>Estou ciente</b> e <b>Adiar 5 minutos</b> (as pausas do LigaZap estão desativadas, então não há pausa para iniciar)'}.`, ligado],
    ['repetir', 'Novo horário', 'Depois de <b>Adiar 5 minutos</b>, avisa de novo no novo horário e informa quantas vezes a pausa já foi adiada.', ligado],
    ['play', 'Início da pausa', 'Ao iniciar, informa o motivo, o limite e o horário previsto de retorno.', ligado && pausas],
    ['alerta', 'Fim próximo', iv.aviso > 0 ? `${iv.aviso} min antes do fim do limite, avisa que a pausa está terminando.` : 'Desligado (0 min).', ligado && pausas && iv.aviso > 0],
    ['alerta', 'Tempo excedido', `Passou do limite: janela vermelha com o tempo excedido, ${iv.repetir > 0 ? `repetida a cada ${iv.repetir} min até a pessoa voltar` : 'mostrada uma vez (repetição desligada)'}.`, ligado && pausas],
    ['usuarios', 'Supervisão', 'Quando um supervisor, gestor ou administrador estende ou encerra a pausa (em <b>Equipe em pausa</b>), o computador da pessoa informa a mudança.', ligado && pausas],
    ['nota', 'Lembretes pessoais', 'Os lembretes criados por cada atendente aparecem no horário marcado. Continuam mesmo com os alertas de pausa desativados.', true],
  ];
  $('lista-tipos-alerta').innerHTML = itens.map(([ico, t, txt, on]) => `
    <li class="${on ? '' : 'inativo'}">
      <span class="alertas-tipo-icone" aria-hidden="true">${icone(ico, 'w-4 h-4')}</span>
      <div class="min-w-0"><b>${t}</b>${on ? '' : ' <small>desligado</small>'}<p>${txt}</p></div>
    </li>`).join('');
}

function renderizarAlertaEquipe() {
  const lista = $('lista-alerta-equipe');
  const pessoas = ctx.usuarios().filter((u) => u.ativo !== false).sort((a, b) => a.nome.localeCompare(b.nome));
  if (!pessoas.length) { lista.innerHTML = '<p class="text-sm text-suave">Nenhuma pessoa ativa.</p>'; return; }
  const contagem = { ativo: 0, desligado: 0, sem: 0 };
  for (const u of pessoas) contagem[situacaoAgente(u.id)]++;
  lista.innerHTML = `
    <p class="text-xs text-suave mb-2">${contagem.ativo} com o alerta ativo · ${contagem.desligado} sem sinal · ${contagem.sem} sem o alerta</p>
    ${pessoas.map((u) => `
      <div class="alertas-equipe-linha">
        <span class="avatar avatar-sm" aria-hidden="true">${conteudoAvatar(u.nome, u.avatar_url)}</span>
        <span class="flex-1 min-w-0 truncate text-sm">${escaparHtml(u.nome)}</span>
        ${seloAgente(u.id)}
      </div>`).join('')}`;
}

export async function carregarAlertasConfig() {
  const gestor = ctx.ehGestor(); // situação por pessoa: liderança; os tempos: só quem configura (renderizarControle)
  await recarregarAgente();
  const iv = intervalosAlerta();
  $('alerta-pausa-aviso').value = iv.aviso;
  $('alerta-pausa-repetir').value = iv.repetir;
  $('alerta-pausa-previa').value = iv.previa;
  renderizarControle('alertas');
  renderizarTiposAlerta();
  const blocoEquipe = document.querySelector('[data-so-gestor-alertas]');
  blocoEquipe.classList.toggle('hidden', !gestor);
  if (gestor) { await carregarAgentes(); renderizarAlertaEquipe(); }
}

async function salvarCampo(id, dados) {
  const { error } = await supabase.from('motivos').update(dados).eq('id', id);
  if (error) {
    toast(error.code === '23505' ? 'Já existe uma pausa com esse nome.' : error.code === '23514' ? 'Limite entre 1 e 480 minutos.' : error.message, 'erro');
    return carregarPausasConfig();
  }
  toast('Pausa atualizada.', 'sucesso', 1500);
  if ('ativo' in dados) await carregarPausasConfig();
}

function mudarPausa(ev) {
  const el = ev.target.closest('[data-campo-pausa]');
  if (!el) return;
  const id = el.closest('[data-pausa-id]').dataset.pausaId;
  const campo = el.dataset.campoPausa;
  if (campo === 'ativo') return salvarCampo(id, { ativo: el.checked });
  if (campo === 'nome') { const nome = el.value.trim(); return nome ? salvarCampo(id, { nome }) : carregarPausasConfig(); }
  if (campo === 'duracao_max_min') return salvarCampo(id, { duracao_max_min: el.value ? Number(el.value) : null });
  // Janela: só vale com início e fim; um sem o outro fica salvo e é ignorado até completar
  return salvarCampo(id, { [campo]: el.value || null });
}

async function excluirPausa(ev) {
  const b = ev.target.closest('[data-excluir-pausa]');
  if (!b) return;
  const m = pausasCfg.find((x) => x.id === b.dataset.excluirPausa);
  if (!await confirmar(`Excluir a pausa "${m.nome}"? O histórico de quem já usou continua nos registros. Para só esconder do menu, desmarque "Ativa".`)) return;
  const { error } = await supabase.from('motivos').delete().eq('id', m.id);
  if (error) return toast(error.message, 'erro');
  await carregarPausasConfig();
}

async function criarPausa(ev) {
  ev.preventDefault();
  const dados = {
    tipo: 'pausa',
    nome: $('pausa-nova-nome').value.trim(),
    duracao_max_min: $('pausa-nova-limite').value ? Number($('pausa-nova-limite').value) : null,
    horario_inicio: $('pausa-nova-inicio').value || null,
    horario_fim: $('pausa-nova-fim').value || null,
    ordem: pausasCfg.length + 1,
  };
  const { error } = await supabase.from('motivos').insert(dados);
  if (error) return toast(error.code === '23505' ? 'Já existe uma pausa com esse nome.' : error.message, 'erro');
  $('form-pausa').reset();
  toast('Pausa criada.', 'sucesso', 2000);
  await carregarPausasConfig();
}

// ---------------------------------------------------------------- escala por atendente
const diaIso = (d = new Date()) => ((d.getDay() + 6) % 7) + 1; // 1 = segunda … 7 = domingo
const minutosDoDia = (t) => { const [h, m] = hhmm(t).split(':').map(Number); return h * 60 + m; };
const minhaEscala = () => escala.filter((e) => e.usuario_id === ctx?.perfil()?.id);

/**
 * Janela em que a pausa escalada pode ser iniciada: de 10 min antes até o fim da duração. Confere a escala de
 * ontem, de hoje e de amanhã, para valer também no plantão noturno (23:30 + 60 min vai até 00:30; uma pausa às
 * 00:05 pode começar às 23:55 da véspera). O banco faz a mesma conta no fuso da empresa (definir_pausa).
 */
function janelaEscala(e, m, agora = new Date()) {
  const dur = e.duracao_min ?? m?.duracao_max_min ?? 60;
  const ini = minutosDoDia(e.horario);
  const atual = agora.getHours() * 60 + agora.getMinutes();
  const hoje = diaIso(agora);
  const aberta = [-1, 0, 1].some((d) => {
    const dia = ((hoje - 1 + d + 7) % 7) + 1;
    const base = d * 24 * 60;
    return e.dias.includes(dia) && atual >= base + ini - TOLERANCIA_MIN && atual <= base + ini + dur;
  });
  return { aberta, ini, fim: ini + dur, dur };
}

const hojeLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** Pausas da escala dispensadas hoje (o atendente vê as suas; o gestor, todas). */
async function carregarDispensas() {
  const { data } = await supabase.from('pausas_dispensas').select('escala_id').eq('data', hojeLocal());
  dispensas = new Set((data ?? []).map((d) => d.escala_id));
}

async function carregarEscala() {
  const [e, ud] = await Promise.all([
    supabase.from('pausas_escala').select('id, usuario_id, motivo_id, horario, duracao_min, dias, usuario:usuarios ( nome ), motivo:motivos ( nome, duracao_max_min, ativo )').order('horario'),
    supabase.from('usuario_departamentos').select('usuario_id, departamento_id'),
  ]);
  escala = e.error ? [] : e.data;
  await Promise.all([carregarDispensas(), ctx.ehGestor() ? carregarAgentes() : null]);
  equipesDe = new Map();
  for (const r of ud.data ?? []) {
    if (!equipesDe.has(r.usuario_id)) equipesDe.set(r.usuario_id, new Set());
    equipesDe.get(r.usuario_id).add(r.departamento_id);
  }
  if (!$('lista-escala').closest('.hidden')) renderizarEscalaConfig();
}

/** Gestor: último sinal do alerta no computador de cada pessoa da empresa (sem o token). */
async function carregarAgentes() {
  const { data } = await supabase.from('agentes_pausa').select('usuario_id, ultimo_uso_em, revogado_em, expira_em, versao')
    .is('revogado_em', null).gt('expira_em', new Date().toISOString());
  agentes = new Map();
  versoesAntigas = new Set();
  for (const a of data ?? []) {
    const t = a.ultimo_uso_em ? new Date(a.ultimo_uso_em).getTime() : 0;
    agentes.set(a.usuario_id, Math.max(agentes.get(a.usuario_id) ?? 0, t));
    if (a.versao && versaoAntiga(a.versao)) versoesAntigas.add(a.usuario_id);
  }
}
/** Versão do .exe abaixo da atual (o próprio alerta pede a atualização uma vez por dia). */
const VERSAO_ATUAL_AGENTE = [1, 4, 0];
function versaoAntiga(v) {
  const p = String(v).split('.').map(Number);
  if (p.length !== 3 || p.some(Number.isNaN)) return false;
  for (let i = 0; i < 3; i += 1) if (p[i] !== VERSAO_ATUAL_AGENTE[i]) return p[i] < VERSAO_ATUAL_AGENTE[i];
  return false;
}
/** "ativo" (sinal < 2,5 min), "desligado" (configurado sem sinal) ou "sem" (nunca configurado). */
function situacaoAgente(uid) {
  if (!agentes.has(uid)) return 'sem';
  return Date.now() - agentes.get(uid) < ONLINE_AGENTE_MS ? 'ativo' : 'desligado';
}
const SELO_AGENTE = {
  ativo: ['ok', 'Alerta no computador ativo'],
  desligado: ['aviso', 'Alerta no computador sem sinal: a pessoa pode não ser avisada'],
  sem: ['perigo', 'Sem o alerta no computador: a pessoa não recebe os avisos de pausa'],
};
const seloAgente = (uid) => {
  const [cls, txt] = SELO_AGENTE[situacaoAgente(uid)];
  const antiga = cls !== 'perigo' && versoesAntigas.has(uid)
    ? `<span class="selo-agente aviso" title="Este computador usa uma versão antiga do alerta. Peça para baixar de novo em Configurações → Minhas preferências.">versão antiga</span>` : '';
  return `<span class="selo-agente ${cls}" title="${escaparHtml(txt)}">${ic('computador', 'ic-so')}${cls === 'ok' ? 'alerta ativo' : cls === 'aviso' ? 'sem sinal' : 'sem alerta'}</span>${antiga}`;
};

/** Pares de pessoas da mesma equipe com pausas sobrepostas no dia escolhido. */
function conflitos(dia) {
  const doDia = escala.filter((e) => e.dias.includes(dia) && e.motivo?.ativo !== false)
    .map((e) => ({ ...e, ini: minutosDoDia(e.horario), fim: minutosDoDia(e.horario) + (e.duracao_min ?? e.motivo?.duracao_max_min ?? 60) }));
  const lista = [];
  for (let i = 0; i < doDia.length; i += 1) {
    for (let j = i + 1; j < doDia.length; j += 1) {
      const a = doDia[i]; const b = doDia[j];
      if (a.usuario_id === b.usuario_id) continue;
      const juntos = Math.min(a.fim, b.fim) - Math.max(a.ini, b.ini);
      const ea = equipesDe.get(a.usuario_id) ?? new Set();
      const comum = [...(equipesDe.get(b.usuario_id) ?? [])].some((d) => ea.has(d));
      if (juntos > 0 && comum) lista.push({ a, b, ini: Math.max(a.ini, b.ini), fim: Math.min(a.fim, b.fim) });
    }
  }
  return lista;
}

const hm = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

function renderizarEscalaConfig() {
  const gestor = ctx.ehGestor();         // liderança (supervisor, gestor e admin) monta e edita a escala
  const lideranca = ctx.ehGestor();      // dispensa a pausa do dia e vê o alerta de cada pessoa
  $('form-escala').classList.toggle('hidden', !gestor);
  $('escala-usuario').innerHTML = ctx.usuarios().filter((u) => u.ativo !== false)
    .map((u) => `<option value="${u.id}">${escaparHtml(u.nome)}</option>`).join('');
  $('escala-pausa').innerHTML = pausasCfg.filter((m) => m.ativo)
    .map((m) => `<option value="${m.id}">${escaparHtml(m.nome)}${m.duracao_max_min ? ` (${m.duracao_max_min} min)` : ''}</option>`).join('');
  const porUsuario = new Map();
  for (const e of escala) {
    if (!porUsuario.has(e.usuario_id)) porUsuario.set(e.usuario_id, []);
    porUsuario.get(e.usuario_id).push(e);
  }
  const item = (e) => {
    const dur = e.duracao_min ?? e.motivo?.duracao_max_min ?? 60;
    if (gestor && editandoEscala === e.id) {
      return `<span class="escala-item escala-editando" data-escala-id="${e.id}">
        <b>${escaparHtml(e.motivo?.nome ?? '')}</b>
        <input type="time" class="campo campo-sm" value="${hhmm(e.horario)}" data-editar-campo="horario" aria-label="Horário da pausa" required />
        <input type="number" class="campo campo-sm" min="1" max="480" value="${e.duracao_min ?? ''}" placeholder="${e.motivo?.duracao_max_min ?? 60}" data-editar-campo="duracao_min" aria-label="Duração em minutos (vazio = a da pausa)" title="Minutos (vazio = a duração da pausa)" />
        <button type="button" class="btn btn-primario btn-sm" data-salvar-escala="${e.id}">Salvar</button>
        <button type="button" class="btn btn-secundario btn-sm" data-cancelar-escala>Cancelar</button>
      </span>`;
    }
    return `<span class="escala-item ${e.motivo?.ativo === false ? 'opacity-50' : ''}">
          <b>${escaparHtml(e.motivo?.nome ?? '')}</b> ${hhmm(e.horario)} · ${dur} min
          <small>${e.dias.length === 7 ? 'todos os dias' : e.dias.map((d) => DIAS[d]).join(', ')}</small>
          ${lideranca && e.dias.includes(diaIso()) ? (dispensas.has(e.id)
    ? `<button type="button" class="escala-dispensa dispensada" data-dispensar-escala="${e.id}" data-desfazer="1" title="Desfazer a dispensa de hoje">Dispensada hoje · desfazer</button>`
    : `<button type="button" class="escala-dispensa" data-dispensar-escala="${e.id}" title="Só a liderança (supervisor, gestor e administrador): a pessoa não recebe o aviso desta pausa hoje">Dispensar hoje</button>`) : ''}
          ${gestor ? `<button type="button" class="escala-editar" data-editar-escala="${e.id}" title="Mudar o horário ou a duração">${ic('lapis', 'ic-so')}</button>
          <button type="button" data-remover-escala="${e.id}" title="Remover">${ic('fechar', 'ic-so')}</button>` : ''}
        </span>`;
  };
  $('lista-escala').innerHTML = porUsuario.size ? [...porUsuario.values()].map((itens) => `
    <div class="escala-pessoa">
      <div class="flex flex-wrap items-center gap-2"><b class="text-sm">${escaparHtml(itens[0].usuario?.nome ?? '—')}</b>${lideranca ? seloAgente(itens[0].usuario_id) : ''}</div>
      <div class="flex flex-wrap gap-1.5 mt-1">${itens.map(item).join('')}</div>
    </div>`).join('') : '<p class="text-sm text-suave">Ninguém escalado ainda. Sem escala, cada pausa segue só o limite e o horário gerais.</p>';
  renderizarLinhaDoTempo();
  renderizarComoComecar();
}

/**
 * "Como começar" (Controles de Pausas, só quem configura): os passos na ordem, cada um marcado quando já está feito.
 * O último passo (alerta no computador) só é conferido quando a liderança carregou o sinal dos computadores.
 */
function renderizarComoComecar() {
  const bloco = $('bloco-como-comecar');
  if (!bloco) return;
  const configura = ctx.podeConfigurar();
  bloco.classList.toggle('hidden', !configura);
  if (!configura) return;
  const ctrl = controlesPausa();
  const ativas = pausasCfg.filter((m) => m.ativo);
  const comAlerta = [...agentes.keys()].length;
  const passos = [
    [ctrl.pausas, 'Ative a pausa no LigaZap', 'Logo acima, em <b>Pausa no LigaZap</b>. Desativada, ninguém entra em pausa pelo sistema (a escala continua avisando pelo alerta do computador).'],
    [ativas.length > 0, 'Cadastre as pausas', 'Em <b>Nova pausa</b>: nome (ex.: Almoço, Lanche), limite em minutos e, se quiser, o horário em que pode ser usada.'],
    [escala.length > 0, 'Monte a escala de cada pessoa', 'Em <b>Escala de pausas por atendente</b> (você, o gestor ou o supervisor da equipe): horário, duração e dias. Com escala, a pessoa só inicia a pausa de 10 min antes até o fim do horário dela.'],
    [escala.length > 0 && !conflitos(diaIso()).length, 'Confira a linha do tempo', 'No fim da página: barras vermelhas = pessoas da mesma equipe paradas ao mesmo tempo. Ajuste os horários até não sobrar nenhuma.'],
    [ctrl.alertas && comAlerta > 0, 'Instale o alerta em cada computador', 'Em <b>Controles de Alertas</b>: ative os alertas, ajuste os tempos e peça para cada pessoa baixar o alerta já configurado em Minhas preferências (Windows; depois ele se atualiza sozinho).'],
  ];
  const feitos = passos.filter(([ok]) => ok).length;
  $('pausas-passos-resumo').textContent = feitos === passos.length ? 'Tudo pronto.' : `${feitos} de ${passos.length} feitos`;
  $('pausas-passos').innerHTML = passos.map(([ok, titulo, texto], i) => `
    <li class="${ok ? 'feito' : ''}">
      <span class="passo-num" aria-hidden="true">${ok ? icone('check', 'w-3.5 h-3.5') : i + 1}</span>
      <div class="min-w-0"><b>${titulo}</b>${ok ? ' <small>feito</small>' : ''}<p>${texto}</p>
        ${i === 4 && !ok ? '<button type="button" class="link text-xs" data-ir-alertas>Abrir Controles de Alertas</button>' : ''}</div>
    </li>`).join('');
}

function renderizarLinhaDoTempo() {
  const dia = Number($('escala-dia').value || diaIso());
  const doDia = escala.filter((e) => e.dias.includes(dia) && e.motivo?.ativo !== false);
  const pessoas = [...new Map(doDia.map((e) => [e.usuario_id, e.usuario?.nome ?? '—'])).entries()];
  const lista = conflitos(dia);
  if (!doDia.length) {
    $('linha-tempo-escala').innerHTML = '<p class="text-sm text-suave">Ninguém escalado neste dia.</p>';
    $('conflitos-escala').innerHTML = '';
    return;
  }
  const ini = Math.max(0, Math.min(...doDia.map((e) => minutosDoDia(e.horario))) - 30);
  const fim = Math.min(24 * 60, Math.max(...doDia.map((e) => minutosDoDia(e.horario) + (e.duracao_min ?? e.motivo?.duracao_max_min ?? 60))) + 30);
  const pos = (m) => ((m - ini) / (fim - ini)) * 100;
  const emConflito = new Set(lista.flatMap((c) => [c.a.id, c.b.id]));
  const marcas = [];
  for (let m = Math.ceil(ini / 60) * 60; m <= fim; m += 60) marcas.push(m);
  $('linha-tempo-escala').innerHTML = `
    <div class="lt-escala">
      <div class="lt-regua"><span></span><div>${marcas.map((m) => `<i style="left:${pos(m)}%">${hm(m)}</i>`).join('')}</div></div>
      ${pessoas.map(([uid, nome]) => `
        <div class="lt-linha"><span class="truncate" title="${escaparHtml(nome)}">${escaparHtml(nome)}</span>
          <div>${doDia.filter((e) => e.usuario_id === uid).map((e) => {
    const a = minutosDoDia(e.horario); const b = a + (e.duracao_min ?? e.motivo?.duracao_max_min ?? 60);
    const vira = b > 24 * 60; // plantão: termina depois da meia-noite (a régua mostra até 24:00)
    return `<b class="lt-barra ${emConflito.has(e.id) ? 'conflito' : ''}" style="left:${pos(a)}%;width:${pos(Math.min(b, fim)) - pos(a)}%"
      title="${escaparHtml(`${e.motivo?.nome}: ${hm(a)}–${hm(b)}${vira ? ' (do dia seguinte)' : ''}`)}">${escaparHtml(e.motivo?.nome ?? '')}${vira ? ' →' : ''}</b>`;
  }).join('')}</div></div>`).join('')}
    </div>`;
  $('conflitos-escala').innerHTML = lista.length
    ? `<p class="erro">${ic('alerta')}${lista.length} sobreposição(ões) na mesma equipe:</p><ul class="text-sm list-disc pl-5">${lista.map((c) => `<li><b>${escaparHtml(c.a.usuario?.nome)}</b> e <b>${escaparHtml(c.b.usuario?.nome)}</b> em pausa juntos das ${hm(c.ini)} às ${hm(c.fim)}</li>`).join('')}</ul>`
    : `<p class="text-sm" style="color:rgb(var(--cor-destaque-forte))">${ic('check_circulo')}Nenhuma sobreposição entre pessoas da mesma equipe neste dia.</p>`;
}

/** Gestor muda o horário ou a duração da pausa de alguém na escala (vale para os próximos avisos do computador). */
async function salvarEdicaoEscala(b) {
  const caixa = b.closest('[data-escala-id]');
  const horario = caixa.querySelector('[data-editar-campo="horario"]').value;
  const durTxt = caixa.querySelector('[data-editar-campo="duracao_min"]').value;
  const duracao = durTxt ? Number(durTxt) : null;
  if (!horario) return toast('Informe o horário da pausa.', 'aviso');
  if (duracao != null && (!Number.isInteger(duracao) || duracao < 1 || duracao > 480)) return toast('Duração de 1 a 480 minutos (ou vazio para usar a da pausa).', 'aviso');
  const id = caixa.dataset.escalaId;
  const atual = escala.find((x) => x.id === id);
  // Confere sobreposição na mesma equipe com o novo horário
  const copia = { ...atual, horario, duracao_min: duracao };
  const original = escala.indexOf(atual);
  escala[original] = copia;
  const choques = copia.dias.flatMap((d) => conflitos(d).filter((c) => c.a.id === id || c.b.id === id).map((c) => ({ ...c, d })));
  escala[original] = atual;
  if (choques.length && !await confirmar(`Atenção: ${choques.map((c) => `${DIAS[c.d]} ${hm(c.ini)}–${hm(c.fim)} com ${c.a.id === id ? c.b.usuario?.nome : c.a.usuario?.nome}`).join('; ')}.\n\nSão da mesma equipe e ficariam em pausa ao mesmo tempo. Salvar mesmo assim?`)) return;
  b.disabled = true;
  const { data, error } = await supabase.from('pausas_escala').update({ horario, duracao_min: duracao }).eq('id', id).select('id');
  b.disabled = false;
  if (error) return toast(error.code === '23505' ? 'Essa pessoa já tem essa pausa nesse horário.' : error.message, 'erro');
  if (!data?.length) return toast('Sem permissão para mudar esta escala.', 'erro');
  editandoEscala = null;
  toast(`Escala de ${atual.usuario?.nome ?? 'atendente'} atualizada: ${horario}${duracao ? ` por ${duracao} min` : ''}.`, 'sucesso', 3000);
  await carregarEscala();
  renderizarEscalaConfig();
}

async function adicionarEscala(ev) {
  ev.preventDefault();
  const dias = [...document.querySelectorAll('#form-escala [data-dia-escala].ativo')].map((b) => Number(b.dataset.diaEscala));
  if (!dias.length) return toast('Escolha pelo menos um dia.', 'aviso');
  const dados = {
    usuario_id: $('escala-usuario').value,
    motivo_id: $('escala-pausa').value,
    horario: $('escala-horario').value,
    duracao_min: $('escala-duracao').value ? Number($('escala-duracao').value) : null,
    dias,
  };
  if (!dados.usuario_id || !dados.motivo_id || !dados.horario) return toast('Escolha o atendente, a pausa e o horário.', 'aviso');
  // Avisa antes de gravar se vai sobrepor alguém da mesma equipe
  const m = pausasCfg.find((x) => x.id === dados.motivo_id);
  const teste = { id: 'novo', ...dados, motivo: { nome: m?.nome, duracao_max_min: m?.duracao_max_min, ativo: true }, usuario: { nome: ctx.usuarios().find((u) => u.id === dados.usuario_id)?.nome } };
  escala.push(teste);
  const choques = dias.flatMap((d) => conflitos(d).filter((c) => c.a.id === 'novo' || c.b.id === 'novo').map((c) => ({ ...c, d })));
  escala.pop();
  if (choques.length && !await confirmar(`Atenção: ${choques.map((c) => `${DIAS[c.d]} ${hm(c.ini)}–${hm(c.fim)} com ${c.a.id === 'novo' ? c.b.usuario?.nome : c.a.usuario?.nome}`).join('; ')}.\n\nSão da mesma equipe e ficariam em pausa ao mesmo tempo. Salvar mesmo assim?`)) return;
  const { error } = await supabase.from('pausas_escala').insert(dados);
  if (error) return toast(error.code === '23505' ? 'Essa pessoa já tem essa pausa nesse horário.' : error.message, 'erro');
  toast('Horário de pausa adicionado à escala.', 'sucesso', 2000);
  $('escala-horario').value = '';
  $('escala-duracao').value = '';
  await carregarEscala();
  renderizarEscalaConfig();
}

async function removerEscala(ev) {
  const ed = ev.target.closest('[data-editar-escala]');
  if (ed) { editandoEscala = ed.dataset.editarEscala; renderizarEscalaConfig(); $('lista-escala').querySelector('[data-editar-campo="horario"]')?.focus(); return; }
  if (ev.target.closest('[data-cancelar-escala]')) { editandoEscala = null; renderizarEscalaConfig(); return; }
  const sv = ev.target.closest('[data-salvar-escala]');
  if (sv) return salvarEdicaoEscala(sv);
  const d = ev.target.closest('[data-dispensar-escala]');
  if (d) {
    const desfazer = Boolean(d.dataset.desfazer);
    if (!desfazer && !await confirmar('Dispensar esta pausa hoje?\n\nA pessoa não recebe o aviso desta pausa hoje. Amanhã a escala volta ao normal.', { ok: 'Dispensar hoje' })) return;
    const { error } = await supabase.rpc('dispensar_pausa', { p_escala_id: d.dataset.dispensarEscala, p_dispensar: !desfazer });
    if (error) return toast(error.message, 'erro');
    toast(desfazer ? 'Dispensa desfeita: a pausa volta a ser avisada hoje.' : 'Pausa dispensada hoje.', 'sucesso', 3000);
    await carregarEscala();
    return renderizarEscalaConfig();
  }
  const b = ev.target.closest('[data-remover-escala]');
  if (!b || !await confirmar('Remover este horário da escala?')) return;
  const { error } = await supabase.from('pausas_escala').delete().eq('id', b.dataset.removerEscala);
  if (error) return toast(error.message, 'erro');
  await carregarEscala();
  renderizarEscalaConfig();
}
