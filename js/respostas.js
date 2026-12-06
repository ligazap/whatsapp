/**
 * respostas.js
 * Respostas rápidas (mensagens predefinidas):
 *   • "/" no início do campo de mensagem abre as sugestões (↑ ↓ escolhem, Enter/Tab inserem, Esc fecha);
 *   • lista com busca no painel de detalhes (clique insere no campo);
 *   • cadastro na aba "Respostas rápidas" das Configurações (administrador, gestor e operador com a permissão).
 * Variáveis: {{cliente}} (primeiro nome do contato) e {{atendente}} (seu codinome, ou o nome).
 * As respostas podem ser organizadas em grupos (ex.: "Agendamento", "Exames"); sem grupo = "Geral".
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, confirmar, ic } from './utils.js';
import { validarArquivo, nomeSeguro, tamanhoLegivel } from './midias.js';

const $ = (id) => document.getElementById(id);
let respostas = [];
let ctx = null;
let sugestoes = [];
let indice = 0;
let grupoPainel = ''; // grupo escolhido nos chips do painel ('' = todos)
let anexo = null; // { arquivo } novo ou { caminho, mime, nome, tamanho } já salvo (formulário das Configurações)

/**
 * @param {object} opcoes
 * @param {() => {cliente?: string, atendente?: string}} opcoes.obterNomes
 * @param {(texto: string) => void} opcoes.inserirNoCampo
 * @param {() => boolean} opcoes.podeGerenciar
 * @param {() => Array} opcoes.departamentos
 * @param {() => string} opcoes.empresaId
 * @param {() => Set<string>|null} opcoes.minhasEquipes  null = vê as respostas de todas as equipes
 * @param {(r: object) => void} opcoes.enviarAnexo          envia o arquivo da resposta na conversa aberta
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
  $('det-respostas-grupos').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-grupo-painel]');
    if (!b) return;
    grupoPainel = b.dataset.grupoPainel;
    renderizarPainel();
  });
  $('det-respostas').addEventListener('click', (ev) => {
    const item = ev.target.closest('[data-resposta]');
    const r = respostas.find((x) => x.id === item?.dataset.resposta);
    if (r) usar(r);
  });
  $('lista-respostas-config').addEventListener('click', cliqueNaConfig);
  $('form-resposta').addEventListener('submit', salvarResposta);
  $('btn-limpar-resposta').addEventListener('click', limparFormulario);
  $('resposta-anexar').addEventListener('click', () => $('resposta-arquivo').click());
  $('resposta-arquivo').addEventListener('change', () => {
    const arquivo = $('resposta-arquivo').files?.[0];
    $('resposta-arquivo').value = '';
    if (!arquivo) return;
    const problema = validarArquivo(arquivo);
    if (problema) return toast(problema, 'aviso', 5000);
    anexo = { arquivo };
    renderizarAnexo();
    $('form-resposta').dispatchEvent(new Event('input', { bubbles: true }));
  });
  $('resposta-anexo').addEventListener('click', (ev) => {
    if (ev.target.closest('[data-remover-anexo]')) { anexo = null; renderizarAnexo(); }
  });
}

function renderizarAnexo() {
  const nome = anexo?.arquivo?.name ?? anexo?.nome;
  const tam = anexo?.arquivo?.size ?? anexo?.tamanho;
  $('resposta-anexo').innerHTML = anexo ? `<span class="chip-destino">${ic('clipe')}${escaparHtml(nome ?? 'arquivo')}${tam ? ` · ${tamanhoLegivel(tam)}` : ''}
    <button type="button" data-remover-anexo title="Remover arquivo">✕</button></span>` : '';
  $('resposta-anexar').classList.toggle('hidden', Boolean(anexo));
}

/** Respostas que esta pessoa vê no chat: as gerais e as das equipes dela (gestores veem todas). */
function visiveis() {
  const minhas = ctx?.minhasEquipes?.();
  return minhas ? respostas.filter((r) => !r.departamento_id || minhas.has(r.departamento_id)) : respostas;
}

const nomeEquipe = (id) => ctx?.departamentos?.().find((d) => d.id === id)?.nome;

/** Põe o texto no campo e, se a resposta tem arquivo, oferece enviá-lo junto. */
function usar(r, opcoes) {
  ctx.inserirNoCampo(preencher(r.conteudo), opcoes);
  if (r.midia_caminho) ctx.enviarAnexo?.(r);
}

export async function carregarRespostas() {
  const { data, error } = await supabase.from('respostas_rapidas')
    .select('id, atalho, conteudo, grupo, departamento_id, midia_caminho, midia_mime, midia_nome, midia_tamanho').order('atalho');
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
  sugestoes = visiveis()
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
        <span class="sugestao-atalho">/${escaparHtml(r.atalho)}</span>${r.grupo ? ` <span class="sugestao-grupo">${escaparHtml(r.grupo)}</span>` : ''}${r.midia_caminho ? ` <span title="Tem arquivo anexo">${ic('clipe', 'ic-so')}</span>` : ''}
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
  if (r) usar(r, { substituir: true });
}

