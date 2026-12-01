/**
 * agendamentos.js
 * Mensagens agendadas para 1 ou mais contatos (vários: só admin e supervisor).
 *   • texto livre (com arquivo opcional): chega só a quem conversou nas últimas 24 h na hora do envio;
 *   • modelo aprovado: chega a todos. {{nome}} vira o primeiro nome de cada contato.
 *   • repetição (todo dia, dias úteis, semanal, mensal) até uma data; ritmo de envio para listas grandes;
 *   • importação de contatos por planilha CSV (gestores) e edição enquanto o envio não começou.
 * O envio é feito pelo banco (pg_cron, a cada minuto) com a mesma fila das mensagens normais.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, fecharModal, formatarDataHora, debounce, formatarTelefone, confirmar, ic } from './utils.js';
import { preencherSeletor, montarCampos, lerParametros, validarParametros } from './modelos.js';
import { validarArquivo, nomeSeguro, tamanhoLegivel } from './midias.js';
import { contatosDoCsv, variacoes } from './agendamentos-csv.js';

const $ = (id) => document.getElementById(id);
const MAX_CONTATOS = 500;
let ctx = null;
let destinos = new Map(); // contato_id → { id, nome, ddi, numero_telefone }
let tipo = 'texto';
let aba = 'proximas';
let editandoId = null;
let anexo = null; // { arquivo: File } (novo) ou { caminho, mime, nome, tamanho } (já enviado, na edição)

export const REPETICAO = { nao: '', diario: 'Todo dia', dias_uteis: 'Dias úteis', semanal: 'Toda semana', mensal: 'Todo mês' };

/**
 * @param {object} opcoes
 * @param {() => boolean} opcoes.ehGestor
 * @param {() => Array} opcoes.canais
 * @param {() => Array} opcoes.departamentos
 * @param {() => Array} opcoes.modelos
 * @param {(id: string) => void} opcoes.abrirAtendimento
 */
export function inicializarAgendamentos(opcoes) {
  ctx = opcoes;
  $('agendar-busca').addEventListener('input', debounce(buscarContatos, 250));
  $('agendar-resultados').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-add-contato]');
    if (b) adicionar(JSON.parse(b.dataset.addContato));
  });
  $('agendar-destinos').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-remover-destino]');
    if (b) { destinos.delete(b.dataset.removerDestino); renderizarDestinos(); }
  });
  $('agendar-grupo').addEventListener('change', adicionarGrupo);
  document.querySelectorAll('[data-tipo-agendamento]').forEach((b) => b.addEventListener('click', () => trocarTipo(b.dataset.tipoAgendamento)));
  $('agendar-canal').addEventListener('change', atualizarModelos);
  $('agendar-modelo').addEventListener('change', () => {
    const m = ctx.modelos().find((x) => x.id === $('agendar-modelo').value);
    montarCampos(m, $('agendar-campos'), $('agendar-previa'));
  });
  document.querySelectorAll('[data-atalho-hora]').forEach((b) => b.addEventListener('click', () => definirQuando(b.dataset.atalhoHora)));
  $('form-agendar').addEventListener('submit', salvar);
  $('agendar-repetir').addEventListener('change', atualizarRepeticao);
  $('agendar-ritmo').addEventListener('change', atualizarRitmo);
  $('agendar-anexar').addEventListener('click', () => $('agendar-arquivo').click());
  $('agendar-arquivo').addEventListener('change', escolherArquivo);
  $('agendar-anexo').addEventListener('click', (ev) => { if (ev.target.closest('[data-remover-anexo]')) { anexo = null; renderizarAnexo(); } });
  $('agendar-importar').addEventListener('click', () => $('agendar-csv').click());
  $('agendar-csv').addEventListener('change', importarCsv);
  document.querySelectorAll('[data-aba-agendadas]').forEach((b) => b.addEventListener('click', () => { aba = b.dataset.abaAgendadas; carregarLista(); }));
  $('lista-agendadas').addEventListener('click', cliqueLista);
  $('btn-novo-agendamento').addEventListener('click', () => { fecharModal($('modal-agendadas')); abrirAgendar(); });
}

