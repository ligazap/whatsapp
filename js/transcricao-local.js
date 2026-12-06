/**
 * transcricao-local.js
 * Motor "no computador" da transcrição: Whisper (código aberto) via Transformers.js em js/transcricao-worker.js.
 * Gratuito e privado: o áudio não sai do navegador. É a alternativa quando o navegador não tem reconhecimento
 * de voz (ou o serviço falha) e também transcreve os áudios do WhatsApp.
 *
 * Ligação: capta a entrada de áudio escolhida (getUserMedia, nunca captura de tela), separa a fala do silêncio
 * por energia e transcreve cada trecho. Não é "palavra por palavra" como o motor do navegador: o texto chega
 * a cada pausa na fala (1 a 3 s depois, conforme o computador).
 */

const TAXA = 16000;                 // Whisper trabalha em 16 kHz
const BLOCO_MS = 100;               // o worklet manda blocos de 100 ms
const SILENCIO_FIM_MS = 800;        // pausa que encerra um trecho de fala
const TRECHO_MAX_S = 25;            // trecho máximo enviado ao Whisper
const TRECHO_MIN_S = 0.6;
const PREROLL_BLOCOS = 3;           // 300 ms antes da fala, para não cortar o começo

export const MODELOS = { tiny: 'Rápido (~40 MB)', base: 'Equilibrado (~80 MB)', small: 'Mais preciso (~250 MB, computador bom)' };

// Frases que o Whisper "inventa" em silêncio ou música, e marcas de música/ruído
const ALUCINACOES = [/legendas? (pela|por) (a )?comunidade/i, /amara\.org/i, /^obrigad[oa]( por assistir)?[.!]?$/i, /inscreva-se/i,
  /^tchau[.!]?$/i, /^\.+$/, /^[♪♫\s]+$/, /legendado por/i, /^\[?(m[úu]sica|music|aplausos|risos|sil[êe]ncio)\]?\.?$/i];
const MARCA_MUSICA = /[♪♫]|\[(m[úu]sica|music)[^\]]*\]|\((m[úu]sica|music)[^)]*\)/i;

/** Tira música, marcas de ruído e as frases que o Whisper inventa no silêncio. */
export function limparTexto(texto) {
  const t = String(texto ?? '').replace(/\s+/g, ' ').trim();
  if (!t || MARCA_MUSICA.test(t)) return '';
  const semMarcas = t.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!semMarcas || ALUCINACOES.some((r) => r.test(semMarcas))) return '';
  return semMarcas;
}

/** Erro do modelo em português: o mais comum é a rede bloquear o download do Hugging Face. */
export function explicarErroModelo(msg = '') {
  if (/fetch|network|load failed|404|403/i.test(msg)) {
    return 'Não foi possível baixar o modelo de voz. Confira a internet; se a rede da empresa bloquear huggingface.co, peça para liberar esse endereço.';
  }
  return `Erro no modelo de voz: ${msg}`;
}

// ---------------------------------------------------------------- modelo (worker)
let worker = null;
let modelo = 'base';
let prontoInfo = null;              // { dispositivo, modelo } quando carregado
let carregando = null;              // Promise do carregamento em andamento
let proximoId = 1;
const pendentes = new Map();
const ouvintes = new Set();         // (evento) => void: progresso, pronto, erro

const avisar = (ev) => ouvintes.forEach((f) => f(ev));
export const aoMudarModelo = (f) => { ouvintes.add(f); return () => ouvintes.delete(f); };
export const modeloPronto = () => prontoInfo;

export function escolherModelo(nome) {
  if (!MODELOS[nome] || nome === modelo) return;
  modelo = nome;
  descarregarModelo();
}

export function descarregarModelo() {
  worker?.terminate();
  worker = null; prontoInfo = null; carregando = null;
  pendentes.forEach((p) => p.rejeitar(new Error('modelo trocado')));
  pendentes.clear();
}

