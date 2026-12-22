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
 *   3. POST do Supabase (trigger com pg_net, ver sql/integracao.sql) — INSERT em mensagens
 *        • mensagem de atendente com status "pendente" → envia pela Cloud API
 *   4. POST { "tipo": "varredura" } (pg_cron, a cada minuto)
 *   5. POST { "tipo": "sincronizar_modelos" } (pg_cron de hora em hora ou RPC do admin)
 *   6. POST ?empresa=<id> com X-LigaSystem-Signature — eventos do sistema do hospital (receberEventoAgenda)
 *        • copia os modelos de mensagem (templates) da Meta para modelos_mensagem
 *        • reenvia mensagens que ficaram "pendente" e encerra envios travados
 *
 * O núcleo (processarRequisicao) não depende de framework. Adaptadores:
 *   • Vercel  → export default (este arquivo) + backend/api/webhook.js
 *   • Render / VPS → backend/server.js (Fastify)
 *
 * Variáveis de ambiente: ver backend/.env.example
 */
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import webpush from 'web-push';
import { sincronizarIntegracoes, testarIntegracao } from './conector.js';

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

/** Permite injetar um cliente falso nos testes automatizados. */
export function definirClienteSupabase(cliente) {
  clienteSupabase = cliente;
}

// ===========================================================================
// Núcleo independente de framework
// ===========================================================================
/**
 * @param {{ method: string, query?: object, headers?: object, rawBody?: string }} req
 * @returns {Promise<{ status: number, body: string | object }>}
 */
export async function processarRequisicao(req) {
  const resultado = await tratarRequisicao(req);
  const { registro, ...resposta } = resultado;
  if (registro) await registrarChamada(registro.origem, resposta.status, registro.detalhe);
  return resposta;
}

/**
 * Diário de chamadas (tabela webhook_registros, só o backend acessa).
 * Mostra no banco se a Meta está chegando e por que algo foi recusado.
 * Nunca derruba a requisição: se o registro falhar, só avisa no console.
 */
async function registrarChamada(origem, httpStatus, detalhe) {
  try {
    const { error } = await db().from('webhook_registros')
      .insert({ origem, http_status: httpStatus, detalhe: detalhe ? String(detalhe).slice(0, 500) : null });
    if (error) console.warn('[registro] falhou:', error.message);
  } catch (e) {
    console.warn('[registro] falhou:', e.message);
  }
}

async function tratarRequisicao({ method, query = {}, headers = {}, rawBody = '' }) {
  if (method === 'GET') {
    const r = verificarWebhook(query);
    return { ...r, registro: { origem: 'meta-verificacao', detalhe: r.status === 200 ? 'verify token aceito' : 'verify token diferente do META_VERIFY_TOKEN' } };
  }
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
      return {
        status: 401, body: 'Assinatura inválida',
        registro: { origem: 'meta', detalhe: headers['x-hub-signature-256'] ? 'assinatura não confere: META_APP_SECRET diferente do App Secret do app' : 'sem cabeçalho X-Hub-Signature-256' },
      };
    }
    try {
      const resumo = await processarEventoMeta(corpo);
      return { status: 200, body: 'EVENT_RECEIVED', registro: { origem: 'meta', detalhe: resumo } };
    } catch (e) {
      // 500 faz a Meta reenviar; a deduplicação por wa_message_id evita duplicatas
      console.error('[meta] erro ao processar evento:', e);
      return { status: 500, body: 'Erro interno', registro: { origem: 'meta', detalhe: `erro: ${e.message}` } };
    }
  }

  // --- Database Webhook do Supabase (envio de mensagens) -----------------
  if (corpo.table === 'mensagens' && corpo.type === 'INSERT') {
    if (!segredoIgual(headers['x-webhook-secret'], process.env.SUPABASE_WEBHOOK_SECRET)) {
      return { status: 401, body: 'Segredo inválido', registro: { origem: 'banco-envio', detalhe: 'segredo diferente do SUPABASE_WEBHOOK_SECRET' } };
    }
    try {
      const resultado = await enviarMensagemSaida(corpo.record);
      return { status: 200, body: resultado, registro: { origem: 'banco-envio', detalhe: JSON.stringify(resultado) } };
    } catch (e) {
      console.error('[saida] erro:', e);
      return { status: 500, body: { ok: false, erro: e.message }, registro: { origem: 'banco-envio', detalhe: `erro: ${e.message}` } };
    }
  }

  // --- Varredura agendada (pg_cron) -------------------------------------
  if (corpo.tipo === 'varredura') {
    if (!segredoIgual(headers['x-webhook-secret'], process.env.SUPABASE_WEBHOOK_SECRET)) {
      return { status: 401, body: 'Segredo inválido', registro: { origem: 'varredura', detalhe: 'segredo diferente do SUPABASE_WEBHOOK_SECRET' } };
    }
    try {
      const r = await varrerMensagens();
      // Varredura roda a cada minuto: só registra quando fez alguma coisa
      const fezAlgo = Object.values(r).some((n) => n > 0);
      return { status: 200, body: { ok: true, ...r }, registro: fezAlgo ? { origem: 'varredura', detalhe: JSON.stringify(r) } : null };
    } catch (e) {
      console.error('[varredura] erro:', e);
      return { status: 500, body: { ok: false, erro: e.message }, registro: { origem: 'varredura', detalhe: `erro: ${e.message}` } };
    }
  }

  // --- Reação, ticks azuis e "digitando…" pedidos pelo painel -------------
  if (['reacao', 'lido', 'digitando'].includes(corpo.tipo)) {
    if (!segredoIgual(headers['x-webhook-secret'], process.env.SUPABASE_WEBHOOK_SECRET)) {
      return { status: 401, body: 'Segredo inválido', registro: { origem: 'banco-acao', detalhe: 'segredo diferente do SUPABASE_WEBHOOK_SECRET' } };
    }
    try {
      const r = await executarAcaoWhatsapp(corpo);
      // "lido" e "digitando" são frequentes: só vão para o diário quando falham
      return { status: 200, body: r, registro: (r.ok && corpo.tipo !== 'reacao') ? null : { origem: 'banco-acao', detalhe: `${corpo.tipo}: ${JSON.stringify(r)}` } };
    } catch (e) {
      console.error('[acao] erro:', e);
      return { status: 500, body: { ok: false, erro: e.message }, registro: { origem: 'banco-acao', detalhe: `${corpo.tipo}: erro: ${e.message}` } };
    }
  }

  // --- Sincronização dos modelos de mensagem ------------------------------
  if (corpo.tipo === 'sincronizar_modelos') {
    if (!segredoIgual(headers['x-webhook-secret'], process.env.SUPABASE_WEBHOOK_SECRET)) {
      return { status: 401, body: 'Segredo inválido', registro: { origem: 'modelos', detalhe: 'segredo diferente do SUPABASE_WEBHOOK_SECRET' } };
    }
    try {
      const r = await sincronizarModelos({ empresaId: corpo.empresa_id });
      return { status: 200, body: { ok: true, ...r }, registro: { origem: 'modelos', detalhe: JSON.stringify(r) } };
    } catch (e) {
      console.error('[modelos] erro:', e);
      return { status: 500, body: { ok: false, erro: e.message }, registro: { origem: 'modelos', detalhe: `erro: ${e.message}` } };
    }
  }

  // --- Alertas de pausa por Web Push (pg_cron, quando há aviso pendente) ----------
  if (corpo.tipo === 'push_pausas') {
    if (!segredoIgual(headers['x-webhook-secret'], process.env.SUPABASE_WEBHOOK_SECRET)) {
      return { status: 401, body: 'Segredo inválido', registro: { origem: 'push', detalhe: 'segredo diferente do SUPABASE_WEBHOOK_SECRET' } };
    }
    try {
      const r = await enviarAlertasPausa();
      return { status: 200, body: r, registro: r.enviados || r.erros.length ? { origem: 'push', detalhe: JSON.stringify(r) } : null };
    } catch (e) {
      console.error('[push] erro:', e);
      return { status: 500, body: { ok: false, erro: e.message }, registro: { origem: 'push', detalhe: `erro: ${e.message}` } };
    }
  }

  // --- Testar conexão do canal e criar modelo (pedidos do painel) ---------------
  if (corpo.tipo === 'verificar_canal' || corpo.tipo === 'criar_modelo' || corpo.tipo === 'perfil_canal') {
    if (!segredoIgual(headers['x-webhook-secret'], process.env.SUPABASE_WEBHOOK_SECRET)) {
      return { status: 401, body: 'Segredo inválido', registro: { origem: 'modelos', detalhe: 'segredo diferente do SUPABASE_WEBHOOK_SECRET' } };
    }
    try {
      const r = corpo.tipo === 'verificar_canal' ? await verificarCanal(corpo.canal_id)
        : corpo.tipo === 'perfil_canal' ? await perfilDoCanal(corpo.canal_id, corpo.pedido_id)
          : await criarModeloNaMeta(corpo.pedido_id);
      return { status: 200, body: r, registro: { origem: 'modelos', detalhe: `${corpo.tipo}: ${JSON.stringify(r)}` } };
    } catch (e) {
      console.error(`[${corpo.tipo}] erro:`, e);
      return { status: 500, body: { ok: false, erro: e.message }, registro: { origem: 'modelos', detalhe: `${corpo.tipo}: erro: ${e.message}` } };
    }
  }

  // --- Conector de API do sistema de agenda (pg_cron e botões do painel) ---------
  if (corpo.tipo === 'integracoes' || corpo.tipo === 'integracao_testar') {
    if (!segredoIgual(headers['x-webhook-secret'], process.env.SUPABASE_WEBHOOK_SECRET)) {
      return { status: 401, body: 'Segredo inválido', registro: { origem: 'integracao', detalhe: 'segredo diferente do SUPABASE_WEBHOOK_SECRET' } };
    }
    try {
      if (corpo.tipo === 'integracao_testar') {
        const r = await testarIntegracao(db(), corpo.empresa_id, corpo.operacao);
        return { status: 200, body: { ok: r.ok }, registro: null };
      }
      const r = await sincronizarIntegracoes(db(), { empresaId: corpo.empresa_id ?? null });
      const comErro = r.filter((x) => x.erros);
      return { status: 200, body: { ok: true, integracoes: r.length }, registro: comErro.length ? { origem: 'integracao', detalhe: `${comErro.length} integração(ões) com erro (ver Configurações → Integração)` } : null };
    } catch (e) {
      console.error('[integracao] erro:', e);
      return { status: 500, body: { ok: false, erro: e.message }, registro: { origem: 'integracao', detalhe: `erro: ${e.message}`.slice(0, 300) } };
    }
  }

  // --- Eventos do sistema do hospital (webhook assinado, ver docs/INTEGRACAO-AGENDA.md seção 4B) ---------
  if (headers['x-ligasystem-signature'] !== undefined) {
    const r = await receberEventoAgenda({ query, headers, rawBody, corpo });
    return { status: r.status, body: r.body, registro: { origem: 'agenda-eventos', detalhe: r.detalhe } };
  }

  return { status: 400, body: 'Evento não reconhecido', registro: { origem: 'desconhecida', detalhe: rawBody.slice(0, 200) } };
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
// Eventos do sistema do hospital (LigaSystem e compatíveis)
// ===========================================================================
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOLERANCIA_ASSINATURA_S = 300;

