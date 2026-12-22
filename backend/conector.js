/**
 * conector.js
 * Conector de API SEM CÓDIGO: o admin descreve a API do sistema de agenda do hospital em JSON
 * (Configurações → Integração) e este módulo faz as chamadas. Roda só no backend; o segredo vem do Vault
 * (RPC segredo_integracao) e nunca vai ao painel nem ao diário.
 *
 * Saída  (caixa agenda_eventos e pedidos): criarAgendamento, remarcarAgendamento, cancelarAgendamento,
 *          atualizarStatus, enviarPedido.
 * Entrada (sincronização): listarEspecialidades, listarConvenios, listarProfissionais, listarGrade, listarOcupados.
 *   listarGrade (opcional): a grade semanal dos profissionais passa a vir só do sistema do hospital.
 *
 * Cada operação: { metodo, caminho, query?, corpo?, lista?, campos? }
 *   • "{{param}}" em caminho/query/corpo; "{{status|status}}" traduz pelo mapa valores.status.
 *     Um valor que é só "{{param}}" vazio some do JSON (não vira "").
 *   • "lista": onde está o array na resposta ("dados", "content"…); vazio = a própria resposta.
 *   • "campos": destino → origem com ponto ("paciente.nome"), alternativas "a||b" e tradução "situacao|status".
 *
 * Segurança: só https, só a porta 443 ou a informada, sem redirecionamento, recusa endereços internos
 * (localhost, redes privadas, link-local), tempo máximo e resposta de até 1 MB. O diário guarda só a
 * operação, a situação HTTP, o tempo e um resumo do erro: nunca o corpo nem dados do paciente.
 */
import dns from 'node:dns/promises';
import net from 'node:net';

export const OPERACOES = ['criarAgendamento', 'remarcarAgendamento', 'cancelarAgendamento', 'atualizarStatus', 'enviarPedido', 'responderOferta', 'pedidoConversa', 'lerConfiguracao',
  'listarEspecialidades', 'listarConvenios', 'listarProfissionais', 'listarGrade', 'listarOcupados'];

const CAMPOS_PADRAO = {
  criarAgendamento: { externo_id: 'id||codigo' },
  remarcarAgendamento: { externo_id: 'id||codigo' },
  enviarPedido: { externo_id: 'id||codigo' },
  listarEspecialidades: { id: 'id||codigo', nome: 'nome||descricao', tipo: 'tipo' },
  listarConvenios: { id: 'id||codigo', nome: 'nome||descricao' },
  listarProfissionais: { id: 'id||codigo', nome: 'nome', especialidade_id: 'especialidade_id||especialidadeId||especialidade.id', registro: 'registro||crm' },
  listarGrade: { profissional_id: 'profissional_id||profissionalId||profissional.id', dia_semana: 'dia_semana||diaSemana',
    hora_inicio: 'hora_inicio||horaInicio||inicio', hora_fim: 'hora_fim||horaFim||fim', duracao_min: 'duracao_min||duracao||duracaoMinutos' },
  listarOcupados: { profissional_id: 'profissional_id||profissionalId||profissional.id', inicio: 'inicio||dataHoraInicio', fim: 'fim||dataHoraFim' },
};
const LIMITE_RESPOSTA = 1024 * 1024;
const MAX_TENTATIVAS = 10;

