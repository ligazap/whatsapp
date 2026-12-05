/**
 * relatorios.js
 * Módulo "Relatórios" (ícone de gráfico na barra lateral). Os números vêm da RPC
 * relatorio_atendimentos, que aplica a permissão: gestores veem a empresa toda;
 * o atendente vê só os próprios atendimentos.
 *   • período (hoje, ontem, 7 e 30 dias, este mês, personalizado), equipe e atendente;
 *   • indicadores: volume, encerrados, TME, TMA, NPS e mensagens;
 *   • gráficos: volume por dia, por hora e motivos de encerramento;
 *   • tabelas por atendente e por equipe; exportação em CSV;
 *   • assistente virtual (só gestores ou "relatorios_empresa"): RPC metricas_assistente.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast } from './utils.js';

const $ = (id) => document.getElementById(id);
let ctx = null;
let dados = null;
let assistente = null;
const ETAPAS = {
  inicio: 'Início', lgpd: 'Aceite da LGPD', menu: 'Menu inicial', especialidade: 'Especialidade', convenio: 'Convênio',
  profissional: 'Profissional', horario: 'Horário', preferencia: 'Período preferido', quem: 'Para quem é', nome: 'Nome',
  nascimento: 'Data de nascimento', cpf: 'CPF', confirmar: 'Confirmação', minhas: 'Minhas consultas', consulta: 'Consulta escolhida',
  cancelar: 'Confirmar cancelamento', preparo: 'Preparo de exames', info: 'Informações',
};
let periodo = { inicio: null, fim: null };

/**
 * @param {object} opcoes
 * @param {() => boolean} opcoes.ehGestor
 * @param {() => Array} opcoes.departamentos
 * @param {() => Array} opcoes.usuarios
 */
export function inicializarRelatorios(opcoes) {
  ctx = opcoes;
  $('rel-periodo').addEventListener('change', () => {
    $('rel-datas').classList.toggle('hidden', $('rel-periodo').value !== 'personalizado');
    if ($('rel-periodo').value !== 'personalizado') carregarRelatorio();
  });
  ['rel-inicio', 'rel-fim', 'rel-equipe', 'rel-atendente'].forEach((id) => $(id).addEventListener('change', carregarRelatorio));
  $('btn-rel-csv').addEventListener('click', exportarCsv);
  // Dica flutuante dos gráficos. data-dica guarda HTML já escapado (escape duplo no atributo).
  const dica = $('rel-dica');
  $('view-relatorios').addEventListener('pointermove', (ev) => {
    const alvo = ev.target.closest('[data-dica]');
    if (!alvo) { dica.classList.add('hidden'); return; }
    dica.innerHTML = alvo.dataset.dica;
    dica.classList.remove('hidden');
    const x = Math.min(ev.clientX + 14, window.innerWidth - dica.offsetWidth - 8);
    dica.style.transform = `translate(${x}px, ${ev.clientY - dica.offsetHeight - 10}px)`;
  });
  $('view-relatorios').addEventListener('pointerleave', () => dica.classList.add('hidden'));
}

export function mostrarRelatorios() {
  const gestor = ctx.ehGestor();
  $('rel-equipe').innerHTML = `<option value="">Todas as equipes</option>${ctx.departamentos()
    .map((d) => `<option value="${d.id}">${escaparHtml(d.nome)}</option>`).join('')}`;
  $('rel-atendente').innerHTML = `<option value="">Todos os atendentes</option>${ctx.usuarios()
    .map((u) => `<option value="${u.id}">${escaparHtml(u.nome)}</option>`).join('')}`;
  $('rel-atendente').classList.toggle('hidden', !gestor);
  $('rel-aviso-atendente').classList.toggle('hidden', gestor);
  carregarRelatorio();
}

