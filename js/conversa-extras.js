/**
 * conversa-extras.js
 * Recursos do WhatsApp no chat:
 *   • reações com emoji (enviar e exibir as do cliente);
 *   • menu da mensagem (⌄): responder, reagir, copiar;
 *   • cartões de localização e de contato compartilhado;
 *   • velocidade do áudio (1x, 1,5x, 2x);
 *   • busca dentro da conversa;
 *   • conversas fixadas (até 3, guardadas neste navegador) e "digitando…" para o cliente;
 *   • encaminhar (para até 5 conversas suas), favoritas (⭐) e "Dados da mensagem".
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, fecharModal, formatarDataHora, icone, ic } from './utils.js';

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
  $('encaminhar-busca').addEventListener('input', renderizarDestinosEncaminhar);
  $('encaminhar-lista').addEventListener('change', contarEscolhidos);
  $('btn-encaminhar').addEventListener('click', encaminhar);
  $('lista-favoritas').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-abrir-fav]');
    if (b) { fecharModal($('modal-favoritas')); ctx.abrirAtendimento(b.dataset.abrirFav); }
  });
  carregarFavoritas();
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
        <span class="cartao-local-mapa" aria-hidden="true">${icone('localizacao', 'w-8 h-8')}</span>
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
          <span class="avatar avatar-sm">${icone('usuario', 'w-4 h-4')}</span>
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
  menu.querySelector('[data-acao-msg="favoritar"]').textContent = favoritas.has(m.id) ? 'Desfavoritar' : 'Favoritar';
  menu.querySelector('[data-acao-msg="dados"]').classList.toggle('hidden', m.remetente_tipo !== 'atendente');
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
  if (acao === 'encaminhar') abrirEncaminhar(m);
  if (acao === 'favoritar') alternarFavorita(m);
  if (acao === 'dados') abrirDados(m);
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

// ---------------------------------------------------------------- favoritas (⭐)
let favoritas = new Set();

async function carregarFavoritas() {
  const { data } = await supabase.from('mensagens_favoritas').select('mensagem_id');
  favoritas = new Set((data ?? []).map((f) => f.mensagem_id));
}

export const ehFavorita = (id) => favoritas.has(id);

async function alternarFavorita(m) {
  const era = favoritas.has(m.id);
  const { error } = era
    ? await supabase.from('mensagens_favoritas').delete().eq('mensagem_id', m.id)
    : await supabase.from('mensagens_favoritas').insert({ mensagem_id: m.id });
  if (error) return toast(error.message, 'erro');
  if (era) favoritas.delete(m.id); else favoritas.add(m.id);
  ctx.aoAtualizarMensagem(m);
  toast(era ? 'Removida das favoritas.' : 'Mensagem favoritada.', 'sucesso', 1500);
}

export async function abrirFavoritas() {
  abrirModal($('modal-favoritas'));
  const el = $('lista-favoritas');
  el.innerHTML = '<div class="spinner mx-auto"></div>';
  const { data, error } = await supabase.from('mensagens_favoritas')
    .select('criado_em, mensagem:mensagens ( id, conteudo, enviado_em, atendimento_id, remetente_tipo, remetente_nome, atendimento:atendimentos ( codigo_ticket, contato:contatos ( nome ) ) )')
    .order('criado_em', { ascending: false }).limit(200);
  if (error) { el.innerHTML = `<p class="erro">${escaparHtml(error.message)}</p>`; return; }
  const lista = (data ?? []).filter((f) => f.mensagem);
  el.innerHTML = lista.length ? lista.map(({ mensagem: m }) => `
    <button type="button" class="fav-item" data-abrir-fav="${m.atendimento_id}">
      <span class="text-xs text-suave flex justify-between gap-2">
        <span class="truncate">${escaparHtml(m.atendimento?.contato?.nome ?? '')} · ${escaparHtml(m.atendimento?.codigo_ticket ?? '')}</span>
        <span class="shrink-0">${escaparHtml(formatarDataHora(m.enviado_em))}</span></span>
      <span class="block text-sm mt-0.5"><b>${escaparHtml(m.remetente_tipo === 'cliente' ? 'Cliente' : (m.remetente_nome || 'Equipe'))}:</b>
        ${escaparHtml(m.conteudo.slice(0, 220))}${m.conteudo.length > 220 ? '…' : ''}</span>
    </button>`).join('')
    : '<p class="text-sm text-suave text-center py-6">Nenhuma mensagem favoritada. Use o menu ⌄ de uma mensagem → Favoritar.</p>';
}

// ---------------------------------------------------------------- dados da mensagem
function abrirDados(m) {
  const linha = (rotulo, quando, icone) => `<div class="dados-linha"><span>${icone} ${rotulo}</span><b>${quando ? escaparHtml(formatarDataHora(quando)) : '—'}</b></div>`;
  $('dados-previa').textContent = m.conteudo.slice(0, 300);
  $('dados-linhas').innerHTML = [
    linha('Criada no painel', m.enviado_em, ic('relogio', 'ic-so')),
    linha('Enviada ao WhatsApp', m.wa_message_id ? (m.processado_em || m.enviado_em) : null, '✓'),
    linha('Entregue', m.entregue_em, '✓✓'),
    linha('Lida', m.lida_em, '<span class="tick-lida">✓✓</span>'),
  ].join('') + (m.status_leitura === 'erro' ? `<p class="erro mt-2">${ic('alerta')}${escaparHtml(m.erro_detalhe || 'Falha no envio')}</p>` : '')
    + (m.encaminhada ? '<p class="text-xs text-suave mt-2">↪ Mensagem encaminhada</p>' : '');
  abrirModal($('modal-dados-msg'));
}

// ---------------------------------------------------------------- encaminhar
let paraEncaminhar = null;
const MAX_ENCAMINHAR = 5;

function abrirEncaminhar(m) {
  paraEncaminhar = m;
  $('encaminhar-busca').value = '';
  $('encaminhar-previa').textContent = m.conteudo.slice(0, 200);
  renderizarDestinosEncaminhar();
  abrirModal($('modal-encaminhar'));
}

function renderizarDestinosEncaminhar() {
  const termo = $('encaminhar-busca').value.trim().toLowerCase();
  const opcoes = ctx.conversasParaEncaminhar()
    .filter((a) => !termo || (a.contato?.nome ?? '').toLowerCase().includes(termo) || (a.codigo_ticket ?? '').includes(termo));
  $('encaminhar-lista').innerHTML = opcoes.length ? opcoes.map((a) => `
    <label class="enc-item"><input type="checkbox" value="${a.id}" />
      <span class="min-w-0 flex-1"><b class="block truncate">${escaparHtml(a.contato?.nome ?? 'Contato')}</b>
        <small class="text-suave">${escaparHtml(a.codigo_ticket)} · ${escaparHtml(a.departamento?.nome ?? 'Fila geral')}</small></span></label>`).join('')
    : '<p class="text-xs text-suave p-2">Nenhuma conversa sua com a janela de 24 h aberta. Para falar com quem está fora da janela, use um modelo aprovado.</p>';
  contarEscolhidos();
}

function contarEscolhidos() {
  const n = document.querySelectorAll('#encaminhar-lista input:checked').length;
  $('btn-encaminhar').disabled = !n || n > MAX_ENCAMINHAR;
  $('btn-encaminhar').textContent = n > MAX_ENCAMINHAR ? `Máximo ${MAX_ENCAMINHAR}` : `Encaminhar${n ? ` (${n})` : ''}`;
}

async function encaminhar() {
  const m = paraEncaminhar;
  const ids = [...document.querySelectorAll('#encaminhar-lista input:checked')].map((i) => i.value).slice(0, MAX_ENCAMINHAR);
  if (!m || !ids.length) return;
  $('btn-encaminhar').disabled = true;
  let ok = 0;
  for (const atId of ids) {
    const nova = { atendimento_id: atId, encaminhada: true, conteudo: m.tipo === 'template' ? m.conteudo : (m.midia_caminho ? '' : m.conteudo) };
    if (m.midia_caminho) {
      // O arquivo precisa ficar na pasta do atendimento de destino (regra do banco e do Storage)
      const nome = m.midia_caminho.split('/').pop();
      const destino = `${ctx.empresaId()}/${atId}/${crypto.randomUUID()}-${nome}`;
      const { error: e1 } = await supabase.storage.from('midias').copy(m.midia_caminho, destino);
      if (e1) { toast(`Não foi possível copiar o arquivo: ${e1.message}`, 'erro'); continue; }
      Object.assign(nova, { midia_caminho: destino, midia_mime: m.midia_mime, midia_nome: m.midia_nome, midia_tamanho: m.midia_tamanho });
      const legenda = m.conteudo && !/^(📷 Imagem|🎬 Vídeo|🎤 |🎵 |📄 |💟 )/u.test(m.conteudo) ? m.conteudo : '';
      nova.conteudo = legenda;
    }
    const { error } = await supabase.from('mensagens').insert(nova);
    if (error) toast(`Falha ao encaminhar: ${error.message}`, 'erro', 6000); else ok += 1;
  }
  fecharModal($('modal-encaminhar'));
  if (ok) toast(`Mensagem encaminhada para ${ok} conversa(s).`, 'sucesso', 2500);
}