// ---------------------------------------------------------------- formulário
const doisDigitos = (n) => String(n).padStart(2, '0');
function definirQuando(atalho) {
  const d = new Date();
  if (atalho === '1h') d.setHours(d.getHours() + 1, d.getMinutes(), 0, 0);
  if (atalho === 'amanha9') { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); }
  if (atalho === 'amanha14') { d.setDate(d.getDate() + 1); d.setHours(14, 0, 0, 0); }
  $('agendar-data').value = `${d.getFullYear()}-${doisDigitos(d.getMonth() + 1)}-${doisDigitos(d.getDate())}`;
  $('agendar-hora').value = `${doisDigitos(d.getHours())}:${doisDigitos(d.getMinutes())}`;
}

/**
 * Abre o formulário. `contatos` já entram como destino (ex.: o contato da conversa aberta).
 * `editar` = agendamento ainda não enviado, para alterar.
 */
export async function abrirAgendar({ contatos = [], grupoId = null, editar = null } = {}) {
  destinos = new Map(contatos.map((c) => [c.id, c]));
  editandoId = editar?.id ?? null;
  anexo = null;
  $('form-agendar').reset();
  $('titulo-agendar').textContent = editandoId ? 'Editar mensagem agendada' : 'Agendar mensagem';
  $('btn-salvar-agendamento').lastChild.textContent = editandoId ? 'Salvar alterações' : 'Agendar';
  $('erro-agendar').classList.add('hidden');
  $('agendar-resultados').innerHTML = '';
  const gestor = ctx.ehGestor();
  $('agendar-grupo-caixa').classList.toggle('hidden', !gestor);
  $('agendar-limite').textContent = gestor ? `Até ${MAX_CONTATOS} contatos.` : 'Atendentes agendam para 1 contato por vez.';
  $('agendar-canal').innerHTML = ctx.canais().filter((c) => c.status !== 'inativo')
    .map((c) => `<option value="${c.id}">${escaparHtml(c.nome)}</option>`).join('');
  $('agendar-equipe').innerHTML = `<option value="">Fila geral</option>${ctx.departamentos()
    .map((d) => `<option value="${d.id}">${escaparHtml(d.nome)}</option>`).join('')}`;
  if (gestor) {
    const { data } = await supabase.from('grupos_contatos').select('id, nome').order('nome');
    $('agendar-grupo').innerHTML = `<option value="">Adicionar um grupo de contatos…</option>${(data ?? [])
      .map((g) => `<option value="${g.id}">${escaparHtml(g.nome)}</option>`).join('')}`;
    if (grupoId) { $('agendar-grupo').value = grupoId; await adicionarGrupo(); }
  }
  definirQuando('amanha9');
  trocarTipo('texto');
  if (editar) preencherEdicao(editar);
  atualizarRepeticao();
  renderizarAnexo();
  renderizarDestinos();
  abrirModal($('modal-agendar'));
}

const dataLocal = (d) => `${d.getFullYear()}-${doisDigitos(d.getMonth() + 1)}-${doisDigitos(d.getDate())}`;

function preencherEdicao(a) {
  for (const { contato } of a.destinos ?? []) if (contato) destinos.set(contato.id, contato);
  const d = new Date(a.enviar_em);
  $('agendar-data').value = dataLocal(d);
  $('agendar-hora').value = `${doisDigitos(d.getHours())}:${doisDigitos(d.getMinutes())}`;
  $('agendar-canal').value = a.canal_id;
  $('agendar-equipe').value = a.departamento_id ?? '';
  $('agendar-repetir').value = a.repetir ?? 'nao';
  $('agendar-ate').value = a.repetir_ate ?? '';
  $('agendar-ritmo').value = String(a.por_minuto ?? 200);
  if (a.midia_caminho) anexo = { caminho: a.midia_caminho, mime: a.midia_mime, nome: a.midia_nome, tamanho: a.midia_tamanho };
  if (a.tipo === 'modelo') {
    trocarTipo('modelo');
    $('agendar-modelo').value = a.modelo_id ?? '';
    const m = ctx.modelos().find((x) => x.id === a.modelo_id);
    montarCampos(m, $('agendar-campos'), $('agendar-previa'));
    [...$('agendar-campos').querySelectorAll('[data-variavel]')].forEach((el, i) => {
      el.value = a.parametros?.[i] ?? '';
      el.dispatchEvent(new Event('input'));
    });
  } else {
    $('agendar-texto').value = a.conteudo ?? '';
  }
}

