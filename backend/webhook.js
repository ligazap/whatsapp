/**
 * backend/webhook.js
 * Webhook do WhatsApp Business Cloud API (Meta) ↔ Supabase.
 *
 * Esta única função trata três tipos de requisição:
 *
 *   1. GET  — verificação do webhook pela Meta (hub.challenge)
 *   2. POST da Meta (object = "whatsapp_business_account")
 *        • mensagens recebidas → cria/atualiza contato, abre ticket e grava a mensagem
 *        • status (sent/delivered/read/failed) → atualiza mensagens.status_leitura
 *   3. POST do Supabase Database Webhook (INSERT em public.mensagens)
 *        • mensagem de atendente com status "pendente" → envia pela Cloud API
 *
 * O núcleo (processarRequisicao) não depende de framework. Adaptadores:
 *   • Vercel  → export default (este arquivo) + backend/api/webhook.js
 *   • Render / VPS → backend/server.js (Fastify)
 *
 * Variáveis de ambiente: ver backend/.env.example
 */
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const GRAPH_API_VERSION = process.env.GRAPH_API_VERSION || 'v21.0';

let clienteSupabase = null;
function db() {
  if (!clienteSupabase) {
    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('Defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY nas variáveis de ambiente.');
    }
    // service_role ignora RLS: use SOMENTE no servidor
    clienteSupabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return clienteSupabase;
}

// ===========================================================================
// Núcleo independente de framework
// ===========================================================================
/**
 * @param {{ method: string, query?: object, headers?: object, rawBody?: string }} req
 * @returns {Promise<{ status: number, body: string | object }>}
 */
export async function processarRequisicao({ method, query = {}, headers = {}, rawBody = '' }) {
  if (method === 'GET') return verificarWebhook(query);
  if (method !== 'POST') return { status: 405, body: 'Method Not Allowed' };

  let corpo;
  try {
    corpo = JSON.parse(rawBody || '{}');
  } catch {
    return { status: 400, body: 'JSON inválido' };
  }

  // --- Eventos da Meta ---------------------------------------------------
  if (corpo.object === 'whatsapp_business_account') {
    if (!assinaturaMetaValida(rawBody, headers['x-hub-signature-256'])) {
      return { status: 401, body: 'Assinatura inválida' };
    }
    try {
      await processarEventoMeta(corpo);
      return { status: 200, body: 'EVENT_RECEIVED' };
    } catch (e) {
      // 500 faz a Meta reenviar; a deduplicação por wa_message_id evita duplicatas
      console.error('[meta] erro ao processar evento:', e);
      return { status: 500, body: 'Erro interno' };
    }
  }

  // --- Database Webhook do Supabase (envio de mensagens) -----------------
  if (corpo.table === 'mensagens' && corpo.type === 'INSERT') {
    if (!segredoIgual(headers['x-webhook-secret'], process.env.SUPABASE_WEBHOOK_SECRET)) {
      return { status: 401, body: 'Segredo inválido' };
    }
    try {
      const resultado = await enviarMensagemSaida(corpo.record);
      return { status: 200, body: resultado };
    } catch (e) {
      console.error('[saida] erro:', e);
      return { status: 500, body: { ok: false, erro: e.message } };
    }
  }

  return { status: 400, body: 'Evento não reconhecido' };
}

// ===========================================================================
// Segurança
// ===========================================================================
function verificarWebhook(query) {
  const modo = query['hub.mode'];
  const token = query['hub.verify_token'];
  const desafio = query['hub.challenge'];
  if (modo === 'subscribe' && segredoIgual(token, process.env.META_VERIFY_TOKEN)) {
    return { status: 200, body: String(desafio ?? '') };
  }
  return { status: 403, body: 'Token de verificação inválido' };
}

