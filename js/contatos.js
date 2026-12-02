/**
 * contatos.js
 * Módulo "Contatos" (ícone de pessoas na barra lateral):
 *   • filtros: Em atendimento, Em espera, Recentes, Todos e por Grupo;
 *   • ficha do contato: dados, etiquetas, grupos, contatos vinculados e últimos atendimentos;
 *   • novo contato, iniciar/abrir conversa, grupos de contatos (gestores criam e editam).
 * A agenda é compartilhada pela empresa; os atendimentos seguem a visibilidade de cada atendente (RLS).
 */
import { supabase } from './supabase-client.js';
import {
  escaparHtml, toast, abrirModal, fecharModal, icone, iniciais, corAvatar, formatarTelefone, formatarDataHora, debounce, confirmar, ic, perguntar } from './utils.js';

const $ = (id) => document.getElementById(id);
const POR_PAGINA = 50;
const SITUACAO = { pendente: 'Em espera', ativo: 'Em atendimento', encerrado: 'Encerrado' };

let ctx = null;
let filtro = 'em_atendimento';
let grupoAtivo = null;
let pagina = 0;
let linhas = [];        // [{ contato, ultimo }]
let grupos = [];
let membros = new Map(); // contato_id → Set(grupo_id)
let ficha = null;        // contato aberto na ficha
let vinculosFicha = [];

/**
 * @param {object} opcoes
 * @param {() => boolean} opcoes.ehGestor
 * @param {() => Array} opcoes.etiquetas                  etiquetas da empresa
 * @param {() => Map} opcoes.contatoEtiquetas             contato_id → Set(etiqueta_id) (cache do painel)
 * @param {(id: string) => Promise<void>} opcoes.abrirAtendimento
 * @param {(preset: {ddi: string, numero: string}) => void} opcoes.iniciarConversa
 */
export function inicializarContatos(opcoes) {
  ctx = opcoes;
  document.querySelectorAll('[data-filtro-contatos]').forEach((b) => b.addEventListener('click', () => {
    filtro = b.dataset.filtroContatos;
    grupoAtivo = null;
    carregar();
  }));
  $('lista-grupos-contatos').addEventListener('click', (ev) => {
    const editar = ev.target.closest('[data-editar-grupo]');
    if (editar) { ev.stopPropagation(); abrirGrupo(grupos.find((g) => g.id === editar.dataset.editarGrupo)); return; }
    const g = ev.target.closest('[data-grupo]');
    if (!g) return;
    filtro = 'grupo';
    grupoAtivo = g.dataset.grupo;
    carregar();
  });
  $('busca-contatos').addEventListener('input', debounce(() => { if (filtro === 'em_atendimento' || filtro === 'em_espera') filtro = 'todos'; carregar(); }, 300));
  $('btn-mais-contatos').addEventListener('click', () => carregar({ mais: true }));
  $('tabela-contatos').addEventListener('click', cliqueNaTabela);
  $('btn-novo-contato').addEventListener('click', () => { $('form-novo-contato').reset(); $('erro-novo-contato').classList.add('hidden'); abrirModal($('modal-novo-contato')); });
  $('form-novo-contato').addEventListener('submit', criarContato);
  $('btn-novo-grupo').addEventListener('click', () => abrirGrupo(null));
  $('form-grupo').addEventListener('submit', salvarGrupo);
  $('btn-apagar-grupo').addEventListener('click', apagarGrupo);
  $('form-ficha').addEventListener('submit', salvarFicha);
  $('ficha-optout').addEventListener('click', alternarOptout);
  $('ficha-etiquetas').addEventListener('click', (ev) => ev.target.closest('[data-etiqueta]')?.classList.toggle('marcada'));
  $('ficha-grupos').addEventListener('click', (ev) => ev.target.closest('[data-grupo-opcao]')?.classList.toggle('marcada'));
  $('ficha-vinculos').addEventListener('click', cliqueNosVinculos);
  $('busca-vinculo').addEventListener('input', debounce(buscarParaVincular, 250));
  $('resultado-vinculo').addEventListener('click', vincular);
  $('ficha-atendimentos').addEventListener('click', (ev) => {
    const item = ev.target.closest('[data-atendimento]');
    if (item) { fecharModal($('modal-ficha-contato')); ctx.abrirAtendimento(item.dataset.atendimento); }
  });
  $('btn-ficha-conversa').addEventListener('click', () => conversar(ficha));
  $('btn-ficha-agendar').addEventListener('click', () => { fecharModal($('modal-ficha-contato')); ctx.agendar({ contatos: [ficha] }); });
  $('btn-contatos-agendar').addEventListener('click', () => ctx.agendar({ grupoId: filtro === 'grupo' ? grupoAtivo : null }));
  $('btn-ficha-excluir').addEventListener('click', excluirContato);
  $('btn-ficha-exportar').addEventListener('click', exportarDados);
  $('btn-ficha-anonimizar').addEventListener('click', anonimizar);
}

