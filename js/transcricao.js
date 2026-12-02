/**
 * transcricao.js
 * Transcrição de áudio GRATUITA, feita no próprio computador (Whisper via Transformers.js em js/transcricao-worker.js).
 * O áudio nunca sai do navegador; só o texto dos áudios do WhatsApp é gravado na mensagem (RPC salvar_transcricao).
 *   • Ativar/Desativar pelo próprio usuário (fica salvo neste navegador).
 *   • Ligações no computador: capta o microfone (você) e, se escolhido, o áudio do computador (quem liga);
 *     separa a fala do silêncio, ignora música e ruído contínuo e transcreve em trechos, com hora e quem falou.
 *     Continua funcionando com o LigaZap minimizado ou em outra aba (precisa ficar aberto).
 *   • Áudios do WhatsApp: com a transcrição ativa, os áudios das conversas abertas são transcritos sozinhos.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, confirmar, ic } from './utils.js';

const $ = (id) => document.getElementById(id);
const TAXA = 16000;                 // Whisper trabalha em 16 kHz
const BLOCO_MS = 100;               // o worklet manda blocos de 100 ms
const SILENCIO_FIM_MS = 800;        // pausa que encerra um trecho de fala
const TRECHO_MAX_S = 25;            // trecho máximo enviado ao Whisper
const TRECHO_MIN_S = 0.6;
const PREROLL_BLOCOS = 3;           // 300 ms antes da fala, para não cortar o começo
const CHAVE_ATIVO = 'ligazap.transcricao';
const CHAVE_MODELO = 'ligazap.transcricao.modelo';
const CHAVE_LINHAS = 'ligazap.transcricao.linhas';
const MODELOS = { tiny: 'Rápido (leve, ~40 MB)', base: 'Equilibrado (~80 MB)', small: 'Mais preciso (~250 MB, precisa de computador bom)' };

// Frases que o Whisper "inventa" em silêncio ou música, e marcas de música/ruído
const ALUCINACOES = [/legendas? (pela|por) (a )?comunidade/i, /amara\.org/i, /^obrigad[oa]( por assistir)?[.!]?$/i, /inscreva-se/i,
  /^tchau[.!]?$/i, /^\.+$/, /^[♪♫\s]+$/, /legendado por/i, /^\[?(m[úu]sica|music|aplausos|risos|sil[êe]ncio)\]?\.?$/i];
const MARCA_MUSICA = /[♪♫]|\[(m[úu]sica|music)[^\]]*\]|\((m[úu]sica|music)[^)]*\)/i;

let ctx = null;
let worker = null;
let pronto = false;
let proximoId = 1;
const pendentes = new Map();        // id → { resolver, rejeitar }
let captura = null;                 // { audioCtx, fontes: [...], streams: [...] }
let linhas = [];
const fila = [];                    // trechos de ligação esperando o Whisper
let processandoFila = false;
const audiosFeitos = new Set();     // mensagens já transcritas (ou tentadas) nesta sessão

const ativo = () => { try { return localStorage.getItem(CHAVE_ATIVO) === 'on'; } catch { return false; } };
const modeloEscolhido = () => { try { return MODELOS[localStorage.getItem(CHAVE_MODELO)] ? localStorage.getItem(CHAVE_MODELO) : 'base'; } catch { return 'base'; } };
const salvarLocal = (k, v) => { try { localStorage.setItem(k, v); } catch { /* sem armazenamento */ } };

/**
 * @param {object} opcoes
 * @param {() => Array} opcoes.mensagens   mensagens da conversa aberta
 * @param {() => object} opcoes.atual       atendimento aberto
 * @param {(m: object) => void} opcoes.aoTranscrever  redesenha o balão
 */