function atualizarRepeticao() {
  const repete = $('agendar-repetir').value !== 'nao';
  $('agendar-ate-caixa').classList.toggle('hidden', !repete);
  if (repete && !$('agendar-ate').value) {
    const ate = new Date();
    ate.setMonth(ate.getMonth() + 3);
    $('agendar-ate').value = dataLocal(ate);
  }
}

function atualizarRitmo() {
  const n = destinos.size;
  $('agendar-ritmo-caixa').classList.toggle('hidden', n < 2);
  const porMin = Number($('agendar-ritmo').value);
  const minutos = Math.ceil(n / porMin);
  $('agendar-ritmo-dica').textContent = n < 2 ? '' : minutos <= 1
    ? `Os ${n} contatos recebem em cerca de 1 minuto.`
    : `Os ${n} contatos recebem ao longo de cerca de ${minutos} minutos. Um ritmo menor reduz o risco de bloqueio do número pelo WhatsApp.`;
}

// ---------------------------------------------------------------- arquivo anexo
function escolherArquivo() {
  const arquivo = $('agendar-arquivo').files?.[0];
  $('agendar-arquivo').value = '';
  if (!arquivo) return;
  const problema = validarArquivo(arquivo);
  if (problema) return toast(problema, 'aviso', 5000);
  anexo = { arquivo };
  renderizarAnexo();
}

function renderizarAnexo() {
  const nome = anexo?.arquivo?.name ?? anexo?.nome;
  const tam = anexo?.arquivo?.size ?? anexo?.tamanho;
  $('agendar-anexo').innerHTML = anexo
    ? `<span class="chip-destino">${ic('clipe')}${escaparHtml(nome ?? 'arquivo')}${tam ? ` · ${tamanhoLegivel(tam)}` : ''}
        <button type="button" data-remover-anexo title="Remover arquivo">✕</button></span>`
    : '';
  $('agendar-anexar').classList.toggle('hidden', Boolean(anexo));
}

/** Envia o arquivo novo para o Storage (pasta de agendamentos da empresa) e devolve os dados para a RPC. */
async function subirAnexo() {
  if (!anexo) return {};
  if (!anexo.arquivo) return { p_midia_caminho: anexo.caminho, p_midia_mime: anexo.mime, p_midia_nome: anexo.nome, p_midia_tamanho: anexo.tamanho };
  const a = anexo.arquivo;
  const caminho = `${ctx.empresaId()}/agendamentos/${crypto.randomUUID()}/${nomeSeguro(a.name)}`;
  const { error } = await supabase.storage.from('midias').upload(caminho, a, { contentType: a.type, upsert: false });
  if (error) throw new Error(`Não foi possível enviar o arquivo: ${error.message}`);
  anexo = { caminho, mime: a.type, nome: a.name, tamanho: a.size }; // se a RPC falhar, não sobe de novo
  return { p_midia_caminho: caminho, p_midia_mime: a.type, p_midia_nome: a.name, p_midia_tamanho: a.size };
}

