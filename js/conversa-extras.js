/**
 * conversa-extras.js
 * Recursos do WhatsApp no chat:
 *   • reações com emoji (enviar e exibir as do cliente);
 *   • menu da mensagem (⌄): responder, reagir, copiar;
 *   • cartões de localização e de contato compartilhado;
 *   • velocidade do áudio (1x, 1,5x, 2x);
 *   • busca dentro da conversa;
 *   • conversas fixadas (até 3, guardadas neste navegador) e "digitando…" para o cliente.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast } from './utils.js';

const $ = (id) => document.getElementById(id);
export const REACOES_RAPIDAS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

let ctx = null;

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.atual            atendimento aberto
 * @param {() => Array} opcoes.mensagens         mensagens carregadas
 * @param {(id: string) => void} opcoes.responderA
 * @param {() => boolean} opcoes.podeEnviar      pode responder e a janela de 24 h está aberta
 * @param {(m: object) => void} opcoes.aoAtualizarMensagem
 * @param {(preset: object) => void} opcoes.iniciarConversa
 * @param {() => void} opcoes.aoMudarFixadas
 */
export function inicializarExtras(opcoes) {
  ctx = opcoes;
  $('menu-mensagem').addEventListener('click', acaoMenuMensagem);
  $('barra-reacoes').addEventListener('click', escolherReacao);
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#menu-mensagem, [data-menu-msg]')) $('menu-mensagem').classList.add('hidden');
    if (!ev.target.closest('#barra-reacoes, [data-reagir], [data-acao-msg="reagir"]')) $('barra-reacoes').classList.add('hidden');
  });
  $('btn-buscar-chat').addEventListener('click', alternarBusca);
  $('busca-chat-texto').addEventListener('input', buscar);
  $('busca-chat-texto').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); irPara(ev.shiftKey ? -1 : 1); }
    if (ev.key === 'Escape') fecharBusca();
  });
  $('busca-chat-anterior').addEventListener('click', () => irPara(-1));
  $('busca-chat-proxima').addEventListener('click', () => irPara(1));
  $('busca-chat-fechar').addEventListener('click', fecharBusca);
  $('input-mensagem').addEventListener('input', avisarDigitando);
}

