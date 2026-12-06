/**
 * anotacoes.js
 * Anotações internas do CONTATO (o paciente nunca vê). Aparecem em todos os atendimentos dele.
 *   • tipos: Informação, Importante e Pendência (pendência pode ser concluída);
 *   • fixar no topo (as fixadas aparecem também no painel direito do chat);
 *   • editar (autor ou gestor), apagar (autor ou gestor);
 *   • lembrete com data e hora: na hora marcada, quem criou recebe um alerta com som e notificação.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, formatarDataHora, icone, ic, confirmar } from './utils.js';
import { mostrarAlerta } from './alertas.js';

const $ = (id) => document.getElementById(id);
const TIPOS = {
  info: { rotulo: 'Informação', icone: 'info' },
  importante: { rotulo: 'Importante', icone: 'exclamacao' },
  pendencia: { rotulo: 'Pendência', icone: 'prancheta' },
};

let ctx = null;
let notas = [];
let contatoAtual = null;
let filtro = 'todas';
let tipoNovo = 'info';
let editando = null;

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.atual            atendimento aberto
 * @param {() => object} opcoes.perfil
 * @param {() => boolean} opcoes.ehGestor
 * @param {(id: string) => void} opcoes.abrirAtendimento
 */
export function inicializarAnotacoes(opcoes) {
  ctx = opcoes;
  $('btn-anotacoes').addEventListener('click', abrirAnotacoes);
  $('det-fixadas').addEventListener('click', (ev) => { if (ev.target.closest('[data-nota]')) abrirAnotacoes(); });
  document.querySelectorAll('[data-tipo-nota]').forEach((b) => b.addEventListener('click', () => escolherTipo(b.dataset.tipoNota)));
  document.querySelectorAll('[data-filtro-nota]').forEach((b) => b.addEventListener('click', () => { filtro = b.dataset.filtroNota; renderizar(); }));
  $('form-anotacao').addEventListener('submit', salvar);
  $('btn-cancelar-edicao-nota').addEventListener('click', limparFormulario);
  $('nota-com-lembrete').addEventListener('change', () => $('nota-lembrete').classList.toggle('hidden', !$('nota-com-lembrete').checked));
  $('lista-anotacoes').addEventListener('click', cliqueLista);
  verificarLembretes();
  setInterval(verificarLembretes, 30000);
}

const podeAlterar = (n) => n.usuario_id === ctx.perfil().id || ctx.ehGestor();

// ---------------------------------------------------------------- carregar e painel direito
export async function carregarAnotacoes(contatoId) {
  contatoAtual = contatoId;
  notas = [];
  renderizarResumo();
  if (!contatoId) return;
  const { data, error } = await supabase.from('anotacoes')
    .select('id, texto, tipo, fixada, lembrete_em, lembrete_avisado_em, concluida_em, editado_em, autor_nome, usuario_id, criado_em, atendimento_id, atendimento:atendimentos ( codigo_ticket )')
    .eq('contato_id', contatoId)
    .order('fixada', { ascending: false }).order('criado_em', { ascending: false }).limit(200);
  if (contatoAtual !== contatoId) return;
  notas = error ? [] : data;
  renderizarResumo();
  if (!$('modal-anotacoes').classList.contains('hidden')) renderizar();
}

function renderizarResumo() {
  const abertas = notas.filter((n) => !(n.tipo === 'pendencia' && n.concluida_em));
  const badge = $('qtd-anotacoes');
  badge.textContent = abertas.length;
  badge.classList.toggle('hidden', !abertas.length);
  const fixadas = notas.filter((n) => n.fixada).slice(0, 3);
  $('det-fixadas').innerHTML = fixadas.map((n) => `
    <button type="button" class="nota-fixada nota-${n.tipo}" data-nota="${n.id}" title="Abrir anotações">
      <span class="shrink-0">${icone('alfinete', 'w-4 h-4')}</span><span class="line-clamp-2 text-left">${escaparHtml(n.texto)}</span>
    </button>`).join('');
  $('det-fixadas').classList.toggle('hidden', !fixadas.length);
}

// ---------------------------------------------------------------- janela
function abrirAnotacoes() {
  if (!ctx.atual()) return;
  $('anotacoes-contato').textContent = ctx.atual().contato?.nome ?? '';
  limparFormulario();
  renderizar();
  abrirModal($('modal-anotacoes'));
  setTimeout(() => $('nota-texto-novo').focus(), 50);
}