export function inicializarTranscricao(opcoes) {
  ctx = opcoes;
  try { linhas = JSON.parse(sessionStorage.getItem(CHAVE_LINHAS) ?? '[]'); } catch { linhas = []; }
  $('trans-ativo').checked = ativo();
  $('trans-modelo').innerHTML = Object.entries(MODELOS).map(([v, r]) => `<option value="${v}">${r}</option>`).join('');
  $('trans-modelo').value = modeloEscolhido();
  $('trans-ativo').addEventListener('change', alternar);
  $('trans-modelo').addEventListener('change', () => {
    salvarLocal(CHAVE_MODELO, $('trans-modelo').value);
    if (worker) { worker.terminate(); worker = null; pronto = false; }
    if (ativo()) prepararModelo();
  });
  $('trans-ligacao').addEventListener('click', () => (captura ? pararCaptacao() : iniciarCaptacao()));
  $('trans-copiar').addEventListener('click', copiar);
  $('trans-baixar').addEventListener('click', baixar);
  $('trans-limpar').addEventListener('click', limpar);
  renderizarEstado();
  renderizarLinhas();
  if (ativo()) prepararModelo();
  setInterval(transcreverAudiosDaConversa, 5000);
  // Fechar a página com a captação ligada: avisa (a transcrição para junto)
  window.addEventListener('beforeunload', (ev) => { if (captura) { ev.preventDefault(); ev.returnValue = ''; } });
}

export function mostrarTranscricao() {
  renderizarEstado();
  renderizarLinhas();
}

// ---------------------------------------------------------------- ativar / desativar e o modelo
async function alternar() {
  const ligar = $('trans-ativo').checked;
  salvarLocal(CHAVE_ATIVO, ligar ? 'on' : 'off');
  if (ligar) {
    toast('Transcrição ativada neste computador. Na primeira vez, o LigaZap baixa o modelo de voz (uma vez só).', 'sucesso', 6000);
    prepararModelo();
  } else {
    if (captura) await pararCaptacao();
    if (worker) { worker.terminate(); worker = null; pronto = false; }
    toast('Transcrição desativada neste computador.', 'info', 3000);
  }
  renderizarEstado();
}

function estado(texto, tipo = '') {
  const el = $('trans-estado');
  if (!el) return;
  el.textContent = texto;
  el.dataset.tipo = tipo;
}

/** Erro do modelo em português: o mais comum é a rede bloquear o download do Hugging Face. */
function explicarErro(msg = '') {
  if (/fetch|network|load failed|404|403/i.test(msg)) {
    return 'Não foi possível baixar o modelo de voz. Confira a internet; se a rede da empresa bloquear huggingface.co, peça para liberar esse endereço.';
  }
  return `Erro no modelo de voz: ${msg}`;
}

function prepararModelo() {
  if (worker) return;
  try {
    worker = new Worker(new URL('./transcricao-worker.js', import.meta.url), { type: 'module' });
  } catch (e) {
    estado('Este navegador não consegue rodar a transcrição. Use o Chrome ou o Edge atualizados.', 'erro');
    return;
  }
  pronto = false;
  estado('Preparando o modelo de voz…', 'carregando');
  worker.onmessage = ({ data }) => {
    if (data.tipo === 'progresso') estado(`Baixando o modelo de voz (uma vez só): ${data.pct}%`, 'carregando');
    else if (data.tipo === 'pronto') {
      pronto = true;
      estado(`Pronto · ${MODELOS[data.modelo]?.split(' (')[0] ?? data.modelo} · ${data.dispositivo === 'webgpu' ? 'placa de vídeo' : 'processador'}`, 'ok');
    } else if (data.tipo === 'texto' || data.tipo === 'erro') {
      const p = pendentes.get(data.id);
      if (data.tipo === 'erro' && !p) estado(explicarErro(data.mensagem), 'erro');
      if (p) { pendentes.delete(data.id); data.tipo === 'texto' ? p.resolver(data.texto) : p.rejeitar(new Error(data.mensagem)); }
    }
  };
  worker.onerror = (e) => estado(explicarErro(e.message ?? 'falha ao carregar'), 'erro');
  worker.postMessage({ tipo: 'carregar', modelo: modeloEscolhido() });
}