/** X-LigaSystem-Signature: t=<unix>,v1=HMAC_SHA256(segredo, t + "." + corpo) em hex; no máximo 5 min de diferença. */
export function assinaturaAgendaValida(rawBody, cabecalho, segredo, agora = Date.now()) {
  if (!segredo || typeof cabecalho !== 'string') return false;
  const partes = Object.fromEntries(cabecalho.split(',').map((p) => p.trim().split('=')).filter((p) => p.length === 2));
  const t = Number(partes.t);
  if (!/^\d{9,11}$/.test(partes.t ?? '') || !/^[0-9a-f]{64}$/.test(partes.v1 ?? '')) return false;
  if (Math.abs(agora / 1000 - t) > TOLERANCIA_ASSINATURA_S) return false;
  const esperada = crypto.createHmac('sha256', segredo).update(`${partes.t}.${rawBody}`, 'utf8').digest('hex');
  return segredoIgual(partes.v1, esperada);
}

/** Só o que o banco precisa guardar: no lembrete do dia, o id do agendamento lá, o protocolo e o início (nada do paciente). */
// Ofertas de vaga do sistema do hospital: a conversa passa a esperar "1" ou "2" (fn_processar_oferta)
const OFERTAS = {
  'waitlist.slot_offered': (d) => ({ tipo: 'lista_espera', id: d.oferta_id, responder_ate: d.responder_ate }),
  'appointment.earlier_slot_offered': (d) => ({ tipo: 'antecipacao', id: d.oferta_id, responder_ate: d.responder_ate }),
  // a vaga do sobreaviso vale até o horário dela; o slot_token vai junto para marcar
  'standby.slot_available': (d) => ({ tipo: 'sobreaviso', id: d.sobreaviso_id, responder_ate: d.vaga?.inicio, slot_token: d.slot_token }),
};

// Avisos que pedem resposta livre: a próxima mensagem do paciente vai para a equipe com este resumo (fn_processar_aviso_agenda).
// O resumo leva só o assunto (procedimento, prazo, assunto do pedido), nunca nome ou telefone do paciente.
const diaBR = (d) => (/^\d{4}-\d{2}-\d{2}/.test(String(d ?? '')) ? String(d).slice(0, 10).split('-').reverse().join('/') : null);
const ASSUNTO_LIGACAO = { agendamento: 'agendamento', resultado: 'resultado de exame', financeiro: 'financeiro', documentos: 'documentos', outro: 'outro assunto' };
const AVISOS = {
  'discharge.followup_needed': (d) => ({ tipo: 'retorno_pos_alta', id: d.retorno_id,
    resumo: `Retorno pós-alta: marcar ${d.procedimento ?? 'a consulta de retorno'}${diaBR(d.prazo) ? ` até ${diaBR(d.prazo)}` : ''} (aba Retorno pós-alta do sistema do hospital).` }),
  'callback.unreachable': (d) => ({ tipo: 'ligacao_sem_sucesso', id: d.pedido_id,
    resumo: `Pedido de ligação (${ASSUNTO_LIGACAO[d.assunto] ?? 'outro assunto'}): ${d.tentativas ?? 3} tentativas sem sucesso; o hospital pediu para o paciente responder por escrito.` }),
  // a resposta à falta também vai para a busca ativa do hospital (operação pedidoConversa)
  'appointment.no_show': (d) => ({ tipo: 'falta', id: d.id,
    resumo: `Falta: ${d.procedimento?.nome ?? 'atendimento'}${d.inicio_local ? ` em ${d.inicio_local}` : ''}${d.protocolo ? ` (protocolo ${d.protocolo})` : ''}. Combine a remarcação com o paciente (aba Faltosos do sistema do hospital).` }),
  'appointment.companion_reminder': (d) => ({ tipo: 'acompanhante', id: d.id,
    resumo: `Acompanhante obrigatório: ${d.procedimento ?? 'procedimento'}${d.inicio_local ? ` em ${d.inicio_local}` : ''}, acompanhante de ${d.acompanhante?.idade_minima ?? 18} anos ou mais${d.acompanhante?.motivo ? ` (${d.acompanhante.motivo})` : ''}. Registre o acompanhante no sistema do hospital (aba Acompanhante).` }),
  // Convites que pedem "responda esta mensagem": a resposta vai à equipe com o assunto e, com a operação pedidoConversa,
  // fica na aba Respostas do WhatsApp do sistema do hospital. Rastreamento e reativação não têm id: vale o do evento.
  'screening.invitation': (d) => ({ tipo: 'rastreamento', id: null, idDoEvento: true,
    resumo: `Convite do rastreamento: ${d.rastreamento?.exame ?? 'exame preventivo'}${d.rastreamento?.programa ? ` (${d.rastreamento.programa})` : ''}. Combine o agendamento com o paciente (aba Rastreamento do sistema do hospital).` }),
  'patient.reactivation': (d) => ({ tipo: 'reativacao', id: null, idDoEvento: true,
    resumo: `Convite de retorno${d.especialidade ? ` (${d.especialidade})` : ''}: o paciente não vem há algum tempo. Combine o agendamento (aba Reativação de pacientes do sistema do hospital).` }),
  'task_force.invitation': (d) => ({ tipo: 'mutirao', id: d.waitlist_id ?? null,
    resumo: `Convite do mutirão de ${d.mutirao?.procedimento ?? 'atendimento'}${diaBR(d.mutirao?.data) ? ` em ${diaBR(d.mutirao.data)}` : ''}: confirme a vaga com o paciente (aba Mutirão do sistema do hospital).` }),
  'lab.critical_followup': (d) => ({ tipo: 'valor_critico', id: d.pendencia_id ?? null,
    resumo: `Consulta pelo resultado do exame: marcar ${d.procedimento ?? 'a consulta'}${diaBR(d.prazo) ? ` até ${diaBR(d.prazo)}` : ''} (aba Consulta por valor crítico do sistema do hospital).` }),
  'fit_in_request.declined': (d) => ({ tipo: 'encaixe_recusado', id: d.pedido?.codigo ?? null,
    resumo: `Encaixe recusado${d.pedido?.codigo ? ` (pedido ${d.pedido.codigo})` : ''}: ofereça outro horário${d.pedido?.procedimento ? ` de ${d.pedido.procedimento}` : ''} ou a lista de espera (aba Pedidos de encaixe do sistema do hospital).` }),
  'report.ready': (d) => ({ tipo: 'laudo', id: d.agendamento_id ?? null,
    resumo: `Laudo pronto: ${d.procedimento ?? 'exame'}${d.protocolo ? ` (protocolo ${d.protocolo})` : ''}. Combine a retirada ou o envio com o paciente (aba Laudos do sistema do hospital).` }),
};

export function dadosDoEvento(tipo, dados, eventoId = null) {
  const t = (v, n) => (v == null ? null : String(v).slice(0, n));
  if (AVISOS[tipo] && dados && typeof dados === 'object') {
    const a = AVISOS[tipo](dados);
    const id = a.id ?? (a.idDoEvento ? eventoId : null);   // convite sem id próprio: vale o id do evento
    return id ? { tipo: a.tipo, id: t(id, 100), resumo: t(a.resumo, 500) } : null;
  }
  if (OFERTAS[tipo] && dados && typeof dados === 'object') {
    const o = OFERTAS[tipo](dados);
    if (!o.id) return null;
    return { tipo: o.tipo, id: t(o.id, 100), responder_ate: t(o.responder_ate, 40), slot_token: t(o.slot_token, 2000) };
  }
  if (tipo !== 'appointment.same_day_reminder' || !dados?.id) return null;
  return { id: t(dados.id, 100), protocolo: t(dados.protocolo, 40), inicio: t(dados.inicio, 40) };
}