// ---------------------------------------------------------------- planilha CSV
async function importarCsv() {
  const arquivo = $('agendar-csv').files?.[0];
  $('agendar-csv').value = '';
  if (!arquivo) return;
  if (arquivo.size > 2 * 1024 * 1024) return toast('Planilha grande demais (máximo 2 MB).', 'aviso');
  const { contatos, invalidas } = contatosDoCsv(await arquivo.text());
  if (!contatos.length) return toast('Nenhum telefone válido na planilha. Use DDD + número, ex.: 84999990001.', 'aviso', 6000);
  const vagas = MAX_CONTATOS - destinos.size;
  const lista = contatos.slice(0, Math.max(0, vagas));
  // Contatos já cadastrados (inclusive o mesmo celular com ou sem o 9)
  const porNumero = new Map();
  const todos = lista.flatMap((c) => variacoes(c.numero));
  for (let i = 0; i < todos.length; i += 150) {
    const { data, error } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone, opt_out_em')
      .eq('ddi', '55').in('numero_telefone', todos.slice(i, i + 150));
    if (error) return toast(error.message, 'erro');
    for (const c of data ?? []) porNumero.set(c.numero_telefone, c);
  }
  const novos = [];
  let adicionados = 0;
  for (const c of lista) {
    const existente = variacoes(c.numero).map((n) => porNumero.get(n)).find(Boolean);
    if (existente) { if (!destinos.has(existente.id)) { destinos.set(existente.id, existente); adicionados += 1; } } else novos.push(c);
  }
  let criados = 0;
  for (let i = 0; i < novos.length; i += 100) {
    const lote = novos.slice(i, i + 100).map((c) => ({ ddi: '55', numero_telefone: c.numero, nome: c.nome || formatarTelefone('55', c.numero) }));
    const { data, error } = await supabase.from('contatos').insert(lote).select('id, nome, ddi, numero_telefone');
    if (error) { toast(`Alguns contatos não foram cadastrados: ${error.message}`, 'erro', 6000); break; }
    for (const c of data ?? []) { destinos.set(c.id, c); criados += 1; adicionados += 1; }
  }
  renderizarDestinos();
  const avisos = [
    `${adicionados} contato(s) adicionado(s) da planilha`,
    criados ? `${criados} cadastrado(s) agora em Contatos` : '',
    invalidas ? `${invalidas} linha(s) sem telefone válido ignorada(s)` : '',
    contatos.length > lista.length ? `${contatos.length - lista.length} acima do limite de ${MAX_CONTATOS} ficaram de fora` : '',
  ].filter(Boolean);
  toast(`${avisos.join(' · ')}.`, adicionados ? 'sucesso' : 'aviso', 7000);
}

function trocarTipo(t) {
  tipo = t;
  document.querySelectorAll('[data-tipo-agendamento]').forEach((b) => b.classList.toggle('ativa', b.dataset.tipoAgendamento === t));
  $('agendar-texto-caixa').classList.toggle('hidden', t !== 'texto');
  $('agendar-modelo-caixa').classList.toggle('hidden', t !== 'modelo');
  $('agendar-texto').required = t === 'texto';
  if (t === 'modelo') atualizarModelos();
}

function atualizarModelos() {
  preencherSeletor($('agendar-modelo'), ctx.modelos(), $('agendar-canal').value);
  montarCampos(null, $('agendar-campos'), $('agendar-previa'));
}

function adicionar(c) {
  if (!ctx.ehGestor() && destinos.size >= 1 && !destinos.has(c.id)) {
    return toast('Atendentes agendam para 1 contato por vez.', 'aviso');
  }
  if (destinos.size >= MAX_CONTATOS) return toast(`No máximo ${MAX_CONTATOS} contatos por agendamento.`, 'aviso');
  destinos.set(c.id, c);
  $('agendar-busca').value = '';
  $('agendar-resultados').innerHTML = '';
  renderizarDestinos();
}

async function adicionarGrupo() {
  const id = $('agendar-grupo').value;
  if (!id) return;
  const { data, error } = await supabase.from('grupo_contato_membros')
    .select('contato:contatos ( id, nome, ddi, numero_telefone, opt_out_em )').eq('grupo_id', id);
  $('agendar-grupo').value = '';
  if (error) return toast(error.message, 'erro');
  let n = 0;
  for (const { contato } of data ?? []) {
    if (contato && destinos.size < MAX_CONTATOS && !destinos.has(contato.id)) { destinos.set(contato.id, contato); n += 1; }
  }
  toast(n ? `${n} contato(s) do grupo adicionado(s).` : 'Nenhum contato novo nesse grupo.', 'info', 2500);
  renderizarDestinos();
}

