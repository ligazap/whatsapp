/**
 * app.js
 * Lógica principal do painel: caixa de entrada (abas, filtros, busca),
 * seleção de conversa, chat, ações do ticket (assumir, transferir, encerrar,
 * reabrir), painel de detalhes do contato e integração com o Realtime.
 */
import { supabase, NOME_PRODUTO } from './supabase-client.js';
import { exigirSessao, obterPerfil, logout, definirStatusOnline, aoMudarAutenticacao } from './auth.js';
import { iniciarRealtime } from './realtime.js';
import { inicializarModalAtendimento, abrirModalAtendimento } from './modal-atendimento.js';
import {
  escaparHtml, iniciais, corAvatar, formatarTelefone, formatarHora, formatarHoraLista,
  formatarSeparador, formatarDataHora, debounce, toast, abrirModal, fecharModal,
  registrarModaisGlobais, hidratarIcones, icone, tocarNotificacao,
} from './utils.js';

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------
const CAMPOS_ATENDIMENTO = `
  id, codigo_ticket, status, contato_id, canal_id, departamento_id, usuario_id,
  ultima_mensagem, ultima_mensagem_em, nao_lidas, criado_em, atualizado_em, encerrado_em,
  contato:contatos ( id, nome, ddi, numero_telefone, email, observacoes ),
  canal:canais ( id, nome, numero_whatsapp ),
  departamento:departamentos ( id, nome, cor_identificacao ),
  responsavel:usuarios ( id, nome, avatar_url )
`;

const estado = {
  perfil: null,
  atendimentos: new Map(),
  mensagens: [],
  departamentos: [],
  canais: [],
  usuarios: [],
  aba: 'meus',
  busca: '',
  filtroDepartamento: '',
  filtroCanal: '',
  selecionadoId: null,
  detalhesAbertos: window.innerWidth >= 1280,
  realtimeJaConectou: false,
  acaoEmAndamento: false,
};

const TITULO_BASE = `${NOME_PRODUTO} · Atendimentos`;
const $ = (id) => document.getElementById(id);
const ehGestor = () => ['admin', 'supervisor'].includes(estado.perfil?.funcao);
const atual = () => estado.atendimentos.get(estado.selecionadoId);
const mostrar = (id, visivel) => $(id)?.classList.toggle('hidden', !visivel);
const ROTULO_FUNCAO = { admin: 'Administrador', supervisor: 'Supervisor', atendente: 'Atendente' };

iniciar();

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------
async function iniciar() {
  document.title = TITULO_BASE;
  document.querySelectorAll('[data-nome-produto]').forEach((el) => { el.textContent = NOME_PRODUTO; });
  hidratarIcones();
  registrarModaisGlobais();

  const sessao = await exigirSessao();
  if (!sessao) return;

  try {
    estado.perfil = await obterPerfil();
  } catch (e) {
    console.error(e);
    return mostrarErroFatal(
      'Não encontramos seu perfil na tabela "usuarios". Confira se o sql/schema.sql foi executado ' +
      'antes do cadastro (o trigger cria o perfil automaticamente).',
    );
  }

  renderizarPerfil();

  try {
    await Promise.all([carregarDepartamentos(), carregarCanais(), carregarUsuarios()]);
    preencherFiltros();
    await carregarAtendimentos();
  } catch (e) {
    console.error(e);
    toast(`Falha ao carregar dados: ${e.message}`, 'erro', 8000);
  }

  vincularEventos();

  inicializarModalAtendimento({
    obterCanais: () => estado.canais,
    obterDepartamentos: () => estado.departamentos,
    obterPerfil: () => estado.perfil,
    onCriado: async (id) => {
      await recarregarAtendimento(id);
      trocarAba('meus');
      await selecionarAtendimento(id);
    },
  });

  iniciarRealtime({
    onAtendimento: tratarEventoAtendimento,
    onMensagem: tratarEventoMensagem,
    onUsuario: tratarEventoUsuario,
    onStatus: tratarStatusRealtime,
  });

  definirStatusOnline(true).then(() => atualizarStatusUI(true)).catch(() => {});
  aoMudarAutenticacao((evento) => { if (evento === 'SIGNED_OUT') location.replace('index.html'); });

  $('carregamento')?.remove();
}