/** Abre o módulo (chamado pelo app ao clicar no ícone da barra lateral). */
export async function mostrarContatos() {
  await carregarGrupos();
  await carregar();
}

// ---------------------------------------------------------------- listagem
async function carregarGrupos() {
  const [g, m] = await Promise.all([
    supabase.from('grupos_contatos').select('id, nome, cor_identificacao').order('nome'),
    supabase.from('grupo_contato_membros').select('grupo_id, contato_id'),
  ]);
  grupos = g.error ? [] : g.data;
  membros = new Map();
  const total = new Map();
  for (const r of m.data ?? []) {
    if (!membros.has(r.contato_id)) membros.set(r.contato_id, new Set());
    membros.get(r.contato_id).add(r.grupo_id);
    total.set(r.grupo_id, (total.get(r.grupo_id) ?? 0) + 1);
  }
  $('btn-novo-grupo').classList.toggle('hidden', !ctx.podeGerenciar());
  $('lista-grupos-contatos').innerHTML = grupos.length
    ? grupos.map((x) => `
      <div class="filtro-contatos ${filtro === 'grupo' && grupoAtivo === x.id ? 'ativo' : ''}" data-grupo="${x.id}" role="button" tabindex="0">
        <span class="grupo-cor" style="background:${escaparHtml(x.cor_identificacao)}"></span>
        <span class="flex-1 truncate">${escaparHtml(x.nome)}</span>
        <span class="text-xs text-suave">${total.get(x.id) ?? 0}</span>
        ${ctx.podeGerenciar() ? `<button type="button" class="link text-xs" data-editar-grupo="${x.id}" title="Editar grupo">✎</button>` : ''}
      </div>`).join('')
    : `<p class="text-xs text-suave px-3">Nenhum grupo.${ctx.podeGerenciar() ? ' Crie no "+".' : ''}</p>`;
}

const SELECAO_ATENDIMENTO = 'id, codigo_ticket, status, criado_em, atualizado_em, contato_id';
const SELECAO_CONTATO = 'id, nome, ddi, numero_telefone, email, observacoes, criado_em, anonimizado_em';