async function buscarContatos() {
  const termo = $('agendar-busca').value.trim().replace(/[%_,()]/g, '');
  const el = $('agendar-resultados');
  if (termo.length < 2) { el.innerHTML = ''; return; }
  const digitos = termo.replace(/\D/g, '');
  const { data } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone, opt_out_em')
    .or(`nome.ilike.%${termo}%${digitos.length >= 3 ? `,numero_telefone.ilike.%${digitos}%` : ''}`)
    .neq('nome', 'Titular anonimizado').order('nome').limit(8);
  const lista = (data ?? []).filter((c) => !destinos.has(c.id));
  el.innerHTML = lista.length
    ? lista.map((c) => `<button type="button" class="sugestao flex justify-between gap-2" data-add-contato="${escaparHtml(JSON.stringify(c))}">
        <b class="truncate">${escaparHtml(c.nome)}</b><span class="text-xs text-suave shrink-0">${escaparHtml(formatarTelefone(c.ddi, c.numero_telefone))}</span></button>`).join('')
    : '<p class="text-xs text-suave p-2">Nenhum contato encontrado. Cadastre em Contatos → Novo contato.</p>';
}

function renderizarDestinos() {
  const lista = [...destinos.values()];
  const sairam = lista.filter((c) => c.opt_out_em).length;
  $('agendar-contador').textContent = lista.length ? `${lista.length} contato(s)${sairam ? ` · ${sairam} não recebe(m) (SAIR)` : ''}` : '';
  $('agendar-destinos').innerHTML = lista.length
    ? lista.slice(0, 60).map((c) => `<span class="chip-destino ${c.opt_out_em ? 'chip-optout' : ''}" ${c.opt_out_em ? 'title="Pediu para não receber mensagens programadas (SAIR): será pulado"' : ''}>${c.opt_out_em ? ic('proibido') : ''}${escaparHtml(c.nome)}
        <button type="button" data-remover-destino="${c.id}" title="Remover">✕</button></span>`).join('')
      + (lista.length > 60 ? `<span class="text-xs text-suave">e mais ${lista.length - 60}…</span>` : '')
    : '<span class="text-xs text-suave">Nenhum contato escolhido.</span>';
  $('agendar-busca').disabled = !ctx.ehGestor() && lista.length >= 1;
  atualizarRitmo();
}

async function salvar(ev) {
  ev.preventDefault();
  const erro = $('erro-agendar');
  const falhar = (msg) => { erro.textContent = msg; erro.classList.remove('hidden'); };
  erro.classList.add('hidden');
  if (!destinos.size) return falhar('Escolha pelo menos um contato.');
  const quando = new Date(`${$('agendar-data').value}T${$('agendar-hora').value}`);
  if (Number.isNaN(quando.getTime()) || quando < new Date(Date.now() - 60000)) return falhar('Escolha uma data e hora no futuro.');
  const repetir = $('agendar-repetir').value;
  if (repetir !== 'nao' && (!$('agendar-ate').value || $('agendar-ate').value < $('agendar-data').value)) {
    return falhar('Escolha até quando a mensagem se repete (depois do primeiro envio).');
  }
  let modelo = null;
  let params = null;
  if (tipo === 'texto' && !$('agendar-texto').value.trim() && !anexo) return falhar('Escreva a mensagem ou anexe um arquivo.');
  if (tipo === 'texto' && anexo && $('agendar-texto').value.trim().length > 1024) return falhar('Com arquivo, o texto (legenda) deve ter até 1024 caracteres.');
  if (tipo === 'modelo') {
    modelo = ctx.modelos().find((m) => m.id === $('agendar-modelo').value);
    params = lerParametros($('agendar-campos'));
    const problema = validarParametros(modelo, params);
    if (problema) return falhar(problema);
  }
  const botao = $('btn-salvar-agendamento');
  botao.disabled = true;
  let midia = {};
  try {
    if (tipo === 'texto') midia = await subirAnexo();
  } catch (e) {
    botao.disabled = false;
    return falhar(e.message);
  }
  const { error } = await supabase.rpc(editandoId ? 'editar_agendamento' : 'criar_agendamento', {
    ...(editandoId ? { p_agendamento_id: editandoId } : {}),
    p_enviar_em: quando.toISOString(),
    p_canal_id: $('agendar-canal').value,
    p_departamento_id: $('agendar-equipe').value || null,
    p_contatos: [...destinos.keys()],
    p_conteudo: tipo === 'texto' ? $('agendar-texto').value.trim() : null,
    p_modelo_id: modelo?.id ?? null,
    p_parametros: params,
    p_repetir: repetir,
    p_repetir_ate: repetir === 'nao' ? null : $('agendar-ate').value,
    p_por_minuto: destinos.size > 1 ? Number($('agendar-ritmo').value) : 200,
    ...midia,
  });
  botao.disabled = false;
  if (error) return falhar(error.message);
  fecharModal($('modal-agendar'));
  const repete = repetir !== 'nao' ? ` · ${REPETICAO[repetir].toLowerCase()} até ${$('agendar-ate').value.split('-').reverse().join('/')}` : '';
  toast(`${editandoId ? 'Agendamento alterado' : 'Mensagem agendada'} para ${formatarDataHora(quando.toISOString())} (${destinos.size} contato(s))${repete}.`, 'sucesso', 4500);
  const eraEdicao = Boolean(editandoId);
  editandoId = null;
  if (eraEdicao) abrirAgendadas();
}

