/**
 * lembretes.js
 * Lembretes (tarefas pessoais do atendente), com aba própria na barra lateral:
 *   • "O que fazer", detalhes, data e hora, urgência (normal, alta, urgente) e paciente opcional;
 *   • na hora marcada: alerta no meio da tela com o som da LigaZap e notificação (e, com o LigaZap
 *     fechado, notificação pelo Web Push, igual aos avisos de pausa);
 *   • concluir, adiar (5 min, 1 h, amanhã 9h), editar e apagar;
 *   • tarefas de hoje na tela inicial e contador na barra lateral.
 * Cada pessoa vê só os seus lembretes (RLS em public.lembretes).
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, confirmar, ic, debounce, formatarTelefone } from './utils.js';
import { mostrarAlertaCentral } from './alertas.js';

const $ = (id) => document.getElementById(id);
const URGENCIA = {
  normal: { rotulo: 'Normal', classe: 'urg-normal' },
  alta: { rotulo: 'Alta', classe: 'urg-alta' },
  urgente: { rotulo: 'Urgente', classe: 'urg-urgente' },
};
const ORDEM_URG = { urgente: 0, alta: 1, normal: 2 };

let ctx = null;
let lembretes = [];
let filtro = 'hoje';
let editandoId = null;
let contatoEscolhido = null; // { id, nome, ddi, numero_telefone }
let urgencia = 'normal';
let alertando = null;        // id do lembrete com alerta aberto

const doisDig = (n) => String(n).padStart(2, '0');
const dataLocal = (d) => `${d.getFullYear()}-${doisDig(d.getMonth() + 1)}-${doisDig(d.getDate())}`;
const horaLocal = (d) => `${doisDig(d.getHours())}:${doisDig(d.getMinutes())}`;
const inicioDoDia = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const fimDoDia = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);

/** "Hoje 14:30", "Amanhã 09:00", "Ontem 18:00" ou "28/11 10:00". */
function quandoTexto(iso) {
  const d = new Date(iso);
  const hoje = inicioDoDia();
  const dia = inicioDoDia(d);
  const diff = Math.round((dia - hoje) / 86400000);
  const prefixo = diff === 0 ? 'Hoje' : diff === 1 ? 'Amanhã' : diff === -1 ? 'Ontem'
    : `${doisDig(d.getDate())}/${doisDig(d.getMonth() + 1)}`;
  return `${prefixo} ${horaLocal(d)}`;
}

const pendentes = () => lembretes.filter((l) => !l.concluido_em);

// Alerta no segundo exato do lembrete (além da conferência a cada 15 s, que cobre relógio mudado e aba suspensa)
let timerExato = null;
function agendarExato() {
  clearTimeout(timerExato);
  const agora = Date.now();
  const futuros = pendentes().map((l) => new Date(l.quando).getTime()).filter((t) => t > agora);
  if (!futuros.length) return;
  timerExato = setTimeout(verificarVencidos, Math.min(Math.min(...futuros) - agora + 50, 6 * 3600000));
}
const atrasado = (l) => !l.concluido_em && new Date(l.quando) < new Date();
const deHoje = (l) => { const d = new Date(l.quando); return d >= inicioDoDia() && d < fimDoDia(); };
const ordenar = (lista) => lista.sort((a, b) => (ORDEM_URG[a.urgencia] - ORDEM_URG[b.urgencia]) || new Date(a.quando) - new Date(b.quando));

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.perfil
 * @param {(id: string) => void} opcoes.abrirContato
 * @param {() => void} opcoes.irParaLembretes
 */