async function carregar({ mais = false } = {}) {
  pagina = mais ? pagina + 1 : 0;
  if (!mais) linhas = [];
  marcarFiltro();
  const tabela = $('tabela-contatos');
  if (!mais) tabela.innerHTML = '<div class="spinner mx-auto my-8"></div>';
  const termo = $('busca-contatos').value.trim().replace(/[%_,()]/g, '');
  let novos = [];
  let temMais = false;

  if (filtro === 'em_atendimento' || filtro === 'em_espera' || filtro === 'recentes') {
    let q = supabase.from('atendimentos').select(`${SELECAO_ATENDIMENTO}, contato:contatos ( ${SELECAO_CONTATO} )`)
      .order('atualizado_em', { ascending: false }).limit(300);
    if (filtro === 'em_atendimento') q = q.eq('status', 'ativo');
    else if (filtro === 'em_espera') q = q.eq('status', 'pendente');
    else q = q.gte('atualizado_em', new Date(Date.now() - 30 * 86400000).toISOString());
    const { data, error } = await q;
    if (error) { tabela.innerHTML = `<p class="erro p-4">${escaparHtml(error.message)}</p>`; return; }
    const vistos = new Set();
    for (const a of data) {
      if (!a.contato || vistos.has(a.contato_id)) continue;
      vistos.add(a.contato_id);
      novos.push({ contato: a.contato, ultimo: a });
    }
    if (termo) novos = novos.filter(({ contato: c }) => `${c.nome} ${c.ddi}${c.numero_telefone}`.toLowerCase().includes(termo.toLowerCase()));
  } else {
    let q;
    if (filtro === 'grupo') {
      const ids = [...membros].filter(([, g]) => g.has(grupoAtivo)).map(([id]) => id);
      q = supabase.from('contatos').select(SELECAO_CONTATO).in('id', ids.length ? ids : ['00000000-0000-0000-0000-000000000000']);
    } else {
      q = supabase.from('contatos').select(SELECAO_CONTATO);
    }
    if (termo) q = q.or(`nome.ilike.%${termo}%,numero_telefone.ilike.%${termo.replace(/\D/g, '') || termo}%`);
    const { data, error } = await q.order('nome').range(pagina * POR_PAGINA, pagina * POR_PAGINA + POR_PAGINA);
    if (error) { tabela.innerHTML = `<p class="erro p-4">${escaparHtml(error.message)}</p>`; return; }
    temMais = data.length > POR_PAGINA;
    const contatos = data.slice(0, POR_PAGINA);
    // Último atendimento visível de cada contato
    const ultimos = new Map();
    if (contatos.length) {
      const { data: ats } = await supabase.from('atendimentos').select(SELECAO_ATENDIMENTO)
        .in('contato_id', contatos.map((c) => c.id)).order('criado_em', { ascending: false }).limit(500);
      for (const a of ats ?? []) if (!ultimos.has(a.contato_id)) ultimos.set(a.contato_id, a);
    }
    novos = contatos.map((c) => ({ contato: c, ultimo: ultimos.get(c.id) ?? null }));
  }
  linhas = [...linhas, ...novos];
  $('btn-mais-contatos').classList.toggle('hidden', !temMais);
  await contarFilas();
  renderizarTabela();
}

async function contarFilas() {
  const contar = (status) => supabase.from('atendimentos').select('id', { count: 'exact', head: true }).eq('status', status);
  const [a, e] = await Promise.all([contar('ativo'), contar('pendente')]);
  $('cont-em-atendimento').textContent = a.count ?? 0;
  $('cont-em-espera').textContent = e.count ?? 0;
}

function marcarFiltro() {
  document.querySelectorAll('[data-filtro-contatos]').forEach((b) => b.classList.toggle('ativo', b.dataset.filtroContatos === filtro));
  document.querySelectorAll('[data-grupo]').forEach((b) => b.classList.toggle('ativo', filtro === 'grupo' && b.dataset.grupo === grupoAtivo));
  const nomes = { em_atendimento: 'Em atendimento', em_espera: 'Em espera', recentes: 'Recentes (30 dias)', todos: 'Todos os contatos' };
  $('contatos-titulo').textContent = filtro === 'grupo' ? `Grupo: ${grupos.find((g) => g.id === grupoAtivo)?.nome ?? ''}` : nomes[filtro];
}

function chips(contatoId) {
  const etq = ctx.contatoEtiquetas().get(contatoId) ?? new Set();
  const g = membros.get(contatoId) ?? new Set();
  return [
    ...ctx.etiquetas().filter((e) => etq.has(e.id)).map((e) => `<span class="etiqueta" style="--etq-cor:${escaparHtml(e.cor_identificacao)}">${escaparHtml(e.nome)}</span>`),
    ...grupos.filter((x) => g.has(x.id)).map((x) => `<span class="grupo-chip"><span class="grupo-cor" style="background:${escaparHtml(x.cor_identificacao)}"></span>${escaparHtml(x.nome)}</span>`),
  ].join('');
}

