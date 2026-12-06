/**
 * config/painel.js
 * A janela de Configurações: abrir, trocar de seção, carregar cada seção só quando aberta (uma vez por abertura),
 * permissões do menu e busca. As seções em si ficam nos outros módulos de js/config/ (baixados sob demanda) e em
 * config-cadastros.js / pausas.js / respostas.js.
 *
 * Quem vê o quê (a RLS e as RPCs conferem de novo no banco):
 *   • administrador: tudo;
 *   • gestor: configura a operação (itens com data-so-config): horários, feriados, respostas, etiquetas, motivos,
 *     variáveis, equipes, pausas, alertas, mensagens automáticas, automações e agenda. Itens data-so-admin ficam fora;
 *   • supervisor: acompanha a operação: Equipes (membros), Controles de Pausas e de Alertas (só leitura e ações do dia);
 *   • operador (atendente): Minhas preferências (data-todos) e, com a permissão "gerenciar respostas", Respostas rápidas.
 */
import { toast, abrirModal, escaparHtml } from '../utils.js';
import { $ } from './comum.js';
import { inicializarAlteracoes, inicializarBusca, podeSair, limpar as limparAlteracoes } from './alteracoes.js';
import { inicializarTextos, atualizarTextos } from './textos.js';

let ctx = null;
let secoes = {};
let carregadas = new Set();
let limparBusca = () => {};

const modulo = (arquivo) => () => import(`./${arquivo}.js`).then((m) => m.carregar(ctx.ctxSecoes));

/** Seções carregadas por módulo próprio de js/config/ (o nome do arquivo segue a seção). */
const MODULOS = {
  primeiros: modulo('primeiros-passos'), empresa: modulo('empresa'), feriados: modulo('feriados'),
  modelos: modulo('modelos'), automacoes: modulo('automacoes'), agenda: modulo('agenda'),
  integracao: modulo('integracao'), historico: modulo('historico'),
  custos: modulo('custos'), sessao: modulo('sessao'), situacao: modulo('situacao'),
};

async function carregarSecao(aba) {
  if (carregadas.has(aba)) return;
  carregadas.add(aba);
  const painel = document.querySelector(`[data-painel-config="${aba}"]`);
  painel?.setAttribute('aria-busy', 'true');
  try {
    await (secoes[aba] ?? MODULOS[aba])?.();
    atualizarTextos();        // prévias "como o paciente recebe"
    limparAlteracoes(aba);    // valores recém-carregados não contam como alteração
  } catch (e) {
    carregadas.delete(aba);
    console.error(e);
    toast('Não foi possível carregar esta seção. Feche e abra de novo; se continuar, confira a conexão.', 'erro', 6000);
  } finally {
    painel?.removeAttribute('aria-busy');
  }
}

const secaoAtual = () => document.querySelector('.config-nav [data-config].ativa')?.dataset.config;

