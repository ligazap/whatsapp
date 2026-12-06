/**
 * Mantém a pessoa onde estava ao atualizar a página e guarda os rascunhos das conversas.
 *
 * - Tela (módulo da barra lateral, conversa aberta, filtro da lista, seção das Configurações):
 *   sessionStorage, ou seja, vale só para esta aba e some ao fechá-la.
 * - Rascunhos: localStorage por usuário, por até 24 h, apagados ao sair do LigaZap (computador
 *   compartilhado não guarda texto de paciente depois do logout).
 * Tudo com try/catch: em janela anônima ou com o armazenamento bloqueado, o painel funciona igual.
 */
const CHAVE_TELA = 'ligazap.tela';
const CHAVE_RASCUNHOS = 'ligazap.rascunhos';
const VALIDADE_RASCUNHO_MS = 24 * 60 * 60 * 1000;
const MAX_RASCUNHOS = 50;
const MAX_TEXTO = 4096; // limite de texto da Meta
let encerrada = false; // depois do logout, nada mais é gravado (nem pelo pagehide)

export function lerTela() {
  try { return JSON.parse(sessionStorage.getItem(CHAVE_TELA) ?? 'null') ?? {}; } catch { return {}; }
}

export function salvarTela(tela) {
  if (encerrada) return;
  try { sessionStorage.setItem(CHAVE_TELA, JSON.stringify(tela)); } catch { /* sem armazenamento */ }
}

function lerTodos() {
  try {
    const dados = JSON.parse(localStorage.getItem(CHAVE_RASCUNHOS) ?? '{}');
    return dados && typeof dados === 'object' ? dados : {};
  } catch { return {}; }
}

function gravarTodos(dados) {
  try {
    if (Object.keys(dados).length) localStorage.setItem(CHAVE_RASCUNHOS, JSON.stringify(dados));
    else localStorage.removeItem(CHAVE_RASCUNHOS);
  } catch { /* sem armazenamento */ }
}

/** Rascunho da conversa (só do usuário que o escreveu e dentro da validade). */
export function lerRascunho(usuarioId, atendimentoId) {
  const r = lerTodos()[atendimentoId];
  if (!r || r.u !== usuarioId || typeof r.t !== 'string') return '';
  if (Date.now() - (r.em ?? 0) > VALIDADE_RASCUNHO_MS) { guardarRascunho(usuarioId, atendimentoId, ''); return ''; }
  return r.t;
}

/** Grava (ou apaga, com texto vazio) o rascunho; mantém só os mais recentes e descarta os vencidos. */
export function guardarRascunho(usuarioId, atendimentoId, texto) {
  if (encerrada || !usuarioId || !atendimentoId) return;
  const dados = lerTodos();
  const agora = Date.now();
  for (const [id, r] of Object.entries(dados)) {
    if (!r || agora - (r.em ?? 0) > VALIDADE_RASCUNHO_MS || r.u !== usuarioId) delete dados[id];
  }
  const t = String(texto ?? '');
  if (t.trim()) dados[atendimentoId] = { u: usuarioId, t: t.slice(0, MAX_TEXTO), em: agora };
  else delete dados[atendimentoId];
  const ids = Object.keys(dados).sort((a, b) => dados[b].em - dados[a].em);
  for (const id of ids.slice(MAX_RASCUNHOS)) delete dados[id];
  gravarTodos(dados);
}

/** Ao sair do LigaZap: nada de rascunho nem de tela guardada no navegador. */
export function limparSessaoTela() {
  encerrada = true;
  try { localStorage.removeItem(CHAVE_RASCUNHOS); } catch { /* sem armazenamento */ }
  try { sessionStorage.removeItem(CHAVE_TELA); } catch { /* sem armazenamento */ }
}