function renderizarTabela() {
  const tabela = $('tabela-contatos');
  if (!linhas.length) {
    tabela.innerHTML = '<p class="text-sm text-suave text-center py-10">Nenhum contato encontrado.</p>';
    return;
  }
  tabela.innerHTML = `
    <div class="contatos-cabecalho"><span>Contato</span><span>Telefone</span><span>Etiquetas e grupos</span><span>Último atendimento</span><span></span></div>
    ${linhas.map(({ contato: c, ultimo: u }) => `
      <div class="contato-linha" data-contato="${c.id}">
        <span class="flex items-center gap-2.5 min-w-0">
          <span class="avatar avatar-sm" style="background:${corAvatar(c.nome)}">${escaparHtml(iniciais(c.nome))}</span>
          <span class="min-w-0"><b class="block truncate">${escaparHtml(c.nome)}</b>${c.email ? `<small class="text-suave truncate block">${escaparHtml(c.email)}</small>` : ''}</span>
        </span>
        <span class="text-sm">${escaparHtml(formatarTelefone(c.ddi, c.numero_telefone))}</span>
        <span class="flex flex-wrap gap-1">${chips(c.id)}</span>
        <span class="text-xs">${u ? `<span class="situacao situacao-${u.status}">${SITUACAO[u.status]}</span> <span class="text-suave">${escaparHtml(u.codigo_ticket)} · ${formatarDataHora(u.atualizado_em ?? u.criado_em)}</span>` : '<span class="text-suave">—</span>'}</span>
        <span class="flex gap-1 justify-end">
          <button type="button" class="btn-icone" data-conversar="${c.id}" title="${u && u.status !== 'encerrado' ? 'Abrir conversa' : 'Iniciar conversa'}">${icone('mensagem', 'w-4 h-4')}</button>
          <button type="button" class="btn-icone" data-ficha="${c.id}" title="Ficha do contato">${icone('nota', 'w-4 h-4')}</button>
        </span>
      </div>`).join('')}`;
}

function cliqueNaTabela(ev) {
  const conversa = ev.target.closest('[data-conversar]');
  if (conversa) return conversar(linhas.find((l) => l.contato.id === conversa.dataset.conversar)?.contato);
  const linha = ev.target.closest('[data-contato]');
  if (linha) abrirFicha(linhas.find((l) => l.contato.id === linha.dataset.contato)?.contato);
}

/** Abre o atendimento em andamento do contato (se a pessoa o enxerga) ou inicia uma conversa nova. */
async function conversar(contato) {
  if (!contato) return;
  const { data } = await supabase.from('atendimentos').select('id').eq('contato_id', contato.id)
    .in('status', ['pendente', 'ativo']).order('criado_em', { ascending: false }).limit(1);
  fecharModal($('modal-ficha-contato'));
  if (data?.length) return ctx.abrirAtendimento(data[0].id);
  ctx.iniciarConversa({ ddi: contato.ddi, numero: contato.numero_telefone });
}

// ---------------------------------------------------------------- opt-out ("SAIR")
/** Se o contato recebe lembretes e mensagens programadas. Gestores podem mudar (pedido por telefone). */
async function carregarOptout(contatoId) {
  const el = $('ficha-optout');
  const { data } = await supabase.from('contatos').select('opt_out_em, opt_out_origem').eq('id', contatoId).maybeSingle();
  if (ficha?.id !== contatoId) return;
  const saiu = Boolean(data?.opt_out_em);
  const quando = saiu ? new Date(data.opt_out_em).toLocaleDateString('pt-BR') : '';
  el.classList.toggle('saiu', saiu);
  el.innerHTML = `
    <p class="text-sm">${saiu
      ? `${ic('proibido')}<b>Não recebe</b> lembretes nem mensagens programadas <small class="text-suave">(${data.opt_out_origem === 'equipe' ? 'marcado pela equipe' : 'pediu pelo WhatsApp'} em ${escaparHtml(quando)})</small>`
      : `${ic('check_circulo', 'ic-tom')}Recebe lembretes e mensagens programadas.`}</p>
    <p class="text-[11px] text-suave mt-0.5">O paciente sai enviando <b>SAIR</b> e volta enviando <b>VOLTAR</b>. As conversas que ele começa são atendidas normalmente.</p>
    ${ctx.ehGestor() ? `<button type="button" class="link text-xs mt-1" data-optout="${saiu ? 'voltar' : 'sair'}">${saiu ? 'Voltar a enviar (o paciente autorizou)' : 'Parar de enviar (pedido por telefone ou pessoalmente)'}</button>` : ''}`;
}

