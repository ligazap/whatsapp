/**
 * supervisao.js
 * Painel de supervisão para TV (administradores, gestores e supervisores): fila por equipe com a maior
 * espera, conversas em andamento, números de hoje e a situação de cada atendente.
 * Lê a RPC painel_supervisao a cada 15 s; os cronômetros andam a cada segundo no navegador.
 * Privacidade: a RPC não devolve nome nem texto de paciente, só protocolos e contagens.
 */
import { supabase } from './supabase-client.js';
import { exigirSessao, obterPerfil } from './auth.js';
import { escaparHtml, ic } from './utils.js';

// Os imports deram certo: avisa o vigia de carregamento (js/vigia-carga.js).
document.documentElement.setAttribute('data-iniciado', '');

const $ = (id) => document.getElementById(id);
let dados = null;
let recebidoEm = 0;     // relógio local quando os dados chegaram
let desvio = 0;         // diferença entre o relógio do banco e o do navegador

const agora = () => Date.now() + desvio;
const decorrido = (seg) => (seg == null ? null : seg + Math.floor((Date.now() - recebidoEm) / 1000));
function duracao(seg) {
  if (seg == null) return '—';
  const s = Math.max(0, Math.floor(seg));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${String(m).padStart(2, '0')}` : `${m}m${String(s % 60).padStart(2, '0')}s`;
}
const minutos = (seg) => (seg == null ? null : seg / 60);
/** Situação da espera, com ícone e texto (a cor nunca vai sozinha). */
function situacaoEspera(seg) {
  const limite = dados?.alerta_espera_min;
  if (seg == null || !limite) return { classe: '', rotulo: '' };
  if (minutos(seg) >= limite) return { classe: 'critico', rotulo: '▲ acima do limite' };
  if (minutos(seg) >= limite * 0.7) return { classe: 'atencao', rotulo: '● perto do limite' };
  return { classe: 'ok', rotulo: '✓ no prazo' };
}

function renderizarNumeros() {
  const fila = dados.fila ?? [];
  const naFila = fila.reduce((n, f) => n + f.aguardando, 0);
  const maiorFila = fila.length ? Math.max(...fila.map((f) => f.maior_espera_seg ?? 0)) : null;
  const h = dados.hoje ?? {};
  const cartoes = [
    { rotulo: 'Na fila agora', valor: naFila, detalhe: naFila ? `maior espera ${duracao(decorrido(maiorFila))}` : 'ninguém esperando', sit: situacaoEspera(decorrido(maiorFila)) },
    { rotulo: 'Em atendimento', valor: dados.em_atendimento, detalhe: `${dados.esperando_resposta} esperando resposta` },
    { rotulo: 'Esperando resposta há', valor: dados.esperando_resposta ? duracao(decorrido(dados.maior_espera_resposta_seg)) : '—', detalhe: 'a mais antiga em atendimento', sit: situacaoEspera(decorrido(dados.maior_espera_resposta_seg)) },
    { rotulo: 'Encerrados hoje', valor: h.encerrados ?? 0, detalhe: `${h.novos ?? 0} conversas novas hoje` },
    { rotulo: 'Espera média hoje', valor: h.tme_seg != null ? duracao(h.tme_seg) : '—', detalhe: `atendimento médio ${h.tma_seg != null ? duracao(h.tma_seg) : '—'}` },
    { rotulo: 'Satisfação hoje', valor: h.nps_media != null ? Number(h.nps_media).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) : '—', detalhe: h.nps_respostas ? `${h.nps_respostas} resposta(s), de 0 a 10` : 'sem respostas ainda' },
  ];
  $('sup-numeros').innerHTML = cartoes.map((c) => `
    <div class="sup-numero ${c.sit?.classe ?? ''}">
      <small>${c.rotulo}</small>
      <b class="tabular-nums">${escaparHtml(String(c.valor))}</b>
      <span>${escaparHtml(c.detalhe)}${c.sit?.rotulo ? ` · <em>${c.sit.rotulo}</em>` : ''}</span>
    </div>`).join('');
}

function renderizarFila() {
  const fila = dados.fila ?? [];
  $('sup-fila').innerHTML = fila.length ? fila.map((f) => {
    const seg = decorrido(f.maior_espera_seg);
    const sit = situacaoEspera(seg);
    return `
      <div class="sup-equipe-fila ${sit.classe}" style="--cor:${escaparHtml(f.cor)}">
        <div class="flex items-baseline justify-between gap-3">
          <b class="truncate">${escaparHtml(f.equipe)}</b>
          <span class="sup-qtd tabular-nums">${f.aguardando}<small> esperando</small></span>
        </div>
        <div class="flex items-center justify-between gap-3 mt-1">
          <span class="sup-suave text-sm">maior espera <b class="tabular-nums text-white">${duracao(seg)}</b>${sit.rotulo ? ` · <em class="sup-sit">${sit.rotulo}</em>` : ''}</span>
          <span class="flex gap-1 flex-wrap justify-end">${(f.protocolos ?? []).map((p) => `<span class="sup-protocolo">${escaparHtml(p)}</span>`).join('')}</span>
        </div>
      </div>`;
  }).join('') : '<p class="sup-vazio">✓ Ninguém esperando na fila.</p>';
}

function renderizarEquipe() {
  const lista = dados.atendentes ?? [];
  const conta = (e) => lista.filter((a) => a.estado === e).length;
  $('sup-resumo-equipe').textContent = `${conta('online')} disponível(is) · ${conta('pausa')} em pausa · ${conta('offline')} fora`;
  $('sup-equipe').innerHTML = lista.length ? lista.map((a) => {
    let estado = '<span class="sup-estado online">● Disponível</span>';
    if (a.estado === 'offline') estado = '<span class="sup-estado offline">○ Fora</span>';
    if (a.estado === 'pausa') {
      const seg = a.pausa_desde ? (agora() - new Date(a.pausa_desde).getTime()) / 1000 : null;
      const estourou = a.pausa_limite_min && seg != null && seg / 60 > a.pausa_limite_min;
      estado = `<span class="sup-estado ${estourou ? 'critico' : 'pausa'}">${estourou ? ic('alerta') : ic('pausa')}${escaparHtml(a.pausa_motivo ?? 'Pausa')} · ${duracao(seg)}${a.pausa_limite_min ? ` de ${a.pausa_limite_min} min` : ''}</span>`;
      // Quem avisa a pessoa do fim da pausa: o alerta do computador (.exe) ou só o navegador
      if (a.alerta_desktop) estado += `<small class="sup-fechado sup-desktop">${ic('computador')}Alerta no computador ativo</small>`;
      else if (a.painel_fechado) {
        estado += `<small class="sup-fechado ${estourou ? 'critico' : ''}">LigaZap fechado${a.alerta_externo ? '' : ' · sem alerta no computador'}</small>`;
      }
    }
    return `
      <div class="sup-pessoa ${a.estado}">
        <b class="truncate">${escaparHtml(a.nome)}</b>
        <span>${estado}</span>
        <span class="sup-suave text-sm tabular-nums text-right"><b class="text-white">${a.ativos}</b> em andamento · ${a.encerrados_hoje} hoje</span>
      </div>`;
  }).join('') : '<p class="sup-vazio">Nenhum usuário ativo.</p>';
}

function renderizar() {
  if (!dados) return;
  renderizarNumeros();
  renderizarFila();
  renderizarEquipe();
  const atraso = Math.floor((Date.now() - recebidoEm) / 1000);
  $('sup-atualizado').textContent = atraso > 45 ? `▲ sem atualizar há ${atraso} s` : `atualizado há ${atraso} s`;
}

async function carregar() {
  const { data, error } = await supabase.rpc('painel_supervisao');
  if (error) {
    $('sup-erro').textContent = /Apenas/.test(error.message) ? error.message : `Não foi possível atualizar: ${error.message}`;
    $('sup-erro').classList.remove('hidden');
    return;
  }
  $('sup-erro').classList.add('hidden');
  dados = data;
  recebidoEm = Date.now();
  desvio = new Date(data.agora).getTime() - recebidoEm;
  $('sup-expediente').textContent = data.em_expediente ? '· dentro do expediente' : '· fora do expediente';
  renderizar();
}

function relogio() {
  $('sup-relogio').textContent = new Date(agora()).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

async function iniciar() {
  if (!(await exigirSessao('supervisao'))) return;
  const perfil = await obterPerfil().catch(() => null);
  $('sup-empresa').textContent = perfil?.empresa?.nome ?? '';
  const telaCheia = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());
  $('sup-tela-cheia').addEventListener('click', telaCheia);
  document.addEventListener('keydown', (ev) => { if (ev.key.toLowerCase() === 'f' && !ev.ctrlKey && !ev.metaKey) telaCheia(); });
  relogio();
  await carregar();
  setInterval(carregar, 15_000);
  setInterval(() => { relogio(); renderizar(); }, 1000);
}

iniciar();
