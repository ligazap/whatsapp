/**
 * Testes do conector de API sem código (backend/conector.js), com API do hospital simulada.
 * Rodar: cd backend && npm test
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { criarSupabaseFalso } from './supabase-falso.js';
import {
  renderizar, resolverOrigem, aplicarCampos, extrairItens, ipInterno, chamar, sincronizarIntegracoes, testarIntegracao,
} from '../conector.js';

process.env.SUPABASE_WEBHOOK_SECRET = 'segredo-do-banco';

const EMP = 'emp-1';
const ATIVADO = '2026-01-01T00:00:00.000Z';
let db;
let chamadas;
let resposta;          // (url, opcoes) => { status, corpo }
const resolver = async () => [{ address: '203.0.113.10' }];   // IP público de documentação
const fetchImpl = async (url, opcoes) => {
  chamadas.push({ url, ...opcoes, corpo: opcoes.body ? JSON.parse(opcoes.body) : undefined });
  const r = resposta(url, opcoes);
  return new Response(r.corpo === undefined ? '' : JSON.stringify(r.corpo), { status: r.status ?? 200 });
};
const opcoes = { fetchImpl, resolver };

function cfgBase(extra = {}) {
  return {
    empresa_id: EMP, ativo: true, base_url: 'https://api.hospital.exemplo/v1', auth_tipo: 'bearer', auth_header: 'X-Api-Key',
    timeout_s: 5, ativado_em: ATIVADO, sincronizar_catalogo: false, sincronizar_ocupados: false, ocupados_dias: 30,
    valores: { status: { confirmada: 'CONF', cancelada: 'CANC' } },
    operacoes: {
      criarAgendamento: { metodo: 'POST', caminho: '/agendamentos', corpo: { paciente: { nome: '{{paciente_nome}}', cpf: '{{paciente_cpf}}' }, medico: '{{profissional_id}}', data: '{{data}}', hora: '{{hora}}' }, campos: { externo_id: 'dados.codigo' } },
      cancelarAgendamento: { metodo: 'DELETE', caminho: '/agendamentos/{{externo_id}}' },
      atualizarStatus: { metodo: 'PATCH', caminho: '/agendamentos/{{externo_id}}', corpo: { situacao: '{{status|status}}' } },
      listarEspecialidades: { metodo: 'GET', caminho: '/especialidades', lista: 'content', campos: { id: 'codigo', nome: 'descricao' } },
      listarOcupados: { metodo: 'GET', caminho: '/ocupados', query: { de: '{{dataInicio}}', ate: '{{dataFim}}' } },
    },
    ...extra,
  };
}

beforeEach(() => {
  chamadas = [];
  resposta = () => ({ status: 200, corpo: { dados: { codigo: 'H-1' } } });
  db = criarSupabaseFalso({
    integracoes_api: [cfgBase()],
    empresas: [{ id: EMP, fuso: 'America/Fortaleza' }],
    profissionais: [{ id: 'p1', nome: 'Dra. Exemplo', externo_id: 'MED-9' }],
    especialidades: [{ id: 'e1', nome: 'Cardiologia', externo_id: 'CARD' }],
    consultas: [{ id: 'c1', externo_id: null, profissional_id: 'p1', especialidade_id: 'e1', convenio_id: null }],
    agenda_eventos: [],
  });
  db.rpcRespostas = { segredo_integracao: 'chave-secreta' };
});

function evento(id, tipo, dados = {}, extra = {}) {
  return { id, empresa_id: EMP, consulta_id: 'c1', tipo, dados: { inicio: '2026-12-10T12:30:00Z', fim: '2026-12-10T13:00:00Z', paciente_nome: 'Paciente Teste', paciente_cpf: '52998224725', ...dados }, tentativas: 0, processado_em: null, criado_em: '2026-12-01T00:00:00Z', ...extra };
}

// ---------------------------------------------------------------- linguagem de mapeamento
test('mapeamento: {{param}}, tradução, alternativas e campos com ponto', () => {
  const valores = { status: { confirmada: 'CONF' } };
  assert.deepEqual(renderizar({ a: '{{x}}', b: 'Olá {{x}}', c: '{{vazio}}', d: '{{s|status}}', e: ['{{x}}'] }, { x: 7, s: 'confirmada' }, valores),
    { a: 7, b: 'Olá 7', d: 'CONF', e: [7] });
  assert.equal(renderizar('/a/{{id}}', { id: '../b?x=1' }, {}, { codificar: true }), '/a/..%2Fb%3Fx%3D1');
  assert.equal(resolverOrigem({ b: { c: 'ok' } }, 'a||b.c'), 'ok');
  assert.equal(resolverOrigem({ sit: 'confirmada' }, 'sit|status', valores), 'CONF');
  assert.deepEqual(aplicarCampos({ codigo: 1, descricao: 'X', outro: 2 }, { id: 'codigo', nome: 'descricao' }), { id: 1, nome: 'X' });
  assert.deepEqual(extrairItens({ content: [{ a: 1 }] }, 'content'), [{ a: 1 }]);
  assert.deepEqual(extrairItens({ a: 1 }, ''), [{ a: 1 }]);
});

test('endereços internos são reconhecidos', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(ipInterno(ip), true, ip);
  }
  for (const ip of ['203.0.113.10', '8.8.8.8', '2001:4860::8888']) assert.equal(ipInterno(ip), false, ip);
});

// ---------------------------------------------------------------- segurança da chamada
test('chamada recusa http, endereço interno e redirecionamento', async () => {
  const cfg = cfgBase();
  await assert.rejects(chamar({ ...cfg, base_url: 'http://api.hospital.exemplo' }, null, 'listarEspecialidades', {}, opcoes), /https/);
  await assert.rejects(chamar(cfg, null, 'listarEspecialidades', {}, { fetchImpl, resolver: async () => [{ address: '10.0.0.5' }] }), /interno/);
  await assert.rejects(chamar({ ...cfg, base_url: 'https://localhost' }, null, 'listarEspecialidades', {}, opcoes), /interno/);
  resposta = () => ({ status: 302 });
  await assert.rejects(chamar(cfg, null, 'listarEspecialidades', {}, opcoes), /redirecionamento/);
  assert.equal(chamadas.at(-1).redirect, 'manual');
  await assert.rejects(chamar(cfg, null, 'listarConvenios', {}, opcoes), /não configurada/);
});

test('autenticação: bearer, cabeçalho próprio e basic', async () => {
  resposta = () => ({ status: 200, corpo: { content: [] } });
  await chamar(cfgBase(), 'S1', 'listarEspecialidades', {}, opcoes);
  assert.equal(chamadas.at(-1).headers.Authorization, 'Bearer S1');
  await chamar(cfgBase({ auth_tipo: 'header', auth_header: 'X-Token' }), 'S2', 'listarEspecialidades', {}, opcoes);
  assert.equal(chamadas.at(-1).headers['X-Token'], 'S2');
  await chamar(cfgBase({ auth_tipo: 'basic', auth_usuario: 'ligazap' }), 'S3', 'listarEspecialidades', {}, opcoes);
  assert.equal(chamadas.at(-1).headers.Authorization, `Basic ${Buffer.from('ligazap:S3').toString('base64')}`);
});

test('erro da API vira resumo curto, sem CPF', async () => {
  resposta = () => ({ status: 422, corpo: { message: 'CPF 529.982.247-25 inválido' } });
  await assert.rejects(chamar(cfgBase(), null, 'listarEspecialidades', {}, opcoes), (e) => e.status === 422 && /HTTP 422: CPF \*\*\* inválido/.test(e.message));
});

// ---------------------------------------------------------------- caixa de saída
test('evento "agendada" cria no hospital, grava o id externo e marca processado', async () => {
  db.tabelas.agenda_eventos.push(evento(1, 'agendada'));
  await sincronizarIntegracoes(db, { opcoes });
  const c = chamadas[0];
  assert.equal(c.method, 'POST');
  assert.equal(c.url, 'https://api.hospital.exemplo/v1/agendamentos');
  assert.deepEqual(c.corpo, { paciente: { nome: 'Paciente Teste', cpf: '52998224725' }, medico: 'MED-9', data: '2026-12-10', hora: '09:30' });
  assert.equal(c.headers.Authorization, 'Bearer chave-secreta');
  assert.equal(db.tabelas.consultas[0].externo_id, 'H-1');
  assert.ok(db.tabelas.agenda_eventos[0].processado_em);
  const reg = db.tabelas.integracao_registros[0];
  assert.equal(reg.ok, true);
  assert.equal(reg.operacao, 'criarAgendamento');
  assert.doesNotMatch(JSON.stringify(db.tabelas.integracao_registros), /chave-secreta|52998224725|Paciente Teste/);
});

test('falha agenda nova tentativa e segura os eventos seguintes da mesma consulta', async () => {
  db.tabelas.agenda_eventos.push(evento(1, 'agendada'), evento(2, 'status', { status: 'confirmada' }));
  resposta = () => ({ status: 503, corpo: { error: 'fora do ar' } });
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamadas.length, 1);
  const [e1, e2] = db.tabelas.agenda_eventos;
  assert.equal(e1.tentativas, 1);
  assert.match(e1.erro, /HTTP 503: fora do ar/);
  assert.ok(new Date(e1.proxima_tentativa_em) > new Date());
  assert.equal(e2.tentativas, 0);
  assert.match(db.tabelas.integracoes_api[0].ultimo_erro, /criarAgendamento: HTTP 503/);
  // Antes da hora da nova tentativa nada é chamado
  resposta = () => ({ status: 200, corpo: { dados: { codigo: 'H-2' } } });
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamadas.length, 1);
  // Na hora certa, cria e depois atualiza o status (com tradução)
  e1.proxima_tentativa_em = new Date(Date.now() - 1000).toISOString();
  await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual(chamadas.slice(1).map((c) => `${c.method} ${c.url}`), ['POST https://api.hospital.exemplo/v1/agendamentos', 'PATCH https://api.hospital.exemplo/v1/agendamentos/H-2']);
  assert.deepEqual(chamadas[2].corpo, { situacao: 'CONF' });
  assert.ok(db.tabelas.agenda_eventos.every((e) => e.processado_em));
});

test('eventos antigos (antes de ligar), sem operação configurada ou sem id externo', async () => {
  db.tabelas.agenda_eventos.push(evento(1, 'agendada', {}, { criado_em: '2025-12-01T00:00:00Z' }));
  db.tabelas.agenda_eventos.push(evento(2, 'cancelada', {}, { consulta_id: 'c1' }));
  db.tabelas.integracoes_api[0].operacoes = { cancelarAgendamento: cfgBase().operacoes.cancelarAgendamento };
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamadas.length, 0);
  assert.equal(db.tabelas.agenda_eventos[0].processado_em, null);           // anterior à ativação: ignorado
  assert.match(db.tabelas.agenda_eventos[1].erro, /ainda não tem o id/);    // cancelar sem id do hospital
  db.tabelas.integracoes_api[0].operacoes = { listarEspecialidades: cfgBase().operacoes.listarEspecialidades };
  db.tabelas.agenda_eventos[1].proxima_tentativa_em = null;
  await sincronizarIntegracoes(db, { opcoes });
  assert.ok(db.tabelas.agenda_eventos[1].processado_em);                    // sem a operação: só marca
});

test('remarcar sem a operação própria: cancela a antiga e cria a nova', async () => {
  db.tabelas.consultas[0].externo_id = 'H-OLD';
  db.tabelas.agenda_eventos.push(evento(1, 'remarcada', { anterior_externo_id: 'H-OLD' }));
  await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual(chamadas.map((c) => `${c.method} ${c.url}`), ['DELETE https://api.hospital.exemplo/v1/agendamentos/H-OLD', 'POST https://api.hospital.exemplo/v1/agendamentos']);
  assert.equal(db.tabelas.consultas[0].externo_id, 'H-1');
});

test('remarcar com a operação própria: um aviso só (o "cancelada" da antiga não é enviado)', async () => {
  const ops = db.tabelas.integracoes_api[0].operacoes;
  ops.remarcarAgendamento = { metodo: 'POST', caminho: '/agendamentos/{{anterior_externo_id}}/remarcar', corpo: { inicio: '{{inicio}}' } };
  // A antiga já foi para o hospital, mas o id dela ainda não existia quando o paciente remarcou
  db.tabelas.consultas[0].externo_id = 'H-OLD';
  db.tabelas.consultas.push({ id: 'c2', externo_id: null, profissional_id: 'p1', especialidade_id: 'e1', convenio_id: null });
  db.tabelas.agenda_eventos.push(evento(1, 'cancelada'), evento(2, 'remarcada', { anterior_id: 'c1', anterior_externo_id: null }, { consulta_id: 'c2' }));
  resposta = () => ({ status: 201, corpo: { id: 'H-NOVA' } });
  await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual(chamadas.map((c) => `${c.method} ${c.url}`), ['POST https://api.hospital.exemplo/v1/agendamentos/H-OLD/remarcar']);
  assert.equal(db.tabelas.consultas[1].externo_id, 'H-NOVA');
  assert.ok(db.tabelas.agenda_eventos.every((e) => e.processado_em && !e.erro));
});

test('remarcar com a operação própria: espera a antiga chegar ao hospital', async () => {
  db.tabelas.integracoes_api[0].operacoes.remarcarAgendamento = { metodo: 'POST', caminho: '/agendamentos/{{anterior_externo_id}}/remarcar' };
  db.tabelas.consultas.push({ id: 'c2', externo_id: null, profissional_id: 'p1', especialidade_id: 'e1', convenio_id: null });
  db.tabelas.agenda_eventos.push(evento(1, 'agendada'), evento(2, 'cancelada'),
    evento(3, 'remarcada', { anterior_id: 'c1', anterior_externo_id: null }, { consulta_id: 'c2' }));
  resposta = () => ({ status: 503, corpo: { error: 'fora do ar' } });
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamadas.length, 1);                                // só o criar da antiga
  assert.equal(db.tabelas.agenda_eventos[2].tentativas, 0);        // a remarcação esperou
  resposta = (url) => ({ status: 201, corpo: url.endsWith('/remarcar') ? { id: 'H-NOVA' } : { dados: { codigo: 'H-OLD' } } });
  db.tabelas.agenda_eventos[0].proxima_tentativa_em = new Date(Date.now() - 1000).toISOString();
  await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual(chamadas.slice(1).map((c) => `${c.method} ${c.url}`),
    ['POST https://api.hospital.exemplo/v1/agendamentos', 'POST https://api.hospital.exemplo/v1/agendamentos/H-OLD/remarcar']);
  assert.ok(db.tabelas.agenda_eventos.every((e) => e.processado_em));
});

test('cancelamento comum continua sendo enviado com a operação de remarcar configurada', async () => {
  db.tabelas.integracoes_api[0].operacoes.remarcarAgendamento = { metodo: 'POST', caminho: '/agendamentos/{{anterior_externo_id}}/remarcar' };
  db.tabelas.consultas[0].externo_id = 'H-OLD';
  db.tabelas.agenda_eventos.push(evento(1, 'cancelada'));
  await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual(chamadas.map((c) => `${c.method} ${c.url}`), ['DELETE https://api.hospital.exemplo/v1/agendamentos/H-OLD']);
});

test('pedido de agendamento é enviado uma vez', async () => {
  db.tabelas.integracoes_api[0].operacoes.enviarPedido = { metodo: 'POST', caminho: '/pedidos', corpo: { protocolo: '{{codigo}}', especialidade: '{{especialidade_id}}', fone: '{{telefone}}' } };
  db.tabelas.contatos = [{ id: 'ct1', ddi: '55', numero_telefone: '84999990000' }];
  db.tabelas.solicitacoes_agendamento = [{ id: 's1', empresa_id: EMP, codigo: 'P-1', contato_id: 'ct1', especialidade_id: 'e1', integracao_enviado_em: null, integracao_tentativas: 0, criado_em: '2026-12-02T00:00:00Z' }];
  resposta = () => ({ status: 201, corpo: { id: 77 } });
  await sincronizarIntegracoes(db, { opcoes });
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamadas.length, 1);
  assert.deepEqual(chamadas[0].corpo, { protocolo: 'P-1', especialidade: 'CARD', fone: '5584999990000' });
  assert.equal(db.tabelas.solicitacoes_agendamento[0].externo_id, '77');
});

// ---------------------------------------------------------------- sincronização
test('catálogo e horários ocupados vão para as RPCs já mapeados', async () => {
  Object.assign(db.tabelas.integracoes_api[0], { sincronizar_catalogo: true, sincronizar_ocupados: true });
  const recebidos = {};
  db.rpcRespostas.integracao_aplicar_catalogo = (a) => { recebidos.catalogo = a; return { criados: 1 }; };
  db.rpcRespostas.integracao_aplicar_ocupados = (a) => { recebidos.ocupados = a; return { bloqueios: 1 }; };
  resposta = (url) => (url.includes('/especialidades')
    ? { corpo: { content: [{ codigo: 'CARD', descricao: 'Cardiologia' }] } }
    : { corpo: [{ profissionalId: 'MED-9', dataHoraInicio: '2026-12-10T12:00:00Z', dataHoraFim: '2026-12-10T12:30:00Z' }] });
  await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual(recebidos.catalogo, { p_empresa_id: EMP, p_tipo: 'especialidades', p_itens: [{ id: 'CARD', nome: 'Cardiologia' }] });
  assert.deepEqual(recebidos.ocupados.p_itens, [{ profissional_id: 'MED-9', inicio: '2026-12-10T12:00:00Z', fim: '2026-12-10T12:30:00Z' }]);
  assert.match(chamadas.find((c) => c.url.includes('/ocupados')).url, /\?de=\d{4}-\d{2}-\d{2}&ate=\d{4}-\d{2}-\d{2}$/);
  const cfg = db.tabelas.integracoes_api[0];
  assert.ok(cfg.catalogo_em && cfg.ocupados_em);
  // Na rodada seguinte, ainda dentro do prazo: não chama de novo
  chamadas = [];
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamadas.length, 0);
});

test('grade semanal (listarGrade) vai para a RPC depois dos profissionais', async () => {
  Object.assign(db.tabelas.integracoes_api[0], { sincronizar_catalogo: true });
  db.tabelas.integracoes_api[0].operacoes = {
    listarProfissionais: { metodo: 'GET', caminho: '/profissionais', lista: 'itens' },
    listarGrade: { metodo: 'GET', caminho: '/grade', lista: 'itens' },
  };
  const ordem = [];
  let grade;
  db.rpcRespostas.integracao_aplicar_catalogo = (a) => { ordem.push(a.p_tipo); return { criados: 0 }; };
  db.rpcRespostas.integracao_aplicar_grade = (a) => { ordem.push('grade'); grade = a; return { grades: 1, ignorados: 0 }; };
  resposta = (url) => (url.includes('/grade')
    ? { corpo: { itens: [{ profissionalId: 'MED-9', diaSemana: 4, horaInicio: '08:00', horaFim: '12:00', duracao: 40, extra: 'x' }] } }
    : { corpo: { itens: [{ id: 'MED-9', nome: 'Dra. Ana', especialidade_id: 'CARD' }] } });
  await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual(ordem, ['profissionais', 'grade']);
  assert.deepEqual(grade, { p_empresa_id: EMP, p_itens: [{ profissional_id: 'MED-9', dia_semana: 4, hora_inicio: '08:00', hora_fim: '12:00', duracao_min: 40 }] });
});

test('grade: leitura com erro não chama a RPC (a grade atual fica)', async () => {
  Object.assign(db.tabelas.integracoes_api[0], { sincronizar_catalogo: true });
  db.tabelas.integracoes_api[0].operacoes = { listarGrade: { metodo: 'GET', caminho: '/grade', lista: 'itens' } };
  let chamou = false;
  db.rpcRespostas.integracao_aplicar_grade = () => { chamou = true; return {}; };
  resposta = () => ({ status: 503, corpo: { mensagem: 'fora do ar' } });
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamou, false);
});

test('"Testar" grava resultado com exemplo mapeado e só os nomes dos campos', async () => {
  resposta = () => ({ corpo: { content: [{ codigo: 'CARD', descricao: 'Cardiologia', interno: 'x' }] } });
  const r = await testarIntegracao(db, EMP, 'listarEspecialidades', opcoes);
  assert.equal(r.ok, true);
  const t = db.tabelas.integracoes_api[0].teste;
  assert.equal(t.situacao, 'ok');
  assert.deepEqual(t.exemplo, [{ id: 'CARD', nome: 'Cardiologia' }]);
  assert.deepEqual(t.campos_recebidos, ['codigo', 'descricao', 'interno']);
  resposta = () => ({ status: 401, corpo: { message: 'token inválido' } });
  await testarIntegracao(db, EMP, 'listarEspecialidades', opcoes);
  assert.equal(db.tabelas.integracoes_api[0].teste.situacao, 'erro');
  assert.match(db.tabelas.integracoes_api[0].teste.erro, /HTTP 401/);
  assert.equal((await testarIntegracao(db, EMP, 'criarAgendamento', opcoes)).ok, false);   // só operações de consulta
});

test('rota do backend exige o segredo do banco', async () => {
  const { processarRequisicao, definirClienteSupabase } = await import('../webhook.js');
  definirClienteSupabase(db);
  const sem = await processarRequisicao({ method: 'POST', rawBody: JSON.stringify({ tipo: 'integracoes' }) });
  assert.equal(sem.status, 401);
  db.tabelas.integracoes_api[0].ativo = false;
  const ok = await processarRequisicao({ method: 'POST', headers: { 'x-webhook-secret': 'segredo-do-banco' }, rawBody: JSON.stringify({ tipo: 'integracoes' }) });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.integracoes, 0);
});

// ---------------------------------------------------------------- respostas às ofertas de vaga
function oferta(id, extra = {}) {
  return { id, empresa_id: EMP, tipo: 'lista_espera', externo_id: `OF-${id}`, slot_token: null, telefone: '+5584999990000',
    resposta: 'aceitar', tentativas: 0, proxima_tentativa_em: null, processado_em: null, ...extra };
}
function comOfertas(...lista) {
  db.tabelas.integracao_ofertas = lista;
  db.tabelas.integracoes_api[0].operacoes.responderOferta = {
    metodo: 'POST', caminho: '/ofertas/responder',
    corpo: { tipo: '{{tipo}}', id: '{{id}}', resposta: '{{resposta}}', telefone: '{{telefone}}', slot_token: '{{slot_token}}' },
  };
  const concluidas = [];
  db.rpcRespostas.concluir_oferta_agenda = (a) => {
    concluidas.push(a);
    const o = db.tabelas.integracao_ofertas.find((x) => x.id === a.p_id);
    Object.assign(o, { resultado: a.p_resultado, processado_em: new Date().toISOString() });
    return true;
  };
  return concluidas;
}

test('oferta: "1" vai ao hospital e o resultado volta ao paciente com a mensagem de lá', async () => {
  const concluidas = comOfertas(oferta(1), oferta(2, { resposta: null }), oferta(3, { tipo: 'sobreaviso', resposta: 'aceitar', slot_token: 'tok-9' }));
  resposta = (url, op) => (JSON.parse(op.body).tipo === 'sobreaviso'
    ? { status: 200, corpo: { resultado: 'encerrada', mensagem_whatsapp: 'Essa vaga já foi.' } }
    : { status: 200, corpo: { resultado: 'aceita', mensagem_whatsapp: '✅ Pronto! Protocolo X.' } });
  await sincronizarIntegracoes(db, { opcoes });
  const enviadas = chamadas.filter((c) => c.url.endsWith('/ofertas/responder'));
  assert.equal(enviadas.length, 2);                                     // a sem resposta ainda não vai
  assert.deepEqual(enviadas[0].corpo, { tipo: 'lista_espera', id: 'OF-1', resposta: 'aceitar', telefone: '+5584999990000' });
  assert.equal(enviadas[1].corpo.slot_token, 'tok-9');
  assert.deepEqual(concluidas.map((c) => [c.p_id, c.p_resultado, c.p_mensagem]),
    [[1, 'aceita', '✅ Pronto! Protocolo X.'], [3, 'encerrada', 'Essa vaga já foi.']]);
});

test('oferta: sem "resultado" na resposta, 2xx vale como feito, com a mensagem padrão', async () => {
  const concluidas = comOfertas(oferta(1, { resposta: 'recusar' }));
  resposta = () => ({ status: 200 });
  await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual([concluidas[0].p_resultado, concluidas[0].p_mensagem], ['recusada', 'Tudo bem, registramos a sua resposta.']);
});

test('oferta: erro 5xx tenta de novo; 4xx não se repete e avisa o paciente', async () => {
  const concluidas = comOfertas(oferta(1), oferta(2, { tipo: 'antecipacao' }));
  resposta = (url, op) => (JSON.parse(op.body).tipo === 'antecipacao' ? { status: 400, corpo: { mensagem: 'VALIDACAO: id' } } : { status: 503 });
  await sincronizarIntegracoes(db, { opcoes });
  const [o1, o2] = db.tabelas.integracao_ofertas;
  assert.equal(o1.processado_em, null);
  assert.equal(o1.tentativas, 1);
  assert.ok(new Date(o1.proxima_tentativa_em) > new Date());
  assert.match(o1.erro, /HTTP 503/);
  assert.equal(o2.resultado, 'falhou');
  assert.deepEqual(concluidas.map((c) => [c.p_id, c.p_resultado]), [[2, 'falhou']]);
  o1.proxima_tentativa_em = null;
  o1.tentativas = 4;
  await sincronizarIntegracoes(db, { opcoes });                       // 5ª tentativa: esgotou
  assert.equal(o1.resultado, 'falhou');
});

// ---------------------------------------------------------------- configuração automática (lerConfiguracao)
test('configuração automática: lê as operações no hospital, o banco aplica e a rodada já usa as novas', async () => {
  const cfg = db.tabelas.integracoes_api[0];
  cfg.operacoes.lerConfiguracao = { metodo: 'GET', caminho: '/configuracao' };
  cfg.config_em = null;
  let aplicada;
  db.rpcRespostas.integracao_aplicar_configuracao = (a) => {
    aplicada = a;
    cfg.operacoes = { ...a.p_operacoes, lerConfiguracao: cfg.operacoes.lerConfiguracao };
    return { alterou: true, novas: ['pedidoConversa'], sairam: [] };
  };
  resposta = (url) => (url.endsWith('/configuracao')
    ? { status: 200, corpo: { instrucoes: 'x', base_url: 'https://outro.exemplo', operacoes: { pedidoConversa: { metodo: 'POST', caminho: '/conversa' } } } }
    : { status: 200, corpo: [] });
  const [r] = await sincronizarIntegracoes(db, { opcoes });
  assert.deepEqual(aplicada.p_operacoes, { pedidoConversa: { metodo: 'POST', caminho: '/conversa' } });   // só as operações, nunca a URL
  assert.equal(r.configuracao.alterou, true);
  assert.ok(cfg.config_em);
  const n = chamadas.filter((c) => c.url.endsWith('/configuracao')).length;
  await sincronizarIntegracoes(db, { opcoes });                       // dentro da hora: não lê de novo
  assert.equal(chamadas.filter((c) => c.url.endsWith('/configuracao')).length, n);
});

test('configuração automática: resposta sem "operacoes" vira erro e não mexe no banco', async () => {
  const cfg = db.tabelas.integracoes_api[0];
  cfg.operacoes.lerConfiguracao = { metodo: 'GET', caminho: '/configuracao' };
  cfg.config_em = null;
  let chamou = false;
  db.rpcRespostas.integracao_aplicar_configuracao = () => { chamou = true; return null; };
  resposta = (url) => (url.endsWith('/configuracao') ? { status: 200, corpo: { outra: 1 } } : { status: 200, corpo: [] });
  const [r] = await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamou, false);
  assert.ok(r.erros >= 1);
});

// ---------------------------------------------------------------- pedidos da conversa (portal, indicação, falta)
function pedidoConv(id, extra = {}) {
  return { id, empresa_id: EMP, tipo: 'portal', telefone: '+5584999990000', cpf: null, codigo: null, texto: null,
    tentativas: 0, proxima_tentativa_em: null, processado_em: null, ...extra };
}
function comPedidosConversa(...lista) {
  db.tabelas.integracao_pedidos_conversa = lista;
  db.tabelas.integracoes_api[0].operacoes.pedidoConversa = {
    metodo: 'POST', caminho: '/conversa',
    corpo: { tipo: '{{tipo}}', telefone: '{{telefone}}', cpf: '{{cpf}}', codigo: '{{codigo}}', texto: '{{texto}}' },
  };
  const concluidos = [];
  db.rpcRespostas.concluir_pedido_conversa = (a) => {
    concluidos.push(a);
    Object.assign(db.tabelas.integracao_pedidos_conversa.find((x) => x.id === a.p_id), { resultado: a.p_resultado, processado_em: new Date().toISOString() });
    return true;
  };
  return concluidos;
}

test('pedido da conversa: vai ao hospital só com o preenchido e a mensagem de lá volta ao paciente', async () => {
  const concluidos = comPedidosConversa(pedidoConv(1), pedidoConv(2, { tipo: 'indicacao', codigo: 'ABC123' }),
    pedidoConv(3, { tipo: 'faltoso', texto: 'Quero remarcar' }));
  resposta = (url, op) => {
    const b = JSON.parse(op.body);
    return b.tipo === 'portal' ? { status: 200, corpo: { resultado: 'enviado', mensagem_whatsapp: 'Seu link: https://x/portal/l/abc' } }
      : b.tipo === 'indicacao' ? { status: 200, corpo: { resultado: 'codigo_invalido', mensagem_whatsapp: 'Não encontramos o código.' } }
      : { status: 200 };
  };
  await sincronizarIntegracoes(db, { opcoes });
  const enviados = chamadas.filter((c) => c.url.endsWith('/conversa'));
  assert.deepEqual(enviados.map((c) => c.corpo), [{ tipo: 'portal', telefone: '+5584999990000' },
    { tipo: 'indicacao', telefone: '+5584999990000', codigo: 'ABC123' }, { tipo: 'faltoso', telefone: '+5584999990000', texto: 'Quero remarcar' }]);
  assert.deepEqual(concluidos.map((c) => [c.p_id, c.p_resultado, c.p_mensagem]),
    [[1, 'enviado', 'Seu link: https://x/portal/l/abc'], [2, 'codigo_invalido', 'Não encontramos o código.'], [3, 'feito', null]]);
});

test('pedido da conversa: 5xx tenta de novo; 4xx não se repete e avisa o paciente', async () => {
  const concluidos = comPedidosConversa(pedidoConv(1), pedidoConv(2, { tipo: 'indicacao', codigo: 'ABC123' }));
  resposta = (url, op) => (JSON.parse(op.body).tipo === 'indicacao' ? { status: 400, corpo: { mensagem: 'VALIDACAO: codigo' } } : { status: 503 });
  await sincronizarIntegracoes(db, { opcoes });
  const [p1, p2] = db.tabelas.integracao_pedidos_conversa;
  assert.equal(p1.processado_em, null);
  assert.equal(p1.tentativas, 1);
  assert.match(p1.erro, /HTTP 503/);
  assert.equal(p2.resultado, 'falhou');
  assert.deepEqual(concluidos.map((c) => [c.p_id, c.p_resultado, c.p_mensagem]), [[2, 'falhou', 'Não conseguimos registrar o código agora. A recepção vai falar com você.']]);
  p1.proxima_tentativa_em = null;
  p1.tentativas = 4;
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(p1.resultado, 'falhou');
});

test('pedido da conversa: a resposta ao convite leva assunto e referência; complementada sem mensagem não escreve ao paciente', async () => {
  const concluidos = comPedidosConversa(pedidoConv(1, { tipo: 'resposta', texto: 'Quero agendar', assunto: 'rastreamento', referencia: 'ev-9' }));
  db.tabelas.integracoes_api[0].operacoes.pedidoConversa.corpo = { tipo: '{{tipo}}', telefone: '{{telefone}}', texto: '{{texto}}',
    assunto: '{{assunto}}', referencia: '{{referencia}}' };
  resposta = () => ({ status: 200, corpo: { resultado: 'complementada', mensagem_whatsapp: null } });
  await sincronizarIntegracoes(db, { opcoes });
  const [env] = chamadas.filter((c) => c.url.endsWith('/conversa'));
  assert.deepEqual(env.corpo, { tipo: 'resposta', telefone: '+5584999990000', texto: 'Quero agendar', assunto: 'rastreamento', referencia: 'ev-9' });
  assert.deepEqual(concluidos.map((c) => [c.p_resultado, c.p_mensagem]), [['complementada', null]]);
});

test('pedido da conversa: sem a operação configurada, nada é enviado', async () => {
  comPedidosConversa(pedidoConv(1));
  delete db.tabelas.integracoes_api[0].operacoes.pedidoConversa;
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamadas.filter((c) => c.url.endsWith('/conversa')).length, 0);
});

test('oferta: sem a operação configurada, nada é enviado', async () => {
  comOfertas(oferta(1));
  delete db.tabelas.integracoes_api[0].operacoes.responderOferta;
  await sincronizarIntegracoes(db, { opcoes });
  assert.equal(chamadas.filter((c) => c.url.endsWith('/ofertas/responder')).length, 0);
});