async function alternarOptout(ev) {
  const b = ev.target.closest('[data-optout]');
  if (!b || !ficha) return;
  const sair = b.dataset.optout === 'sair';
  if (!await confirmar(sair ? `Parar de enviar lembretes e mensagens programadas para ${ficha.nome}?`
    : `Voltar a enviar mensagens programadas para ${ficha.nome}? Faça isso só com a autorização do paciente.`)) return;
  const { error } = await supabase.rpc('definir_opt_out', { p_contato_id: ficha.id, p_nao_receber: sair });
  if (error) return toast(error.message, 'erro');
  toast(sair ? 'Pronto: este contato não recebe mais mensagens programadas.' : 'Este contato volta a receber mensagens programadas.', 'sucesso', 3000);
  carregarOptout(ficha.id);
}

// ---------------------------------------------------------------- ficha do contato
export async function abrirFicha(contato) {
  if (!contato) return;
  ficha = contato;
  $('ficha-avatar').textContent = iniciais(contato.nome);
  $('ficha-avatar').style.background = corAvatar(contato.nome);
  $('ficha-titulo').textContent = contato.nome;
  $('ficha-telefone').textContent = formatarTelefone(contato.ddi, contato.numero_telefone);
  $('ficha-nome').value = contato.nome;
  $('ficha-email').value = contato.email ?? '';
  $('ficha-observacoes').value = contato.observacoes ?? '';
  $('btn-ficha-excluir').classList.toggle('hidden', !ctx.podeGerenciar());
  $('btn-ficha-exportar').classList.toggle('hidden', !ctx.ehAdmin());
  // Contato anonimizado: sem conversa, agendamento ou nova anonimização (o banco também bloqueia)
  const anonimo = Boolean(contato.anonimizado_em) || contato.nome === 'Titular anonimizado';
  $('btn-ficha-anonimizar').classList.toggle('hidden', !ctx.ehAdmin() || anonimo);
  $('btn-ficha-conversa').classList.toggle('hidden', anonimo);
  $('btn-ficha-agendar').classList.toggle('hidden', anonimo);
  carregarOptout(contato.id);
  $('busca-vinculo').value = '';
  $('relacao-vinculo').value = '';
  $('resultado-vinculo').innerHTML = '';
  if (!grupos.length) await carregarGrupos();

  // Etiquetas marcadas vêm do banco (o cache do painel só tem os contatos da lista de atendimentos)
  const { data: etq } = await supabase.from('contato_etiquetas').select('etiqueta_id').eq('contato_id', contato.id);
  const marcadas = new Set((etq ?? []).map((r) => r.etiqueta_id));
  ctx.contatoEtiquetas().set(contato.id, marcadas);
  $('ficha-etiquetas').innerHTML = ctx.etiquetas().length
    ? ctx.etiquetas().map((e) => `<button type="button" class="etiqueta etiqueta-opcao ${marcadas.has(e.id) ? 'marcada' : ''}"
        data-etiqueta="${e.id}" style="--etq-cor:${escaparHtml(e.cor_identificacao)}">${escaparHtml(e.nome)}</button>`).join('')
    : '<p class="text-xs text-suave">Nenhuma etiqueta criada.</p>';
  const meus = membros.get(contato.id) ?? new Set();
  $('ficha-grupos').innerHTML = grupos.length
    ? grupos.map((g) => `<button type="button" class="etiqueta etiqueta-opcao ${meus.has(g.id) ? 'marcada' : ''}"
        data-grupo-opcao="${g.id}" style="--etq-cor:${escaparHtml(g.cor_identificacao)}">${escaparHtml(g.nome)}</button>`).join('')
    : '<p class="text-xs text-suave">Nenhum grupo criado.</p>';

  abrirModal($('modal-ficha-contato'));
  await Promise.all([carregarVinculos(), carregarAtendimentosDaFicha()]);
}

async function carregarAtendimentosDaFicha() {
  const el = $('ficha-atendimentos');
  el.innerHTML = '<div class="spinner spinner-sm"></div>';
  const { data } = await supabase.from('atendimentos')
    .select('id, codigo_ticket, status, criado_em, responsavel:usuarios ( nome ), departamento:departamentos ( nome )')
    .eq('contato_id', ficha.id).order('criado_em', { ascending: false }).limit(5);
  el.innerHTML = (data ?? []).map((a) => `
    <button type="button" class="ficha-atendimento" data-atendimento="${a.id}">
      <span class="ficha-atendimento-topo">
        <span class="situacao situacao-${a.status}">${SITUACAO[a.status]}</span>
        <b>${escaparHtml(a.codigo_ticket)}</b>
        <span class="ml-auto text-suave shrink-0">${formatarDataHora(a.criado_em)}</span>
      </span>
      <span class="ficha-atendimento-sub truncate">${escaparHtml(a.departamento?.nome ?? 'Fila geral')}${a.responsavel ? ` · ${escaparHtml(a.responsavel.nome)}` : ''}</span>
    </button>`).join('') || '<p class="text-xs text-suave">Nenhum atendimento que você possa ver.</p>';
}

