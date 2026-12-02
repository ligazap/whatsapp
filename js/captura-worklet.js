/**
 * captura-worklet.js
 * AudioWorklet da transcrição: junta o áudio em blocos de ~100 ms (mono, na taxa do AudioContext, 16 kHz)
 * e envia para a página, que separa a fala do silêncio e manda os trechos para o Whisper.
 */
class CapturaPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bloco = new Float32Array(Math.round(sampleRate / 10));
    this.pos = 0;
  }

  process(entradas) {
    const canais = entradas[0];
    if (!canais || !canais.length) return true;
    const n = canais[0].length;
    for (let i = 0; i < n; i += 1) {
      let soma = 0;
      for (let c = 0; c < canais.length; c += 1) soma += canais[c][i];
      this.bloco[this.pos++] = soma / canais.length;
      if (this.pos === this.bloco.length) {
        this.port.postMessage(this.bloco.slice(0));
        this.pos = 0;
      }
    }
    return true;
  }
}

registerProcessor('captura-pcm', CapturaPcm);
