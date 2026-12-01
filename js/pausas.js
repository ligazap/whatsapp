/**
 * pausas.js
 * Sistema de pausas do atendente:
 *   • Configurações → Pausas (admin e supervisor): criar, editar, ativar/desativar e excluir, com
 *     duração limite e janela de horário em que a pausa pode ser usada;
 *   • menu de pausa: mostra o limite e bloqueia pausas fora da janela (o banco também confere);
 *   • alertas: ao iniciar, quando faltam 5 minutos e quando o limite estoura (repete a cada 5 min);
 *   • gestores: "Em pausa" na lista, com quem passou do tempo, histórico do dia e alerta quando alguém excede.
 * O histórico fica em pausas_registro (gravado só pela RPC definir_pausa).
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, icone, formatarHora } from './utils.js';
import { mostrarAlerta, fecharAlerta } from './alertas.js';

const $ = (id) => document.getElementById(id);
const AVISO_ANTES_MIN = 5;
const REPETIR_EXCEDIDO_MIN = 5;
let ctx = null;
let pausasCfg = [];
const avisados = new Set(); // "<usuario>|<inicio>|<marco>": cada alerta sai uma vez

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.perfil
 * @param {() => boolean} opcoes.ehGestor
 * @param {() => Array} opcoes.usuarios
 * @param {() => Promise<void>} opcoes.voltarDaPausa
 */
export function inicializarPausas(opcoes) {
  ctx = opcoes;
  $('form-pausa').addEventListener('submit', criarPausa);
  $('lista-pausas-config').addEventListener('change', mudarPausa);
  $('lista-pausas-config').addEventListener('click', excluirPausa);
  $('chip-pausas').addEventListener('click', abrirMonitor);
  setInterval(tique, 1000);
}

// ---------------------------------------------------------------- utilidades
const minutos = (ms) => ms / 60000;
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
    const pode = dentroDaJanela(m);
    const desc = descreverPausa(m);
    return `<button type="button" class="menu-item menu-pausa-item" data-pausa="${m.id}" ${pode ? '' : 'disabled'}
        title="${pode ? '' : 'Fora do horário permitido para esta pausa'}">
        ${icone('pausa', 'w-4 h-4')}
        <span class="flex-1 min-w-0 text-left"><span class="block">${escaparHtml(m.nome)}</span>
          ${desc ? `<small class="block text-suave">${escaparHtml(desc)}${pode ? '' : ' · indisponível agora'}</small>` : ''}</span>
      </button>`;
  }).join('');
}

/** Chamado logo depois de entrar na pausa. */
export function avisarInicio(m) {
  mostrarAlerta({
    id: 'pausa-propria',
    tipo: 'info',
    titulo: `Pausa iniciada: ${m.nome}`,
    texto: m.duracao_max_min
      ? `Limite de ${m.duracao_max_min} minuto${m.duracao_max_min > 1 ? 's' : ''} (até as ${formatarHora(new Date(Date.now() + m.duracao_max_min * 60000).toISOString())}). Você não recebe conversas da fila enquanto estiver em pausa.`
      : 'Você não recebe conversas da fila enquanto estiver em pausa.',
    acao: { rotulo: 'Voltar a ficar disponível', fn: () => ctx.voltarDaPausa() },
  });
}

export function avisarFim() {
  fecharAlerta('pausa-propria');
  fecharAlerta('pausa-excedida');
  fecharAlerta('pausa-quase');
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
    status.innerHTML = `⏸ ${escaparHtml(p.pausa_motivo ?? 'Em pausa')} · <span class="${excedido ? 'pausa-excedida' : ''}">${
      limite == null ? relogio(decorrido) : excedido ? `+${relogio(decorrido - limite)} excedido` : `faltam ${relogio(limite - decorrido)}`}</span>`;
    status.classList.toggle('pausa-estourada', excedido);
    if (limite != null) verificarMarcos(p, decorrido, limite);
  } else {
    status.classList.remove('pausa-estourada');
  }
  if (ctx.ehGestor() && Date.now() % 15000 < 1000) atualizarMonitor();
}