function mostrarErroFatal(mensagem) {
  const el = $('carregamento');
  el.innerHTML = `
    <div class="max-w-md text-center p-8">
      <div class="text-4xl mb-3">⚠️</div>
      <p class="text-lg font-semibold mb-2">Não foi possível abrir o painel</p>
      <p class="text-sm text-suave mb-6">${escaparHtml(mensagem)}</p>
      <button id="btn-sair-erro" class="btn btn-secundario">Sair</button>
    </div>`;
  $('btn-sair-erro').onclick = logout;
}

function renderizarPerfil() {
  const p = estado.perfil;
  const av = $('rail-avatar');
  av.textContent = iniciais(p.nome);
  av.style.background = corAvatar(p.nome);
  $('btn-status').title = `${p.nome} — clique para alterar seu status`;
  $('perfil-resumo').textContent = `${p.nome} · ${ROTULO_FUNCAO[p.funcao] ?? p.funcao}`;
  mostrar('aba-todos', ehGestor());
  atualizarStatusUI(p.status_online);
}

function atualizarStatusUI(online) {
  estado.perfil.status_online = online;
  const dot = $('rail-status-dot');
  dot.classList.toggle('online', online);
  dot.classList.toggle('offline', !online);
}

// ---------------------------------------------------------------------------
// Carregamento de dados
// ---------------------------------------------------------------------------
async function carregarDepartamentos() {
  const { data, error } = await supabase.from('departamentos').select('id, nome, cor_identificacao').order('nome');
  if (error) throw error;
  estado.departamentos = data;
}

async function carregarCanais() {
  // Colunas explícitas: o token_meta não é legível pelo front-end (privilégio por coluna)
  const { data, error } = await supabase.from('canais').select('id, nome, numero_whatsapp, status').order('nome');
  if (error) throw error;
  estado.canais = data;
}

async function carregarUsuarios() {
  const { data, error } = await supabase
    .from('usuarios').select('id, nome, email, funcao, avatar_url, status_online').order('nome');
  if (error) throw error;
  estado.usuarios = data;
}

async function carregarAtendimentos() {
  const [abertos, encerrados] = await Promise.all([
    supabase.from('atendimentos').select(CAMPOS_ATENDIMENTO)
      .in('status', ['pendente', 'ativo'])
      .order('ultima_mensagem_em', { ascending: false, nullsFirst: false })
      .limit(500),
    supabase.from('atendimentos').select(CAMPOS_ATENDIMENTO)
      .eq('status', 'encerrado')
      .order('encerrado_em', { ascending: false, nullsFirst: false })
      .limit(100),
  ]);
  if (abertos.error) throw abertos.error;
  if (encerrados.error) throw encerrados.error;

  estado.atendimentos.clear();
  [...abertos.data, ...encerrados.data].forEach((a) => estado.atendimentos.set(a.id, a));
  renderizarLista();
}

async function recarregarAtendimento(id) {
  const { data, error } = await supabase.from('atendimentos').select(CAMPOS_ATENDIMENTO).eq('id', id).maybeSingle();
  if (error) { console.error(error); return null; }

  if (data) estado.atendimentos.set(id, data);
  else estado.atendimentos.delete(id); // RLS: perdemos o acesso (ex.: transferido)

  renderizarLista();

  if (estado.selecionadoId === id) {
    if (data) {
      renderizarCabecalho();
      renderizarInfoTicket();
      if (data.nao_lidas > 0) marcarComoLido(data);
    } else {
      fecharChat();
      toast('Este atendimento saiu da sua visão (transferido ou reatribuído).', 'aviso');
    }
  }
  return data;
}

function preencherFiltros() {
  $('filtro-departamento').innerHTML =
    '<option value="">Todos os departamentos</option><option value="sem">Sem departamento</option>' +
    estado.departamentos.map((d) => `<option value="${d.id}">${escaparHtml(d.nome)}</option>`).join('');
  $('filtro-canal').innerHTML =
    '<option value="">Todos os canais</option>' +
    estado.canais.map((c) => `<option value="${c.id}">${escaparHtml(c.nome)}</option>`).join('');
}

// ---------------------------------------------------------------------------
// Lista / caixa de entrada
// ---------------------------------------------------------------------------
function pertenceAba(a, aba) {
  switch (aba) {
    case 'meus': return a.status === 'ativo' && a.usuario_id === estado.perfil.id;
    case 'fila': return a.status === 'pendente';
    case 'todos': return a.status !== 'encerrado';
    case 'encerrados': return a.status === 'encerrado';
    default: return false;
  }
}