/** Comparação em tempo constante (evita timing attacks). */
function segredoIgual(recebido, esperado) {
  if (!recebido || !esperado) return false;
  const a = Buffer.from(String(recebido));
  const b = Buffer.from(String(esperado));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Valida o cabeçalho X-Hub-Signature-256 com o App Secret da Meta.
 * Sem META_APP_SECRET, RECUSA tudo — a menos que META_PERMITIR_SEM_ASSINATURA=1
 * (somente para testes locais; nunca em produção).
 */
function assinaturaMetaValida(rawBody, assinatura) {
  const segredo = process.env.META_APP_SECRET;
  if (!segredo) {
    if (process.env.META_PERMITIR_SEM_ASSINATURA === '1') {
      console.warn('[meta] META_APP_SECRET ausente: assinatura NÃO verificada (modo de teste).');
      return true;
    }
    console.error('[meta] META_APP_SECRET não definido: evento recusado.');
    return false;
  }
  const esperada = 'sha256=' + crypto.createHmac('sha256', segredo).update(rawBody, 'utf8').digest('hex');
  return segredoIgual(assinatura, esperada);
}

// ===========================================================================
// Entrada: Meta → Supabase
// ===========================================================================
async function processarEventoMeta(corpo) {
  for (const entry of corpo.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages') continue;
      const valor = change.value ?? {};

      const canal = await buscarCanal(valor.metadata?.phone_number_id);
      if (!canal) {
        console.warn('[meta] phone_number_id sem canal cadastrado:', valor.metadata?.phone_number_id);
        continue;
      }

      const nomesPerfil = Object.fromEntries((valor.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));

      for (const msg of valor.messages ?? []) {
        await registrarMensagemEntrada(canal, msg, nomesPerfil[msg.from]);
      }
      for (const st of valor.statuses ?? []) {
        await atualizarStatusEnvio(st);
      }
    }
  }
}

