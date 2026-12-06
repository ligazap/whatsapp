/**
 * utils.js
 * Funções utilitárias compartilhadas: segurança (escape de HTML), formatação,
 * ícones SVG, toasts, modais e notificação sonora.
 */

// ---------------------------------------------------------------------------
// Ícones (traço 24x24, estilo "lucide")
// ---------------------------------------------------------------------------
const ICONES = {
  alerta: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  alarme: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2"/><path d="M5 3 2 6"/><path d="m22 6-3-3"/><path d="M6.38 18.7 4 21"/><path d="M17.64 18.67 20 21"/>',
  documento: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  sorriso: '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01"/><path d="M15 9h.01"/>',
  prancheta: '<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>',
  exclamacao: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  proibido: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
  repetir: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  cronometro: '<path d="M10 2h4"/><path d="m12 14 3-3"/><circle cx="12" cy="14" r="8"/>',
  chave: '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5"/>',
  usuario: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  bandeira: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
  check_circulo: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  localizacao: '<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>',
  musica: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  figurinha: '<path d="M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z"/><path d="M15 3v4a2 2 0 0 0 2 2h4"/><path d="M8 13h.01"/><path d="M16 13h.01"/><path d="M10 16s.8 1 2 1c1.3 0 2-1 2-1"/>',
  tela_cheia: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
  mensagem: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  usuarios: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  grafico: '<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
  ajustes: '<path d="M4 21v-7"/><path d="M4 10V3"/><path d="M12 21v-9"/><path d="M12 8V3"/><path d="M20 21v-5"/><path d="M20 12V3"/><path d="M1 14h6"/><path d="M9 8h6"/><path d="M17 16h6"/>',
  sair: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  mais: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  busca: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  enviar: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  fechar: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  voltar: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  ajuda: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  assumir: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="m16 11 2 2 4-4"/>',
  transferir: '<path d="m16 3 4 4-4 4"/><path d="M20 7H4"/><path d="m8 21-4-4 4-4"/><path d="M4 17h16"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  reabrir: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  caixa: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  telefone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
  modelo: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/>',
  moeda: '<circle cx="12" cy="12" r="10"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 18V6"/>',
  pulso: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  tv: '<rect width="20" height="15" x="2" y="7" rx="2"/><path d="m17 2-5 5-5-5"/>',
  tema: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  pausa: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  play: '<path d="m6 3 14 9-14 9V3z"/>',
  filtro: '<path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z"/>',
  historico: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  relogio: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  predio: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01M16 6h.01M12 6h.01M12 10h.01M12 14h.01M16 10h.01M16 14h.01M8 10h.01M8 14h.01"/>',
  robo: '<path d="M12 8V4H8"/><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  calendario: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  nota: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  lista: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>',
  whatsapp: '<path d="M3 21l1.65-3.8a9 9 0 1 1 3.4 2.9L3 21" /><path d="M9 10a.5.5 0 0 0 1 0V9a.5.5 0 0 0-1 0v1a5 5 0 0 0 5 5h1a.5.5 0 0 0 0-1h-1a.5.5 0 0 0 0 1" />',
  sino: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  computador: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  copiar: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  lapis: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  alfinete: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  etiqueta: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>',
  estrela: '<path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 21 12 17.27 5.82 21 7 14.14l-5-4.87 6.91-1.01z"/>',
  clipe: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  microfone: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/>',
  imagem: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
  arquivo: '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><path d="M14 2v6h6"/>',
  video: '<path d="m22 8-6 4 6 4V8Z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  cadeado: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
};

export function icone(nome, classe = 'w-5 h-5') {
  return `<svg class="${classe}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONES[nome] ?? ''}</svg>`;
}

/** Ícone pequeno no meio do texto (1 em, cor do texto): substitui os emojis coloridos da interface. */
export const ic = (nome, extra = '') => icone(nome, `ic${extra ? ` ${extra}` : ''}`);
export const temIcone = (nome) => Object.hasOwn(ICONES, nome);