// ---------------------------------------------------------------------------
// Linguagem de mapeamento
// ---------------------------------------------------------------------------
export function obterCaminho(obj, caminho) {
  if (!caminho) return obj;
  return String(caminho).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function traduzir(v, mapa, valores) {
  const m = mapa && valores?.[mapa];
  if (!m || typeof m !== 'object') return v;
  return m[String(v)] ?? m[String(v).toUpperCase()] ?? m[String(v).toLowerCase()] ?? v;
}

/** "nome||nomeCompleto" e "situacao|status": primeira alternativa preenchida, com tradução opcional. */
export function resolverOrigem(item, expressao, valores) {
  for (const alt of String(expressao).split('||')) {
    const [caminho, mapa] = alt.split('|').map((x) => x.trim());
    const v = obterCaminho(item, caminho);
    if (v === undefined || v === null || v === '') continue;
    return traduzir(v, mapa, valores);
  }
  return undefined;
}

/** Substitui {{param}} e {{param|mapa}} em textos, objetos e listas. */
export function renderizar(modelo, params, valores, { codificar = false } = {}) {
  if (modelo === null || modelo === undefined) return modelo;
  if (typeof modelo === 'object') {
    const saida = Array.isArray(modelo) ? [] : {};
    for (const [k, v] of Object.entries(modelo)) {
      const r = renderizar(v, params, valores, { codificar });
      if (r !== undefined) Array.isArray(saida) ? saida.push(r) : (saida[k] = r);
    }
    return saida;
  }
  if (typeof modelo !== 'string') return modelo;
  const unico = modelo.match(/^\{\{\s*([\w.]+)\s*(?:\|\s*(\w+))?\s*\}\}$/);
  if (unico) {
    const v = obterCaminho(params, unico[1]);
    if (v === undefined || v === null || v === '') return undefined;
    return traduzir(v, unico[2], valores);
  }
  return modelo.replace(/\{\{\s*([\w.]+)\s*(?:\|\s*(\w+))?\s*\}\}/g, (_, nome, mapa) => {
    const v = String(traduzir(obterCaminho(params, nome) ?? '', mapa, valores));
    return codificar ? encodeURIComponent(v) : v;
  });
}

export function extrairItens(json, lista) {
  const v = lista ? obterCaminho(json, lista) : json;
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return [v];
  return [];
}

export function aplicarCampos(item, campos, valores) {
  const saida = {};
  for (const [destino, origem] of Object.entries(campos ?? {})) {
    const v = resolverOrigem(item, origem, valores);
    if (v !== undefined) saida[destino] = v;
  }
  return saida;
}

// ---------------------------------------------------------------------------
// Chamada HTTP segura
// ---------------------------------------------------------------------------
/** Endereço interno (não pode ser alvo do conector): loopback, privados, link-local, CGNAT, multicast, reservados. */
export function ipInterno(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x.startsWith('::ffff:')) return ipInterno(x.slice(7));
    return x === '::' || x === '::1' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith('ff');
  }
  return true;
}

export class ErroConector extends Error {
  constructor(mensagem, status = null) { super(mensagem); this.status = status; }
}

async function conferirDestino(url, resolver) {
  if (url.protocol !== 'https:') throw new ErroConector('A URL precisa começar com https://');
  if (url.username || url.password) throw new ErroConector('A URL não pode ter usuário ou senha.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/^localhost$|\.local$|\.internal$/i.test(host)) throw new ErroConector('Endereço interno não é permitido.');
  const ips = net.isIP(host) ? [host] : (await resolver(host)).map((r) => r.address ?? r);
  if (!ips.length || ips.some(ipInterno)) throw new ErroConector('Endereço interno não é permitido.');
}

function cabecalhosAuth(cfg, segredo) {
  if (!segredo || cfg.auth_tipo === 'nenhuma') return {};
  if (cfg.auth_tipo === 'header') return { [cfg.auth_header || 'X-Api-Key']: segredo };
  if (cfg.auth_tipo === 'basic') return { Authorization: `Basic ${Buffer.from(`${cfg.auth_usuario ?? ''}:${segredo}`).toString('base64')}` };
  return { Authorization: `Bearer ${segredo}` };
}

/** Lê o corpo com limite de tamanho. */
async function lerCorpo(resp) {
  if (!resp.body?.getReader) return resp.text ? await resp.text() : '';
  const leitor = resp.body.getReader();
  const partes = [];
  let total = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) break;
    total += value.length;
    if (total > LIMITE_RESPOSTA) { leitor.cancel().catch(() => {}); throw new ErroConector('Resposta maior que 1 MB.'); }
    partes.push(value);
  }
  return Buffer.concat(partes.map((p) => Buffer.from(p))).toString('utf8');
}

/** Resumo curto e seguro do erro (sem corpo da resposta, que pode ter dados do paciente). */
function resumoErro(status, json) {
  const msg = json && typeof json === 'object'
    ? (json.mensagem ?? json.message ?? json.erro ?? json.error?.message ?? json.error ?? json.detail ?? json.title) : null;
  const texto = typeof msg === 'string' ? msg.replace(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/g, '***').slice(0, 160) : '';
  return `HTTP ${status}${texto ? `: ${texto}` : ''}`;
}

/**
 * Executa uma operação configurada. Devolve { status, json, itens (já mapeados), brutos, ms }.
 */
