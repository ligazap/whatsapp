/**
 * app.js
 * Lógica principal do painel: caixa de entrada (abas, filtros, busca),
 * seleção de conversa, chat, ações do ticket (assumir, transferir, encerrar,
 * reabrir), painel de detalhes do contato e integração com o Realtime.
 */
import { supabase, NOME_PRODUTO } from './supabase-client.js';
import { exigirSessao, obterPerfil, logout, definirStatusOnline, aoMudarAutenticacao, urlBase } from './auth.js';
import { iniciarRealtime } from './realtime.js';
import { inicializarModalAtendimento, abrirModalAtendimento } from './modal-atendimento.js';
import { inicializarRespostas, carregarRespostas } from './respostas.js';
import { inicializarEmojis } from './emojis.js';
import {
  inicializarExtras, cliqueExtras, htmlReacoes, htmlCartaoEspecial, temCartao, marcarAchados, fecharBusca, fixadas, alternarFixada,
  ehFavorita, abrirFavoritas,
} from './conversa-extras.js';
import { notificar, ativas as notificacoesAtivas, alternar as alternarNotificacoes, suportado as notificacoesSuportadas } from './notificacoes.js';
import {
  inicializarPausas, htmlMenuPausas, avisarFim, atualizarMonitor, carregarPausasConfig, carregarAlertasConfig,
} from './pausas.js';
import { inicializarAgentePausa, abrirAgentePausa, agenteAtivo, temAgente, controlesPausa } from './agente-pausa.js';
import { definirAgentePausa } from './alertas.js';
import { inicializarAnotacoes, carregarAnotacoes } from './anotacoes.js';
import { inicializarAgendamentos, abrirAgendar, abrirAgendadas } from './agendamentos.js';
import { inicializarCadastros, carregarCadastros, carregarConvites } from './config-cadastros.js';
import { inicializarPainelConfig, abrirConfig, irPara as irParaConfig, invalidarSecoes } from './config/painel.js';
import { inicializarConfigAtendimento, renderizarMotivos, renderizarVariaveis, renderizarEtiquetas } from './config/atendimento.js';
import { inicializarConfigMensagens, carregarMensagensAutomaticas } from './config/mensagens.js';
import { inicializarConfigHorarios, carregarHorarios } from './config/horarios.js';
import { inicializarRelatorios, mostrarRelatorios } from './relatorios.js';
import { inicializarContatos, mostrarContatos, abrirFicha } from './contatos.js';
import { inicializarLembretes, mostrarLembretes } from './lembretes.js';
import { inicializarAgenda, mostrarAgenda, abrirModalConsulta } from './agenda.js';
import { inicializarTranscricao, mostrarTranscricao } from './transcricao.js';
import { inicializarMidias, htmlMidia, textoVisivel, hidratarMidias, abrirGaleria, limpar as limparAnexos } from './midias.js';
import { alternarTema } from './tema.js';
import { iniciarAlertaDemora } from './demora.js';
import { chaveMarca } from './marcas.js';
import * as push from './push.js';
import { inicializarAtencao, verificarPermissoes } from './atencao.js';
import { definirEmpresa, modoSemCusto } from './empresa-atual.js';
import { iniciarInatividade } from './inatividade.js';
import { lerTela, salvarTela, lerRascunho, guardarRascunho } from './sessao-tela.js';
import { exportarConversa } from './exportar-conversa.js';
import { inicializarAjuda, abrirAjuda, temNovidade } from './ajuda.js';
import { janelaAberta, carregarModelos, preencherSeletor, montarCampos, lerParametros, validarParametros } from './modelos.js';
import {
  escaparHtml, iniciais, formatarTelefone, formatarHora,
  formatarSeparador, formatarDataHora, debounce, toast, abrirModal, fecharModal,
  registrarModaisGlobais, hidratarIcones, icone, ic, comIconeDeMidia, tocarNotificacao, tocarAlerta, confirmar, perguntar, conteudoAvatar, fotoQuadrada } from './utils.js';

// Os imports deram certo: avisa o vigia de carregamento (js/vigia-carga.js).
document.documentElement.setAttribute('data-iniciado', '');

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------
const CAMPOS_ATENDIMENTO = `
  id, codigo_ticket, status, contato_id, canal_id, departamento_id, usuario_id,
  ultima_mensagem, ultima_mensagem_em, ultima_msg_cliente_em, entrou_fila_em, ultima_remetente, ultima_status, ultima_mensagem_id, assumido_em, primeiro_atendimento_em, variaveis, nps_status, nps_nota, nao_lidas, assistente_status, prioridade, assistente_resumo, criado_em, atualizado_em, encerrado_em,
  contato:contatos ( id, nome, ddi, numero_telefone, email, observacoes, opt_out_em ),
  canal:canais ( id, nome, numero_whatsapp ),
  departamento:departamentos ( id, nome, cor_identificacao ),
  responsavel:usuarios ( id, nome, avatar_url )
`;

const estado = {
  perfil: null,
  permissoes: new Set(),
  minhasEquipes: new Set(), // equipes de que a pessoa é membro (respostas rápidas por equipe)
  atendimentos: new Map(),
  mensagens: [],
  departamentos: [],
  canais: [],
  usuarios: [],
  modelos: [],
  motivos: [],
  campos: [],
  etiquetas: [],
  contatoEtiquetas: new Map(), // contato_id → Set(etiqueta_id)
  aba: 'meus',
  busca: '',
  filtroDepartamento: '',
  filtroCanal: '',
  selecionadoId: null,
  detalhesAbertos: window.innerWidth >= 1280,
  realtimeJaConectou: false,
  acaoEmAndamento: false,
  soNaoLidas: false,
  mostrarAutores: true,
};

const TITULO_BASE = `${NOME_PRODUTO} · Atendimentos`;
const $ = (id) => document.getElementById(id);
/** Liderança (administrador, gestor e supervisor): vê todas as filas, acompanha a equipe e age em conversas de outros. */
const ehGestor = () => ['admin', 'gestor', 'supervisor'].includes(estado.perfil?.funcao);
/** Configura o atendimento automático (administrador e gestor): horários, feriados, mensagens, automações e agenda.
 * Respostas, etiquetas, motivos, variáveis, equipes e controles de pausas/alertas são da liderança (ehGestor). */
const podeConfigurar = () => ['admin', 'gestor'].includes(estado.perfil?.funcao);
/**
 * Permissão extra. A liderança (supervisor, gestor e administrador) tem todas; o operador, as do perfil de acesso.
 * O banco confere de novo em cada ação (privado.fn_tem_permissao).
 */
const pode = (permissao) => ehGestor() || estado.permissoes.has(permissao);
const atual = () => estado.atendimentos.get(estado.selecionadoId);
const mostrar = (id, visivel) => $(id)?.classList.toggle('hidden', !visivel);
const ROTULO_FUNCAO = { admin: 'Administrador', gestor: 'Gestor', supervisor: 'Supervisor', atendente: 'Operador' };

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
    definirEmpresa(estado.perfil.empresa);
    iniciarInatividade({
      minutos: () => estado.perfil.empresa?.sessao_inatividade_min,
      emUso: () => !document.getElementById('rail-transcricao-ponto')?.classList.contains('hidden'),
    });
    // Chaves que o administrador pode mudar com a equipe conectada (modo sem custo, saída por inatividade)
    setInterval(async () => {
      const { data } = await supabase.from('empresas').select('modo_sem_custo, sessao_inatividade_min')
        .eq('id', estado.perfil.empresa_id).maybeSingle();
      if (data && estado.perfil.empresa) Object.assign(estado.perfil.empresa, data);
    }, 5 * 60 * 1000);
  } catch (e) {
    console.error(e);
    return mostrarErroFatal(
      'Não encontramos seu perfil na tabela "usuarios". Confira se o sql/schema.sql foi executado ' +
      'antes do cadastro (o trigger cria o perfil automaticamente).',
    );
  }

  renderizarPerfil();

  try {
    const [perm, equipes] = await Promise.all([
      supabase.rpc('minhas_permissoes'),
      supabase.from('usuario_departamentos').select('departamento_id').eq('usuario_id', estado.perfil.id),
    ]);
    estado.permissoes = new Set(perm.data ?? []);
    estado.minhasEquipes = new Set((equipes.data ?? []).map((e) => e.departamento_id));
  } catch { /* sem permissões extras */ }

  try {
    await Promise.all([carregarDepartamentos(), carregarCanais(), carregarUsuarios(), atualizarModelos(), carregarCampos()]);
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
    obterModelos: () => estado.modelos,
    recarregarModelos: atualizarModelos,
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
    onSinal: tratarSinalAtendimento,
    onStatus: tratarStatusRealtime,
    empresaId: estado.perfil.empresa_id,
  });

  definirStatusOnline(true).then(() => atualizarStatusUI(true)).catch(() => {});
  iniciarPresenca();
  // Só quem está na lista privada de fornecedores vê o atalho (o banco confere de novo em cada ação)
  $('rail-supervisao')?.classList.toggle('hidden', !pode('painel_supervisao'));
  supabase.rpc('fornecedor_eu').then(({ data }) => $('opcao-fornecedor')?.classList.toggle('hidden', data !== true));
  iniciarAlertaDemora({
    limiteMin: () => estado.perfil.empresa?.alerta_espera_min ?? null,
    ehGestor,
    atendimentos: () => estado.atendimentos.values(),
    abrir: (id) => { trocarView('atendimentos'); abrirAtendimentoPorId(id); },
  });
  inicializarRespostas({
    obterNomes: () => ({ cliente: atual()?.contato?.nome ?? '', atendente: estado.perfil.codinome || estado.perfil.nome }),
    inserirNoCampo,
    podeGerenciar: () => pode('gerenciar_respostas'),
    departamentos: () => estado.departamentos,
    empresaId: () => estado.perfil.empresa_id,
    minhasEquipes: () => (ehGestor() ? null : estado.minhasEquipes),
    enviarAnexo: enviarAnexoResposta,
  });
  carregarRespostas();
  setInterval(atualizarCronometro, 1000);
  aoMudarAutenticacao((evento) => { if (evento === 'SIGNED_OUT') location.replace('index.html'); });

  $('carregamento')?.remove();
  await restaurarTela();
}

// ---------------------------------------------------------------------------
// Ao atualizar a página: volta à mesma tela (módulo, conversa, filtro e Configurações)
// ---------------------------------------------------------------------------
const VIEWS = ['atendimentos', 'contatos', 'relatorios', 'agenda', 'lembretes', 'transcricao'];

function telaAtual() {
  const config = !$('modal-convite')?.classList.contains('hidden')
    ? document.querySelector('.config-nav [data-config].ativa')?.dataset.config ?? null : null;
  return {
    view: viewAtual,
    atendimento: estado.selecionadoId,
    filtro: estado.soNaoLidas ? 'nao-lidas' : 'tudo',
    config,
  };
}

/** Guarda a tela e o rascunho da conversa aberta (ao sair, atualizar ou esconder a aba). */
function guardarEstadoTela() {
  if (!estado.perfil) return;
  salvarRascunhoAtual();
  salvarTela(telaAtual());
}

async function restaurarTela() {
  const tela = lerTela();
  try {
    if (tela.filtro === 'nao-lidas') aplicarFiltroLista('nao-lidas');
    if (tela.atendimento && typeof tela.atendimento === 'string') {
      if (!estado.atendimentos.has(tela.atendimento)) await recarregarAtendimento(tela.atendimento).catch(() => {});
      if (estado.atendimentos.has(tela.atendimento)) await selecionarAtendimento(tela.atendimento);
    }
    if (VIEWS.includes(tela.view) && tela.view !== 'atendimentos') trocarView(tela.view);
    if (typeof tela.config === 'string' && tela.config) await abrirConfig(tela.config);
  } catch (e) {
    console.warn('Não foi possível voltar à tela anterior', e);
  }
  window.addEventListener('pagehide', guardarEstadoTela);
  document.addEventListener('visibilitychange', () => { if (document.hidden) guardarEstadoTela(); });
}

/** Rascunho da conversa aberta (campo escondido ou travado pela janela de 24 h não conta). */
function salvarRascunhoAtual() {
  const input = $('input-mensagem');
  if (!estado.selecionadoId || !input || input.disabled || $('form-mensagem')?.classList.contains('hidden')) return;
  guardarRascunho(estado.perfil?.id, estado.selecionadoId, input.value);
}

function mostrarErroFatal(mensagem) {
  const el = $('carregamento');
  el.innerHTML = `
    <div class="max-w-md text-center p-8">
      <div class="mb-3 flex justify-center text-red-500">${icone('alerta', 'w-10 h-10')}</div>
      <p class="text-lg font-semibold mb-2">Não foi possível abrir o painel</p>
      <p class="text-sm text-suave mb-6">${escaparHtml(mensagem)}</p>
      <button id="btn-sair-erro" class="btn btn-secundario">Sair</button>
    </div>`;
  $('btn-sair-erro').onclick = logout;
}

