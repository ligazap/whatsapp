/**
 * config/integracao.js
 * Configurações → Integração da agenda (admin): conector de API sem código.
 * Grava pela RPC salvar_integracao; o segredo vai para o Vault por definir_segredo_integracao e nunca volta
 * para a tela. "Testar" e "Sincronizar agora" pedem ao backend (RPCs do integracao.sql) e a tela relê o resultado.
 */
import { supabase } from '../supabase-client.js';
import { toast, escaparHtml, confirmar, perguntar, formatarDataHora, ic } from '../utils.js';
import { limpar } from './alteracoes.js';
import { aoClicar } from './comum.js';

const $ = (id) => document.getElementById(id);
let pronto = false;
let atual = null;

const LEITURAS = [
  ['listarEspecialidades', 'Especialidades'], ['listarConvenios', 'Convênios'],
  ['listarProfissionais', 'Profissionais'], ['listarGrade', 'Grade semanal'], ['listarOcupados', 'Horários ocupados'],
];

const AJUDA = [
  ['criarAgendamento', 'Consulta marcada (pelo assistente ou pela equipe). Guarde o id de lá em campos.externo_id.',
    'codigo, consulta_id, inicio, fim, inicio_local, fim_local, data, hora, paciente_nome, paciente_nascimento, paciente_cpf, para_outra_pessoa, telefone, origem, observacao, profissional_id, profissional_nome, especialidade_id, especialidade_nome, convenio_id, convenio_nome'],
  ['remarcarAgendamento', 'Consulta remarcada. Sem esta operação, a antiga é cancelada e a nova criada.', 'os mesmos + externo_id, anterior_externo_id'],
  ['cancelarAgendamento', 'Consulta cancelada.', 'externo_id, codigo, motivo'],
  ['atualizarStatus', 'Confirmada, realizada ou falta.', 'externo_id, codigo, status (use {{status|status}} para traduzir)'],
  ['enviarPedido', 'Pedido de agendamento (modo solicitação ou sem horário livre).', 'codigo, telefone, paciente_nome, paciente_nascimento, paciente_cpf, especialidade_id/_nome, convenio_id/_nome, preferencia_dia, preferencia_periodo, motivo, criado_local'],
  ['responderOferta', 'Resposta "1" (aceitar) ou "2" (recusar) do paciente à oferta de vaga que o sistema do hospital mandou (lista de espera, vaga mais cedo, sobreaviso). A resposta pode trazer resultado e mensagem_whatsapp, que vai ao paciente.', 'tipo (lista_espera, antecipacao, sobreaviso), id (da oferta), resposta (aceitar ou recusar), telefone, slot_token'],
  ['pedidoConversa', 'Pedido do paciente na conversa que o sistema do hospital atende: link do portal ("meus agendamentos", "meus dados", "portal"), código de indicação ("código de indicação ABC123", "cupom ABC123") e a resposta à mensagem de falta ou a um convite (rastreamento, reativação, mutirão, valor crítico, encaixe recusado, laudo). A resposta traz resultado e mensagem_whatsapp, que vai ao paciente.', 'tipo (portal, indicacao, faltoso), telefone, cpf (depois de "mais de um paciente"), codigo, texto (resposta à falta ou ao convite), assunto, referencia'],
  ['lerConfiguracao', 'Configuração automática: de hora em hora (e ao sincronizar) o LigaZap lê as operações no sistema do hospital e substitui as daqui, conferidas pelas mesmas regras. A URL base e a autenticação continuam só daqui. No LigaSystem: GET /configuracao.', '—'],
  ['listarEspecialidades', 'Campos esperados: id, nome e, se houver, tipo ("consulta" ou "exame").', '—'],
  ['listarConvenios', 'Campos esperados: id e nome.', '—'],
  ['listarProfissionais', 'Campos esperados: id, nome, especialidade_id (o id da especialidade lá) e registro.', '—'],
  ['listarGrade', 'Opcional. A grade semanal passa a vir só de lá (fica só leitura aqui). Campos esperados: profissional_id (id lá), dia_semana (0 = domingo), hora_inicio e hora_fim (HH:MM) e duracao_min.', '—'],
  ['listarOcupados', 'Campos esperados: profissional_id (id lá), inicio e fim (data e hora ISO).', 'dataInicio, dataFim (AAAA-MM-DD, no fuso da empresa), inicio, fim (ISO)'],
];