async function buscarCanal(phoneNumberId) {
  if (!phoneNumberId) return null;
  const { data, error } = await db()
    .from('canais').select('id, empresa_id, nome, status')
    .eq('phone_number_id_meta', phoneNumberId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function registrarMensagemEntrada(canal, msg, nomePerfil) {
  if (msg.type === 'reaction' && !msg.reaction?.emoji) return; // reação removida

  const { ddi, numero } = separarTelefone(msg.from);
  const contato = await obterOuCriarContato(canal.empresa_id, ddi, numero, nomePerfil);
  const atendimentoId = await obterOuCriarAtendimento(canal.empresa_id, contato.id, canal.id);

  // empresa_id da mensagem é preenchido pelo trigger a partir do atendimento
  const { error } = await db().from('mensagens').insert({
    atendimento_id: atendimentoId,
    remetente_tipo: 'cliente',
    remetente_nome: contato.nome,
    conteudo: extrairConteudo(msg),
    tipo: msg.type ?? 'text',
    status_leitura: 'entregue',
    wa_message_id: msg.id,
    enviado_em: msg.timestamp ? new Date(Number(msg.timestamp) * 1000).toISOString() : new Date().toISOString(),
  });
  // 23505 = mensagem já registrada (reentrega da Meta)
  if (error && error.code !== '23505') throw error;
}

// DDIs mais comuns, do mais longo para o mais curto (para casar o prefixo certo)
const DDIS_CONHECIDOS = [
  '351', '352', '353', '354', '355', '356', '357', '358', '359', '370', '371', '372', '373', '380', '385', '386',
  '420', '421', '502', '503', '504', '505', '506', '507', '591', '593', '595', '598', '238', '239', '244', '245',
  '258', '971', '972', '974', '966', '852', '886', '880',
  '55', '54', '56', '57', '58', '51', '52', '53', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43',
  '44', '45', '46', '47', '48', '49', '60', '61', '62', '63', '64', '65', '66', '81', '82', '84', '86', '90',
  '91', '92', '27', '20',
  '1', '7',
];

/**
 * Separa o wa_id ("5585988887777") em DDI + número nacional.
 * No Brasil, a Meta às vezes envia celulares SEM o nono dígito (558588887777);
 * normalizamos para 11 dígitos para não duplicar contatos.
 */
export function separarTelefone(waId) {
  const digitos = String(waId ?? '').replace(/\D/g, '');
  const ddi = DDIS_CONHECIDOS.find((d) => digitos.startsWith(d)) ?? digitos.slice(0, 2);
  let numero = digitos.slice(ddi.length);
  if (ddi === '55' && numero.length === 10 && /[6-9]/.test(numero[2])) {
    numero = `${numero.slice(0, 2)}9${numero.slice(2)}`;
  }
  return { ddi, numero };
}

async function obterOuCriarContato(empresaId, ddi, numero, nomePerfil) {
  // Variantes do número BR (com e sem nono dígito) para achar cadastros antigos
  const variantes = [numero];
  if (ddi === '55' && numero.length === 11 && numero[2] === '9') variantes.push(numero.slice(0, 2) + numero.slice(3));

  const buscar = async () => {
    const { data, error } = await db()
      .from('contatos').select('id, nome, numero_telefone')
      .eq('empresa_id', empresaId).eq('ddi', ddi).in('numero_telefone', variantes)
      .limit(1).maybeSingle();
    if (error) throw error;
    return data;
  };

  let contato = await buscar();
  if (contato) {
    // Contato criado pelo painel só com o telefone como nome → usa o nome do perfil do WhatsApp
    const nomeEhTelefone = /^\+?[\d\s()-]+$/.test(contato.nome);
    if (nomePerfil && nomeEhTelefone) {
      await db().from('contatos').update({ nome: nomePerfil }).eq('id', contato.id);
      contato.nome = nomePerfil;
    }
    return contato;
  }

  const { data, error } = await db()
    .from('contatos')
    .insert({ empresa_id: empresaId, nome: nomePerfil || `+${ddi} ${numero}`, ddi, numero_telefone: numero })
    .select('id, nome')
    .single();
  if (error?.code === '23505') return buscar(); // corrida entre duas mensagens simultâneas
  if (error) throw error;
  return data;
}

async function obterOuCriarAtendimento(empresaId, contatoId, canalId) {
  const buscarAberto = async () => {
    const { data, error } = await db()
      .from('atendimentos').select('id')
      .eq('contato_id', contatoId).eq('canal_id', canalId)
      .in('status', ['pendente', 'ativo'])
      .maybeSingle();
    if (error) throw error;
    return data;
  };

  const aberto = await buscarAberto();
  if (aberto) return aberto.id;

  // Novo ticket entra na fila geral (sem departamento) como "pendente"
  const { data, error } = await db()
    .from('atendimentos')
    .insert({ empresa_id: empresaId, contato_id: contatoId, canal_id: canalId, status: 'pendente' })
    .select('id')
    .single();
  if (error?.code === '23505') return (await buscarAberto()).id; // índice único: já foi criado
  if (error) throw error;
  return data.id;
}

/** Converte qualquer tipo de mensagem da Cloud API em texto legível para o painel. */
export function extrairConteudo(msg) {
  const legenda = (obj) => (obj?.caption ? `: ${obj.caption}` : '');
  switch (msg.type) {
    case 'text': return msg.text?.body ?? '';
    case 'image': return `📷 Imagem${legenda(msg.image)}`;
    case 'video': return `🎬 Vídeo${legenda(msg.video)}`;
    case 'audio': return msg.audio?.voice ? '🎤 Mensagem de voz' : '🎵 Áudio';
    case 'document': return `📄 Documento${msg.document?.filename ? `: ${msg.document.filename}` : ''}${legenda(msg.document)}`;
    case 'sticker': return '💟 Figurinha';
    case 'location': {
      const l = msg.location ?? {};
      return `📍 Localização${l.name ? `: ${l.name}` : ''} (${l.latitude}, ${l.longitude})`;
    }
    case 'contacts': return `👤 Contato compartilhado: ${msg.contacts?.[0]?.name?.formatted_name ?? ''}`.trim();
    case 'button': return msg.button?.text ?? '[Botão]';
    case 'interactive':
      return msg.interactive?.button_reply?.title
        ?? msg.interactive?.list_reply?.title
        ?? '[Resposta interativa]';
    case 'reaction': return `Reagiu com ${msg.reaction?.emoji}`;
    case 'unsupported': return '[Mensagem não suportada pela API]';
    default: return `[Mensagem do tipo "${msg.type}"]`;
  }
}

const MAPA_STATUS = { sent: 'enviada', delivered: 'entregue', read: 'lida', failed: 'erro' };

async function atualizarStatusEnvio(st) {
  const novo = MAPA_STATUS[st.status];
  if (!novo || !st.id) return;

  // Nunca "regride" o status (a Meta pode entregar eventos fora de ordem)
  const anteriores = {
    enviada: ['pendente', 'enviando'],
    entregue: ['pendente', 'enviando', 'enviada'],
    lida: ['pendente', 'enviando', 'enviada', 'entregue'],
    erro: ['pendente', 'enviando', 'enviada'],
  }[novo];

  const atualizacao = { status_leitura: novo };
  if (novo === 'erro') {
    const e = st.errors?.[0];
    atualizacao.erro_detalhe = e ? `${e.code} – ${e.title}${e.error_data?.details ? ` (${e.error_data.details})` : ''}` : 'Falha no envio';
  }

  const { error } = await db()
    .from('mensagens').update(atualizacao)
    .eq('wa_message_id', st.id)
    .in('status_leitura', anteriores);
  if (error) throw error;
}

// ===========================================================================
// Saída: Supabase → Meta
// ===========================================================================
async function enviarMensagemSaida(registro) {
  if (!registro?.id || registro.remetente_tipo !== 'atendente') {
    return { ok: true, ignorado: 'não é mensagem de atendente' };
  }

  // Reserva atômica: só quem trocar "pendente" → "enviando" envia.
  // Reentregas do Database Webhook (ou duas instâncias do backend) não duplicam o envio,
  // e o conteúdo enviado é o do banco, não o do payload.
  const { data: msg, error: erroReserva } = await db()
    .from('mensagens')
    .update({ status_leitura: 'enviando' })
    .eq('id', registro.id)
    .eq('status_leitura', 'pendente')
    .eq('remetente_tipo', 'atendente')
    .is('wa_message_id', null)
    .select('id, atendimento_id, conteudo')
    .maybeSingle();
  if (erroReserva) throw erroReserva;
  if (!msg) return { ok: true, ignorado: 'já processada' };

  const falhar = async (detalhe) => {
    await db().from('mensagens').update({ status_leitura: 'erro', erro_detalhe: detalhe }).eq('id', msg.id);
    return { ok: false, erro: detalhe };
  };

  try {
    const { data: at, error } = await db()
      .from('atendimentos')
      .select('id, canal_id, contato:contatos(ddi, numero_telefone), canal:canais(phone_number_id_meta, status)')
      .eq('id', msg.atendimento_id)
      .single();
    if (error) throw error;

    const { data: segredo, error: erroSegredo } = await db()
      .from('canais_segredos').select('token_meta').eq('canal_id', at.canal_id).maybeSingle();
    if (erroSegredo) throw erroSegredo;

    if (!at.canal?.phone_number_id_meta || !segredo?.token_meta) return falhar('Canal sem phone_number_id ou token configurado.');
    if (at.canal.status === 'inativo') return falhar('Canal inativo.');

    const resposta = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(at.canal.phone_number_id_meta)}/messages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${segredo.token_meta}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: `${at.contato.ddi}${at.contato.numero_telefone}`,
          type: 'text',
          text: { preview_url: true, body: msg.conteudo },
        }),
        signal: AbortSignal.timeout(15000),
      },
    );

    const json = await resposta.json().catch(() => ({}));
    if (!resposta.ok) {
      const e = json.error ?? {};
      // 131047 = fora da janela de 24h → é preciso usar template aprovado
      const dica = e.code === 131047 ? ' — fora da janela de 24h, use um template aprovado.' : '';
      return falhar(`${e.code ?? resposta.status} – ${e.message ?? 'Erro na Cloud API'}${dica}`);
    }

    const waId = json.messages?.[0]?.id;
    const { error: erroFinal } = await db().from('mensagens')
      .update({ status_leitura: 'enviada', wa_message_id: waId, erro_detalhe: null })
      .eq('id', msg.id)
      .eq('status_leitura', 'enviando'); // não sobrescreve "entregue"/"lida" que já tenham chegado
    if (erroFinal) throw erroFinal;
    return { ok: true, wa_message_id: waId };
  } catch (e) {
    console.error('[saida] falha ao enviar:', e);
    return falhar(`Falha ao contatar a Meta: ${e.message ?? e}`);
  }
}

// ===========================================================================
// Adaptador Vercel (Serverless Function Node.js)
// ===========================================================================
async function lerCorpoBruto(req) {
  if (typeof req.rawBody === 'string') return req.rawBody;
  const partes = [];
  for await (const parte of req) partes.push(typeof parte === 'string' ? Buffer.from(parte) : parte);
  return Buffer.concat(partes).toString('utf8');
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const resultado = await processarRequisicao({
    method: req.method,
    query: Object.fromEntries(url.searchParams),
    headers: req.headers,
    rawBody: req.method === 'POST' ? await lerCorpoBruto(req) : '',
  });
  const texto = typeof resultado.body === 'string';
  res.statusCode = resultado.status;
  res.setHeader('Content-Type', texto ? 'text/plain; charset=utf-8' : 'application/json');
  res.end(texto ? resultado.body : JSON.stringify(resultado.body));
}

// Desliga o parser automático (precisamos do corpo bruto para validar a assinatura)
export const config = { api: { bodyParser: false } };