export function inicializarLembretes(opcoes) {
  ctx = opcoes;
  $('form-lembrete').addEventListener('submit', salvar);
  $('lembrete-cancelar').addEventListener('click', limparFormulario);
  $('lembrete-urgencias').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-urgencia]');
    if (b) escolherUrgencia(b.dataset.urgencia);
  });
  $('lembrete-atalhos').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-quando]');
    if (b) definirQuando(b.dataset.quando);
  });
  $('lembrete-busca-contato').addEventListener('input', debounce(buscarContatos, 250));
  $('lembrete-contatos').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-escolher-contato]');
    if (!b) return;
    contatoEscolhido = JSON.parse(b.dataset.escolherContato);
    renderizarContatoEscolhido();
  });
  $('lembrete-contato-escolhido').addEventListener('click', (ev) => {
    if (ev.target.closest('[data-tirar-contato]')) { contatoEscolhido = null; renderizarContatoEscolhido(); }
  });
  $('filtros-lembretes').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-filtro-lembretes]');
    if (b) { filtro = b.dataset.filtroLembretes; renderizar(); }
  });
  $('lista-lembretes').addEventListener('click', cliqueLista);
  $('inicio-tarefas')?.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-ver-lembretes]') || ev.target.closest('[data-tarefa]')) ctx.irParaLembretes();
  });
  limparFormulario();
  carregar();
  setInterval(carregar, 60000);
  setInterval(verificarVencidos, 15000);
}

export function mostrarLembretes() {
  renderizar();
  setTimeout(() => $('lembrete-titulo')?.focus(), 50);
}

async function carregar() {
  const desde = new Date(Date.now() - 7 * 86400000).toISOString();
  const { data, error } = await supabase.from('lembretes')
    .select('id, titulo, detalhe, quando, urgencia, contato_id, concluido_em, avisado_em, criado_em, contato:contatos ( id, nome, ddi, numero_telefone )')
    .or(`concluido_em.is.null,concluido_em.gte.${desde}`)
    .order('quando');
  if (error) return;
  lembretes = data ?? [];
  renderizar();
  agendarExato();
  verificarVencidos();
}

// ---------------------------------------------------------------- formulário
function escolherUrgencia(u) {
  urgencia = URGENCIA[u] ? u : 'normal';
  document.querySelectorAll('#lembrete-urgencias [data-urgencia]').forEach((b) => {
    b.classList.toggle('ativo', b.dataset.urgencia === urgencia);
    b.setAttribute('aria-pressed', String(b.dataset.urgencia === urgencia));
  });
}

function definirQuando(atalho) {
  const d = new Date();
  if (atalho === '30min') d.setMinutes(d.getMinutes() + 30);
  else if (atalho === '1h') d.setHours(d.getHours() + 1);
  else if (atalho === 'fimdia') d.setHours(17, 0, 0, 0);
  else if (atalho === 'amanha9') { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); }
  $('lembrete-data').value = dataLocal(d);
  $('lembrete-hora').value = horaLocal(d);
}

function limparFormulario() {
  editandoId = null;
  contatoEscolhido = null;
  $('form-lembrete').reset();
  $('lembrete-form-titulo').textContent = 'Novo lembrete';
  $('lembrete-salvar').textContent = 'Criar lembrete';
  $('lembrete-cancelar').classList.add('hidden');
  escolherUrgencia('normal');
  definirQuando('1h');
  $('lembrete-contatos').innerHTML = '';
  renderizarContatoEscolhido();
}

function renderizarContatoEscolhido() {
  const c = contatoEscolhido;
  $('lembrete-contato-escolhido').innerHTML = c
    ? `<span class="chip-destino">${ic('usuario')}${escaparHtml(c.nome)} <small class="text-suave">${escaparHtml(formatarTelefone(c.ddi, c.numero_telefone))}</small>
        <button type="button" data-tirar-contato title="Tirar o paciente">✕</button></span>`
    : '';
  $('lembrete-busca-contato').classList.toggle('hidden', Boolean(c));
  if (c) { $('lembrete-busca-contato').value = ''; $('lembrete-contatos').innerHTML = ''; }
}