export async function chamar(cfg, segredo, operacao, params, { fetchImpl = fetch, resolver = (h) => dns.lookup(h, { all: true }) } = {}) {
  const op = cfg.operacoes?.[operacao];
  if (!op) throw new ErroConector(`Operação ${operacao} não configurada.`);
  const valores = cfg.valores ?? {};
  const base = new URL(cfg.base_url.replace(/\/+$/, '')).href.replace(/\/+$/, '');
  const url = new URL(base + renderizar(op.caminho, params, valores, { codificar: true }));
  if (!url.href.startsWith(base)) throw new ErroConector('O caminho saiu da URL base.');
  for (const [k, v] of Object.entries(renderizar(op.query ?? {}, params, valores) ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  await conferirDestino(url, resolver);
  const corpo = op.corpo !== undefined && op.metodo !== 'GET' ? renderizar(op.corpo, params, valores) : undefined;
  const inicio = Date.now();
  let resp;
  try {
    resp = await fetchImpl(url.href, {
      method: op.metodo,
      headers: { Accept: 'application/json', ...(corpo !== undefined ? { 'Content-Type': 'application/json' } : {}), ...cabecalhosAuth(cfg, segredo) },
      body: corpo !== undefined ? JSON.stringify(corpo) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout((cfg.timeout_s ?? 8) * 1000),
    });
  } catch (e) {
    throw new ErroConector(e.name === 'TimeoutError' || e.name === 'AbortError' ? `Sem resposta em ${cfg.timeout_s ?? 8} s.` : 'Não foi possível conectar.');
  }
  const ms = Date.now() - inicio;
  if (resp.status >= 300 && resp.status < 400) throw new ErroConector(`HTTP ${resp.status}: redirecionamento não é seguido.`, resp.status);
  const texto = await lerCorpo(resp);
  let json = null;
  if (texto.trim()) {
    try { json = JSON.parse(texto); } catch { if (resp.ok) throw new ErroConector('A resposta não é JSON.', resp.status); }
  }
  if (!resp.ok) throw new ErroConector(resumoErro(resp.status, json), resp.status);
  const brutos = json === null ? [] : extrairItens(json, op.lista);
  const campos = op.campos ?? CAMPOS_PADRAO[operacao] ?? {};
  return { status: resp.status, json, brutos, itens: brutos.map((b) => aplicarCampos(b, campos, valores)), ms };
}

// ---------------------------------------------------------------------------
// Sincronização (pg_cron → backend, a cada minuto quando há trabalho)
// ---------------------------------------------------------------------------
function horaLocal(iso, fuso) {
  if (!iso) return {};
  const partes = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: fuso, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  const data = `${partes.year}-${partes.month}-${partes.day}`;
  const hora = `${partes.hour}:${partes.minute}`;
  return { data, hora, local: `${data}T${hora}:${partes.second}` };
}

async function registrar(db, empresaId, operacao, ok, status, ms, detalhe) {
  await db.from('integracao_registros').insert({
    empresa_id: empresaId, operacao, ok, http_status: status ?? null, duracao_ms: ms ?? null, detalhe: detalhe ? String(detalhe).slice(0, 300) : null,
  });
}

/** Chama e registra no diário. */
async function executar(ctx, operacao, params) {
  const { db, cfg, segredo, opcoes } = ctx;
  try {
    const r = await chamar(cfg, segredo, operacao, params, opcoes);
    await registrar(db, cfg.empresa_id, operacao, true, r.status, r.ms, r.itens.length > 1 ? `${r.itens.length} itens` : null);
    return r;
  } catch (e) {
    ctx.erros.push(`${operacao}: ${e.message}`);
    await registrar(db, cfg.empresa_id, operacao, false, e.status, null, e.message);
    throw e;
  }
}

async function idsExternos(db, tabela, ids) {
  const lista = [...new Set(ids.filter(Boolean))];
  if (!lista.length) return new Map();
  const { data } = await db.from(tabela).select('id, nome, externo_id').in('id', lista);
  return new Map((data ?? []).map((r) => [r.id, r]));
}

const OPERACAO_DO_EVENTO = { agendada: 'criarAgendamento', remarcada: 'remarcarAgendamento', cancelada: 'cancelarAgendamento', status: 'atualizarStatus' };

async function processarEventos(ctx, fuso) {
  const { db, cfg } = ctx;
  const agora = Date.now();
  const { data: eventos } = await db.from('agenda_eventos')
    .select('id, consulta_id, tipo, dados, tentativas, proxima_tentativa_em, criado_em')
    .eq('empresa_id', cfg.empresa_id).is('processado_em', null).gte('criado_em', cfg.ativado_em).lt('tentativas', MAX_TENTATIVAS)
    .order('id').limit(50);
  const travadas = new Set();   // consulta com evento anterior pendente: espera, para manter a ordem
  let enviados = 0;
  for (const ev of eventos ?? []) {
    if (travadas.has(ev.consulta_id)) continue;
    if (ev.proxima_tentativa_em && new Date(ev.proxima_tentativa_em).getTime() > agora) { travadas.add(ev.consulta_id); continue; }
    let operacao = OPERACAO_DO_EVENTO[ev.tipo];
    const temRemarcar = Boolean(cfg.operacoes.remarcarAgendamento);
    const d = ev.dados ?? {};
    // Remarcação vira um aviso só: com "remarcar" configurado, o "cancelada" da consulta antiga não é enviado
    // (o remarcarAgendamento da nova já troca a antiga lá; mandar os dois deixava a antiga cancelada antes de remarcar).
    if (ev.tipo === 'cancelada' && temRemarcar) {
      const { data: rem } = await db.from('agenda_eventos').select('id').eq('empresa_id', cfg.empresa_id)
        .eq('tipo', 'remarcada').eq('dados->>anterior_id', ev.consulta_id).limit(1);
      if (rem?.length) {
        await db.from('agenda_eventos').update({ processado_em: new Date().toISOString(), erro: null, proxima_tentativa_em: null }).eq('id', ev.id);
        continue;
      }
    }
    // A remarcação espera a consulta antiga chegar lá (o id dela é lido na hora do envio, não na hora da remarcação)
    if (ev.tipo === 'remarcada' && d.anterior_id && travadas.has(d.anterior_id)) { travadas.add(ev.consulta_id); continue; }
    if (ev.tipo === 'remarcada' && !temRemarcar) operacao = 'criarAgendamento';   // sem "remarcar": cancela a antiga e cria a nova
    if (!cfg.operacoes[operacao]) {
      await db.from('agenda_eventos').update({ processado_em: new Date().toISOString(), erro: null }).eq('id', ev.id);
      continue;
    }
    try {
      const { data: c } = await db.from('consultas').select('id, externo_id, profissional_id, especialidade_id, convenio_id, observacao')
        .eq('id', ev.consulta_id).maybeSingle();
      const [prof, esp, conv] = await Promise.all([
        idsExternos(db, 'profissionais', [c?.profissional_id]), idsExternos(db, 'especialidades', [c?.especialidade_id]),
        idsExternos(db, 'convenios', [c?.convenio_id]),
      ]);
      let anteriorExterno = d.anterior_externo_id ?? null;
      if (ev.tipo === 'remarcada' && d.anterior_id) {
        const { data: a } = await db.from('consultas').select('externo_id').eq('id', d.anterior_id).maybeSingle();
        anteriorExterno = a?.externo_id ?? anteriorExterno;
      }
      const p = prof.get(c?.profissional_id), e = esp.get(c?.especialidade_id), cv = conv.get(c?.convenio_id);
      const ini = horaLocal(d.inicio, fuso);
      const params = {
        ...d, evento: ev.tipo, consulta_id: ev.consulta_id, externo_id: c?.externo_id ?? d.externo_id ?? null, observacao: c?.observacao ?? null,
        profissional_id: p?.externo_id ?? null, profissional_nome: p?.nome ?? null,
        especialidade_id: e?.externo_id ?? null, especialidade_nome: e?.nome ?? null,
        convenio_id: cv?.externo_id ?? null, convenio_nome: cv?.nome ?? null,
        data: ini.data, hora: ini.hora, inicio_local: ini.local, fim_local: horaLocal(d.fim, fuso).local,
        motivo: d.motivo ?? null, anterior_externo_id: anteriorExterno,
      };
      if (['cancelarAgendamento', 'atualizarStatus'].includes(operacao) && !params.externo_id) {
        throw new ErroConector('A consulta ainda não tem o id do sistema do hospital (o envio dela não deu certo).');
      }
      if (ev.tipo === 'remarcada' && !temRemarcar && params.anterior_externo_id && cfg.operacoes.cancelarAgendamento) {
        await executar(ctx, 'cancelarAgendamento', { ...params, externo_id: params.anterior_externo_id, motivo: 'Remarcada' });
      }
      const r = await executar(ctx, operacao, params);
      const novoId = r.itens[0]?.externo_id;
      if (novoId && ['criarAgendamento', 'remarcarAgendamento'].includes(operacao)) {
        await db.from('consultas').update({ externo_id: String(novoId).slice(0, 100) }).eq('id', ev.consulta_id);
      }
      await db.from('agenda_eventos').update({ processado_em: new Date().toISOString(), erro: null, proxima_tentativa_em: null }).eq('id', ev.id);
      enviados += 1;
    } catch (e) {
      travadas.add(ev.consulta_id);
      const n = (ev.tentativas ?? 0) + 1;
      await db.from('agenda_eventos').update({
        tentativas: n, erro: String(e.message).slice(0, 300),
        proxima_tentativa_em: new Date(Date.now() + Math.min(2 ** n, 360) * 60000).toISOString(),
      }).eq('id', ev.id);
    }
  }
  return enviados;
}

// Resposta do paciente ("1" ou "2") à oferta de vaga: leva ao sistema do hospital e devolve ao paciente o resultado.
// A API responde { resultado, mensagem_whatsapp }; sem "resultado", um 2xx vale como feito. Erro 4xx (exceto 408 e 429)
// não se repete; os outros tentam de novo em 2, 4, 8, 16 min. Esgotou: o paciente é avisado e a equipe assume.
const MAX_TENTATIVAS_OFERTA = 5;
const RESULTADOS_OFERTA = ['aceita', 'recusada', 'encerrada', 'indisponivel', 'nao_autorizado', 'nao_encontrada'];
const MENSAGEM_OFERTA = {
  aceita: '✅ Pronto! A vaga é sua. Qualquer dúvida, é só responder aqui.',
  recusada: 'Tudo bem, registramos a sua resposta.',
  encerrada: 'Essa vaga não está mais disponível. Se abrir outra, avisamos.',
  falhou: 'Não conseguimos confirmar a sua resposta agora. A recepção vai falar com você.',
};
async function concluirOferta(db, empresaId, id, resultado, mensagem) {
  const { error } = await db.rpc('concluir_oferta_agenda', { p_empresa_id: empresaId, p_id: id, p_resultado: resultado, p_mensagem: mensagem ?? null });
  if (error) throw new Error(error.message);
}

async function processarOfertas(ctx) {
  const { db, cfg } = ctx;
  if (!cfg.operacoes.responderOferta) return 0;
  const agora = Date.now();
  const { data } = await db.from('integracao_ofertas')
    .select('id, tipo, externo_id, slot_token, telefone, resposta, tentativas, proxima_tentativa_em')
    .eq('empresa_id', cfg.empresa_id).is('processado_em', null).lt('tentativas', MAX_TENTATIVAS_OFERTA).order('id').limit(100);
  let feitas = 0;
  for (const o of (data ?? []).filter((x) => x.resposta).slice(0, 50)) {
    if (o.proxima_tentativa_em && new Date(o.proxima_tentativa_em).getTime() > agora) continue;
    try {
      const r = await executar(ctx, 'responderOferta', {
        tipo: o.tipo, id: o.externo_id, oferta_id: o.externo_id, resposta: o.resposta, telefone: o.telefone, slot_token: o.slot_token,
      });
      const j = r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? r.json : {};
      const resultado = RESULTADOS_OFERTA.includes(j.resultado) ? j.resultado : (o.resposta === 'aceitar' ? 'aceita' : 'recusada');
      const msg = [j.mensagem_whatsapp, j.mensagem].find((m) => typeof m === 'string' && m.trim()) ?? MENSAGEM_OFERTA[resultado] ?? null;
      await concluirOferta(db, cfg.empresa_id, o.id, resultado, msg);
      feitas += 1;
    } catch (e) {
      const n = (o.tentativas ?? 0) + 1;
      const definitivo = e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status);
      if (definitivo || n >= MAX_TENTATIVAS_OFERTA) {
        await db.from('integracao_ofertas').update({ tentativas: n, erro: String(e.message).slice(0, 300) }).eq('id', o.id);
        await concluirOferta(db, cfg.empresa_id, o.id, 'falhou', MENSAGEM_OFERTA.falhou);
      } else {
        await db.from('integracao_ofertas').update({
          tentativas: n, erro: String(e.message).slice(0, 300), proxima_tentativa_em: new Date(Date.now() + 2 ** n * 60000).toISOString(),
        }).eq('id', o.id);
      }
    }
  }
  return feitas;
}

// Pedidos da conversa (link do portal, código de indicação, resposta à falta): o hospital devolve resultado e mensagem_whatsapp.
const MAX_TENTATIVAS_CONVERSA = 5;
const MENSAGEM_CONVERSA_FALHOU = {
  portal: 'Não conseguimos gerar o link do portal agora. A recepção vai falar com você.',
  indicacao: 'Não conseguimos registrar o código agora. A recepção vai falar com você.',
  faltoso: '✅ Recebemos! A equipe do hospital continua com você por aqui.',
  resposta: '✅ Recebemos! A equipe do hospital continua com você por aqui.',
};
async function concluirPedidoConversa(db, empresaId, id, resultado, mensagem) {
  const { error } = await db.rpc('concluir_pedido_conversa', { p_empresa_id: empresaId, p_id: id, p_resultado: resultado, p_mensagem: mensagem ?? null });
  if (error) throw new Error(error.message);
}

async function processarPedidosConversa(ctx) {
  const { db, cfg } = ctx;
  if (!cfg.operacoes.pedidoConversa) return 0;
  const agora = Date.now();
  const { data } = await db.from('integracao_pedidos_conversa')
    .select('id, tipo, telefone, cpf, codigo, texto, assunto, referencia, tentativas, proxima_tentativa_em')
    .eq('empresa_id', cfg.empresa_id).is('processado_em', null).lt('tentativas', MAX_TENTATIVAS_CONVERSA).order('id').limit(50);
  let feitos = 0;
  for (const p of data ?? []) {
    if (p.proxima_tentativa_em && new Date(p.proxima_tentativa_em).getTime() > agora) continue;
    try {
      const r = await executar(ctx, 'pedidoConversa', { tipo: p.tipo, telefone: p.telefone, cpf: p.cpf, codigo: p.codigo, texto: p.texto,
        assunto: p.assunto, referencia: p.referencia });
      const j = r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? r.json : {};
      const resultado = typeof j.resultado === 'string' && /^[a-z_]{1,40}$/.test(j.resultado) ? j.resultado : 'feito';
      const msg = [j.mensagem_whatsapp, j.mensagem].find((m) => typeof m === 'string' && m.trim()) ?? null;
      await concluirPedidoConversa(db, cfg.empresa_id, p.id, resultado, msg);
      feitos += 1;
    } catch (e) {
      const n = (p.tentativas ?? 0) + 1;
      const definitivo = e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status);
      if (definitivo || n >= MAX_TENTATIVAS_CONVERSA) {
        await db.from('integracao_pedidos_conversa').update({ tentativas: n, erro: String(e.message).slice(0, 300) }).eq('id', p.id);
        await concluirPedidoConversa(db, cfg.empresa_id, p.id, 'falhou', MENSAGEM_CONVERSA_FALHOU[p.tipo] ?? null);
      } else {
        await db.from('integracao_pedidos_conversa').update({
          tentativas: n, erro: String(e.message).slice(0, 300), proxima_tentativa_em: new Date(Date.now() + 2 ** n * 60000).toISOString(),
        }).eq('id', p.id);
      }
    }
  }
  return feitos;
}