/**
 * Evento do sistema do hospital com mensagem pronta (`data.mensagem_whatsapp`) para o paciente (`data.paciente.telefone`).
 * A empresa vem da URL (?empresa=<id>) e o segredo de cada empresa fica no Vault (RPC segredo_eventos_agenda).
 * O banco decide (RPC receber_evento_agenda): sai como mensagem automática só com a janela de 24 h aberta
 * (modo gratuito), nunca para quem saiu (opt-out), e o mesmo evento não sai duas vezes.
 * O diário guarda só o tipo e o resultado, nunca telefone ou texto.
 */
async function receberEventoAgenda({ query = {}, headers = {}, rawBody = '', corpo = {} }) {
  const empresa = String(query.empresa ?? '');
  if (!UUID.test(empresa)) return { status: 400, body: 'Empresa inválida', detalhe: 'sem ?empresa=<id> válido na URL' };
  const { data: segredo, error: e1 } = await db().rpc('segredo_eventos_agenda', { p_empresa_id: empresa });
  if (e1) return { status: 503, body: 'Indisponível', detalhe: `erro ao ler o segredo: ${e1.message}` };
  if (!segredo) return { status: 401, body: 'Eventos não configurados', detalhe: 'empresa sem segredo de eventos (Configurações → Integração da agenda)' };
  if (!assinaturaAgendaValida(rawBody, headers['x-ligasystem-signature'], segredo)) {
    return { status: 401, body: 'Assinatura inválida', detalhe: 'assinatura não confere ou fora do prazo de 5 min' };
  }
  const tipo = String(corpo.event_type ?? '');
  const eventoId = String(corpo.event_id ?? headers['x-ligasystem-event-id'] ?? '');
  if (!/^[a-z_]+\.[a-z_]+$/.test(tipo) || tipo.length > 60 || !eventoId || eventoId.length > 80) {
    return { status: 400, body: 'Evento inválido', detalhe: 'sem event_type ou event_id' };
  }
  const dados = corpo.data && typeof corpo.data === 'object' ? corpo.data : {};
  const telefone = dados.paciente?.telefone ?? dados.telefone ?? null;
  const mensagem = typeof dados.mensagem_whatsapp === 'string' ? dados.mensagem_whatsapp : null;
  const { data: resultado, error: e2 } = await db().rpc('receber_evento_agenda', {
    p_empresa_id: empresa, p_evento_id: eventoId, p_tipo: tipo, p_telefone: telefone ? String(telefone) : null, p_mensagem: mensagem,
    p_dados: dadosDoEvento(tipo, dados, eventoId),
  });
  // 500 faz o sistema do hospital tentar de novo; o banco deduplica pelo event_id
  if (e2) return { status: 500, body: 'Erro interno', detalhe: `${tipo}: erro: ${e2.message}`.slice(0, 300) };
  return { status: 200, body: { ok: true, resultado }, detalhe: `${tipo}: ${resultado}` };
}

// ===========================================================================
// Entrada: Meta → Supabase
// ===========================================================================
/** Processa o evento e devolve um resumo legível para o diário de chamadas. */
async function processarEventoMeta(corpo) {
  const resumo = [];
  for (const entry of corpo.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages') {
        // Avisos da conta (account_update, qualidade, modelos…) ficam guardados no diário
        resumo.push(`campo "${change.field}": ${JSON.stringify(change.value ?? {}).slice(0, 300)}`);
        continue;
      }
      const valor = change.value ?? {};
      const pnid = valor.metadata?.phone_number_id;

      const canal = await buscarCanal(pnid);
      if (!canal) {
        console.warn('[meta] phone_number_id sem canal cadastrado:', pnid);
        resumo.push(`phone_number_id ${pnid} sem canal cadastrado (descartado)`);
        continue;
      }
      resumo.push(`canal ${canal.nome}: ${(valor.messages ?? []).length} mensagem(ns), ${(valor.statuses ?? []).length} status`);

      const nomesPerfil = Object.fromEntries((valor.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));

      for (const msg of valor.messages ?? []) {
        await registrarMensagemEntrada(canal, msg, nomesPerfil[msg.from]);
      }
      for (const st of valor.statuses ?? []) {
        await atualizarStatusEnvio(st);
      }
    }
  }
  return resumo.join('; ') || 'evento sem alterações';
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
  // Reação do cliente: marca a mensagem reagida (emoji vazio = reação removida), sem criar mensagem nova
  if (msg.type === 'reaction') {
    if (!msg.reaction?.message_id) return;
    const { error } = await db().from('mensagens').update({ reacao_cliente: msg.reaction.emoji || null })
      .eq('wa_message_id', msg.reaction.message_id).eq('empresa_id', canal.empresa_id);
    if (error) throw error;
    return;
  }

  const { ddi, numero } = separarTelefone(msg.from);
  const contato = await obterOuCriarContato(canal.empresa_id, ddi, numero, nomePerfil);
  if (await registrarRespostaNps(canal, contato, msg)) return; // era a nota da pesquisa de satisfação
  const atendimentoId = await obterOuCriarAtendimento(canal.empresa_id, contato.id, canal.id);

  // Cliente respondeu citando uma mensagem: liga à mensagem citada, se for deste atendimento
  let respostaA = null;
  if (msg.context?.id) {
    const { data: citada } = await db().from('mensagens').select('id')
      .eq('wa_message_id', msg.context.id).eq('atendimento_id', atendimentoId).maybeSingle();
    respostaA = citada?.id ?? null;
  }

  // Foto, áudio, vídeo, documento ou figurinha: baixa da Meta e guarda no Storage
  const midia = TIPOS_MIDIA.includes(msg.type) ? await baixarMidiaRecebida(canal, msg, atendimentoId) : {};

  // empresa_id da mensagem é preenchido pelo trigger a partir do atendimento
  const { error } = await db().from('mensagens').insert({
    ...midia,
    resposta_a: respostaA,
    atendimento_id: atendimentoId,
    remetente_tipo: 'cliente',
    remetente_nome: contato.nome,
    conteudo: extrairConteudo(msg),
    dados: dadosEstruturados(msg),
    tipo: msg.type ?? 'text',
    status_leitura: 'entregue',
    wa_message_id: msg.id,
    enviado_em: msg.timestamp ? new Date(Number(msg.timestamp) * 1000).toISOString() : new Date().toISOString(),
  });
  // 23505 = mensagem já registrada (reentrega da Meta)
  if (error && error.code !== '23505') throw error;
}

/**
 * Pesquisa de satisfação (NPS): se há um atendimento encerrado aguardando nota (até 24 h) e o
 * cliente respondeu só um número de 0 a 10, grava a nota nele, agradece e NÃO abre conversa nova.
 * Qualquer outra resposta marca a pesquisa como ignorada e segue como conversa nova.
 */
async function registrarRespostaNps(canal, contato, msg) {
  const { data: at, error } = await db().from('atendimentos')
    .select('id, empresa_id')
    .eq('contato_id', contato.id).eq('canal_id', canal.id)
    .eq('status', 'encerrado').eq('nps_status', 'aguardando')
    .gt('nps_enviado_em', new Date(Date.now() - 24 * 3600_000).toISOString())
    .order('nps_enviado_em', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  if (!at) return false;

  const texto = (msg.text?.body ?? msg.interactive?.button_reply?.title ?? msg.button?.text ?? '').trim();
  const nota = /^(10|[0-9])$/.test(texto) ? Number(texto) : null;
  if (nota === null) {
    await db().from('atendimentos').update({ nps_status: 'ignorada' }).eq('id', at.id);
    return false;
  }

  const { error: erroMsg } = await db().from('mensagens').insert({
    atendimento_id: at.id, remetente_tipo: 'cliente', remetente_nome: contato.nome, conteudo: texto,
    tipo: msg.type ?? 'text', status_leitura: 'entregue', wa_message_id: msg.id,
    enviado_em: msg.timestamp ? new Date(Number(msg.timestamp) * 1000).toISOString() : new Date().toISOString(),
  });
  if (erroMsg?.code === '23505') return true; // reentrega da Meta
  if (erroMsg) throw erroMsg;
  await db().from('atendimentos')
    .update({ nps_status: 'respondida', nps_nota: nota, nps_respondida_em: new Date().toISOString() }).eq('id', at.id);

  const { data: emp } = await db().from('empresas').select('nps_agradecimento').eq('id', at.empresa_id).maybeSingle();
  if (emp?.nps_agradecimento) {
    await db().from('mensagens').insert({
      atendimento_id: at.id, remetente_tipo: 'atendente', remetente_nome: 'Automático',
      conteudo: emp.nps_agradecimento, status_leitura: 'pendente',
    });
  }
  return true;
}

// ---------------------------------------------------------------- mídias
const TIPOS_MIDIA = ['image', 'audio', 'video', 'document', 'sticker'];
const LIMITE_MIDIA = 16 * 1024 * 1024;
const DOMINIOS_MIDIA_META = ['fbsbx.com', 'facebook.com', 'fbcdn.net', 'whatsapp.net'];
function urlDaMeta(endereco) {
  try {
    const u = new URL(endereco);
    return u.protocol === 'https:' && DOMINIOS_MIDIA_META.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`));
  } catch { return false; }
}
const EXTENSOES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'video/mp4': 'mp4', 'video/3gpp': '3gp',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv',
};

async function tokenDoCanal(canalId) {
  // O token fica criptografado no Vault do Supabase; só o backend (service_role) executa esta função
  const { data, error } = await db().rpc('token_canal', { p_canal_id: canalId });
  if (error) throw error;
  return data ?? null;
}

/**
 * Baixa a mídia recebida (a Meta só entrega um ID) e guarda no bucket privado "midias".
 * Se algo falhar, a mensagem é gravada mesmo assim, só com a descrição em texto.
 */
async function baixarMidiaRecebida(canal, msg, atendimentoId) {
  const info = msg[msg.type] ?? {};
  try {
    const token = await tokenDoCanal(canal.id);
    if (!token || !info.id) return {};
    const auth = { Authorization: `Bearer ${token}` };
    const r1 = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(info.id)}`, { headers: auth, signal: AbortSignal.timeout(15000) });
    const meta = await r1.json().catch(() => ({}));
    if (!r1.ok || !meta.url) throw new Error(`metadados da mídia: ${meta.error?.message ?? r1.status}`);
    if (Number(meta.file_size) > LIMITE_MIDIA) throw new Error('arquivo maior que 16 MB');
    // O token só vai para endereços HTTPS da própria Meta
    if (!urlDaMeta(meta.url)) throw new Error('endereço da mídia fora dos domínios da Meta');
    const r2 = await fetch(meta.url, { headers: auth, signal: AbortSignal.timeout(30000) });
    if (!r2.ok) throw new Error(`download da mídia: ${r2.status}`);
    const corpo = Buffer.from(await r2.arrayBuffer());
    if (corpo.length > LIMITE_MIDIA) throw new Error('arquivo maior que 16 MB');
    const mime = String(meta.mime_type ?? info.mime_type ?? 'application/octet-stream').split(';')[0].trim();
    const ext = EXTENSOES[mime] ?? (info.filename?.split('.').pop() || 'bin');
    const caminho = `${canal.empresa_id}/${atendimentoId}/${String(msg.id).replace(/[^\w.-]/g, '_')}.${ext}`;
    const { error } = await db().storage.from('midias').upload(caminho, corpo, { contentType: mime, upsert: true });
    if (error) throw new Error(`upload no Storage: ${error.message}`);
    return { midia_caminho: caminho, midia_mime: mime, midia_nome: info.filename ?? null, midia_tamanho: corpo.length };
  } catch (e) {
    console.warn('[midia] não foi possível baixar:', e.message);
    return {};
  }
}