function renderizarPerfil() {
  const p = estado.perfil;
  const av = $('rail-avatar');
  av.innerHTML = conteudoAvatar(p.nome, p.avatar_url);
  $('perfil-foto-previa').innerHTML = conteudoAvatar(p.nome, p.avatar_url);
  $('btn-remover-foto').classList.toggle('hidden', !p.avatar_url);
  $('perfil-nome').textContent = p.nome;
  // Nome da empresa inteiro (quebra em até 2 linhas); a função fica na dica e no cabeçalho do menu
  $('perfil-resumo').textContent = `${p.empresa?.nome ?? ''}${p.ramal ? ` · Ramal ${p.ramal}` : ''}` || (ROTULO_FUNCAO[p.funcao] ?? p.funcao);
  $('perfil-abrir-menu').title = `${ROTULO_FUNCAO[p.funcao] ?? p.funcao}${p.empresa?.nome ? ` · ${p.empresa.nome}` : ''} — opções do atendente`;
  $('menu-funcao').textContent = ROTULO_FUNCAO[p.funcao] ?? p.funcao;
  $('perfil-nome').title = p.codinome ? `O cliente vê: ${p.codinome}` : '';
  atualizarStatusUI(p.status_online);
}

function atualizarStatusUI(online) {
  estado.perfil.status_online = online;
  const dot = $('rail-status-dot');
  dot.classList.toggle('online', online);
  dot.classList.toggle('offline', !online);
  $('perfil-status').innerHTML = online ? '● Disponível'
    : `${ic('pausa')}${escaparHtml(estado.perfil.pausa_motivo ?? 'Em pausa')}${estado.perfil.pausa_desde ? ' · ' : ''}`;
  if (!online && estado.perfil.pausa_desde) {
    $('perfil-status').insertAdjacentHTML('beforeend', `<span data-desde="${escaparHtml(estado.perfil.pausa_desde)}"></span>`);
  }
  $('btn-pausa').title = online ? 'Pausar (ficar indisponível)' : 'Voltar a ficar disponível';
  $('btn-pausa').innerHTML = icone(online ? 'pausa' : 'play');
  aplicarControlesPausa();
}