function verificarMarcos(p, decorrido, limite) {
  const chave = (marco) => `${p.id}|${p.pausa_desde}|${marco}`;
  if (limite >= 10 * 60000 && limite - decorrido <= AVISO_ANTES_MIN * 60000 && decorrido < limite && !avisados.has(chave('quase'))) {
    avisados.add(chave('quase'));
    mostrarAlerta({ id: 'pausa-quase', tipo: 'aviso', titulo: `Faltam ${AVISO_ANTES_MIN} minutos da pausa`, texto: `${p.pausa_motivo}: o limite é de ${p.pausa_limite_min} min.` });
  }
  if (decorrido >= limite) {
    // Primeiro aviso no limite; depois repete a cada 5 minutos enquanto continuar em pausa
    const rodada = Math.floor(minutos(decorrido - limite) / REPETIR_EXCEDIDO_MIN);
    if (!avisados.has(chave(`excedeu-${rodada}`))) {
      avisados.add(chave(`excedeu-${rodada}`));
      fecharAlerta('pausa-quase');
      fecharAlerta('pausa-propria');
      mostrarAlerta({
        id: 'pausa-excedida',
        tipo: 'perigo',
        titulo: rodada ? `Pausa excedida há ${Math.floor(minutos(decorrido - limite))} min` : 'Tempo de pausa esgotado',
        texto: `${p.pausa_motivo}: limite de ${p.pausa_limite_min} min. A supervisão é avisada quando a pausa passa do tempo.`,
        acao: { rotulo: 'Voltar a ficar disponível', fn: () => ctx.voltarDaPausa() },
      });
    }
  }
}

// ---------------------------------------------------------------- monitor do gestor
function emPausa() {
  return ctx.usuarios().filter((u) => u.ativo !== false && !u.status_online && u.pausa_desde && u.id !== ctx.perfil().id);
}

export function atualizarMonitor() {
  const chip = $('chip-pausas');
  if (!ctx.ehGestor()) { chip.classList.add('hidden'); return; }
  const lista = emPausa();
  const agora = Date.now();
  const excedidos = lista.filter((u) => u.pausa_limite_min && agora - new Date(u.pausa_desde).getTime() > u.pausa_limite_min * 60000);
  chip.classList.toggle('hidden', !lista.length);
  chip.classList.toggle('excedido', excedidos.length > 0);
  chip.textContent = `⏸ ${lista.length} em pausa${excedidos.length ? ` · ${excedidos.length} ⚠` : ''}`;
  chip.title = excedidos.length ? `${excedidos.length} pessoa(s) passaram do tempo de pausa. Clique para ver.` : 'Equipe em pausa';
  for (const u of excedidos) {
    const chave = `${u.id}|${u.pausa_desde}|gestor`;
    if (avisados.has(chave)) continue;
    avisados.add(chave);
    mostrarAlerta({
      id: `pausa-gestor-${u.id}`, tipo: 'perigo',
      titulo: `${u.nome} passou do tempo de pausa`,
      texto: `${u.pausa_motivo ?? 'Pausa'}: limite de ${u.pausa_limite_min} min.`,
      acao: { rotulo: 'Ver equipe em pausa', fn: abrirMonitor },
    });
  }
  if (!$('modal-monitor-pausas').classList.contains('hidden')) renderizarMonitor();
}

async function abrirMonitor() {
  abrirModal($('modal-monitor-pausas'));
  renderizarMonitor();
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
    return `<div class="monitor-linha ${passou ? 'excedido' : ''}">
      <span class="avatar avatar-sm">${escaparHtml((u.nome ?? '?').slice(0, 2).toUpperCase())}</span>
      <span class="flex-1 min-w-0"><b class="block truncate">${escaparHtml(u.nome)}</b>
        <small class="text-suave">${escaparHtml(u.pausa_motivo ?? 'Pausa')} · desde ${formatarHora(u.pausa_desde)}</small>
        ${lim ? `<span class="monitor-barra"><span style="width:${pct}%"></span></span>` : ''}</span>
      <span class="text-right text-sm font-semibold ${passou ? 'pausa-excedida' : ''}">${relogio(dec)}<small class="block font-normal text-suave">${lim ? `limite ${u.pausa_limite_min} min` : 'sem limite'}</small></span>
    </div>`;
  }).join('') : '<p class="text-sm text-suave">Ninguém em pausa agora.</p>';
}

// ---------------------------------------------------------------- Configurações → Pausas
export async function carregarPausasConfig() {
  const { data, error } = await supabase.from('motivos')
    .select('id, nome, ordem, ativo, duracao_max_min, horario_inicio, horario_fim')
    .eq('tipo', 'pausa').order('ordem').order('nome');
  pausasCfg = error ? [] : data;
  const gestor = ctx.ehGestor();
  $('form-pausa').classList.toggle('hidden', !gestor);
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
      </div>`).join('')}` : '<p class="text-sm text-suave">Nenhuma pausa cadastrada. Sem pausas, o botão ⏸ faz uma pausa simples, sem motivo.</p>';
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
  if (!confirm(`Excluir a pausa "${m.nome}"? O histórico de quem já usou continua nos registros. Para só esconder do menu, desmarque "Ativa".`)) return;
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