export async function irPara(aba) {
  const item = document.querySelector(`.config-nav [data-config="${aba}"]`);
  if (!item || item.classList.contains('hidden')) return; // seção que esta pessoa não pode ver
  const atual = secaoAtual();
  if (atual && atual !== aba && !(await podeSair(atual))) return;
  document.querySelectorAll('.config-nav [data-config]').forEach((b) => {
    b.classList.toggle('ativa', b.dataset.config === aba);
    if (b.dataset.config === aba) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('[data-painel-config]').forEach((p) => p.classList.toggle('hidden', p.dataset.painelConfig !== aba));
  const sel = $('config-secao-celular');
  if (sel) sel.value = aba;
  document.querySelector('.config-conteudo')?.scrollTo({ top: 0 });
  await carregarSecao(aba);
}

/** Esconde o título de um grupo do menu quando nenhum item dele está visível para esta pessoa. */
function ajustarGrupos() {
  for (const grupo of document.querySelectorAll('.config-nav .config-grupo')) {
    let el = grupo.nextElementSibling;
    let algum = false;
    while (el && !el.classList.contains('config-grupo')) {
      if (el.classList.contains('config-item') && !el.classList.contains('hidden')) algum = true;
      el = el.nextElementSibling;
    }
    grupo.classList.toggle('hidden', !algum);
  }
}

function aplicarPermissoes() {
  const perfil = ctx.perfil();
  const admin = perfil.funcao === 'admin';
  const configura = ctx.podeConfigurar();
  const gestor = ctx.ehGestor();
  document.querySelectorAll('.config-nav .config-item').forEach((b) => {
    let visivel;
    if (b.hasAttribute('data-todos') || admin) visivel = true;
    else if (b.hasAttribute('data-so-admin')) visivel = false;
    else if (b.hasAttribute('data-so-config')) visivel = configura;
    // Liderança (respostas, etiquetas, motivos, variáveis, equipes, pausas, alertas); respostas também pelo perfil
    else visivel = gestor || (b.dataset.config === 'respostas' && Boolean(ctx.pode?.('gerenciar_respostas')));
    b.classList.toggle('hidden', !visivel);
  });
  // Outros elementos marcados como "só administrador" dentro das seções
  document.querySelectorAll('[data-so-admin]:not(.config-item)').forEach((el) => el.classList.toggle('hidden', !admin));
  ajustarGrupos();
  montarSeletorCelular();
  return { admin, gestor };
}

/** No celular, o menu lateral vira uma lista de seleção (mesmos grupos e só as seções que a pessoa pode ver). */
function montarSeletorCelular() {
  const sel = $('config-secao-celular');
  if (!sel) return;
  const partes = [];
  let grupo = null;
  for (const el of document.querySelectorAll('.config-nav .config-grupo, .config-nav .config-item')) {
    if (el.classList.contains('hidden')) continue;
    if (el.classList.contains('config-grupo')) {
      if (grupo) partes.push('</optgroup>');
      grupo = el.textContent.trim();
      partes.push(`<optgroup label="${escaparHtml(grupo)}">`);
    } else {
      const nome = el.querySelector('b')?.textContent.trim() ?? el.dataset.config;
      partes.push(`<option value="${escaparHtml(el.dataset.config)}">${escaparHtml(nome)}</option>`);
    }
  }
  if (grupo) partes.push('</optgroup>');
  sel.innerHTML = partes.join('');
}

/** Abre a janela. Sem `aba`: admin de empresa nova começa por Primeiros passos; senão Dados da empresa. */
export async function abrirConfig(aba) {
  const { admin } = aplicarPermissoes();
  ctx.aoAbrir?.();
  carregadas = new Set();
  limparAlteracoes();
  limparBusca();
  document.querySelectorAll('.config-nav [data-config]').forEach((b) => { b.classList.remove('ativa'); b.removeAttribute('aria-current'); });
  let inicial = aba ?? (admin ? 'empresa' : ctx.podeConfigurar() ? 'horarios' : ctx.ehGestor() ? 'pausas' : 'preferencias');
  if (admin && !aba) {
    const { empresaPronta } = await import('./primeiros-passos.js');
    if (!(await empresaPronta(ctx.ctxSecoes))) inicial = 'primeiros'; // empresa nova: começa pela lista do que falta
  }
  if (document.querySelector(`.config-nav [data-config="${inicial}"]`)?.classList.contains('hidden')) inicial = 'preferencias';
  abrirModal($('modal-convite'));
  await irPara(inicial);
}

/** Depois de um pacote/importação: as seções relêem ao abrir (menos a atual). */
export function invalidarSecoes(manter = []) {
  carregadas = new Set(manter);
}

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.perfil
 * @param {() => boolean} opcoes.ehGestor  liderança (admin, gestor, supervisor)
 * @param {() => boolean} opcoes.podeConfigurar  configura a operação (admin, gestor)
 * @param {object} opcoes.ctxSecoes  contexto passado ao carregar() de cada módulo de js/config/
 * @param {Record<string, () => Promise|void>} opcoes.secoes  carregadores das seções que não têm módulo próprio
 * @param {() => void} [opcoes.aoAbrir]  limpa formulários antes de abrir
 */
export function inicializarPainelConfig(opcoes) {
  ctx = opcoes;
  secoes = opcoes.secoes ?? {};
  document.querySelectorAll('.config-nav [data-config]').forEach((b) => b.addEventListener('click', () => irPara(b.dataset.config)));
  $('config-secao-celular')?.addEventListener('change', async (ev) => {
    const desejada = ev.target.value;
    await irPara(desejada);
    ev.target.value = secaoAtual() ?? desejada; // se a pessoa desistiu de sair (alterações não salvas), volta a seleção
  });
  inicializarTextos({ perfil: opcoes.perfil });
  inicializarAlteracoes();
  limparBusca = inicializarBusca(irPara) ?? limparBusca;
  $('modal-convite').antesDeFechar = () => podeSair();
}