async function processarPedidos(ctx, fuso) {
  const { db, cfg } = ctx;
  if (!cfg.operacoes.enviarPedido) return 0;
  const { data: pedidos } = await db.from('solicitacoes_agendamento')
    .select('id, codigo, contato_id, especialidade_id, convenio_id, profissional_id, preferencia_dia, preferencia_periodo, paciente_nome, paciente_nascimento, paciente_cpf, para_outra_pessoa, motivo, criado_em, integracao_tentativas')
    .eq('empresa_id', cfg.empresa_id).is('integracao_enviado_em', null).gte('criado_em', cfg.ativado_em)
    .lt('integracao_tentativas', MAX_TENTATIVAS).order('criado_em').limit(20);
  let enviados = 0;
  for (const s of pedidos ?? []) {
    try {
      const [esp, conv, prof] = await Promise.all([
        idsExternos(db, 'especialidades', [s.especialidade_id]), idsExternos(db, 'convenios', [s.convenio_id]),
        idsExternos(db, 'profissionais', [s.profissional_id]),
      ]);
      let telefone = null;
      if (s.contato_id) {
        const { data: ct } = await db.from('contatos').select('ddi, numero_telefone').eq('id', s.contato_id).maybeSingle();
        telefone = ct ? `${ct.ddi}${ct.numero_telefone}` : null;
      }
      const r = await executar(ctx, 'enviarPedido', {
        ...s, telefone, criado_local: horaLocal(s.criado_em, fuso).local,
        especialidade_id: esp.get(s.especialidade_id)?.externo_id ?? null, especialidade_nome: esp.get(s.especialidade_id)?.nome ?? null,
        convenio_id: conv.get(s.convenio_id)?.externo_id ?? null, convenio_nome: conv.get(s.convenio_id)?.nome ?? null,
        profissional_id: prof.get(s.profissional_id)?.externo_id ?? null, profissional_nome: prof.get(s.profissional_id)?.nome ?? null,
      });
      const novoId = r.itens[0]?.externo_id;
      await db.from('solicitacoes_agendamento').update({
        integracao_enviado_em: new Date().toISOString(), ...(novoId ? { externo_id: String(novoId).slice(0, 100) } : {}),
      }).eq('id', s.id);
      enviados += 1;
    } catch {
      await db.from('solicitacoes_agendamento').update({ integracao_tentativas: (s.integracao_tentativas ?? 0) + 1 }).eq('id', s.id);
    }
  }
  return enviados;
}

