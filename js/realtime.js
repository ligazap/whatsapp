/**
 * realtime.js
 * Escuta em tempo real (Supabase Realtime / WebSockets) das tabelas
 * atendimentos, mensagens e usuarios. O Supabase aplica as políticas RLS a
 * cada evento: cada atendente só recebe o que tem permissão de ver.
 */
import { supabase } from './supabase-client.js';

let canal = null;
let pararEscutaToken = null;

/**
 * @param {object} handlers
 * @param {(payload) => void} handlers.onAtendimento  INSERT/UPDATE/DELETE em atendimentos
 * @param {(payload) => void} handlers.onMensagem     INSERT/UPDATE em mensagens
 * @param {(payload) => void} handlers.onUsuario      UPDATE em usuarios (presença)
 * @param {(payload) => void} handlers.onSinal        mudança de dono/status de qualquer ticket da empresa
 * @param {string} handlers.empresaId                 filtra os sinais da empresa no servidor
 * @param {(status: string) => void} handlers.onStatus SUBSCRIBED | CHANNEL_ERROR | TIMED_OUT | CLOSED
 * @returns {() => void} função para encerrar a escuta
 */
export function iniciarRealtime({ onAtendimento, onMensagem, onUsuario, onSinal, onStatus, empresaId } = {}) {
  pararRealtime();

  canal = supabase
    .channel('caixa-de-entrada')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'atendimentos' },
      (payload) => onAtendimento?.(payload))
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'mensagens' },
      (payload) => onMensagem?.(payload))
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'mensagens' },
      (payload) => onMensagem?.(payload))
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'usuarios' },
      (payload) => onUsuario?.(payload))
    // Sinais chegam mesmo quando o ticket saiu da visão (ex.: outro atendente assumiu)
    .on('postgres_changes',
      { event: '*', schema: 'public', table: 'atendimentos_sinais', filter: `empresa_id=eq.${empresaId}` },
      (payload) => onSinal?.(payload))
    .subscribe((status, erro) => {
      if (erro) console.warn('[realtime]', status, erro);
      onStatus?.(status);
    });

  // Mantém o token do WebSocket atualizado após o refresh automático da sessão
  // (registrado uma única vez, mesmo que iniciarRealtime seja chamado de novo)
  if (!pararEscutaToken) {
    const { data } = supabase.auth.onAuthStateChange((evento, sessao) => {
      if (evento === 'TOKEN_REFRESHED' && sessao) supabase.realtime.setAuth(sessao.access_token);
    });
    pararEscutaToken = () => data.subscription.unsubscribe();
  }

  return pararRealtime;
}

export function pararRealtime() {
  if (canal) {
    supabase.removeChannel(canal);
    canal = null;
  }
}