/** Pausas desativadas pela empresa: sem botão de pausa (quem ainda está em pausa vê o botão para voltar). */
function aplicarControlesPausa() {
  const semPausa = !controlesPausa().pausas && estado.perfil?.status_online !== false;
  $('btn-pausa').classList.toggle('hidden', semPausa);
  if (semPausa) $('menu-pausa').classList.add('hidden');
  atualizarMonitor();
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

/** Modelos aprovados. Uma falha aqui não impede o painel de abrir. */
async function atualizarModelos() {
  try {
    estado.modelos = await carregarModelos();
  } catch (e) {
    console.warn('Modelos indisponíveis:', e.message);
    estado.modelos = [];
  }
}

async function carregarUsuarios() {
  const { data, error } = await supabase
    .from('usuarios').select('id, nome, codinome, ramal, email, funcao, avatar_url, status_online, ativo, pausa_motivo, pausa_desde, pausa_limite_min').order('nome');
  if (error) throw error;
  estado.usuarios = data;
  await atualizarPresencas();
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
  await carregarEtiquetas();
  renderizarLista();
}

// ---------------------------------------------------------------------------
// Etiquetas de contato
// ---------------------------------------------------------------------------
async function carregarEtiquetas() {
  const contatos = [...new Set([...estado.atendimentos.values()].map((a) => a.contato_id))];
  const [etq, rel] = await Promise.all([
    supabase.from('etiquetas').select('id, nome, cor_identificacao').order('nome'),
    contatos.length
      ? supabase.from('contato_etiquetas').select('contato_id, etiqueta_id').in('contato_id', contatos.slice(0, 300))
      : Promise.resolve({ data: [] }),
  ]);
  estado.etiquetas = etq.error ? [] : etq.data;
  estado.contatoEtiquetas = new Map();
  for (const r of rel.data ?? []) {
    if (!estado.contatoEtiquetas.has(r.contato_id)) estado.contatoEtiquetas.set(r.contato_id, new Set());
    estado.contatoEtiquetas.get(r.contato_id).add(r.etiqueta_id);
  }
}

function etiquetasDoContato(contatoId) {
  const ids = estado.contatoEtiquetas.get(contatoId) ?? new Set();
  return estado.etiquetas.filter((e) => ids.has(e.id));
}

const htmlEtiqueta = (e) =>
  `<span class="etiqueta" style="--etq-cor:${escaparHtml(e.cor_identificacao)}">${escaparHtml(e.nome)}</span>`;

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
/** Marcada como urgente pela triagem do assistente (sinais de emergência): vai ao topo e ganha selo. */
const urgente = (a) => a.prioridade === 2 && a.status !== 'encerrado';

/** Conversa sendo atendida pelo assistente virtual (agendamento): fica fora da fila até ele passar para a equipe. */
const comAssistente = (a) => a.status === 'pendente' && a.assistente_status === 'conversando';

function pertenceAba(a, aba) {
  switch (aba) {
    case 'meus': return a.status === 'ativo' && a.usuario_id === estado.perfil.id;
    case 'fila': return a.status === 'pendente' && !comAssistente(a);
    case 'todos': return a.status !== 'encerrado';
    case 'encerrados': return a.status === 'encerrado';
    default: return false;
  }
}

function passaFiltros(a) {
  // A conversa aberta continua na lista mesmo depois de lida (como no WhatsApp Web)
  if (estado.soNaoLidas && !a.nao_lidas && a.id !== estado.selecionadoId) return false;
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

/** Grupos da lista, como no WhatsApp/IZ.chat: recolhíveis e com contador. */
const GRUPOS = [
  { id: 'meus', titulo: 'Em atendimento', icone: 'mensagem', filtro: (a) => pertenceAba(a, 'meus') },
  { id: 'fila', titulo: 'Em espera', icone: 'relogio', filtro: (a) => pertenceAba(a, 'fila') },
  { id: 'assistente', titulo: 'Com o assistente virtual', icone: 'robo', filtro: comAssistente },
  { id: 'outros', titulo: 'Com outros atendentes', icone: 'usuarios', soGestor: true,
    filtro: (a) => a.status === 'ativo' && a.usuario_id !== estado.perfil.id },
  { id: 'encerrados', titulo: 'Encerrados', icone: 'check', filtro: (a) => a.status === 'encerrado' },
];

function lerRecolhidos() {
  try { return new Set(JSON.parse(localStorage.getItem('ligazap.recolhidos') ?? '["encerrados"]')); }
  catch { return new Set(['encerrados']); }
}
const recolhidos = lerRecolhidos();
function salvarRecolhidos() {
  try { localStorage.setItem('ligazap.recolhidos', JSON.stringify([...recolhidos])); } catch { /* sem armazenamento */ }
}

/** Tela inicial (sem conversa aberta): saudação, números do momento e dica do próximo passo. */
function atualizarInicio(todos) {
  if (!$('inicio-meus')) return;
  const meus = todos.filter((a) => pertenceAba(a, 'meus')).length;
  const fila = todos.filter((a) => pertenceAba(a, 'fila')).length;
  const naoLidas = todos.filter((a) => a.status !== 'encerrado' && a.nao_lidas > 0).length;
  $('inicio-meus').textContent = meus;
  $('inicio-fila').textContent = fila;
  $('inicio-naolidas').textContent = naoLidas;
  const h = new Date().getHours();
  const nome = (estado.perfil?.codinome || estado.perfil?.nome || '').split(' ')[0];
  $('inicio-saudacao').textContent = `${h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite'}${nome ? `, ${nome}` : ''}!`;
  $('inicio-empresa').textContent = estado.perfil?.empresa?.nome ?? '';
  $('inicio-dica').textContent = estado.perfil?.status_online === false
    ? 'Você está em pausa: novas conversas da fila não chegam para você até voltar a ficar disponível.'
    : naoLidas ? `${naoLidas === 1 ? 'Há 1 conversa' : `Há ${naoLidas} conversas`} com mensagens novas. Comece por elas na lista ao lado.`
      : fila ? `${fila === 1 ? '1 paciente aguarda' : `${fila} pacientes aguardam`} na fila. Assuma uma conversa em "Em espera".`
        : 'Tudo em dia. Novas conversas aparecem na lista ao lado em tempo real.';
}

function renderizarLista() {
  const todos = [...estado.atendimentos.values()];
  atualizarInicio(todos);
  const filtrados = todos.filter(passaFiltros);
  const buscando = Boolean(estado.busca || estado.filtroCanal || estado.filtroDepartamento);

  const html = GRUPOS
    .filter((g) => !g.soGestor || ehGestor())
    .map((g) => {
      const fix = fixadas();
      const itens = filtrados.filter(g.filtro)
        .sort((x, y) => (fix.includes(y.id) - fix.includes(x.id)) || (urgente(y) - urgente(x)) || (dataOrdem(y) - dataOrdem(x)));
      if (!itens.length && (buscando || ['outros', 'assistente', 'encerrados'].includes(g.id))) return '';
      const recolhido = recolhidos.has(g.id) && !buscando;
      return `
        <section class="grupo ${recolhido ? 'recolhido' : ''}" data-grupo="${g.id}">
          <button type="button" class="grupo-cabecalho" data-alternar-grupo="${g.id}" aria-expanded="${!recolhido}">
            <span class="grupo-icone">${icone(g.icone, 'w-5 h-5')}</span>
            <span class="font-medium">${g.titulo}</span>
            <span class="grupo-contador">${itens.length > 99 ? '99+' : itens.length}</span>
            <span class="grupo-seta">▾</span>
          </button>
          <div class="grupo-itens">
            ${itens.length ? itens.map((a) => htmlItemLista(a, g.id)).join('')
              : `<p class="text-xs text-suave px-3 py-2">${g.id === 'meus'
                ? 'Nenhum atendimento com você. Assuma uma conversa em espera ou crie um novo.'
                : 'Ninguém esperando.'}</p>`}
          </div>
        </section>`;
    }).join('');

  $('lista-atendimentos').innerHTML = html || htmlListaVazia();
  atualizarTitulo(todos);
  atualizarTempos();
}

/** Ticks antes da prévia quando a última mensagem foi da equipe (como no WhatsApp/IZ.chat). */
function htmlTickPrevia(a) {
  if (a.ultima_remetente !== 'atendente') return '';
  const t = {
    pendente: [ic('relogio', 'ic-so'), 'Aguardando envio', ''], enviando: [ic('relogio', 'ic-so'), 'Enviando', ''], enviada: ['✓', 'Enviada', ''],
    entregue: ['✓✓', 'Entregue', ''], lida: ['✓✓', 'Lida', 'tick-lida'], erro: [ic('alerta', 'ic-so'), 'Falha no envio', 'tick-erro'],
  }[a.ultima_status] ?? ['✓', '', ''];
  return `<span class="tick-previa ${t[2]}" title="${t[1]}">${t[0]}</span> `;
}

/** Atualiza a prévia e leva a conversa ao topo na hora (sem esperar o tempo real). */
function atualizarPrevia(m) {
  const a = estado.atendimentos.get(m.atendimento_id);
  if (!a || !['cliente', 'atendente'].includes(m.remetente_tipo)) return;
  if (a.ultima_mensagem_em && new Date(m.enviado_em) < new Date(a.ultima_mensagem_em)) return;
  Object.assign(a, {
    ultima_mensagem: (m.conteudo ?? '').slice(0, 280), ultima_mensagem_em: m.enviado_em,
    ultima_remetente: m.remetente_tipo, ultima_status: m.status_leitura, ultima_mensagem_id: m.id,
  });
  renderizarLista();
}

function htmlItemLista(a, grupo) {
  const nome = a.contato?.nome ?? 'Contato';
  const selecionado = a.id === estado.selecionadoId;
  const desde = a.status === 'pendente' ? (a.ultima_msg_cliente_em || a.criado_em) : null;
  const cor = /^#[0-9a-f]{3,8}$/i.test(a.departamento?.cor_identificacao ?? '') ? a.departamento.cor_identificacao : null;
  const etiquetas = etiquetasDoContato(a.contato_id);
  return `
    <button type="button" data-id="${a.id}" class="item-atendimento ${selecionado ? 'selecionado' : ''} ${a.nao_lidas ? 'nao-lida' : ''}">
      <div class="item-avatar">
        <div class="avatar">${escaparHtml(iniciais(nome))}</div>
        <span class="item-canal" title="WhatsApp">${icone('whatsapp', 'w-3 h-3')}</span>
      </div>
      <div class="flex-1 min-w-0">
        <div class="item-linha">
          <span class="item-nome truncate">${urgente(a) ? '<span class="selo-urgente">Urgente</span> ' : ''}${escaparHtml(nome)}</span>
          <span class="item-hora" title="Horário da última mensagem">${escaparHtml(formatarHora(a.ultima_mensagem_em || a.criado_em))}</span>
        </div>
        <div class="item-linha mt-0.5">
          <span class="item-previa truncate ${a.nao_lidas ? '' : 'lida'}">${htmlTickPrevia(a)}${comIconeDeMidia(escaparHtml(a.ultima_mensagem ?? 'Sem mensagens'))}</span>
          <span class="flex items-center gap-1 shrink-0">
            ${fixadas().includes(a.id) ? `<span class="item-fixada" title="Conversa fixada">${icone('alfinete', 'w-3.5 h-3.5')}</span>` : ''}
            ${a.nao_lidas ? `<span class="badge-nao-lidas">${a.nao_lidas > 99 ? '99+' : a.nao_lidas}</span>` : ''}
          </span>
        </div>
        <div class="item-rodape">
          <span class="item-equipe" ${cor ? `style="--equipe-cor:${cor}"` : ''}><i></i><span class="truncate">${escaparHtml(a.departamento?.nome ?? 'Fila geral')}</span></span>
          ${grupo === 'outros' && a.responsavel ? `<span class="item-responsavel truncate">${icone('usuario', 'w-3 h-3')}${escaparHtml(a.responsavel.nome)}</span>` : ''}
          ${etiquetas.slice(0, 2).map(htmlEtiqueta).join('')}${etiquetas.length > 2 ? `<span class="item-mais">+${etiquetas.length - 2}</span>` : ''}
          ${desde ? `<span class="item-espera ml-auto" title="Tempo de espera">${icone('relogio', 'w-3 h-3')}<span data-desde="${escaparHtml(desde)}"></span></span>` : ''}
          <span class="item-menu ${desde ? '' : 'ml-auto'}" role="button" tabindex="0" data-menu="${a.id}" title="Ações">•••</span>
        </div>
      </div>
    </button>`;
}

/** Atualiza os relógios de espera e o cronômetro sem redesenhar a lista. */
function formatarDuracao(ms) {
  const seg = Math.max(0, Math.floor(ms / 1000));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(seg / 3600))}:${p(Math.floor((seg % 3600) / 60))}:${p(seg % 60)}`;
}
function atualizarTempos() {
  const agora = Date.now();
  document.querySelectorAll('[data-desde]').forEach((el) => {
    el.textContent = formatarDuracao(agora - new Date(el.dataset.desde).getTime());
  });
}

function htmlListaVazia() {
  const [titulo, sub] = estado.busca || estado.filtroCanal || estado.filtroDepartamento
    ? ['Nenhum resultado', 'Ajuste a pesquisa ou os filtros.']
    : ['Nenhuma conversa ainda', 'Novas conversas dos clientes aparecem aqui em tempo real.'];
  return `
    <div class="flex flex-col items-center justify-center text-center px-8 py-16">
      <div class="w-12 h-12 rounded-full bg-elevado flex items-center justify-center text-suave mb-3">
        ${icone('caixa', 'w-6 h-6')}
      </div>
      <p class="font-medium text-sm">${titulo}</p>
      <p class="text-xs text-suave mt-1">${sub}</p>
    </div>`;
}

function atualizarTitulo(todos) {
  const naoLidas = todos
    .filter((a) => pertenceAba(a, 'meus') || pertenceAba(a, 'fila'))
    .reduce((soma, a) => soma + (a.nao_lidas || 0), 0);
  document.title = naoLidas ? `(${naoLidas}) ${TITULO_BASE}` : TITULO_BASE;
}

/** Filtro "Tudo" / "Não lidas" da lista (chips e atalhos da tela inicial). */
function aplicarFiltroLista(filtro, { renderizar = true } = {}) {
  estado.soNaoLidas = filtro === 'nao-lidas';
  document.querySelectorAll('[data-filtro-lista]').forEach((x) => {
    const ativo = x.dataset.filtroLista === (estado.soNaoLidas ? 'nao-lidas' : 'tudo');
    x.classList.toggle('ativo', ativo);
    x.setAttribute('aria-pressed', String(ativo));
  });
  if (renderizar) renderizarLista();
}

/** Abre (expande) um grupo da lista. */
function trocarAba(grupo) {
  recolhidos.delete(grupo);
  salvarRecolhidos();
  renderizarLista();
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------
async function selecionarAtendimento(id) {
  const a = estado.atendimentos.get(id);
  if (!a) return;
  const trocou = estado.selecionadoId !== id;
  if (trocou) salvarRascunhoAtual(); // o rascunho da conversa anterior fica guardado
  estado.selecionadoId = id;

  document.body.classList.add('chat-aberto');
  mostrar('chat-vazio', false);
  mostrar('chat-ativo', true);

  renderizarLista();
  renderizarCabecalho();
  renderizarInfoTicket();

  if (trocou) {
    fecharBusca();
    cancelarCitacao();
    limparAnexos();
    renderizarDetalhesContato();
    aplicarVisibilidadeDetalhes();
    const input = $('input-mensagem');
    // Rascunho guardado desta conversa (some do campo se a janela de 24 h estiver fechada)
    input.value = input.disabled ? '' : lerRascunho(estado.perfil.id, id);
    autoAjustarAltura(input);
    carregarAnotacoes(a.contato_id);
    await carregarMensagens(id);
  }
  marcarComoLido(a);
}

function fecharChat() {
  salvarRascunhoAtual();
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
  let anterior = null;
  for (const m of estado.mensagens) {
    const dia = new Date(m.enviado_em).toDateString();
    if (dia !== diaAnterior) {
      html += `<div class="separador-data"><span>${formatarSeparador(m.enviado_em)}</span></div>`;
      diaAnterior = dia;
      anterior = null;
    }
    html += htmlMensagem(m, anterior);
    anterior = m;
  }
  cont.innerHTML = html;
  if (forcarRolagem || pertoDoFim) cont.scrollTop = cont.scrollHeight;
  hidratarMidias(cont);
  if (!$('busca-chat').classList.contains('hidden')) marcarAchados();
}

const LIMITE_LER_MAIS = 700;
const textosExpandidos = new Set();
const autorDe = (m) => (m.remetente_tipo === 'atendente'
  ? (m.remetente_nome || 'Atendente')
  : (atual()?.contato?.nome || m.remetente_nome || 'Cliente'));

function htmlMensagem(m, anterior) {
  if (m.remetente_tipo === 'sistema') {
    return `<div class="msg-sistema"><span>${escaparHtml(m.conteudo)} · ${formatarHora(m.enviado_em)}</span></div>`;
  }
  const saida = m.remetente_tipo === 'atendente';
  const autor = saida ? (m.remetente_nome || 'Atendente') : (atual()?.contato?.nome || m.remetente_nome || 'Cliente');
  // Como no WhatsApp: nome e avatar só na primeira mensagem de uma sequência do mesmo autor
  const continuacao = anterior && anterior.remetente_tipo === m.remetente_tipo
    && (anterior.remetente_nome || '') === (m.remetente_nome || '')
    && new Date(m.enviado_em) - new Date(anterior.enviado_em) < 5 * 60 * 1000;
  const avatar = `<div class="msg-avatar ${continuacao ? 'oculto' : ''}" title="${escaparHtml(autor)}">${escaparHtml(iniciais(autor))}</div>`;
  // Citação da mensagem respondida
  const citada = m.resposta_a ? estado.mensagens.find((x) => x.id === m.resposta_a) : null;
  const htmlCitacao = m.resposta_a ? `
    <button type="button" class="citacao" data-ir-msg="${m.resposta_a}" title="Ir para a mensagem">
      <b>${escaparHtml(citada ? autorDe(citada) : 'Mensagem')}</b>
      <span>${escaparHtml(citada ? citada.conteudo : 'Mensagem anterior (fora do histórico carregado)')}</span>
    </button>` : '';
  // "Ler mais…" em textos longos
  const longo = !textosExpandidos.has(m.id) && (m.conteudo.length > LIMITE_LER_MAIS || m.conteudo.split('\n').length > 14);
  const visivel = temCartao(m) ? '' : textoVisivel(m);
  const figurinha = m.tipo === 'sticker' && m.midia_caminho;
  const texto = longo ? `${visivel.slice(0, 500).split('\n').slice(0, 10).join('\n')}…` : visivel;
  return `
    <div class="msg-linha ${saida ? 'saida' : 'entrada'} ${continuacao ? 'continuacao' : 'primeira'} ${(m.reacao_cliente || m.reacao_equipe) ? 'com-reacao' : ''}" data-msg-id="${m.id}">
      ${saida ? '' : avatar}
      ${saida && m.wa_message_id ? `<button type="button" class="btn-reagir" data-reagir="${m.id}" title="Reagir">${icone('sorriso', 'w-[18px] h-[18px]')}</button>` : ''}
      <div class="bolha ${saida ? 'bolha-saida' : 'bolha-entrada'} ${figurinha ? 'figurinha' : ''}">
        <button type="button" class="bolha-menu-btn" data-menu-msg="${m.id}" title="Mais opções" aria-label="Mais opções">⌄</button>
        ${continuacao || !estado.mostrarAutores ? '' : `<div class="bolha-autor">${escaparHtml(autor)}</div>`}
        ${m.encaminhada ? '<div class="bolha-encaminhada">↪ Encaminhada</div>' : ''}
        ${htmlCitacao}
        ${m.midia_caminho ? htmlMidia(m) : ''}
        ${htmlCartaoEspecial(m)}
        ${texto ? `<div class="bolha-texto">${escaparHtml(texto)}</div>` : ''}
        ${longo ? `<div class="bolha-acoes"><button type="button" data-ler-mais="${m.id}">Ler mais…</button></div>` : ''}
        <div class="bolha-meta">${ehFavorita(m.id) ? `<span title="Favorita">${ic('estrela', 'ic-so')}</span> ` : ''}${m.tipo === 'template' ? `<span title="Modelo aprovado">${ic('documento', 'ic-so')}</span> ` : ''}${formatarHora(m.enviado_em)}${saida ? htmlStatusEnvio(m) : ''}</div>
        ${htmlReacoes(m)}
      </div>
      ${!saida && m.wa_message_id ? `<button type="button" class="btn-reagir" data-reagir="${m.id}" title="Reagir">${icone('sorriso', 'w-[18px] h-[18px]')}</button>` : ''}
      ${saida ? avatar : ''}
    </div>`;
}

function htmlStatusEnvio(m) {
  const mapa = {
    pendente: [ic('relogio', 'ic-so'), 'Aguardando envio…', 'opacity-70'],
    enviando: [ic('relogio', 'ic-so'), 'Enviando…', 'opacity-70'],
    enviada: ['✓', 'Enviada', ''],
    entregue: ['✓✓', 'Entregue', ''],
    lida: ['✓✓', 'Lida', 'tick-lida'],
    erro: [ic('alerta', 'ic-so'), 'Falha no envio', 'tick-erro'],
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

/** Resumo que o assistente deixou ao passar a conversa para a equipe (CPF já vem mascarado do banco). */
const resumosOcultos = new Set();
function renderizarResumoAssistente(a) {
  const ver = Boolean(a.assistente_resumo) && a.status !== 'encerrado' && !resumosOcultos.has(a.id);
  mostrar('resumo-assistente', ver);
  if (!ver) return;
  $('resumo-assistente-texto').textContent = a.assistente_resumo;
  mostrar('resumo-urgente', urgente(a));
  $('resumo-assistente').classList.toggle('urgente', urgente(a));
}

function renderizarCabecalho() {
  const a = atual();
  if (!a) return;
  const nome = a.contato?.nome ?? 'Contato';
  const meu = a.usuario_id === estado.perfil.id;
  const gestor = ehGestor();

  $('chat-avatar').textContent = iniciais(nome);
  $('chat-nome').textContent = nome;
  $('chat-sub').textContent = `${a.contato?.ddi ?? ''}${a.contato?.numero_telefone ?? ''} | ${a.canal?.nome ?? 'Canal'}`;
  const situacao = { pendente: 'Em espera', ativo: 'Em atendimento', encerrado: 'Encerrado' }[a.status] ?? a.status;
  $('chat-chips').innerHTML = escaparHtml(`${a.departamento?.nome ?? 'Fila geral'} · ${situacao} · ${a.codigo_ticket}`)
    + (a.contato?.opt_out_em ? ` · ${ic('proibido')}não recebe mensagens programadas` : '');
  renderizarResumoAssistente(a);

  mostrar('btn-assumir', a.status === 'pendente');
  mostrar('btn-transferir', a.status !== 'encerrado');
  mostrar('btn-editar-chat', true);
  mostrar('btn-marcar-consulta', a.status !== 'encerrado');
  mostrar('btn-encerrar', a.status === 'ativo' && (meu || gestor));
  mostrar('btn-reabrir', a.status === 'encerrado' && (meu || gestor));

  const pode = podeResponder(a);
  mostrar('form-mensagem', pode);
  mostrar('chat-rodape-aviso', !pode);

  // Janela de 24 h fechada: só modelo aprovado
  const janela = janelaAberta(a);
  mostrar('aviso-janela', pode && !janela);
  mostrar('aviso-janela-normal', !modoSemCusto());
  mostrar('aviso-janela-sem-custo', modoSemCusto());
  const input = $('input-mensagem');
  input.disabled = pode && !janela;
  input.placeholder = janela
    ? 'Digite uma mensagem ou / para respostas rápidas'
    : modoSemCusto() ? 'Janela de 24 h fechada: aguarde o cliente escrever' : 'Janela de 24 h fechada: use o botão de modelo';
  $('btn-emoji').disabled = pode && !janela;
  $('btn-modelo').classList.toggle('text-destaque', pode && !janela);
  // Fora da janela, o rascunho não pode ser enviado: some do campo (e não fica cortado atrás do aviso)
  if (pode && !janela) input.value = '';
  autoAjustarAltura(input);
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

/**
 * Ações do ticket rodam no banco (RPCs em sql/schema.sql): validam permissão,
 * gravam a mensagem de sistema e alteram o ticket numa única transação.
 */
async function rpc(nome, parametros) {
  const { error } = await supabase.rpc(nome, parametros);
  if (error) throw error;
}

const acaoAssumir = () => comTrava(async () => {
  const a = atual();
  if (!a) return;
  try {
    await rpc('assumir_atendimento', { p_atendimento_id: a.id });
  } catch (e) {
    toast(e.message, 'aviso');
    await recarregarAtendimento(a.id);
    return;
  }
  await recarregarAtendimento(a.id);
  trocarAba('meus');
  $('input-mensagem').focus();
});

/** Finalizar: com motivos cadastrados, abre a Tabulação; senão, só confirma. */
const acaoEncerrar = () => comTrava(async () => {
  const a = atual();
  if (!a) return;
  await carregarMotivos();
  const motivos = estado.motivos.filter((m) => m.tipo === 'encerramento' && m.ativo);
  if (motivos.length) {
    $('tabulacao-ticket').textContent = `${a.codigo_ticket} · ${a.contato?.nome ?? ''}: escolha o motivo para finalizar.`;
    $('lista-tabulacao').innerHTML = motivos
      .map((m) => `<button type="button" data-tabular="${m.id}">${escaparHtml(m.nome)}</button>`).join('');
    abrirModal($('modal-tabulacao'));
    return;
  }
  if (!await confirmar(`Encerrar o atendimento ${a.codigo_ticket} de ${a.contato?.nome}?`)) return;
  await finalizar(a, null);
});

async function finalizar(a, motivoId) {
  await rpc('encerrar_atendimento', { p_atendimento_id: a.id, p_motivo_id: motivoId });
  toast(`Atendimento ${a.codigo_ticket} encerrado.`, 'sucesso');
  await recarregarAtendimento(a.id);
}

async function tabular(ev) {
  const b = ev.target.closest('[data-tabular]');
  const a = atual();
  if (!b || !a) return;
  fecharModal($('modal-tabulacao'));
  try { await finalizar(a, b.dataset.tabular); } catch (e) { toast(e.message, 'erro'); }
}

const acaoReabrir = () => comTrava(async () => {
  const a = atual();
  if (!a) return;
  await rpc('reabrir_atendimento', { p_atendimento_id: a.id });
  await recarregarAtendimento(a.id);
  trocarAba('meus');
});

// ---------------------------------------------------------------------------
// Transferir (abas Agentes / Equipes, como no IZ.chat)
// ---------------------------------------------------------------------------
const transf = { aba: 'agentes', escolhido: null, membros: [] };

async function abrirTransferir() {
  const a = atual();
  if (!a) return;
  $('transf-ticket').textContent = `${a.codigo_ticket} · ${a.contato?.nome ?? ''} · equipe atual: ${a.departamento?.nome ?? 'Fila geral'}`;
  $('transf-busca').value = '';
  $('transf-motivo').value = '';
  transf.escolhido = null;
  await carregarUsuarios().catch(() => {});
  const { data } = await supabase.from('usuario_departamentos').select('usuario_id, departamento_id, recebendo');
  transf.membros = data ?? [];
  trocarAbaTransf('agentes');
  abrirModal($('modal-transferir'));
  setTimeout(() => $('transf-busca').focus(), 60);
}

function trocarAbaTransf(aba) {
  transf.aba = aba;
  transf.escolhido = null;
  document.querySelectorAll('[data-transf-aba]').forEach((b) => b.classList.toggle('ativa', b.dataset.transfAba === aba));
  renderizarTransf();
}

function renderizarTransf() {
  const a = atual();
  const termo = $('transf-busca').value.trim().toLowerCase();
  let html = '';
  if (transf.aba === 'agentes') {
    const lista = estado.usuarios
      .filter((u) => u.ativo !== false && u.id !== a?.usuario_id && (!termo || u.nome.toLowerCase().includes(termo)))
      .sort((x, y) => Number(estaOnline(y)) - Number(estaOnline(x)) || x.nome.localeCompare(y.nome));
    html = lista.map((u) => {
      const on = estaOnline(u);
      const equipes = transf.membros.filter((m) => m.usuario_id === u.id)
        .map((m) => estado.departamentos.find((d) => d.id === m.departamento_id)?.nome).filter(Boolean);
      return `
        <button type="button" class="transf-item ${on ? '' : 'indisponivel'} ${transf.escolhido === u.id ? 'escolhido' : ''}" data-transf="${u.id}">
          <span class="relative"><span class="avatar">${conteudoAvatar(u.nome, u.avatar_url)}</span>
            <span class="status-dot ${on ? 'online' : 'offline'}"></span></span>
          <span class="flex-1 min-w-0">
            <span class="block truncate text-sm font-medium">${escaparHtml(u.nome)}</span>
            <span class="transf-sub block truncate">${on ? 'Disponível' : (u.pausa_motivo ? `Em pausa: ${escaparHtml(u.pausa_motivo)}` : 'Indisponível')} · ${ROTULO_FUNCAO[u.funcao] ?? ''}${u.ramal ? ` · Ramal ${escaparHtml(u.ramal)}` : ''}${equipes.length ? ` · ${escaparHtml(equipes.join(', '))}` : ''}</span>
          </span>
        </button>`;
    }).join('');
    $('transf-dica').textContent = 'O atendimento passa para o agente escolhido e continua na equipe atual.';
  } else {
    const opcoes = [{ id: '', nome: 'Fila geral (sem equipe)' }, ...estado.departamentos]
      .filter((d) => !termo || d.nome.toLowerCase().includes(termo));
    html = opcoes.map((d) => {
      const onlines = d.id
        ? transf.membros.filter((m) => m.departamento_id === d.id && m.recebendo)
          .filter((m) => estaOnline(estado.usuarios.find((u) => u.id === m.usuario_id))).length
        : null;
      const semNinguem = d.id && onlines === 0;
      return `
        <button type="button" class="transf-item ${transf.escolhido === d.id ? 'escolhido' : ''}" data-transf="${d.id}"
          ${semNinguem ? 'title="Equipe não possui agentes online"' : ''}>
          <span class="avatar" style="background:${escaparHtml(d.cor_identificacao ?? '#667781')}">${icone('usuarios', 'w-4 h-4')}</span>
          <span class="flex-1 min-w-0">
            <span class="block truncate text-sm font-medium">${escaparHtml(d.nome)}${d.id === (a?.departamento_id ?? '') ? ' <span class="transf-sub">(atual)</span>' : ''}</span>
            <span class="transf-sub block">${d.id ? (semNinguem ? `${ic('alerta')}Equipe não possui agentes online` : `${onlines} agente(s) online`) : 'Qualquer agente pode assumir'}</span>
          </span>
        </button>`;
    }).join('');
    $('transf-dica').textContent = 'O atendimento volta para a fila (em espera) da equipe escolhida.';
  }
  $('transf-lista').innerHTML = html || '<p class="text-sm text-suave p-3">Nenhum resultado encontrado!</p>';
  $('btn-confirmar-transferencia').disabled = transf.escolhido === null;
}

const confirmarTransferencia = (ev) => { ev.preventDefault(); return comTrava(async () => {
  const a = atual();
  if (!a || transf.escolhido === null) return;
  const paraAgente = transf.aba === 'agentes';
  const depId = paraAgente ? (a.departamento_id ?? null) : (transf.escolhido || null);
  const usuarioId = paraAgente ? transf.escolhido : null;
  const destino = paraAgente
    ? estado.usuarios.find((u) => u.id === usuarioId)?.nome
    : (estado.departamentos.find((d) => d.id === depId)?.nome ?? 'Fila geral');
  const botao = $('btn-confirmar-transferencia');
  botao.disabled = true;
  try {
    await rpc('transferir_atendimento', {
      p_atendimento_id: a.id, p_departamento_id: depId, p_usuario_id: usuarioId,
      p_motivo: $('transf-motivo').value.trim() || null,
    });
    fecharModal($('modal-transferir'));
    toast(`Transferido para ${destino}.`, 'sucesso');
    await recarregarAtendimento(a.id);
  } finally {
    botao.disabled = false;
  }
}); };

// ---------------------------------------------------------------------------
// Responder com citação
// ---------------------------------------------------------------------------
function responderA(id) {
  const a = atual();
  if (!podeResponder(a)) return toast('Assuma o atendimento para responder.', 'aviso');
  if (!janelaAberta(a)) return toast('A janela de 24 h está fechada: envie um modelo aprovado.', 'aviso');
  const m = estado.mensagens.find((x) => x.id === id);
  if (!m) return;
  estado.respondendo = id;
  $('citacao-autor').textContent = autorDe(m);
  $('citacao-texto').textContent = m.conteudo;
  mostrar('citacao-barra', true);
  $('input-mensagem').focus();
}

function cancelarCitacao() {
  estado.respondendo = null;
  mostrar('citacao-barra', false);
}

function cliqueNasMensagens(ev) {
  if (cliqueExtras(ev)) return;
  const responder = ev.target.closest('[data-responder]');
  if (responder) return responderA(responder.dataset.responder);
  const lerMais = ev.target.closest('[data-ler-mais]');
  if (lerMais) { textosExpandidos.add(lerMais.dataset.lerMais); return renderizarMensagens(); }
  const ir = ev.target.closest('[data-ir-msg]');
  if (ir) {
    const alvo = document.querySelector(`[data-msg-id="${CSS.escape(ir.dataset.irMsg)}"]`);
    if (!alvo) return toast('A mensagem citada está fora do histórico carregado.', 'info', 2000);
    alvo.scrollIntoView({ behavior: 'smooth', block: 'center' });
    alvo.classList.add('destacada');
    setTimeout(() => alvo.classList.remove('destacada'), 1500);
  }
}

async function enviarMensagem(ev) {
  ev?.preventDefault();
  const a = atual();
  const input = $('input-mensagem');
  const texto = input.value.trim();
  if (!a || !podeResponder(a)) return;
  if (!janelaAberta(a)) { abrirModalModelo(); return; }
  if (!texto) return;

  input.value = '';
  autoAjustarAltura(input);
  guardarRascunho(estado.perfil.id, a.id, '');

  const { data, error } = await supabase
    .from('mensagens')
    // Remetente, status "pendente" e horário são definidos pelo banco (trigger);
    // o backend envia à Meta e atualiza o status.
    .insert({ atendimento_id: a.id, conteudo: texto, ...(estado.respondendo ? { resposta_a: estado.respondendo } : {}) })
    .select()
    .single();

  if (error) {
    input.value = texto;
    autoAjustarAltura(input);
    guardarRascunho(estado.perfil.id, a.id, texto);
    toast(`Não foi possível enviar: ${error.message}`, 'erro');
    return;
  }
  cancelarCitacao();
  upsertMensagem(data, true);
  atualizarPrevia(data); // a conversa sobe para o topo na hora, como no IZ.chat
}

/** Só o responsável zera o contador: espiar a fila não esconde mensagens novas da equipe. */
async function marcarComoLido(a) {
  if (!a || !a.nao_lidas || document.hidden) return;
  if (a.status !== 'ativo' || a.usuario_id !== estado.perfil.id) return;
  a.nao_lidas = 0;
  renderizarLista();
  const { error } = await supabase.rpc('marcar_como_lido', { p_atendimento_id: a.id });
  if (error) console.warn('Falha ao marcar como lido', error);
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
  $('det-avatar').textContent = iniciais(c.nome);
  $('det-nome-titulo').textContent = c.nome ?? '';
  $('det-telefone').textContent = formatarTelefone(c.ddi, c.numero_telefone);
  const aberto = new Date(a.criado_em);
  $('det-aberto').innerHTML = `${ic('calendario', 'ic-tom')}${aberto.toLocaleDateString('pt-BR')}&ensp;${ic('relogio', 'ic-tom')}${escaparHtml(formatarHora(a.criado_em))}`;
  $('det-canal').textContent = a.canal ? `${a.canal.nome}${a.canal.numero_whatsapp ? ` · ${a.canal.numero_whatsapp}` : ''}` : '';
}

// ---------------------------------------------------------------------------
// Variáveis do atendimento (copiar com um clique; campos personalizados editáveis)
// ---------------------------------------------------------------------------
async function carregarCampos() {
  const { data, error } = await supabase.from('campos_personalizados').select('id, rotulo, ordem, ativo').order('ordem').order('rotulo');
  estado.campos = error ? [] : data;
}

function htmlVariavel(rotulo, valor, { copiar = true, campoId = null } = {}) {
  const vazio = !valor;
  return `
    <div class="var-linha">
      <span class="var-rotulo">${ic('etiqueta', 'ic-tom')}${escaparHtml(rotulo)}:</span>
      <span class="var-valor ${vazio ? 'vazio' : ''}" title="${escaparHtml(valor || '')}">${vazio ? 'Vazio' : escaparHtml(valor)}</span>
      ${campoId ? `<button type="button" class="var-acao" data-editar-var="${campoId}" title="Editar">✎</button>` : ''}
      ${copiar && !vazio ? `<button type="button" class="var-acao" data-copiar="${escaparHtml(valor)}" title="Copiar">${icone('copiar', 'w-3.5 h-3.5')}</button>` : ''}
    </div>`;
}

async function cliqueVariaveis(ev) {
  const copiar = ev.target.closest('[data-copiar]');
  if (copiar) {
    try {
      await navigator.clipboard.writeText(copiar.dataset.copiar);
      toast(`Copiado: ${copiar.dataset.copiar}`, 'sucesso', 1500);
    } catch { toast('Não foi possível copiar (permita a área de transferência no navegador).', 'aviso'); }
    return;
  }
  const editar = ev.target.closest('[data-editar-var]');
  const a = atual();
  if (!editar || !a) return;
  const campo = estado.campos.find((c) => c.id === editar.dataset.editarVar);
  const atualValor = a.variaveis?.[campo.id] ?? '';
  const novo = await perguntar(`${campo.rotulo}\n\nValor desta variável no atendimento ${a.codigo_ticket}. Em branco, apaga o valor.`,
    { valor: atualValor, placeholder: campo.rotulo, max: 500 });
  if (novo === null || novo.trim() === atualValor) return;
  const { error } = await supabase.rpc('definir_variavel', { p_atendimento_id: a.id, p_campo_id: campo.id, p_valor: novo });
  if (error) return toast(error.message, 'erro');
  a.variaveis = { ...(a.variaveis ?? {}) };
  if (novo.trim()) a.variaveis[campo.id] = novo.trim(); else delete a.variaveis[campo.id];
  renderizarInfoTicket();
}

function renderizarInfoTicket() {
  const a = atual();
  if (!a) return;
  const protocolo = String(a.codigo_ticket ?? '').replace(/^#/, '');
  // Telefone no formato usado pela equipe: DDD + número, sem o código do país (ex.: 84933005713)
  const telefone = a.contato?.ddi === '55' ? a.contato?.numero_telefone : `${a.contato?.ddi ?? ''}${a.contato?.numero_telefone ?? ''}`;
  $('det-variaveis').innerHTML = [
    htmlVariavel('Protocolo', protocolo),
    htmlVariavel('Telefone', telefone),
    ...estado.campos.filter((c) => c.ativo)
      .map((c) => htmlVariavel(c.rotulo, a.variaveis?.[c.id] ?? '', { campoId: c.id })),
  ].join('');
  $('det-etiquetas').innerHTML = etiquetasDoContato(a.contato_id).map(htmlEtiqueta).join('');
  const linhas = [
    ...(a.nps_status ? [['Avaliação', a.nps_nota != null ? `${ic('estrela', 'ic-tom')}${a.nps_nota}/10` : a.nps_status === 'aguardando' ? 'aguardando nota' : 'sem resposta']] : []),
  ];
  if (a.encerrado_em) linhas.push(['Encerrado em', formatarDataHora(a.encerrado_em)]);
  $('det-info').innerHTML = linhas
    .map(([k, v]) => `<div class="det-linha"><span>${k}</span><span class="text-right">${v}</span></div>`)
    .join('');
}

/** Depois de salvar na ficha: atualiza o contato em todos os tickets carregados. */
function aoAlterarContato(c) {
  for (const at of estado.atendimentos.values()) {
    if (at.contato?.id === c.id) at.contato = { ...at.contato, nome: c.nome, email: c.email, observacoes: c.observacoes };
  }
  renderizarLista();
  if (atual()) { renderizarCabecalho(); renderizarDetalhesContato(); renderizarInfoTicket(); }
}

// ---------------------------------------------------------------------------
// Modelos de mensagem (templates)
// ---------------------------------------------------------------------------
const modeloEscolhido = () => estado.modelos.find((m) => m.id === $('modelo-escolha').value);

async function abrirModalModelo() {
  const a = atual();
  if (!a || !podeResponder(a)) return;
  if (modoSemCusto() && !janelaAberta(a)) {
    return toast('Modo sem custo ligado: fora da janela de 24 h a Meta cobra pela mensagem. Aguarde o cliente escrever (o administrador pode mudar isso em Configurações → Custos da Meta).', 'aviso', 8000);
  }
  await atualizarModelos();
  const qtd = preencherSeletor($('modelo-escolha'), estado.modelos, a.canal_id);
  montarCampos(null, $('modelo-campos'), $('modelo-previa'));
  mostrar('modelo-sem', qtd === 0);
  mostrar('btn-sincronizar-modelos', estado.perfil.funcao === 'admin');
  $('erro-modelo').classList.add('hidden');
  abrirModal($('modal-modelo'));
}

async function enviarModelo(ev) {
  ev.preventDefault();
  const a = atual();
  const modelo = modeloEscolhido();
  const parametros = lerParametros($('modelo-campos'));
  const erro = validarParametros(modelo, parametros);
  const elErro = $('erro-modelo');
  if (erro) { elErro.textContent = erro; elErro.classList.remove('hidden'); return; }

  const botao = $('btn-enviar-modelo');
  botao.disabled = true;
  const { error } = await supabase.rpc('enviar_modelo', {
    p_atendimento_id: a.id, p_modelo_id: modelo.id, p_parametros: parametros,
  });
  botao.disabled = false;
  if (error) { elErro.textContent = error.message; elErro.classList.remove('hidden'); return; }
  fecharModal($('modal-modelo'));
  toast(`Modelo "${modelo.nome}" enviado.`, 'sucesso');
}

async function sincronizarModelosAgora() {
  const { error } = await supabase.rpc('sincronizar_modelos');
  if (error) return toast(error.message, 'erro');
  toast('Sincronizando com a Meta…', 'info', 2500);
  setTimeout(async () => {
    await atualizarModelos();
    const a = atual();
    if (a) {
      const qtd = preencherSeletor($('modelo-escolha'), estado.modelos, a.canal_id);
      mostrar('modelo-sem', qtd === 0);
    }
    toast('Modelos atualizados.', 'sucesso', 2500);
  }, 4000);
}

// ---------------------------------------------------------------------------
// Presença: batimento a cada minuto. Quem fecha a aba (ou perde a conexão)
// some sozinho após ~2,5 min, sem depender do evento "pagehide".
// ---------------------------------------------------------------------------
const INTERVALO_PRESENCA_MS = 60_000;
const LIMITE_PRESENCA_MS = 150_000;

function estaOnline(u) {
  return Boolean(u?.status_online && u.visto_em && Date.now() - new Date(u.visto_em).getTime() < LIMITE_PRESENCA_MS);
}

/** Quem está online: a presença fica numa tabela fora do tempo real (lida a cada minuto). */
async function atualizarPresencas() {
  const { data } = await supabase.from('presencas').select('usuario_id, visto_em');
  const visto = new Map((data ?? []).map((p) => [p.usuario_id, p.visto_em]));
  for (const u of estado.usuarios) u.visto_em = visto.get(u.id) ?? null;
}

function iniciarPresenca() {
  const bater = () => supabase.rpc('registrar_presenca').then(({ error }) => {
    if (error) console.warn('Falha ao registrar presença', error.message);
  });
  bater();
  setInterval(bater, INTERVALO_PRESENCA_MS);
  atualizarPresencas();
  setInterval(atualizarPresencas, INTERVALO_PRESENCA_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) bater(); });
}

// ---------------------------------------------------------------------------
// Configurações: a janela fica em js/config/painel.js e cada seção no seu módulo
// ---------------------------------------------------------------------------
const ctxConfig = {
  perfil: () => estado.perfil,
  aoMudarEmpresa: (dados) => { if (estado.perfil.empresa) Object.assign(estado.perfil.empresa, dados); renderizarPerfil(); },
  departamentos: () => estado.departamentos,
  canais: () => estado.canais,
  irPara: (secao) => irParaConfig(secao),
  aoMudar: async () => {
    await Promise.all([carregarDepartamentos(), carregarCanais(), carregarMotivos(), carregarCampos(), carregarRespostas(), carregarEtiquetas()]);
    cadastrosPromessa = null;
    invalidarSecoes(['primeiros']); // as outras seções relêem ao abrir
  },
};
let cadastrosPromessa = null;
const carregarCadastrosUmaVez = () => (cadastrosPromessa ??= carregarCadastros());

// ---------------------------------------------------------------------------
// Motivos (tabulação e pausa)
// ---------------------------------------------------------------------------
async function carregarMotivos() {
  const { data, error } = await supabase.from('motivos')
    .select('id, tipo, nome, ordem, ativo, pesquisa_nps, duracao_max_min, horario_inicio, horario_fim').order('ordem').order('nome');
  estado.motivos = error ? [] : data;
}

// ---------------------------------------------------------------------------
// Pausa com motivo
// ---------------------------------------------------------------------------
async function abrirMenuPausa(ev) {
  ev?.stopPropagation();
  if (!estado.perfil.status_online) return voltarDaPausa();
  if (!controlesPausa().pausas) return toast('As pausas estão desativadas nesta empresa.', 'info', 4000);
  await carregarMotivos();
  const motivos = estado.motivos.filter((m) => m.tipo === 'pausa' && m.ativo);
  if (!motivos.length) return alternarDisponibilidade(); // sem motivos cadastrados: pausa simples
  const menu = $('menu-pausa');
  menu.innerHTML = '<p class="secao-titulo px-2 py-1">Pausar por qual motivo?</p>' + htmlMenuPausas(motivos);
  const r = $('btn-pausa').getBoundingClientRect();
  menu.classList.remove('hidden');
  menu.style.left = `${Math.max(8, r.right - menu.offsetWidth)}px`;
  menu.style.top = `${r.bottom + 4}px`;
}

async function entrarEmPausa(ev) {
  const b = ev.target.closest('[data-pausa]');
  if (!b || b.disabled) return;
  $('menu-pausa').classList.add('hidden');
  await pausarPor(b.dataset.pausa);
}

/** Inicia a pausa (menu ⏸ ou botão "Iniciar pausa agora" do alerta da escala). O banco confere horário e escala. */
async function pausarPor(motivoId) {
  if (!estado.motivos.length) await carregarMotivos();
  const m = estado.motivos.find((x) => x.id === motivoId);
  const { error } = await supabase.rpc('definir_pausa', { p_motivo_id: motivoId });
  if (error) return toast(error.message, 'erro', 6000);
  // O limite vale da escala do atendente (se houver) ou da pausa: lê o que o banco gravou
  const { data: eu } = await supabase.from('usuarios').select('pausa_desde, pausa_limite_min').eq('id', estado.perfil.id).maybeSingle();
  Object.assign(estado.perfil, {
    pausa_motivo: m?.nome, pausa_motivo_id: m?.id,
    pausa_desde: eu?.pausa_desde ?? new Date().toISOString(),
    pausa_limite_min: eu ? eu.pausa_limite_min : (m?.duracao_max_min ?? null),
  });
  atualizarStatusUI(false);
}

async function voltarDaPausa() {
  const { error } = await supabase.rpc('definir_pausa', { p_motivo_id: null });
  if (error) return toast(error.message, 'erro');
  Object.assign(estado.perfil, { pausa_motivo: null, pausa_desde: null, pausa_motivo_id: null, pausa_limite_min: null });
  atualizarStatusUI(true);
  avisarFim();
  toast('Você está disponível.', 'info', 2000);
}

// ---------------------------------------------------------------------------
// Cronômetro: tempo desde que o responsável atual assumiu
// ---------------------------------------------------------------------------
function atualizarCronometro() {
  atualizarTempos();
  const a = atual();
  const el = $('det-cronometro');
  const ativo = a?.status === 'ativo' && a.assumido_em;
  el.classList.toggle('hidden', !ativo);
  if (ativo) el.textContent = formatarDuracao(Date.now() - new Date(a.assumido_em).getTime());
}

// ---------------------------------------------------------------------------
// Menu "•••" do cartão
// ---------------------------------------------------------------------------
let idMenu = null;
function abrirMenuContexto(gatilho) {
  idMenu = gatilho.dataset.menu;
  const a = estado.atendimentos.get(idMenu);
  if (!a) return;
  const meu = a.usuario_id === estado.perfil.id;
  const visivel = {
    modelo: podeResponder(a), historico: true, editar: true, fixar: true,
    assumir: a.status === 'pendente',
    transferir: a.status !== 'encerrado',
    encerrar: a.status === 'ativo' && (meu || ehGestor()),
    reabrir: a.status === 'encerrado' && (meu || ehGestor()),
  };
  const menu = $('menu-contexto');
  menu.querySelector('[data-texto-fixar]').textContent = fixadas().includes(a.id) ? 'Desafixar conversa' : 'Fixar conversa';
  menu.querySelectorAll('[data-acao]').forEach((b) => b.classList.toggle('hidden', !visivel[b.dataset.acao]));
  menu.classList.remove('hidden');
  const r = gatilho.getBoundingClientRect();
  const alto = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${r.bottom + alto + 8 > window.innerHeight ? r.top - alto - 4 : r.bottom + 4}px`;
}