// Configuração automática: o sistema do hospital informa as operações (GET /configuracao) e o banco as confere e substitui.
// A URL base, a autenticação e o segredo nunca vêm de lá.
async function atualizarConfiguracao(ctx) {
  const { db, cfg } = ctx;
  if (!cfg.operacoes.lerConfiguracao) return null;
  let resumo = null;
  try {
    const r = await executar(ctx, 'lerConfiguracao', {});
    const ops = r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? r.json.operacoes : null;
    if (!ops || typeof ops !== 'object' || Array.isArray(ops)) throw new Error('A resposta não traz "operacoes".');
    const { data, error } = await db.rpc('integracao_aplicar_configuracao', { p_empresa_id: cfg.empresa_id, p_operacoes: ops });
    if (error) throw new Error(error.message);
    resumo = data;
    if (data?.alterou) {
      const { data: nova } = await db.from('integracoes_api').select('operacoes').eq('empresa_id', cfg.empresa_id).maybeSingle();
      if (nova?.operacoes) cfg.operacoes = nova.operacoes;     // a rodada já usa as operações novas
    }
  } catch (e) {
    if (!ctx.erros.at(-1)?.startsWith('lerConfiguracao')) ctx.erros.push(`lerConfiguracao: ${e.message}`);   // a chamada HTTP já registrou
  }
  await db.from('integracoes_api').update({ config_em: new Date().toISOString() }).eq('empresa_id', cfg.empresa_id);
  return resumo;
}