async function carregarVinculos() {
  const el = $('ficha-vinculos');
  const { data, error } = await supabase.from('contato_vinculos')
    .select(`contato_id, vinculado_id, relacao, a:contatos!contato_vinculos_contato_id_empresa_id_fkey ( ${SELECAO_CONTATO} ), b:contatos!contato_vinculos_vinculado_id_empresa_id_fkey ( ${SELECAO_CONTATO} )`)
    .or(`contato_id.eq.${ficha.id},vinculado_id.eq.${ficha.id}`);
  if (error) { el.innerHTML = `<p class="erro text-xs">${escaparHtml(error.message)}</p>`; return; }
  vinculosFicha = data.map((v) => ({ ...v, outro: v.contato_id === ficha.id ? v.b : v.a }));
  el.innerHTML = vinculosFicha.length
    ? vinculosFicha.map((v, i) => `
      <div class="vinculo-item">
        <span class="avatar avatar-sm" style="background:${corAvatar(v.outro?.nome)}">${escaparHtml(iniciais(v.outro?.nome))}</span>
        <button type="button" class="flex-1 min-w-0 text-left" data-abrir-vinculo="${i}" title="Abrir a ficha">
          <b class="block truncate text-sm">${escaparHtml(v.outro?.nome ?? '?')}</b>
          <small class="text-suave">${escaparHtml(formatarTelefone(v.outro?.ddi, v.outro?.numero_telefone))}${v.relacao ? ` · ${escaparHtml(v.relacao)}` : ''}</small>
        </button>
        <span class="flex flex-col items-end gap-0.5 shrink-0">
          <button type="button" class="link text-xs" data-conversar-vinculo="${i}">Conversar</button>
          <button type="button" class="text-xs text-red-400" data-desvincular="${i}">Desvincular</button>
        </span>
      </div>`).join('')
    : '<p class="text-xs text-suave">Nenhum contato vinculado.</p>';
}

async function buscarParaVincular() {
  const termo = $('busca-vinculo').value.trim().replace(/[%_,()]/g, '');
  const el = $('resultado-vinculo');
  if (termo.length < 2) { el.innerHTML = ''; return; }
  const ja = new Set([ficha.id, ...vinculosFicha.map((v) => v.outro?.id)]);
  const { data } = await supabase.from('contatos').select(SELECAO_CONTATO)
    .or(`nome.ilike.%${termo}%,numero_telefone.ilike.%${termo.replace(/\D/g, '') || termo}%`).order('nome').limit(8);
  const opcoes = (data ?? []).filter((c) => !ja.has(c.id));
  el.innerHTML = opcoes.length
    ? opcoes.map((c) => `<button type="button" class="sugestao" data-vincular="${c.id}"><b>${escaparHtml(c.nome)}</b>
        <span class="text-suave text-xs">${escaparHtml(formatarTelefone(c.ddi, c.numero_telefone))}</span></button>`).join('')
    : '<p class="text-xs text-suave p-2">Nenhum contato encontrado.</p>';
}

async function vincular(ev) {
  const b = ev.target.closest('[data-vincular]');
  if (!b) return;
  const [x, y] = [ficha.id, b.dataset.vincular].sort();
  const { error } = await supabase.from('contato_vinculos').insert({ contato_id: x, vinculado_id: y, relacao: $('relacao-vinculo').value.trim() || null });
  if (error) return toast(error.code === '23505' ? 'Esses contatos já estão vinculados.' : error.message, 'erro');
  $('busca-vinculo').value = '';
  $('relacao-vinculo').value = '';
  $('resultado-vinculo').innerHTML = '';
  toast('Contatos vinculados.', 'sucesso', 2000);
  await carregarVinculos();
}