// API fictícia, só para mostrar o formato
const EXEMPLO = {
  criarAgendamento: {
    metodo: 'POST', caminho: '/agendamentos',
    corpo: { paciente: { nome: '{{paciente_nome}}', nascimento: '{{paciente_nascimento}}', cpf: '{{paciente_cpf}}', telefone: '{{telefone}}' },
      medicoId: '{{profissional_id}}', especialidadeId: '{{especialidade_id}}', convenioId: '{{convenio_id}}', data: '{{data}}', hora: '{{hora}}', protocolo: '{{codigo}}' },
    campos: { externo_id: 'id' },
  },
  cancelarAgendamento: { metodo: 'DELETE', caminho: '/agendamentos/{{externo_id}}' },
  atualizarStatus: { metodo: 'PATCH', caminho: '/agendamentos/{{externo_id}}', corpo: { situacao: '{{status|status}}' } },
  listarEspecialidades: { metodo: 'GET', caminho: '/especialidades', lista: 'dados', campos: { id: 'codigo', nome: 'descricao' } },
  listarProfissionais: { metodo: 'GET', caminho: '/medicos', lista: 'dados', campos: { id: 'id', nome: 'nome', especialidade_id: 'especialidade.codigo', registro: 'crm' } },
  listarOcupados: { metodo: 'GET', caminho: '/agenda/ocupados', query: { de: '{{dataInicio}}', ate: '{{dataFim}}' }, lista: 'dados', campos: { profissional_id: 'medicoId', inicio: 'inicio', fim: 'fim' } },
};
const EXEMPLO_VALORES = { status: { confirmada: 'CONFIRMADO', realizada: 'ATENDIDO', faltou: 'FALTOU', cancelada: 'CANCELADO' } };

function mostrarAuth() {
  const t = $('int-auth').value;
  $('int-header-campo').classList.toggle('hidden', t !== 'header');
  $('int-usuario-campo').classList.toggle('hidden', t !== 'basic');
  const sem = t === 'nenhuma';
  $('int-segredo').classList.toggle('hidden', sem);
  $('int-segredo-situacao').classList.toggle('hidden', sem);
  $('int-segredo-remover').classList.toggle('hidden', sem || !atual?.tem_segredo);
}

function lerJson(id, nome) {
  const texto = $(id).value.trim();
  if (!texto) return {};
  try {
    const v = JSON.parse(texto);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('precisa ser um objeto { … }');
    return v;
  } catch (e) {
    throw new Error(`${nome}: JSON inválido (${e.message}).`);
  }
}

const bonito = (v) => (v && Object.keys(v).length ? JSON.stringify(v, null, 2) : '');

function preencher(d) {
  atual = d;
  $('int-ativo').checked = d.ativo;
  $('int-url').value = d.base_url ?? '';
  $('int-auth').value = d.auth_tipo;
  $('int-header').value = d.auth_header ?? 'X-Api-Key';
  $('int-usuario').value = d.auth_usuario ?? '';
  $('int-timeout').value = d.timeout_s;
  $('int-catalogo').checked = d.sincronizar_catalogo;
  $('int-ocupados').checked = d.sincronizar_ocupados;
  $('int-dias').value = d.ocupados_dias;
  $('int-operacoes').value = bonito(d.operacoes);
  $('int-valores').value = bonito(d.valores);
  $('int-json-erro').textContent = '';
  $('int-segredo-situacao').innerHTML = d.tem_segredo
    ? `${ic('cadeado', 'ic-tom')} Segredo guardado${d.segredo_em ? ` em ${escaparHtml(formatarDataHora(d.segredo_em))}` : ''}`
    : `${ic('alerta', 'ic-so')} Nenhum segredo guardado`;
  $('int-segredo').textContent = d.tem_segredo ? 'Trocar segredo' : 'Definir segredo';
  mostrarAuth();
  renderizarSituacao(d);
  renderizarTeste(d.teste);
  renderizarRegistros(d.registros ?? []);
  renderizarEventos(d);
  const salvas = LEITURAS.filter(([op]) => d.operacoes?.[op]);
  $('int-testar-op').innerHTML = salvas.length
    ? salvas.map(([op, nome]) => `<option value="${op}">${nome} (${op})</option>`).join('')
    : '<option value="">Salve uma operação listar… primeiro</option>';
  $('int-testar').disabled = !salvas.length;
  $('int-sincronizar').disabled = !d.ativo;
}

