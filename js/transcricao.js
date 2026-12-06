/**
 * transcricao.js
 * Aba "Transcrição": transcreve ligações recebidas pelo CallWe (ou outro telefone/softphone) e os áudios do WhatsApp.
 * Gratuita e sem captura de tela: ouve só a ENTRADA DE ÁUDIO que o navegador permitir (microfone, headset ou um
 * dispositivo que receba o som da chamada, como "Mixagem estéreo" ou um cabo de áudio virtual).
 *
 * Dois motores com a mesma interface:
 *   • "navegador" (transcricao-fala.js): Web Speech API em pt-BR, palavra por palavra, com reconexão automática.
 *     No Chrome o áudio é reconhecido pelo serviço do Google; no Edge, pelo da Microsoft.
 *   • "local" (transcricao-local.js): Whisper no próprio computador; o áudio não sai daqui. Usado quando o
 *     navegador não tem reconhecimento de voz ou o serviço falha seguidamente (troca automática, com aviso).
 *
 * A transcrição da ligação fica só nesta aba do navegador (sessionStorage) até ser salva: "Salvar no atendimento"
 * grava o texto como anotação do atendimento escolhido (em partes de até 2000 caracteres, limite da tabela),
 * com as permissões normais de anotações (só quem vê o atendimento).
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, confirmar, ic } from './utils.js';
import { falaDisponivel, criarMotorFala } from './transcricao-fala.js';
import {
  MODELOS, criarMotorLocal, prepararModelo, transcrever, para16k, escolherModelo, descarregarModelo, aoMudarModelo, modeloPronto,
} from './transcricao-local.js';
import { mensagemErro } from './config/comum.js';

const $ = (id) => document.getElementById(id);
const CHAVE_AUDIOS = 'ligazap.transcricao';            // 'on' = transcrever áudios do WhatsApp (chave antiga mantida)
const CHAVE_MODELO = 'ligazap.transcricao.modelo';
const CHAVE_MOTOR = 'ligazap.transcricao.motor';
const CHAVE_ENTRADA = 'ligazap.transcricao.entrada';
const CHAVE_ECO = 'ligazap.transcricao.eco';
const CHAVE_SESSAO = 'ligazap.transcricao.sessao';
const LIMITE_ANOTACAO = 2000;
const MAX_LINHAS = 2000;

const ESTADOS = {
  parado:          ['Pronto para ouvir', 'Clique em "Iniciar escuta" ao atender a ligação.', ''],
  iniciando:       ['Iniciando…', 'Abrindo a entrada de áudio.', 'carregando'],
  preparando:      ['Preparando o modelo de voz…', 'Baixado uma vez; depois fica neste navegador.', 'carregando'],
  ouvindo:         ['Ouvindo ligação CallWe', 'O texto aparece ao lado enquanto as pessoas falam.', 'ok'],
  transcrevendo:   ['Transcrevendo em tempo real', '', 'ok'],
  pausado:         ['Pausado', 'Nada é captado até você retomar.', 'pausa'],
  encerrado:       ['Ligação encerrada', 'Salve no atendimento, copie ou baixe o texto.', ''],
  reconectando:    ['Reconectando…', 'A escuta volta sozinha; nada precisa ser feito.', 'carregando'],
  'sem-permissao': ['Sem permissão de microfone', 'Clique no cadeado ao lado do endereço → Microfone → Permitir. Depois, "Iniciar escuta".', 'erro'],
  'sem-microfone': ['Nenhuma entrada de áudio', 'Conecte o fone ou o microfone, ou escolha outra entrada abaixo.', 'erro'],
  'sem-suporte':   ['Navegador sem suporte', 'Use o Chrome ou o Edge atualizados.', 'erro'],
  erro:            ['Erro na transcrição', '', 'erro'],
};
const MOTIVOS_FALHA = {
  rede: 'o serviço de voz do navegador não respondeu',
  servico: 'o navegador bloqueou o serviço de voz',
  idioma: 'o serviço de voz não aceitou o português',
  suporte: 'o navegador não tem reconhecimento de voz',
};

let ctx = null;
let motor = null;
let motorAtual = null;          // 'navegador' | 'local' (o desta ligação)
let escuta = 'parada';          // 'parada' | 'ativa' | 'pausada'
let estadoAtual = 'parado';
let detalheAtual = '';
let relogio = null;
let sessao = novaSessao();
const audiosFeitos = new Set();

function novaSessao() {
  return { inicio: null, fim: null, linhas: [], salvas: 0, salvaEm: null };
}

const ler = (k, padrao) => { try { return localStorage.getItem(k) ?? padrao; } catch { return padrao; } };
const gravar = (k, v) => { try { localStorage.setItem(k, v); } catch { /* sem armazenamento */ } };
const audiosAtivos = () => ler(CHAVE_AUDIOS, 'off') === 'on';
const motorEscolhido = () => (ler(CHAVE_MOTOR, '') === 'local' || !falaDisponivel() ? 'local' : 'navegador');

