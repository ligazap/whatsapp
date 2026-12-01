/**
 * sw.js — service worker do LigaZap (fica na raiz do site para valer em todas as páginas).
 * Recebe os alertas de pausa enviados pelo backend (Web Push) e os mostra como notificação do sistema,
 * mesmo com o LigaZap fechado (basta o navegador estar aberto em segundo plano, o padrão no Windows).
 * A notificação fica na tela até a pessoa clicar e toca o som de notificação do sistema.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (ev) => ev.waitUntil(self.clients.claim()));

self.addEventListener('push', (ev) => {
  let dados = {};
  try { dados = ev.data ? ev.data.json() : {}; } catch { dados = { titulo: 'LigaZap', corpo: ev.data?.text() ?? '' }; }
  const titulo = dados.titulo || 'LigaZap';
  ev.waitUntil(self.registration.showNotification(titulo, {
    body: dados.corpo || '',
    tag: dados.tag || 'ligazap',
    renotify: true,
    requireInteraction: true, // fica na tela até clicar
    silent: false,
    vibrate: [300, 150, 300, 150, 600],
    icon: 'img/ligazap-192.png',
    badge: 'img/ligazap-32.png',
    data: { url: dados.url || 'dashboard.html' },
  }));
});

self.addEventListener('notificationclick', (ev) => {
  ev.notification.close();
  const alvo = new URL(ev.notification.data?.url || 'dashboard.html', self.registration.scope).href;
  ev.waitUntil((async () => {
    const abertas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const painel = abertas.find((c) => c.url.startsWith(new URL('dashboard.html', self.registration.scope).href));
    if (painel) return painel.focus();
    return self.clients.openWindow(alvo);
  })());
});
