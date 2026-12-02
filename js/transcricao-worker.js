/**
 * transcricao-worker.js
 * Whisper (OpenAI, código aberto) rodando no próprio navegador com Transformers.js: gratuito e sem enviar
 * o áudio para fora do computador. O modelo é baixado uma vez do Hugging Face e fica no cache do navegador.
 * Usa a placa de vídeo (WebGPU) quando houver; senão, o processador (WebAssembly).
 *
 * Mensagens recebidas:  { tipo: 'carregar', modelo }  |  { tipo: 'transcrever', id, audio: Float32Array (16 kHz) }
 * Mensagens enviadas:   { tipo: 'progresso', arquivo, pct } | { tipo: 'pronto', dispositivo } | { tipo: 'texto', id, texto }
 *                       { tipo: 'erro', id?, mensagem }
 */
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1/dist/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;

let asr = null;
let carregando = null;
let modeloAtual = null;

async function criar(modelo, dispositivo) {
  return pipeline('automatic-speech-recognition', `onnx-community/whisper-${modelo}`, {
    device: dispositivo,
    dtype: dispositivo === 'webgpu' ? { encoder_model: 'fp32', decoder_model_merged: 'q4' } : 'q8',
    progress_callback: (p) => {
      if (p.status === 'progress' && p.total) postMessage({ tipo: 'progresso', arquivo: p.file, pct: Math.round((p.loaded / p.total) * 100) });
    },
  });
}

async function carregar(modelo) {
  if (asr && modeloAtual === modelo) return;
  if (carregando && modeloAtual === modelo) return carregando;
  modeloAtual = modelo;
  carregando = (async () => {
    let dispositivo = 'wasm';
    if (self.navigator?.gpu) {
      try { if (await navigator.gpu.requestAdapter()) dispositivo = 'webgpu'; } catch { /* sem WebGPU */ }
    }
    try {
      asr = await criar(modelo, dispositivo);
    } catch (e) {
      if (dispositivo !== 'webgpu') throw e;
      dispositivo = 'wasm';
      asr = await criar(modelo, dispositivo);
    }
    postMessage({ tipo: 'pronto', dispositivo, modelo });
  })();
  try { await carregando; } finally { carregando = null; }
}

self.onmessage = async ({ data }) => {
  try {
    if (data.tipo === 'carregar') return await carregar(data.modelo);
    if (data.tipo === 'transcrever') {
      if (!asr) await carregar(modeloAtual ?? 'base');
      const r = await asr(data.audio, { language: 'portuguese', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 });
      postMessage({ tipo: 'texto', id: data.id, texto: (Array.isArray(r) ? r.map((x) => x.text).join(' ') : r.text) ?? '' });
    }
  } catch (e) {
    postMessage({ tipo: 'erro', id: data.id, mensagem: e?.message ?? String(e) });
  }
};