/** Legenda só quando o atendente escreveu uma (o rótulo padrão não vai para o cliente). */
/**
 * Assinatura "*Codinome:*" + quebra de linha, quando a empresa liga "assinar mensagens".
 * Não assina mensagens automáticas (saudação, fila, NPS) nem modelos (o texto é o aprovado pela Meta).
 */
async function assinaturaDe(msg) {
  if (!msg.remetente_usuario_id || msg.remetente_nome === 'Automático' || msg.modelo_id) return '';
  const { data: u } = await db().from('usuarios')
    .select('nome, codinome, empresa:empresas(assinar_mensagens)').eq('id', msg.remetente_usuario_id).maybeSingle();
  if (!u?.empresa?.assinar_mensagens) return '';
  const nome = (u.codinome || u.nome || '').trim();
  return nome ? `*${nome}:*\n` : '';
}

// ===========================================================================
// Ações pedidas pelo painel via banco: reação, ticks azuis e "digitando…"
// ===========================================================================
async function postarNaMeta(atendimentoId, corpoMeta) {
  const { data: at, error } = await db().from('atendimentos')
    .select('id, canal_id, lido_wa_id, contato:contatos(ddi, numero_telefone), canal:canais(phone_number_id_meta, status)')
    .eq('id', atendimentoId).single();
  if (error) throw error;
  const token = await tokenDoCanal(at.canal_id);
  if (!at.canal?.phone_number_id_meta || !token) return { ok: false, erro: 'Canal sem phone_number_id ou token configurado.' };
  const resposta = await fetch(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(at.canal.phone_number_id_meta)}/messages`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...corpoMeta(at) }),
      signal: AbortSignal.timeout(15000),
    },
  );
  const json = await resposta.json().catch(() => ({}));
  if (!resposta.ok) return { ok: false, erro: traduzirErroMeta(json.error?.code ?? resposta.status, json.error?.message) };
  return { ok: true, at };
}

async function ultimaDoCliente(atendimentoId) {
  const { data } = await db().from('mensagens').select('wa_message_id')
    .eq('atendimento_id', atendimentoId).eq('remetente_tipo', 'cliente')
    .order('enviado_em', { ascending: false }).limit(1).maybeSingle();
  return data?.wa_message_id ?? null;
}

export async function executarAcaoWhatsapp(corpo) {
  if (corpo.tipo === 'reacao') {
    const { data: m, error } = await db().from('mensagens')
      .select('id, atendimento_id, wa_message_id, reacao_equipe').eq('id', corpo.mensagem_id).single();
    if (error) throw error;
    if (!m.wa_message_id) return { ok: false, erro: 'Mensagem sem id do WhatsApp.' };
    const r = await postarNaMeta(m.atendimento_id, (at) => ({
      recipient_type: 'individual',
      to: `${at.contato.ddi}${at.contato.numero_telefone}`,
      type: 'reaction',
      reaction: { message_id: m.wa_message_id, emoji: m.reacao_equipe ?? '' }, // vazio = tirar a reação
    }));
    return r.ok ? { ok: true } : { ok: false, erro: r.erro };
  }

  // "lido" e "digitando": confirmam a leitura da última mensagem do cliente (e mostram "digitando…")
  const waId = await ultimaDoCliente(corpo.atendimento_id);
  if (!waId) return { ok: true, ignorado: 'sem mensagem do cliente' };
  if (corpo.tipo === 'lido') {
    const { data: at } = await db().from('atendimentos').select('lido_wa_id').eq('id', corpo.atendimento_id).single();
    if (at?.lido_wa_id === waId) return { ok: true, ignorado: 'já marcada como lida' };
  }
  const r = await postarNaMeta(corpo.atendimento_id, () => ({
    status: 'read',
    message_id: waId,
    ...(corpo.tipo === 'digitando' ? { typing_indicator: { type: 'text' } } : {}),
  }));
  if (!r.ok) return { ok: false, erro: r.erro };
  await db().from('atendimentos').update({ lido_wa_id: waId }).eq('id', corpo.atendimento_id);
  return { ok: true };
}

function legendaDe(msg) {
  const padrao = { image: '📷 Imagem', video: '🎬 Vídeo', audio: '🎤 Áudio', document: `📄 ${msg.midia_nome ?? 'Documento'}` }[msg.tipo];
  return msg.conteudo && msg.conteudo !== padrao ? msg.conteudo : undefined;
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

/**
 * Localização e contatos compartilhados: guarda os campos para o painel montar o cartão.
 * Toque em botão/lista (interactive) ou em botão de modelo (button): guarda o id/payload para o banco
 * entender a opção escolhida (resposta_id). O texto do botão fica em "conteudo".
 */
export function dadosEstruturados(msg) {
  if (msg.type === 'interactive') {
    const r = msg.interactive?.button_reply ?? msg.interactive?.list_reply;
    return r?.id ? { resposta_id: String(r.id).slice(0, 200), resposta_titulo: r.title ?? null } : null;
  }
  if (msg.type === 'button' && msg.button?.payload) {
    return { resposta_id: String(msg.button.payload).slice(0, 200), resposta_titulo: msg.button.text ?? null };
  }
  if (msg.type === 'location' && msg.location) {
    const { latitude, longitude, name, address } = msg.location;
    return { latitude, longitude, nome: name ?? null, endereco: address ?? null };
  }
  if (msg.type === 'contacts' && Array.isArray(msg.contacts)) {
    return {
      contatos: msg.contacts.slice(0, 10).map((c) => ({
        nome: c.name?.formatted_name ?? [c.name?.first_name, c.name?.last_name].filter(Boolean).join(' '),
        telefones: (c.phones ?? []).map((t) => ({ numero: t.phone ?? t.wa_id ?? '', wa_id: t.wa_id ?? null, tipo: t.type ?? null })),
        empresa: c.org?.company ?? null,
      })),
    };
  }
  return null;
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

/** Erros mais comuns da Cloud API, explicados em português para o atendente. */
const ERROS_META = {
  10: 'O token não tem permissão para este número. Confira os ativos do usuário do sistema na Meta.',
  100: 'Parâmetro inválido: confira o número do cliente e o Phone Number ID do canal.',
  190: 'Token da Meta expirado ou inválido. Gere um novo token para o canal.',
  200: 'O token não tem permissão para este número. Confira os ativos do usuário do sistema na Meta.',
  368: 'A conta foi bloqueada temporariamente pela Meta por violação de política.',
  130429: 'Limite de envios por segundo atingido. Tente novamente em instantes.',
  130472: 'O cliente faz parte de um experimento da Meta e não recebeu esta mensagem de marketing.',
  130497: 'A conta da empresa não pode enviar mensagens para clientes deste país.',
  131026: 'Mensagem não entregue: o número pode não ter WhatsApp, estar com o app desatualizado ou ter bloqueado a empresa.',
  131031: 'A conta do WhatsApp da empresa está bloqueada ou restrita pela Meta.',
  131042: 'Problema de pagamento na conta da Meta. Confira a forma de pagamento.',
  131047: 'Fora da janela de 24 h desde a última mensagem do cliente: envie um modelo aprovado.',
  131048: 'Limite de envios atingido por denúncias de spam. Aguarde antes de enviar de novo.',
  131049: 'A Meta não entregou esta mensagem de marketing para preservar a experiência do cliente.',
  131051: 'Tipo de mensagem não suportado pelo WhatsApp.',
  131056: 'Muitas mensagens para o mesmo cliente em pouco tempo. Aguarde um pouco.',
  132000: 'A quantidade de variáveis não confere com o modelo aprovado.',
  132001: 'O modelo não existe na Meta (ou não existe neste idioma). Sincronize os modelos.',
  132005: 'O texto do modelo com as variáveis ficou longo demais.',
  132007: 'O conteúdo do modelo viola a política da Meta.',
  132012: 'Formato das variáveis do modelo inválido.',
  132015: 'O modelo está pausado na Meta por baixa qualidade.',
  132016: 'O modelo foi desativado na Meta.',
  133010: 'O número da empresa não está registrado na Cloud API.',
};

export function traduzirErroMeta(codigo, mensagem) {
  const pt = ERROS_META[Number(codigo)];
  if (pt) return `${pt} (código ${codigo})`;
  return `${codigo ?? ''} – ${mensagem ?? 'Erro na Cloud API'}`.replace(/^ – /, '');
}

const ORDEM_STATUS = { enviada: 1, entregue: 2, lida: 3, erro: 4 };

async function atualizarStatusEnvio(st) {
  const novo = MAPA_STATUS[st.status];
  if (!novo || !st.id) return;

  const atualizacao = { status_leitura: novo };
  if (novo === 'erro') {
    const e = st.errors?.[0];
    atualizacao.erro_detalhe = e
      ? traduzirErroMeta(e.code, `${e.title}${e.error_data?.details ? ` (${e.error_data.details})` : ''}`)
      : 'Falha no envio';
  }

  await registrarHorarioStatus(st, novo);
  if (await aplicarStatus(st.id, novo, atualizacao)) return;

  // Nenhuma linha mudou. Ou o status é velho (já temos um mais novo) ou a mensagem
  // ainda não tem wa_message_id: a Meta mandou "sent" antes de gravarmos a resposta
  // do envio. Nesse caso guardamos o status para aplicar quando o envio terminar.
  const { data: existe, error } = await db()
    .from('mensagens').select('id').eq('wa_message_id', st.id).maybeSingle();
  if (error) throw error;
  if (existe) {
    await aplicarStatus(st.id, novo, atualizacao); // o envio pode ter terminado agora mesmo
    return;
  }
  const { error: erroOrfao } = await db().from('status_orfaos').upsert(
    { wa_message_id: st.id, status: novo, erro_detalhe: atualizacao.erro_detalhe ?? null },
    { onConflict: 'wa_message_id,status', ignoreDuplicates: true },
  );
  if (erroOrfao) throw erroOrfao;
}

/** Horários de entrega e leitura ("Dados da mensagem"): grava a primeira vez de cada um. */
async function registrarHorarioStatus(st, novo) {
  if (novo !== 'entregue' && novo !== 'lida') return;
  const quando = st.timestamp ? new Date(Number(st.timestamp) * 1000).toISOString() : new Date().toISOString();
  const colunas = novo === 'lida' ? ['entregue_em', 'lida_em'] : ['entregue_em']; // "lida" implica entregue
  for (const coluna of colunas) {
    const { error } = await db().from('mensagens').update({ [coluna]: quando })
      .eq('wa_message_id', st.id).is(coluna, null);
    if (error) throw error;
  }
}

/** Atualiza o status sem nunca "regredir" (a Meta pode entregar eventos fora de ordem). */
async function aplicarStatus(waMessageId, novo, atualizacao) {
  const anteriores = {
    enviada: ['pendente', 'enviando'],
    entregue: ['pendente', 'enviando', 'enviada'],
    lida: ['pendente', 'enviando', 'enviada', 'entregue'],
    erro: ['pendente', 'enviando', 'enviada'],
  }[novo];
  const { data, error } = await db()
    .from('mensagens').update(atualizacao)
    .eq('wa_message_id', waMessageId)
    .in('status_leitura', anteriores)
    .select('id');
  if (error) throw error;
  return data.length > 0;
}

/** Aplica, em ordem, os status que chegaram antes de o envio terminar. */
async function aplicarStatusOrfaos(waMessageId) {
  const { data, error } = await db()
    .from('status_orfaos').select('status, erro_detalhe').eq('wa_message_id', waMessageId);
  if (error) throw error;
  if (!data.length) return;
  for (const o of [...data].sort((a, b) => ORDEM_STATUS[a.status] - ORDEM_STATUS[b.status])) {
    const atualizacao = { status_leitura: o.status };
    if (o.status === 'erro') atualizacao.erro_detalhe = o.erro_detalhe ?? 'Falha no envio';
    await aplicarStatus(waMessageId, o.status, atualizacao);
  }
  const { error: erroLimpeza } = await db().from('status_orfaos').delete().eq('wa_message_id', waMessageId);
  if (erroLimpeza) throw erroLimpeza;
}

// ===========================================================================
// Saída: Supabase → Meta
// ===========================================================================
/**
 * Monta a mensagem interativa da Cloud API a partir de dados.interativo (gravado pelo banco):
 * { tipo: 'botoes' | 'lista', corpo, ref, opcoes: [{ n, titulo, descricao? }] }. O id de cada opção é
 * "op:<ref>|<n>": o banco só aceita o toque se for na última mensagem com botões do atendimento.
 */
export function montarInterativo(inter, assinatura = '') {
  if (!inter || !Array.isArray(inter.opcoes) || !inter.opcoes.length || !inter.ref) return null;
  const corpo = `${assinatura}${inter.corpo ?? ''}`.trim().slice(0, 1024) || 'Escolha uma opção:';
  const id = (o) => `op:${inter.ref}|${o.n}`;
  const corte = (t, max) => (String(t ?? '').length > max ? `${String(t).slice(0, max - 1)}…` : String(t ?? ''));
  if (inter.tipo === 'botoes' && inter.opcoes.length <= 3) {
    return {
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: corpo },
        action: { buttons: inter.opcoes.map((o) => ({ type: 'reply', reply: { id: id(o), title: corte(o.titulo, 20) } })) },
      },
    };
  }
  if (inter.opcoes.length > 10) return null;
  return {
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: corpo },
      footer: { text: 'Toque em "Ver opções" ou digite o número' },
      action: {
        button: 'Ver opções',
        sections: [{
          title: 'Opções',
          rows: inter.opcoes.map((o) => ({
            id: id(o), title: corte(o.titulo, 24), ...(o.descricao ? { description: corte(o.descricao, 72) } : {}),
          })),
        }],
      },
    },
  };
}

/** Botões de resposta rápida de um modelo (lembrete): cada um leva o payload gravado pelo banco. */
function botoesModelo(dados) {
  const payloads = Array.isArray(dados?.botoes_payload) ? dados.botoes_payload : [];
  return payloads.map((p, i) => (p ? { type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: String(p) }] } : null))
    .filter(Boolean);
}

async function enviarMensagemSaida(registro) {
  if (!registro?.id || registro.remetente_tipo !== 'atendente') {
    return { ok: true, ignorado: 'não é mensagem de atendente' };
  }

  // Reserva atômica: só quem trocar "pendente" → "enviando" envia.
  // Reentregas do Database Webhook (ou duas instâncias do backend) não duplicam o envio,
  // e o conteúdo enviado é o do banco, não o do payload.
  const { data: msg, error: erroReserva } = await db()
    .from('mensagens')
    .update({ status_leitura: 'enviando', processado_em: new Date().toISOString() })
    .eq('id', registro.id)
    .eq('status_leitura', 'pendente')
    .eq('remetente_tipo', 'atendente')
    .is('wa_message_id', null)
    .select('id, atendimento_id, conteudo, tipo, modelo_id, modelo_parametros, resposta_a, midia_caminho, midia_mime, midia_nome, remetente_nome, remetente_usuario_id, dados')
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

    const token = await tokenDoCanal(at.canal_id);
    if (!at.canal?.phone_number_id_meta || !token) return falhar('Canal sem phone_number_id ou token configurado.');
    if (at.canal.status === 'inativo') return falhar('Canal inativo.');

    const assinatura = await assinaturaDe(msg);
    let conteudoMeta = { type: 'text', text: { preview_url: true, body: `${assinatura}${msg.conteudo}`.slice(0, 4096) } };
    // Mídia: a Meta baixa o arquivo por um link temporário (1 h) do Storage
    if (msg.midia_caminho) {
      const { data: assinado, error: erroLink } = await db().storage.from('midias').createSignedUrl(msg.midia_caminho, 3600);
      if (erroLink || !assinado?.signedUrl) return falhar('Arquivo não encontrado no armazenamento.');
      const link = assinado.signedUrl;
      const legenda = legendaDe(msg) ? `${assinatura}${legendaDe(msg)}`.slice(0, 1024) : undefined;
      conteudoMeta = {
        image: { type: 'image', image: { link, ...(legenda ? { caption: legenda } : {}) } },
        video: { type: 'video', video: { link, ...(legenda ? { caption: legenda } : {}) } },
        audio: { type: 'audio', audio: { link } },
        document: { type: 'document', document: { link, filename: msg.midia_nome ?? 'arquivo', ...(legenda ? { caption: legenda } : {}) } },
      }[msg.tipo] ?? conteudoMeta;
    }
    // Resposta com citação: a Meta mostra a mensagem citada no WhatsApp do cliente
    if (msg.resposta_a) {
      const { data: citada } = await db().from('mensagens').select('wa_message_id').eq('id', msg.resposta_a).maybeSingle();
      if (citada?.wa_message_id) conteudoMeta.context = { message_id: citada.wa_message_id };
    }
    // Opções numeradas das mensagens automáticas: botões (até 3) ou lista (até 10). O texto numerado é a reserva.
    const textoSimples = conteudoMeta;
    const interativo = !msg.midia_caminho && msg.tipo !== 'template' ? montarInterativo(msg.dados?.interativo, assinatura) : null;
    if (interativo) conteudoMeta = { ...(conteudoMeta.context ? { context: conteudoMeta.context } : {}), ...interativo };
    if (msg.tipo === 'template') {
      const { data: modelo, error: erroModelo } = await db()
        .from('modelos_mensagem').select('nome, idioma').eq('id', msg.modelo_id).maybeSingle();
      if (erroModelo) throw erroModelo;
      if (!modelo) return falhar('O modelo desta mensagem não existe mais. Sincronize os modelos e envie de novo.');
      const params = Array.isArray(msg.modelo_parametros) ? msg.modelo_parametros : [];
      conteudoMeta = {
        ...(conteudoMeta.context ? { context: conteudoMeta.context } : {}),
        type: 'template',
        template: {
          name: modelo.nome,
          language: { code: modelo.idioma },
          ...(params.length || botoesModelo(msg.dados).length
            ? { components: [
              ...(params.length ? [{ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) }] : []),
              ...botoesModelo(msg.dados),
            ] }
            : {}),
        },
      };
    }

    const postar = (conteudo) => fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(at.canal.phone_number_id_meta)}/messages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: `${at.contato.ddi}${at.contato.numero_telefone}`,
          ...conteudo,
        }),
        signal: AbortSignal.timeout(15000),
      },
    );

    let resposta = await postar(conteudoMeta);
    let json = await resposta.json().catch(() => ({}));
    // A Meta recusou os botões/lista (formato, limite): manda o mesmo conteúdo como texto numerado
    if (!resposta.ok && interativo) {
      console.warn('[saida] mensagem interativa recusada, enviando como texto:', json.error?.message);
      resposta = await postar(textoSimples);
      json = await resposta.json().catch(() => ({}));
    }
    if (!resposta.ok) {
      const e = json.error ?? {};
      return falhar(traduzirErroMeta(e.code ?? resposta.status, e.message));
    }

    const waId = json.messages?.[0]?.id;
    const { error: erroFinal } = await db().from('mensagens')
      .update({ status_leitura: 'enviada', wa_message_id: waId, erro_detalhe: null })
      .eq('id', msg.id)
      .eq('status_leitura', 'enviando'); // não sobrescreve "entregue"/"lida" que já tenham chegado
    if (erroFinal) throw erroFinal;
    if (waId) await aplicarStatusOrfaos(waId);
    return { ok: true, wa_message_id: waId };
  } catch (e) {
    console.error('[saida] falha ao enviar:', e);
    return falhar(`Falha ao contatar a Meta: ${e.message ?? e}`);
  }
}

// ===========================================================================
// Modelos de mensagem (templates): Meta → modelos_mensagem
// ===========================================================================
const TIPOS_COMPONENTE = ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'];
const BOTOES_NAO_SUPORTADOS = ['COPY_CODE', 'OTP', 'FLOW', 'CATALOG', 'MPM', 'SPM'];

/** Converte um template da Meta no formato da tabela e diz se o LigaZap consegue enviá-lo. */
export function analisarModelo(t) {
  const componentes = t.components ?? [];
  const corpo = componentes.find((c) => c.type === 'BODY')?.text ?? '';
  const numeros = [...corpo.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  let suportado = t.parameter_format !== 'NAMED' && !/\{\{\s*[^0-9}\s]/.test(corpo);
  for (const c of componentes) {
    if (!TIPOS_COMPONENTE.includes(c.type)) suportado = false;
    if (c.type === 'HEADER' && (c.format !== 'TEXT' || /\{\{/.test(c.text ?? ''))) suportado = false;
    if (c.type === 'BUTTONS' && (c.buttons ?? []).some((b) => BOTOES_NAO_SUPORTADOS.includes(b.type) || /\{\{/.test(b.url ?? ''))) {
      suportado = false;
    }
  }
  return {
    meta_id: String(t.id),
    nome: t.name,
    idioma: t.language,
    categoria: t.category ?? null,
    status: t.status ?? 'UNKNOWN',
    corpo,
    qtd_parametros: numeros.length ? Math.max(...numeros) : 0,
    suportado,
    componentes,
  };
}

export async function sincronizarModelos({ empresaId } = {}) {
  let consulta = db().from('canais').select('id, empresa_id, nome, waba_id_meta');
  if (empresaId) consulta = consulta.eq('empresa_id', empresaId);
  const { data: canais, error } = await consulta;
  if (error) throw error;

  const resultado = { canais: 0, modelos: 0, removidos: 0, erros: [] };
  for (const canal of canais.filter((c) => c.waba_id_meta)) {
    const token = await tokenDoCanal(canal.id);
    if (!token) { resultado.erros.push(`${canal.nome}: sem token`); continue; }

    const modelos = [];
    let url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(canal.waba_id_meta)}/message_templates`
      + '?fields=id,name,language,status,category,components,parameter_format&limit=100';
    let falhou = false;
    while (url) {
      const resposta = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      const json = await resposta.json().catch(() => ({}));
      if (!resposta.ok) {
        const codigo = json.error?.code ?? resposta.status;
        const explicacao = [100, 10, 200].includes(codigo)
          ? `o token do canal não tem acesso à conta do WhatsApp ${canal.waba_id_meta} (ou o ID está errado). `
            + `Na Meta, confira os ativos do usuário do sistema (código ${codigo})`
          : traduzirErroMeta(codigo, json.error?.message);
        resultado.erros.push(`${canal.nome}: ${explicacao}`);
        falhou = true;
        break;
      }
      modelos.push(...(json.data ?? []));
      url = json.paging?.next ?? null;
    }
    if (falhou) continue; // não apaga nada se a leitura falhou

    const agora = new Date().toISOString();
    const linhas = modelos.map((t) => ({ ...analisarModelo(t), empresa_id: canal.empresa_id, canal_id: canal.id, atualizado_em: agora }));
    if (linhas.length) {
      const { error: erroUpsert } = await db().from('modelos_mensagem').upsert(linhas, { onConflict: 'canal_id,nome,idioma' });
      if (erroUpsert) throw erroUpsert;
    }

    // Modelos apagados na Meta saem da lista
    const { data: existentes, error: erroExistentes } = await db()
      .from('modelos_mensagem').select('id, nome, idioma').eq('canal_id', canal.id);
    if (erroExistentes) throw erroExistentes;
    const vigentes = new Set(linhas.map((l) => `${l.nome}|${l.idioma}`));
    const sobras = existentes.filter((m) => !vigentes.has(`${m.nome}|${m.idioma}`)).map((m) => m.id);
    if (sobras.length) {
      const { error: erroApagar } = await db().from('modelos_mensagem').delete().in('id', sobras);
      if (erroApagar) throw erroApagar;
    }

    resultado.canais += 1;
    resultado.modelos += linhas.length;
    resultado.removidos += sobras.length;
    // Aproveita a rodada de hora em hora para atualizar a saúde do número
    await verificarCanal(canal.id).catch((e) => resultado.erros.push(`${canal.nome}: saúde do número: ${e.message}`));
  }
  return resultado;
}

