/**
 * pausas.js
 * Sistema de pausas do atendente:
 *   • Configurações → Pausas (admin e supervisor): criar, editar, ativar/desativar e excluir, com
 *     duração limite e janela de horário em que a pausa pode ser usada;
 *   • menu de pausa: mostra o limite e bloqueia pausas fora da janela (o banco também confere);
 *   • alertas: ao iniciar, quando faltam N minutos e quando o limite estoura (repete a cada M min; N e M da
 *     empresa, os mesmos do LigaZap-Alerta-Pausa.exe). Com o alerta do computador ativo, ele toca e abre a
 *     janela; o painel só mostra o aviso na tela, sem som (alertas.js);
 *   • gestores: "Em pausa" na lista, com quem passou do tempo, histórico do dia e alerta quando alguém excede;
 *   • ESCALA por atendente (cada um com o seu horário): alerta no meio da tela na hora da pausa de cada um,
 *     e a linha do tempo do dia mostra quando duas pessoas da mesma equipe ficariam em pausa juntas.
 * O histórico fica em pausas_registro (gravado só pela RPC definir_pausa).
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, icone, ic, formatarHora, confirmar, conteudoAvatar } from './utils.js';
import { mostrarAlerta, fecharAlerta, mostrarAlertaCentral } from './alertas.js';
import { limparDestaquePausa } from './atencao.js';
import { intervalosAlerta, carregar as recarregarAgente } from './agente-pausa.js';

const $ = (id) => document.getElementById(id);
let ctx = null;
let pausasCfg = [];
let escala = [];          // pausas_escala da empresa (com nome do usuário e da pausa)
let equipesDe = new Map(); // usuario_id → Set(departamento_id)
const adiados = new Map(); // "<escala>|<dia>" → horário (ms) para alertar de novo
const TOLERANCIA_MIN = 10;
const DIAS = ['', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];
const avisados = new Set(); // "<usuario>|<inicio>|<marco>": cada alerta sai uma vez
let dispensas = new Set();   // escalas dispensadas hoje por um gestor (não alertam)
let dispensasEm = 0;

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.perfil
 * @param {() => boolean} opcoes.ehGestor
 * @param {() => Array} opcoes.usuarios
 * @param {() => Promise<void>} opcoes.voltarDaPausa
 * @param {(motivoId: string) => Promise<void>} opcoes.pausarPor
 */
export function inicializarPausas(opcoes) {
  ctx = opcoes;
  $('form-escala').addEventListener('submit', adicionarEscala);
  $('form-escala').addEventListener('click', (ev) => ev.target.closest('[data-dia-escala]')?.classList.toggle('ativo'));
  $('lista-escala').addEventListener('click', removerEscala);
  $('escala-dia').addEventListener('change', renderizarLinhaDoTempo);
  carregarEscala();
  setInterval(carregarEscala, 5 * 60000);
  setInterval(verificarEscala, 15000);
  $('form-pausa').addEventListener('submit', criarPausa);
  $('lista-pausas-config').addEventListener('change', mudarPausa);
  $('lista-pausas-config').addEventListener('click', excluirPausa);
  $('chip-pausas').addEventListener('click', abrirMonitor);
  $('form-alerta-pausa').addEventListener('submit', salvarAlertaPausa);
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
    const minha = minhaEscala().filter((e) => e.motivo_id === m.id);
    const hoje = minha.filter((e) => e.dias.includes(diaIso()));
    const pode = minha.length ? hoje.some((e) => janelaEscala(e, m).aberta) : dentroDaJanela(m);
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

/** Chamado logo depois de entrar na pausa. */
export function avisarInicio(m) {
  mostrarAlerta({
    som: 'pausa',
    id: 'pausa-propria',
    tipo: 'info',
    titulo: `Pausa iniciada: ${m.nome}`,
    texto: m.duracao_max_min
      ? `Limite de ${m.duracao_max_min} minuto${m.duracao_max_min > 1 ? 's' : ''} (até as ${formatarHora(new Date(Date.now() + m.duracao_max_min * 60000).toISOString())}). Você não recebe conversas da fila enquanto estiver em pausa.`
      : 'Você não recebe conversas da fila enquanto estiver em pausa.',
    acao: { rotulo: 'Voltar a ficar disponível', fn: () => ctx.voltarDaPausa() },
    tagDesktop: 'pausa-inicio',
  });
}

export function avisarFim() {
  limparDestaquePausa();
  $('btn-pausa')?.classList.remove('pausa-alerta');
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
    status.innerHTML = `${ic('pausa')}${escaparHtml(p.pausa_motivo ?? 'Em pausa')} · <span class="${excedido ? 'pausa-excedida' : ''}">${
      limite == null ? relogio(decorrido) : excedido ? `+${relogio(decorrido - limite)} excedido` : `faltam ${relogio(limite - decorrido)}`}</span>`;
    status.classList.toggle('pausa-estourada', excedido);
    $('btn-pausa')?.classList.toggle('pausa-alerta', excedido); // botão de voltar pulsando enquanto passa do tempo
    if (limite != null) verificarMarcos(p, decorrido, limite);
  } else {
    status.classList.remove('pausa-estourada');
    $('btn-pausa')?.classList.remove('pausa-alerta');
  }
  if (ctx.ehGestor() && Date.now() % 15000 < 1000) atualizarMonitor();
}