function passaFiltros(a) {
  if (estado.filtroDepartamento === 'sem' && a.departamento_id) return false;
  if (estado.filtroDepartamento && estado.filtroDepartamento !== 'sem'
      && a.departamento_id !== estado.filtroDepartamento) return false;
  if (estado.filtroCanal && a.canal_id !== estado.filtroCanal) return false;

  if (estado.busca) {
    const termo = estado.busca;
    const texto = `${a.contato?.nome ?? ''} ${a.codigo_ticket} ${a.ultima_mensagem ?? ''} ${a.contato?.email ?? ''}`.toLowerCase();
    const telefone = `${a.contato?.ddi ?? ''}${a.contato?.numero_telefone ?? ''}`;
    const digitosBusca = termo.replace(/\D/g, '');
    const casaTexto = texto.includes(termo);
    const casaTelefone = digitosBusca.length >= 3 && telefone.includes(digitosBusca);
    if (!casaTexto && !casaTelefone) return false;
  }
  return true;
}

const dataOrdem = (a) => new Date(a.ultima_mensagem_em || a.atualizado_em || a.criado_em).getTime();

function renderizarLista() {
  const todos = [...estado.atendimentos.values()];
  const filtrados = todos.filter(passaFiltros);

  for (const aba of ['meus', 'fila', 'todos', 'encerrados']) {
    const el = $(`cont-${aba}`);
    if (!el) continue;
    const n = filtrados.filter((a) => pertenceAba(a, aba)).length;
    el.textContent = n > 99 ? '99+' : n;
    el.classList.toggle('hidden', n === 0 || aba === 'encerrados');
  }

  const lista = filtrados
    .filter((a) => pertenceAba(a, estado.aba))
    .sort((x, y) => dataOrdem(y) - dataOrdem(x));

  $('lista-atendimentos').innerHTML = lista.length ? lista.map(htmlItemLista).join('') : htmlListaVazia();
  atualizarTitulo(todos);
}

function htmlItemLista(a) {
  const nome = a.contato?.nome ?? 'Contato';
  const selecionado = a.id === estado.selecionadoId;
  const mostrarResponsavel = a.responsavel && estado.aba !== 'meus';
  return `
    <button type="button" data-id="${a.id}" class="item-atendimento ${selecionado ? 'selecionado' : ''}">
      <div class="avatar" style="background:${corAvatar(nome)}">${escaparHtml(iniciais(nome))}</div>
      <div class="flex-1 min-w-0">
        <div class="flex items-center justify-between gap-2">
          <span class="font-medium truncate">${escaparHtml(nome)}</span>
          <span class="text-[11px] shrink-0 ${a.nao_lidas ? 'text-destaque font-semibold' : 'text-suave'}">
            ${formatarHoraLista(a.ultima_mensagem_em || a.criado_em)}
          </span>
        </div>
        <div class="flex items-center justify-between gap-2 mt-0.5">
          <span class="text-[13px] text-suave truncate">${escaparHtml(a.ultima_mensagem ?? 'Sem mensagens')}</span>
          ${a.nao_lidas ? `<span class="badge-nao-lidas">${a.nao_lidas > 99 ? '99+' : a.nao_lidas}</span>` : ''}
        </div>
        <div class="flex items-center gap-1.5 mt-1.5 text-[11px] text-suave min-w-0">
          <span class="font-mono shrink-0">${escaparHtml(a.codigo_ticket)}</span>
          ${a.departamento ? chipDepartamento(a.departamento) : '<span class="chip">Fila geral</span>'}
          ${mostrarResponsavel ? `<span class="ml-auto truncate" title="Responsável">${escaparHtml(a.responsavel.nome)}</span>` : ''}
        </div>
      </div>
    </button>`;
}

function htmlListaVazia() {
  const textos = {
    meus: ['Nenhum atendimento com você', 'Assuma uma conversa da fila ou crie um novo atendimento.'],
    fila: ['Fila vazia 🎉', 'Novas conversas dos clientes aparecem aqui em tempo real.'],
    todos: ['Nenhum atendimento aberto', 'Quando houver conversas em andamento, elas aparecem aqui.'],
    encerrados: ['Nada encerrado ainda', 'Atendimentos finalizados ficam disponíveis para consulta.'],
  };
  const [titulo, sub] = estado.busca || estado.filtroCanal || estado.filtroDepartamento
    ? ['Nenhum resultado', 'Ajuste a busca ou os filtros.']
    : textos[estado.aba];
  return `
    <div class="flex flex-col items-center justify-center text-center px-8 py-16">
      <div class="w-12 h-12 rounded-full bg-elevado flex items-center justify-center text-suave mb-3">
        ${icone('caixa', 'w-6 h-6')}
      </div>
      <p class="font-medium text-sm">${titulo}</p>
      <p class="text-xs text-suave mt-1">${sub}</p>
    </div>`;
}