/**
 * Saúde do número na Meta (qualidade, limite de envio, nome verificado, situação). Grava em canais.meta_*;
 * em caso de erro grava a explicação em canais.meta_erro (o painel mostra) e não lança.
 */
export async function verificarCanal(canalId) {
  const { data: canal, error } = await db().from('canais').select('id, nome, phone_number_id_meta').eq('id', canalId).maybeSingle();
  if (error) throw error;
  if (!canal) return { ok: false, erro: 'canal não encontrado' };
  const gravar = (dados) => db().from('canais').update({ ...dados, meta_verificado_em: new Date().toISOString() }).eq('id', canal.id);
  const token = await tokenDoCanal(canal.id);
  if (!token || !canal.phone_number_id_meta) {
    const erro = !token ? 'Sem token: configure o token do canal.' : 'Sem o Phone number ID da Meta.';
    await gravar({ meta_erro: erro });
    return { ok: false, erro };
  }
  const campos = 'display_phone_number,verified_name,quality_rating,messaging_limit_tier,name_status,status';
  const resposta = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(canal.phone_number_id_meta)}?fields=${campos}`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
  const json = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    const erro = traduzirErroMeta(json.error?.code ?? resposta.status, json.error?.message);
    await gravar({ meta_erro: erro });
    return { ok: false, erro };
  }
  const dados = {
    meta_qualidade: json.quality_rating ?? null, meta_limite: json.messaging_limit_tier ?? null,
    meta_nome_verificado: json.verified_name ?? null, meta_nome_status: json.name_status ?? null,
    meta_status: json.status ?? null, meta_erro: null,
  };
  const { error: e2 } = await gravar(dados);
  if (e2) throw e2;
  return { ok: true, ...dados };
}

// ===========================================================================
// Perfil comercial do número (foto, recado, descrição, endereço, e-mail, sites, categoria)
// A foto sobe pela API de upload retomável do app da Meta (META_APP_ID) e vira um "handle" para o perfil.
// ===========================================================================
const CAMPOS_PERFIL = 'about,address,description,email,profile_picture_url,websites,vertical';
const APP_ID_META = () => process.env.META_APP_ID || '1646875792967465';

async function graph(caminho, token, opcoes = {}) {
  const resposta = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${caminho}`, {
    ...opcoes, headers: { Authorization: `Bearer ${token}`, ...(opcoes.headers ?? {}) }, signal: AbortSignal.timeout(20000),
  });
  const json = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    const codigo = json.error?.code ?? resposta.status;
    // A Meta explica o motivo para o usuário (ex.: texto não permitido): vale mais que a tradução genérica do código
    throw new Error(json.error?.error_user_msg ? `${json.error.error_user_msg} (código ${codigo})` : traduzirErroMeta(codigo, json.error?.message));
  }
  return json;
}