function verificarMarcos(p, decorrido, limite) {
  const chave = (marco) => `${p.id}|${p.pausa_desde}|${marco}`;
  const { aviso: AVISO_ANTES_MIN, repetir: REPETIR_EXCEDIDO_MIN } = intervalosAlerta();
  // Avisa antes só se a pausa for maior que a antecedência (a mesma regra do .exe)
  if (limite > AVISO_ANTES_MIN * 60000 && limite - decorrido <= AVISO_ANTES_MIN * 60000 && decorrido < limite && !avisados.has(chave('quase'))) {
    avisados.add(chave('quase'));
    mostrarAlerta({ som: 'pausa', id: 'pausa-quase', tipo: 'aviso', titulo: AVISO_ANTES_MIN > 1 ? `Faltam ${AVISO_ANTES_MIN} minutos da pausa` : 'Falta 1 minuto da pausa', texto: `${p.pausa_motivo}: o limite é de ${p.pausa_limite_min} min.`, tagDesktop: 'pausa-fim' });
  }
  if (decorrido >= limite) {
    // Primeiro aviso no limite; depois repete a cada M minutos enquanto continuar em pausa
    const rodada = Math.floor(minutos(decorrido - limite) / REPETIR_EXCEDIDO_MIN);
    if (!avisados.has(chave(`excedeu-${rodada}`))) {
      avisados.add(chave(`excedeu-${rodada}`));
      fecharAlerta('pausa-quase');
      fecharAlerta('pausa-propria');
      if (!rodada) {
        mostrarAlertaCentral({
          tipo: 'perigo', icone: 'alerta',
          titulo: 'Tempo de pausa esgotado',
          texto: `${p.pausa_motivo}: o limite de ${p.pausa_limite_min} min acabou. Volte ao atendimento; a supervisão é avisada quando a pausa passa do tempo.`,
          botoes: [{ rotulo: 'Voltar a ficar disponível', primario: true, fn: () => ctx.voltarDaPausa() }, { rotulo: 'Entendi' }],
          tagDesktop: 'pausa-estouro',
        });
        return;
      }
      mostrarAlerta({
        som: 'pausa',
        id: 'pausa-excedida',
        tipo: 'perigo',
        titulo: rodada ? `Pausa excedida há ${Math.floor(minutos(decorrido - limite))} min` : 'Tempo de pausa esgotado',
        texto: `${p.pausa_motivo}: limite de ${p.pausa_limite_min} min. A supervisão é avisada quando a pausa passa do tempo.`,
        acao: { rotulo: 'Voltar a ficar disponível', fn: () => ctx.voltarDaPausa() },
        tagDesktop: 'pausa-estouro',
      });
    }
  }
}