// ---------------------------------------------------------------- período
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function calcularPeriodo() {
  const hoje = new Date();
  const menos = (n) => { const d = new Date(hoje); d.setDate(d.getDate() - n); return d; };
  switch ($('rel-periodo').value) {
    case 'hoje': return { inicio: iso(hoje), fim: iso(hoje) };
    case 'ontem': return { inicio: iso(menos(1)), fim: iso(menos(1)) };
    case '30': return { inicio: iso(menos(29)), fim: iso(hoje) };
    case 'mes': return { inicio: iso(new Date(hoje.getFullYear(), hoje.getMonth(), 1)), fim: iso(hoje) };
    case 'personalizado': return { inicio: $('rel-inicio').value, fim: $('rel-fim').value };
    default: return { inicio: iso(menos(6)), fim: iso(hoje) };
  }
}

async function carregarRelatorio() {
  periodo = calcularPeriodo();
  if (!periodo.inicio || !periodo.fim) return;
  $('rel-conteudo').classList.add('carregando');
  const [rel, ass] = await Promise.all([
    supabase.rpc('relatorio_atendimentos', {
      p_inicio: periodo.inicio,
      p_fim: periodo.fim,
      p_departamento_id: $('rel-equipe').value || null,
      p_usuario_id: $('rel-atendente').value || null,
    }),
    ctx.ehGestor() ? supabase.rpc('metricas_assistente', { p_inicio: periodo.inicio, p_fim: periodo.fim }) : Promise.resolve({ data: null }),
  ]);
  $('rel-conteudo').classList.remove('carregando');
  if (rel.error) return toast(rel.error.message, 'erro');
  dados = rel.data;
  assistente = ass.error ? null : ass.data;
  renderizar();
  renderizarAssistente();
}

/** Barras horizontais ordenadas: [{ rotulo, n }] */
function hbarras(itens, vazio) {
  if (!itens.length) return `<p class="rel-vazio">${vazio}</p>`;
  const total = itens.reduce((s, i) => s + i.n, 0);
  const max = Math.max(1, ...itens.map((i) => i.n));
  return itens.map((i) => `
    <div class="rel-hbarra" data-dica="${escaparHtml(`<b>${escaparHtml(i.rotulo)}</b><br>${num(i.n)} (${pct(i.n, total)}%)`)}" tabindex="0">
      <span class="rel-hbarra-rotulo">${escaparHtml(i.rotulo)}</span>
      <span class="rel-hbarra-trilho"><span class="rel-hbarra-valor" style="width:${(i.n / max) * 100}%"></span></span>
      <span class="rel-hbarra-num">${num(i.n)} <small>${pct(i.n, total)}%</small></span>
    </div>`).join('');
}