/** Envia a foto (data URL) e devolve o handle que o perfil aceita. */
async function subirFotoPerfil(dataUrl, token) {
  const [, mime, base64] = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(dataUrl) ?? [];
  if (!mime) throw new Error('Foto inválida.');
  const bytes = Buffer.from(base64, 'base64');
  const sessao = await graph(`${APP_ID_META()}/uploads?file_length=${bytes.length}&file_type=${encodeURIComponent(mime)}`, token, { method: 'POST' });
  const resposta = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${sessao.id}`, {
    method: 'POST', headers: { Authorization: `OAuth ${token}`, file_offset: '0', 'Content-Type': mime }, body: bytes,
    signal: AbortSignal.timeout(30000),
  });
  const json = await resposta.json().catch(() => ({}));
  if (!resposta.ok || !json.h) throw new Error(traduzirErroMeta(json.error?.code ?? resposta.status, json.error?.message ?? 'upload da foto sem retorno'));
  return json.h;
}

/**
 * Lê o perfil do número na Meta e grava em canais.meta_perfil. Com pedido (salvar_perfil_whatsapp), antes aplica
 * a alteração (e a foto) e apaga o pedido. Erros ficam em canais.meta_perfil_erro, em português.
 */
export async function perfilDoCanal(canalId, pedidoId = null) {
  const { data: canal, error } = await db().from('canais').select('id, phone_number_id_meta').eq('id', canalId).maybeSingle();
  if (error) throw error;
  if (!canal) return { ok: false, erro: 'canal não encontrado' };
  const gravar = (dados) => db().from('canais').update({ ...dados, meta_perfil_em: new Date().toISOString() }).eq('id', canal.id);
  let pedido = null;
  if (pedidoId) {
    const r = await db().from('canais_perfil_pedidos').select('id, dados, foto').eq('id', pedidoId).eq('canal_id', canal.id).maybeSingle();
    pedido = r.data;
  }
  try {
    const token = await tokenDoCanal(canal.id);
    if (!token || !canal.phone_number_id_meta) throw new Error(!token ? 'Sem token: configure o token do canal.' : 'Sem o Phone number ID da Meta.');
    const pnid = encodeURIComponent(canal.phone_number_id_meta);
    if (pedido) {
      const corpo = { messaging_product: 'whatsapp', ...(pedido.dados ?? {}) };
      if (pedido.foto) corpo.profile_picture_handle = await subirFotoPerfil(pedido.foto, token);
      await graph(`${pnid}/whatsapp_business_profile`, token, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo),
      });
    }
    const lido = await graph(`${pnid}/whatsapp_business_profile?fields=${CAMPOS_PERFIL}`, token);
    const p = lido.data?.[0] ?? {};
    const perfil = {
      about: p.about ?? '', description: p.description ?? '', address: p.address ?? '', email: p.email ?? '',
      websites: p.websites ?? [], vertical: p.vertical ?? '', foto_url: p.profile_picture_url ?? null,
    };
    const { error: e2 } = await gravar({ meta_perfil: perfil, meta_perfil_erro: null });
    if (e2) throw e2;
    return { ok: true, alterado: Boolean(pedido), foto: Boolean(pedido?.foto) };
  } catch (e) {
    await gravar({ meta_perfil_erro: e.message });
    return { ok: false, erro: e.message };
  } finally {
    if (pedido) await db().from('canais_perfil_pedidos').delete().eq('id', pedido.id);
  }
}

// ===========================================================================
// Web Push: alertas de pausa com o LigaZap fechado
// Chaves VAPID: VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY (só na Vercel; a pública também fica em js/push.js).
// ===========================================================================
let enviadorPush = (inscricao, carga, opcoes) => webpush.sendNotification(inscricao, carga, opcoes);
/** Testes trocam o envio real por um falso. */
export function definirEnviadorPush(fn) { enviadorPush = fn; }

export async function enviarAlertasPausa() {
  const publica = process.env.VAPID_PUBLIC_KEY;
  const privada = process.env.VAPID_PRIVATE_KEY;
  if (!publica || !privada) return { ok: false, enviados: 0, erros: ['VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY não configuradas na Vercel'] };
  const vapid = { subject: process.env.VAPID_SUBJECT || 'https://ligazap.github.io/whatsapp/', publicKey: publica, privateKey: privada };

  const { data: alertas, error } = await db().rpc('reservar_alertas_pausa');
  if (error) throw error;
  const resultado = { ok: true, alertas: alertas?.length ?? 0, enviados: 0, removidas: 0, erros: [] };
  if (!alertas?.length) return resultado;

  const usuarios = [...new Set(alertas.map((a) => a.usuario_id))];
  const { data: inscricoes, error: e2 } = await db().from('push_inscricoes').select('id, usuario_id, endpoint, p256dh, auth').in('usuario_id', usuarios);
  if (e2) throw e2;
  const mortas = [];
  for (const alerta of alertas) {
    // Só título e texto curto: nada de dado de paciente na notificação
    const carga = JSON.stringify({ titulo: alerta.titulo, corpo: alerta.corpo, tag: alerta.tag, url: 'dashboard.html' });
    for (const i of (inscricoes ?? []).filter((x) => x.usuario_id === alerta.usuario_id)) {
      try {
        await enviadorPush({ endpoint: i.endpoint, keys: { p256dh: i.p256dh, auth: i.auth } }, carga,
          { vapidDetails: vapid, TTL: 300, urgency: 'high', topic: alerta.tag?.slice(0, 32) });
        resultado.enviados += 1;
        await db().from('push_inscricoes').update({ usado_em: new Date().toISOString() }).eq('id', i.id);
      } catch (e) {
        // 404/410 = o navegador cancelou a inscrição: apaga
        if ([404, 410].includes(e.statusCode)) mortas.push(i.id);
        else resultado.erros.push(`${e.statusCode ?? ''} ${e.body ?? e.message}`.trim().slice(0, 200));
      }
    }
  }
  if (mortas.length) {
    await db().from('push_inscricoes').delete().in('id', mortas);
    resultado.removidas = mortas.length;
  }
  return resultado;
}

/** Envia à Meta um modelo pedido pelo painel (modelos_pedidos) e depois sincroniza a lista. */
export async function criarModeloNaMeta(pedidoId) {
  const { data: pedido, error } = await db().from('modelos_pedidos')
    .select('id, empresa_id, canal_id, nome, idioma, categoria, corpo, exemplos, botoes, status').eq('id', pedidoId).maybeSingle();
  if (error) throw error;
  if (!pedido || pedido.status !== 'pendente') return { ok: false, erro: 'pedido não encontrado ou já enviado' };
  const { data: canal } = await db().from('canais').select('id, waba_id_meta').eq('id', pedido.canal_id).maybeSingle();
  const marcarErro = async (erro) => {
    await db().from('modelos_pedidos').update({ status: 'erro', erro }).eq('id', pedido.id);
    return { ok: false, erro };
  };
  const token = await tokenDoCanal(pedido.canal_id);
  if (!token || !canal?.waba_id_meta) return marcarErro(!token ? 'Sem token: configure o token do canal.' : 'Canal sem o ID da conta do WhatsApp (WABA).');
  const corpo = { type: 'BODY', text: pedido.corpo };
  if (pedido.exemplos?.length) corpo.example = { body_text: [pedido.exemplos] };
  const resposta = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(canal.waba_id_meta)}/message_templates`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: pedido.nome, language: pedido.idioma, category: pedido.categoria,
      components: [corpo, ...(pedido.botoes?.length
        ? [{ type: 'BUTTONS', buttons: pedido.botoes.slice(0, 3).map((text) => ({ type: 'QUICK_REPLY', text })) }] : [])],
    }),
    signal: AbortSignal.timeout(20000),
  });
  const json = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    // Para modelos, a Meta explica o motivo em error_user_msg (ex.: nome repetido, texto proibido); a tradução genérica
    // do código 100 ("confira o número do cliente") enganaria.
    const e = json.error ?? {};
    const explicacao = e.error_user_msg ? `${e.error_user_title ? `${e.error_user_title}: ` : ''}${e.error_user_msg} (código ${e.code ?? resposta.status})`
      : traduzirErroMeta(e.code ?? resposta.status, e.message);
    return marcarErro(explicacao);
  }
  await db().from('modelos_pedidos').update({ status: 'enviado', meta_id: json.id ?? null, erro: null, enviado_em: new Date().toISOString() }).eq('id', pedido.id);
  // Traz o modelo novo (em análise) para a lista
  await sincronizarModelos({ empresaId: pedido.empresa_id }).catch((e) => console.warn('[criar_modelo] sincronização:', e.message));
  return { ok: true, meta_id: json.id ?? null, status: json.status ?? null };
}

