/**
 * notificacoes.js
 * Notificações do navegador (área de trabalho), como no IZ.chat e no WhatsApp Web:
 * mensagem nova de paciente, alertas de pausa e lembretes de anotações.
 * Só aparecem com a permissão do navegador e a opção ligada em Configurações → Minhas preferências.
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

/** Situação da permissão do navegador: 'granted' | 'denied' | 'default' | 'indisponivel'. */
export const permissao = () => (suportado() ? Notification.permission : 'indisponivel');

/**
 * Mostra uma notificação. `tag` agrupa (a mais nova substitui a anterior da mesma conversa).
 * `forcar` = alerta de pausa ou lembrete: sai mesmo com a aba visível e mesmo com as notificações de
 * mensagens desligadas no menu (basta a permissão do navegador), e fica na tela até a pessoa clicar.
 * Vai pelo service worker quando ele existe: assim a notificação fica na central do Windows, aceita
 * "ficar na tela" (requireInteraction) e o clique abre ou foca o LigaZap mesmo se a aba foi fechada.
 */
export function notificar({ titulo, corpo = '', tag, aoClicar, forcar = false }) {
  if (!suportado() || Notification.permission !== 'granted') return;
  if (!forcar && (!ativas() || !document.hidden)) return;
  const opcoes = {
    body: corpo.slice(0, 180), tag, icon: 'img/ligazap-192.png', badge: 'img/ligazap-32.png', renotify: Boolean(tag),
    requireInteraction: forcar, silent: false, data: { url: 'dashboard.html' },
  };
  const direto = () => {
    try {
      const n = new Notification(titulo, opcoes);
      n.onclick = () => { window.focus(); aoClicar?.(); n.close(); };
    } catch { /* sem notificação neste navegador */ }
  };
  if (!forcar || !navigator.serviceWorker?.getRegistration) return direto();
  navigator.serviceWorker.getRegistration()
    .then((reg) => (reg ? reg.showNotification(titulo, opcoes) : direto()))
    .catch(direto);
}
