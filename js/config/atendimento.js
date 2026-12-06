/**
 * config/atendimento.js
 * Configurações → Atendimento: Motivos de encerramento, Variáveis e Etiquetas (supervisor, gestor e administrador;
 * a RLS confere com privado.fn_is_gestor). Os dados ficam no estado do painel (app.js), que os usa no chat;
 * aqui só se desenha e grava, e o painel é avisado para redesenhar o que depende deles.
 *
 * Desativar é a ação principal: apagar um motivo tira a tabulação dos atendimentos já encerrados
 * (FK on delete set null) e apagar uma variável esconde os valores já preenchidos.
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, confirmar, ic } from '../utils.js';
import { $, avisarErro, aoEnviar, vazio } from './comum.js';

let ctx = null;

const botaoAcao = (acao, id, rotulo, extra = '') =>
  `<button type="button" class="cfg-acao ${extra}" data-acao="${acao}" data-id="${id}">${rotulo}</button>`;

const setas = (lista, i, tipo) => `
  <button type="button" class="cfg-seta" data-acao="subir-${tipo}" data-id="${lista[i].id}" ${i === 0 ? 'disabled' : ''} title="Subir" aria-label="Subir">↑</button>
  <button type="button" class="cfg-seta" data-acao="descer-${tipo}" data-id="${lista[i].id}" ${i === lista.length - 1 ? 'disabled' : ''} title="Descer" aria-label="Descer">↓</button>`;

/** Troca a ordem de dois itens vizinhos e regrava 1..n (corrige ordens repetidas antigas). */
async function mover(tabela, lista, id, direcao) {
  const i = lista.findIndex((x) => x.id === id);
  const j = i + direcao;
  if (i < 0 || j < 0 || j >= lista.length) return false;
  const nova = [...lista];
  [nova[i], nova[j]] = [nova[j], nova[i]];
  const mudancas = nova.map((x, n) => ({ id: x.id, ordem: n + 1 })).filter((x, n) => nova[n].ordem !== x.ordem);
  for (const m of mudancas) {
    const { error } = await supabase.from(tabela).update({ ordem: m.ordem }).eq('id', m.id);
    if (avisarErro(error)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- motivos de encerramento
const motivosEnc = () => ctx.motivos().filter((m) => m.tipo === 'encerramento');

export function renderizarMotivos() {
  const gestor = ctx.ehGestor();
  const lista = motivosEnc();
  $('lista-motivos-encerramento').innerHTML = lista.length
    ? lista.map((m, i) => `
      <div class="cfg-linha ${m.ativo ? '' : 'inativo'}">
        ${gestor ? setas(lista, i, 'motivo') : ''}
        <span class="flex-1 min-w-0 truncate">${escaparHtml(m.nome)}${m.ativo ? '' : ' <small class="cfg-selo">desativado</small>'}</span>
        <button type="button" class="cfg-acao ${m.pesquisa_nps ? 'text-destaque' : 'text-suave'}" data-acao="nps" data-id="${m.id}" ${gestor ? '' : 'disabled'}
          title="Enviar a pesquisa de satisfação ao finalizar com este motivo">${ic('estrela', m.pesquisa_nps ? '' : 'opacity-40')}${m.pesquisa_nps ? 'envia pesquisa' : 'sem pesquisa'}</button>
        ${gestor ? botaoAcao('ativo-motivo', m.id, m.ativo ? 'desativar' : 'reativar') + botaoAcao('apagar-motivo', m.id, 'apagar', 'perigo') : ''}
      </div>`).join('')
    : vazio('Nenhum motivo cadastrado.', 'Sem motivos, finalizar não pede tabulação.');
  $('form-motivo').classList.toggle('hidden', !gestor);
}

async function criarMotivo() {
  const nome = $('motivo-nome').value.trim().replace(/\s+/g, ' ');
  if (!nome) return;
  const ordem = Math.max(0, ...motivosEnc().map((m) => m.ordem ?? 0)) + 1;
  const { error } = await supabase.from('motivos').insert({ tipo: 'encerramento', nome, ordem });
  if (avisarErro(error, { 23505: 'Esse motivo já existe (talvez desativado).' })) return;
  $('motivo-nome').value = '';
  await ctx.recarregarMotivos();
  renderizarMotivos();
}

async function cliqueMotivos(ev) {
  const b = ev.target.closest('[data-acao]');
  if (!b || b.disabled) return;
  const m = motivosEnc().find((x) => x.id === b.dataset.id);
  if (!m) return;
  const acao = b.dataset.acao;
  let error = null;
  if (acao === 'nps') ({ error } = await supabase.from('motivos').update({ pesquisa_nps: !m.pesquisa_nps }).eq('id', m.id));
  else if (acao === 'ativo-motivo') ({ error } = await supabase.from('motivos').update({ ativo: !m.ativo }).eq('id', m.id));
  else if (acao === 'apagar-motivo') {
    if (!await confirmar(`Apagar o motivo "${m.nome}"?\n\nOs atendimentos já encerrados com ele ficam sem motivo nos relatórios. Para só tirar da lista do atendente, use "desativar".`, { ok: 'Apagar', perigo: true })) return;
    ({ error } = await supabase.from('motivos').delete().eq('id', m.id));
  } else if (acao.startsWith('subir-') || acao.startsWith('descer-')) {
    if (!await mover('motivos', motivosEnc(), m.id, acao.startsWith('subir-') ? -1 : 1)) return;
  } else return;
  if (avisarErro(error)) return;
  await ctx.recarregarMotivos();
  renderizarMotivos();
}

// ---------------------------------------------------------------- variáveis do atendimento
export function renderizarVariaveis() {
  const gestor = ctx.ehGestor();
  const lista = ctx.campos();
  $('lista-campos-config').innerHTML = lista.length
    ? lista.map((c, i) => `
      <div class="cfg-linha ${c.ativo ? '' : 'inativo'}">
        ${gestor ? setas(lista, i, 'campo') : ''}
        <span class="flex-1 min-w-0 truncate">${ic('etiqueta', 'ic-tom')}${escaparHtml(c.rotulo)}${c.ativo ? '' : ' <small class="cfg-selo">desativada</small>'}</span>
        ${gestor ? botaoAcao('ativo-campo', c.id, c.ativo ? 'desativar' : 'reativar') + botaoAcao('apagar-campo', c.id, 'apagar', 'perigo') : ''}
      </div>`).join('')
    : vazio('Nenhuma variável personalizada.', 'Protocolo e telefone já aparecem sempre no painel do chat.');
  $('form-campo').classList.toggle('hidden', !gestor);
}

async function criarVariavel() {
  const rotulo = $('campo-rotulo').value.trim().replace(/\s+/g, ' ');
  if (!rotulo) return;
  const ordem = Math.max(0, ...ctx.campos().map((c) => c.ordem ?? 0)) + 1;
  const { error } = await supabase.from('campos_personalizados').insert({ rotulo, ordem });
  if (avisarErro(error, { 23505: 'Essa variável já existe (talvez desativada).' })) return;
  $('campo-rotulo').value = '';
  await depoisDeMudarVariaveis();
}

async function depoisDeMudarVariaveis() {
  await ctx.recarregarCampos();
  renderizarVariaveis();
  ctx.aoMudarCampos?.();
}

async function cliqueVariaveis(ev) {
  const b = ev.target.closest('[data-acao]');
  if (!b || b.disabled) return;
  const c = ctx.campos().find((x) => x.id === b.dataset.id);
  if (!c) return;
  const acao = b.dataset.acao;
  let error = null;
  if (acao === 'ativo-campo') ({ error } = await supabase.from('campos_personalizados').update({ ativo: !c.ativo }).eq('id', c.id));
  else if (acao === 'apagar-campo') {
    if (!await confirmar(`Apagar a variável "${c.rotulo}"?\n\nOs valores já preenchidos nos atendimentos deixam de aparecer. Para só esconder do painel do chat, use "desativar".`, { ok: 'Apagar', perigo: true })) return;
    ({ error } = await supabase.from('campos_personalizados').delete().eq('id', c.id));
  } else if (acao.startsWith('subir-') || acao.startsWith('descer-')) {
    if (!await mover('campos_personalizados', ctx.campos(), c.id, acao.startsWith('subir-') ? -1 : 1)) return;
  } else return;
  if (avisarErro(error)) return;
  await depoisDeMudarVariaveis();
}

// ---------------------------------------------------------------- etiquetas
export function renderizarEtiquetas() {
  const gestor = ctx.ehGestor();
  const lista = ctx.etiquetas();
  $('lista-etiquetas-config').innerHTML = lista.length
    ? lista.map((e) => `
      <div class="cfg-linha">
        <span class="etiqueta" style="--etq-cor:${escaparHtml(e.cor_identificacao)}">${escaparHtml(e.nome)}</span>
        <span class="flex-1"></span>
        ${gestor ? `<input type="color" class="cfg-cor" value="${escaparHtml(e.cor_identificacao)}" data-cor-etiqueta="${e.id}" title="Mudar a cor" aria-label="Cor de ${escaparHtml(e.nome)}" />
          ${botaoAcao('apagar-etiqueta', e.id, 'apagar', 'perigo')}` : ''}
      </div>`).join('')
    : vazio('Nenhuma etiqueta ainda.', 'Crie a primeira ao lado (ex.: VIP, Convênio, Retorno).');
  $('form-etiqueta').classList.toggle('hidden', !gestor);
}

async function criarEtiqueta() {
  const nome = $('etiqueta-nome').value.trim().replace(/\s+/g, ' ');
  if (!nome) return;
  const { error } = await supabase.from('etiquetas').insert({ nome, cor_identificacao: $('etiqueta-cor').value });
  if (avisarErro(error, { 23505: 'Já existe uma etiqueta com esse nome.' })) return;
  $('etiqueta-nome').value = '';
  await depoisDeMudarEtiquetas();
}

async function depoisDeMudarEtiquetas() {
  await ctx.recarregarEtiquetas();
  renderizarEtiquetas();
  ctx.aoMudarEtiquetas?.();
}

async function cliqueEtiquetas(ev) {
  const b = ev.target.closest('[data-acao="apagar-etiqueta"]');
  if (!b || !ctx.ehGestor()) return;
  const e = ctx.etiquetas().find((x) => x.id === b.dataset.id);
  if (!e || !await confirmar(`Apagar a etiqueta "${e.nome}"?\n\nEla sai de todos os contatos.`, { ok: 'Apagar', perigo: true })) return;
  const { error } = await supabase.from('etiquetas').delete().eq('id', e.id);
  if (avisarErro(error)) return;
  await depoisDeMudarEtiquetas();
}

async function mudarCorEtiqueta(ev) {
  const el = ev.target.closest('[data-cor-etiqueta]');
  if (!el || !/^#[0-9a-f]{6}$/i.test(el.value)) return;
  const { error } = await supabase.from('etiquetas').update({ cor_identificacao: el.value }).eq('id', el.dataset.corEtiqueta);
  if (avisarErro(error)) return;
  await depoisDeMudarEtiquetas();
}

/**
 * @param {object} opcoes
 * @param {() => boolean} opcoes.ehGestor
 * @param {() => object[]} opcoes.motivos  @param {() => Promise} opcoes.recarregarMotivos
 * @param {() => object[]} opcoes.campos   @param {() => Promise} opcoes.recarregarCampos   @param {() => void} opcoes.aoMudarCampos
 * @param {() => object[]} opcoes.etiquetas @param {() => Promise} opcoes.recarregarEtiquetas @param {() => void} opcoes.aoMudarEtiquetas
 */
export function inicializarConfigAtendimento(opcoes) {
  ctx = opcoes;
  aoEnviar('form-motivo', criarMotivo, 'Adicionando…');
  aoEnviar('form-campo', criarVariavel, 'Adicionando…');
  aoEnviar('form-etiqueta', criarEtiqueta, 'Criando…');
  $('lista-motivos-encerramento').addEventListener('click', cliqueMotivos);
  $('lista-campos-config').addEventListener('click', cliqueVariaveis);
  $('lista-etiquetas-config').addEventListener('click', cliqueEtiquetas);
  $('lista-etiquetas-config').addEventListener('change', mudarCorEtiqueta);
}