// Rótulos automáticos de mídia gravados nas mensagens (dados): na tela, o emoji vira ícone de traço.
const ICONE_DO_ROTULO = { '📷': 'imagem', '🎤': 'microfone', '🎬': 'video', '🎵': 'musica', '💟': 'figurinha', '📄': 'documento', '📍': 'localizacao', '👤': 'usuario', '📎': 'clipe' };
/** Recebe texto JÁ escapado e troca o emoji inicial de rótulo de mídia por um ícone. */
export function comIconeDeMidia(htmlEscapado) {
  const m = /^(📷|🎤|🎬|🎵|💟|📄|📍|👤|📎)\uFE0F?\s?/u.exec(htmlEscapado);
  return m ? ic(ICONE_DO_ROTULO[m[1]]) + htmlEscapado.slice(m[0].length) : htmlEscapado;
}

/** Substitui todo elemento com [data-icone] pelo SVG correspondente. */
export function hidratarIcones(raiz = document) {
  raiz.querySelectorAll('[data-icone]').forEach((el) => {
    el.innerHTML = icone(el.dataset.icone, el.dataset.iconeClasse || 'w-5 h-5');
  });
}

// ---------------------------------------------------------------------------
// Segurança e texto
// ---------------------------------------------------------------------------
const MAPA_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Sempre use antes de injetar conteúdo do usuário/cliente via innerHTML. */
export function escaparHtml(texto = '') {
  return String(texto ?? '').replace(/[&<>"']/g, (c) => MAPA_ESCAPE[c]);
}

/** Conteúdo do avatar de um usuário: a foto (data URL salva no perfil) ou as iniciais. */
export function conteudoAvatar(nome, url) {
  return typeof url === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(url)
    ? `<img src="${url}" alt="" class="avatar-foto" draggable="false" />`
    : escaparHtml(iniciais(nome));
}

/**
 * Reduz uma foto para um quadrado de `lado` px (corte central) e devolve um data URL JPEG pequeno,
 * diminuindo a qualidade até caber em `maxChars` (o banco aceita até 60 mil caracteres).
 */
export async function fotoQuadrada(arquivo, lado = 160, maxChars = 55000) {
  if (!/^image\/(jpeg|png|webp)$/.test(arquivo?.type ?? '')) throw new Error('Escolha uma imagem JPG, PNG ou WebP.');
  if (arquivo.size > 10 * 1024 * 1024) throw new Error('A imagem passa de 10 MB.');
  const img = await createImageBitmap(arquivo);
  const tam = Math.min(img.width, img.height);
  const tela = Object.assign(document.createElement('canvas'), { width: lado, height: lado });
  const g = tela.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, (img.width - tam) / 2, (img.height - tam) / 2, tam, tam, 0, 0, lado, lado);
  img.close?.();
  for (const q of [0.86, 0.75, 0.62, 0.5]) {
    const url = tela.toDataURL('image/jpeg', q);
    if (url.length <= maxChars) return url;
  }
  throw new Error('Não foi possível reduzir esta imagem. Tente outra.');
}

export function iniciais(nome = '') {
  const partes = String(nome).trim().split(/\s+/).filter(Boolean);
  if (!partes.length) return '?';
  const primeira = partes[0][0] ?? '';
  const ultima = partes.length > 1 ? partes[partes.length - 1][0] : '';
  return (primeira + ultima).toUpperCase().replace(/[^\p{L}\p{N}]/gu, '') || '#';
}

/** Cor de avatar estável derivada do nome. */
export function corAvatar(texto = '') {
  let h = 0;
  for (const c of String(texto)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 42% 36%)`;
}

export function formatarTelefone(ddi = '', numero = '') {
  const n = String(numero ?? '');
  if (ddi === '55') {
    if (n.length === 11) return `+55 (${n.slice(0, 2)}) ${n.slice(2, 7)}-${n.slice(7)}`;
    if (n.length === 10) return `+55 (${n.slice(0, 2)}) ${n.slice(2, 6)}-${n.slice(6)}`;
  }
  return `+${ddi} ${n.replace(/(\d{3})(?=\d)/g, '$1 ')}`.trim();
}

// ---------------------------------------------------------------------------
// Datas
// ---------------------------------------------------------------------------
const mesmoDia = (a, b) => a.toDateString() === b.toDateString();
const ontemDe = (d) => { const o = new Date(d); o.setDate(o.getDate() - 1); return o; };

export function formatarHora(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

/** Horário compacto para a lista: "14:32", "Ontem" ou "21/11". */
export function formatarHoraLista(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const hoje = new Date();
  // Sempre com a hora, como no IZ.chat: "18:11", "Ontem 18:11", "28/11 18:11"
  if (mesmoDia(d, hoje)) return formatarHora(iso);
  if (mesmoDia(d, ontemDe(hoje))) return `Ontem ${formatarHora(iso)}`;
  return `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${formatarHora(iso)}`;
}

/** Separador de data no chat: "Hoje", "Ontem" ou "segunda-feira, 24 de novembro". */
export function formatarSeparador(iso) {
  const d = new Date(iso);
  const hoje = new Date();
  if (mesmoDia(d, hoje)) return 'Hoje';
  if (mesmoDia(d, ontemDe(hoje))) return 'Ontem';
  const opcoes = { weekday: 'long', day: '2-digit', month: 'long' };
  if (d.getFullYear() !== hoje.getFullYear()) opcoes.year = 'numeric';
  return d.toLocaleDateString('pt-BR', opcoes);
}

export function formatarDataHora(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

// ---------------------------------------------------------------------------
// Diversos
// ---------------------------------------------------------------------------
export function debounce(fn, ms = 300) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function toast(mensagem, tipo = 'info', duracao = 4000) {
  let container = document.getElementById('toasts');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toasts';
    document.body.appendChild(container);
  }
  const el = document.createElement('div');
  el.className = `toast toast-${tipo}`;
  el.setAttribute('role', tipo === 'erro' ? 'alert' : 'status');
  el.textContent = mensagem;
  container.appendChild(el);
  setTimeout(() => {
    el.classList.add('saindo');
    setTimeout(() => el.remove(), 250);
  }, duracao);
}

// ---------------------------------------------------------------------------
// Modais
// ---------------------------------------------------------------------------
export function abrirModal(el) {
  if (!el) return;
  el.classList.remove('hidden');
  requestAnimationFrame(() => el.classList.add('aberto'));
}

// ---------------------------------------------------------------------------
// Confirmação no estilo do WhatsApp Web (no lugar do confirm() do navegador)
// ---------------------------------------------------------------------------
const VERBOS = ['Apagar', 'Excluir', 'Remover', 'Revogar', 'Desativar', 'Suspender', 'Cancelar', 'Encerrar', 'Desvincular', 'Sair'];

/**
 * Pergunta e devolve true (confirmou) ou false. Uso: `if (!await confirmar('Apagar?')) return;`
 * O texto entra só por textContent. Esc ou clicar fora = cancelar; Enter = confirmar.
 * @param {string} texto  primeira linha vira o título quando há "\n\n" separando título e detalhes
 * @param {{ ok?: string, cancelar?: string, perigo?: boolean }} [opcoes]
 */
export function confirmar(texto, opcoes = {}) {
  const partes = String(texto).split(/\n\n/);
  const titulo = partes.length > 1 ? partes.shift() : '';
  const corpo = partes.join('\n\n');
  const verbo = VERBOS.find((v) => String(texto).startsWith(v) && v !== 'Cancelar');
  const ok = opcoes.ok ?? (String(texto).startsWith('Há alterações não salvas') ? 'Sair sem salvar' : verbo ?? 'OK');
  const perigo = opcoes.perigo ?? ['Apagar', 'Excluir', 'Remover', 'Revogar', 'Desativar', 'Suspender'].includes(verbo);
  return new Promise((resolver) => {
    const anterior = document.activeElement;
    const fundo = document.createElement('div');
    fundo.className = 'zap-confirmar';
    fundo.innerHTML = `
      <div class="zap-confirmar-caixa" role="alertdialog" aria-modal="true" aria-labelledby="zap-confirmar-titulo" aria-describedby="zap-confirmar-texto">
        <h2 id="zap-confirmar-titulo" class="zap-confirmar-titulo"></h2>
        <p id="zap-confirmar-texto" class="zap-confirmar-texto"></p>
        ${opcoes.campo ? '<input class="zap-confirmar-campo" autocomplete="off" />' : ''}
        <div class="zap-confirmar-botoes">
          <button type="button" class="zap-botao zap-botao-secundario" data-resposta="nao"></button>
          <button type="button" class="zap-botao ${perigo ? 'zap-botao-perigo' : 'zap-botao-primario'}" data-resposta="sim"></button>
        </div>
      </div>`;
    fundo.querySelector('.zap-confirmar-titulo').textContent = titulo;
    fundo.querySelector('.zap-confirmar-titulo').classList.toggle('hidden', !titulo);
    fundo.querySelector('.zap-confirmar-texto').textContent = corpo;
    fundo.querySelector('[data-resposta="nao"]').textContent = opcoes.cancelar ?? 'Cancelar';
    fundo.querySelector('[data-resposta="sim"]').textContent = ok;
    // Com campo (perguntar): devolve o texto digitado; "exigir" só libera o botão com a palavra certa
    const campo = fundo.querySelector('.zap-confirmar-campo');
    const botaoSim = fundo.querySelector('[data-resposta="sim"]');
    if (campo) {
      campo.value = opcoes.campo.valor ?? '';
      campo.placeholder = opcoes.campo.placeholder ?? '';
      campo.maxLength = opcoes.campo.max ?? 500;
      campo.setAttribute('aria-label', opcoes.campo.rotulo ?? titulo ?? 'Resposta');
      const liberar = () => { botaoSim.disabled = Boolean(opcoes.campo.exigir) && campo.value.trim().toUpperCase() !== opcoes.campo.exigir; };
      campo.addEventListener('input', liberar);
      liberar();
    }
    const fechar = (sim) => {
      const resposta = campo ? (sim ? campo.value : null) : sim;
      document.removeEventListener('keydown', teclas, true);
      fundo.classList.remove('aberto');
      setTimeout(() => fundo.remove(), 140);
      anterior?.focus?.();
      resolver(resposta);
    };
    const teclas = (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); fechar(false); }
      if (ev.key === 'Enter' && document.activeElement?.dataset?.resposta !== 'nao') {
        ev.preventDefault(); ev.stopPropagation();
        if (!botaoSim.disabled) fechar(true);
      }
      if (ev.key === 'Tab') { // mantém o foco dentro da caixa
        const bs = [...fundo.querySelectorAll('input, button:not(:disabled)')];
        const i = bs.indexOf(document.activeElement);
        ev.preventDefault();
        bs[(i + (ev.shiftKey ? -1 : 1) + bs.length) % bs.length].focus();
      }
    };
    fundo.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-resposta]');
      if (b && !b.disabled) fechar(b.dataset.resposta === 'sim');
      else if (ev.target === fundo) fechar(false);
    });
    document.addEventListener('keydown', teclas, true);
    document.body.appendChild(fundo);
    requestAnimationFrame(() => fundo.classList.add('aberto'));
    if (campo) { campo.focus(); campo.select(); } else botaoSim.focus();
  });
}

/**
 * Pergunta com campo de texto, no mesmo diálogo do confirmar (substitui o prompt() do navegador).
 * Devolve o texto digitado ou null se cancelar. `exigir` = palavra que libera o botão (ex.: ANONIMIZAR).
 */
export function perguntar(texto, { valor = '', placeholder = '', ok = 'Salvar', exigir = null, perigo = false, max = 500 } = {}) {
  return confirmar(texto, { ok, perigo, campo: { valor, placeholder, exigir, max } });
}

export function fecharModal(el) {
  if (!el) return;
  if (el.antesDeFechar) {
    // ex.: alterações não salvas. Pode responder na hora (true/false) ou depois de perguntar (Promise).
    const r = el.antesDeFechar();
    if (r === false) return;
    if (r instanceof Promise) { r.then((ok) => { if (ok) fecharDeVez(el); }); return; }
  }
  fecharDeVez(el);
}

function fecharDeVez(el) {
  el.classList.remove('aberto');
  setTimeout(() => el.classList.add('hidden'), 160);
}

/** Fecha modais por [data-fechar-modal], clique no fundo escuro ou tecla Esc. */
export function registrarModaisGlobais() {
  document.addEventListener('click', (ev) => {
    const botao = ev.target.closest('[data-fechar-modal]');
    if (botao) return fecharModal(botao.closest('.modal'));
    if (ev.target.classList?.contains('modal')) fecharModal(ev.target);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') document.querySelectorAll('.modal.aberto').forEach(fecharModal);
  });
}

// ---------------------------------------------------------------------------
// Notificação sonora (Web Audio, sem arquivos externos)
// ---------------------------------------------------------------------------
let audioCtx = null;
let ultimoSom = 0;

/**
 * Sons de alerta do LigaZap (próprios, gerados por síntese): cada tipo tem o seu, para a pessoa reconhecer
 * sem olhar a tela. pausa = sino em três notas; lembrete = marimba curta; aviso = bipes firmes (urgente).
 * Os mesmos arquivos vão dentro do LigaZap-Alerta-Pausa.exe. Sempre tocam: "Sons de mensagens" desligado em
 * Minhas preferências cala só o som das mensagens. Se o navegador bloquear o áudio (sem clique na página ainda),
 * cai num toque sintetizado parecido.
 */
const SONS = {
  pausa:    { arquivo: '../som/pausa.wav',    intervalo: 3500, notas: [[392, 0, 0.6], [523.25, 0.22, 0.6], [659.25, 0.44, 0.9]] },
  lembrete: { arquivo: '../som/lembrete.wav', intervalo: 2000, notas: [[880, 0, 0.35], [659.25, 0.16, 0.45], [880, 0.8, 0.35], [659.25, 0.96, 0.45]] },
  aviso:    { arquivo: '../som/aviso.wav',    intervalo: 1800, notas: [[880, 0, 0.11], [880, 0.16, 0.11], [1174.7, 0.32, 0.11], [880, 0.8, 0.11], [880, 0.96, 0.11], [1174.7, 1.12, 0.11]] },
};
const audios = {};
const ultimoAlerta = {};

/** Toca o som do tipo de alerta ('pausa' | 'lembrete' | 'aviso'). */
export function tocarAlerta(tipo = 'aviso') {
  const som = SONS[tipo] ?? SONS.aviso;
  const agora = Date.now();
  if (agora - (ultimoAlerta[tipo] ?? 0) < som.intervalo) return;
  ultimoAlerta[tipo] = agora;
  try {
    audios[tipo] ??= Object.assign(new Audio(new URL(som.arquivo, import.meta.url).href), { preload: 'auto', volume: 1 });
    audios[tipo].currentTime = 0;
    audios[tipo].play().catch(() => tocarSintetizado(som, tipo));
  } catch { tocarSintetizado(som, tipo); }
}

function tocarSintetizado(som, tipo) {
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audioCtx.currentTime;
    for (const [freq, inicio, dur] of som.notas) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = tipo === 'aviso' ? 'square' : 'triangle';
      osc.frequency.value = freq;
      const vol = tipo === 'aviso' ? 0.08 : 0.3;
      gain.gain.setValueAtTime(0.0001, t0 + inicio);
      gain.gain.exponentialRampToValueAtTime(vol, t0 + inicio + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + inicio + dur);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t0 + inicio);
      osc.stop(t0 + inicio + dur + 0.05);
    }
  } catch { /* navegador bloqueou áudio antes de interação: ignora */ }
}

export function tocarNotificacao() {
  try { if (localStorage.getItem('ligazap.som') === 'off') return; } catch { /* sem armazenamento */ }
  const agora = Date.now();
  if (agora - ultimoSom < 1500) return; // evita "metralhadora" de sons
  ultimoSom = agora;
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    const tocar = (freq, inicio, dur) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, audioCtx.currentTime + inicio);
      gain.gain.exponentialRampToValueAtTime(0.15, audioCtx.currentTime + inicio + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + inicio + dur);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(audioCtx.currentTime + inicio);
      osc.stop(audioCtx.currentTime + inicio + dur + 0.05);
    };
    tocar(880, 0, 0.12);
    tocar(1320, 0.12, 0.18);
  } catch { /* navegador bloqueou áudio antes de interação: ignora */ }
}