async function sincronizarCatalogo(ctx) {
  const { db, cfg } = ctx;
  const resumo = {};
  for (const [operacao, tipo] of [['listarEspecialidades', 'especialidades'], ['listarConvenios', 'convenios'], ['listarProfissionais', 'profissionais']]) {
    if (!cfg.operacoes[operacao]) continue;
    try {
      const r = await executar(ctx, operacao, {});
      const { data, error } = await db.rpc('integracao_aplicar_catalogo', { p_empresa_id: cfg.empresa_id, p_tipo: tipo, p_itens: r.itens });
      if (error) throw new Error(error.message);
      resumo[tipo] = data;
    } catch { /* já registrado */ }
  }
  // Grade semanal: depois dos profissionais (o vínculo é pelo externo_id deles). Falhou a leitura = a grade atual fica.
  if (cfg.operacoes.listarGrade) {
    try {
      const r = await executar(ctx, 'listarGrade', {});
      const { data, error } = await db.rpc('integracao_aplicar_grade', { p_empresa_id: cfg.empresa_id, p_itens: r.itens });
      if (error) throw new Error(error.message);
      resumo.grade = data;
    } catch { /* já registrado */ }
  }
  await db.from('integracoes_api').update({ catalogo_em: new Date().toISOString() }).eq('empresa_id', cfg.empresa_id);
  return resumo;
}