function salvarSessao() {
  try { sessionStorage.setItem(CHAVE_SESSAO, JSON.stringify(sessao)); } catch { /* cheio */ }
}

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.perfil
 * @param {() => Array} opcoes.mensagens         mensagens da conversa aberta
 * @param {() => object} opcoes.atual             atendimento aberto
 * @param {() => Iterable} opcoes.atendimentos    atendimentos carregados no painel
 * @param {(m: object) => void} opcoes.aoTranscrever  redesenha o balão do áudio
 * @param {(a: object) => void} [opcoes.aoSalvarAnotacao] recarrega as anotações se o atendimento estiver aberto
 */
export function inicializarTranscricao(opcoes) {
  ctx = opcoes;
  try {
    const s = JSON.parse(sessionStorage.getItem(CHAVE_SESSAO) ?? 'null');
    if (s && Array.isArray(s.linhas)) sessao = { ...novaSessao(), ...s, fim: s.fim ?? (s.inicio ? new Date().toISOString() : null) };
    sessionStorage.removeItem('ligazap.transcricao.linhas'); // formato antigo
  } catch { sessao = novaSessao(); }

  // Motor
  $('trans-motor').innerHTML = `
    <option value="navegador" ${falaDisponivel() ? '' : 'disabled'}>Tempo real, palavra por palavra (serviço de voz do navegador)${falaDisponivel() ? '' : ', indisponível aqui'}</option>
    <option value="local">No computador, mais privado (Whisper; texto a cada pausa)</option>`;
  $('trans-motor').value = motorEscolhido();
  $('trans-motor').addEventListener('change', () => { gravar(CHAVE_MOTOR, $('trans-motor').value); renderizarMotor(); reiniciarSeAtiva(); });
  $('trans-modelo').innerHTML = Object.entries(MODELOS).map(([v, r]) => `<option value="${v}">${r}</option>`).join('');
  $('trans-modelo').value = MODELOS[ler(CHAVE_MODELO, 'base')] ? ler(CHAVE_MODELO, 'base') : 'base';
  escolherModelo($('trans-modelo').value);
  $('trans-modelo').addEventListener('change', () => {
    gravar(CHAVE_MODELO, $('trans-modelo').value);
    escolherModelo($('trans-modelo').value);
    renderizarModelo();
    if (audiosAtivos() || (escuta !== 'parada' && motorAtual === 'local')) prepararModelo().catch(() => {});
  });

  // Entrada de áudio
  $('trans-eco').checked = ler(CHAVE_ECO, 'off') === 'on';
  $('trans-eco').addEventListener('change', () => { gravar(CHAVE_ECO, $('trans-eco').checked ? 'on' : 'off'); reiniciarSeAtiva(); });
  $('trans-entrada').addEventListener('change', () => { gravar(CHAVE_ENTRADA, $('trans-entrada').value); reiniciarSeAtiva(); });
  navigator.mediaDevices?.addEventListener?.('devicechange', listarEntradas);
  listarEntradas();
  vigiarPermissao();

  // Controles
  $('trans-principal').addEventListener('click', acaoPrincipal);
  $('trans-encerrar').addEventListener('click', encerrar);
  $('trans-copiar').addEventListener('click', copiar);
  $('trans-baixar').addEventListener('click', baixar);
  $('trans-limpar').addEventListener('click', limpar);
  $('trans-salvar').addEventListener('click', salvarNoAtendimento);
  $('trans-atendimento').addEventListener('focus', listarAtendimentos);

  // Áudios do WhatsApp (Whisper local)
  $('trans-ativo').checked = audiosAtivos();
  $('trans-ativo').addEventListener('change', () => {
    gravar(CHAVE_AUDIOS, $('trans-ativo').checked ? 'on' : 'off');
    if ($('trans-ativo').checked) {
      toast('Os áudios das conversas que você abrir serão transcritos neste computador.', 'sucesso', 5000);
      prepararModelo().catch(() => {});
    } else if (escuta === 'parada' || motorAtual !== 'local') descarregarModelo();
    renderizarModelo();
  });
  if (audiosAtivos()) prepararModelo().catch(() => {});
  setInterval(transcreverAudiosDaConversa, 5000);

  window.addEventListener('beforeunload', (ev) => { if (escuta !== 'parada') { ev.preventDefault(); ev.returnValue = ''; } });
  if (sessao.inicio && sessao.linhas.length) estadoAtual = 'encerrado';
  renderizarTudo();
}