async function buscarContatos() {
  const termo = $('lembrete-busca-contato').value.trim();
  if (termo.length < 2) { $('lembrete-contatos').innerHTML = ''; return; }
  const digitos = termo.replace(/\D/g, '');
  const filtroBusca = digitos.length >= 4 ? `numero_telefone.ilike.%${digitos}%` : `nome.ilike.%${termo.replace(/[%,()]/g, '')}%`;
  const { data } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone').or(filtroBusca).is('anonimizado_em', null).order('nome').limit(6);
  $('lembrete-contatos').innerHTML = (data ?? []).map((c) => `
    <button type="button" class="resultado-contato" data-escolher-contato='${escaparHtml(JSON.stringify(c))}'>
      <b>${escaparHtml(c.nome)}</b> <small class="text-suave">${escaparHtml(formatarTelefone(c.ddi, c.numero_telefone))}</small>
    </button>`).join('') || '<p class="text-xs text-suave px-1">Nenhum contato encontrado.</p>';
}

async function salvar(ev) {
  ev.preventDefault();
  const titulo = $('lembrete-titulo').value.trim();
  const quando = new Date(`${$('lembrete-data').value}T${$('lembrete-hora').value}`);
  if (!titulo) return toast('Escreva o que precisa ser feito.', 'aviso');
  if (Number.isNaN(quando.getTime())) return toast('Escolha a data e a hora do lembrete.', 'aviso');
  if (!editandoId && quando < new Date(Date.now() - 60000)) return toast('Escolha uma data e hora no futuro.', 'aviso');
  const dados = {
    titulo, detalhe: $('lembrete-detalhe').value.trim() || null, quando: quando.toISOString(),
    urgencia, contato_id: contatoEscolhido?.id ?? null,
  };
  const botao = $('lembrete-salvar');
  botao.disabled = true;
  const { error } = editandoId
    ? await supabase.from('lembretes').update({ ...dados, avisado_em: null }).eq('id', editandoId)
    : await supabase.from('lembretes').insert(dados);
  botao.disabled = false;
  if (error) return toast(error.message, 'erro');
  toast(editandoId ? 'Lembrete atualizado.' : `Lembrete criado para ${quandoTexto(dados.quando)}.`, 'sucesso', 3000);
  limparFormulario();
  await carregar();
}

function editar(l) {
  editandoId = l.id;
  const d = new Date(l.quando);
  $('lembrete-titulo').value = l.titulo;
  $('lembrete-detalhe').value = l.detalhe ?? '';
  $('lembrete-data').value = dataLocal(d);
  $('lembrete-hora').value = horaLocal(d);
  escolherUrgencia(l.urgencia);
  contatoEscolhido = l.contato ?? null;
  renderizarContatoEscolhido();
  $('lembrete-form-titulo').textContent = 'Editar lembrete';
  $('lembrete-salvar').textContent = 'Salvar alterações';
  $('lembrete-cancelar').classList.remove('hidden');
  $('lembrete-titulo').focus();
}

// ---------------------------------------------------------------- ações
async function atualizar(id, dados, msg) {
  const { error } = await supabase.from('lembretes').update(dados).eq('id', id);
  if (error) return toast(error.message, 'erro');
  if (msg) toast(msg, 'sucesso', 2500);
  await carregar();
}

const concluir = (id, desfazer = false) => atualizar(id, { concluido_em: desfazer ? null : new Date().toISOString() },
  desfazer ? 'Lembrete reaberto.' : 'Lembrete concluído.');

function adiar(id, opcao) {
  const d = new Date();
  if (opcao === '5') d.setMinutes(d.getMinutes() + 5);
  else if (opcao === '60') d.setHours(d.getHours() + 1);
  else { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); }
  return atualizar(id, { quando: d.toISOString(), avisado_em: null }, `Lembrete adiado para ${quandoTexto(d.toISOString())}.`);
}

async function cliqueLista(ev) {
  const b = ev.target.closest('[data-acao-lembrete]');
  if (!b) return;
  const l = lembretes.find((x) => x.id === b.dataset.id);
  if (!l) return;
  const acao = b.dataset.acaoLembrete;
  if (acao === 'concluir') return concluir(l.id, Boolean(l.concluido_em));
  if (acao === 'adiar') return adiar(l.id, b.dataset.opcao);
  if (acao === 'editar') return editar(l);
  if (acao === 'contato' && l.contato_id) return ctx.abrirContato(l.contato_id);
  if (acao === 'apagar') {
    if (!await confirmar(`Apagar o lembrete "${l.titulo}"?`, { ok: 'Apagar', perigo: true })) return;
    const { error } = await supabase.from('lembretes').delete().eq('id', l.id);
    if (error) return toast(error.message, 'erro');
    toast('Lembrete apagado.', 'sucesso', 2000);
    await carregar();
  }
}