async function cliqueNosVinculos(ev) {
  const abrir = ev.target.closest('[data-abrir-vinculo]');
  const conversa = ev.target.closest('[data-conversar-vinculo]');
  const desfazer = ev.target.closest('[data-desvincular]');
  if (abrir) return abrirFicha(vinculosFicha[Number(abrir.dataset.abrirVinculo)]?.outro);
  if (conversa) return conversar(vinculosFicha[Number(conversa.dataset.conversarVinculo)]?.outro);
  if (desfazer) {
    const v = vinculosFicha[Number(desfazer.dataset.desvincular)];
    if (!await confirmar(`Desvincular ${v.outro?.nome}?`)) return;
    const { error } = await supabase.from('contato_vinculos').delete().eq('contato_id', v.contato_id).eq('vinculado_id', v.vinculado_id);
    if (error) return toast(error.message, 'erro');
    await carregarVinculos();
  }
}

async function salvarFicha(ev) {
  ev.preventDefault();
  const dados = {
    nome: $('ficha-nome').value.trim() || ficha.nome,
    email: $('ficha-email').value.trim() || null,
    observacoes: $('ficha-observacoes').value.trim() || null,
  };
  const botao = $('btn-salvar-ficha');
  botao.disabled = true;
  const erros = [];
  const r = await supabase.from('contatos').update(dados).eq('id', ficha.id);
  if (r.error) erros.push(r.error.message);

  const diferenca = async (tabela, coluna, antes, depois) => {
    const novas = [...depois].filter((id) => !antes.has(id));
    const removidas = [...antes].filter((id) => !depois.has(id));
    if (novas.length) {
      const x = await supabase.from(tabela).insert(novas.map((id) => ({ contato_id: ficha.id, [coluna]: id })));
      if (x.error) erros.push(x.error.message);
    }
    if (removidas.length) {
      const x = await supabase.from(tabela).delete().eq('contato_id', ficha.id).in(coluna, removidas);
      if (x.error) erros.push(x.error.message);
    }
  };
  const etqDepois = new Set([...document.querySelectorAll('#ficha-etiquetas .marcada')].map((el) => el.dataset.etiqueta));
  await diferenca('contato_etiquetas', 'etiqueta_id', ctx.contatoEtiquetas().get(ficha.id) ?? new Set(), etqDepois);
  const grpDepois = new Set([...document.querySelectorAll('#ficha-grupos .marcada')].map((el) => el.dataset.grupoOpcao));
  await diferenca('grupo_contato_membros', 'grupo_id', membros.get(ficha.id) ?? new Set(), grpDepois);
  botao.disabled = false;
  if (erros.length) return toast(`Erro ao salvar: ${erros[0]}`, 'erro', 7000);
  ctx.contatoEtiquetas().set(ficha.id, etqDepois);
  ctx.aoAlterarContato?.({ ...ficha, ...dados });
  fecharModal($('modal-ficha-contato'));
  toast('Contato salvo.', 'sucesso', 2000);
  if (!$('view-contatos').classList.contains('hidden')) await mostrarContatos();
}

async function excluirContato() {
  if (!await confirmar(`Excluir o contato ${ficha.nome}? Todos os atendimentos, mensagens e arquivos dele também serão apagados (a exclusão fica registrada). Esta ação não pode ser desfeita.`)) return;
  const { data, error } = await supabase.from('contatos').delete().eq('id', ficha.id).select('id');
  if (error || !data?.length) return toast(error?.message ?? 'Você não tem permissão para excluir contatos.', 'erro');
  fecharModal($('modal-ficha-contato'));
  toast('Contato excluído.', 'sucesso', 2000);
  await mostrarContatos();
}