export function mostrarTranscricao() {
  listarEntradas();
  listarAtendimentos();
  renderizarTudo();
}

// ---------------------------------------------------------------- escuta da ligação
function opcoesCaptura() {
  return { deviceId: $('trans-entrada').value || 'default', cancelarEco: !$('trans-eco').checked };
}

function criarMotor(tipo) {
  motorAtual = tipo;
  const cb = {
    aoEstado: (e, d = '') => definirEstado(e, d),
    aoParcial: (t) => { $('trans-parcial').textContent = t; $('trans-parcial').classList.toggle('hidden', !t); },
    aoFinal: (t, hora) => adicionarLinha(t, hora),
    aoFalha: (motivo) => trocarParaLocal(motivo),
  };
  return tipo === 'local' ? criarMotorLocal(cb, opcoesCaptura()) : criarMotorFala(cb, opcoesCaptura());
}

async function acaoPrincipal() {
  if (escuta === 'ativa') return pausar();
  if (escuta === 'pausada') return retomar();
  return iniciar();
}

async function iniciar() {
  // Nova ligação: a anterior sai da tela (pergunta se ainda não foi salva)
  if (sessao.linhas.length) {
    const naoSalvas = falas(sessao.salvas).length > 0;
    if (naoSalvas && !await confirmar('Começar uma nova ligação?\n\nA transcrição anterior ainda não foi salva no atendimento. Copie, baixe ou salve antes, se precisar.', { ok: 'Nova ligação', perigo: true })) return;
    sessao = novaSessao();
  }
  sessao.inicio = new Date().toISOString();
  sessao.fim = null;
  salvarSessao();
  escuta = 'ativa';
  motor = criarMotor(motorEscolhido());
  marco(`Escuta iniciada (${motorAtual === 'local' ? 'no computador' : 'tempo real'}).`);
  iniciarRelogio();
  renderizarTudo();
  await motor.iniciar();
}

function pausar() {
  motor?.pausar();
  escuta = 'pausada';
  definirEstado('pausado');
  marco('Escuta pausada.');
}

async function retomar() {
  escuta = 'ativa';
  marco('Escuta retomada.');
  renderizarTudo();
  await motor.iniciar();
}

function encerrar() {
  if (escuta === 'parada') return;
  motor?.parar();
  motor = null;
  escuta = 'parada';
  sessao.fim = new Date().toISOString();
  marco(`Ligação encerrada · duração ${duracao()}.`);
  pararRelogio();
  $('trans-parcial').textContent = '';
  $('trans-parcial').classList.add('hidden');
  definirEstado('encerrado');
  if (!audiosAtivos()) descarregarModelo(); // libera a memória do Whisper
}

/** Mudou a entrada, o eco ou o motor com a escuta ligada: recomeça com a configuração nova, sem perder o texto. */
async function reiniciarSeAtiva() {
  if (escuta === 'parada') return;
  const estava = escuta;
  motor?.parar();
  motor = criarMotor(motorEscolhido());
  marco('Configuração de áudio alterada.');
  if (estava === 'ativa') await motor.iniciar();
}

/** O motor do navegador falhou: segue a mesma ligação no computador (Whisper). */
async function trocarParaLocal(motivo) {
  if (motorAtual === 'local' || escuta === 'parada') {
    definirEstado('sem-suporte');
    return;
  }
  motor?.parar();
  marco(`Modo no computador ativado: ${MOTIVOS_FALHA[motivo] ?? motivo}.`);
  toast(`Transcrição seguindo no modo no computador (${MOTIVOS_FALHA[motivo] ?? motivo}). O texto passa a chegar a cada pausa na fala.`, 'aviso', 8000);
  motor = criarMotor('local');
  if (escuta === 'ativa') await motor.iniciar();
}

