/**
 * respostas.js
 * Respostas rápidas (mensagens predefinidas):
 *   • "/" no início do campo de mensagem abre as sugestões (↑ ↓ escolhem, Enter/Tab inserem, Esc fecha);
 *   • lista com busca no painel de detalhes (clique insere no campo);
 *   • cadastro na aba "Respostas rápidas" das Configurações (admin e supervisor).
 * Variáveis: {{cliente}} (primeiro nome do contato) e {{atendente}} (seu codinome, ou o nome).
 * As respostas podem ser organizadas em grupos (ex.: "Agendamento", "Exames"); sem grupo = "Geral".
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast } from './utils.js';

const $ = (id) => document.getElementById(id);
let respostas = [];
let ctx = null;
let sugestoes = [];
let indice = 0;

/**
 * @param {object} opcoes
 * @param {() => {cliente?: string, atendente?: string}} opcoes.obterNomes
 * @param {(texto: string) => void} opcoes.inserirNoCampo
 * @param {() => boolean} opcoes.podeGerenciar
 */
export function inicializarRespostas(opcoes) {
  ctx = opcoes;
  const input = $('input-mensagem');
  input.addEventListener('input', atualizarSugestoes);
  // Captura: roda antes do "Enter envia" do app.js quando as sugestões estão abertas
  input.addEventListener('keydown', teclaNoCampo, true);
  input.addEventListener('blur', () => setTimeout(fecharSugestoes, 150));
  $('sugestoes-respostas').addEventListener('mousedown', (ev) => {
    const item = ev.target.closest('[data-indice]');
    if (!item) return;
    ev.preventDefault();
    escolher(Number(item.dataset.indice));
  });
  $('busca-respostas').addEventListener('input', renderizarPainel);
  $('det-respostas').addEventListener('click', (ev) => {
    const item = ev.target.closest('[data-resposta]');
    const r = respostas.find((x) => x.id === item?.dataset.resposta);
    if (r) ctx.inserirNoCampo(preencher(r.conteudo));
  });
  $('lista-respostas-config').addEventListener('click', cliqueNaConfig);
  $('form-resposta').addEventListener('submit', salvarResposta);
  $('btn-limpar-resposta').addEventListener('click', limparFormulario);
}

export async function carregarRespostas() {
  const { data, error } = await supabase.from('respostas_rapidas').select('id, atalho, conteudo, grupo').order('atalho');
  if (error) {
    console.warn('Respostas rápidas indisponíveis:', error.message);
    respostas = [];
  } else {
    respostas = data;
  }
  renderizarPainel();
  renderizarConfig();
}

/** Troca {{cliente}} e {{atendente}}. Nome do cliente que é só telefone vira vazio. */
export function preencher(texto) {
  const { cliente = '', atendente = '' } = ctx?.obterNomes() ?? {};
  const primeiro = /^[+\d\s()-]+$/.test(cliente) ? '' : cliente.trim().split(/\s+/)[0] ?? '';
  return texto
    .replaceAll('{{cliente}}', primeiro)
    .replaceAll('{{atendente}}', atendente)
    .replace(/\s+([,.!?])/g, '$1')
    .trim();
}

const GERAL = 'Geral';
const nomeGrupo = (r) => r.grupo?.trim() || GERAL;

/** Agrupa mantendo "Geral" por último e os demais em ordem alfabética. */
function agrupar(lista) {
  const mapa = new Map();
  for (const r of lista) {
    if (!mapa.has(nomeGrupo(r))) mapa.set(nomeGrupo(r), []);
    mapa.get(nomeGrupo(r)).push(r);
  }
  return [...mapa].sort(([a], [b]) => (a === GERAL) - (b === GERAL) || a.localeCompare(b, 'pt-BR'));
}

// ---------------------------------------------------------------- sugestões do "/"
function atualizarSugestoes() {
  const valor = $('input-mensagem').value;
  const m = /^\/([^\s]*)$/.exec(valor);
  if (!m) return fecharSugestoes();
  const termo = m[1].toLowerCase();
  sugestoes = respostas
    .filter((r) => r.atalho.startsWith(termo) || (termo.length >= 2 && `${r.conteudo} ${r.grupo ?? ''}`.toLowerCase().includes(termo)))
    .slice(0, 8);
  indice = 0;
  renderizarSugestoes();
}

function renderizarSugestoes() {
  const el = $('sugestoes-respostas');
  if (!sugestoes.length) {
    el.innerHTML = `<div class="sugestao text-suave">${respostas.length
      ? 'Nenhuma resposta com esse atalho.'
      : 'Nenhuma resposta rápida cadastrada (Configurações → Respostas rápidas).'}</div>`;
  } else {
    el.innerHTML = sugestoes.map((r, i) => `
      <button type="button" class="sugestao ${i === indice ? 'ativa' : ''}" data-indice="${i}" role="option">
        <span class="sugestao-atalho">/${escaparHtml(r.atalho)}</span>${r.grupo ? ` <span class="sugestao-grupo">${escaparHtml(r.grupo)}</span>` : ''}
        <span class="sugestao-texto">${escaparHtml(r.conteudo.slice(0, 120))}</span>
      </button>`).join('');
  }
  el.classList.remove('hidden');
}

function fecharSugestoes() {
  sugestoes = [];
  $('sugestoes-respostas').classList.add('hidden');
}

const sugestoesAbertas = () => !$('sugestoes-respostas').classList.contains('hidden');