function escolherTipo(t) {
  tipoNovo = t;
  document.querySelectorAll('[data-tipo-nota]').forEach((b) => b.classList.toggle('ativo', b.dataset.tipoNota === t));
}

function limparFormulario() {
  editando = null;
  $('form-anotacao').reset();
  $('nota-lembrete').classList.add('hidden');
  $('btn-salvar-nota').textContent = 'Salvar anotação';
  $('btn-cancelar-edicao-nota').classList.add('hidden');
  escolherTipo('info');
}

const paraCampoData = (iso) => {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

function renderizar() {
  const a = ctx.atual();
  const contagem = {
    todas: notas.length,
    fixadas: notas.filter((n) => n.fixada).length,
    pendencias: notas.filter((n) => n.tipo === 'pendencia' && !n.concluida_em).length,
    atendimento: notas.filter((n) => n.atendimento_id === a?.id).length,
  };
  document.querySelectorAll('[data-filtro-nota]').forEach((b) => {
    b.classList.toggle('ativo', b.dataset.filtroNota === filtro);
    b.querySelector('span').textContent = contagem[b.dataset.filtroNota];
  });
  const lista = notas.filter((n) => ({
    todas: true, fixadas: n.fixada, pendencias: n.tipo === 'pendencia' && !n.concluida_em, atendimento: n.atendimento_id === a?.id,
  })[filtro]);
  $('lista-anotacoes').innerHTML = lista.length ? lista.map((n) => {
    const t = TIPOS[n.tipo] ?? TIPOS.info;
    const concluida = n.tipo === 'pendencia' && n.concluida_em;
    const lembrete = n.lembrete_em
      ? `<span class="nota-lembrete ${n.lembrete_avisado_em ? 'avisado' : new Date(n.lembrete_em) < new Date() ? 'vencido' : ''}">${ic('alarme')}${escaparHtml(formatarDataHora(n.lembrete_em))}</span>` : '';
    return `
      <article class="nota-cartao nota-${n.tipo} ${concluida ? 'concluida' : ''}" data-nota-id="${n.id}">
        <header class="flex items-center gap-2 flex-wrap">
          <span class="nota-tipo">${ic(t.icone)}${t.rotulo}</span>
          ${n.fixada ? `<span class="nota-tag">${ic('alfinete')}Fixada</span>` : ''}
          ${concluida ? `<span class="nota-tag">${ic('check')}Concluída</span>` : ''}
          ${lembrete}
          <span class="flex-1"></span>
          ${podeAlterar(n) ? `
            <button type="button" class="nota-acao" data-fixar-nota="${n.id}" title="${n.fixada ? 'Desafixar' : 'Fixar no topo'}">${icone('alfinete', 'w-4 h-4')}</button>
            ${n.tipo === 'pendencia' ? `<button type="button" class="nota-acao" data-concluir-nota="${n.id}" title="${concluida ? 'Reabrir pendência' : 'Marcar como concluída'}">${concluida ? '↺' : ic('check', 'ic-so')}</button>` : ''}
            <button type="button" class="nota-acao" data-editar-nota="${n.id}" title="Editar">✎</button>
            <button type="button" class="nota-acao text-red-500" data-apagar-nota="${n.id}" title="Apagar">${icone('fechar', 'w-4 h-4')}</button>` : ''}
        </header>
        <p class="nota-texto">${escaparHtml(n.texto)}</p>
        <footer class="nota-rodape">
          ${escaparHtml(n.autor_nome ?? '—')} · ${escaparHtml(formatarDataHora(n.criado_em))}${n.editado_em ? ' · editada' : ''}
          ${n.atendimento?.codigo_ticket ? ` · atendimento ${escaparHtml(n.atendimento.codigo_ticket)}${n.atendimento_id === a?.id ? ' (este)' : ''}` : ''}
        </footer>
      </article>`;
  }).join('') : `<p class="text-sm text-suave text-center py-8">${filtro === 'todas' ? 'Nenhuma anotação para este contato ainda.' : 'Nada neste filtro.'}</p>`;
}

async function salvar(ev) {
  ev.preventDefault();
  const a = ctx.atual();
  const texto = $('nota-texto-novo').value.trim();
  if (!a || !texto) return;
  const comLembrete = $('nota-com-lembrete').checked && $('nota-lembrete').value;
  const lembrete = comLembrete ? new Date($('nota-lembrete').value) : null;
  if (lembrete && lembrete < new Date()) return toast('O lembrete precisa ser no futuro.', 'aviso');
  const dados = { texto, tipo: tipoNovo, fixada: $('nota-fixar').checked, lembrete_em: lembrete?.toISOString() ?? null };
  const { error } = editando
    ? await supabase.from('anotacoes').update(dados).eq('id', editando)
    : await supabase.from('anotacoes').insert({ atendimento_id: a.id, ...dados });
  if (error) return toast(`Não foi possível salvar: ${error.message}`, 'erro');
  toast(editando ? 'Anotação atualizada.' : (lembrete ? `Anotação salva. Lembrete em ${formatarDataHora(lembrete.toISOString())}.` : 'Anotação salva.'), 'sucesso', 2500);
  limparFormulario();
  await carregarAnotacoes(a.contato_id);
  if (lembrete) verificarLembretes(); // agenda o alerta no horário exato
}

async function atualizar(id, dados) {
  const { error } = await supabase.from('anotacoes').update(dados).eq('id', id);
  if (error) return toast(error.message, 'erro');
  await carregarAnotacoes(contatoAtual);
}

async function cliqueLista(ev) {
  const id = (sel) => ev.target.closest(`[${sel}]`)?.getAttribute(sel);
  const n = (x) => notas.find((y) => y.id === x);
  if (id('data-fixar-nota')) { const x = n(id('data-fixar-nota')); return atualizar(x.id, { fixada: !x.fixada }); }
  if (id('data-concluir-nota')) { const x = n(id('data-concluir-nota')); return atualizar(x.id, { concluida_em: x.concluida_em ? null : new Date().toISOString() }); }
  if (id('data-editar-nota')) {
    const x = n(id('data-editar-nota'));
    editando = x.id;
    $('nota-texto-novo').value = x.texto;
    $('nota-fixar').checked = x.fixada;
    $('nota-com-lembrete').checked = Boolean(x.lembrete_em);
    $('nota-lembrete').classList.toggle('hidden', !x.lembrete_em);
    $('nota-lembrete').value = x.lembrete_em ? paraCampoData(x.lembrete_em) : '';
    escolherTipo(x.tipo);
    $('btn-salvar-nota').textContent = 'Salvar alteração';
    $('btn-cancelar-edicao-nota').classList.remove('hidden');
    $('nota-texto-novo').focus();
    return;
  }
  if (id('data-apagar-nota')) {
    if (!await confirmar('Apagar esta anotação?')) return;
    const { error } = await supabase.from('anotacoes').delete().eq('id', id('data-apagar-nota'));
    if (error) return toast(error.message, 'erro');
    await carregarAnotacoes(contatoAtual);
  }
}

// ---------------------------------------------------------------- lembretes
let timerLembrete = null;
async function verificarLembretes() {
  const eu = ctx.perfil()?.id;
  if (!eu) return;
  const { data } = await supabase.from('anotacoes')
    .select('id, texto, lembrete_em, atendimento_id, contato:contatos ( nome )')
    .eq('usuario_id', eu).is('lembrete_avisado_em', null).lte('lembrete_em', new Date().toISOString())
    .order('lembrete_em').limit(5);
  for (const n of data ?? []) {
    mostrarAlerta({
      id: `lembrete-${n.id}`,
      tipo: 'aviso', som: 'lembrete',
      titulo: `Lembrete: ${n.contato?.nome ?? 'contato'}`,
      texto: n.texto,
      corpoDesktop: 'Você tem um lembrete de anotação. Abra o LigaZap para ver.',
      acao: { rotulo: 'Abrir conversa', fn: () => ctx.abrirAtendimento(n.atendimento_id) },
    });
    await supabase.from('anotacoes').update({ lembrete_avisado_em: new Date().toISOString() }).eq('id', n.id);
  }
  // Próximo lembrete: confere no segundo exato (a conferência a cada 30 s continua como reserva)
  clearTimeout(timerLembrete);
  const { data: prox } = await supabase.from('anotacoes').select('lembrete_em')
    .eq('usuario_id', eu).is('lembrete_avisado_em', null).gt('lembrete_em', new Date().toISOString())
    .order('lembrete_em').limit(1);
  const ms = prox?.[0] ? new Date(prox[0].lembrete_em).getTime() - Date.now() + 50 : null;
  if (ms != null && ms < 6 * 3600000) timerLembrete = setTimeout(verificarLembretes, Math.max(ms, 0));
}