function definirEstado(e, detalhe = '') {
  if (escuta === 'pausada' && ['ouvindo', 'transcrevendo', 'iniciando'].includes(e)) return; // trecho final chegando com a escuta pausada
  estadoAtual = e;
  detalheAtual = detalhe;
  // Erros que tiram a escuta do ar: o botão volta a "Iniciar" sem perder o texto
  if (['sem-permissao', 'sem-microfone', 'sem-suporte', 'erro'].includes(e) && escuta !== 'parada') {
    motor?.parar();
    motor = null;
    escuta = 'parada';
    sessao.fim = new Date().toISOString();
    salvarSessao();
    pararRelogio();
  }
  renderizarControles();
}

// ---------------------------------------------------------------- texto
const doisDigitos = (n) => String(n).padStart(2, '0');
function tempo(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  return `${h ? `${h}:` : ''}${doisDigitos(Math.floor((s % 3600) / 60))}:${doisDigitos(s % 60)}`;
}
const duracao = () => (sessao.inicio ? tempo(new Date(sessao.fim ?? Date.now()) - new Date(sessao.inicio)) : '00:00');
const capitalizar = (t) => t.charAt(0).toLocaleUpperCase('pt-BR') + t.slice(1);

function adicionarLinha(texto, hora = new Date()) {
  const t = String(texto ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return;
  const h = new Date(hora);
  sessao.linhas.push({ tipo: 'fala', texto: capitalizar(t), hora: h.toISOString(), ms: sessao.inicio ? h - new Date(sessao.inicio) : 0 });
  if (sessao.linhas.length > MAX_LINHAS) {
    const corte = sessao.linhas.length - MAX_LINHAS;
    sessao.linhas = sessao.linhas.slice(corte);
    sessao.salvas = Math.max(0, sessao.salvas - corte);
  }
  salvarSessao();
  renderizarLinhas();
}

function marco(texto) {
  const h = new Date();
  sessao.linhas.push({ tipo: 'marco', texto, hora: h.toISOString(), ms: sessao.inicio ? h - new Date(sessao.inicio) : 0 });
  salvarSessao();
  renderizarLinhas();
}

const falas = (desde = 0) => sessao.linhas.slice(desde).filter((l) => l.tipo === 'fala');

function textoDasLinhas(linhas) {
  return linhas.map((l) => `[${tempo(l.ms)}] ${l.texto}`).join('\n');
}

function cabecalho() {
  const ini = sessao.inicio ? new Date(sessao.inicio) : new Date();
  return `Transcrição de ligação (CallWe) · ${ini.toLocaleDateString('pt-BR')} ${ini.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} · duração ${duracao()}`;
}

const textoCompleto = () => `${cabecalho()}\n\n${textoDasLinhas(falas())}`;

async function copiar() {
  if (!falas().length) return toast('Ainda não há texto transcrito.', 'info');
  try { await navigator.clipboard.writeText(textoCompleto()); toast('Transcrição copiada.', 'sucesso', 2000); } catch { toast('Não foi possível copiar.', 'erro'); }
}

function baixar() {
  if (!falas().length) return toast('Ainda não há texto transcrito.', 'info');
  const url = URL.createObjectURL(new Blob([textoCompleto()], { type: 'text/plain;charset=utf-8' }));
  const nome = `transcricao-${(sessao.inicio ?? new Date().toISOString()).slice(0, 16).replace(/[:T]/g, '-')}.txt`;
  const a = Object.assign(document.createElement('a'), { href: url, download: nome });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function limpar() {
  if (!sessao.linhas.length) return;
  const naoSalvas = falas(sessao.salvas).length > 0;
  if (!await confirmar(`Limpar a transcrição desta tela?\n\n${naoSalvas ? 'Há texto que ainda não foi salvo no atendimento: copie, baixe ou salve antes, se precisar.' : 'O texto já salvo continua nas anotações do atendimento.'}`, { ok: 'Limpar', perigo: naoSalvas })) return;
  const continua = escuta !== 'parada';
  const inicio = sessao.inicio;
  sessao = novaSessao();
  if (continua) sessao.inicio = inicio;
  salvarSessao();
  if (!continua) definirEstado('parado');
  renderizarTudo();
}

// ---------------------------------------------------------------- salvar no atendimento
function atendimentosVinculaveis() {
  const eu = ctx.perfil?.()?.id;
  const aberto = ctx.atual?.();
  const lista = [...(ctx.atendimentos?.() ?? [])]
    .filter((a) => a.id === aberto?.id || (a.usuario_id === eu && a.status !== 'pendente'))
    .sort((x, y) => (x.status === 'ativo' ? 0 : 1) - (y.status === 'ativo' ? 0 : 1)
      || String(y.ultima_mensagem_em ?? '').localeCompare(String(x.ultima_mensagem_em ?? '')))
    .slice(0, 40);
  if (aberto && lista[0]?.id !== aberto.id) {
    lista.splice(lista.findIndex((a) => a.id === aberto.id), 1);
    lista.unshift(aberto);
  }
  return lista;
}

function listarAtendimentos() {
  const sel = $('trans-atendimento');
  if (!sel || !ctx) return;
  const anterior = sel.value;
  const aberto = ctx.atual?.();
  const lista = atendimentosVinculaveis();
  sel.innerHTML = `<option value="">${lista.length ? 'Escolha o atendimento…' : 'Nenhum atendimento seu aberto'}</option>${lista.map((a) => {
    const status = a.status === 'encerrado' ? ' · encerrado' : '';
    const prefixo = a.id === aberto?.id ? 'Conversa aberta: ' : '';
    return `<option value="${a.id}">${escaparHtml(`${prefixo}${a.contato?.nome ?? 'Contato'} · ${a.codigo_ticket ?? ''}${status}`)}</option>`;
  }).join('')}`;
  sel.value = lista.some((a) => a.id === anterior) ? anterior : (aberto && lista[0]?.id === aberto.id ? aberto.id : '');
  renderizarControles();
}

/** Divide o texto em anotações de até 2000 caracteres (limite de anotacoes.texto), quebrando por linha. */
export function dividirEmPartes(linhasTexto, titulo, limite = LIMITE_ANOTACAO) {
  const reserva = titulo.length + 24; // " · parte 10/10" + quebras
  const max = limite - reserva;
  const blocos = [];
  let atual = '';
  for (let linha of linhasTexto) {
    while (linha.length > max) {          // linha enorme (fala sem pausa): corta no espaço mais próximo
      const corte = linha.lastIndexOf(' ', max) > max / 2 ? linha.lastIndexOf(' ', max) : max;
      if (atual) { blocos.push(atual); atual = ''; }
      blocos.push(linha.slice(0, corte));
      linha = linha.slice(corte).trim();
    }
    if (atual && atual.length + 1 + linha.length > max) { blocos.push(atual); atual = ''; }
    atual = atual ? `${atual}\n${linha}` : linha;
  }
  if (atual) blocos.push(atual);
  return blocos.map((b, i) => `${titulo}${blocos.length > 1 ? ` · parte ${i + 1}/${blocos.length}` : ''}\n\n${b}`);
}

async function salvarNoAtendimento() {
  const id = $('trans-atendimento').value;
  if (!id) return toast('Escolha o atendimento em que a transcrição será salva.', 'aviso');
  const novas = falas(sessao.salvas);
  if (!novas.length) return toast(sessao.salvas ? 'Nada novo para salvar desde o último salvamento.' : 'Ainda não há texto transcrito.', 'info');
  const a = atendimentosVinculaveis().find((x) => x.id === id);
  const titulo = `${cabecalho()}${sessao.salvas ? ' (continuação)' : ''}`;
  const partes = dividirEmPartes(novas.map((l) => `[${tempo(l.ms)}] ${l.texto}`), titulo);
  if (partes.length > 1 && !await confirmar(`Salvar em ${partes.length} anotações?\n\nCada anotação guarda até 2000 caracteres; a transcrição será dividida em partes numeradas.`, { ok: 'Salvar' })) return;
  const b = $('trans-salvar');
  b.disabled = true;
  try {
    for (const texto of partes) {
      const { error } = await supabase.from('anotacoes').insert({ atendimento_id: id, texto, tipo: 'info' });
      if (error) { toast(mensagemErro(error, { 42501: 'Você não pode escrever neste atendimento.' }), 'erro', 6000); return; }
    }
    sessao.salvas = sessao.linhas.length;
    sessao.salvaEm = { id, rotulo: `${a?.contato?.nome ?? 'Contato'} · ${a?.codigo_ticket ?? ''}`, em: new Date().toISOString() };
    salvarSessao();
    toast('Transcrição salva nas anotações do atendimento.', 'sucesso', 4000);
    if (a) ctx.aoSalvarAnotacao?.(a);
  } finally {
    b.disabled = false;
    renderizarControles();
  }
}

// ---------------------------------------------------------------- entrada de áudio e permissão
async function listarEntradas() {
  const sel = $('trans-entrada');
  if (!sel || !navigator.mediaDevices?.enumerateDevices) return;
  try {
    const entradas = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
    const escolhida = ler(CHAVE_ENTRADA, 'default');
    sel.innerHTML = `<option value="default">Padrão do sistema</option>${entradas.map((d, i) =>
      `<option value="${escaparHtml(d.deviceId)}">${escaparHtml(d.label || `Entrada de áudio ${i + 1}`)}</option>`).join('')}`;
    sel.value = entradas.some((d) => d.deviceId === escolhida) ? escolhida : 'default';
    $('trans-entrada-dica').classList.toggle('hidden', entradas.some((d) => d.label));
  } catch { /* sem lista: fica o padrão */ }
}

async function vigiarPermissao() {
  try {
    const p = await navigator.permissions.query({ name: 'microphone' });
    const aplicar = () => {
      if (p.state === 'denied' && escuta === 'parada') definirEstado('sem-permissao');
      else if (p.state !== 'denied' && estadoAtual === 'sem-permissao') definirEstado(sessao.linhas.length ? 'encerrado' : 'parado');
      if (p.state === 'granted') listarEntradas(); // os nomes das entradas só aparecem com permissão
    };
    p.onchange = aplicar;
    aplicar();
  } catch { /* navegador sem a consulta de permissão */ }
}

// ---------------------------------------------------------------- áudios do WhatsApp
/** Com a opção ligada: áudios sem texto da conversa aberta são transcritos (no computador) e gravados na mensagem. */
async function transcreverAudiosDaConversa() {
  if (!audiosAtivos() || !modeloPronto()) return;
  const m = (ctx.mensagens?.() ?? []).find((x) => x.tipo === 'audio' && x.midia_caminho && !x.transcricao && !audiosFeitos.has(x.id));
  if (!m) return;
  audiosFeitos.add(m.id);
  m._transcrevendo = true;
  ctx.aoTranscrever?.(m);
  try {
    const { data: link, error } = await supabase.storage.from('midias').createSignedUrl(m.midia_caminho, 300);
    if (error) throw error;
    const texto = await transcrever(await para16k(await (await fetch(link.signedUrl)).arrayBuffer()));
    if (texto) {
      const { error: e2 } = await supabase.rpc('salvar_transcricao', { p_mensagem_id: m.id, p_texto: texto });
      if (!e2) m.transcricao = texto;
    }
  } catch (e) {
    console.warn('[transcrição] áudio não transcrito:', e?.message ?? e);
  } finally {
    m._transcrevendo = false;
    ctx.aoTranscrever?.(m);
  }
}

// ---------------------------------------------------------------- tela
function iniciarRelogio() {
  pararRelogio();
  relogio = setInterval(() => { $('trans-duracao').textContent = duracao(); }, 1000);
}
function pararRelogio() { clearInterval(relogio); relogio = null; }

function renderizarTudo() {
  renderizarMotor();
  renderizarModelo();
  renderizarControles();
  renderizarLinhas();
}

function renderizarMotor() {
  const local = motorEscolhido() === 'local';
  $('trans-motor').value = motorEscolhido();
  $('trans-privacidade').innerHTML = local
    ? `${ic('cadeado', 'ic-tom')}O áudio é transcrito neste computador e não sai daqui. O texto chega a cada pausa na fala.`
    : `${ic('info', 'ic-tom')}O áudio é reconhecido pelo serviço de voz do navegador (Google no Chrome, Microsoft no Edge). Para dados sensíveis, prefira "No computador".`;
}

function renderizarModelo() {
  const el = $('trans-estado');
  const usaLocal = audiosAtivos() || motorEscolhido() === 'local' || motorAtual === 'local';
  $('trans-modelo-bloco').classList.toggle('hidden', !usaLocal);
  if (!el) return;
  const p = modeloPronto();
  el.dataset.tipo = p ? 'ok' : '';
  el.textContent = p
    ? `Modelo pronto · ${MODELOS[p.modelo]?.split(' (')[0] ?? p.modelo} · ${p.dispositivo === 'webgpu' ? 'placa de vídeo' : 'processador'}`
    : 'O modelo é baixado na primeira vez que for usado (uma vez só).';
}
aoMudarModelo((ev) => {
  const el = $('trans-estado');
  if (!el) return;
  if (ev.tipo === 'carregando') { el.dataset.tipo = 'carregando'; el.textContent = `Baixando o modelo de voz (uma vez só): ${ev.pct}%`; }
  else if (ev.tipo === 'erro') { el.dataset.tipo = 'erro'; el.textContent = ev.mensagem; }
  else renderizarModelo();
});

function renderizarControles() {
  if (!$('trans-status')) return;
  const [titulo, dica, tipo] = ESTADOS[estadoAtual] ?? ESTADOS.parado;
  const st = $('trans-status');
  st.dataset.tipo = escuta === 'pausada' ? 'pausa' : tipo;
  st.dataset.vivo = String(escuta === 'ativa' && ['ouvindo', 'transcrevendo'].includes(estadoAtual));
  $('trans-status-titulo').textContent = titulo;
  const detalhe = detalheAtual && !/[.!?]$/.test(detalheAtual) ? `${detalheAtual}.` : detalheAtual;
  $('trans-status-dica').textContent = `${dica} ${detalhe}`.trim();
  $('trans-duracao').textContent = duracao();
  $('trans-motor-atual').textContent = escuta === 'parada' ? '' : (motorAtual === 'local' ? 'No computador' : 'Tempo real');

  const b = $('trans-principal');
  b.innerHTML = escuta === 'ativa' ? `${ic('pausa')}Pausar escuta` : escuta === 'pausada' ? `${ic('play')}Retomar escuta` : `${ic('microfone')}Iniciar escuta`;
  b.classList.toggle('btn-primario', escuta !== 'ativa');
  b.classList.toggle('btn-secundario', escuta === 'ativa');
  $('trans-encerrar').disabled = escuta === 'parada';
  $('rail-transcricao-ponto')?.classList.toggle('hidden', escuta === 'parada');

  const novas = falas(sessao.salvas).length;
  $('trans-salvar').disabled = !novas || !$('trans-atendimento').value;
  $('trans-salvo').innerHTML = sessao.salvaEm
    ? `${ic('check', 'ic-tom')}Salva em ${escaparHtml(sessao.salvaEm.rotulo)} às ${new Date(sessao.salvaEm.em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}${novas ? ` · ${novas} trecho(s) novo(s) ainda não salvo(s)` : ''}.`
    : '';
  const total = falas().length;
  $('trans-meta').textContent = total ? `${total} trecho${total > 1 ? 's' : ''} · ${duracao()}` : '';
  ['trans-copiar', 'trans-baixar'].forEach((id) => { $(id).disabled = !total; });
  $('trans-limpar').disabled = !sessao.linhas.length;
}

function renderizarLinhas() {
  const el = $('trans-linhas');
  if (!el) return;
  const hm = (iso) => new Date(iso).toLocaleTimeString('pt-BR');
  el.innerHTML = sessao.linhas.length
    ? sessao.linhas.map((l) => (l.tipo === 'marco'
      ? `<p class="trans-marco">${escaparHtml(tempo(l.ms))} · ${escaparHtml(l.texto)}</p>`
      : `<div class="trans-linha"><time title="${escaparHtml(hm(l.hora))}">${escaparHtml(tempo(l.ms))}</time><p>${escaparHtml(l.texto)}</p></div>`)).join('')
    : `<div class="trans-vazio">${ic('telefone', 'ic-so')}<p>Atendeu uma ligação do CallWe? Clique em <b>Iniciar escuta</b>. O texto aparece aqui enquanto as pessoas falam, com o tempo de cada trecho.</p></div>`;
  const rolagem = el.parentElement;
  rolagem.scrollTop = rolagem.scrollHeight;
  renderizarControles();
}
