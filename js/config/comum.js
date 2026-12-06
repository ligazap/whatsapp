/**
 * config/comum.js
 * Peças comuns das seções das Configurações:
 *   • comEspera: trava o botão enquanto salva (evita duplo clique) e mostra "Salvando…";
 *   • mensagemErro: erros do Supabase/Postgres em português, iguais em todas as seções;
 *   • lerEmpresa / salvarEmpresa: leitura e gravação da linha da empresa. A RLS de `empresas` só deixa o
 *     ADMINISTRADOR gravar e um UPDATE barrado pela RLS não dá erro (só não altera nada); por isso salvarEmpresa
 *     confere se a linha voltou e avisa em vez de dizer "salvo";
 *   • vazio: estado vazio padronizado; intervalo: validação de horário início/fim.
 */
import { supabase } from '../supabase-client.js';
import { toast, escaparHtml } from '../utils.js';

export const $ = (id) => document.getElementById(id);

const ERROS = {
  23505: 'Já existe um item com esse nome.',
  23503: 'Este item está em uso e não pode ser apagado.',
  23514: 'Algum valor está fora do permitido. Confira os campos.',
  42501: 'Você não tem permissão para esta alteração.',
  '22P02': 'Algum valor está em formato inválido.',
};

/** Texto do erro para a pessoa. `proprios` sobrepõe por código (ex.: { 23505: 'Esse motivo já existe.' }). */
export function mensagemErro(error, proprios = {}) {
  if (!error) return '';
  const codigo = String(error.code ?? '');
  if (proprios[codigo]) return proprios[codigo];
  // Mensagens escritas por nós nas funções do banco (raise exception …) já vêm em português: mantém.
  if (codigo === 'P0001' || codigo === '22023' || (codigo === '42501' && /[ãçéêóôúí]/i.test(error.message ?? ''))) return error.message;
  return ERROS[codigo] ?? error.message ?? 'Não foi possível salvar. Tente de novo.';
}

/** Mostra o erro num toast e devolve true (para `if (avisarErro(error)) return;`). */
export function avisarErro(error, proprios) {
  if (!error) return false;
  toast(mensagemErro(error, proprios), 'erro', 6000);
  return true;
}

/**
 * Executa `fn` com o botão travado e "Salvando…" (ou o texto pedido). Ignora cliques enquanto roda.
 * Devolve o que `fn` devolver.
 */
export async function comEspera(botao, fn, texto = 'Salvando…') {
  if (!botao) return fn();
  if (botao.dataset.ocupado) return undefined;
  const original = botao.innerHTML;
  const estavaDesligado = botao.disabled;
  botao.dataset.ocupado = '1';
  botao.disabled = true;
  botao.setAttribute('aria-busy', 'true');
  if (texto) botao.textContent = texto;
  try {
    return await fn();
  } finally {
    botao.innerHTML = original;
    botao.disabled = estavaDesligado;
    botao.removeAttribute('aria-busy');
    delete botao.dataset.ocupado;
  }
}

/** Liga o clique do botão a `fn`, com espera. */
export function aoClicar(id, fn, texto) {
  const b = $(id);
  b?.addEventListener('click', () => comEspera(b, fn, texto));
}

/** Liga o envio do formulário a `fn(ev)`, travando o botão de enviar. */
export function aoEnviar(id, fn, texto) {
  const f = $(id);
  f?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const botao = ev.submitter ?? f.querySelector('button:not([type="button"])');
    return comEspera(botao, () => fn(ev), texto);
  });
}

/** Estado vazio padrão das listas das Configurações. */
export const vazio = (texto, dica = '') =>
  `<p class="config-vazio">${escaparHtml(texto)}${dica ? `<small>${escaparHtml(dica)}</small>` : ''}</p>`;

/** "HH:MM:SS" → "HH:MM". */
export const hhmm = (t) => (t ? String(t).slice(0, 5) : '');

/** Início e fim: os dois vazios (sem horário) ou os dois preenchidos, com o início antes do fim. */
export const intervaloValido = (ini, fim) => (!ini && !fim) || Boolean(ini && fim && ini < fim);

/** Número inteiro dentro da faixa, ou null. */
export function inteiroEntre(valor, min, max) {
  if (valor === '' || valor === null || valor === undefined) return null;
  const n = Number(valor);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

export async function lerEmpresa(empresaId, colunas) {
  const { data, error } = await supabase.from('empresas').select(colunas).eq('id', empresaId).maybeSingle();
  if (error) throw error;
  return data ?? {};
}

/**
 * Grava colunas da empresa. Devolve true se salvou; mostra o erro (ou a falta de permissão) e devolve false.
 */
export async function salvarEmpresa(empresaId, dados) {
  const { data, error } = await supabase.from('empresas').update(dados).eq('id', empresaId).select('id');
  if (avisarErro(error)) return false;
  if (!data?.length) {
    toast('Nada foi salvo: só o administrador altera as configurações da empresa.', 'aviso', 6000);
    return false;
  }
  return true;
}