function teclaNoCampo(ev) {
  if (!sugestoesAbertas()) return;
  const parar = () => { ev.preventDefault(); ev.stopImmediatePropagation(); };
  if (ev.key === 'Escape') { parar(); fecharSugestoes(); return; }
  if (!sugestoes.length) return;
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    parar();
    indice = (indice + (ev.key === 'ArrowDown' ? 1 : -1) + sugestoes.length) % sugestoes.length;
    renderizarSugestoes();
  } else if (ev.key === 'Enter' || ev.key === 'Tab') {
    parar();
    escolher(indice);
  }
}

function escolher(i) {
  const r = sugestoes[i];
  fecharSugestoes();
  if (r) ctx.inserirNoCampo(preencher(r.conteudo), { substituir: true });
}

// ---------------------------------------------------------------- painel lateral
function renderizarPainel() {
  const termo = $('busca-respostas').value.trim().toLowerCase();
  const lista = respostas.filter((r) => !termo || r.atalho.includes(termo)
    || `${r.conteudo} ${r.grupo ?? ''}`.toLowerCase().includes(termo));
  const grupos = agrupar(lista);
  const item = (r) => `
        <button type="button" class="item-resposta" data-resposta="${r.id}" title="Inserir no campo de mensagem">
          <span class="sugestao-atalho">/${escaparHtml(r.atalho)}</span>
          <span class="sugestao-texto">${escaparHtml(r.conteudo.slice(0, 90))}${r.conteudo.length > 90 ? '…' : ''}</span>
        </button>`;
  $('det-respostas').innerHTML = !lista.length
    ? `<p class="text-xs text-suave">${respostas.length ? 'Nada encontrado.' : 'Nenhuma resposta cadastrada.'}</p>`
    : grupos.length === 1 && grupos[0][0] === GERAL
      ? lista.map(item).join('')
      : grupos.map(([g, rs]) => `
        <details class="grupo-respostas" ${termo || grupos.length <= 3 ? 'open' : ''}>
          <summary>${escaparHtml(g)} <span class="text-suave font-normal">(${rs.length})</span></summary>
          ${rs.map(item).join('')}
        </details>`).join('');
}

// ---------------------------------------------------------------- configurações
function renderizarConfig() {
  const gerencia = ctx?.podeGerenciar();
  $('form-resposta').classList.toggle('hidden', !gerencia);
  $('grupos-respostas').innerHTML = [...new Set(respostas.map((r) => r.grupo).filter(Boolean))]
    .map((g) => `<option value="${escaparHtml(g)}"></option>`).join('');
  $('lista-respostas-config').innerHTML = respostas.length
    ? agrupar(respostas).map(([g, rs]) => `<p class="secao-titulo mt-3 mb-1">${escaparHtml(g)}</p>${rs.map((r) => `
        <div class="flex items-start gap-2 p-2 rounded-lg hover:bg-elevado">
          <div class="flex-1 min-w-0 text-sm">
            <span class="sugestao-atalho">/${escaparHtml(r.atalho)}</span>
            <span class="sugestao-texto whitespace-pre-wrap">${escaparHtml(r.conteudo)}</span>
          </div>
          ${gerencia ? `
            <button type="button" class="link text-xs" data-editar="${r.id}">Editar</button>
            <button type="button" class="text-xs text-red-400" data-apagar="${r.id}">Apagar</button>` : ''}
        </div>`).join('')}`).join('')
    : '<p class="text-sm text-suave">Nenhuma resposta rápida ainda. Crie a primeira abaixo.</p>';
}

async function cliqueNaConfig(ev) {
  const editar = ev.target.closest('[data-editar]');
  const apagar = ev.target.closest('[data-apagar]');
  if (editar) {
    const r = respostas.find((x) => x.id === editar.dataset.editar);
    $('resposta-id').value = r.id;
    $('resposta-atalho').value = r.atalho;
    $('resposta-conteudo').value = r.conteudo;
    $('resposta-grupo').value = r.grupo ?? '';
    $('resposta-atalho').focus();
  } else if (apagar) {
    const r = respostas.find((x) => x.id === apagar.dataset.apagar);
    if (!confirm(`Apagar a resposta /${r.atalho}?`)) return;
    const { error } = await supabase.from('respostas_rapidas').delete().eq('id', r.id);
    if (error) return toast(error.message, 'erro');
    await carregarRespostas();
  }
}

function limparFormulario() {
  $('form-resposta').reset();
  $('resposta-id').value = '';
  $('erro-resposta').classList.add('hidden');
}

async function salvarResposta(ev) {
  ev.preventDefault();
  const id = $('resposta-id').value;
  const dados = {
    atalho: $('resposta-atalho').value.trim().toLowerCase().replace(/^\//, ''),
    conteudo: $('resposta-conteudo').value.trim(),
    grupo: $('resposta-grupo').value.trim() || null,
  };
  const erro = $('erro-resposta');
  erro.classList.add('hidden');
  const { error } = id
    ? await supabase.from('respostas_rapidas').update(dados).eq('id', id)
    : await supabase.from('respostas_rapidas').insert(dados);
  if (error) {
    erro.textContent = error.code === '23505' ? `Já existe uma resposta com o atalho /${dados.atalho}.`
      : error.code === '23514' ? 'Atalho inválido: use letras minúsculas, números, - e _ (até 30).'
        : error.message;
    erro.classList.remove('hidden');
    return;
  }
  limparFormulario();
  toast('Resposta rápida salva.', 'sucesso', 2000);
  await carregarRespostas();
}