async function executarAcaoMenu(ev) {
  const acao = ev.target.closest('[data-acao]')?.dataset.acao;
  if (!acao || !idMenu) return;
  $('menu-contexto').classList.add('hidden');
  await selecionarAtendimento(idMenu);
  ({
    modelo: abrirModalModelo, historico: abrirHistorico, editar: abrirEdicaoContato, fixar: () => alternarFixada(idMenu),
    assumir: acaoAssumir, transferir: abrirTransferir, encerrar: acaoEncerrar, reabrir: acaoReabrir,
  })[acao]?.();
}

function fecharMenus() {
  $('menu-contexto').classList.add('hidden');
  $('menu-perfil').classList.add('hidden');
}

// ---------------------------------------------------------------------------
// Edição do contato (com etiquetas)
// ---------------------------------------------------------------------------
/** Abre um atendimento qualquer pelo id (vindo de Contatos, favoritas, agendamentos…). */
async function abrirAtendimentoPorId(id) {
  trocarView('atendimentos');
  if (!estado.atendimentos.has(id)) await recarregarAtendimento(id);
  if (!estado.atendimentos.has(id)) return toast('Você não tem acesso a este atendimento.', 'aviso');
  trocarAba(estado.atendimentos.get(id).status === 'encerrado' ? 'encerrados' : 'meus');
  await selecionarAtendimento(id);
}