function renderizarSituacao(d) {
  const data = (v) => (v ? escaparHtml(formatarDataHora(v)) : '—');
  const linhas = [
    ['Situação', d.ativo ? `Ligada desde ${data(d.ativado_em)}` : 'Desligada'],
    ['Consultas a enviar', `${d.eventos_pendentes}${d.eventos_com_erro ? ` (${d.eventos_com_erro} com erro, tentando de novo)` : ''}`],
    ['Pedidos a enviar', String(d.pedidos_pendentes)],
    ['Cadastros lidos em', data(d.catalogo_em)],
    ['Horários ocupados lidos em', data(d.ocupados_em)],
  ];
  if (d.ultimo_erro) linhas.push(['Último erro', `${escaparHtml(d.ultimo_erro)} <small class="text-suave">(${data(d.ultimo_erro_em)})</small>`]);
  $('int-situacao').innerHTML = linhas.map(([t, v]) => `<div><dt>${t}</dt><dd>${v}</dd></div>`).join('');
}

// Eventos que o sistema do hospital manda para cá (backend: receberEventoAgenda; banco: receber_evento_agenda)
const URL_EVENTOS = 'https://whatsapp-ligazap.vercel.app/api/webhook';
const RESULTADOS_EVENTO = [['enviado', 'enviados'], ['janela_fechada', 'com a janela de 24 h fechada'], ['sem_contato', 'sem contato com esse telefone'],
  ['opt_out', 'de quem pediu para sair'], ['sem_mensagem', 'sem mensagem para o paciente']];
function renderizarEventos(d) {
  $('int-ev-url').textContent = `${URL_EVENTOS}?empresa=${d.empresa_id}`;
  $('int-ev-situacao').innerHTML = d.tem_segredo_eventos
    ? `${ic('cadeado', 'ic-tom')} Segredo guardado${d.segredo_eventos_em ? ` em ${escaparHtml(formatarDataHora(d.segredo_eventos_em))}` : ''}`
    : `${ic('alerta', 'ic-so')} Sem segredo: os eventos são recusados`;
  $('int-ev-gerar').textContent = d.tem_segredo_eventos ? 'Gerar outro segredo' : 'Gerar segredo';
  $('int-ev-remover').classList.toggle('hidden', !d.tem_segredo_eventos);
  const r = d.eventos_recebidos ?? {};
  const partes = RESULTADOS_EVENTO.filter(([k]) => r[k]).map(([k, txt]) => `${Number(r[k])} ${txt}`);
  $('int-ev-resumo').textContent = partes.length ? `Últimos 7 dias: ${partes.join(' · ')}.` : 'Nenhum evento recebido nos últimos 7 dias.';
  const ld = d.lembretes_dia ?? {};
  if (Number(ld.enviados)) $('int-ev-resumo').textContent += ` Lembrete do dia: ${Number(ld.enviados)} enviado(s), ${Number(ld.confirmaram)} confirmaram, ${
    Number(ld.cancelaram)} avisaram que não vêm, ${Number(ld.equipe)} com a equipe.`;
}

async function gerarSegredoEventos() {
  if (atual?.tem_segredo_eventos && !(await confirmar('Gerar outro segredo?\n\nO sistema do hospital precisa receber o novo; até lá, os eventos são recusados.', { ok: 'Gerar' }))) return;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const segredo = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const { error } = await supabase.rpc('definir_segredo_eventos_agenda', { p_segredo: segredo });
  if (error) return toast(error.message, 'erro');
  await perguntar('Segredo dos eventos\n\nCopie agora e cadastre no sistema do hospital, junto com o endereço. Ele não aparece de novo.',
    { valor: segredo, ok: 'Copiei' });
  await recarregar();
}

async function removerSegredoEventos() {
  if (!(await confirmar('Remover o segredo dos eventos?\n\nOs eventos do sistema do hospital passam a ser recusados.', { ok: 'Remover', perigo: true }))) return;
  const { error } = await supabase.rpc('definir_segredo_eventos_agenda', { p_segredo: '' });
  if (error) return toast(error.message, 'erro');
  await recarregar();
}

