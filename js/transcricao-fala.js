/**
 * transcricao-fala.js
 * Motor "tempo real" da transcrição de ligações: Web Speech API do navegador (SpeechRecognition), em pt-BR,
 * contínua e com resultados parciais. Gratuita, sem chave de API.
 *
 * ATENÇÃO (LGPD): no Chrome o áudio é reconhecido pelo serviço de voz do Google; no Edge, pelo da Microsoft.
 * Quem precisa que o áudio não saia do computador usa o motor local (transcricao-local.js, Whisper).
 *
 * O navegador encerra a sessão de reconhecimento sozinho (silêncio longo, limite de tempo, queda de rede).
 * Este motor recomeça automaticamente enquanto a escuta estiver ligada, com espera crescente quando a
 * falha se repete, e devolve o texto parcial pendente como final para não perder o fim de uma frase.
 *
 * Interface comum dos motores (a tela não sabe qual está usando):
 *   criarMotorFala({ aoEstado(estado, detalhe), aoParcial(texto), aoFinal(texto), aoFalha(motivo) }, { deviceId, cancelarEco })
 *     → { iniciar(): Promise, pausar(), parar() }
 *   estados: 'iniciando' | 'ouvindo' | 'transcrevendo' | 'reconectando' | 'sem-permissao' | 'sem-microfone' | 'erro'
 *   falhas (a tela oferece o motor local): 'rede' | 'servico' | 'idioma' | 'suporte'
 */

const Reconhecimento = () => window.SpeechRecognition || window.webkitSpeechRecognition;
export const falaDisponivel = () => Boolean(Reconhecimento());

const IDIOMA = 'pt-BR';
const FALHAS_PARA_DESISTIR = 4;   // erros de rede seguidos sem nenhum texto → sugere o motor local
const SEM_EVENTO_MS = 120000;     // sessão "presa" sem nenhum evento: reinicia
const ESPERA_MAX_MS = 8000;

export function criarMotorFala(cb, opcoes = {}) {
  const Rec = Reconhecimento();
  let rec = null;
  let querOuvir = false;
  let rodando = false;
  let parcial = '';
  let falhasSeguidas = 0;
  let ultimoEvento = 0;
  let timer = null;
  let vigia = null;
  let faixa = null;               // MediaStreamTrack da entrada escolhida (quando o navegador aceita)
  let fimParcial = null;

  const sinal = () => { ultimoEvento = Date.now(); };

  /** Entrega o parcial pendente como texto final (o navegador às vezes encerra sem consolidar). */
  function consolidarParcial() {
    const t = parcial.trim();
    parcial = '';
    cb.aoParcial('');
    if (t) cb.aoFinal(t);
  }

  function novo() {
    const r = new Rec();
    r.lang = IDIOMA;
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onstart = () => { rodando = true; sinal(); cb.aoEstado('ouvindo'); };
    r.onresult = (ev) => {
      sinal();
      falhasSeguidas = 0;
      let interino = '';
      for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        const texto = res[0]?.transcript ?? '';
        if (res.isFinal) {
          parcial = '';
          if (texto.trim()) cb.aoFinal(texto.trim());
        } else interino += texto;
      }
      parcial = interino.trim();
      cb.aoParcial(parcial);
      cb.aoEstado(parcial ? 'transcrevendo' : 'ouvindo');
      // Sem novos parciais por um tempo, volta a mostrar "ouvindo"
      clearTimeout(fimParcial);
      fimParcial = setTimeout(() => { if (rodando && querOuvir) cb.aoEstado('ouvindo'); }, 1800);
    };
    r.onerror = (ev) => {
      sinal();
      switch (ev.error) {
        case 'no-speech':        // silêncio: o navegador encerra e recomeçamos sem alarde
        case 'aborted':
          return;
        case 'not-allowed':
          querOuvir = false;
          return cb.aoEstado('sem-permissao');
        case 'service-not-allowed':
          querOuvir = false;
          return cb.aoFalha('servico');
        case 'audio-capture':
          querOuvir = false;
          return cb.aoEstado('sem-microfone');
        case 'language-not-supported':
          querOuvir = false;
          return cb.aoFalha('idioma');
        case 'network':
        default:
          falhasSeguidas += 1;
          if (falhasSeguidas >= FALHAS_PARA_DESISTIR) {
            querOuvir = false;
            return cb.aoFalha('rede');
          }
          return cb.aoEstado('reconectando', ev.error === 'network' ? 'sem conexão com o serviço de voz' : ev.error);
      }
    };
    r.onend = () => {
      rodando = false;
      consolidarParcial();
      if (querOuvir) agendar();
    };
    return r;
  }

  function agendar() {
    clearTimeout(timer);
    const espera = falhasSeguidas ? Math.min(500 * 2 ** falhasSeguidas, ESPERA_MAX_MS) : 120;
    if (falhasSeguidas) cb.aoEstado('reconectando', `nova tentativa em ${Math.round(espera / 1000) || 1} s`);
    timer = setTimeout(() => {
      timer = null;
      if (!querOuvir) return;
      try {
        rec = novo();
        // Navegadores recentes aceitam a faixa de áudio escolhida; os antigos ignoram e usam o microfone padrão.
        if (faixa?.readyState === 'live') rec.start(faixa); else rec.start();
      } catch {
        falhasSeguidas += 1;
        agendar();
      }
    }, espera);
  }

  async function pegarFaixa() {
    const { deviceId, cancelarEco = true } = opcoes;
    if ((!deviceId || deviceId === 'default') && cancelarEco) return null; // padrão do navegador: não precisa
    if (!navigator.mediaDevices?.getUserMedia) return null;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: deviceId && deviceId !== 'default' ? { exact: deviceId } : undefined, echoCancellation: cancelarEco, noiseSuppression: true, autoGainControl: true },
    });
    return stream.getAudioTracks()[0] ?? null;
  }

  return {
    async iniciar() {
      if (!Rec) { cb.aoFalha('suporte'); return; }
      querOuvir = true;
      falhasSeguidas = 0;
      cb.aoEstado('iniciando');
      try {
        if (!faixa || faixa.readyState !== 'live') faixa = await pegarFaixa();
      } catch (e) {
        if (e?.name === 'NotAllowedError') { querOuvir = false; cb.aoEstado('sem-permissao'); return; }
        if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError') { querOuvir = false; cb.aoEstado('sem-microfone'); return; }
        faixa = null; // segue com o microfone padrão
      }
      agendar();
      clearInterval(vigia);
      vigia = setInterval(() => {
        if (!querOuvir) return;
        if (!rodando && !timer) agendar();                                        // caiu sem avisar
        else if (rodando && Date.now() - ultimoEvento > SEM_EVENTO_MS) rec?.stop(); // sessão presa: recomeça no onend
      }, 5000);
    },
    /** Para de ouvir, mas mantém a faixa de áudio para retomar rápido. */
    pausar() {
      querOuvir = false;
      clearTimeout(timer); timer = null;
      clearTimeout(fimParcial);
      try { rec?.stop(); } catch { /* já parado */ }
    },
    parar() {
      this.pausar();
      clearInterval(vigia); vigia = null;
      faixa?.stop(); faixa = null;
    },
  };
}