/** Manda um áudio (Float32Array, 16 kHz, mono) para o Whisper e devolve o texto limpo (ou '' se não for fala). */
function transcrever(audio) {
  if (!worker) prepararModelo();
  const id = proximoId++;
  return new Promise((resolver, rejeitar) => {
    pendentes.set(id, { resolver, rejeitar });
    worker.postMessage({ tipo: 'transcrever', id, audio }, [audio.buffer]);
  }).then(limparTexto);
}

/** Tira música, marcas de ruído e as frases que o Whisper inventa no silêncio. */
export function limparTexto(texto) {
  const t = String(texto ?? '').replace(/\s+/g, ' ').trim();
  if (!t || MARCA_MUSICA.test(t)) return '';
  const semMarcas = t.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!semMarcas || ALUCINACOES.some((r) => r.test(semMarcas))) return '';
  return semMarcas;
}

// ---------------------------------------------------------------- ligação no computador
async function iniciarCaptacao() {
  if (!ativo()) return toast('Ative a transcrição primeiro (chave no topo desta tela).', 'aviso');
  if (!navigator.mediaDevices?.getUserMedia) return toast('Este navegador não permite captar o áudio. Use o Chrome ou o Edge.', 'aviso');
  const comSistema = $('trans-sistema').checked;
  const streams = [];
  try {
    streams.push({ stream: await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }), fonte: 'voce' });
  } catch {
    return toast('Permita o uso do microfone no navegador (cadeado ao lado do endereço) para transcrever a ligação.', 'aviso', 7000);
  }
  if (comSistema) {
    try {
      const tela = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false }, systemAudio: 'include', selfBrowserSurface: 'exclude' });
      tela.getVideoTracks().forEach((t) => t.stop()); // só o áudio interessa
      if (tela.getAudioTracks().length) streams.push({ stream: tela, fonte: 'ligacao' });
      else toast('Sem áudio do computador: na janela de compartilhamento, marque "Compartilhar áudio do sistema" (ou da guia da ligação).', 'aviso', 9000);
    } catch {
      toast('Áudio do computador não compartilhado: só a sua voz (microfone) será transcrita.', 'aviso', 6000);
    }
  }
  const audioCtx = new AudioContext({ sampleRate: TAXA });
  try {
    await audioCtx.audioWorklet.addModule(new URL('./captura-worklet.js', import.meta.url));
  } catch {
    streams.forEach(({ stream }) => stream.getTracks().forEach((t) => t.stop()));
    return toast('Não foi possível preparar a captação de áudio neste navegador.', 'erro');
  }
  const fontes = streams.map(({ stream, fonte }) => {
    const no = new AudioWorkletNode(audioCtx, 'captura-pcm');
    const seg = criarSegmentador(fonte);
    no.port.onmessage = ({ data }) => seg.bloco(data);
    audioCtx.createMediaStreamSource(stream).connect(no);
    // Se a pessoa parar o compartilhamento pelo navegador, encerra aquela fonte
    stream.getAudioTracks().forEach((t) => t.addEventListener('ended', () => seg.finalizar()));
    return { no, seg, stream };
  });
  captura = { audioCtx, fontes, inicio: Date.now() };
  adicionarLinha({ fonte: 'sistema', texto: `Captação iniciada (${fontes.length > 1 ? 'microfone e áudio do computador' : 'microfone'}).` });
  renderizarEstado();
  toast('Transcrevendo a ligação. Pode minimizar o LigaZap: a captação continua.', 'sucesso', 5000);
}

async function pararCaptacao() {
  if (!captura) return;
  const c = captura;
  captura = null;
  c.fontes.forEach((f) => { f.seg.finalizar(); f.stream.getTracks().forEach((t) => t.stop()); f.no.disconnect(); });
  await c.audioCtx.close().catch(() => {});
  adicionarLinha({ fonte: 'sistema', texto: 'Captação encerrada.' });
  renderizarEstado();
}