function renderizarTeste(t) {
  const el = $('int-teste');
  if (!t) { el.innerHTML = ''; return; }
  if (t.situacao === 'aguardando') { el.innerHTML = '<p class="dica">Testando…</p>'; return; }
  if (t.situacao === 'erro') {
    el.innerHTML = `<p class="config-alerta">${ic('alerta', 'ic')}<b>${escaparHtml(t.operacao)}</b>: ${escaparHtml(t.erro ?? 'falhou')}</p>`;
    return;
  }
  el.innerHTML = `
    <p class="text-sm">${ic('check_circulo', 'ic-tom')} <b>${escaparHtml(t.operacao)}</b>: HTTP ${escaparHtml(t.http_status)} em ${escaparHtml(t.ms)} ms, ${escaparHtml(t.itens)} item(ns).</p>
    ${t.campos_recebidos?.length ? `<p class="dica">Campos que vieram no 1º item: <code>${t.campos_recebidos.map(escaparHtml).join('</code>, <code>')}</code></p>` : ''}
    <p class="rotulo mt-2">Como ficou (até 3 itens)</p>
    <pre class="int-json int-pre">${escaparHtml(JSON.stringify(t.exemplo ?? [], null, 2))}</pre>`;
}

function renderizarRegistros(lista) {
  $('int-registros').innerHTML = lista.length
    ? `<table class="int-tabela"><thead><tr><th>Quando</th><th>Operação</th><th>Resultado</th><th>Tempo</th><th>Detalhe</th></tr></thead><tbody>${
      lista.map((r) => `<tr><td>${escaparHtml(formatarDataHora(r.em))}</td><td>${escaparHtml(r.operacao)}</td>
        <td>${r.ok ? ic('check', 'ic-tom') : ic('alerta', 'ic-so')} ${r.http_status ? `HTTP ${escaparHtml(r.http_status)}` : (r.ok ? 'ok' : 'falhou')}</td>
        <td>${r.duracao_ms != null ? `${escaparHtml(r.duracao_ms)} ms` : '—'}</td><td>${escaparHtml(r.detalhe ?? '')}</td></tr>`).join('')}</tbody></table>`
    : '<p class="dica">Nenhuma chamada ainda.</p>';
}

async function recarregar() {
  const { data, error } = await supabase.rpc('ler_integracao');
  if (error) { toast(error.message, 'erro'); return null; }
  preencher(data);
  return data;
}