// ---------------------------------------------------------------- alerta na hora marcada
async function verificarVencidos() {
  agendarExato();
  // Outro alerta central (ex.: pausa) pode ter substituído o deste lembrete: libera para avisar de novo depois
  if (alertando && document.getElementById('alerta-central')) return;
  alertando = null;
  const agora = new Date();
  const vencido = ordenar(pendentes().filter((l) => new Date(l.quando) <= agora
    && (!l.avisado_em || new Date(l.avisado_em) < new Date(l.quando))))[0];
  if (!vencido) return;
  alertando = vencido.id;
  vencido.avisado_em = agora.toISOString();
  await supabase.from('lembretes').update({ avisado_em: vencido.avisado_em }).eq('id', vencido.id);
  const urg = URGENCIA[vencido.urgencia] ?? URGENCIA.normal;
  const fechar = () => { alertando = null; setTimeout(verificarVencidos, 500); };
  mostrarAlertaCentral({
    tipo: vencido.urgencia === 'urgente' ? 'perigo' : 'aviso',
    icone: 'alarme',
    titulo: `${vencido.urgencia === 'normal' ? 'Lembrete' : `Lembrete ${urg.rotulo.toLowerCase()}`}: ${vencido.titulo}`,
    texto: [vencido.detalhe, vencido.contato ? `Paciente: ${vencido.contato.nome}` : '', `Marcado para ${quandoTexto(vencido.quando)}.`]
      .filter(Boolean).join('\n'),
    botoes: [
      { rotulo: 'Concluído', primario: true, fn: async () => { await concluir(vencido.id); fechar(); } },
      { rotulo: 'Adiar 5 min', fn: async () => { await adiar(vencido.id, '5'); fechar(); } },
      { rotulo: 'Ver lembretes', fn: () => { ctx.irParaLembretes(); fechar(); } },
    ],
    tagDesktop: 'lembrete', pausa: false, som: 'lembrete',
  });
}

// ---------------------------------------------------------------- listas
function cartao(l) {
  const urg = URGENCIA[l.urgencia] ?? URGENCIA.normal;
  const atras = atrasado(l);
  return `
    <article class="lembrete ${urg.classe} ${l.concluido_em ? 'concluido' : ''} ${atras ? 'atrasado' : ''}">
      <button type="button" class="lembrete-check" data-acao-lembrete="concluir" data-id="${l.id}"
        title="${l.concluido_em ? 'Reabrir' : 'Marcar como concluído'}" aria-pressed="${Boolean(l.concluido_em)}">${l.concluido_em ? ic('check', 'ic-so') : ''}</button>
      <div class="lembrete-corpo">
        <div class="lembrete-topo">
          ${l.urgencia !== 'normal' ? `<span class="flag-urgencia ${urg.classe}">${ic('bandeira', 'ic-so')}${urg.rotulo}</span>` : ''}
          <span class="lembrete-quando ${atras ? 'atrasado' : ''}">${ic(atras ? 'alerta' : 'relogio')}${atras ? 'Atrasado · ' : ''}${escaparHtml(quandoTexto(l.quando))}</span>
        </div>
        <h4 class="lembrete-titulo">${escaparHtml(l.titulo)}</h4>
        ${l.detalhe ? `<p class="lembrete-detalhe">${escaparHtml(l.detalhe)}</p>` : ''}
        ${l.contato ? `<button type="button" class="lembrete-contato" data-acao-lembrete="contato" data-id="${l.id}">${ic('usuario')}${escaparHtml(l.contato.nome)}</button>` : ''}
        ${l.concluido_em ? '' : `
        <div class="lembrete-acoes">
          <button type="button" data-acao-lembrete="adiar" data-opcao="5" data-id="${l.id}">+5 min</button>
          <button type="button" data-acao-lembrete="adiar" data-opcao="60" data-id="${l.id}">+1 h</button>
          <button type="button" data-acao-lembrete="adiar" data-opcao="amanha" data-id="${l.id}">Amanhã 9h</button>
          <span class="flex-1"></span>
          <button type="button" data-acao-lembrete="editar" data-id="${l.id}">Editar</button>
          <button type="button" class="perigo" data-acao-lembrete="apagar" data-id="${l.id}">Apagar</button>
        </div>`}
      </div>
    </article>`;
}