function chipDepartamento(dep) {
  return `<span class="chip" style="--chip-cor:${escaparHtml(dep.cor_identificacao)}"><span class="chip-ponto"></span>${escaparHtml(dep.nome)}</span>`;
}

function chipStatus(status) {
  const mapa = {
    pendente: ['Na fila', '#f5a623'],
    ativo: ['Em atendimento', '#00a884'],
    encerrado: ['Encerrado', '#8696a0'],
  };
  const [rotulo, cor] = mapa[status] ?? [status, '#8696a0'];
  return `<span class="chip" style="--chip-cor:${cor}"><span class="chip-ponto"></span>${rotulo}</span>`;
}

function atualizarTitulo(todos) {
  const naoLidas = todos
    .filter((a) => pertenceAba(a, 'meus') || pertenceAba(a, 'fila'))
    .reduce((soma, a) => soma + (a.nao_lidas || 0), 0);
  document.title = naoLidas ? `(${naoLidas}) ${TITULO_BASE}` : TITULO_BASE;
}

function trocarAba(aba) {
  estado.aba = aba;
  document.querySelectorAll('.aba').forEach((b) => b.classList.toggle('ativa', b.dataset.aba === aba));
  renderizarLista();
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------
async function selecionarAtendimento(id) {
  const a = estado.atendimentos.get(id);
  if (!a) return;
  const trocou = estado.selecionadoId !== id;
  estado.selecionadoId = id;

  document.body.classList.add('chat-aberto');
  mostrar('chat-vazio', false);
  mostrar('chat-ativo', true);

  renderizarLista();
  renderizarCabecalho();
  renderizarInfoTicket();

  if (trocou) {
    renderizarDetalhesContato();
    aplicarVisibilidadeDetalhes();
    $('input-mensagem').value = '';
    autoAjustarAltura($('input-mensagem'));
    await carregarMensagens(id);
  }
  marcarComoLido(a);
}

function fecharChat() {
  estado.selecionadoId = null;
  estado.mensagens = [];
  document.body.classList.remove('chat-aberto');
  mostrar('chat-ativo', false);
  mostrar('chat-vazio', true);
  mostrar('painel-detalhes', false);
  renderizarLista();
}

async function carregarMensagens(id) {
  const cont = $('chat-mensagens');
  cont.innerHTML = '<div class="m-auto"><div class="spinner"></div></div>';

  const { data, error } = await supabase
    .from('mensagens').select('*')
    .eq('atendimento_id', id)
    .order('enviado_em', { ascending: false })
    .limit(300);

  if (estado.selecionadoId !== id) return; // usuário trocou de conversa no meio do carregamento
  if (error) {
    cont.innerHTML = `<p class="m-auto text-sm text-red-400">Erro ao carregar mensagens: ${escaparHtml(error.message)}</p>`;
    return;
  }
  estado.mensagens = data.reverse();
  renderizarMensagens(true);
}

function renderizarMensagens(forcarRolagem = false) {
  const cont = $('chat-mensagens');
  const pertoDoFim = cont.scrollHeight - cont.scrollTop - cont.clientHeight < 150;

  if (!estado.mensagens.length) {
    cont.innerHTML = '<p class="m-auto text-sm text-suave">Nenhuma mensagem ainda.</p>';
    return;
  }

  let html = '';
  let diaAnterior = '';
  for (const m of estado.mensagens) {
    const dia = new Date(m.enviado_em).toDateString();
    if (dia !== diaAnterior) {
      html += `<div class="separador-data"><span>${formatarSeparador(m.enviado_em)}</span></div>`;
      diaAnterior = dia;
    }
    html += htmlMensagem(m);
  }
  cont.innerHTML = html;
  if (forcarRolagem || pertoDoFim) cont.scrollTop = cont.scrollHeight;
}

function htmlMensagem(m) {
  if (m.remetente_tipo === 'sistema') {
    return `<div class="msg-sistema"><span>${escaparHtml(m.conteudo)} · ${formatarHora(m.enviado_em)}</span></div>`;
  }
  const saida = m.remetente_tipo === 'atendente';
  return `
    <div class="msg-linha ${saida ? 'saida' : 'entrada'}">
      <div class="bolha ${saida ? 'bolha-saida' : 'bolha-entrada'}">
        ${saida && m.remetente_nome ? `<div class="bolha-autor">${escaparHtml(m.remetente_nome)}</div>` : ''}
        <div class="bolha-texto">${escaparHtml(m.conteudo)}</div>
        <div class="bolha-meta">${formatarHora(m.enviado_em)}${saida ? htmlStatusEnvio(m) : ''}</div>
      </div>
    </div>`;
}

function htmlStatusEnvio(m) {
  const mapa = {
    pendente: ['🕓', 'Enviando…', 'opacity-70'],
    enviada: ['✓', 'Enviada', ''],
    entregue: ['✓✓', 'Entregue', ''],
    lida: ['✓✓', 'Lida', 'text-sky-400'],
    erro: ['⚠', 'Falha no envio', 'text-red-400'],
  };
  const [simbolo, titulo, classe] = mapa[m.status_leitura] ?? mapa.pendente;
  const detalhe = m.erro_detalhe ? `: ${m.erro_detalhe}` : '';
  return `<span class="tick ${classe}" title="${escaparHtml(titulo + detalhe)}">${simbolo}</span>`;
}

function upsertMensagem(m, forcarRolagem = false) {
  const i = estado.mensagens.findIndex((x) => x.id === m.id);
  if (i >= 0) estado.mensagens[i] = { ...estado.mensagens[i], ...m };
  else estado.mensagens.push(m);
  estado.mensagens.sort((x, y) => new Date(x.enviado_em) - new Date(y.enviado_em));
  renderizarMensagens(forcarRolagem);
}

const podeResponder = (a) =>
  a?.status === 'ativo' && (a.usuario_id === estado.perfil.id || ehGestor());

function renderizarCabecalho() {
  const a = atual();
  if (!a) return;
  const nome = a.contato?.nome ?? 'Contato';
  const meu = a.usuario_id === estado.perfil.id;
  const gestor = ehGestor();

  const av = $('chat-avatar');
  av.textContent = iniciais(nome);
  av.style.background = corAvatar(nome);
  $('chat-nome').textContent = nome;
  $('chat-sub').textContent =
    `${formatarTelefone(a.contato?.ddi, a.contato?.numero_telefone)} · ${a.canal?.nome ?? 'Canal'}`;
  $('chat-chips').innerHTML = `
    <span class="font-mono text-xs text-suave">${escaparHtml(a.codigo_ticket)}</span>
    ${chipStatus(a.status)}
    ${a.departamento ? chipDepartamento(a.departamento) : ''}`;

  mostrar('btn-assumir', a.status === 'pendente');
  mostrar('btn-transferir', a.status !== 'encerrado');
  mostrar('btn-encerrar', a.status === 'ativo' && (meu || gestor));
  mostrar('btn-reabrir', a.status === 'encerrado' && (meu || gestor));

  const pode = podeResponder(a);
  mostrar('form-mensagem', pode);
  mostrar('chat-rodape-aviso', !pode);
  if (!pode) {
    const textos = {
      pendente: 'Este atendimento está na fila. Assuma para responder ao cliente.',
      encerrado: 'Atendimento encerrado. Reabra para continuar a conversa.',
      ativo: `Em atendimento por ${a.responsavel?.nome ?? 'outro atendente'}.`,
    };
    $('aviso-texto').textContent = textos[a.status];
    mostrar('btn-assumir-rodape', a.status === 'pendente');
  }
}

// ---------------------------------------------------------------------------
// Ações do ticket
// ---------------------------------------------------------------------------
async function comTrava(fn) {
  if (estado.acaoEmAndamento) return;
  estado.acaoEmAndamento = true;
  try { await fn(); } catch (e) { console.error(e); toast(e.message || 'Erro inesperado.', 'erro'); }
  finally { estado.acaoEmAndamento = false; }
}

async function registrarSistema(atendimentoId, texto) {
  const { error } = await supabase.from('mensagens').insert({
    atendimento_id: atendimentoId,
    remetente_tipo: 'sistema',
    remetente_nome: 'Sistema',
    conteudo: texto,
    status_leitura: 'lida',
  });
  if (error) console.warn('Mensagem de sistema não registrada:', error.message);
}

const acaoAssumir = () => comTrava(async () => {
  const a = atual();
  if (!a) return;
  const { data, error } = await supabase
    .from('atendimentos')
    .update({ usuario_id: estado.perfil.id, status: 'ativo' })
    .eq('id', a.id)
    .eq('status', 'pendente') // evita que dois atendentes assumam ao mesmo tempo
    .select('id');
  if (error) throw error;
  if (!data.length) {
    toast('Outro atendente assumiu este atendimento antes de você.', 'aviso');
    await recarregarAtendimento(a.id);
    return;
  }
  await registrarSistema(a.id, `${estado.perfil.nome} assumiu o atendimento`);
  await recarregarAtendimento(a.id);
  trocarAba('meus');
  $('input-mensagem').focus();
});

const acaoEncerrar = () => comTrava(async () => {
  const a = atual();
  if (!a || !confirm(`Encerrar o atendimento ${a.codigo_ticket} de ${a.contato?.nome}?`)) return;
  // A mensagem de sistema vem ANTES: depois de encerrado, o atendente pode perder o acesso de escrita
  await registrarSistema(a.id, `Atendimento encerrado por ${estado.perfil.nome}`);
  const { error } = await supabase.from('atendimentos').update({ status: 'encerrado' }).eq('id', a.id);
  if (error) throw error;
  toast(`Atendimento ${a.codigo_ticket} encerrado.`, 'sucesso');
  await recarregarAtendimento(a.id);
});

const acaoReabrir = () => comTrava(async () => {
  const a = atual();
  if (!a) return;
  const { error } = await supabase
    .from('atendimentos')
    .update({ status: 'ativo', usuario_id: estado.perfil.id })
    .eq('id', a.id);
  if (error) {
    if (error.code === '23505') throw new Error('Já existe outro atendimento aberto para este contato neste canal.');
    throw error;
  }
  await registrarSistema(a.id, `Atendimento reaberto por ${estado.perfil.nome}`);
  await recarregarAtendimento(a.id);
  trocarAba('meus');
});

function abrirTransferir() {
  const a = atual();
  if (!a) return;
  $('transf-ticket').textContent = `${a.codigo_ticket} · ${a.contato?.nome ?? ''}`;
  $('transf-departamento').innerHTML =
    '<option value="">Fila geral (sem departamento)</option>' +
    estado.departamentos.map((d) =>
      `<option value="${d.id}" ${d.id === a.departamento_id ? 'selected' : ''}>${escaparHtml(d.nome)}</option>`).join('');
  $('transf-usuario').innerHTML =
    '<option value="">— Deixar na fila do departamento —</option>' +
    estado.usuarios
      .filter((u) => u.id !== a.usuario_id)
      .map((u) => `<option value="${u.id}">${u.status_online ? '🟢' : '⚪'} ${escaparHtml(u.nome)} · ${ROTULO_FUNCAO[u.funcao]}</option>`)
      .join('');
  abrirModal($('modal-transferir'));
}

const confirmarTransferencia = (ev) => { ev.preventDefault(); return comTrava(async () => {
  const a = atual();
  if (!a) return;
  const depId = $('transf-departamento').value || null;
  const usuarioId = $('transf-usuario').value || null;
  const dep = estado.departamentos.find((d) => d.id === depId);
  const usr = estado.usuarios.find((u) => u.id === usuarioId);
  const destino = [dep?.nome ?? 'Fila geral', usr?.nome].filter(Boolean).join(' → ');

  const botao = $('btn-confirmar-transferencia');
  botao.disabled = true;
  try {
    // Mensagem de sistema primeiro: após transferir, o atendente pode deixar de ver o ticket
    await registrarSistema(a.id, `${estado.perfil.nome} transferiu para ${destino}`);
    const { error } = await supabase
      .from('atendimentos')
      .update({ departamento_id: depId, usuario_id: usuarioId, status: usuarioId ? 'ativo' : 'pendente' })
      .eq('id', a.id);
    if (error) throw error;
    fecharModal($('modal-transferir'));
    toast(`Transferido para ${destino}.`, 'sucesso');
    await recarregarAtendimento(a.id);
  } finally {
    botao.disabled = false;
  }
}); };

async function enviarMensagem(ev) {
  ev?.preventDefault();
  const a = atual();
  const input = $('input-mensagem');
  const texto = input.value.trim();
  if (!a || !texto || !podeResponder(a)) return;

  input.value = '';
  autoAjustarAltura(input);

  const { data, error } = await supabase
    .from('mensagens')
    .insert({
      atendimento_id: a.id,
      remetente_tipo: 'atendente',
      remetente_nome: estado.perfil.nome,
      remetente_usuario_id: estado.perfil.id,
      conteudo: texto,
      status_leitura: 'pendente', // o backend envia à Meta e atualiza o status
    })
    .select()
    .single();

  if (error) {
    input.value = texto;
    autoAjustarAltura(input);
    toast(`Não foi possível enviar: ${error.message}`, 'erro');
    return;
  }
  upsertMensagem(data, true);
}

async function marcarComoLido(a) {
  if (!a || !a.nao_lidas || document.hidden) return;
  a.nao_lidas = 0;
  renderizarLista();
  const [r1, r2] = await Promise.all([
    supabase.from('atendimentos').update({ nao_lidas: 0 }).eq('id', a.id),
    supabase.from('mensagens').update({ status_leitura: 'lida' })
      .eq('atendimento_id', a.id).eq('remetente_tipo', 'cliente').neq('status_leitura', 'lida'),
  ]);
  if (r1.error || r2.error) console.warn('Falha ao marcar como lido', r1.error ?? r2.error);
}

// ---------------------------------------------------------------------------
// Painel de detalhes
// ---------------------------------------------------------------------------
function aplicarVisibilidadeDetalhes() {
  mostrar('painel-detalhes', Boolean(estado.selecionadoId) && estado.detalhesAbertos);
}

function renderizarDetalhesContato() {
  const a = atual();
  if (!a) return;
  const c = a.contato ?? {};
  const av = $('det-avatar');
  av.textContent = iniciais(c.nome);
  av.style.background = corAvatar(c.nome);
  $('det-nome-titulo').textContent = c.nome ?? '';
  $('det-telefone').textContent = formatarTelefone(c.ddi, c.numero_telefone);
  $('det-nome').value = c.nome ?? '';
  $('det-email').value = c.email ?? '';
  $('det-observacoes').value = c.observacoes ?? '';
}

function renderizarInfoTicket() {
  const a = atual();
  if (!a) return;
  const linhas = [
    ['Ticket', `<span class="font-mono">${escaparHtml(a.codigo_ticket)}</span>`],
    ['Status', chipStatus(a.status)],
    ['Canal', escaparHtml(a.canal?.nome ?? '—')],
    ['Departamento', a.departamento ? chipDepartamento(a.departamento) : 'Fila geral'],
    ['Responsável', escaparHtml(a.responsavel?.nome ?? '—')],
    ['Aberto em', formatarDataHora(a.criado_em)],
  ];
  if (a.encerrado_em) linhas.push(['Encerrado em', formatarDataHora(a.encerrado_em)]);
  $('det-info').innerHTML = linhas
    .map(([k, v]) => `<div class="det-linha"><span>${k}</span><span class="text-right">${v}</span></div>`)
    .join('');
}

async function salvarContato(ev) {
  ev.preventDefault();
  const a = atual();
  if (!a?.contato) return;
  const dados = {
    nome: $('det-nome').value.trim() || a.contato.nome,
    email: $('det-email').value.trim() || null,
    observacoes: $('det-observacoes').value.trim() || null,
  };
  const botao = $('btn-salvar-contato');
  botao.disabled = true;
  const { error } = await supabase.from('contatos').update(dados).eq('id', a.contato.id);
  botao.disabled = false;
  if (error) return toast(`Erro ao salvar contato: ${error.message}`, 'erro');

  // Atualiza o contato em todos os tickets carregados
  for (const at of estado.atendimentos.values()) {
    if (at.contato?.id === a.contato.id) at.contato = { ...at.contato, ...dados };
  }
  renderizarLista();
  renderizarCabecalho();
  renderizarDetalhesContato();
  toast('Contato atualizado.', 'sucesso');
}

// ---------------------------------------------------------------------------
// Realtime
// ---------------------------------------------------------------------------
const recargasAgendadas = new Map();
function agendarRecarga(id) {
  clearTimeout(recargasAgendadas.get(id));
  recargasAgendadas.set(id, setTimeout(() => {
    recargasAgendadas.delete(id);
    recarregarAtendimento(id);
  }, 120));
}

function tratarEventoAtendimento(payload) {
  if (payload.eventType === 'DELETE') {
    const id = payload.old?.id;
    estado.atendimentos.delete(id);
    if (estado.selecionadoId === id) fecharChat(); else renderizarLista();
    return;
  }
  const novo = payload.new;
  if (payload.eventType === 'INSERT' && novo.status === 'pendente') tocarNotificacao();
  // O payload não traz os relacionamentos (contato, departamento…), então buscamos a linha completa
  agendarRecarga(novo.id);
}

function tratarEventoMensagem(payload) {
  const m = payload.new;
  if (!m?.id) return;

  if (m.atendimento_id === estado.selecionadoId) upsertMensagem(m);

  if (payload.eventType === 'INSERT' && m.remetente_tipo === 'cliente') {
    const a = estado.atendimentos.get(m.atendimento_id);
    const relevante = !a || a.usuario_id === estado.perfil.id || a.status === 'pendente';
    const naoEstaVendo = document.hidden || m.atendimento_id !== estado.selecionadoId;
    if (relevante && naoEstaVendo) tocarNotificacao();
  }
}

function tratarEventoUsuario(payload) {
  const u = payload.new;
  const i = estado.usuarios.findIndex((x) => x.id === u.id);
  if (i >= 0) estado.usuarios[i] = { ...estado.usuarios[i], ...u };
  if (u.id === estado.perfil.id) atualizarStatusUI(u.status_online);
}

function tratarStatusRealtime(status) {
  const dot = $('indicador-conexao');
  const texto = $('texto-conexao');
  if (status === 'SUBSCRIBED') {
    dot.className = 'status-dot-inline online';
    texto.textContent = 'Tempo real conectado';
    if (estado.realtimeJaConectou) {
      // Reconectou após queda: ressincroniza o que pode ter sido perdido
      carregarAtendimentos().catch(console.error);
      if (estado.selecionadoId) carregarMensagens(estado.selecionadoId);
    }
    estado.realtimeJaConectou = true;
  } else if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
    dot.className = 'status-dot-inline alerta';
    texto.textContent = 'Reconectando…';
  }
}