/**
 * Separa a fala do silêncio por energia (limiar que acompanha o ruído de fundo). Trechos que chegam ao limite
 * de 25 s sem nenhuma pausa são tratados como música/ruído contínuo e descartados (fala tem respiros).
 */
function criarSegmentador(fonte) {
  let piso = 0.004;            // ruído de fundo estimado
  let falando = false;
  let blocos = [];
  let silencioMs = 0;
  let pausas = 0;              // pausas curtas dentro do trecho (fala natural tem várias)
  const anteriores = [];
  const blocosMax = (TRECHO_MAX_S * 1000) / BLOCO_MS;

  const fechar = (forcado) => {
    const amostras = blocos.reduce((n, b) => n + b.length, 0);
    const semPausas = forcado && pausas === 0;
    if (amostras / TAXA >= TRECHO_MIN_S && !semPausas) {
      const audio = new Float32Array(amostras);
      let pos = 0;
      for (const b of blocos) { audio.set(b, pos); pos += b.length; }
      fila.push({ fonte, audio, hora: new Date() });
      processarFila();
    }
    falando = false; blocos = []; silencioMs = 0; pausas = 0;
  };

  return {
    bloco(b) {
      let soma = 0;
      for (let i = 0; i < b.length; i += 1) soma += b[i] * b[i];
      const rms = Math.sqrt(soma / b.length);
      const voz = rms > Math.max(0.012, piso * 3);
      if (!voz) piso = piso * 0.95 + rms * 0.05;
      if (!falando) {
        anteriores.push(b);
        if (anteriores.length > PREROLL_BLOCOS) anteriores.shift();
        if (voz) { falando = true; blocos = [...anteriores]; anteriores.length = 0; }
        return;
      }
      blocos.push(b);
      if (voz) {
        if (silencioMs >= 250) pausas += 1;
        silencioMs = 0;
      } else silencioMs += BLOCO_MS;
      if (silencioMs >= SILENCIO_FIM_MS) fechar(false);
      else if (blocos.length >= blocosMax) fechar(true);
    },
    finalizar() { if (falando) fechar(false); },
  };
}

async function processarFila() {
  if (processandoFila) return;
  processandoFila = true;
  renderizarEstado();
  while (fila.length) {
    const t = fila.shift();
    try {
      const texto = await transcrever(t.audio);
      if (texto) adicionarLinha({ fonte: t.fonte, texto, hora: t.hora });
    } catch (e) {
      estado(`Erro ao transcrever: ${e.message}`, 'erro');
    }
  }
  processandoFila = false;
  renderizarEstado();
}