let viewAtual = 'atendimentos';

/** Alterna entre os módulos Atendimentos e Contatos. */
function trocarView(v) {
  viewAtual = v;
  for (const modulo of ['contatos', 'relatorios', 'agenda', 'lembretes', 'transcricao']) {
    document.body.classList.toggle(`modo-${modulo}`, v === modulo);
    $(`view-${modulo}`).classList.toggle('hidden', v !== modulo);
  }
  document.querySelectorAll('.rail-btn[data-view]').forEach((b) => b.classList.toggle('ativo', b.dataset.view === v));
  if (v === 'contatos') mostrarContatos();
  if (v === 'relatorios') mostrarRelatorios();
  if (v === 'agenda') mostrarAgenda();
  if (v === 'lembretes') mostrarLembretes();
  if (v === 'transcricao') mostrarTranscricao();
}

function abrirEdicaoContato() {
  const a = atual();
  if (a?.contato) abrirFicha({ ...a.contato, id: a.contato_id });
}

// ---------------------------------------------------------------------------
// Resposta rápida com arquivo: copia o arquivo para a pasta da conversa e envia
// ---------------------------------------------------------------------------
async function enviarAnexoResposta(r) {
  const a = atual();
  if (!a || !r?.midia_caminho) return;
  if (!podeResponder(a)) return toast('Assuma a conversa para enviar o arquivo da resposta.', 'aviso');
  if (!janelaAberta(a)) return toast('Janela de 24 h fechada: o arquivo não pode ser enviado agora (regra do WhatsApp).', 'aviso', 5000);
  if (!await confirmar(`Enviar também o arquivo "${r.midia_nome ?? 'anexo'}" desta resposta?`)) return;
  const nome = (r.midia_nome ?? 'arquivo').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w.-]+/g, '_').slice(-80);
  const destino = `${estado.perfil.empresa_id}/${a.id}/${crypto.randomUUID()}-${nome}`;
  const { error: e1 } = await supabase.storage.from('midias').copy(r.midia_caminho, destino);
  if (e1) return toast(`Não foi possível preparar o arquivo: ${e1.message}`, 'erro');
  const { error } = await supabase.from('mensagens').insert({
    atendimento_id: a.id, conteudo: '', midia_caminho: destino, midia_mime: r.midia_mime,
    midia_nome: r.midia_nome, midia_tamanho: r.midia_tamanho,
  });
  if (error) return toast(error.message, 'erro');
  toast('Arquivo enviado.', 'sucesso', 2000);
}