function renderizarAssistente() {
  const a = assistente;
  const tem = a && (a.conversas || a.pedidos?.total || a.lembretes?.enviados);
  $('rel-assistente').classList.toggle('hidden', !tem);
  if (!tem) return;
  const t = a.por_tipo ?? {};
  const p = a.pedidos ?? {};
  const tile = (rotulo, valor, sub = '') => `
    <div class="rel-tile"><span class="rel-tile-rotulo">${rotulo}</span>
      <span class="rel-tile-valor">${valor}</span>${sub ? `<span class="rel-tile-sub">${sub}</span>` : ''}</div>`;
  const encaminhadas = (a.transferidas ?? 0) + (a.urgentes ?? 0);
  $('rel-ass-tiles').innerHTML = [
    tile('Conversas', num(a.conversas), `${num(a.nao_entendeu)} resposta(s) não entendida(s)`),
    tile('Resolvidas pelo assistente', `${pct(a.resolvidas, a.conversas)}%`, `${num(a.resolvidas)} sem precisar da equipe`),
    tile('Encaminhadas à equipe', num(encaminhadas), a.urgentes ? `${num(a.urgentes)} urgente(s)` : `${pct(encaminhadas, a.conversas)}% das conversas`),
    tile('Sem resposta do paciente', num(a.expiradas), 'encerradas por inatividade'),
    tile('Consultas marcadas', num((t.agendou ?? 0) + (t.remarcou ?? 0)),
      `${num(t.remarcou ?? 0)} remarcadas · ${num(t.confirmou ?? 0)} confirmadas · ${num(t.cancelou ?? 0)} canceladas`),
    tile('Pedidos de agendamento', num(p.total),
      p.total ? `${num(p.agendados)} agendados · ${num(p.pendentes)} esperando${p.resposta_media_h != null ? ` · resposta em ${String(p.resposta_media_h).replace('.', ',')} h` : ''}` : 'nenhum no período'),
  ].join('');

  const dias = a.por_dia ?? [];
  const passo = Math.ceil(dias.length / 10) || 1;
  $('rel-ass-dias').innerHTML = dias.length ? barrasVerticais(dias.map((d, i) => ({
    valor: d.conversas, rotulo: i % passo === 0 ? dataCurta(d.dia) : '',
    dica: `<b>${dataCurta(d.dia)}</b><br>${num(d.conversas)} conversas<br>${num(d.resolvidas)} resolvidas<br>${num(d.transferidas)} para a equipe`,
  })), Math.max(1, ...dias.map((d) => d.conversas))) : '<p class="rel-vazio">Sem conversas no período.</p>';

  $('rel-ass-motivos').innerHTML = hbarras((a.motivos ?? []).map((m) => ({ rotulo: m.motivo, n: m.n })), 'Nenhuma conversa foi para a equipe.');
  $('rel-ass-etapas').innerHTML = hbarras((a.etapas_nao_entendeu ?? []).map((e) => ({ rotulo: ETAPAS[e.etapa] ?? e.etapa, n: e.n })),
    'O assistente entendeu todas as respostas.');
  const esp = a.especialidades ?? [];
  $('rel-ass-esp').innerHTML = esp.length ? `<table class="rel-tabela"><thead><tr><th>Especialidade</th><th>Marcadas</th><th>Pedidos</th></tr></thead>
    <tbody>${esp.map((e) => `<tr><td>${escaparHtml(e.nome)}</td><td>${num(e.agendou)}</td><td>${num(e.solicitou)}</td></tr>`).join('')}</tbody></table>`
    : '<p class="rel-vazio">Nenhuma consulta marcada pelo assistente.</p>';
  const l = a.lembretes ?? {};
  $('rel-ass-lembretes').innerHTML = l.enviados
    ? `<p class="text-sm"><b>${num(l.enviados)}</b> lembrete(s) enviado(s) · ${pct((l.confirmou ?? 0) + (l.remarcar ?? 0) + (l.cancelar ?? 0), l.enviados)}% responderam</p>
      ${hbarras([{ rotulo: 'Confirmaram', n: l.confirmou ?? 0 }, { rotulo: 'Pediram para remarcar', n: l.remarcar ?? 0 }, { rotulo: 'Cancelaram', n: l.cancelar ?? 0 }]
        .filter((x) => x.n), 'Ninguém respondeu pelos botões ainda.')}`
    : '<p class="rel-vazio">Nenhum lembrete enviado no período.</p>';
}

