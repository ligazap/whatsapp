/**
 * Testes do webhook com payloads no formato da WhatsApp Cloud API.
 * Rodar: cd backend && npm test
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { criarSupabaseFalso } from './supabase-falso.js';

process.env.META_APP_SECRET = 'segredo-do-app';
process.env.META_VERIFY_TOKEN = 'token-verificacao';
process.env.SUPABASE_WEBHOOK_SECRET = 'segredo-do-banco';
delete process.env.META_PERMITIR_SEM_ASSINATURA;

const { processarRequisicao, definirClienteSupabase, varrerMensagens, sincronizarModelos, analisarModelo, traduzirErroMeta, definirEnviadorPush } = await import('../webhook.js');

const EMPRESA = 'emp-1';
const CANAL = 'canal-1';
let db;
let chamadasMeta;
let chamadasFora;
let criarModeloMeta;
let saudeMeta;
let respostaMeta;
let duranteEnvio; // callback executado "no meio" da chamada à Meta (simula corridas)
let modelosMeta;   // resposta de GET /{waba}/message_templates (por URL)
let perfilMeta;    // perfil comercial do número na Meta simulada
let chamadasPerfil;

beforeEach(() => {
  db = criarSupabaseFalso({
    canais: [{ id: CANAL, empresa_id: EMPRESA, nome: 'Principal', status: 'ativo', phone_number_id_meta: 'PNID_A', waba_id_meta: 'WABA_A' }],
    canais_segredos: [{ canal_id: CANAL, token_meta: 'EAAG-token-de-teste' }],
  });
  definirClienteSupabase(db);
  chamadasMeta = [];
  chamadasFora = [];
  duranteEnvio = null;
  respostaMeta = () => ({ status: 200, corpo: { messages: [{ id: `wamid.SAIDA${chamadasMeta.length}` }] } });
  modelosMeta = () => ({ status: 200, corpo: { data: [] } });
  criarModeloMeta = () => ({ status: 200, corpo: { id: 'TPL_123', status: 'PENDING', category: 'UTILITY' } });
  saudeMeta = () => ({ status: 200, corpo: { display_phone_number: '+55 84 4000-1000', verified_name: 'Clínica Exemplo', quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K', name_status: 'APPROVED', status: 'CONNECTED' } });
  perfilMeta = { about: 'Antes', description: '', address: '', email: '', websites: [], vertical: 'HEALTH' };
  chamadasPerfil = [];
  globalThis.fetch = async (url, opcoes = {}) => {
    if (url.includes('/uploads?file_length=')) { chamadasPerfil.push({ url, opcoes }); return { ok: true, status: 200, json: async () => ({ id: 'upload:SESSAO1' }) }; }
    if (url.endsWith('/upload:SESSAO1')) { chamadasPerfil.push({ url, opcoes }); return { ok: true, status: 200, json: async () => ({ h: 'HANDLE_FOTO' }) }; }
    if (url.includes('/whatsapp_business_profile')) {
      if (opcoes.method === 'POST') {
        const corpo = JSON.parse(opcoes.body);
        chamadasPerfil.push({ url, opcoes, corpo });
        if (corpo.about === 'erro') return { ok: false, status: 400, json: async () => ({ error: { code: 100, error_user_msg: 'Texto não permitido pela Meta.' } }) };
        Object.assign(perfilMeta, corpo, corpo.profile_picture_handle ? { profile_picture_url: 'https://pps.whatsapp.net/foto.jpg' } : {});
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ data: [perfilMeta] }) };
    }
    if (url.startsWith('https://graph.facebook.com/') && url.includes('/MIDIA_')) {
      const id = url.split('/').pop();
      if (id === 'MIDIA_FORA') return { ok: true, status: 200, json: async () => ({ url: 'https://atacante.exemplo.com/fbsbx.com/x', mime_type: 'image/jpeg', file_size: 4 }) };
      return { ok: true, status: 200, json: async () => ({ url: `https://lookaside.fbsbx.com/arquivo/${id}`, mime_type: 'image/jpeg', file_size: 4 }) };
    }
    if (url.startsWith('https://atacante.exemplo.com/')) { chamadasFora.push({ url, opcoes }); return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) }; }
    if (url.startsWith('https://lookaside.fbsbx.com/')) {
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
    }
    if (url.includes('/message_templates') && opcoes.method === 'POST') {
      chamadasMeta.push({ url, opcoes, corpo: JSON.parse(opcoes.body) });
      const r = criarModeloMeta();
      return { ok: r.status < 300, status: r.status, json: async () => r.corpo };
    }
    if (url.includes('/message_templates')) {
      const r = modelosMeta(url);
      return { ok: r.status < 300, status: r.status, json: async () => r.corpo };
    }
    if (url.includes('/PNID_A?fields=')) {
      const r = saudeMeta();
      return { ok: r.status < 300, status: r.status, json: async () => r.corpo };
    }
    chamadasMeta.push({ url, opcoes, corpo: JSON.parse(opcoes.body) });
    if (duranteEnvio) await duranteEnvio();
    const r = respostaMeta();
    return { ok: r.status < 300, status: r.status, json: async () => r.corpo };
  };
});

// ---------------------------------------------------------------- helpers
const agoraSeg = () => String(Math.floor(Date.now() / 1000));

function evento(value) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA_1', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '558540001000', phone_number_id: 'PNID_A' },
      ...value,
    } }] }],
  };
}

const eventoMensagem = ({ from = '5585988887777', nome = 'Maria Cliente', id = 'wamid.ENTRADA1', texto = 'Oi!', phoneNumberId, citando } = {}) => {
  const e = evento({
    contacts: [{ profile: { name: nome }, wa_id: from }],
    messages: [{ from, id, timestamp: agoraSeg(), type: 'text', text: { body: texto }, ...(citando ? { context: { from: '558540001000', id: citando } } : {}) }],
  });
  if (phoneNumberId) e.entry[0].changes[0].value.metadata.phone_number_id = phoneNumberId;
  return e;
};

const eventoStatus = (id, status, extra = {}) =>
  evento({ statuses: [{ id, status, timestamp: agoraSeg(), recipient_id: '5585988887777', ...extra }] });

function postMeta(corpo, segredo = process.env.META_APP_SECRET) {
  const rawBody = JSON.stringify(corpo);
  const assinatura = 'sha256=' + crypto.createHmac('sha256', segredo).update(rawBody).digest('hex');
  return processarRequisicao({ method: 'POST', headers: { 'x-hub-signature-256': assinatura }, rawBody });
}

const avisoEnvio = (id) => processarRequisicao({
  method: 'POST',
  headers: { 'x-webhook-secret': process.env.SUPABASE_WEBHOOK_SECRET },
  rawBody: JSON.stringify({ type: 'INSERT', table: 'mensagens', record: { id, remetente_tipo: 'atendente' } }),
});

function criarConversaComPendente({ conteudo = 'Olá, tudo bem?', enviadoHaMs = 0 } = {}) {
  db.tabelas.contatos = [{ id: 'ct-1', empresa_id: EMPRESA, nome: 'Maria', ddi: '55', numero_telefone: '85988887777' }];
  db.tabelas.atendimentos = [{ id: 'at-1', empresa_id: EMPRESA, contato_id: 'ct-1', canal_id: CANAL, status: 'ativo' }];
  const m = {
    id: `msg-${(db.tabelas.mensagens ?? []).length + 1}`, empresa_id: EMPRESA, atendimento_id: 'at-1',
    remetente_tipo: 'atendente', conteudo, status_leitura: 'pendente', wa_message_id: null,
    enviado_em: new Date(Date.now() - enviadoHaMs).toISOString(), processado_em: null,
  };
  (db.tabelas.mensagens ??= []).push(m);
  return m;
}

// ---------------------------------------------------------------- entrada
test('mensagem recebida cria contato (nome do perfil), ticket na fila e mensagem', async () => {
  const r = await postMeta(eventoMensagem());
  assert.equal(r.status, 200);
  const [contato] = db.tabelas.contatos;
  assert.deepEqual([contato.nome, contato.ddi, contato.numero_telefone, contato.empresa_id], ['Maria Cliente', '55', '85988887777', EMPRESA]);
  const [ticket] = db.tabelas.atendimentos;
  assert.equal(ticket.status, 'pendente');
  assert.equal(ticket.empresa_id, EMPRESA);
  const [msg] = db.tabelas.mensagens;
  assert.deepEqual([msg.remetente_tipo, msg.conteudo, msg.status_leitura, msg.wa_message_id], ['cliente', 'Oi!', 'entregue', 'wamid.ENTRADA1']);
});

test('reentrega do mesmo evento pela Meta não duplica a mensagem', async () => {
  await postMeta(eventoMensagem());
  const r = await postMeta(eventoMensagem());
  assert.equal(r.status, 200);
  assert.equal(db.tabelas.mensagens.length, 1);
});

test('segunda mensagem do mesmo cliente entra no mesmo ticket', async () => {
  await postMeta(eventoMensagem({ id: 'wamid.A' }));
  await postMeta(eventoMensagem({ id: 'wamid.B', texto: 'Tem alguém aí?' }));
  assert.equal(db.tabelas.atendimentos.length, 1);
  assert.equal(db.tabelas.mensagens.length, 2);
});

test('número sem o nono dígito encontra o contato já cadastrado com 9', async () => {
  db.tabelas.contatos = [{ id: 'ct-x', empresa_id: EMPRESA, nome: 'Já cadastrado', ddi: '55', numero_telefone: '85988887777' }];
  await postMeta(eventoMensagem({ from: '558588887777' }));
  assert.equal(db.tabelas.contatos.length, 1);
  assert.equal(db.tabelas.atendimentos[0].contato_id, 'ct-x');
});

test('contato de outra empresa com o mesmo número não é reaproveitado', async () => {
  db.tabelas.contatos = [{ id: 'ct-outra', empresa_id: 'emp-2', nome: 'Outra empresa', ddi: '55', numero_telefone: '85988887777' }];
  await postMeta(eventoMensagem());
  assert.equal(db.tabelas.contatos.length, 2);
  assert.notEqual(db.tabelas.atendimentos[0].contato_id, 'ct-outra');
});

test('número da Meta sem canal cadastrado é ignorado sem erro', async () => {
  const r = await postMeta(eventoMensagem({ phoneNumberId: 'DESCONHECIDO' }));
  assert.equal(r.status, 200);
  assert.equal((db.tabelas.mensagens ?? []).length, 0);
});

test('evento com assinatura de outro App Secret é recusado e fica registrado', async () => {
  const r = await postMeta(eventoMensagem(), 'segredo-errado');
  assert.equal(r.status, 401);
  assert.equal((db.tabelas.mensagens ?? []).length, 0);
  const [reg] = db.tabelas.webhook_registros;
  assert.deepEqual([reg.origem, reg.http_status], ['meta', 401]);
  assert.match(reg.detalhe, /META_APP_SECRET/);
});

test('diário registra evento aceito e número sem canal', async () => {
  await postMeta(eventoMensagem());
  await postMeta(eventoMensagem({ phoneNumberId: '999', id: 'wamid.X' }));
  const detalhes = db.tabelas.webhook_registros.map((r) => `${r.http_status} ${r.detalhe}`);
  assert.match(detalhes[0], /^200 canal Principal: 1 mensagem/);
  assert.match(detalhes[1], /^200 phone_number_id 999 sem canal cadastrado/);
});

test('varredura sem trabalho não polui o diário', async () => {
  await processarRequisicao({
    method: 'POST', headers: { 'x-webhook-secret': process.env.SUPABASE_WEBHOOK_SECRET },
    rawBody: JSON.stringify({ tipo: 'varredura' }),
  });
  assert.equal((db.tabelas.webhook_registros ?? []).length, 0);
});

// ---------------------------------------------------------------- saída
test('mensagem pendente é enviada à Cloud API com token, número e texto corretos', async () => {
  const m = criarConversaComPendente();
  const r = await avisoEnvio(m.id);
  assert.equal(r.status, 200);
  assert.equal(chamadasMeta.length, 1);
  const [c] = chamadasMeta;
  assert.match(c.url, /\/PNID_A\/messages$/);
  assert.equal(c.opcoes.headers.Authorization, 'Bearer EAAG-token-de-teste');
  assert.equal(c.corpo.to, '5585988887777');
  assert.equal(c.corpo.text.body, 'Olá, tudo bem?');
  assert.equal(m.status_leitura, 'enviada');
  assert.equal(m.wa_message_id, 'wamid.SAIDA1');
});

test('aviso de envio repetido não manda a mensagem duas vezes', async () => {
  const m = criarConversaComPendente();
  await Promise.all([avisoEnvio(m.id), avisoEnvio(m.id)]);
  await avisoEnvio(m.id);
  assert.equal(chamadasMeta.length, 1);
});

test('fora da janela de 24h: erro com dica de template', async () => {
  const m = criarConversaComPendente();
  respostaMeta = () => ({ status: 400, corpo: { error: { code: 131047, message: 'Re-engagement message' } } });
  await avisoEnvio(m.id);
  assert.equal(m.status_leitura, 'erro');
  assert.match(m.erro_detalhe, /janela de 24 h.*modelo aprovado.*código 131047/);
});

test('canal sem token: erro claro, sem chamar a Meta', async () => {
  db.tabelas.canais_segredos = [];
  const m = criarConversaComPendente();
  await avisoEnvio(m.id);
  assert.equal(chamadasMeta.length, 0);
  assert.equal(m.status_leitura, 'erro');
  assert.match(m.erro_detalhe, /token/);
});

test('aviso de envio com segredo errado é recusado', async () => {
  const m = criarConversaComPendente();
  const r = await processarRequisicao({
    method: 'POST', headers: { 'x-webhook-secret': 'errado' },
    rawBody: JSON.stringify({ type: 'INSERT', table: 'mensagens', record: { id: m.id, remetente_tipo: 'atendente' } }),
  });
  assert.equal(r.status, 401);
  assert.equal(chamadasMeta.length, 0);
});

// ---------------------------------------------------------------- status
test('status evoluem e nunca regridem (eventos fora de ordem)', async () => {
  const m = criarConversaComPendente();
  await avisoEnvio(m.id);
  await postMeta(eventoStatus('wamid.SAIDA1', 'read'));
  await postMeta(eventoStatus('wamid.SAIDA1', 'delivered')); // chegou atrasado
  await postMeta(eventoStatus('wamid.SAIDA1', 'sent'));
  assert.equal(m.status_leitura, 'lida');
});

test('falha informada pela Meta depois do envio vira erro com detalhe', async () => {
  const m = criarConversaComPendente();
  await avisoEnvio(m.id);
  await postMeta(eventoStatus('wamid.SAIDA1', 'failed', {
    errors: [{ code: 131026, title: 'Message undeliverable', error_data: { details: 'Número sem WhatsApp' } }],
  }));
  assert.equal(m.status_leitura, 'erro');
  assert.match(m.erro_detalhe, /não entregue.*código 131026/);
});

test('status que chega ANTES de gravarmos o wa_message_id não se perde', async () => {
  const m = criarConversaComPendente();
  // A Meta manda "sent" e "delivered" enquanto ainda esperamos a resposta do envio
  duranteEnvio = async () => {
    duranteEnvio = null;
    await postMeta(eventoStatus('wamid.SAIDA1', 'delivered'));
    await postMeta(eventoStatus('wamid.SAIDA1', 'sent'));
  };
  await avisoEnvio(m.id);
  assert.equal(m.status_leitura, 'entregue');
  assert.equal((db.tabelas.status_orfaos ?? []).length, 0, 'órfãos aplicados e removidos');
});

// ---------------------------------------------------------------- varredura
test('varredura: reenvia pendente antiga, expira muito antiga, encerra travada e ignora recente', async () => {
  const atrasada = criarConversaComPendente({ conteudo: 'atrasada', enviadoHaMs: 2 * 60_000 });
  const recente = { ...atrasada, id: 'msg-recente', conteudo: 'recente', enviado_em: new Date(Date.now() - 5_000).toISOString() };
  const velha = { ...atrasada, id: 'msg-velha', conteudo: 'velha', enviado_em: new Date(Date.now() - 2 * 3600_000).toISOString() };
  const travada = { ...atrasada, id: 'msg-travada', status_leitura: 'enviando', processado_em: new Date(Date.now() - 10 * 60_000).toISOString() };
  db.tabelas.mensagens.push(recente, velha, travada);
  db.tabelas.status_orfaos = [{ wa_message_id: 'wamid.ANTIGO', status: 'entregue', recebido_em: new Date(Date.now() - 2 * 86400_000).toISOString() }];

  const r = await varrerMensagens();

  assert.deepEqual(r, { expiradas: 1, interrompidas: 1, enviadas: 1, falharam: 0, midias_removidas: 0 });
  assert.equal(chamadasMeta.length, 1);
  assert.equal(chamadasMeta[0].corpo.text.body, 'atrasada');
  assert.equal(atrasada.status_leitura, 'enviada');
  assert.equal(recente.status_leitura, 'pendente');
  assert.equal(velha.status_leitura, 'erro');
  assert.equal(travada.status_leitura, 'erro');
  assert.equal(db.tabelas.status_orfaos.length, 0);
});

test('varredura exige o segredo do banco', async () => {
  const sem = await processarRequisicao({ method: 'POST', rawBody: JSON.stringify({ tipo: 'varredura' }) });
  assert.equal(sem.status, 401);
  const com = await processarRequisicao({
    method: 'POST', headers: { 'x-webhook-secret': process.env.SUPABASE_WEBHOOK_SECRET },
    rawBody: JSON.stringify({ tipo: 'varredura' }),
  });
  assert.equal(com.status, 200);
  assert.equal(com.body.ok, true);
});

// ---------------------------------------------------------------- verificação
test('verificação do webhook pela Meta (GET hub.challenge)', async () => {
  const ok = await processarRequisicao({ method: 'GET', query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'token-verificacao', 'hub.challenge': '987' } });
  assert.deepEqual([ok.status, ok.body], [200, '987']);
  const ruim = await processarRequisicao({ method: 'GET', query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'x', 'hub.challenge': '987' } });
  assert.equal(ruim.status, 403);
});

// ---------------------------------------------------------------- modelos (templates)
const TEMPLATE_PEDIDO = {
  id: '111', name: 'pedido_enviado', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Seu pedido' },
    { type: 'BODY', text: 'Olá {{1}}, o pedido {{2}} saiu para entrega.' },
    { type: 'FOOTER', text: 'Loja' },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Obrigado' }] },
  ],
};
const TEMPLATE_IMAGEM = {
  id: '222', name: 'promo_imagem', language: 'pt_BR', status: 'APPROVED', category: 'MARKETING',
  components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Promoção!' }],
};

test('analisarModelo: variáveis do corpo e recursos não suportados', () => {
  const ok = analisarModelo(TEMPLATE_PEDIDO);
  assert.deepEqual([ok.qtd_parametros, ok.suportado, ok.corpo], [2, true, 'Olá {{1}}, o pedido {{2}} saiu para entrega.']);
  assert.equal(analisarModelo(TEMPLATE_IMAGEM).suportado, false, 'cabeçalho com imagem');
  assert.equal(analisarModelo({ ...TEMPLATE_PEDIDO, parameter_format: 'NAMED' }).suportado, false, 'variáveis nomeadas');
  assert.equal(analisarModelo({ id: 3, name: 'x', language: 'pt_BR', components: [
    { type: 'BODY', text: 'Oi' }, { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://x.com/{{1}}' }] }] }).suportado, false, 'botão com variável');
});

test('sincronização copia os modelos da Meta, com paginação, e remove os apagados', async () => {
  modelosMeta = (url) => url.includes('after=pg2')
    ? { status: 200, corpo: { data: [TEMPLATE_IMAGEM] } }
    : { status: 200, corpo: { data: [TEMPLATE_PEDIDO], paging: { next: 'https://graph.facebook.com/v21.0/WABA_A/message_templates?after=pg2' } } };
  db.tabelas.modelos_mensagem = [{ id: 'velho', empresa_id: EMPRESA, canal_id: CANAL, nome: 'apagado_na_meta', idioma: 'pt_BR', status: 'APPROVED' }];

  const r = await sincronizarModelos();
  assert.deepEqual(r, { canais: 1, modelos: 2, removidos: 1, erros: [] });
  const nomes = db.tabelas.modelos_mensagem.map((m) => `${m.nome}:${m.suportado}:${m.empresa_id}`).sort();
  assert.deepEqual(nomes, [`pedido_enviado:true:${EMPRESA}`, `promo_imagem:false:${EMPRESA}`]);

  // Segunda sincronização atualiza (não duplica)
  modelosMeta = () => ({ status: 200, corpo: { data: [{ ...TEMPLATE_PEDIDO, status: 'PAUSED' }] } });
  await sincronizarModelos();
  assert.deepEqual(db.tabelas.modelos_mensagem.map((m) => `${m.nome}:${m.status}`), ['pedido_enviado:PAUSED']);
});

test('sincronização com erro da Meta não apaga os modelos existentes', async () => {
  db.tabelas.modelos_mensagem = [{ id: 'm1', empresa_id: EMPRESA, canal_id: CANAL, nome: 'pedido_enviado', idioma: 'pt_BR', status: 'APPROVED' }];
  modelosMeta = () => ({ status: 400, corpo: { error: { code: 100, message: 'Object does not exist' } } });
  const r = await sincronizarModelos();
  assert.equal(r.canais, 0);
  assert.match(r.erros[0], /Principal: o token do canal não tem acesso à conta do WhatsApp WABA_A/);
  assert.equal(db.tabelas.modelos_mensagem.length, 1);
});

test('mensagem de modelo é enviada como template, com as variáveis no corpo', async () => {
  const m = criarConversaComPendente({ conteudo: 'Olá Maria, o pedido #9 saiu para entrega.' });
  db.tabelas.modelos_mensagem = [{ id: 'mod-1', empresa_id: EMPRESA, canal_id: CANAL, nome: 'pedido_enviado', idioma: 'pt_BR', status: 'APPROVED' }];
  Object.assign(m, { tipo: 'template', modelo_id: 'mod-1', modelo_parametros: ['Maria', '#9'] });
  await avisoEnvio(m.id);
  const { corpo } = chamadasMeta[0];
  assert.equal(corpo.type, 'template');
  assert.deepEqual(corpo.template, {
    name: 'pedido_enviado', language: { code: 'pt_BR' },
    components: [{ type: 'body', parameters: [{ type: 'text', text: 'Maria' }, { type: 'text', text: '#9' }] }],
  });
  assert.equal(corpo.text, undefined);
  assert.equal(m.status_leitura, 'enviada');
});

test('rota de sincronização exige o segredo do banco e fica no diário', async () => {
  const sem = await processarRequisicao({ method: 'POST', rawBody: JSON.stringify({ tipo: 'sincronizar_modelos' }) });
  assert.equal(sem.status, 401);
  const com = await processarRequisicao({
    method: 'POST', headers: { 'x-webhook-secret': process.env.SUPABASE_WEBHOOK_SECRET },
    rawBody: JSON.stringify({ tipo: 'sincronizar_modelos', empresa_id: EMPRESA }),
  });
  assert.equal(com.status, 200);
  assert.equal(db.tabelas.webhook_registros.at(-1).origem, 'modelos');
});

const comSegredo = (corpo) => processarRequisicao({ method: 'POST', headers: { 'x-webhook-secret': process.env.SUPABASE_WEBHOOK_SECRET }, rawBody: JSON.stringify(corpo) });

test('testar conexão grava a saúde do número; sem segredo é recusado', async () => {
  const sem = await processarRequisicao({ method: 'POST', rawBody: JSON.stringify({ tipo: 'verificar_canal', canal_id: CANAL }) });
  assert.equal(sem.status, 401);
  const r = await comSegredo({ tipo: 'verificar_canal', canal_id: CANAL });
  assert.equal(r.status, 200);
  const canal = db.tabelas.canais[0];
  assert.equal(canal.meta_qualidade, 'GREEN');
  assert.equal(canal.meta_limite, 'TIER_1K');
  assert.equal(canal.meta_nome_verificado, 'Clínica Exemplo');
  assert.equal(canal.meta_erro, null);
  assert.ok(canal.meta_verificado_em);
});

test('testar conexão com erro da Meta guarda a explicação em português', async () => {
  saudeMeta = () => ({ status: 401, corpo: { error: { code: 190, message: 'Invalid OAuth access token' } } });
  await comSegredo({ tipo: 'verificar_canal', canal_id: CANAL });
  assert.match(db.tabelas.canais[0].meta_erro, /190/);
});

test('perfil do número: lê da Meta, envia foto e textos do pedido e apaga o pedido', async () => {
  const sem = await processarRequisicao({ method: 'POST', rawBody: JSON.stringify({ tipo: 'perfil_canal', canal_id: CANAL }) });
  assert.equal(sem.status, 401);
  await comSegredo({ tipo: 'perfil_canal', canal_id: CANAL });
  assert.equal(db.tabelas.canais[0].meta_perfil.about, 'Antes');
  db.tabelas.canais_perfil_pedidos = [{ id: 'pp-1', canal_id: CANAL, empresa_id: EMPRESA,
    dados: { about: 'Atendimento das 7h às 19h', websites: ['https://exemplo.org'] }, foto: 'data:image/jpeg;base64,/9j/AAAA' }];
  const r = await comSegredo({ tipo: 'perfil_canal', canal_id: CANAL, pedido_id: 'pp-1' });
  assert.equal(r.status, 200);
  assert.ok(chamadasPerfil[0].url.includes('/1646875792967465/uploads?file_length=6&file_type=image%2Fjpeg'));
  assert.equal(chamadasPerfil[1].opcoes.headers.Authorization, 'OAuth EAAG-token-de-teste');
  assert.equal(chamadasPerfil[2].corpo.profile_picture_handle, 'HANDLE_FOTO');
  assert.equal(chamadasPerfil[2].corpo.messaging_product, 'whatsapp');
  const canal = db.tabelas.canais[0];
  assert.equal(canal.meta_perfil.about, 'Atendimento das 7h às 19h');
  assert.equal(canal.meta_perfil.foto_url, 'https://pps.whatsapp.net/foto.jpg');
  assert.equal(canal.meta_perfil_erro, null);
  assert.equal(db.tabelas.canais_perfil_pedidos.length, 0);
});

test('perfil do número: recusa da Meta vira erro em português e o pedido é apagado', async () => {
  db.tabelas.canais_perfil_pedidos = [{ id: 'pp-2', canal_id: CANAL, empresa_id: EMPRESA, dados: { about: 'erro' }, foto: null }];
  await comSegredo({ tipo: 'perfil_canal', canal_id: CANAL, pedido_id: 'pp-2' });
  assert.match(db.tabelas.canais[0].meta_perfil_erro, /Texto não permitido/);
  assert.equal(db.tabelas.canais_perfil_pedidos.length, 0);
});

test('modelo pedido pelo painel vai para a Meta com os exemplos e fica como enviado', async () => {
  db.tabelas.modelos_pedidos = [{ id: 'ped-1', empresa_id: EMPRESA, canal_id: CANAL, nome: 'lembrete_consulta', idioma: 'pt_BR', categoria: 'UTILITY',
    corpo: 'Olá {{1}}, sua consulta é {{2}}. Responda SIM.', exemplos: ['Maria', '10/12 às 9h'], status: 'pendente' }];
  const r = await comSegredo({ tipo: 'criar_modelo', pedido_id: 'ped-1' });
  assert.equal(r.status, 200);
  const chamada = chamadasMeta.find((c) => c.url.includes('/WABA_A/message_templates'));
  assert.deepEqual(chamada.corpo, { name: 'lembrete_consulta', language: 'pt_BR', category: 'UTILITY',
    components: [{ type: 'BODY', text: 'Olá {{1}}, sua consulta é {{2}}. Responda SIM.', example: { body_text: [['Maria', '10/12 às 9h']] } }] });
  const p = db.tabelas.modelos_pedidos[0];
  assert.equal(p.status, 'enviado');
  assert.equal(p.meta_id, 'TPL_123');
});

test('modelo recusado pela Meta fica com o erro e não é reenviado', async () => {
  criarModeloMeta = () => ({ status: 400, corpo: { error: { code: 100, message: 'Invalid parameter', error_user_msg: 'O nome já existe' } } });
  db.tabelas.modelos_pedidos = [{ id: 'ped-2', empresa_id: EMPRESA, canal_id: CANAL, nome: 'dup', idioma: 'pt_BR', categoria: 'UTILITY', corpo: 'Oi.', exemplos: [], status: 'pendente' }];
  await comSegredo({ tipo: 'criar_modelo', pedido_id: 'ped-2' });
  assert.equal(db.tabelas.modelos_pedidos[0].status, 'erro');
  assert.match(db.tabelas.modelos_pedidos[0].erro, /O nome já existe/);
  const antes = chamadasMeta.length;
  await comSegredo({ tipo: 'criar_modelo', pedido_id: 'ped-2' });
  assert.equal(chamadasMeta.length, antes);
});

test('alertas de pausa por push: envia a cada inscrição e apaga as canceladas', async () => {
  process.env.VAPID_PUBLIC_KEY = 'BPublica';
  process.env.VAPID_PRIVATE_KEY = 'privada-de-teste';
  db.rpcRespostas = { reservar_alertas_pausa: [{ usuario_id: 'u1', titulo: 'Hora da sua pausa: Almoço', corpo: 'Sua pausa das 12:00 começou.', tag: 'pausa-escala' }] };
  db.tabelas.push_inscricoes = [
    { id: 'i1', usuario_id: 'u1', endpoint: 'https://push.exemplo/1', p256dh: 'k1', auth: 'a1' },
    { id: 'i2', usuario_id: 'u1', endpoint: 'https://push.exemplo/2', p256dh: 'k2', auth: 'a2' },
    { id: 'i3', usuario_id: 'u9', endpoint: 'https://push.exemplo/3', p256dh: 'k3', auth: 'a3' },
  ];
  const enviados = [];
  definirEnviadorPush(async (inscricao, carga, opcoes) => {
    if (inscricao.endpoint.endsWith('/2')) throw Object.assign(new Error('Gone'), { statusCode: 410 });
    enviados.push({ inscricao, carga: JSON.parse(carga), opcoes });
  });
  const r = await processarRequisicao({ method: 'POST', headers: { 'x-webhook-secret': process.env.SUPABASE_WEBHOOK_SECRET }, rawBody: JSON.stringify({ tipo: 'push_pausas' }) });
  assert.equal(r.status, 200);
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].inscricao.endpoint, 'https://push.exemplo/1');
  assert.equal(enviados[0].carga.titulo, 'Hora da sua pausa: Almoço');
  assert.equal(enviados[0].opcoes.vapidDetails.publicKey, 'BPublica');
  assert.deepEqual(db.tabelas.push_inscricoes.map((i) => i.id).sort(), ['i1', 'i3']);
  const sem = await processarRequisicao({ method: 'POST', rawBody: JSON.stringify({ tipo: 'push_pausas' }) });
  assert.equal(sem.status, 401);
});

test('erros da Meta traduzidos e avisos da conta guardados no diário', async () => {
  assert.match(traduzirErroMeta(130497, 'restricted'), /não pode enviar mensagens para clientes deste país\. \(código 130497\)/);
  assert.equal(traduzirErroMeta(999999, 'Algo novo'), '999999 – Algo novo');
  await postMeta({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'account_update', value: { event: 'DISABLED_UPDATE', ban_info: { waba_ban_state: 'SCHEDULE_FOR_DISABLE' } } }] }] });
  assert.match(db.tabelas.webhook_registros.at(-1).detalhe, /account_update.*DISABLED_UPDATE/);
});

// ---------------------------------------------------------------- citação
test('cliente responde citando uma mensagem: a citação é ligada', async () => {
  await postMeta(eventoMensagem({ id: 'wamid.ORIGINAL' }));
  await postMeta(eventoMensagem({ id: 'wamid.RESPOSTA', texto: 'Isso!', citando: 'wamid.ORIGINAL' }));
  const original = db.tabelas.mensagens.find((m) => m.wa_message_id === 'wamid.ORIGINAL');
  const resposta = db.tabelas.mensagens.find((m) => m.wa_message_id === 'wamid.RESPOSTA');
  assert.equal(resposta.resposta_a, original.id);
});

test('citação de mensagem desconhecida não quebra a entrada', async () => {
  await postMeta(eventoMensagem({ id: 'wamid.X1', citando: 'wamid.NAO_EXISTE' }));
  assert.equal(db.tabelas.mensagens[0].resposta_a, null);
});

test('atendente responde citando: envio leva context.message_id', async () => {
  const m = criarConversaComPendente();
  db.tabelas.mensagens.push({ id: 'cit-1', empresa_id: EMPRESA, atendimento_id: 'at-1', remetente_tipo: 'cliente', conteudo: 'Pode ser terça?', wa_message_id: 'wamid.CLIENTE9', status_leitura: 'lida' });
  m.resposta_a = 'cit-1';
  await avisoEnvio(m.id);
  assert.deepEqual(chamadasMeta[0].corpo.context, { message_id: 'wamid.CLIENTE9' });
  assert.equal(chamadasMeta[0].corpo.text.body, 'Olá, tudo bem?');
});

// ---------------------------------------------------------------- NPS
function conversaEncerradaAguardandoNps(enviadoHaMs = 60_000) {
  db.tabelas.empresas = [{ id: EMPRESA, nps_agradecimento: 'Obrigado pela sua avaliação!' }];
  db.tabelas.contatos = [{ id: 'ct-1', empresa_id: EMPRESA, nome: 'Maria', ddi: '55', numero_telefone: '85988887777' }];
  db.tabelas.atendimentos = [{ id: 'at-nps', empresa_id: EMPRESA, contato_id: 'ct-1', canal_id: CANAL, status: 'encerrado',
    nps_status: 'aguardando', nps_enviado_em: new Date(Date.now() - enviadoHaMs).toISOString() }];
}

test('NPS: nota de 0 a 10 vai para o atendimento encerrado, com agradecimento e sem conversa nova', async () => {
  conversaEncerradaAguardandoNps();
  await postMeta(eventoMensagem({ id: 'wamid.NOTA', texto: ' 9 ' }));
  const at = db.tabelas.atendimentos;
  assert.equal(at.length, 1, 'não abre conversa nova');
  assert.deepEqual([at[0].nps_status, at[0].nps_nota], ['respondida', 9]);
  const msgs = db.tabelas.mensagens.filter((m) => m.atendimento_id === 'at-nps');
  assert.deepEqual(msgs.map((m) => `${m.remetente_tipo}:${m.conteudo}`), ['cliente:9', 'atendente:Obrigado pela sua avaliação!']);
});

test('NPS: resposta que não é nota abre conversa nova e marca a pesquisa como ignorada', async () => {
  conversaEncerradaAguardandoNps();
  await postMeta(eventoMensagem({ id: 'wamid.TXT', texto: 'Preciso remarcar' }));
  assert.equal(db.tabelas.atendimentos.find((a) => a.id === 'at-nps').nps_status, 'ignorada');
  assert.equal(db.tabelas.atendimentos.filter((a) => a.status === 'pendente').length, 1);
});

test('NPS: pesquisa com mais de 24 h é ignorada (conversa nova)', async () => {
  conversaEncerradaAguardandoNps(25 * 3600_000);
  await postMeta(eventoMensagem({ id: 'wamid.TARDE', texto: '10' }));
  assert.equal(db.tabelas.atendimentos.find((a) => a.id === 'at-nps').nps_nota, undefined);
  assert.equal(db.tabelas.atendimentos.filter((a) => a.status === 'pendente').length, 1);
});

// ---------------------------------------------------------------- mídias
test('foto recebida é baixada da Meta e guardada no Storage da empresa', async () => {
  const e = evento({
    contacts: [{ profile: { name: 'Maria' }, wa_id: '5585988887777' }],
    messages: [{ from: '5585988887777', id: 'wamid.FOTO', timestamp: agoraSeg(), type: 'image', image: { id: 'MIDIA_1', mime_type: 'image/jpeg', caption: 'Meu exame' } }],
  });
  await postMeta(e);
  const [m] = db.tabelas.mensagens;
  assert.equal(m.conteudo, '📷 Imagem: Meu exame');
  assert.match(m.midia_caminho, new RegExp(`^${EMPRESA}/[^/]+/wamid\\.FOTO\\.jpg$`));
  assert.equal(m.midia_mime, 'image/jpeg');
  assert.ok(db.arquivos.has(`midias/${m.midia_caminho}`));
});

test('o token da Meta nunca vai para um endereço de mídia fora dos domínios da Meta', async () => {
  const e = evento({
    contacts: [{ profile: { name: 'Maria' }, wa_id: '5585988887777' }],
    messages: [{ from: '5585988887777', id: 'wamid.FORA', timestamp: agoraSeg(), type: 'image', image: { id: 'MIDIA_FORA', mime_type: 'image/jpeg' } }],
  });
  await postMeta(e);
  assert.equal(chamadasFora.length, 0);
  const [m] = db.tabelas.mensagens;
  assert.equal(m.midia_caminho, undefined);
  assert.equal(m.conteudo, '📷 Imagem');
});

test('falha ao baixar a mídia não perde a mensagem', async () => {
  db.tabelas.canais_segredos = [];
  const e = evento({
    contacts: [{ profile: { name: 'Maria' }, wa_id: '5585988887777' }],
    messages: [{ from: '5585988887777', id: 'wamid.DOC', timestamp: agoraSeg(), type: 'document', document: { id: 'MIDIA_2', filename: 'laudo.pdf' } }],
  });
  await postMeta(e);
  const [m] = db.tabelas.mensagens;
  assert.equal(m.conteudo, '📄 Documento: laudo.pdf');
  assert.equal(m.midia_caminho, undefined);
});

test('documento do atendente vai para a Meta como link temporário, com nome e legenda', async () => {
  const m = criarConversaComPendente({ conteudo: 'Segue o preparo do exame' });
  Object.assign(m, { tipo: 'document', midia_caminho: `${EMPRESA}/at-1/preparo.pdf`, midia_mime: 'application/pdf', midia_nome: 'preparo.pdf' });
  await db.storage.from('midias').upload(m.midia_caminho, Buffer.from('pdf'));
  await avisoEnvio(m.id);
  const { corpo } = chamadasMeta[0];
  assert.equal(corpo.type, 'document');
  assert.deepEqual(corpo.document, {
    link: `https://storage.falso/midias/${EMPRESA}/at-1/preparo.pdf?token=t`, filename: 'preparo.pdf', caption: 'Segue o preparo do exame',
  });
});

test('áudio vai sem legenda; imagem sem legenda não manda o rótulo padrão', async () => {
  const a = criarConversaComPendente({ conteudo: '🎤 Áudio' });
  Object.assign(a, { tipo: 'audio', midia_caminho: `${EMPRESA}/at-1/a.ogg`, midia_mime: 'audio/ogg' });
  await db.storage.from('midias').upload(a.midia_caminho, Buffer.from('x'));
  await avisoEnvio(a.id);
  assert.deepEqual(chamadasMeta[0].corpo.audio, { link: `https://storage.falso/midias/${EMPRESA}/at-1/a.ogg?token=t` });
  const i = criarConversaComPendente({ conteudo: '📷 Imagem' });
  Object.assign(i, { tipo: 'image', midia_caminho: `${EMPRESA}/at-1/i.jpg`, midia_mime: 'image/jpeg' });
  await db.storage.from('midias').upload(i.midia_caminho, Buffer.from('x'));
  await avisoEnvio(i.id);
  assert.equal(chamadasMeta[1].corpo.image.caption, undefined);
});

test('mídia que sumiu do Storage vira erro claro, sem chamar a Meta', async () => {
  const m = criarConversaComPendente();
  Object.assign(m, { tipo: 'image', midia_caminho: `${EMPRESA}/at-1/sumiu.jpg`, midia_mime: 'image/jpeg' });
  await avisoEnvio(m.id);
  assert.equal(chamadasMeta.length, 0);
  assert.equal(m.status_leitura, 'erro');
  assert.match(m.erro_detalhe, /não encontrado/);
});

// ---------------------------------------------------------------- assinatura com o codinome
test('assinatura: com a opção ligada, texto e legenda saem com "*Codinome:*"; automáticas e modelos não', async () => {
  db.tabelas.empresas = [{ id: EMPRESA, assinar_mensagens: true }];
  db.tabelas.usuarios = [{ id: 'u-1', empresa_id: EMPRESA, nome: 'Ana Paula Souza', codinome: 'Ana' }];
  const t = criarConversaComPendente({ conteudo: 'Bom dia!' });
  Object.assign(t, { remetente_usuario_id: 'u-1', remetente_nome: 'Ana Paula Souza' });
  await avisoEnvio(t.id);
  assert.equal(chamadasMeta[0].corpo.text.body, '*Ana:*\nBom dia!');
  const i = criarConversaComPendente({ conteudo: 'Seu pedido' });
  Object.assign(i, { remetente_usuario_id: 'u-1', remetente_nome: 'Ana Paula Souza', tipo: 'image', midia_caminho: `${EMPRESA}/at-1/p.jpg`, midia_mime: 'image/jpeg' });
  await db.storage.from('midias').upload(i.midia_caminho, Buffer.from('x'));
  await avisoEnvio(i.id);
  assert.equal(chamadasMeta[1].corpo.image.caption, '*Ana:*\nSeu pedido');
  const auto = criarConversaComPendente({ conteudo: 'Olá! Você é o número 2 na fila.' });
  Object.assign(auto, { remetente_usuario_id: 'u-1', remetente_nome: 'Automático' });
  await avisoEnvio(auto.id);
  assert.equal(chamadasMeta[2].corpo.text.body, 'Olá! Você é o número 2 na fila.');
});

test('assinatura: desligada (padrão) ou sem codinome usa o comportamento esperado', async () => {
  db.tabelas.empresas = [{ id: EMPRESA, assinar_mensagens: false }];
  db.tabelas.usuarios = [{ id: 'u-1', empresa_id: EMPRESA, nome: 'Ana Paula Souza', codinome: 'Ana' }];
  const t = criarConversaComPendente({ conteudo: 'Oi' });
  Object.assign(t, { remetente_usuario_id: 'u-1', remetente_nome: 'Ana Paula Souza' });
  await avisoEnvio(t.id);
  assert.equal(chamadasMeta[0].corpo.text.body, 'Oi');
  db.tabelas.empresas[0].assinar_mensagens = true;
  db.tabelas.usuarios[0].codinome = null;
  const s = criarConversaComPendente({ conteudo: 'Oi de novo' });
  Object.assign(s, { remetente_usuario_id: 'u-1', remetente_nome: 'Ana Paula Souza' });
  await avisoEnvio(s.id);
  assert.equal(chamadasMeta[1].corpo.text.body, '*Ana Paula Souza:*\nOi de novo');
});

// ---------------------------------------------------------------- LGPD: arquivos removidos
test('varredura apaga do Storage os arquivos na fila da LGPD (inclusive os que já não existem)', async () => {
  await db.storage.from('midias').upload(`${EMPRESA}/at-1/exame.pdf`, Buffer.from('pdf'));
  db.tabelas.midias_remover = [
    { caminho: `${EMPRESA}/at-1/exame.pdf`, empresa_id: EMPRESA, pedido_em: new Date().toISOString() },
    { caminho: `${EMPRESA}/at-1/sumiu.jpg`, empresa_id: EMPRESA, pedido_em: new Date().toISOString() },
  ];
  const r = await varrerMensagens();
  assert.equal(r.midias_removidas, 2);
  assert.equal(db.arquivos.has(`midias/${EMPRESA}/at-1/exame.pdf`), false);
  assert.equal(db.tabelas.midias_remover.length, 0);
});

test('falha no Storage não derruba a varredura e mantém a fila para depois', async () => {
  db.tabelas.midias_remover = [{ caminho: `${EMPRESA}/at-1/x.pdf`, empresa_id: EMPRESA, pedido_em: new Date().toISOString() }];
  db.storage.falhar = 'Storage indisponível';
  try {
    const r = await varrerMensagens();
    assert.equal(r.midias_removidas, 0);
    assert.equal(db.tabelas.midias_remover.length, 1);
  } finally {
    db.storage.falhar = null;
  }
});

// ---------------------------------------------------------------- funções do WhatsApp
const acaoBanco = (corpo) => processarRequisicao({
  method: 'POST', headers: { 'x-webhook-secret': process.env.SUPABASE_WEBHOOK_SECRET }, rawBody: JSON.stringify(corpo),
});

function conversaComMensagemDoCliente() {
  criarConversaComPendente();
  db.tabelas.mensagens = [{
    id: 'msg-cli', empresa_id: EMPRESA, atendimento_id: 'at-1', remetente_tipo: 'cliente', conteudo: 'Oi',
    status_leitura: 'entregue', wa_message_id: 'wamid.CLI1', enviado_em: new Date().toISOString(),
  }];
  return db.tabelas.mensagens[0];
}

test('reação do cliente marca a mensagem reagida, sem criar mensagem nem atendimento', async () => {
  const m = conversaComMensagemDoCliente();
  const reacao = (emoji) => evento({
    contacts: [{ profile: { name: 'Maria' }, wa_id: '5585988887777' }],
    messages: [{ from: '5585988887777', id: `wamid.R${emoji.length}`, timestamp: agoraSeg(), type: 'reaction', reaction: { message_id: 'wamid.CLI1', emoji } }],
  });
  await postMeta(reacao('❤️'));
  assert.equal(m.reacao_cliente, '❤️');
  assert.equal(db.tabelas.mensagens.length, 1);
  assert.equal(db.tabelas.atendimentos.length, 1);
  await postMeta(reacao(''));
  assert.equal(m.reacao_cliente, null);
});

test('localização e contato recebidos guardam os dados para o cartão do painel', async () => {
  await postMeta(evento({
    contacts: [{ profile: { name: 'Maria' }, wa_id: '5585988887777' }],
    messages: [
      { from: '5585988887777', id: 'wamid.LOC', timestamp: agoraSeg(), type: 'location', location: { latitude: -5.79, longitude: -35.2, name: 'Clínica', address: 'Rua A, 10' } },
      { from: '5585988887777', id: 'wamid.VCF', timestamp: agoraSeg(), type: 'contacts', contacts: [{ name: { formatted_name: 'João Filho' }, phones: [{ phone: '+55 84 99999-0000', wa_id: '5584999990000', type: 'CELL' }] }] },
    ],
  }));
  const loc = db.tabelas.mensagens.find((x) => x.wa_message_id === 'wamid.LOC');
  assert.deepEqual(loc.dados, { latitude: -5.79, longitude: -35.2, nome: 'Clínica', endereco: 'Rua A, 10' });
  const vcf = db.tabelas.mensagens.find((x) => x.wa_message_id === 'wamid.VCF');
  assert.equal(vcf.dados.contatos[0].nome, 'João Filho');
  assert.equal(vcf.dados.contatos[0].telefones[0].wa_id, '5584999990000');
});

test('reação da equipe vai à Meta como type reaction (e vazia para tirar)', async () => {
  const m = conversaComMensagemDoCliente();
  m.reacao_equipe = '👍';
  const r = await acaoBanco({ tipo: 'reacao', mensagem_id: 'msg-cli' });
  assert.equal(r.status, 200);
  assert.deepEqual(chamadasMeta[0].corpo, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '5585988887777',
    type: 'reaction', reaction: { message_id: 'wamid.CLI1', emoji: '👍' },
  });
  m.reacao_equipe = null;
  await acaoBanco({ tipo: 'reacao', mensagem_id: 'msg-cli' });
  assert.equal(chamadasMeta[1].corpo.reaction.emoji, '');
});

test('ticks azuis: marca como lida a última do cliente uma vez só; "digitando" manda o indicador', async () => {
  conversaComMensagemDoCliente();
  await acaoBanco({ tipo: 'lido', atendimento_id: 'at-1' });
  assert.deepEqual(chamadasMeta[0].corpo, { messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.CLI1' });
  assert.equal(db.tabelas.atendimentos[0].lido_wa_id, 'wamid.CLI1');
  await acaoBanco({ tipo: 'lido', atendimento_id: 'at-1' });
  assert.equal(chamadasMeta.length, 1);
  await acaoBanco({ tipo: 'digitando', atendimento_id: 'at-1' });
  assert.deepEqual(chamadasMeta[1].corpo.typing_indicator, { type: 'text' });
});

test('ações do painel exigem o segredo do banco', async () => {
  const r = await processarRequisicao({ method: 'POST', rawBody: JSON.stringify({ tipo: 'lido', atendimento_id: 'at-1' }) });
  assert.equal(r.status, 401);
});

test('horários de entrega e leitura ficam gravados (sem sobrescrever) para "Dados da mensagem"', async () => {
  const m = criarConversaComPendente();
  await avisoEnvio(m.id);
  const ts = (seg) => String(Math.floor(Date.now() / 1000) - seg);
  await postMeta(evento({ statuses: [{ id: m.wa_message_id, status: 'read', timestamp: ts(10), recipient_id: '5585988887777' }] }));
  assert.equal(m.lida_em, new Date((Number(ts(10))) * 1000).toISOString());
  assert.ok(m.entregue_em, 'lida implica entregue');
  const entregueAntes = m.entregue_em;
  await postMeta(evento({ statuses: [{ id: m.wa_message_id, status: 'delivered', timestamp: ts(60), recipient_id: '5585988887777' }] }));
  assert.equal(m.entregue_em, entregueAntes);
  assert.equal(m.status_leitura, 'lida');
});

// ---------------------------------------------------------------- botões e listas (assistente) e lembrete
const eventoInterativo = (interactive, id = 'wamid.TOQUE1') => evento({
  contacts: [{ profile: { name: 'Maria Cliente' }, wa_id: '5585988887777' }],
  messages: [{ from: '5585988887777', id, timestamp: agoraSeg(), type: 'interactive', interactive }],
});

test('toque em botão e em item de lista guarda a opção escolhida', async () => {
  await postMeta(eventoInterativo({ type: 'button_reply', button_reply: { id: 'op:abcd1234|1', title: 'Concordo' } }));
  await postMeta(eventoInterativo({ type: 'list_reply', list_reply: { id: 'op:abcd1234|2', title: 'qua, 10/12 às 08:30', description: 'Dr. X' } }, 'wamid.TOQUE2'));
  const [b, l] = db.tabelas.mensagens;
  assert.deepEqual([b.conteudo, b.tipo, b.dados], ['Concordo', 'interactive', { resposta_id: 'op:abcd1234|1', resposta_titulo: 'Concordo' }]);
  assert.deepEqual([l.conteudo, l.dados.resposta_id], ['qua, 10/12 às 08:30', 'op:abcd1234|2']);
});

test('botão de modelo (lembrete) guarda o payload', async () => {
  await postMeta(evento({
    contacts: [{ profile: { name: 'Maria Cliente' }, wa_id: '5585988887777' }],
    messages: [{ from: '5585988887777', id: 'wamid.BTN1', timestamp: agoraSeg(), type: 'button', button: { text: 'Confirmar', payload: 'lembrete:confirmar:c-1' } }],
  }));
  const [m] = db.tabelas.mensagens;
  assert.deepEqual([m.conteudo, m.dados.resposta_id], ['Confirmar', 'lembrete:confirmar:c-1']);
});

test('mensagem automática com até 3 opções sai como botões', async () => {
  const m = criarConversaComPendente({ conteudo: 'Você concorda?\n\n*1* - Concordo\n*2* - Não concordo' });
  m.dados = { interativo: { tipo: 'botoes', corpo: 'Você concorda?', ref: 'abcd1234', opcoes: [{ n: 1, titulo: 'Concordo' }, { n: 2, titulo: 'Não concordo' }] } };
  await avisoEnvio(m.id);
  const { corpo } = chamadasMeta[0];
  assert.equal(corpo.type, 'interactive');
  assert.deepEqual(corpo.interactive, { type: 'button', body: { text: 'Você concorda?' },
    action: { buttons: [{ type: 'reply', reply: { id: 'op:abcd1234|1', title: 'Concordo' } }, { type: 'reply', reply: { id: 'op:abcd1234|2', title: 'Não concordo' } }] } });
  assert.equal(m.status_leitura, 'enviada');
});

test('mais opções saem como lista, com título e descrição nos limites da Meta', async () => {
  const m = criarConversaComPendente({ conteudo: 'Escolha o horário' });
  m.dados = { interativo: { tipo: 'lista', corpo: 'Escolha o *horário*:', ref: 'ffff0000', opcoes: [
    { n: 1, titulo: 'qua, 10/12 às 08:00', descricao: 'Dr. Outro' }, { n: 2, titulo: 'x'.repeat(30) }, { n: 9, titulo: 'Ver mais horários' }, { n: 0, titulo: 'Voltar ao início' }] } };
  await avisoEnvio(m.id);
  const { interactive } = chamadasMeta[0].corpo;
  assert.equal(interactive.type, 'list');
  assert.equal(interactive.action.button, 'Ver opções');
  const linhas = interactive.action.sections[0].rows;
  assert.deepEqual(linhas[0], { id: 'op:ffff0000|1', title: 'qua, 10/12 às 08:00', description: 'Dr. Outro' });
  assert.equal(linhas[1].title.length, 24);
  assert.equal(linhas[3].id, 'op:ffff0000|0');
});

test('se a Meta recusar os botões, a mesma mensagem sai como texto numerado', async () => {
  const m = criarConversaComPendente({ conteudo: 'Você concorda?\n\n*1* - Concordo\n*2* - Não concordo' });
  m.dados = { interativo: { tipo: 'botoes', corpo: 'Você concorda?', ref: 'abcd1234', opcoes: [{ n: 1, titulo: 'Concordo' }, { n: 2, titulo: 'Não concordo' }] } };
  let n = 0;
  respostaMeta = () => (n++ === 0 ? { status: 400, corpo: { error: { code: 131009, message: 'Parameter value is not valid' } } }
    : { status: 200, corpo: { messages: [{ id: 'wamid.TEXTO' }] } });
  await avisoEnvio(m.id);
  assert.equal(chamadasMeta.length, 2);
  assert.equal(chamadasMeta[1].corpo.type, 'text');
  assert.match(chamadasMeta[1].corpo.text.body, /\*1\* - Concordo/);
  assert.deepEqual([m.status_leitura, m.wa_message_id], ['enviada', 'wamid.TEXTO']);
});

test('lembrete sai como modelo com um payload em cada botão', async () => {
  const m = criarConversaComPendente({ conteudo: 'Olá, Ana! Lembrete…' });
  db.tabelas.modelos_mensagem = [{ id: 'mod-l', empresa_id: EMPRESA, canal_id: CANAL, nome: 'lembrete_vespera', idioma: 'pt_BR', status: 'APPROVED' }];
  Object.assign(m, { tipo: 'template', modelo_id: 'mod-l', modelo_parametros: ['Ana'],
    dados: { lembrete_consulta: 'c-1', botoes_payload: ['lembrete:confirmar:c-1', 'lembrete:remarcar:c-1', null] } });
  await avisoEnvio(m.id);
  assert.deepEqual(chamadasMeta[0].corpo.template.components, [
    { type: 'body', parameters: [{ type: 'text', text: 'Ana' }] },
    { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'lembrete:confirmar:c-1' }] },
    { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: 'lembrete:remarcar:c-1' }] },
  ]);
});

test('modelo pedido com botões vai para a Meta com respostas rápidas', async () => {
  db.tabelas.modelos_pedidos = [{ id: 'ped-b', empresa_id: EMPRESA, canal_id: CANAL, nome: 'lembrete_vespera', idioma: 'pt_BR', categoria: 'UTILITY',
    corpo: 'Olá {{1}}, sua consulta é amanhã. Confirma?', exemplos: ['Maria'], botoes: ['Confirmar', 'Remarcar', 'Cancelar'], status: 'pendente' }];
  await comSegredo({ tipo: 'criar_modelo', pedido_id: 'ped-b' });
  const chamada = chamadasMeta.find((c) => c.url.includes('/WABA_A/message_templates'));
  assert.deepEqual(chamada.corpo.components[1], { type: 'BUTTONS', buttons: [
    { type: 'QUICK_REPLY', text: 'Confirmar' }, { type: 'QUICK_REPLY', text: 'Remarcar' }, { type: 'QUICK_REPLY', text: 'Cancelar' }] });
});

// ---------------------------------------------------------------- alerta de pausa no computador
test('agente de pausa: token com formato errado é recusado sem consultar o banco', async () => {
  const { processarAgentePausa } = await import('../webhook.js');
  let chamou = false;
  db.rpcRespostas = { agente_pausa_estado: () => { chamou = true; return {}; } };
  for (const auth of [undefined, 'Bearer ', 'Bearer abc', `Basic lzp_${'a'.repeat(64)}`, `Bearer lzp_${'A'.repeat(64)}`]) {
    const r = await processarAgentePausa({ method: 'GET', headers: auth ? { authorization: auth } : {} });
    assert.equal(r.status, 401);
    assert.equal(r.body.erro, 'token_invalido');
  }
  assert.equal(chamou, false);
});

test('agente de pausa: o banco recebe só o SHA-256 do token e a versão do executável', async () => {
  const { processarAgentePausa } = await import('../webhook.js');
  const token = `lzp_${'0123456789abcdef'.repeat(4)}`;
  let recebido;
  db.rpcRespostas = { agente_pausa_estado: (args) => { recebido = args; return { em_pausa: true, pausa_motivo: 'Almoço', pausa_limite_min: 60 }; } };
  const r = await processarAgentePausa({ method: 'GET', headers: { authorization: `Bearer ${token}`, 'x-ligazap-agente': '1.0.0' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.pausa_motivo, 'Almoço');
  assert.equal(recebido.p_token_hash, crypto.createHash('sha256').update(token).digest('hex'));
  assert.ok(!JSON.stringify(recebido).includes(token), 'o token em texto nunca vai ao banco');
  assert.equal(recebido.p_versao, '1.0.0');
});

test('agente de pausa: token revogado = 401; falha do banco = 503; método errado = 405', async () => {
  const { processarAgentePausa } = await import('../webhook.js');
  const headers = { authorization: `Bearer lzp_${'f'.repeat(64)}` };
  db.rpcRespostas = { agente_pausa_estado: null };
  let r = await processarAgentePausa({ method: 'GET', headers });
  assert.equal(r.status, 401);
  assert.equal(r.body.erro, 'token_revogado');
  db.rpcRespostas = {};
  r = await processarAgentePausa({ method: 'GET', headers });
  assert.equal(r.status, 503);
  r = await processarAgentePausa({ method: 'DELETE', headers });
  assert.equal(r.status, 405);
});

test('agente de pausa: botões "Iniciar pausa agora" e "Adiar 5 min" pelo POST', async () => {
  const { processarAgentePausa } = await import('../webhook.js');
  const token = `lzp_${'ab'.repeat(32)}`;
  const headers = { authorization: `Bearer ${token}` };
  const escala = '11111111-2222-4333-8444-555555555555';
  let recebido;
  db.rpcRespostas = { agente_pausa_acao: (a) => { recebido = a; return { ok: true, mensagem: 'Pausa adiada por 5 minutos.' }; } };
  let r = await processarAgentePausa({ method: 'POST', headers, body: JSON.stringify({ acao: 'adiar', escala_id: escala }) });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.deepEqual(recebido, { p_token_hash: crypto.createHash('sha256').update(token).digest('hex'), p_acao: 'adiar', p_escala_id: escala });
  // Pedido malformado não chega ao banco
  recebido = undefined;
  for (const body of ['', 'x', JSON.stringify({ acao: 'apagar', escala_id: escala }), JSON.stringify({ acao: 'iniciar', escala_id: '1 or 1=1' })]) {
    r = await processarAgentePausa({ method: 'POST', headers, body });
    assert.equal(r.status, 400);
  }
  assert.equal(recebido, undefined);
  // Regra do banco = 422 com a mensagem; token revogado = 401
  db.rpcRespostas = { agente_pausa_acao: () => { throw Object.assign(new Error('Pausa fora do horário permitido.'), { code: '22023' }); } };
  r = await processarAgentePausa({ method: 'POST', headers, body: JSON.stringify({ acao: 'iniciar', escala_id: escala }) });
  assert.equal(r.status, 422);
  assert.equal(r.body.mensagem, 'Pausa fora do horário permitido.');
  db.rpcRespostas = { agente_pausa_acao: null };
  r = await processarAgentePausa({ method: 'POST', headers, body: JSON.stringify({ acao: 'iniciar', escala_id: escala }) });
  assert.equal(r.status, 401);
  assert.equal(r.body.erro, 'token_revogado');
});

// ---------------------------------------------------------------- tela de entrada por empresa
test('tela de entrada: chave inválida é recusada sem consultar o banco', async () => {
  const { processarMarca } = await import('../webhook.js');
  let chamou = false;
  db.rpcRespostas = { marca_publica: () => { chamou = true; return null; } };
  for (const url of ['/api/marca', '/api/marca?chave=', '/api/marca?chave=a', '/api/marca?chave=padrao',
    '/api/marca?chave=liga%27--', `/api/marca?chave=${'x'.repeat(41)}`]) {
    const r = await processarMarca({ method: 'GET', url });
    assert.equal(r.status, 400, url);
  }
  assert.equal(chamou, false);
});

test('tela de entrada: devolve os textos com cache; inexistente = 404; falha = 503 sem cache', async () => {
  const { processarMarca } = await import('../webhook.js');
  let recebido;
  db.rpcRespostas = { marca_publica: (a) => { recebido = a; return { organizacao: 'Clínica Exemplo' }; } };
  let r = await processarMarca({ method: 'GET', url: '/api/marca?chave=Clinica-Exemplo' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { chave: 'clinica-exemplo', marca: { organizacao: 'Clínica Exemplo' } });
  assert.equal(recebido.p_chave, 'clinica-exemplo');
  assert.equal(r.cache, 'no-cache', 'sem cache na CDN: a mudança aparece na próxima abertura');
  assert.match(r.etag, /^"[A-Za-z0-9_-]{27}"$/);
  const r304 = await processarMarca({ method: 'GET', url: '/api/marca?chave=clinica-exemplo', headers: { 'if-none-match': `W/${r.etag}` } });
  assert.equal(r304.status, 304, 'sem mudança, o navegador revalida e recebe 304 vazio');
  assert.equal(r304.body, null);
  db.rpcRespostas = { marca_publica: () => ({ organizacao: 'Clínica Exemplo 2' }) };
  const mudou = await processarMarca({ method: 'GET', url: '/api/marca?chave=clinica-exemplo', headers: { 'if-none-match': r.etag } });
  assert.equal(mudou.status, 200, 'depois de salvar no painel, o ETag muda e o texto novo vem na hora');
  assert.notEqual(mudou.etag, r.etag);
  db.rpcRespostas = { marca_publica: null };
  r = await processarMarca({ method: 'GET', url: '/api/marca?chave=sumiu' });
  assert.equal(r.status, 404);
  db.rpcRespostas = {};
  r = await processarMarca({ method: 'GET', url: '/api/marca?chave=liga' });
  assert.equal(r.status, 503);
  assert.equal(r.cache, 'no-store');
  r = await processarMarca({ method: 'POST', url: '/api/marca?chave=liga' });
  assert.equal(r.status, 405);
});

// ---------------------------------------------------------------- eventos do sistema do hospital
const EMP_UUID = '11111111-2222-4333-8444-555555555555';
const SEG_EV = 'segredo-dos-eventos-123';
function eventoAgenda(dados = {}, extra = {}) {
  const corpo = JSON.stringify({ event_id: 'ev-1', event_type: 'appointment.authorization_requested', tenant_id: 't', occurred_at: new Date().toISOString(),
    data: { id: 'ag-1', paciente: { nome: 'Maria', telefone: '+5584999990001' }, mensagem_whatsapp: 'Pedimos a autorização.', ...dados }, ...extra });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SEG_EV).update(`${t}.${corpo}`).digest('hex');
  return { corpo, assinatura: `t=${t},v1=${v1}`, t };
}
const postarEvento = (rawBody, assinatura, empresa = EMP_UUID) =>
  processarRequisicao({ method: 'POST', query: { empresa }, headers: { 'x-ligasystem-signature': assinatura, 'content-type': 'application/json' }, rawBody });

test('eventos da agenda: assinatura válida chega ao banco com telefone e mensagem; o diário não guarda dados do paciente', async () => {
  let recebido;
  db.rpcRespostas = { segredo_eventos_agenda: SEG_EV, receber_evento_agenda: (a) => { recebido = a; return 'enviado'; } };
  const { corpo, assinatura } = eventoAgenda();
  const r = await postarEvento(corpo, assinatura);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, resultado: 'enviado' });
  assert.deepEqual(recebido, { p_empresa_id: EMP_UUID, p_evento_id: 'ev-1', p_tipo: 'appointment.authorization_requested',
    p_telefone: '+5584999990001', p_mensagem: 'Pedimos a autorização.', p_dados: null });
  const diario = db.tabelas.webhook_registros.at(-1);
  assert.equal(diario.origem, 'agenda-eventos');
  assert.equal(diario.detalhe, 'appointment.authorization_requested: enviado');
  assert.doesNotMatch(JSON.stringify(db.tabelas.webhook_registros), /99990001|Pedimos/);
});

test('eventos da agenda: assinatura errada, antiga, sem empresa ou sem segredo são recusadas sem chegar ao banco', async () => {
  let chamou = false;
  db.rpcRespostas = { segredo_eventos_agenda: SEG_EV, receber_evento_agenda: () => { chamou = true; return 'enviado'; } };
  const { corpo, assinatura, t } = eventoAgenda();
  assert.equal((await postarEvento(corpo + ' ', assinatura)).status, 401, 'corpo alterado');
  const velha = `t=${t - 600},v1=${crypto.createHmac('sha256', SEG_EV).update(`${t - 600}.${corpo}`).digest('hex')}`;
  assert.equal((await postarEvento(corpo, velha)).status, 401, 'mais de 5 min');
  const outra = `t=${t},v1=${crypto.createHmac('sha256', 'outro-segredo-qualquer').update(`${t}.${corpo}`).digest('hex')}`;
  assert.equal((await postarEvento(corpo, outra)).status, 401, 'outro segredo');
  assert.equal((await postarEvento(corpo, 'lixo')).status, 401, 'cabeçalho mal formado');
  assert.equal((await postarEvento(corpo, assinatura, 'emp-1')).status, 400, 'empresa não é uuid');
  assert.equal((await postarEvento(corpo, assinatura, '')).status, 400, 'sem empresa');
  db.rpcRespostas.segredo_eventos_agenda = null;
  assert.equal((await postarEvento(corpo, assinatura)).status, 401, 'empresa sem segredo');
  assert.equal(chamou, false);
});

test('eventos da agenda: sem mensagem vai nulo; evento inválido = 400; erro do banco = 500 (o hospital reenvia)', async () => {
  let recebido;
  db.rpcRespostas = { segredo_eventos_agenda: SEG_EV, receber_evento_agenda: (a) => { recebido = a; return 'sem_mensagem'; } };
  let ev = eventoAgenda({ mensagem_whatsapp: undefined }, { event_type: 'patient.deceased' });
  let r = await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(r.status, 200);
  assert.equal(recebido.p_mensagem, null);
  ev = eventoAgenda({}, { event_type: 'invalido' });
  assert.equal((await postarEvento(ev.corpo, ev.assinatura)).status, 400);
  db.rpcRespostas.receber_evento_agenda = () => { throw new Error('falhou'); };
  ev = eventoAgenda();
  r = await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(r.status, 500);
});

test('eventos da agenda: o lembrete do dia leva ao banco só o id, o protocolo e o início do agendamento', async () => {
  let recebido;
  db.rpcRespostas = { segredo_eventos_agenda: SEG_EV, receber_evento_agenda: (a) => { recebido = a; return 'enviado'; } };
  let ev = eventoAgenda({ id: 'ag-77', protocolo: 'ONC-2026-000077', inicio: '2026-12-15T13:00:00.000Z', prontuario: 'PR-1' }, { event_type: 'appointment.same_day_reminder' });
  assert.equal((await postarEvento(ev.corpo, ev.assinatura)).status, 200);
  assert.deepEqual(recebido.p_dados, { id: 'ag-77', protocolo: 'ONC-2026-000077', inicio: '2026-12-15T13:00:00.000Z' });
  ev = eventoAgenda({}, { event_type: 'appointment.reminder' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(recebido.p_dados, null, 'outros eventos não guardam dados');
});

test('eventos da agenda: ofertas de vaga levam ao banco o tipo, o id, o prazo e (sobreaviso) o slot_token, sem dados do paciente', async () => {
  let recebido;
  db.rpcRespostas = { segredo_eventos_agenda: SEG_EV, receber_evento_agenda: (a) => { recebido = a; return 'enviado'; } };
  let ev = eventoAgenda({ oferta_id: 'of-1', waitlist_id: 'w-1', responder_ate: '2026-12-15T13:00:00.000Z' }, { event_type: 'waitlist.slot_offered' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.deepEqual(recebido.p_dados, { tipo: 'lista_espera', id: 'of-1', responder_ate: '2026-12-15T13:00:00.000Z', slot_token: null });
  ev = eventoAgenda({ oferta_id: 'of-2', responder_ate: '2026-12-15T14:00:00.000Z' }, { event_type: 'appointment.earlier_slot_offered' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(recebido.p_dados.tipo, 'antecipacao');
  ev = eventoAgenda({ sobreaviso_id: 'sb-1', slot_token: 'tok-1', vaga: { inicio: '2026-12-15T15:00:00.000Z' } }, { event_type: 'standby.slot_available' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.deepEqual(recebido.p_dados, { tipo: 'sobreaviso', id: 'sb-1', responder_ate: '2026-12-15T15:00:00.000Z', slot_token: 'tok-1' });
  ev = eventoAgenda({}, { event_type: 'waitlist.slot_offered' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(recebido.p_dados, null, 'oferta sem id não guarda dados');
});

test('eventos da agenda: avisos de resposta livre levam o tipo, o id e um resumo sem nome nem telefone do paciente', async () => {
  let recebido;
  db.rpcRespostas = { segredo_eventos_agenda: SEG_EV, receber_evento_agenda: (a) => { recebido = a; return 'enviado'; } };
  const paciente = { nome: 'Maria Teste', telefone: '+5584999990001', prontuario: 'PR-1' };
  let ev = eventoAgenda({ retorno_id: 'rt-1', procedimento: 'Consulta - Oncologia', prazo: '2026-12-29', paciente, mensagem_whatsapp: 'Olá' },
    { event_type: 'discharge.followup_needed' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.deepEqual(recebido.p_dados, { tipo: 'retorno_pos_alta', id: 'rt-1',
    resumo: 'Retorno pós-alta: marcar Consulta - Oncologia até 29/12/2026 (aba Retorno pós-alta do sistema do hospital).' });
  ev = eventoAgenda({ pedido_id: 'lg-1', assunto: 'resultado', tentativas: 3, paciente, mensagem_whatsapp: 'Olá' }, { event_type: 'callback.unreachable' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(recebido.p_dados.tipo, 'ligacao_sem_sucesso');
  assert.match(recebido.p_dados.resumo, /resultado de exame\): 3 tentativas/);
  ev = eventoAgenda({ id: 'ag-9', procedimento: 'Colonoscopia', inicio_local: '16/12/2026 08:00', paciente,
    acompanhante: { idade_minima: 18, motivo: 'Sedação', informado: false }, mensagem_whatsapp: 'Olá' }, { event_type: 'appointment.companion_reminder' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(recebido.p_dados.tipo, 'acompanhante');
  assert.match(recebido.p_dados.resumo, /Colonoscopia em 16\/12\/2026 08:00, acompanhante de 18 anos ou mais \(Sedação\)/);
  for (const r of [recebido.p_dados.resumo]) assert.ok(!r.includes('Maria') && !r.includes('99990001'), 'sem dados do paciente');
  ev = eventoAgenda({ id: 'ag-10', protocolo: 'AG-2026-000010', procedimento: { codigo: 'C1', nome: 'Consulta - Oncologia' }, inicio_local: '20/12/2026 09:00',
    paciente, mensagem_whatsapp: 'Sentimos a sua falta.' }, { event_type: 'appointment.no_show' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.deepEqual(recebido.p_dados, { tipo: 'falta', id: 'ag-10',
    resumo: 'Falta: Consulta - Oncologia em 20/12/2026 09:00 (protocolo AG-2026-000010). Combine a remarcação com o paciente (aba Faltosos do sistema do hospital).' });
  ev = eventoAgenda({ paciente }, { event_type: 'callback.unreachable' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(recebido.p_dados, null, 'aviso sem id não guarda dados');
  // convites: a resposta vai à equipe com o assunto (rastreamento e reativação usam o id do evento)
  ev = eventoAgenda({ paciente, rastreamento: { programa: 'mama', exame: 'Mamografia' }, mensagem_whatsapp: 'Responda para agendar.' }, { event_type: 'screening.invitation' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.equal(recebido.p_dados.tipo, 'rastreamento');
  assert.equal(recebido.p_dados.id, recebido.p_evento_id);
  assert.match(recebido.p_dados.resumo, /Convite do rastreamento: Mamografia \(mama\)/);
  ev = eventoAgenda({ pendencia_id: 'vc-1', prazo: '2026-12-30T10:00:00Z', procedimento: 'Consulta - Hematologia', paciente, mensagem_whatsapp: 'Olá' }, { event_type: 'lab.critical_followup' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.deepEqual([recebido.p_dados.tipo, recebido.p_dados.id], ['valor_critico', 'vc-1']);
  assert.match(recebido.p_dados.resumo, /marcar Consulta - Hematologia até 30\/12\/2026/);
  ev = eventoAgenda({ agendamento_id: 'ag-77', protocolo: 'AG-77', procedimento: 'Tomografia', paciente, mensagem_whatsapp: 'Laudo pronto' }, { event_type: 'report.ready' });
  await postarEvento(ev.corpo, ev.assinatura);
  assert.deepEqual([recebido.p_dados.tipo, recebido.p_dados.id], ['laudo', 'ag-77']);
  for (const [tp, d] of [['patient.reactivation', { especialidade: 'Cardiologia' }], ['task_force.invitation', { waitlist_id: 'w-1', mutirao: { procedimento: 'Catarata', data: '2027-01-10' } }],
    ['fit_in_request.declined', { pedido: { codigo: 'PE-1', procedimento: 'Consulta' } }]]) {
    ev = eventoAgenda({ ...d, paciente, mensagem_whatsapp: 'Olá' }, { event_type: tp });
    await postarEvento(ev.corpo, ev.assinatura);
    assert.ok(recebido.p_dados?.id && !recebido.p_dados.resumo.includes('Maria') && !recebido.p_dados.resumo.includes('99990001'), tp);
  }
});