// ---------------------------------------------------------------------------
// Opções do atendente (menu do perfil)
// ---------------------------------------------------------------------------
async function alternarMenuPerfil() {
  const menu = $('menu-perfil');
  const abrir = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !abrir);
  if (!abrir) return;
  $('form-perfil').classList.add('hidden');
  let somLigado = true;
  try { somLigado = localStorage.getItem('ligazap.som') !== 'off'; } catch { /* padrão: ligado */ }
  marcarPreferencia('som', somLigado);
  const { data, error } = await supabase.from('usuario_departamentos')
    .select('departamento_id, recebendo, departamento:departamentos ( nome )')
    .eq('usuario_id', estado.perfil.id);
  $('minhas-equipes').innerHTML = error ? '<p class="text-xs text-suave">Equipes indisponíveis.</p>'
    : data.length ? data.map((d) => `
        <button type="button" class="menu-item" data-equipe="${d.departamento_id}" data-recebendo="${d.recebendo}">
          <span class="chave ${d.recebendo ? 'ligada' : ''}"></span>${escaparHtml(d.departamento?.nome ?? 'Equipe')}
        </button>`).join('')
      : `<p class="text-xs text-suave">Você ainda não está em nenhuma equipe${ehGestor() ? ' (gestores veem todas as filas)' : ''}.</p>`;
}

/** Minhas preferências: selo "Ligado/Desligado" e o botão com a ação contrária. */
function marcarPreferencia(nome, ligado) {
  const estadoEl = $(`estado-${nome}`);
  if (estadoEl) {
    estadoEl.textContent = ligado ? 'Ligado' : 'Desligado';
    estadoEl.classList.toggle('ligado', ligado);
  }
  const texto = $(`texto-${nome}`);
  if (texto) texto.textContent = ligado ? 'Desativar' : 'Ativar';
}

async function atualizarTextoPush() {
  $('linha-push').classList.toggle('hidden', !push.suportado());
  marcarPreferencia('push', await push.ativo());
}

function atualizarTextoNotificacoes() {
  $('linha-notificacoes').classList.toggle('hidden', !notificacoesSuportadas());
  marcarPreferencia('notificacoes', notificacoesAtivas());
}

/** Selo do alerta de pausa no computador em Minhas preferências. */
function atualizarEstadoAgente() {
  const el = $('estado-agente');
  if (!el) return;
  const ativo = agenteAtivo();
  el.textContent = ativo ? 'Ativo' : temAgente() ? 'Sem sinal' : 'Não instalado';
  el.classList.toggle('ligado', ativo);
}

function somAtivo() {
  try { return localStorage.getItem('ligazap.som') !== 'off'; } catch { return true; }
}

function alternarSom() {
  let ligado = true;
  try {
    ligado = localStorage.getItem('ligazap.som') === 'off';
    localStorage.setItem('ligazap.som', ligado ? 'on' : 'off');
  } catch { /* sem armazenamento */ }
  marcarPreferencia('som', ligado);
  toast(ligado ? 'Sons de mensagens ativados.' : 'Sons de mensagens desativados. O aviso de pausa e os lembretes continuam tocando.', 'info', ligado ? 2000 : 5000);
}

/** Foto do perfil: reduzida no navegador (160 px) e salva no próprio usuário. Todos da empresa a veem. */
async function trocarFoto(arquivo) {
  let url = null;
  if (arquivo) {
    try { url = await fotoQuadrada(arquivo); } catch (e) { return toast(e.message, 'aviso', 5000); }
  } else if (!await confirmar('Remover a sua foto?\n\nNo lugar dela, aparecem as iniciais do seu nome.', { ok: 'Remover', perigo: true })) return;
  const { error } = await supabase.from('usuarios').update({ avatar_url: url }).eq('id', estado.perfil.id);
  if (error) return toast(error.message, 'erro');
  estado.perfil.avatar_url = url;
  const eu = estado.usuarios?.find?.((u) => u.id === estado.perfil.id);
  if (eu) eu.avatar_url = url;
  renderizarPerfil();
  toast(url ? 'Foto atualizada.' : 'Foto removida.', 'sucesso', 2000);
}

async function salvarPerfil(ev) {
  ev.preventDefault();
  const dados = {
    nome: $('perfil-novo-nome').value.trim(),
    codinome: $('perfil-codinome').value.trim() || null,
    ramal: $('perfil-ramal').value.replace(/\D/g, '') || null,
  };
  const { error } = await supabase.from('usuarios').update(dados).eq('id', estado.perfil.id);
  if (error) return toast(error.code === '23514' ? 'Ramal: use só números (até 10).' : error.message, 'erro');
  Object.assign(estado.perfil, dados);
  renderizarPerfil();
  $('form-perfil').classList.add('hidden');
  toast('Perfil atualizado.', 'sucesso', 2000);
}

async function alternarEquipe(ev) {
  const b = ev.target.closest('[data-equipe]');
  if (!b) return;
  const recebendo = b.dataset.recebendo !== 'true';
  const { error } = await supabase.rpc('definir_recebimento_equipe', { p_departamento_id: b.dataset.equipe, p_recebendo: recebendo });
  if (error) return toast(error.message, 'erro');
  b.dataset.recebendo = String(recebendo);
  b.querySelector('.chave').classList.toggle('ligada', recebendo);
  toast(recebendo ? 'Você voltou a receber esta fila.' : 'Você não recebe mais esta fila.', 'info', 2200);
  await carregarAtendimentos();
}

async function alternarDisponibilidade() {
  const novo = !estado.perfil.status_online;
  try {
    await definirStatusOnline(novo);
    atualizarStatusUI(novo);
    toast(novo ? 'Você está disponível.' : 'Você está em pausa.', 'info', 2000);
  } catch (e) { toast(e.message, 'erro'); }
}