// ---------------------------------------------------------------- formatação
export function duracao(s) {
  if (s == null) return '—';
  s = Math.round(Number(s));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}min` : `${m}min ${String(s % 60).padStart(2, '0')}s`;
}
const num = (n) => Number(n ?? 0).toLocaleString('pt-BR');
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const dataCurta = (d) => d.split('-').reverse().slice(0, 2).join('/');

/** NPS = % promotores (9–10) − % detratores (0–6). */
export function calcularNps(r) {
  if (!r.nps_respostas) return null;
  return Math.round(((r.nps_promotores - r.nps_detratores) / r.nps_respostas) * 100);
}

// ---------------------------------------------------------------- renderização
function renderizar() {
  const r = dados.resumo;
  const nps = calcularNps(r);
  const tile = (rotulo, valor, sub = '') => `
    <div class="rel-tile"><span class="rel-tile-rotulo">${rotulo}</span>
      <span class="rel-tile-valor">${valor}</span>${sub ? `<span class="rel-tile-sub">${sub}</span>` : ''}</div>`;
  $('rel-tiles').innerHTML = [
    tile('Atendimentos', num(r.total), `${num(r.em_atendimento)} em atendimento · ${num(r.em_espera)} em espera`),
    tile('Encerrados', num(r.encerrados), r.sem_atendimento ? `${num(r.sem_atendimento)} sem ser atendidos` : `${pct(r.encerrados, r.total)}% do total`),
    tile('TME', duracao(r.tme_s), 'espera até ser atendido'),
    tile('TMA', duracao(r.tma_s), 'do 1º atendimento ao fim'),
    tile('NPS', nps == null ? '—' : nps, r.nps_respostas ? `${num(r.nps_respostas)} respostas · média ${String(r.nps_media).replace('.', ',')}` : 'sem respostas no período'),
    tile('Mensagens', num(r.msgs_recebidas + r.msgs_enviadas), `${num(r.msgs_recebidas)} recebidas · ${num(r.msgs_enviadas)} enviadas`),
  ].join('');

  // Volume por dia (barras verticais; com muitos dias, rótulos espaçados)
  const dias = dados.por_dia;
  const maxDia = Math.max(1, ...dias.map((d) => d.total));
  const passo = Math.ceil(dias.length / 10);
  $('rel-dias').innerHTML = barrasVerticais(dias.map((d, i) => ({
    valor: d.total, rotulo: i % passo === 0 ? dataCurta(d.dia) : '',
    dica: `<b>${dataCurta(d.dia)}</b><br>${num(d.total)} atendimentos<br>${num(d.encerrados)} encerrados`,
  })), maxDia);

  const horas = dados.por_hora;
  const maxHora = Math.max(1, ...horas.map((h) => h.total));
  $('rel-horas').innerHTML = barrasVerticais(horas.map((h) => ({
    valor: h.total, rotulo: h.hora % 3 === 0 ? `${h.hora}h` : '',
    dica: `<b>${h.hora}h–${h.hora + 1}h</b><br>${num(h.total)} atendimentos`,
  })), maxHora);

  // Motivos de encerramento (barras horizontais, ordenadas)
  const motivos = dados.por_motivo;
  const totalMotivos = motivos.reduce((s, m) => s + m.total, 0);
  const maxMotivo = Math.max(1, ...motivos.map((m) => m.total));
  $('rel-motivos').innerHTML = motivos.length
    ? motivos.map((m) => `
      <div class="rel-hbarra" data-dica="${escaparHtml(`<b>${escaparHtml(m.motivo)}</b><br>${num(m.total)} (${pct(m.total, totalMotivos)}%)`)}" tabindex="0">
        <span class="rel-hbarra-rotulo">${escaparHtml(m.motivo)}</span>
        <span class="rel-hbarra-trilho"><span class="rel-hbarra-valor" style="width:${(m.total / maxMotivo) * 100}%"></span></span>
        <span class="rel-hbarra-num">${num(m.total)} <small>${pct(m.total, totalMotivos)}%</small></span>
      </div>`).join('')
    : '<p class="rel-vazio">Nenhum atendimento encerrado no período.</p>';

  // NPS: distribuição
  $('rel-nps').innerHTML = r.nps_respostas ? `
    <div class="rel-nps-numero">${nps}<small>NPS</small></div>
    ${[['Promotores (9–10)', r.nps_promotores], ['Neutros (7–8)', r.nps_neutros], ['Detratores (0–6)', r.nps_detratores]]
      .map(([rot, n]) => `<div class="rel-hbarra" data-dica="${escaparHtml(`<b>${rot}</b><br>${num(n)} (${pct(n, r.nps_respostas)}%)`)}" tabindex="0">
        <span class="rel-hbarra-rotulo">${rot}</span>
        <span class="rel-hbarra-trilho"><span class="rel-hbarra-valor" style="width:${pct(n, r.nps_respostas)}%"></span></span>
        <span class="rel-hbarra-num">${pct(n, r.nps_respostas)}%</span></div>`).join('')}`
    : '<p class="rel-vazio">Nenhuma avaliação respondida no período.</p>';

  const tabela = (linhas, primeira) => (linhas.length ? `
    <table class="rel-tabela"><thead><tr><th>${primeira}</th><th>Atendimentos</th>${primeira === 'Atendente' ? '<th>Encerrados</th>' : ''}
      <th>TME</th><th>TMA</th>${primeira === 'Atendente' ? '<th>NPS (média)</th>' : ''}</tr></thead>
    <tbody>${linhas.map((l) => `<tr><td>${escaparHtml(l.nome)}</td><td>${num(l.total)}</td>${primeira === 'Atendente' ? `<td>${num(l.encerrados)}</td>` : ''}
      <td>${duracao(l.tme_s)}</td><td>${duracao(l.tma_s)}</td>
      ${primeira === 'Atendente' ? `<td>${l.nps_respostas ? `${String(l.nps_media).replace('.', ',')} <small class="text-suave">(${l.nps_respostas})</small>` : '—'}</td>` : ''}</tr>`).join('')}
    </tbody></table>` : '<p class="rel-vazio">Sem dados no período.</p>');
  $('rel-atendentes').innerHTML = tabela(dados.por_atendente, 'Atendente');
  $('rel-equipes').innerHTML = tabela(dados.por_equipe, 'Equipe');
}

function barrasVerticais(itens, max) {
  return `<div class="rel-colunas" style="--n:${itens.length}">${itens.map((i) => `
    <div class="rel-coluna" data-dica="${escaparHtml(i.dica)}" tabindex="0">
      <span class="rel-coluna-barra" style="height:${(i.valor / max) * 100}%"></span>
      <span class="rel-coluna-rotulo">${escaparHtml(i.rotulo)}</span>
    </div>`).join('')}</div>`;
}

// ---------------------------------------------------------------- CSV
function exportarCsv() {
  if (!dados) return;
  const r = dados.resumo;
  const campo = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
  const linha = (...vs) => vs.map(campo).join(';');
  const linhas = [
    linha('Relatório LigaZap', `${periodo.inicio} a ${periodo.fim}`),
    '',
    linha('Indicador', 'Valor'),
    linha('Atendimentos', r.total), linha('Encerrados', r.encerrados), linha('Em atendimento', r.em_atendimento),
    linha('Em espera', r.em_espera), linha('TME', duracao(r.tme_s)), linha('TMA', duracao(r.tma_s)),
    linha('NPS', calcularNps(r) ?? ''), linha('Respostas NPS', r.nps_respostas),
    linha('Mensagens recebidas', r.msgs_recebidas), linha('Mensagens enviadas', r.msgs_enviadas),
    '',
    linha('Atendente', 'Atendimentos', 'Encerrados', 'TME', 'TMA', 'Nota média (NPS)', 'Respostas NPS'),
    ...dados.por_atendente.map((a) => linha(a.nome, a.total, a.encerrados, duracao(a.tme_s), duracao(a.tma_s), a.nps_media ?? '', a.nps_respostas)),
    '',
    linha('Equipe', 'Atendimentos', 'TME', 'TMA'),
    ...dados.por_equipe.map((e) => linha(e.nome, e.total, duracao(e.tme_s), duracao(e.tma_s))),
    '',
    linha('Motivo de encerramento', 'Quantidade'),
    ...dados.por_motivo.map((m) => linha(m.motivo, m.total)),
    '',
    linha('Dia', 'Atendimentos', 'Encerrados'),
    ...dados.por_dia.map((d) => linha(d.dia, d.total, d.encerrados)),
  ];
  if (assistente?.conversas || assistente?.pedidos?.total) {
    const a = assistente;
    linhas.push('', linha('Assistente virtual', 'Valor'),
      linha('Conversas', a.conversas), linha('Resolvidas pelo assistente', a.resolvidas),
      linha('Encaminhadas à equipe', (a.transferidas ?? 0) + (a.urgentes ?? 0)), linha('Urgentes', a.urgentes),
      linha('Sem resposta do paciente', a.expiradas), linha('Pedidos de agendamento', a.pedidos?.total ?? 0),
      '', linha('Motivo de encaminhamento', 'Quantidade'), ...(a.motivos ?? []).map((m) => linha(m.motivo, m.n)),
      '', linha('Especialidade', 'Marcadas pelo assistente', 'Pedidos'), ...(a.especialidades ?? []).map((e) => linha(e.nome, e.agendou, e.solicitou)));
  }
  // BOM para o Excel abrir com acentos; ";" é o separador padrão do Excel em português
  const blob = new Blob([`﻿${linhas.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `ligazap-relatorio-${periodo.inicio}-a-${periodo.fim}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