function renderizar() {
  const pend = pendentes();
  const atrasados = pend.filter(atrasado);
  const hoje = pend.filter((l) => deHoje(l) || atrasado(l));
  const proximos = pend.filter((l) => new Date(l.quando) >= fimDoDia());
  const concluidos = lembretes.filter((l) => l.concluido_em);
  const contagem = { hoje: hoje.length, atrasados: atrasados.length, proximos: proximos.length, concluidos: concluidos.length };

  // Contador na barra lateral: o que é para hoje (inclui atrasados)
  const badge = $('rail-lembretes-badge');
  if (badge) {
    badge.textContent = hoje.length > 99 ? '99+' : String(hoje.length);
    badge.classList.toggle('hidden', !hoje.length);
    badge.classList.toggle('urgente', hoje.some((l) => l.urgencia === 'urgente' || atrasado(l)));
  }
  renderizarInicio(ordenar([...hoje]));

  if (!$('lista-lembretes')) return;
  document.querySelectorAll('#filtros-lembretes [data-filtro-lembretes]').forEach((b) => {
    b.classList.toggle('ativo', b.dataset.filtroLembretes === filtro);
    b.querySelector('span').textContent = contagem[b.dataset.filtroLembretes] ?? '';
  });
  const lista = { hoje, atrasados, proximos, concluidos }[filtro] ?? hoje;
  const vazio = {
    hoje: 'Nada para hoje. Crie um lembrete para não esquecer um retorno ou uma pendência.',
    atrasados: 'Nenhum lembrete atrasado.',
    proximos: 'Nenhum lembrete para os próximos dias.',
    concluidos: 'Nenhum lembrete concluído nos últimos 7 dias.',
  }[filtro];
  $('lista-lembretes').innerHTML = lista.length
    ? (filtro === 'concluidos' ? lista.sort((a, b) => new Date(b.concluido_em) - new Date(a.concluido_em)) : ordenar([...lista])).map(cartao).join('')
    : `<div class="lembretes-vazio">${ic('check_circulo', 'ic-so')}<p>${vazio}</p></div>`;
}

/** Tarefas de hoje na tela inicial (até 4, urgentes primeiro). */
function renderizarInicio(hoje) {
  const caixa = $('inicio-tarefas');
  if (!caixa) return;
  caixa.classList.toggle('hidden', !hoje.length);
  if (!hoje.length) return;
  caixa.innerHTML = `
    <div class="inicio-tarefas-topo">
      <b>${ic('alarme', 'ic-tom')}Tarefas de hoje</b>
      <button type="button" class="link text-xs" data-ver-lembretes>Ver todas (${hoje.length})</button>
    </div>
    ${hoje.slice(0, 4).map((l) => {
    const urg = URGENCIA[l.urgencia] ?? URGENCIA.normal;
    return `<button type="button" class="inicio-tarefa ${urg.classe} ${atrasado(l) ? 'atrasado' : ''}" data-tarefa="${l.id}">
        <span class="inicio-tarefa-hora">${escaparHtml(horaLocal(new Date(l.quando)))}</span>
        <span class="inicio-tarefa-titulo">${escaparHtml(l.titulo)}</span>
        ${l.urgencia !== 'normal' ? `<span class="flag-urgencia ${urg.classe}">${ic('bandeira', 'ic-so')}${urg.rotulo}</span>` : ''}
      </button>`;
  }).join('')}`;
}