// ---------------------------------------------------------------- monitor do gestor
/** Sem presença há mais de 2,5 min: o LigaZap da pessoa está fechado e o painel não consegue avisá-la. */
const painelFechado = (u) => !u.visto_em || Date.now() - new Date(u.visto_em).getTime() > 150000;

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
      texto: `${u.pausa_motivo ?? 'Pausa'}: limite de ${u.pausa_limite_min} min.${painelFechado(u) ? ' O LigaZap dessa pessoa está fechado: o aviso pode não ter chegado até ela.' : ''}`,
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
      <span class="avatar avatar-sm">${conteudoAvatar(u.nome, u.avatar_url)}</span>
      <span class="flex-1 min-w-0"><b class="block truncate">${escaparHtml(u.nome)}</b>
        <small class="text-suave">${escaparHtml(u.pausa_motivo ?? 'Pausa')} · desde ${formatarHora(u.pausa_desde)}</small>
        ${painelFechado(u) ? `<small class="monitor-fechado">${ic('alerta', 'ic-so')}LigaZap fechado: pode não ter visto o aviso</small>` : ''}
        ${lim ? `<span class="monitor-barra"><span style="width:${pct}%"></span></span>` : ''}</span>
      <span class="text-right text-sm font-semibold ${passou ? 'pausa-excedida' : ''}">${relogio(dec)}<small class="block font-normal text-suave">${lim ? `limite ${u.pausa_limite_min} min` : 'sem limite'}</small></span>
    </div>`;
  }).join('') : '<p class="text-sm text-suave">Ninguém em pausa agora.</p>';
}

// ---------------------------------------------------------------- Configurações → Pausas
/** Intervalos do aviso de fim da pausa (empresa): os mesmos no painel e no LigaZap-Alerta-Pausa.exe. */
async function salvarAlertaPausa(ev) {
  ev.preventDefault();
  const b = ev.submitter;
  if (b) b.disabled = true;
  const { error } = await supabase.rpc('definir_alerta_pausa', {
    p_aviso_min: Number($('alerta-pausa-aviso').value), p_repetir_min: Number($('alerta-pausa-repetir').value),
  });
  if (b) b.disabled = false;
  if (error) return toast(error.message, 'erro', 6000);
  await recarregarAgente();
  toast('Aviso de fim da pausa salvo. Os alertas dos computadores passam a usar em até 1 minuto.', 'sucesso', 4000);
}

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
      </div>`).join('')}` : `<p class="text-sm text-suave">Nenhuma pausa cadastrada. Sem pausas, o botão ${ic('pausa', 'ic-so')} faz uma pausa simples, sem motivo.</p>`;
  const iv = intervalosAlerta();
  $('alerta-pausa-aviso').value = iv.aviso;
  $('alerta-pausa-repetir').value = iv.repetir;
  for (const el of $('form-alerta-pausa').elements) el.disabled = !gestor;
  await carregarEscala();
  $('escala-dia').value = String(diaIso());
  renderizarEscalaConfig();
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

/** Janela em que a pausa escalada pode ser iniciada: de 10 min antes até o fim da duração. */
function janelaEscala(e, m, agora = new Date()) {
  const dur = e.duracao_min ?? m?.duracao_max_min ?? 60;
  const ini = minutosDoDia(e.horario);
  const atual = agora.getHours() * 60 + agora.getMinutes();
  return { aberta: e.dias.includes(diaIso(agora)) && atual >= ini - TOLERANCIA_MIN && atual <= ini + dur, ini, fim: ini + dur, dur };
}

const hojeLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** Pausas da escala dispensadas hoje (o atendente vê as suas; o gestor, todas). */
async function carregarDispensas() {
  const { data } = await supabase.from('pausas_dispensas').select('escala_id').eq('data', hojeLocal());
  dispensas = new Set((data ?? []).map((d) => d.escala_id));
  dispensasEm = Date.now();
}

async function carregarEscala() {
  const [e, ud] = await Promise.all([
    supabase.from('pausas_escala').select('id, usuario_id, motivo_id, horario, duracao_min, dias, usuario:usuarios ( nome ), motivo:motivos ( nome, duracao_max_min, ativo )').order('horario'),
    supabase.from('usuario_departamentos').select('usuario_id, departamento_id'),
  ]);
  escala = e.error ? [] : e.data;
  await Promise.all([carregarDispensas(), carregarAdiamentos()]);
  equipesDe = new Map();
  for (const r of ud.data ?? []) {
    if (!equipesDe.has(r.usuario_id)) equipesDe.set(r.usuario_id, new Set());
    equipesDe.get(r.usuario_id).add(r.departamento_id);
  }
  if (!$('lista-escala').closest('.hidden')) renderizarEscalaConfig();
}

/** Posterga no banco (o aviso do novo horário também chega pelo push e pelo alerta da área de trabalho). */
async function postergar(escalaId, chave) {
  adiados.set(chave, Date.now() + 5 * 60000);
  const { data, error } = await supabase.rpc('postergar_pausa', { p_escala_id: escalaId, p_minutos: 5 });
  if (error) { toast(`Pausa postergada só neste navegador: ${error.message}`, 'aviso', 6000); return; }
  adiados.set(chave, new Date(data).getTime());
  toast(`Pausa postergada para as ${formatarHora(data)}.`, 'info', 3000);
}

/** Adiamentos de hoje gravados no banco (sobrevivem a recarregar a página ou trocar de computador). */
async function carregarAdiamentos() {
  const { data } = await supabase.from('pausas_adiamentos').select('escala_id, data, ate').gte('data', hojeLocal());
  for (const a of data ?? []) {
    const chave = `${a.escala_id}|${new Date().toISOString().slice(0, 10)}`;
    const ate = new Date(a.ate).getTime();
    if (!adiados.has(chave) || adiados.get(chave) < ate) adiados.set(chave, ate);
  }
}

/** A cada 15 s: chegou a hora da minha pausa? Alerta no meio da tela. */
async function verificarEscala() {
  const p = ctx?.perfil();
  if (!p || !p.status_online) return; // já em pausa (ou ausente): não chama
  if (Date.now() - dispensasEm > 60000) await carregarDispensas(); // dispensa do gestor vale em até 1 min
  const agora = new Date();
  const atual = agora.getHours() * 60 + agora.getMinutes();
  const dia = agora.toISOString().slice(0, 10);
  for (const e of minhaEscala()) {
    if (!e.dias.includes(diaIso(agora)) || e.motivo?.ativo === false || dispensas.has(e.id)) continue;
    const ini = minutosDoDia(e.horario);
    const chave = `${e.id}|${dia}`;
    const adiado = adiados.get(chave);
    const venceu = adiado ? Date.now() >= adiado : atual >= ini && atual <= ini + 2;
    if (!venceu || avisados.has(`${chave}|${adiado ?? 0}`)) continue;
    avisados.add(`${chave}|${adiado ?? 0}`);
    const dur = e.duracao_min ?? e.motivo?.duracao_max_min ?? 60;
    const fimTxt = `${String(Math.floor((ini + dur) / 60) % 24).padStart(2, '0')}:${String((ini + dur) % 60).padStart(2, '0')}`;
    mostrarAlertaCentral({
      tipo: 'aviso', icone: 'pausa',
      titulo: `Hora da sua pausa: ${e.motivo?.nome ?? 'Pausa'}`,
      texto: `Seu horário é das ${hhmm(e.horario)} às ${fimTxt} (${dur} min). Termine a mensagem que estiver escrevendo e inicie a pausa: o horário de cada um é combinado para que a equipe não pare toda ao mesmo tempo.`,
      // Só dá para iniciar ou postergar (de 5 em 5 min): dispensar a pausa é decisão do gestor
      botoes: [
        { rotulo: 'Iniciar pausa agora', primario: true, fn: () => ctx.pausarPor(e.motivo_id) },
        { rotulo: 'Postergar 5 min', fn: () => postergar(e.id, chave) },
      ],
      tagDesktop: 'pausa-escala',
    });
    break;
  }
}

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
  const gestor = ctx.ehGestor();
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
  $('lista-escala').innerHTML = porUsuario.size ? [...porUsuario.values()].map((itens) => `
    <div class="escala-pessoa">
      <b class="text-sm">${escaparHtml(itens[0].usuario?.nome ?? '—')}</b>
      <div class="flex flex-wrap gap-1.5 mt-1">${itens.map((e) => `
        <span class="escala-item ${e.motivo?.ativo === false ? 'opacity-50' : ''}">
          <b>${escaparHtml(e.motivo?.nome ?? '')}</b> ${hhmm(e.horario)} · ${e.duracao_min ?? e.motivo?.duracao_max_min ?? 60} min
          <small>${e.dias.length === 7 ? 'todos os dias' : e.dias.map((d) => DIAS[d]).join(', ')}</small>
          ${gestor && e.dias.includes(diaIso()) ? (dispensas.has(e.id)
            ? `<button type="button" class="escala-dispensa dispensada" data-dispensar-escala="${e.id}" data-desfazer="1" title="Desfazer a dispensa de hoje">Dispensada hoje · desfazer</button>`
            : `<button type="button" class="escala-dispensa" data-dispensar-escala="${e.id}" title="Só gestores: a pessoa não recebe o aviso desta pausa hoje">Dispensar hoje</button>`) : ''}
          ${gestor ? `<button type="button" data-remover-escala="${e.id}" title="Remover">✕</button>` : ''}
        </span>`).join('')}</div>
    </div>`).join('') : '<p class="text-sm text-suave">Ninguém escalado ainda. Sem escala, cada pausa segue só o limite e o horário gerais.</p>';
  renderizarLinhaDoTempo();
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
    return `<b class="lt-barra ${emConflito.has(e.id) ? 'conflito' : ''}" style="left:${pos(a)}%;width:${pos(b) - pos(a)}%"
      title="${escaparHtml(`${e.motivo?.nome}: ${hm(a)}–${hm(b)}`)}">${escaparHtml(e.motivo?.nome ?? '')}</b>`;
  }).join('')}</div></div>`).join('')}
    </div>`;
  $('conflitos-escala').innerHTML = lista.length
    ? `<p class="erro">${ic('alerta')}${lista.length} sobreposição(ões) na mesma equipe:</p><ul class="text-sm list-disc pl-5">${lista.map((c) => `<li><b>${escaparHtml(c.a.usuario?.nome)}</b> e <b>${escaparHtml(c.b.usuario?.nome)}</b> em pausa juntos das ${hm(c.ini)} às ${hm(c.fim)}</li>`).join('')}</ul>`
    : `<p class="text-sm" style="color:rgb(var(--cor-destaque-forte))">${ic('check_circulo')}Nenhuma sobreposição entre pessoas da mesma equipe neste dia.</p>`;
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