/** Carrega o Whisper (baixa uma vez; depois vem do cache do navegador). */
export function prepararModelo() {
  if (prontoInfo) return Promise.resolve(prontoInfo);
  if (carregando) return carregando;
  carregando = new Promise((resolver, rejeitar) => {
    try {
      worker = new Worker(new URL('./transcricao-worker.js', import.meta.url), { type: 'module' });
    } catch {
      carregando = null;
      rejeitar(new Error('Este navegador não consegue rodar o modelo de voz. Use o Chrome ou o Edge atualizados.'));
      return;
    }
    avisar({ tipo: 'carregando', pct: 0 });
    worker.onmessage = ({ data }) => {
      if (data.tipo === 'progresso') avisar({ tipo: 'carregando', pct: data.pct });
      else if (data.tipo === 'pronto') {
        prontoInfo = { dispositivo: data.dispositivo, modelo: data.modelo };
        carregando = null;
        avisar({ tipo: 'pronto', ...prontoInfo });
        resolver(prontoInfo);
      } else if (data.tipo === 'texto' || data.tipo === 'erro') {
        const p = pendentes.get(data.id);
        if (p) { pendentes.delete(data.id); data.tipo === 'texto' ? p.resolver(data.texto) : p.rejeitar(new Error(data.mensagem)); }
        else if (data.tipo === 'erro') {
          const erro = new Error(explicarErroModelo(data.mensagem));
          descarregarModelo();
          avisar({ tipo: 'erro', mensagem: erro.message });
          rejeitar(erro);
        }
      }
    };
    worker.onerror = (e) => {
      // Falha ao carregar o próprio worker = a biblioteca não veio da internet (rede bloqueada ou offline)
      const erro = new Error(explicarErroModelo(e.message || 'network'));
      descarregarModelo();
      avisar({ tipo: 'erro', mensagem: erro.message });
      rejeitar(erro);
    };
    worker.postMessage({ tipo: 'carregar', modelo });
  });
  return carregando;
}

/** Áudio (Float32Array, 16 kHz, mono) → texto limpo ('' se não for fala). */
export async function transcrever(audio) {
  await prepararModelo();
  const id = proximoId++;
  const texto = await new Promise((resolver, rejeitar) => {
    pendentes.set(id, { resolver, rejeitar });
    worker.postMessage({ tipo: 'transcrever', id, audio }, [audio.buffer]);
  });
  return limparTexto(texto);
}

/** Decodifica um arquivo de áudio (OGG/Opus, MP3, M4A…) e converte para 16 kHz mono. */
export async function para16k(bytes) {
  const decod = new AudioContext();
  try {
    const original = await decod.decodeAudioData(bytes);
    const off = new OfflineAudioContext(1, Math.ceil(original.duration * TAXA), TAXA);
    const fonte = off.createBufferSource();
    fonte.buffer = original;
    fonte.connect(off.destination);
    fonte.start();
    return (await off.startRendering()).getChannelData(0);
  } finally {
    decod.close().catch(() => {});
  }
}

/** Reamostragem linear simples (fala) quando o navegador não abre o áudio em 16 kHz. */
function reamostrar(audio, de) {
  if (de === TAXA) return audio;
  const n = Math.floor((audio.length * TAXA) / de);
  const saida = new Float32Array(n);
  const passo = de / TAXA;
  for (let i = 0; i < n; i += 1) {
    const x = i * passo;
    const a = Math.floor(x);
    const b = Math.min(a + 1, audio.length - 1);
    saida[i] = audio[a] + (audio[b] - audio[a]) * (x - a);
  }
  return saida;
}

// ---------------------------------------------------------------- ligação
/**
 * Separa a fala do silêncio por energia (limiar que acompanha o ruído de fundo). Trechos que chegam ao limite
 * de 25 s sem nenhuma pausa são tratados como música/ruído contínuo e descartados (fala tem respiros).
 */
