/**
 * push.js
 * Lembretes com o LigaZap fechado (Web Push) e instalação como aplicativo. Os avisos de pausa são do alerta no computador.
 *   • ativar(): pede a permissão, registra o sw.js e inscreve este navegador (RPC salvar_inscricao_push);
 *   • o backend envia "Hora da sua pausa", "faltam 5 minutos" e "pausa estourada" no horário certo,
 *     e o sw.js mostra a notificação do sistema, que fica na tela até clicar;
 *   • instalar(): cria o atalho do LigaZap no computador (Chrome/Edge), como um programa.
 * A chave abaixo é a PÚBLICA do par VAPID (pode ficar no código); a privada fica só na Vercel.
 */
import { supabase } from './supabase-client.js';

export const VAPID_PUBLICA = 'BJPuJlwuPZtszmtqEiOq7AQh95_7EFQnNFEL1x3ZxqCL6Zlx7MEDR92EEOAzKhHbjd-RjVwRf-YcXa9N_DTqxnI';

export const suportado = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function chaveBinaria(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const bruto = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bruto, (c) => c.charCodeAt(0));
}

async function registro() {
  return (await navigator.serviceWorker.getRegistration()) ?? navigator.serviceWorker.register('sw.js');
}

/** Registra o service worker (sem pedir permissão): as notificações de pausa passam por ele. */
export function registrar() {
  if ('serviceWorker' in navigator) registro().catch(() => {});
}

/** Este navegador já recebe os alertas? */
export async function ativo() {
  if (!suportado() || Notification.permission !== 'granted') return false;
  const reg = await navigator.serviceWorker.getRegistration();
  return Boolean(await reg?.pushManager.getSubscription());
}

export async function ativar() {
  if (!suportado()) return { ok: false, motivo: 'Este navegador não recebe alertas com o site fechado. Use o Chrome ou o Edge no computador.' };
  const permissao = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permissao !== 'granted') return { ok: false, motivo: 'O navegador bloqueou as notificações. Libere no cadeado ao lado do endereço do site.' };
  const reg = await registro();
  await navigator.serviceWorker.ready;
  const inscricao = (await reg.pushManager.getSubscription())
    ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: chaveBinaria(VAPID_PUBLICA) });
  const json = inscricao.toJSON();
  const { error } = await supabase.rpc('salvar_inscricao_push', {
    p_endpoint: json.endpoint, p_p256dh: json.keys?.p256dh, p_auth: json.keys?.auth,
    p_agente: navigator.userAgentData?.brands?.map((b) => b.brand).filter((b) => !/Not/.test(b)).join(', ') || navigator.platform || null,
  });
  if (error) return { ok: false, motivo: error.message };
  return { ok: true };
}

export async function desativar() {
  const reg = await navigator.serviceWorker.getRegistration();
  const inscricao = await reg?.pushManager.getSubscription();
  if (inscricao) {
    await supabase.rpc('remover_inscricao_push', { p_endpoint: inscricao.endpoint });
    await inscricao.unsubscribe();
  }
  return { ok: true };
}

/** Mantém a inscrição deste navegador no banco (o navegador pode trocar o endpoint sozinho). */
export async function renovar() {
  if (await ativo()) await ativar().catch(() => {});
}

// ---------------------------------------------------------------- instalar como aplicativo
let pedidoInstalar = null;
export function prepararInstalacao(aoMudar) {
  window.addEventListener('beforeinstallprompt', (ev) => { ev.preventDefault(); pedidoInstalar = ev; aoMudar?.(true); });
  window.addEventListener('appinstalled', () => { pedidoInstalar = null; aoMudar?.(false); });
}
export const podeInstalar = () => Boolean(pedidoInstalar);
export async function instalar() {
  if (!pedidoInstalar) return false;
  pedidoInstalar.prompt();
  const { outcome } = await pedidoInstalar.userChoice;
  pedidoInstalar = null;
  return outcome === 'accepted';
}