// ===========================================================================
// Varredura: rede de segurança para quando o aviso de envio se perde
// (backend fora do ar, "cold start", timeout do pg_net…)
// ===========================================================================
const MINUTO = 60_000;

export async function varrerMensagens({ agora = Date.now() } = {}) {
  const antes = (ms) => new Date(agora - ms).toISOString();
  const resultado = { expiradas: 0, interrompidas: 0, enviadas: 0, falharam: 0, midias_removidas: 0 };

  // 1) Pendentes há mais de 1h: não envia mais (chegaria ao cliente fora de contexto)
  const { data: expiradas, error: e1 } = await db().from('mensagens')
    .update({ status_leitura: 'erro', erro_detalhe: 'Não enviada a tempo (serviço de envio indisponível). Reenvie se ainda fizer sentido.' })
    .eq('remetente_tipo', 'atendente').eq('status_leitura', 'pendente')
    .lt('enviado_em', antes(60 * MINUTO))
    .select('id');
  if (e1) throw e1;
  resultado.expiradas = expiradas.length;

  // 2) "Enviando" há mais de 5 min: o processo caiu no meio. Não sabemos se a Meta
  //    recebeu, então marcamos erro em vez de reenviar (evita mensagem duplicada).
  const { data: travadas, error: e2 } = await db().from('mensagens')
    .update({ status_leitura: 'erro', erro_detalhe: 'Envio interrompido. Confira no WhatsApp do cliente antes de reenviar.' })
    .eq('status_leitura', 'enviando')
    .lt('processado_em', antes(5 * MINUTO))
    .select('id');
  if (e2) throw e2;
  resultado.interrompidas = travadas.length;

  // 3) Pendentes há mais de 30 s: o aviso se perdeu. A reserva atômica de
  //    enviarMensagemSaida impede envio duplo se o aviso chegar ao mesmo tempo.
  const { data: pendentes, error: e3 } = await db().from('mensagens')
    .select('id, remetente_tipo')
    .eq('remetente_tipo', 'atendente').eq('status_leitura', 'pendente')
    .lt('enviado_em', antes(30_000))
    .order('enviado_em', { ascending: true })
    .limit(10); // cabe folgado no tempo máximo da função (vercel.json)
  if (e3) throw e3;
  for (const m of pendentes) {
    const r = await enviarMensagemSaida(m);
    if (r.ok && r.wa_message_id) resultado.enviadas += 1;
    else if (!r.ok) resultado.falharam += 1;
  }

  // 4) Status órfãos com mais de 1 dia (mensagens enviadas por fora do LigaZap)
  const { error: e4 } = await db().from('status_orfaos').delete().lt('recebido_em', antes(24 * 60 * MINUTO));
  if (e4) throw e4;

  // 5) Diário de chamadas: guarda 7 dias
  const { error: e5 } = await db().from('webhook_registros').delete().lt('recebido_em', antes(7 * 24 * 60 * MINUTO));
  if (e5) throw e5;

  // 6) LGPD: arquivos de mensagens excluídas ou anonimizadas saem do Storage.
  //    Uma falha aqui não derruba a varredura: a fila fica para a próxima rodada.
  try {
    const { data: fila, error: e6 } = await db().from('midias_remover').select('caminho').order('pedido_em').limit(100);
    if (e6) throw e6;
    if (fila.length) {
      const caminhos = fila.map((f) => f.caminho);
      const { error: e7 } = await db().storage.from('midias').remove(caminhos);
      if (e7) throw e7;
      const { error: e8 } = await db().from('midias_remover').delete().in('caminho', caminhos);
      if (e8) throw e8;
      resultado.midias_removidas = caminhos.length;
    }
  } catch (e) {
    console.warn('[varredura] remoção de mídias adiada:', e.message);
  }

  return resultado;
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

// ===========================================================================
// Alerta de pausa no computador (LigaZap-Alerta-Pausa.exe)
// ===========================================================================
// O executável manda "Authorization: Bearer lzp_<64 hex>" (token gerado no painel, RPC gerar_agente_pausa).
// Aqui o token vira SHA-256 e a RPC agente_pausa_estado (só service_role) devolve o estado da pausa da pessoa.
// O token nunca é gravado nem registrado; o banco só conhece o hash.
const FORMATO_TOKEN_AGENTE = /^lzp_[0-9a-f]{64}$/;

const UUID_AGENTE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACOES_AGENTE = new Set(['iniciar', 'adiar']);
const TOKEN_REVOGADO = { erro: 'token_revogado', mensagem: 'Este computador foi desligado no LigaZap, a configuração venceu ou o seu acesso foi desativado. Gere uma nova configuração no LigaZap.' };

/**
 * GET  = estado da pausa (agente_pausa_estado).
 * POST = botões da janela: {"acao": "iniciar" | "adiar", "escala_id": "<uuid>"} (agente_pausa_acao).
 */
export async function processarAgentePausa({ method, headers = {}, body = '' }) {
  if (method !== 'GET' && method !== 'POST') return { status: 405, body: { erro: 'metodo', mensagem: 'Use GET ou POST.' } };
  const auth = String(headers.authorization ?? headers.Authorization ?? '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!FORMATO_TOKEN_AGENTE.test(token)) {
    return { status: 401, body: { erro: 'token_invalido', mensagem: 'Configuração inválida. Gere uma nova no LigaZap: Configurações → Minhas preferências → Alerta de pausa no computador.' } };
  }
  const hash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  const versao = String(headers['x-ligazap-agente'] ?? '').replace(/[^0-9A-Za-z.\-]/g, '').slice(0, 20) || null;

  if (method === 'POST') {
    let pedido;
    try { pedido = JSON.parse(String(body || '').slice(0, 2000)); } catch { pedido = null; }
    if (!pedido || !ACOES_AGENTE.has(pedido.acao) || !UUID_AGENTE.test(String(pedido.escala_id ?? ''))) {
      return { status: 400, body: { erro: 'pedido_invalido', mensagem: 'Pedido inválido.' } };
    }
    try {
      const { data, error } = await db().rpc('agente_pausa_acao', { p_token_hash: hash, p_acao: pedido.acao, p_escala_id: pedido.escala_id });
      if (error) {
        // Regra do banco (ex.: fora do horário permitido da pausa): a mensagem vai para o operador
        if (['22023', '42501', 'P0001'].includes(error.code)) {
          return { status: 422, body: { erro: 'recusado', mensagem: String(error.message ?? '').slice(0, 300) } };
        }
        throw new Error(error.message);
      }
      if (!data) return { status: 401, body: TOKEN_REVOGADO };
      return { status: 200, body: data };
    } catch (e) {
      console.warn('[agente-pausa] ação falhou:', e.message);
      return { status: 503, body: { erro: 'indisponivel', mensagem: 'LigaZap indisponível no momento. Tente de novo em instantes.' } };
    }
  }

  try {
    const { data, error } = await db().rpc('agente_pausa_estado', { p_token_hash: hash, p_versao: versao });
    if (error) throw new Error(error.message);
    if (!data) return { status: 401, body: TOKEN_REVOGADO };
    return { status: 200, body: data };
  } catch (e) {
    console.warn('[agente-pausa] falhou:', e.message);
    return { status: 503, body: { erro: 'indisponivel', mensagem: 'LigaZap indisponível no momento. Tentando de novo.' } };
  }
}

/** Rota da Vercel /api/agente-pausa (backend/api/agente-pausa.js). */
export async function handlerAgentePausa(req, res) {
  const body = req.method === 'POST' ? await lerCorpoBruto(req) : '';
  const r = await processarAgentePausa({ method: req.method, headers: req.headers, body });
  res.statusCode = r.status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(r.body));
}