async function sincronizarOcupados(ctx, fuso) {
  const { db, cfg } = ctx;
  if (!cfg.operacoes.listarOcupados) return null;
  const de = new Date();
  const ate = new Date(de.getTime() + (cfg.ocupados_dias ?? 30) * 864e5);
  let resumo = null;
  try {
    const r = await executar(ctx, 'listarOcupados', {
      dataInicio: horaLocal(de.toISOString(), fuso).data, dataFim: horaLocal(ate.toISOString(), fuso).data,
      inicio: de.toISOString(), fim: ate.toISOString(),
    });
    const { data, error } = await db.rpc('integracao_aplicar_ocupados', {
      p_empresa_id: cfg.empresa_id, p_de: de.toISOString(), p_ate: ate.toISOString(), p_itens: r.itens,
    });
    if (error) throw new Error(error.message);
    resumo = data;
  } catch { /* já registrado */ }
  await db.from('integracoes_api').update({ ocupados_em: new Date().toISOString() }).eq('empresa_id', cfg.empresa_id);
  return resumo;
}

async function contexto(db, cfg, opcoes) {
  const { data: segredo } = cfg.auth_tipo === 'nenhuma' ? { data: null } : await db.rpc('segredo_integracao', { p_empresa_id: cfg.empresa_id });
  const { data: emp } = await db.from('empresas').select('fuso').eq('id', cfg.empresa_id).maybeSingle();
  return { ctx: { db, cfg, segredo: segredo ?? null, opcoes, erros: [] }, fuso: emp?.fuso || 'America/Fortaleza' };
}