// ---------------------------------------------------------------- painel lateral
function renderizarPainel() {
  // Muitas respostas: chips por grupo (rolagem horizontal) + lista com rolagem própria, em vez de grupos empilhados
  const termo = $('busca-respostas').value.trim().toLowerCase();
  const todas = visiveis();
  const grupos = agrupar(todas);
  if (grupoPainel && !grupos.some(([g]) => g === grupoPainel)) grupoPainel = '';
  const chips = grupos.length > 1;
  $('det-respostas-grupos').classList.toggle('hidden', !chips);
  if (chips) {
    $('det-respostas-grupos').innerHTML = [['', todas.length], ...grupos.map(([g, rs]) => [g, rs.length])]
      .map(([g, n]) => `<button type="button" role="tab" class="chip-grupo ${g === grupoPainel ? 'ativo' : ''}" aria-selected="${g === grupoPainel}"
        data-grupo-painel="${escaparHtml(g)}">${g ? escaparHtml(g) : 'Todas'} <span>${n}</span></button>`).join('');
  }
  // Na pesquisa, procura em todos os grupos
  const lista = todas.filter((r) => (termo || !grupoPainel || nomeGrupo(r) === grupoPainel)
    && (!termo || r.atalho.includes(termo) || `${r.conteudo} ${r.grupo ?? ''}`.toLowerCase().includes(termo)));
  const mostrarGrupo = chips && (!grupoPainel || termo);
  $('det-respostas').innerHTML = lista.length
    ? lista.map((r) => `
        <button type="button" class="item-resposta" data-resposta="${r.id}" title="Inserir no campo de mensagem">
          <span class="item-resposta-topo">
            <span class="sugestao-atalho">/${escaparHtml(r.atalho)}</span>
            ${r.midia_caminho ? `<span class="text-suave" title="Tem arquivo anexo">${ic('clipe', 'ic-so')}</span>` : ''}
            ${mostrarGrupo ? `<span class="item-resposta-grupo">${escaparHtml(nomeGrupo(r))}</span>` : ''}
          </span>
          <span class="item-resposta-texto">${escaparHtml(r.conteudo)}</span>
        </button>`).join('')
    : `<p class="text-xs text-suave px-1 py-2">${respostas.length ? 'Nada encontrado.' : 'Nenhuma resposta cadastrada.'}</p>`;
}

// ---------------------------------------------------------------- configurações
function renderizarConfig() {
  const gerencia = ctx?.podeGerenciar();
  $('form-resposta').classList.toggle('hidden', !gerencia);
  const atual = $('resposta-equipe').value;
  $('resposta-equipe').innerHTML = `<option value="">Todas as equipes</option>${(ctx?.departamentos?.() ?? [])
    .map((d) => `<option value="${d.id}">${escaparHtml(d.nome)}</option>`).join('')}`;
  $('resposta-equipe').value = atual;
  $('grupos-respostas').innerHTML = [...new Set(respostas.map((r) => r.grupo).filter(Boolean))]
    .map((g) => `<option value="${escaparHtml(g)}"></option>`).join('');
  $('lista-respostas-config').innerHTML = respostas.length
    ? agrupar(respostas).map(([g, rs]) => `<p class="secao-titulo mt-3 mb-1">${escaparHtml(g)}</p>${rs.map((r) => `
        <div class="flex items-start gap-2 p-2 rounded-lg hover:bg-elevado">
          <div class="flex-1 min-w-0 text-sm">
            <span class="sugestao-atalho">/${escaparHtml(r.atalho)}</span>
            ${r.departamento_id ? `<span class="selo-ag">só ${escaparHtml(nomeEquipe(r.departamento_id) ?? 'equipe')}</span>` : ''}
            ${r.midia_caminho ? `<span class="selo-ag">${ic('clipe')}${escaparHtml(r.midia_nome ?? 'arquivo')}</span>` : ''}
            <span class="item-resposta-texto mt-0.5" title="${escaparHtml(r.conteudo)}">${escaparHtml(r.conteudo)}</span>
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
    $('resposta-equipe').value = r.departamento_id ?? '';
    anexo = r.midia_caminho ? { caminho: r.midia_caminho, mime: r.midia_mime, nome: r.midia_nome, tamanho: r.midia_tamanho } : null;
    renderizarAnexo();
    $('resposta-conteudo').dispatchEvent(new Event('input', { bubbles: true }));
    $('resposta-atalho').focus();
  } else if (apagar) {
    const r = respostas.find((x) => x.id === apagar.dataset.apagar);
    if (!await confirmar(`Apagar a resposta /${r.atalho}?`)) return;
    const { error } = await supabase.from('respostas_rapidas').delete().eq('id', r.id);
    if (error) return toast(error.message, 'erro');
    await carregarRespostas();
  }
}

function limparFormulario() {
  $('form-resposta').reset();
  $('resposta-id').value = '';
  $('erro-resposta').classList.add('hidden');
  anexo = null;
  renderizarAnexo();
}

async function salvarResposta(ev) {
  ev.preventDefault();
  const id = $('resposta-id').value;
  const dados = {
    atalho: $('resposta-atalho').value.trim().toLowerCase().replace(/^\//, ''),
    conteudo: $('resposta-conteudo').value.trim(),
    grupo: $('resposta-grupo').value.trim() || null,
    departamento_id: $('resposta-equipe').value || null,
  };
  const erro = $('erro-resposta');
  erro.classList.add('hidden');
  // Arquivo novo: sobe para <empresa>/respostas/<uuid>/ antes de gravar a resposta
  if (anexo?.arquivo) {
    const a = anexo.arquivo;
    const caminho = `${ctx.empresaId()}/respostas/${crypto.randomUUID()}/${nomeSeguro(a.name)}`;
    const up = await supabase.storage.from('midias').upload(caminho, a, { contentType: a.type, upsert: false });
    if (up.error) { erro.textContent = `Não foi possível enviar o arquivo: ${up.error.message}`; erro.classList.remove('hidden'); return; }
    anexo = { caminho, mime: a.type, nome: a.name, tamanho: a.size };
  }
  Object.assign(dados, anexo
    ? { midia_caminho: anexo.caminho, midia_mime: anexo.mime, midia_nome: anexo.nome, midia_tamanho: anexo.tamanho }
    : { midia_caminho: null, midia_mime: null, midia_nome: null, midia_tamanho: null });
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