async function salvar() {
  let operacoes, valores;
  try {
    operacoes = lerJson('int-operacoes', 'Operações');
    valores = lerJson('int-valores', 'Mapa de valores');
  } catch (e) {
    $('int-json-erro').textContent = e.message;
    return toast(e.message, 'aviso');
  }
  $('int-json-erro').textContent = '';
  const ativo = $('int-ativo').checked;
  const url = $('int-url').value.trim();
  if (url && !/^https:\/\//i.test(url)) return toast('A URL precisa começar com https://', 'aviso');
  if (ativo && !atual?.ativo && !(await confirmar('Ligar a integração?\n\nA partir de agora, as consultas marcadas, remarcadas e canceladas (com nome, nascimento e, se pedido, CPF do paciente) serão enviadas ao sistema do hospital.', { ok: 'Ligar' }))) return;
  const { error } = await supabase.rpc('salvar_integracao', {
    p: {
      ativo, base_url: url, auth_tipo: $('int-auth').value, auth_header: $('int-header').value.trim(), auth_usuario: $('int-usuario').value.trim(),
      timeout_s: Number($('int-timeout').value) || 8, sincronizar_catalogo: $('int-catalogo').checked,
      sincronizar_ocupados: $('int-ocupados').checked, ocupados_dias: Number($('int-dias').value) || 30, operacoes, valores,
    },
  });
  if (error) return toast(error.message, 'erro');
  limpar('integracao');
  toast('Integração salva.', 'sucesso');
  await recarregar();
  limpar('integracao');
}

async function definirSegredo() {
  const tipo = $('int-auth').value;
  const texto = tipo === 'basic' ? 'Senha da API\n\nFica guardada no cofre do banco e não aparece mais na tela.'
    : tipo === 'header' ? 'Chave da API\n\nFica guardada no cofre do banco e não aparece mais na tela.'
      : 'Token da API\n\nFica guardado no cofre do banco e não aparece mais na tela.';
  const valor = await perguntar(texto, { placeholder: 'Cole aqui', ok: 'Guardar', max: 4000 });
  if (valor === null || valor === undefined) return;
  if (valor.trim().length < 4) return toast('Segredo curto demais.', 'aviso');
  const { error } = await supabase.rpc('definir_segredo_integracao', { p_segredo: valor.trim() });
  if (error) return toast(error.message, 'erro');
  toast('Segredo guardado.', 'sucesso');
  await recarregar();
  limpar('integracao');
}

async function removerSegredo() {
  if (!(await confirmar('Remover o segredo?\n\nAs chamadas à API passam a ir sem autenticação e devem falhar.', { ok: 'Remover', perigo: true }))) return;
  const { error } = await supabase.rpc('definir_segredo_integracao', { p_segredo: '' });
  if (error) return toast(error.message, 'erro');
  await recarregar();
  limpar('integracao');
}

/** Relê até o backend responder (no máximo ~30 s). */
async function aguardar(condicao) {
  for (let i = 0; i < 15; i += 1) {
    await new Promise((r) => setTimeout(r, 2000));
    if (!document.querySelector('[data-painel-config="integracao"]')?.offsetParent) return;
    const d = await recarregar();
    if (!d || condicao(d)) return;
  }
}

async function testar() {
  const op = $('int-testar-op').value;
  if (!op) return;
  const { error } = await supabase.rpc('testar_integracao', { p_operacao: op });
  if (error) return toast(error.message, 'erro');
  renderizarTeste({ situacao: 'aguardando' });
  await aguardar((d) => d.teste?.situacao !== 'aguardando');
  limpar('integracao');
}

async function sincronizar() {
  const { error } = await supabase.rpc('sincronizar_integracao');
  if (error) return toast(error.message, 'erro');
  toast('Sincronização pedida. Os resultados aparecem em alguns segundos.', 'info');
  const antes = JSON.stringify(atual?.registros?.[0] ?? null);
  await aguardar((d) => JSON.stringify(d.registros?.[0] ?? null) !== antes);
  limpar('integracao');
}

function inserirExemplo() {
  const atualTexto = $('int-operacoes').value.trim();
  const aplicar = () => {
    $('int-operacoes').value = JSON.stringify(EXEMPLO, null, 2);
    if (!$('int-valores').value.trim()) $('int-valores').value = JSON.stringify(EXEMPLO_VALORES, null, 2);
    $('int-operacoes').dispatchEvent(new Event('input', { bubbles: true }));
  };
  if (!atualTexto) return aplicar();
  confirmar('Substituir as operações?\n\nO texto atual será trocado pelo modelo de exemplo (ainda não é salvo).', { ok: 'Substituir' })
    .then((ok) => ok && aplicar());
}

function formatar() {
  try {
    $('int-operacoes').value = bonito(lerJson('int-operacoes', 'Operações'));
    $('int-valores').value = bonito(lerJson('int-valores', 'Mapa de valores'));
    $('int-json-erro').textContent = '';
  } catch (e) { $('int-json-erro').textContent = e.message; }
}

export async function carregar() {
  if (!pronto) {
    $('int-auth').addEventListener('change', mostrarAuth);
    aoClicar('btn-salvar-integracao', salvar);
    aoClicar('int-segredo', definirSegredo, null);
    aoClicar('int-segredo-remover', removerSegredo, null);
    aoClicar('int-ev-gerar', gerarSegredoEventos, null);
    aoClicar('int-ev-remover', removerSegredoEventos, null);
    $('int-ev-copiar').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText($('int-ev-url').textContent); toast('Endereço copiado.', 'sucesso'); } catch { toast('Não foi possível copiar.', 'aviso'); }
    });
    aoClicar('int-testar', testar, 'Testando…');
    aoClicar('int-sincronizar', sincronizar, 'Sincronizando…');
    $('int-exemplo').addEventListener('click', inserirExemplo);
    $('int-formatar').addEventListener('click', formatar);
    $('int-ajuda').innerHTML = `<table class="int-tabela"><thead><tr><th>Operação</th><th>Quando</th><th>Parâmetros {{…}}</th></tr></thead><tbody>${
      AJUDA.map(([op, quando, params]) => `<tr><td><code>${op}</code></td><td>${quando}</td><td><small>${params}</small></td></tr>`).join('')}</tbody></table>
      <p class="dica">Em <code>campos</code>, o lado esquerdo é o nome usado pelo LigaZap e o direito é onde o dado está na resposta: use ponto para descer
      (<code>"especialidade.codigo"</code>), <code>||</code> para alternativas (<code>"id||codigo"</code>) e <code>|mapa</code> para traduzir pelo mapa de valores.
      Um <code>{{parametro}}</code> sozinho e vazio some do corpo. O caminho não aceita "..", "@" nem outro endereço.</p>`;
    pronto = true;
  }
  await recarregar();
  limpar('integracao');
}