// ---------------------------------------------------------------------------
// Eventos de interface
// ---------------------------------------------------------------------------
function autoAjustarAltura(el) {
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}

function vincularEventos() {
  $('lista-atendimentos').addEventListener('click', (ev) => {
    const item = ev.target.closest('[data-id]');
    if (item) selecionarAtendimento(item.dataset.id);
  });

  document.querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => trocarAba(b.dataset.aba)));

  $('busca').addEventListener('input', debounce((ev) => {
    estado.busca = ev.target.value.trim().toLowerCase();
    renderizarLista();
  }, 150));
  $('filtro-departamento').addEventListener('change', (ev) => { estado.filtroDepartamento = ev.target.value; renderizarLista(); });
  $('filtro-canal').addEventListener('change', (ev) => { estado.filtroCanal = ev.target.value; renderizarLista(); });

  $('btn-novo-atendimento').addEventListener('click', () => abrirModalAtendimento());
  $('btn-assumir').addEventListener('click', acaoAssumir);
  $('btn-assumir-rodape').addEventListener('click', acaoAssumir);
  $('btn-encerrar').addEventListener('click', acaoEncerrar);
  $('btn-reabrir').addEventListener('click', acaoReabrir);
  $('btn-transferir').addEventListener('click', abrirTransferir);
  $('form-transferir').addEventListener('submit', confirmarTransferencia);

  $('btn-voltar').addEventListener('click', fecharChat);
  $('btn-detalhes').addEventListener('click', () => { estado.detalhesAbertos = !estado.detalhesAbertos; aplicarVisibilidadeDetalhes(); });
  $('btn-fechar-detalhes').addEventListener('click', () => { estado.detalhesAbertos = false; aplicarVisibilidadeDetalhes(); });
  $('form-contato').addEventListener('submit', salvarContato);

  const input = $('input-mensagem');
  $('form-mensagem').addEventListener('submit', enviarMensagem);
  input.addEventListener('input', () => autoAjustarAltura(input));
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); enviarMensagem(); }
  });

  $('btn-status').addEventListener('click', async () => {
    const novo = !estado.perfil.status_online;
    try {
      await definirStatusOnline(novo);
      atualizarStatusUI(novo);
      toast(novo ? 'Você está online.' : 'Você está offline.', 'info', 2000);
    } catch (e) { toast(e.message, 'erro'); }
  });
  $('btn-sair').addEventListener('click', logout);
  $('btn-sair-mobile').addEventListener('click', logout);

  document.querySelectorAll('.rail-btn[data-view]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.view !== 'atendimentos') toast(`O módulo "${b.title}" chega na próxima etapa do projeto.`, 'info');
  }));

  document.addEventListener('visibilitychange', () => { if (!document.hidden) marcarComoLido(atual()); });
  window.addEventListener('pagehide', () => { definirStatusOnline(false).catch(() => {}); });

  // Atalho: Ctrl/⌘ + K foca a busca
  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); $('busca').focus(); }
  });
}
