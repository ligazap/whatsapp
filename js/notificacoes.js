/**
 * notificacoes.js
 * Notificações do navegador (área de trabalho), como no IZ.chat e no WhatsApp Web:
 * mensagem nova de paciente, alertas de pausa e lembretes de anotações.
 * Só aparecem com a permissão do navegador e a opção ligada no menu do atendente.
 */
const CHAVE = 'ligazap.notificacoes';

export const suportado = () => 'Notification' in window;

export function ativas() {
  if (!suportado() || Notification.permission !== 'granted') return false;
  try { return localStorage.getItem(CHAVE) !== 'off'; } catch { return true; }
}

/** Liga/desliga. Ao ligar pela primeira vez, pede a permissão do navegador. */
export async function alternar() {
  if (!suportado()) return { ok: false, motivo: 'Este navegador não mostra notificações.' };
  if (ativas()) {
    try { localStorage.setItem(CHAVE, 'off'); } catch { /* sem armazenamento */ }
    return { ok: true, ligadas: false };
  }
  const permissao = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permissao !== 'granted') {
    return { ok: false, motivo: 'O navegador bloqueou as notificações. Libere no cadeado ao lado do endereço do site.' };
  }
  try { localStorage.setItem(CHAVE, 'on'); } catch { /* sem armazenamento */ }
  return { ok: true, ligadas: true };
}

/**
 * Mostra uma notificação. `tag` agrupa (a mais nova substitui a anterior da mesma conversa).
 * `forcar` mostra mesmo com a aba visível (alertas de pausa e lembretes).
 */
export function notificar({ titulo, corpo = '', tag, aoClicar, forcar = false }) {
  if (!ativas() || (!forcar && !document.hidden)) return;
  try {
    const n = new Notification(titulo, { body: corpo.slice(0, 180), tag, icon: 'img/ligazap-192.png', badge: 'img/ligazap-32.png', renotify: Boolean(tag) });
    n.onclick = () => { window.focus(); aoClicar?.(); n.close(); };
  } catch { /* alguns navegadores só notificam via service worker */ }
}
