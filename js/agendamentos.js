/**
 * agendamentos.js
 * Mensagens agendadas para 1 ou mais contatos (vários: só admin e supervisor).
 *   • texto livre: chega só a quem conversou nas últimas 24 h na hora do envio (regra do WhatsApp);
 *   • modelo aprovado: chega a todos. {{nome}} vira o primeiro nome de cada contato.
 * O envio é feito pelo banco (pg_cron, a cada minuto) com a mesma fila das mensagens normais.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, fecharModal, formatarDataHora, debounce, formatarTelefone } from './utils.js';
import { preencherSeletor, montarCampos, lerParametros, validarParametros } from './modelos.js';

const $ = (id) => document.getElementById(id);
const MAX_CONTATOS = 500;
let ctx = null;
let destinos = new Map(); // contato_id → { id, nome, ddi, numero_telefone }
let tipo = 'texto';
let aba = 'proximas';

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

/** Abre o formulário. `contatos` já entram como destino (ex.: o contato da conversa aberta). */
export async function abrirAgendar({ contatos = [], grupoId = null } = {}) {
  destinos = new Map(contatos.map((c) => [c.id, c]));
  $('form-agendar').reset();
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
  renderizarDestinos();
  abrirModal($('modal-agendar'));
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
    .select('contato:contatos ( id, nome, ddi, numero_telefone )').eq('grupo_id', id);
  $('agendar-grupo').value = '';
  if (error) return toast(error.message, 'erro');
  let n = 0;
  for (const { contato } of data ?? []) {
    if (contato && destinos.size < MAX_CONTATOS && !destinos.has(contato.id)) { destinos.set(contato.id, contato); n += 1; }
  }
  toast(n ? `${n} contato(s) do grupo adicionados.` : 'Nenhum contato novo nesse grupo.', 'info', 2500);
  renderizarDestinos();
}

async function buscarContatos() {
  const termo = $('agendar-busca').value.trim().replace(/[%_,()]/g, '');
  const el = $('agendar-resultados');
  if (termo.length < 2) { el.innerHTML = ''; return; }
  const digitos = termo.replace(/\D/g, '');
  const { data } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone')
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
  $('agendar-contador').textContent = lista.length ? `${lista.length} contato(s)` : '';
  $('agendar-destinos').innerHTML = lista.length
    ? lista.slice(0, 60).map((c) => `<span class="chip-destino">${escaparHtml(c.nome)}
        <button type="button" data-remover-destino="${c.id}" title="Remover">✕</button></span>`).join('')
      + (lista.length > 60 ? `<span class="text-xs text-suave">e mais ${lista.length - 60}…</span>` : '')
    : '<span class="text-xs text-suave">Nenhum contato escolhido.</span>';
  $('agendar-busca').disabled = !ctx.ehGestor() && lista.length >= 1;
}

async function salvar(ev) {
  ev.preventDefault();
  const erro = $('erro-agendar');
  const falhar = (msg) => { erro.textContent = msg; erro.classList.remove('hidden'); };
  erro.classList.add('hidden');
  if (!destinos.size) return falhar('Escolha pelo menos um contato.');
  const quando = new Date(`${$('agendar-data').value}T${$('agendar-hora').value}`);
  if (Number.isNaN(quando.getTime()) || quando < new Date(Date.now() - 60000)) return falhar('Escolha uma data e hora no futuro.');
  let modelo = null;
  let params = null;
  if (tipo === 'modelo') {
    modelo = ctx.modelos().find((m) => m.id === $('agendar-modelo').value);
    params = lerParametros($('agendar-campos'));
    const problema = validarParametros(modelo, params);
    if (problema) return falhar(problema);
  }
  const botao = $('btn-salvar-agendamento');
  botao.disabled = true;
  const { error } = await supabase.rpc('criar_agendamento', {
    p_enviar_em: quando.toISOString(),
    p_canal_id: $('agendar-canal').value,
    p_departamento_id: $('agendar-equipe').value || null,
    p_contatos: [...destinos.keys()],
    p_conteudo: tipo === 'texto' ? $('agendar-texto').value.trim() : null,
    p_modelo_id: modelo?.id ?? null,
    p_parametros: params,
  });
  botao.disabled = false;
  if (error) return falhar(error.message);
  fecharModal($('modal-agendar'));
  toast(`Mensagem agendada para ${formatarDataHora(quando.toISOString())} (${destinos.size} contato(s)).`, 'sucesso', 4000);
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
    .select('id, enviar_em, tipo, conteudo, status, criado_em, autor:usuarios ( nome ), modelo:modelos_mensagem ( nome ), destinos:agendamento_destinos ( status )');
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
            <p class="text-sm truncate">${a.tipo === 'modelo' ? `📄 Modelo: <b>${escaparHtml(a.modelo?.nome ?? '—')}</b>` : escaparHtml(a.conteudo ?? '')}</p>
            <p class="text-xs text-suave">${(a.destinos ?? []).length} contato(s) · por ${escaparHtml(a.autor?.nome ?? '—')}</p>
            <div class="flex flex-wrap gap-1 mt-1">${resumo}</div>
          </div>
          <div class="flex flex-col items-end gap-1 shrink-0">
            <button type="button" class="link text-xs" data-detalhes-ag="${a.id}">Detalhes</button>
            ${a.status === 'agendado' ? `<button type="button" class="text-xs text-red-500" data-cancelar-ag="${a.id}">Cancelar</button>` : ''}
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
  if (cancelar) {
    if (!confirm('Cancelar esta mensagem agendada? Ela não será enviada a ninguém.')) return;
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