/** Uma rodada para cada integração ligada (ou só a da empresa pedida). */
export async function sincronizarIntegracoes(db, { empresaId = null, opcoes = {} } = {}) {
  let consulta = db.from('integracoes_api').select('*').eq('ativo', true);
  if (empresaId) consulta = consulta.eq('empresa_id', empresaId);
  const { data: integracoes, error } = await consulta;
  if (error) throw new Error(error.message);
  const resultado = [];
  const agora = Date.now();
  const vencido = (em, min) => !em || new Date(em).getTime() < agora - min * 60000;
  for (const cfg of integracoes ?? []) {
    if (!cfg.base_url) continue;
    cfg.operacoes ??= {};
    const { ctx, fuso } = await contexto(db, cfg, opcoes);
    const r = { empresa_id: cfg.empresa_id };
    if (cfg.operacoes.lerConfiguracao && (cfg.sincronizar_ja || vencido(cfg.config_em, 60))) r.configuracao = await atualizarConfiguracao(ctx);
    if (cfg.sincronizar_catalogo && (cfg.sincronizar_ja || vencido(cfg.catalogo_em, 60))) r.catalogo = await sincronizarCatalogo(ctx);
    if (cfg.sincronizar_ocupados && (cfg.sincronizar_ja || vencido(cfg.ocupados_em, 5))) r.ocupados = await sincronizarOcupados(ctx, fuso);
    r.eventos = await processarEventos(ctx, fuso);
    r.pedidos = await processarPedidos(ctx, fuso);
    r.ofertas = await processarOfertas(ctx);
    r.pedidos_conversa = await processarPedidosConversa(ctx);
    r.erros = ctx.erros.length;
    await db.from('integracoes_api').update({
      sincronizar_ja: false,
      ...(ctx.erros.length ? { ultimo_erro: ctx.erros.at(-1).slice(0, 300), ultimo_erro_em: new Date().toISOString() } : {}),
    }).eq('empresa_id', cfg.empresa_id);
    resultado.push(r);
  }
  return resultado;
}

/** "Testar" do painel: executa uma operação de consulta e grava o resultado (sem dados de paciente). */
export async function testarIntegracao(db, empresaId, operacao, opcoes = {}) {
  const { data: cfg } = await db.from('integracoes_api').select('*').eq('empresa_id', empresaId).maybeSingle();
  if (!cfg?.base_url || !String(operacao).startsWith('listar')) return { ok: false };
  cfg.operacoes ??= {};
  const { ctx } = await contexto(db, cfg, opcoes);
  let teste;
  try {
    const params = operacao === 'listarOcupados'
      ? { dataInicio: new Date().toISOString().slice(0, 10), dataFim: new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10),
        inicio: new Date().toISOString(), fim: new Date(Date.now() + 7 * 864e5).toISOString() }
      : {};
    const r = await executar(ctx, operacao, params);
    const primeiro = r.brutos[0];
    teste = {
      situacao: 'ok', operacao, http_status: r.status, ms: r.ms, itens: r.itens.length,
      exemplo: r.itens.slice(0, 3),
      // Só os NOMES dos campos que vieram (ajudam a montar "campos"), nunca os valores
      campos_recebidos: primeiro && typeof primeiro === 'object' ? Object.keys(primeiro).slice(0, 40) : [],
      em: new Date().toISOString(),
    };
  } catch (e) {
    teste = { situacao: 'erro', operacao, http_status: e.status ?? null, erro: String(e.message).slice(0, 300), em: new Date().toISOString() };
  }
  await db.from('integracoes_api').update({ teste }).eq('empresa_id', empresaId);
  return { ok: teste.situacao === 'ok', ...teste };
}