// ---------------------------------------------------------------- áudios do WhatsApp
/** Com a transcrição ativa: áudios sem texto da conversa aberta são transcritos e gravados na mensagem. */
async function transcreverAudiosDaConversa() {
  if (!ativo() || !pronto) return; // roda também com o LigaZap minimizado
  const m = (ctx.mensagens?.() ?? []).find((x) => x.tipo === 'audio' && x.midia_caminho && !x.transcricao && !audiosFeitos.has(x.id));
  if (!m) return;
  audiosFeitos.add(m.id);
  m._transcrevendo = true;
  ctx.aoTranscrever?.(m);
  try {
    const { data: link, error } = await supabase.storage.from('midias').createSignedUrl(m.midia_caminho, 300);
    if (error) throw error;
    const bytes = await (await fetch(link.signedUrl)).arrayBuffer();
    const audio = await para16k(bytes);
    const texto = await transcrever(audio);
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

/** Decodifica o áudio (OGG/Opus, MP3, M4A…) e converte para 16 kHz mono. */
async function para16k(bytes) {
  const decod = new AudioContext();
  try {
    const original = await decod.decodeAudioData(bytes);
    const quadros = Math.ceil(original.duration * TAXA);
    const off = new OfflineAudioContext(1, quadros, TAXA);
    const fonte = off.createBufferSource();
    fonte.buffer = original;
    fonte.connect(off.destination);
    fonte.start();
    return (await off.startRendering()).getChannelData(0);
  } finally {
    decod.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- transcrição da ligação (tela)
const ROTULO_FONTE = { voce: 'Você', ligacao: 'Outra pessoa', sistema: '' };

function adicionarLinha({ fonte, texto, hora = new Date() }) {
  linhas.push({ fonte, texto, hora: new Date(hora).toISOString() });
  if (linhas.length > 500) linhas = linhas.slice(-500);
  try { sessionStorage.setItem(CHAVE_LINHAS, JSON.stringify(linhas)); } catch { /* cheio */ }
  renderizarLinhas();
}

function renderizarLinhas() {
  const el = $('trans-linhas');
  if (!el) return;
  const hm = (iso) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  el.innerHTML = linhas.length
    ? linhas.map((l) => l.fonte === 'sistema'
      ? `<p class="trans-marco">${escaparHtml(hm(l.hora))} · ${escaparHtml(l.texto)}</p>`
      : `<div class="trans-linha fonte-${l.fonte}"><span class="trans-quem">${ROTULO_FONTE[l.fonte]}<small>${escaparHtml(hm(l.hora))}</small></span><p>${escaparHtml(l.texto)}</p></div>`).join('')
    : `<div class="trans-vazio">${ic('microfone', 'ic-so')}<p>A transcrição da ligação aparece aqui, em tempo real, separando a sua voz e a de quem liga.</p></div>`;
  el.scrollTop = el.scrollHeight;
}

function textoCompleto() {
  return linhas.map((l) => `[${new Date(l.hora).toLocaleTimeString('pt-BR')}] ${l.fonte === 'sistema' ? '—' : ROTULO_FONTE[l.fonte] + ':'} ${l.texto}`).join('\n');
}

async function copiar() {
  if (!linhas.length) return toast('Ainda não há transcrição.', 'info');
  try { await navigator.clipboard.writeText(textoCompleto()); toast('Transcrição copiada.', 'sucesso', 2000); } catch { toast('Não foi possível copiar.', 'erro'); }
}

function baixar() {
  if (!linhas.length) return toast('Ainda não há transcrição.', 'info');
  const url = URL.createObjectURL(new Blob([textoCompleto()], { type: 'text/plain;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `transcricao-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt` });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function limpar() {
  if (!linhas.length) return;
  if (!await confirmar('Limpar a transcrição desta tela?\n\nO texto não fica guardado no LigaZap: copie ou baixe antes, se precisar.', { ok: 'Limpar', perigo: true })) return;
  linhas = [];
  try { sessionStorage.removeItem(CHAVE_LINHAS); } catch { /* ok */ }
  renderizarLinhas();
}

function renderizarEstado() {
  const on = ativo();
  $('trans-ativo').checked = on;
  $('trans-corpo')?.classList.toggle('desativado', !on);
  const b = $('trans-ligacao');
  if (b) {
    b.disabled = !on;
    b.innerHTML = captura ? `${ic('fechar')}Parar captação` : `${ic('microfone')}Iniciar captação da ligação`;
    b.classList.toggle('btn-perigo-cheio', Boolean(captura));
    b.classList.toggle('btn-primario', !captura);
  }
  $('trans-ao-vivo')?.classList.toggle('hidden', !captura);
  $('trans-processando')?.classList.toggle('hidden', !processandoFila);
  $('rail-transcricao-ponto')?.classList.toggle('hidden', !captura);
  if (!on) estado('Desativada neste computador.', '');
  else if (!worker) estado('Ativada. O modelo de voz é preparado ao usar.', '');
}