// ---------------------------------------------------------------- lista
export function abrirAgendadas() {
  aba = 'proximas';
  abrirModal($('modal-agendadas'));
  carregarLista();
}

const STATUS_DESTINO = { pendente: 'Aguardando', enviado: 'Enviado', ignorado: 'Não enviado', falhou: 'Falhou', cancelado: 'Cancelado' };

async function carregarLista() {
  document.querySelectorAll('[data-aba-agendadas]').forEach((b) => b.classList.toggle('ativa', b.dataset.abaAgendadas === aba));
  const el = $('lista-agendadas');
  el.innerHTML = '<div class="spinner mx-auto"></div>';
  let q = supabase.from('agendamentos')
    .select('id, enviar_em, tipo, conteudo, status, criado_em, repetir, repetir_ate, ocorrencia, por_minuto, midia_nome, editado_em, autor:usuarios ( nome ), modelo:modelos_mensagem ( nome ), destinos:agendamento_destinos ( status )');
  q = aba === 'proximas' ? q.in('status', ['agendado', 'processando']).order('enviar_em', { ascending: true })
    : q.in('status', ['concluido', 'cancelado']).order('enviar_em', { ascending: false });
  const { data, error } = await q.limit(100);
  if (error) { el.innerHTML = `<p class="erro">${escaparHtml(error.message)}</p>`; return; }
  el.innerHTML = data.length ? data.map((a) => {
    const cont = {};
    for (const d of a.destinos ?? []) cont[d.status] = (cont[d.status] ?? 0) + 1;
    const resumo = Object.entries(cont).map(([s, n]) => `<span class="situacao situacao-ag-${s}">${STATUS_DESTINO[s]}: ${n}</span>`).join(' ');
    return `
      <div class="ag-item">
        <div class="flex items-start gap-3">
          <div class="ag-quando"><b>${escaparHtml(formatarDataHora(a.enviar_em))}</b>
            <small>${a.status === 'cancelado' ? 'Cancelado' : a.status === 'concluido' ? 'Enviado' : 'Agendado'}</small></div>
          <div class="flex-1 min-w-0">
            <p class="text-sm truncate">${a.tipo === 'modelo' ? `${ic('documento')}Modelo: <b>${escaparHtml(a.modelo?.nome ?? '—')}</b>` : escaparHtml(a.conteudo ?? '')}</p>
            <p class="text-xs text-suave">${(a.destinos ?? []).length} contato(s) · por ${escaparHtml(a.autor?.nome ?? '—')}${a.editado_em ? ' · editado' : ''}</p>
            <div class="flex flex-wrap gap-1 mt-1">
              ${a.repetir && a.repetir !== 'nao' ? `<span class="selo-ag">${ic('repetir')}${REPETICAO[a.repetir]} até ${escaparHtml(String(a.repetir_ate ?? '').split('-').reverse().join('/'))}${a.ocorrencia > 1 ? ` · ${a.ocorrencia}º envio` : ''}</span>` : ''}
              ${a.midia_nome ? `<span class="selo-ag">${ic('clipe')}${escaparHtml(a.midia_nome)}</span>` : ''}
              ${(a.destinos ?? []).length > 1 && a.por_minuto < 200 ? `<span class="selo-ag">${ic('cronometro')}${a.por_minuto} por minuto</span>` : ''}
            </div>
            <div class="flex flex-wrap gap-1 mt-1">${resumo}</div>
          </div>
          <div class="flex flex-col items-end gap-1 shrink-0">
            <button type="button" class="link text-xs" data-detalhes-ag="${a.id}">Detalhes</button>
            ${a.status === 'agendado' && (a.destinos ?? []).every((d) => d.status === 'pendente') ? `<button type="button" class="link text-xs" data-editar-ag="${a.id}">Editar</button>` : ''}
            ${a.status === 'agendado' ? `<button type="button" class="text-xs text-red-500" data-cancelar-ag="${a.id}"
              title="${a.repetir && a.repetir !== 'nao' ? 'Cancela este envio e encerra a repetição' : 'Cancela o envio'}">Cancelar</button>` : ''}
          </div>
        </div>
        <div class="ag-detalhes hidden" data-detalhes-de="${a.id}"></div>
      </div>`;
  }).join('') : `<p class="text-sm text-suave text-center py-6">${aba === 'proximas' ? 'Nenhuma mensagem agendada.' : 'Nada enviado ainda.'}</p>`;
}