// ---------------------------------------------------------------------------
// Histórico de atendimentos do contato
// ---------------------------------------------------------------------------
function duracaoHumana(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return 'poucos segundos';
  if (min < 60) return `${min} minuto${min > 1 ? 's' : ''}`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} hora${h > 1 ? 's' : ''}`;
  const d = Math.round(h / 24);
  return `${d} dia${d > 1 ? 's' : ''}`;
}
const tempoAtras = (iso) => `há ${duracaoHumana(Date.now() - new Date(iso).getTime())}`;

async function abrirHistorico() {
  const a = atual();
  if (!a) return;
  $('historico-contato').textContent = `${a.contato?.nome ?? ''} · ${formatarTelefone(a.contato?.ddi, a.contato?.numero_telefone)}`;
  $('historico-filtros').reset();
  abrirModal($('modal-historico'));
  await carregarLinhaDoTempo();
}

async function carregarLinhaDoTempo(ev) {
  ev?.preventDefault();
  const a = atual();
  if (!a) return;
  const lista = $('historico-lista');
  lista.innerHTML = '<div class="spinner mx-auto"></div>';
  let consulta = supabase.from('atendimentos')
    .select('id, codigo_ticket, status, criado_em, encerrado_em, primeiro_atendimento_em, ultima_mensagem, nps_status, nps_nota, canal:canais ( nome ), responsavel:usuarios ( nome ), departamento:departamentos ( nome ), motivo:motivos ( nome )')
    .eq('contato_id', a.contato_id)
    .order('criado_em', { ascending: false })
    .limit(Number($('historico-limite').value) || 10);
  const filtro = $('historico-status').value;
  if (filtro === 'encerrado') consulta = consulta.eq('status', 'encerrado');
  if (filtro === 'aberto') consulta = consulta.in('status', ['pendente', 'ativo']);
  const protocolo = $('historico-protocolo').value.trim();
  if (protocolo) consulta = consulta.ilike('codigo_ticket', `%${protocolo.replace(/[%_]/g, '')}%`);
  const { data, error } = await consulta;
  if (error) { lista.innerHTML = `<p class="erro">${escaparHtml(error.message)}</p>`; return; }

  const situacao = { pendente: 'Em espera', ativo: 'Em atendimento', encerrado: 'Encerrado' };
  lista.innerHTML = data.map((h) => {
    const fim = h.encerrado_em ? new Date(h.encerrado_em) : new Date();
    const duracao = duracaoHumana(fim - new Date(h.criado_em));
    const tme = h.primeiro_atendimento_em ? formatarDuracao(new Date(h.primeiro_atendimento_em) - new Date(h.criado_em)) : null;
    return `
      <button type="button" class="historico-item ${h.id === a.id ? 'ring-1 ring-destaque' : ''}" data-historico="${h.id}">
        <span class="tl-icone">${icone('whatsapp', 'w-5 h-5')}</span>
        <span class="flex-1 min-w-0">
          <span class="flex justify-between gap-3">
            <span class="font-semibold">Chat • ${escaparHtml(h.canal?.nome ?? 'WhatsApp')} – ${h.encerrado_em ? `${duracao} de duração` : `em andamento há ${duracao}`}</span>
            <span class="text-xs font-semibold shrink-0">${tempoAtras(h.criado_em)}</span>
          </span>
          <span class="tl-meta">
            <span>${ic('chave', 'ic-tom')}Protocolo: ${escaparHtml(h.codigo_ticket)}</span>
            ${h.responsavel ? `<span>${ic('usuario', 'ic-tom')}Agente: ${escaparHtml(h.responsavel.nome)}</span>` : ''}
            <span>${ic('bandeira', 'ic-tom')}Status: ${situacao[h.status] ?? h.status}</span>
            <span>${ic('usuarios', 'ic-tom')}Equipe: ${escaparHtml(h.departamento?.nome ?? 'Fila geral')}</span>
            ${tme ? `<span title="Tempo de espera até ser atendido">${ic('cronometro', 'ic-tom')}TME: ${tme}</span>` : ''}
            ${h.motivo ? `<span>${ic('check_circulo', 'ic-tom')}Tabulação: ${escaparHtml(h.motivo.nome)}</span>` : ''}
            ${h.nps_nota != null ? `<span>${ic('estrela', 'ic-tom')}NPS: ${h.nps_nota}</span>` : h.nps_status === 'aguardando' ? `<span>${ic('estrela', 'ic-tom')}NPS: aguardando</span>` : ''}
            <span class="ml-auto">${formatarDataHora(h.criado_em)}</span>
          </span>
        </span>
      </button>`;
  }).join('') || '<p class="text-sm text-suave">Nenhum atendimento encontrado.</p>';
}

async function abrirDoHistorico(ev) {
  const item = ev.target.closest('[data-historico]');
  if (!item) return;
  fecharModal($('modal-historico'));
  const id = item.dataset.historico;
  if (!estado.atendimentos.has(id)) await recarregarAtendimento(id);
  if (estado.atendimentos.has(id)) {
    trocarAba(estado.atendimentos.get(id).status === 'encerrado' ? 'encerrados' : 'meus');
    await selecionarAtendimento(id);
  }
}

/** Insere texto no campo de mensagem (respostas rápidas). */
function inserirNoCampo(texto, { substituir = false } = {}) {
  const input = $('input-mensagem');
  if (input.disabled) return toast('A janela de 24 h está fechada: use um modelo aprovado.', 'aviso');
  if (substituir || !input.value.trim()) input.value = texto;
  else {
    const ini = input.selectionStart ?? input.value.length;
    input.value = input.value.slice(0, ini) + texto + input.value.slice(input.selectionEnd ?? ini);
  }
  autoAjustarAltura(input);
  salvarRascunhoAtual();
  input.focus();
}

async function enviarConvite(ev) {
  ev.preventDefault();
  const email = $('convite-email').value.trim().toLowerCase();
  const funcao = $('convite-funcao').value;
  const erro = $('erro-convite');
  erro.classList.add('hidden');
  const botao = $('btn-gerar-convite');
  botao.disabled = true;
  const { data: token, error } = await supabase.rpc('criar_convite', { p_email: email, p_funcao: funcao });
  botao.disabled = false;
  if (error) {
    erro.textContent = error.message;
    erro.classList.remove('hidden');
    return;
  }
  const params = new URLSearchParams({ convite: token, email });
  const marca = chaveMarca(''); // a tela de entrada da empresa, se esta pessoa entrou por ela
  if (marca) params.set('empresa', marca);
  $('convite-link').value = `${urlBase()}index.html?${params}`;
  $('convite-resultado').classList.remove('hidden');
  $('convite-link').select();
  carregarConvites();
}

async function copiarConvite() {
  try {
    await navigator.clipboard.writeText($('convite-link').value);
    toast('Link copiado. Envie para a pessoa convidada.', 'sucesso');
  } catch {
    $('convite-link').select();
    toast('Selecione o link e copie com Ctrl+C.', 'info');
  }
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
  if (payload.eventType === 'INSERT' && novo.status === 'pendente' && novo.assistente_status !== 'conversando') tocarNotificacao();
  // Mudança só de prévia/contadores (a cada mensagem): aplica o próprio evento, sem nova consulta.
  // Mudou dono, situação, equipe, contato ou canal: busca a linha completa (com relacionamentos).
  const atual = estado.atendimentos.get(novo.id);
  const estrutural = ['status', 'usuario_id', 'departamento_id', 'contato_id', 'canal_id'];
  if (payload.eventType === 'UPDATE' && atual && estrutural.every((c) => !(c in novo) || novo[c] === atual[c])) {
    Object.assign(atual, novo); // o evento só traz colunas da tabela: relacionamentos (contato, canal…) continuam
    renderizarLista();
    if (estado.selecionadoId === novo.id) { renderizarCabecalho(); renderizarInfoTicket(); }
    return;
  }
  agendarRecarga(novo.id);
}

/**
 * Sinal de mudança de dono/status/departamento de um ticket da empresa.
 * Recarrega o ticket: se ele saiu da nossa visão (ex.: outro atendente assumiu
 * da fila), recarregarAtendimento o remove da lista.
 */
function tratarSinalAtendimento(payload) {
  const s = payload.new?.atendimento_id ? payload.new : payload.old;
  const id = s?.atendimento_id;
  if (!id) return;
  const conhecido = estado.atendimentos.has(id);
  // Ticket que não está na lista só interessa se pode ter entrado na nossa fila
  if (conhecido || payload.new?.status === 'pendente') agendarRecarga(id);
}

function tratarEventoMensagem(payload) {
  const m = payload.new;
  if (!m?.id) return;

  if (m.atendimento_id === estado.selecionadoId) upsertMensagem(m);
  if (payload.eventType === 'INSERT') atualizarPrevia(m);
  else {
    const a = estado.atendimentos.get(m.atendimento_id);
    if (a && a.ultima_mensagem_id === m.id && a.ultima_status !== m.status_leitura) { a.ultima_status = m.status_leitura; renderizarLista(); }
  }

  if (payload.eventType === 'INSERT' && m.remetente_tipo === 'cliente') {
    const a = estado.atendimentos.get(m.atendimento_id);
    const relevante = !a || a.usuario_id === estado.perfil.id || (a.status === 'pendente' && !comAssistente(a));
    const naoEstaVendo = document.hidden || m.atendimento_id !== estado.selecionadoId;
    if (relevante && naoEstaVendo) {
      tocarNotificacao();
      notificar({
        // Privacidade: só o nome, nunca o texto do paciente (telas compartilhadas, LGPD)
        titulo: 'Nova mensagem',
        corpo: `${a?.contato?.nome ?? 'Um paciente'} enviou uma mensagem`,
        tag: m.atendimento_id,
        aoClicar: () => abrirAtendimentoPorId(m.atendimento_id),
      });
    }
  }
}

function tratarEventoUsuario(payload) {
  const u = payload.new;
  const i = estado.usuarios.findIndex((x) => x.id === u.id);
  if (i >= 0) estado.usuarios[i] = { ...estado.usuarios[i], ...u };
  if (u.id === estado.perfil.id) {
    if ('pausa_motivo' in u) {
      Object.assign(estado.perfil, { pausa_motivo: u.pausa_motivo, pausa_desde: u.pausa_desde, pausa_limite_min: u.pausa_limite_min, pausa_motivo_id: u.pausa_motivo_id });
    }
    atualizarStatusUI(u.status_online);
    if (u.status_online) avisarFim();
  }
  if (ehGestor()) atualizarMonitor();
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
  // Com o campo escondido, scrollHeight é 0: deixar a altura natural evita o campo com 0 px e o texto cortado
  if (!el.offsetParent) { el.style.height = ''; el.style.overflowY = 'hidden'; return; }
  el.style.height = 'auto';
  const alvo = Math.min(el.scrollHeight, 160);
  el.style.height = `${alvo}px`;
  el.style.overflowY = el.scrollHeight > 160 ? 'auto' : 'hidden';
}

function vincularEventos() {
  $('lista-atendimentos').addEventListener('click', (ev) => {
    if (ev.target.closest('[data-menu]')) return;
    const item = ev.target.closest('[data-id]');
    if (item) selecionarAtendimento(item.dataset.id);
  });

  document.querySelectorAll('.aba[data-aba]').forEach((b) => b.addEventListener('click', () => trocarAba(b.dataset.aba)));

  $('busca').addEventListener('input', debounce((ev) => {
    estado.busca = ev.target.value.trim().toLowerCase();
    renderizarLista();
  }, 150));
  $('filtro-departamento').addEventListener('change', (ev) => { estado.filtroDepartamento = ev.target.value; renderizarLista(); });
  $('filtro-canal').addEventListener('change', (ev) => { estado.filtroCanal = ev.target.value; renderizarLista(); });

  $('btn-novo-atendimento').addEventListener('click', () => abrirModalAtendimento());
  $('resumo-assistente-fechar').addEventListener('click', () => { resumosOcultos.add(estado.selecionadoId); mostrar('resumo-assistente', false); });
  $('btn-assumir').addEventListener('click', acaoAssumir);
  $('btn-assumir-rodape').addEventListener('click', acaoAssumir);
  $('btn-encerrar').addEventListener('click', acaoEncerrar);
  $('btn-reabrir').addEventListener('click', acaoReabrir);
  $('btn-transferir').addEventListener('click', abrirTransferir);
  $('form-transferir').addEventListener('submit', confirmarTransferencia);
  document.querySelectorAll('[data-transf-aba]').forEach((b) => b.addEventListener('click', () => trocarAbaTransf(b.dataset.transfAba)));
  $('transf-busca').addEventListener('input', renderizarTransf);
  $('transf-lista').addEventListener('click', (ev) => {
    const item = ev.target.closest('[data-transf]');
    if (!item) return;
    transf.escolhido = item.dataset.transf;
    renderizarTransf();
  });

  $('btn-voltar').addEventListener('click', fecharChat);
  $('btn-detalhes').addEventListener('click', () => { estado.detalhesAbertos = !estado.detalhesAbertos; aplicarVisibilidadeDetalhes(); });
  $('btn-fechar-detalhes').addEventListener('click', () => { estado.detalhesAbertos = false; aplicarVisibilidadeDetalhes(); });

  const input = $('input-mensagem');
  $('form-mensagem').addEventListener('submit', enviarMensagem);
  input.addEventListener('input', () => { autoAjustarAltura(input); salvarRascunhoAtual(); });
  document.querySelector('[data-abrir-modelo]')?.addEventListener('click', () => $('btn-modelo').click());
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); enviarMensagem(); }
  });


  $('btn-sair').addEventListener('click', logout);
  $('btn-sair-mobile').addEventListener('click', logout);

  document.querySelectorAll('.rail-btn[data-view]').forEach((b) => b.addEventListener('click', () => {
    const v = b.dataset.view;
    if (['atendimentos', 'contatos', 'relatorios', 'agenda', 'lembretes', 'transcricao'].includes(v)) return trocarView(v);
    if (v === 'configuracoes') return abrirConfig();
    toast(`O módulo "${b.title}" chega na próxima etapa do projeto.`, 'info');
  }));
  $('rail-agendadas').addEventListener('click', () => abrirAgendadas());
  $('rail-favoritas').addEventListener('click', () => abrirFavoritas());
  $('opcao-preferencias').addEventListener('click', () => { fecharMenus(); abrirConfig('preferencias'); });
  inicializarExtras({
    atual,
    mensagens: () => estado.mensagens,
    responderA,
    podeEnviar: () => podeResponder(atual()) && janelaAberta(atual()),
    aoAtualizarMensagem: (m) => upsertMensagem(m),
    iniciarConversa: (preset) => abrirModalAtendimento(preset),
    aoMudarFixadas: renderizarLista,
    abrirAtendimento: abrirAtendimentoPorId,
    empresaId: () => estado.perfil.empresa_id,
    conversasParaEncaminhar: () => [...estado.atendimentos.values()]
      .filter((a) => a.id !== estado.selecionadoId && podeResponder(a) && janelaAberta(a))
      .sort((x, y) => dataOrdem(y) - dataOrdem(x)),
  });
  inicializarPausas({
    perfil: () => estado.perfil,
    ehGestor,
    podeConfigurar: ehGestor, // controles de pausas e de alertas: liderança (a RLS e as RPCs conferem)
    usuarios: () => estado.usuarios,
    voltarDaPausa,
    pausarPor,
  });
  atualizarMonitor();
  inicializarAnotacoes({
    atual,
    perfil: () => estado.perfil,
    ehGestor,
    abrirAtendimento: abrirAtendimentoPorId,
  });
  inicializarAgendamentos({
    ehGestor: () => pode('agendar_em_massa'),
    canais: () => estado.canais,
    departamentos: () => estado.departamentos,
    modelos: () => estado.modelos,
    empresaId: () => estado.perfil.empresa_id,
    abrirAtendimento: abrirAtendimentoPorId,
  });
  $('btn-agendar').addEventListener('click', () => {
    const a = atual();
    abrirAgendar({ contatos: a?.contato ? [{ ...a.contato, id: a.contato_id }] : [] });
  });
  $('chat-vazio').addEventListener('click', (ev) => {
    const acao = ev.target.closest('[data-inicio-acao]')?.dataset.inicioAcao;
    const grupo = ev.target.closest('[data-inicio-grupo]')?.dataset.inicioGrupo;
    if (acao === 'nova') abrirModalAtendimento();
    else if (acao === 'agendadas') abrirAgendadas();
    else if (acao === 'contatos') trocarView('contatos');
    else if (acao === 'buscar') $('busca').focus();
    else if (grupo === 'naolidas') aplicarFiltroLista('nao-lidas');
    else if (grupo) {
      // "Em atendimento com você" / "Pacientes em espera": volta para "Tudo" (o filtro "Não lidas"
      // esconderia as conversas do grupo), abre o grupo e rola até ele
      aplicarFiltroLista('tudo', { renderizar: false });
      trocarAba(grupo);
      document.querySelector(`[data-grupo="${grupo}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
  document.querySelectorAll('[data-filtro-lista]').forEach((b) => b.addEventListener('click', () => {
    aplicarFiltroLista(b.dataset.filtroLista);
  }));
  inicializarCadastros({
    perfil: () => estado.perfil,
    aoMudar: async () => {
      await Promise.all([carregarDepartamentos(), carregarCanais(), carregarUsuarios()]);
      renderizarLista();
    },
  });
  inicializarRelatorios({
    ehGestor: () => pode('relatorios_empresa'),
    departamentos: () => estado.departamentos,
    usuarios: () => estado.usuarios.filter((u) => u.ativo !== false),
  });
  inicializarContatos({
    ehGestor,
    podeGerenciar: () => pode('gerenciar_contatos'),
    ehAdmin: () => estado.perfil.funcao === 'admin',
    etiquetas: () => estado.etiquetas,
    contatoEtiquetas: () => estado.contatoEtiquetas,
    aoAlterarContato,
    abrirAtendimento: abrirAtendimentoPorId,
    agendar: (opcoes) => abrirAgendar(opcoes),
    iniciarConversa: (preset) => { trocarView('atendimentos'); abrirModalAtendimento(preset); },
  });
  inicializarLembretes({
    perfil: () => estado.perfil,
    abrirContato: async (id) => {
      const { data } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone, email, observacoes, criado_em, anonimizado_em').eq('id', id).maybeSingle();
      if (data) abrirFicha(data);
    },
    irParaLembretes: () => trocarView('lembretes'),
  });
  inicializarAgenda({
    perfil: () => estado.perfil,
    ehGestor: podeConfigurar, // atalho para as Configurações da agenda
    abrirConfigAgenda: () => abrirConfig('agenda'),
    abrirContato: async (id) => {
      const { data } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone, email, observacoes, criado_em, anonimizado_em').eq('id', id).maybeSingle();
      if (data) abrirFicha(data);
    },
  });
  inicializarTranscricao({
    perfil: () => estado.perfil,
    mensagens: () => estado.mensagens,
    atual,
    atendimentos: () => estado.atendimentos.values(),
    aoTranscrever: (m) => upsertMensagem(m),
    aoSalvarAnotacao: (a) => { if (atual()?.contato_id && atual().contato_id === a.contato_id) carregarAnotacoes(a.contato_id); },
  });
  $('form-convite').addEventListener('submit', enviarConvite);
  inicializarPainelConfig({
    perfil: () => estado.perfil,
    ehGestor,
    podeConfigurar,
    pode,
    ctxSecoes: ctxConfig,
    aoAbrir: () => {
      cadastrosPromessa = null;
      $('form-convite').reset();
      $('convite-resultado').classList.add('hidden');
      $('erro-convite').classList.add('hidden');
    },
    secoes: {
      preferencias: () => { marcarPreferencia('som', somAtivo()); atualizarTextoNotificacoes(); atualizarTextoPush(); atualizarEstadoAgente(); },
      respostas: () => carregarRespostas(),
      etiquetas: () => carregarEtiquetas().then(renderizarEtiquetas),
      motivos: () => carregarMotivos().then(renderizarMotivos),
      variaveis: () => carregarCampos().then(renderizarVariaveis),
      equipe: carregarCadastrosUmaVez,
      equipes: carregarCadastrosUmaVez,
      canais: carregarCadastrosUmaVez,
      privacidade: carregarCadastrosUmaVez,
      pausas: () => carregarPausasConfig(),
      alertas: () => carregarAlertasConfig(),
      horarios: () => carregarHorarios(),
      saudacao: () => carregarMensagensAutomaticas(),
    },
  });
  inicializarConfigAtendimento({
    ehGestor, // motivos, variáveis e etiquetas: liderança (a RLS confere)
    motivos: () => estado.motivos, recarregarMotivos: carregarMotivos,
    campos: () => estado.campos, recarregarCampos: carregarCampos, aoMudarCampos: () => renderizarInfoTicket(),
    etiquetas: () => estado.etiquetas, recarregarEtiquetas: carregarEtiquetas, aoMudarEtiquetas: () => renderizarLista(),
  });
  inicializarConfigMensagens({ perfil: () => estado.perfil });
  inicializarConfigHorarios({ perfil: () => estado.perfil });
  $('btn-modelo').addEventListener('click', abrirModalModelo);
  $('btn-historico').addEventListener('click', abrirHistorico);
  $('btn-exportar-chat').addEventListener('click', () => exportarConversa(atual(), estado.perfil));
  $('chat-mensagens').addEventListener('click', cliqueNasMensagens);
  $('citacao-cancelar').addEventListener('click', cancelarCitacao);
  $('historico-lista').addEventListener('click', abrirDoHistorico);
  $('btn-pausa').addEventListener('click', abrirMenuPausa);
  $('menu-pausa').addEventListener('click', entrarEmPausa);
  $('lista-tabulacao').addEventListener('click', tabular);
  $('det-variaveis').addEventListener('click', cliqueVariaveis);
  $('btn-status').addEventListener('click', alternarMenuPerfil);
  $('perfil-abrir-menu').addEventListener('click', alternarMenuPerfil);
  $('opcao-som').addEventListener('click', alternarSom);
  document.querySelectorAll('[data-ouvir-som]').forEach((b) => b.addEventListener('click', () => tocarAlerta(b.dataset.ouvirSom)));
  push.prepararInstalacao((pode) => $('bloco-instalar').classList.toggle('hidden', !pode));
  push.registrar(); // o service worker mostra os lembretes com a aba minimizada
  push.renovar();
  const permissoesAlerta = {
    agenteAtivo,
    temAgente,
    configurarAgente: abrirAgentePausa,
    alertasAtivos: () => controlesPausa().alertas,
    pushSuportado: push.suportado(),
    pushAtivo: () => push.ativo(),
    ativar: async () => {
      const r = push.suportado() ? await push.ativar() : await alternarNotificacoes();
      if (r.ok) { atualizarTextoPush(); atualizarTextoNotificacoes(); toast('Lembretes ativados neste navegador.', 'sucesso', 4000); }
      return r;
    },
  };
  inicializarAtencao(permissoesAlerta);
  // Alerta de pausa no computador (.exe): com ele ativo, o painel não toca nem abre notificação dos lembretes (ele mostra)
  definirAgentePausa(agenteAtivo);
  inicializarAgentePausa({
    perfil: () => estado.perfil,
    aoMudar: () => { aplicarControlesPausa(); verificarPermissoes(permissoesAlerta); atualizarEstadoAgente(); },
  });
  $('opcao-instalar').addEventListener('click', async () => {
    fecharMenus();
    if (await push.instalar()) toast('LigaZap instalado: ele aparece no menu Iniciar e na área de trabalho.', 'sucesso', 5000);
  });
  $('opcao-push').addEventListener('click', async () => {
    if (!push.suportado()) return toast('Este navegador não recebe alertas com o site fechado. Use o Chrome ou o Edge no computador.', 'aviso', 7000);
    if (await push.ativo()) {
      if (!await confirmar('Desligar os lembretes com o LigaZap fechado?\n\nNeste navegador, seus lembretes só aparecem com o LigaZap aberto (ou pelo alerta no computador, se estiver instalado).', { ok: 'Desligar', perigo: true })) return;
      await push.desativar();
      verificarPermissoes(permissoesAlerta);
      toast('Lembretes com o LigaZap fechado desligados neste navegador.', 'info', 3000);
    } else {
      const r = await push.ativar();
      if (!r.ok) return toast(r.motivo, 'aviso', 7000);
      toast('Pronto! Na hora de cada lembrete, um aviso aparece no canto da tela mesmo com o LigaZap fechado (o navegador precisa estar aberto em segundo plano). Os avisos de pausa chegam pelo alerta no computador.', 'sucesso', 9000);
    }
    verificarPermissoes(permissoesAlerta);
    atualizarTextoPush();
  });
  $('opcao-notificacoes').addEventListener('click', async () => {
    const r = await alternarNotificacoes();
    if (!r.ok) return toast(r.motivo, 'aviso', 7000);
    atualizarTextoNotificacoes();
    toast(r.ligadas ? 'Notificações de mensagens ligadas.' : 'Notificações de mensagens desligadas. Os avisos de pausa e os lembretes continuam aparecendo.', 'info', r.ligadas ? 2500 : 5000);
    verificarPermissoes(permissoesAlerta);
  });
  atualizarTextoNotificacoes();
  atualizarTextoPush();
  $('opcao-perfil').addEventListener('click', () => {
    $('perfil-novo-nome').value = estado.perfil.nome;
    $('perfil-codinome').value = estado.perfil.codinome ?? '';
    $('perfil-ramal').value = estado.perfil.ramal ?? '';
    $('form-perfil').classList.toggle('hidden');
  });
  $('form-perfil').addEventListener('submit', salvarPerfil);
  $('btn-escolher-foto').addEventListener('click', () => $('perfil-foto-arquivo').click());
  $('perfil-foto-arquivo').addEventListener('change', () => {
    const f = $('perfil-foto-arquivo').files?.[0];
    $('perfil-foto-arquivo').value = '';
    if (f) trocarFoto(f);
  });
  $('btn-remover-foto').addEventListener('click', () => trocarFoto(null));
  $('opcao-sair').addEventListener('click', logout);
  $('minhas-equipes').addEventListener('click', alternarEquipe);
  $('historico-filtros').addEventListener('submit', carregarLinhaDoTempo);
  $('btn-editar-contato').addEventListener('click', abrirEdicaoContato);
  $('btn-editar-chat').addEventListener('click', abrirEdicaoContato);
  $('btn-marcar-consulta').addEventListener('click', () => {
    const a = atual();
    if (a?.contato) abrirModalConsulta(null, { contato: { ...a.contato, id: a.contato_id }, atendimentoId: a.id });
  });
  $('menu-contexto').addEventListener('click', executarAcaoMenu);
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#menu-contexto, [data-menu]')) $('menu-contexto').classList.add('hidden');
    if (!ev.target.closest('#menu-perfil, #btn-status, #perfil-abrir-menu')) $('menu-perfil').classList.add('hidden');
    if (!ev.target.closest('#menu-pausa, #btn-pausa')) $('menu-pausa').classList.add('hidden');
  });
  $('btn-filtros').addEventListener('click', () => $('painel-filtros').classList.toggle('hidden'));
  $('btn-tema').addEventListener('click', alternarTema);
  configurarAjuda();
  $('lista-atendimentos').addEventListener('click', (ev) => {
    const menu = ev.target.closest('[data-menu]');
    if (menu) { ev.stopPropagation(); abrirMenuContexto(menu); return; }
    const cab = ev.target.closest('[data-alternar-grupo]');
    if (!cab) return;
    const g = cab.dataset.alternarGrupo;
    if (recolhidos.has(g)) recolhidos.delete(g); else recolhidos.add(g);
    salvarRecolhidos();
    renderizarLista();
  });
  document.querySelectorAll('[data-rolar]').forEach((b) => b.addEventListener('click', () => {
    const alvo = $(b.dataset.rolar);
    if (alvo.tagName === 'DETAILS') alvo.open = true;
    alvo.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  inicializarEmojis({ aoEscolher: (emoji) => inserirNoCampo(emoji) });
  inicializarMidias({
    obterAtendimento: atual,
    empresaId: () => estado.perfil.empresa_id,
    podeEnviar: () => podeResponder(atual()) && janelaAberta(atual()),
    respondendo: () => estado.respondendo ?? null,
    aoEnviar: (msg) => { cancelarCitacao(); upsertMensagem(msg, true); },
  });
  $('btn-galeria').addEventListener('click', () => { const a = atual(); if (a) abrirGaleria(a); });
  $('modelo-escolha').addEventListener('change', () =>
    montarCampos(modeloEscolhido(), $('modelo-campos'), $('modelo-previa')));
  $('form-modelo').addEventListener('submit', enviarModelo);
  $('btn-sincronizar-modelos').addEventListener('click', sincronizarModelosAgora);
  $('btn-copiar-convite').addEventListener('click', copiarConvite);

  document.addEventListener('visibilitychange', () => { if (!document.hidden) marcarComoLido(atual()); });
  window.addEventListener('pagehide', () => { definirStatusOnline(false).catch(() => {}); });

  // Atalho: Ctrl/⌘ + K foca a busca
  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); $('busca').focus(); }
  });
}

// ---------------------------------------------------------------------------
// Ajuda e Novidades (botão "?" da barra lateral)
// ---------------------------------------------------------------------------
function configurarAjuda() {
  const ponto = $('rail-ajuda-ponto');
  const atualizarPonto = () => ponto.classList.toggle('hidden', !temNovidade());
  inicializarAjuda({
    telaAtual: () => (document.querySelector('#modal-convite:not(.hidden)') ? 'configuracoes' : viewAtual),
    aoVerNovidades: atualizarPonto,
  });
  $('btn-ajuda').addEventListener('click', () => abrirAjuda());
  atualizarPonto();
  // Depois de uma atualização, mostra as novidades uma vez (sem atrapalhar quem já está numa janela)
  if (temNovidade()) {
    setTimeout(() => { if (!document.querySelector('.modal:not(.hidden)')) abrirAjuda({ aba: 'novidades' }); }, 2500);
  }
}
