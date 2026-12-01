/**
 * supabase-client.js
 * Configuração única da conexão com o Supabase.
 *
 * Onde encontrar os valores: Supabase Dashboard → Project Settings → API
 *   • Project URL          → SUPABASE_URL
 *   • Publishable key (sb_publishable_…) ou anon key → SUPABASE_ANON_KEY
 *
 * A chave "anon" é PÚBLICA por design: a segurança real vem das políticas RLS
 * definidas em sql/schema.sql. NUNCA coloque a chave service_role no front-end.
 */
// Versão fixa: uma atualização da biblioteca nunca muda o comportamento sem você saber
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2/+esm';

export const SUPABASE_URL = 'https://lcrypjoyqcjriplgoawh.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_tFB5o_WKkXIWxGG--JxqZA_krfVrOE3';

/** Nome exibido na interface (troque pela sua marca). */
export const NOME_PRODUTO = 'LigaZap';

export function estaConfigurado() {
  return !SUPABASE_URL.includes('SEU-PROJETO') && !SUPABASE_ANON_KEY.startsWith('SUA_');
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
  realtime: {
    params: { eventsPerSecond: 20 },
  },
});