// ---------------------------------------------------------------------------------------------
// Tela de entrada por empresa (/api/marca?chave=liga). Público de propósito: são os textos que o
// login mostra antes de alguém entrar. O banco segue sem acesso anônimo: quem lê é este backend,
// pela RPC marca_publica (só service_role).
// Atualização instantânea: nada fica em cache na CDN. O navegador guarda a resposta com um ETag
// (hash do conteúdo) e pergunta de novo a cada abertura do login; sem mudança, a resposta é um 304
// vazio. O login mostra na hora a última versão que tem e troca se o servidor mandar outra.
// ---------------------------------------------------------------------------------------------
const FORMATO_CHAVE_MARCA = /^[a-z0-9-]{2,40}$/;
const CACHE_MARCA = 'no-cache';

export async function processarMarca({ method, url = '', headers = {} }) {
  if (method === 'OPTIONS') return { status: 204, body: null, cache: 'public, max-age=86400' };
  if (method !== 'GET' && method !== 'HEAD') return { status: 405, body: { erro: 'metodo' }, cache: 'no-store' };
  let chave = '';
  try { chave = String(new URL(url, 'http://local').searchParams.get('chave') ?? '').trim().toLowerCase(); } catch { /* url inválida */ }
  if (!FORMATO_CHAVE_MARCA.test(chave) || chave === 'padrao') {
    return { status: 400, body: { erro: 'chave_invalida' }, cache: 'public, max-age=3600' };
  }
  try {
    const { data, error } = await db().rpc('marca_publica', { p_chave: chave });
    if (error) throw new Error(error.message);
    if (!data || typeof data !== 'object') return { status: 404, body: { erro: 'nao_encontrada' }, cache: CACHE_MARCA };
    const body = { chave, marca: data };
    const etag = `"${crypto.createHash('sha256').update(JSON.stringify(body)).digest('base64url').slice(0, 27)}"`;
    const pedido = String(headers['if-none-match'] ?? '').split(',').map((x) => x.trim().replace(/^W\//, ''));
    if (pedido.includes(etag)) return { status: 304, body: null, cache: CACHE_MARCA, etag };
    return { status: 200, body, cache: CACHE_MARCA, etag };
  } catch (e) {
    console.warn('[marca] falhou:', e.message);
    return { status: 503, body: { erro: 'indisponivel' }, cache: 'no-store' };
  }
}

/** Rota da Vercel /api/marca (backend/api/marca.js). */
export async function handlerMarca(req, res) {
  const r = await processarMarca({ method: req.method, url: req.url, headers: req.headers });
  res.statusCode = r.status;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', r.cache);
  if (r.etag) res.setHeader('ETag', r.etag);
  if (r.body === null || req.method === 'HEAD') return res.end();
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(r.body));
}

// Desliga o parser automático (precisamos do corpo bruto para validar a assinatura)
export const config = { api: { bodyParser: false } };