async function cliqueLista(ev) {
  const cancelar = ev.target.closest('[data-cancelar-ag]');
  const detalhes = ev.target.closest('[data-detalhes-ag]');
  const abrir = ev.target.closest('[data-abrir-at]');
  const editar = ev.target.closest('[data-editar-ag]');
  if (editar) {
    const { data, error } = await supabase.from('agendamentos')
      .select('id, enviar_em, canal_id, departamento_id, tipo, conteudo, modelo_id, parametros, repetir, repetir_ate, por_minuto, midia_caminho, midia_mime, midia_nome, midia_tamanho, destinos:agendamento_destinos ( contato:contatos ( id, nome, ddi, numero_telefone, opt_out_em ) )')
      .eq('id', editar.dataset.editarAg).maybeSingle();
    if (error || !data) return toast(error?.message ?? 'Agendamento não encontrado.', 'erro');
    fecharModal($('modal-agendadas'));
    await abrirAgendar({ editar: data });
  } else if (cancelar) {
    const serie = cancelar.title.includes('repetição');
    if (!await confirmar(serie ? 'Cancelar este envio? A repetição também termina: nada mais será enviado nesta série.'
      : 'Cancelar esta mensagem agendada? Ela não será enviada a ninguém.')) return;
    const { error } = await supabase.rpc('cancelar_agendamento', { p_agendamento_id: cancelar.dataset.cancelarAg });
    if (error) return toast(error.message, 'erro');
    toast('Agendamento cancelado.', 'sucesso', 2000);
    await carregarLista();
  } else if (detalhes) {
    const caixa = document.querySelector(`[data-detalhes-de="${CSS.escape(detalhes.dataset.detalhesAg)}"]`);
    if (!caixa.classList.contains('hidden')) { caixa.classList.add('hidden'); return; }
    caixa.classList.remove('hidden');
    caixa.innerHTML = '<div class="spinner spinner-sm"></div>';
    const { data } = await supabase.from('agendamento_destinos')
      .select('status, detalhe, atendimento_id, processado_em, contato:contatos ( nome, ddi, numero_telefone )')
      .eq('agendamento_id', detalhes.dataset.detalhesAg).limit(500);
    caixa.innerHTML = (data ?? []).map((d) => `
      <div class="flex items-center gap-2 text-xs py-1 border-t border-borda">
        <span class="flex-1 min-w-0 truncate"><b>${escaparHtml(d.contato?.nome ?? '—')}</b>
          <span class="text-suave">${escaparHtml(formatarTelefone(d.contato?.ddi, d.contato?.numero_telefone))}</span></span>
        <span class="situacao situacao-ag-${d.status}" title="${escaparHtml(d.detalhe ?? '')}">${STATUS_DESTINO[d.status]}</span>
        ${d.atendimento_id ? `<button type="button" class="link" data-abrir-at="${d.atendimento_id}">Abrir</button>` : ''}
      </div>
      ${d.detalhe ? `<p class="text-[11px] text-suave pb-1">${escaparHtml(d.detalhe)}</p>` : ''}`).join('');
  } else if (abrir) {
    fecharModal($('modal-agendadas'));
    ctx.abrirAtendimento(abrir.dataset.abrirAt);
  }
}