/** Cliques dentro da área de mensagens que este módulo trata. Devolve true se tratou. */
export function cliqueExtras(ev) {
  const menu = ev.target.closest('[data-menu-msg]');
  if (menu) { abrirMenuMensagem(menu); return true; }
  const reagir = ev.target.closest('[data-reagir]');
  if (reagir) { abrirReacoes(reagir.dataset.reagir, reagir); return true; }
  const vel = ev.target.closest('[data-vel]');
  if (vel) {
    const audio = vel.parentElement.querySelector('audio');
    const proxima = { 1: 1.5, 1.5: 2, 2: 1 }[audio.playbackRate] ?? 1;
    audio.playbackRate = proxima;
    vel.textContent = `${String(proxima).replace('.', ',')}x`;
    return true;
  }
  const conversar = ev.target.closest('[data-conversar-numero]');
  if (conversar) {
    const n = conversar.dataset.conversarNumero;
    const br = n.startsWith('55') && (n.length === 12 || n.length === 13);
    ctx.iniciarConversa({ ddi: br ? '55' : '', numero: br ? n.slice(2) : n });
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- exibição
/** Reações abaixo do balão (cliente e empresa), como no WhatsApp. */
export function htmlReacoes(m) {
  const lista = [
    m.reacao_cliente ? [m.reacao_cliente, 'Reação do cliente'] : null,
    m.reacao_equipe ? [m.reacao_equipe, 'Reação da empresa'] : null,
  ].filter(Boolean);
  if (!lista.length) return '';
  return `<div class="reacoes">${lista.map(([e, t]) => `<span title="${t}">${escaparHtml(e)}</span>`).join('')}</div>`;
}

const numero = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/** Cartão de localização ou de contato compartilhado. Vazio para os outros tipos. */
export function htmlCartaoEspecial(m) {
  const d = m.dados;
  if (m.tipo === 'location' && d) {
    const lat = numero(d.latitude);
    const lng = numero(d.longitude);
    if (lat === null || lng === null) return '';
    const url = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
    return `
      <a class="cartao-local" href="${url}" target="_blank" rel="noopener noreferrer">
        <span class="cartao-local-mapa" aria-hidden="true">📍</span>
        <span class="min-w-0">
          <b class="block truncate">${escaparHtml(d.nome || 'Localização')}</b>
          ${d.endereco ? `<small class="block">${escaparHtml(d.endereco)}</small>` : ''}
          <small class="cartao-link">Abrir no mapa</small>
        </span>
      </a>`;
  }
  if (m.tipo === 'contacts' && Array.isArray(d?.contatos)) {
    return d.contatos.map((c) => {
      const tel = c.telefones?.[0];
      const digitos = String(tel?.wa_id || tel?.numero || '').replace(/\D/g, '');
      return `
        <div class="cartao-contato">
          <span class="avatar avatar-sm">👤</span>
          <span class="min-w-0 flex-1">
            <b class="block truncate">${escaparHtml(c.nome || 'Contato')}</b>
            <small class="block truncate">${escaparHtml(tel?.numero || '')}${c.empresa ? ` · ${escaparHtml(c.empresa)}` : ''}</small>
          </span>
          ${digitos.length >= 8 ? `<button type="button" class="cartao-link" data-conversar-numero="${digitos}">Conversar</button>` : ''}
        </div>`;
    }).join('');
  }
  return '';
}

/** Esconde o texto automático quando o cartão já mostra o conteúdo. */
export function temCartao(m) {
  return (m.tipo === 'location' || m.tipo === 'contacts') && Boolean(m.dados);
}

// ---------------------------------------------------------------- menu da mensagem
let idMsgMenu = null;

function posicionar(el, alvo) {
  el.classList.remove('hidden');
  const r = alvo.getBoundingClientRect();
  const x = Math.max(8, Math.min(r.right - el.offsetWidth, window.innerWidth - el.offsetWidth - 8));
  const y = r.bottom + el.offsetHeight + 8 > window.innerHeight ? r.top - el.offsetHeight - 4 : r.bottom + 4;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
}

function abrirMenuMensagem(botao) {
  idMsgMenu = botao.dataset.menuMsg;
  const m = ctx.mensagens().find((x) => x.id === idMsgMenu);
  if (!m) return;
  const menu = $('menu-mensagem');
  menu.querySelector('[data-acao-msg="reagir"]').classList.toggle('hidden', !m.wa_message_id || !ctx.podeEnviar());
  menu.querySelector('[data-acao-msg="responder"]').classList.toggle('hidden', !ctx.podeEnviar());
  posicionar(menu, botao);
}

async function acaoMenuMensagem(ev) {
  const acao = ev.target.closest('[data-acao-msg]')?.dataset.acaoMsg;
  if (!acao) return;
  const m = ctx.mensagens().find((x) => x.id === idMsgMenu);
  $('menu-mensagem').classList.add('hidden');
  if (!m) return;
  if (acao === 'responder') ctx.responderA(m.id);
  if (acao === 'reagir') abrirReacoes(m.id, document.querySelector(`[data-msg-id="${CSS.escape(m.id)}"] .bolha`));
  if (acao === 'copiar') {
    try { await navigator.clipboard.writeText(m.conteudo); toast('Mensagem copiada.', 'sucesso', 1500); } catch { toast('Não foi possível copiar.', 'erro'); }
  }
}

// ---------------------------------------------------------------- reações
let idMsgReacao = null;

function abrirReacoes(id, alvo) {
  const m = ctx.mensagens().find((x) => x.id === id);
  if (!m) return;
  if (!ctx.podeEnviar()) return toast('Assuma o atendimento (com a janela de 24 h aberta) para reagir.', 'aviso');
  if (!m.wa_message_id) return toast('Esta mensagem ainda não chegou ao WhatsApp do cliente.', 'aviso');
  idMsgReacao = id;
  const barra = $('barra-reacoes');
  barra.innerHTML = REACOES_RAPIDAS.map((e) => `<button type="button" data-emoji="${e}" class="${m.reacao_equipe === e ? 'ativa' : ''}" title="Reagir com ${e}">${e}</button>`).join('')
    + (m.reacao_equipe ? '<button type="button" data-emoji="" title="Tirar a reação" class="tirar">✕</button>' : '');
  posicionar(barra, alvo);
}

async function escolherReacao(ev) {
  const b = ev.target.closest('[data-emoji]');
  if (!b || !idMsgReacao) return;
  $('barra-reacoes').classList.add('hidden');
  const m = ctx.mensagens().find((x) => x.id === idMsgReacao);
  const emoji = b.dataset.emoji || null;
  const anterior = m.reacao_equipe;
  m.reacao_equipe = emoji === anterior ? null : emoji; // clicar na mesma reação tira
  ctx.aoAtualizarMensagem(m);
  const { error } = await supabase.rpc('reagir_mensagem', { p_mensagem_id: m.id, p_emoji: m.reacao_equipe });
  if (error) {
    m.reacao_equipe = anterior;
    ctx.aoAtualizarMensagem(m);
    toast(error.message, 'erro');
  }
}

// ---------------------------------------------------------------- busca na conversa
let achados = [];
let posAchado = -1;
const normalizar = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function alternarBusca() {
  const barra = $('busca-chat');
  if (!barra.classList.contains('hidden')) return fecharBusca();
  barra.classList.remove('hidden');
  $('busca-chat-texto').focus();
}

export function fecharBusca() {
  $('busca-chat').classList.add('hidden');
  $('busca-chat-texto').value = '';
  achados = [];
  posAchado = -1;
  marcarAchados();
}

function buscar() {
  const termo = normalizar($('busca-chat-texto').value.trim());
  achados = termo.length < 2 ? []
    : ctx.mensagens().filter((m) => m.remetente_tipo !== 'sistema' && normalizar(m.conteudo).includes(termo)).map((m) => m.id);
  posAchado = achados.length ? achados.length - 1 : -1; // começa pela mais recente, como no WhatsApp
  marcarAchados();
}

function irPara(passo) {
  if (!achados.length) return;
  posAchado = (posAchado + passo + achados.length) % achados.length;
  marcarAchados();
}

/** Reaplica os destaques (também depois de redesenhar as mensagens). */
export function marcarAchados() {
  document.querySelectorAll('.msg-linha.achada, .msg-linha.achada-atual').forEach((el) => el.classList.remove('achada', 'achada-atual'));
  const termo = $('busca-chat-texto').value.trim();
  $('busca-chat-contador').textContent = termo.length < 2 ? '' : achados.length ? `${posAchado + 1} de ${achados.length}` : 'Nada encontrado';
  achados.forEach((id, i) => {
    const el = document.querySelector(`[data-msg-id="${CSS.escape(id)}"]`);
    if (!el) return;
    el.classList.add(i === posAchado ? 'achada-atual' : 'achada');
    if (i === posAchado) el.scrollIntoView({ block: 'center' });
  });
}

// ---------------------------------------------------------------- conversas fixadas
const CHAVE_FIXADAS = 'ligazap.fixadas';
const MAX_FIXADAS = 3;

export function fixadas() {
  try { return JSON.parse(localStorage.getItem(CHAVE_FIXADAS) ?? '[]'); } catch { return []; }
}

export function alternarFixada(id) {
  let lista = fixadas();
  if (lista.includes(id)) lista = lista.filter((x) => x !== id);
  else if (lista.length >= MAX_FIXADAS) return toast(`Você pode fixar até ${MAX_FIXADAS} conversas.`, 'aviso');
  else lista = [id, ...lista];
  try { localStorage.setItem(CHAVE_FIXADAS, JSON.stringify(lista)); } catch { /* sem armazenamento */ }
  ctx.aoMudarFixadas();
}

// ---------------------------------------------------------------- "digitando…"
let ultimoAviso = 0;
function avisarDigitando() {
  const a = ctx.atual();
  if (!a || !ctx.podeEnviar() || !$('input-mensagem').value.trim()) return;
  if (Date.now() - ultimoAviso < 20000) return; // o banco também limita a 1 aviso a cada 20 s
  ultimoAviso = Date.now();
  supabase.rpc('sinalizar_digitando', { p_atendimento_id: a.id }).then(({ error }) => {
    if (error) console.warn('digitando:', error.message);
  });
}