// ---------------------------------------------------------------- LGPD (só admin)
async function exportarDados() {
  const { data, error } = await supabase.rpc('exportar_dados_contato', { p_contato_id: ficha.id });
  if (error) return toast(error.message, 'erro');
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `dados-contato-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Arquivo gerado. Entregue só ao próprio titular, por um canal seguro. A exportação ficou registrada.', 'sucesso', 6000);
}

async function anonimizar() {
  const confirmacao = await perguntar(`Anonimizar ${ficha.nome}?\n\nO nome, o telefone, o e-mail, as observações, o texto de todas as mensagens e os arquivos serão apagados para sempre. Atendimentos em andamento são encerrados (sem mensagem ao paciente) e envios agendados para ele são cancelados. Ficam só datas e números para os relatórios. Para confirmar, digite ANONIMIZAR.`,
    { ok: 'Anonimizar', perigo: true, exigir: 'ANONIMIZAR', placeholder: 'ANONIMIZAR', max: 20 });
  if (confirmacao?.trim().toUpperCase() !== 'ANONIMIZAR') return;
  const { data, error } = await supabase.rpc('anonimizar_contato', { p_contato_id: ficha.id });
  if (error) return toast(error.message, 'erro', 7000);
  fecharModal($('modal-ficha-contato'));
  toast(`Contato anonimizado (${data} mensagens apagadas). Os arquivos saem do armazenamento em até 1 minuto.`, 'sucesso', 6000);
  ctx.aoAlterarContato?.({ id: ficha.id, nome: 'Titular anonimizado', email: null, observacoes: null });
  if (!$('view-contatos').classList.contains('hidden')) await mostrarContatos();
}

// ---------------------------------------------------------------- novo contato
async function criarContato(ev) {
  ev.preventDefault();
  const erro = $('erro-novo-contato');
  erro.classList.add('hidden');
  const dados = {
    nome: $('novo-contato-nome').value.trim(),
    ddi: $('novo-contato-ddi').value.replace(/\D/g, '') || '55',
    numero_telefone: $('novo-contato-numero').value.replace(/\D/g, ''),
  };
  if (dados.ddi === '55' && !/^\d{10,11}$/.test(dados.numero_telefone)) {
    erro.textContent = 'Informe DDD + número (10 ou 11 dígitos), ex.: 84933005713.';
    erro.classList.remove('hidden');
    return;
  }
  const { data, error } = await supabase.from('contatos').insert(dados).select(SELECAO_CONTATO).single();
  if (error) {
    erro.textContent = error.code === '23505' ? 'Já existe um contato com esse número.'
      : error.code === '23514' ? 'Nome ou número inválido.' : error.message;
    erro.classList.remove('hidden');
    return;
  }
  fecharModal($('modal-novo-contato'));
  toast('Contato criado.', 'sucesso', 2000);
  filtro = 'todos';
  await carregar();
  abrirFicha(data);
}

// ---------------------------------------------------------------- grupos
let grupoEditando = null;

function abrirGrupo(grupo) {
  if (!ctx.podeGerenciar()) return;
  grupoEditando = grupo;
  $('titulo-modal-grupo').textContent = grupo ? 'Editar grupo' : 'Novo grupo de contatos';
  $('grupo-nome').value = grupo?.nome ?? '';
  $('grupo-cor').value = grupo?.cor_identificacao ?? '#00a884';
  $('btn-apagar-grupo').classList.toggle('hidden', !grupo);
  $('erro-grupo').classList.add('hidden');
  abrirModal($('modal-grupo'));
}

async function salvarGrupo(ev) {
  ev.preventDefault();
  const dados = { nome: $('grupo-nome').value.trim(), cor_identificacao: $('grupo-cor').value };
  const { error } = grupoEditando
    ? await supabase.from('grupos_contatos').update(dados).eq('id', grupoEditando.id)
    : await supabase.from('grupos_contatos').insert(dados);
  if (error) {
    $('erro-grupo').textContent = error.code === '23505' ? 'Já existe um grupo com esse nome.' : error.message;
    $('erro-grupo').classList.remove('hidden');
    return;
  }
  fecharModal($('modal-grupo'));
  await carregarGrupos();
  marcarFiltro();
}

async function apagarGrupo() {
  if (!grupoEditando || !await confirmar(`Apagar o grupo "${grupoEditando.nome}"? Os contatos continuam na agenda.`)) return;
  const { error } = await supabase.from('grupos_contatos').delete().eq('id', grupoEditando.id);
  if (error) return toast(error.message, 'erro');
  fecharModal($('modal-grupo'));
  if (grupoAtivo === grupoEditando.id) { filtro = 'todos'; grupoAtivo = null; }
  await mostrarContatos();
}