function criarSegmentador(taxa, aoTrecho, aoFalando) {
  let piso = 0.004;
  let falando = false;
  let blocos = [];
  let silencioMs = 0;
  let pausas = 0;
  const anteriores = [];
  const blocosMax = (TRECHO_MAX_S * 1000) / BLOCO_MS;

  const fechar = (forcado) => {
    const amostras = blocos.reduce((n, b) => n + b.length, 0);
    if (amostras / taxa >= TRECHO_MIN_S && !(forcado && pausas === 0)) {
      const audio = new Float32Array(amostras);
      let pos = 0;
      for (const b of blocos) { audio.set(b, pos); pos += b.length; }
      aoTrecho(reamostrar(audio, taxa));
    }
    falando = false; blocos = []; silencioMs = 0; pausas = 0;
    aoFalando(false);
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
        if (voz) { falando = true; blocos = [...anteriores]; anteriores.length = 0; aoFalando(true); }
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

/** Motor local com a mesma interface do motor do navegador (ver transcricao-fala.js). */
export function criarMotorLocal(cb, opcoes = {}) {
  let cap = null;                   // { audioCtx, no, stream, seg }
  let querOuvir = false;
  const fila = [];
  let processando = false;
  let tentativas = 0;

  async function processar() {
    if (processando) return;
    processando = true;
    while (fila.length) {
      const t = fila.shift();
      cb.aoParcial('Transcrevendo o trecho…');
      cb.aoEstado('transcrevendo');
      try {
        const texto = await transcrever(t.audio);
        if (texto) cb.aoFinal(texto, t.hora);
      } catch (e) {
        // Um trecho que falha não derruba a escuta: avisa e segue com os próximos
        if (!/modelo trocado/.test(e.message)) cb.aoEstado('reconectando', 'um trecho não pôde ser transcrito');
      }
    }
    processando = false;
    cb.aoParcial('');
    if (querOuvir) cb.aoEstado('ouvindo');
  }

  async function abrir() {
    const { deviceId, cancelarEco = true } = opcoes;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: deviceId && deviceId !== 'default' ? { exact: deviceId } : undefined, echoCancellation: cancelarEco, noiseSuppression: true, autoGainControl: true },
    });
    let audioCtx;
    try {
      audioCtx = new AudioContext({ sampleRate: TAXA });
      audioCtx.createMediaStreamSource(stream).disconnect(); // Firefox recusa taxas diferentes: testa antes
    } catch {
      await audioCtx?.close().catch(() => {});
      audioCtx = new AudioContext();
    }
    await audioCtx.audioWorklet.addModule(new URL('./captura-worklet.js', import.meta.url));
    const no = new AudioWorkletNode(audioCtx, 'captura-pcm');
    const seg = criarSegmentador(audioCtx.sampleRate,
      (audio) => { fila.push({ audio, hora: new Date() }); processar(); },
      (falando) => { if (!processando) cb.aoParcial(falando ? 'Ouvindo fala…' : ''); });
    no.port.onmessage = ({ data }) => { if (querOuvir) seg.bloco(data); };
    audioCtx.createMediaStreamSource(stream).connect(no);
    // Microfone desligado/desconectado no meio da ligação: tenta reabrir
    stream.getAudioTracks().forEach((t) => t.addEventListener('ended', () => { if (querOuvir) reabrir(); }));
    cap = { audioCtx, no, stream, seg };
  }

  async function fechar() {
    if (!cap) return;
    const c = cap;
    cap = null;
    c.seg.finalizar();
    c.stream.getTracks().forEach((t) => t.stop());
    c.no.disconnect();
    await c.audioCtx.close().catch(() => {});
  }

  async function reabrir() {
    await fechar();
    tentativas += 1;
    if (tentativas > 5) { querOuvir = false; cb.aoEstado('sem-microfone'); return; }
    cb.aoEstado('reconectando', 'a entrada de áudio caiu');
    setTimeout(async () => {
      if (!querOuvir) return;
      try { await abrir(); tentativas = 0; cb.aoEstado('ouvindo'); } catch { reabrir(); }
    }, 1000 * tentativas);
  }

  return {
    async iniciar() {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) { cb.aoFalha('suporte'); return; }
      querOuvir = true;
      cb.aoEstado('iniciando');
      try {
        if (!cap) await abrir();
        else await cap.audioCtx.resume();
      } catch (e) {
        querOuvir = false;
        await fechar();
        if (e?.name === 'NotAllowedError') return cb.aoEstado('sem-permissao');
        if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError') return cb.aoEstado('sem-microfone');
        return cb.aoEstado('erro', 'Não foi possível abrir a entrada de áudio neste navegador.');
      }
      try {
        if (!prontoInfo) cb.aoEstado('preparando');
        await prepararModelo();
      } catch (e) {
        querOuvir = false;
        await fechar();
        return cb.aoEstado('erro', e.message);
      }
      if (querOuvir) cb.aoEstado(processando ? 'transcrevendo' : 'ouvindo');
    },
    pausar() {
      querOuvir = false;
      cap?.seg.finalizar();            // o trecho em andamento ainda é transcrito
      cap?.audioCtx.suspend().catch(() => {});
    },
    parar() {
      querOuvir = false;
      fechar();
    },
  };
}
