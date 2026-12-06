/**
 * config/automacoes.js
 * Configurações → Automações (administrador e gestor):
 *   • encerramento por inatividade (paciente sem responder há N minutos → mensagem + motivo);
 *   • menu de boas-vindas (o paciente escolhe a equipe pelo número);
 *   • distribuição automática da fila para quem está disponível;
 *   • alerta de demora para administradores, gestores e supervisores.
 * As regras rodam no banco (trigger da mensagem e pg_cron a cada minuto); aqui só se configura.
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, toast } from '../utils.js';
import { limpar, marcar } from './alteracoes.js';
import { aoClicar, avisarErro, salvarEmpresa } from './comum.js';

const $ = (id) => document.getElementById(id);
let ctx = null;
let pronto = false;
let opcoes = []; // { rotulo, departamento_id, resposta }

function equipesHtml(selecionada) {
  return `<option value="">Escolha a equipe…</option>${ctx.departamentos()
    .map((d) => `<option value="${d.id}" ${d.id === selecionada ? 'selected' : ''}>${escaparHtml(d.nome)}</option>`).join('')}`;
}

function renderizarOpcoes() {
  $('auto-menu-opcoes').innerHTML = opcoes.length ? opcoes.map((o, i) => `
    <div class="menu-opcao" data-opcao="${i}">
      <span class="menu-numero" title="O paciente digita este número">${i + 1}</span>
      <input class="campo campo-sm" data-campo="rotulo" maxlength="60" placeholder="Nome da opção (ex.: Agendar consulta)" value="${escaparHtml(o.rotulo)}" aria-label="Nome da opção ${i + 1}" />
      <select class="campo campo-sm" data-campo="departamento_id" aria-label="Equipe da opção ${i + 1}">${equipesHtml(o.departamento_id)}</select>
      <input class="campo campo-sm menu-resposta" data-campo="resposta" maxlength="500" placeholder="Resposta (opcional). Use {{equipe}}" value="${escaparHtml(o.resposta ?? '')}" aria-label="Resposta da opção ${i + 1}" />
      <button type="button" class="btn-icone" data-remover-opcao="${i}" title="Remover opção">✕</button>
    </div>`).join('')
    : '<p class="text-sm text-suave">Nenhuma opção. Adicione pelo menos uma para o menu funcionar.</p>';
  $('btn-auto-menu-add').disabled = opcoes.length >= 9;
  atualizarPrevia();
}

function atualizarPrevia() {
  const linhas = opcoes.filter((o) => o.rotulo.trim()).map((o, i) => `*${i + 1}* - ${o.rotulo.trim()}`);
  $('auto-menu-previa').textContent = linhas.length ? `${$('auto-menu-msg').value.trim()}\n\n${linhas.join('\n')}` : '';
}

function atualizarBlocos() {
  $('auto-inat-campos').classList.toggle('desligado', !$('auto-inat-ativo').checked);
  $('auto-menu-campos').classList.toggle('desligado', !$('auto-menu-ativo').checked);
}

async function salvar() {
  const inatAtivo = $('auto-inat-ativo').checked;
  const minutos = Number($('auto-inat-min').value);
  if (inatAtivo && !(minutos >= 5 && minutos <= 1440)) return toast('O tempo sem resposta deve ser de 5 a 1440 minutos.', 'aviso');
  const validas = opcoes.filter((o) => o.rotulo.trim() || o.departamento_id);
  if (validas.some((o) => !o.rotulo.trim() || !o.departamento_id)) return toast('Cada opção do menu precisa de um nome e de uma equipe.', 'aviso');
  if ($('auto-menu-ativo').checked && !validas.length) return toast('Adicione pelo menos uma opção ao menu de boas-vindas.', 'aviso');
  // Primeiro o menu (a RPC valida as opções); só depois os campos da empresa, para não salvar metade
  const menu = await supabase.rpc('salvar_menu_opcoes', { p_opcoes: validas.map((o) => ({ rotulo: o.rotulo.trim(), departamento_id: o.departamento_id, resposta: o.resposta?.trim() || null })) });
  if (avisarErro(menu.error)) return;
  const ok = await salvarEmpresa(ctx.perfil().empresa_id, {
      inatividade_min: inatAtivo ? minutos : null,
      inatividade_mensagem: $('auto-inat-msg').value.trim() || null,
      inatividade_motivo_id: $('auto-inat-motivo').value || null,
      menu_ativo: $('auto-menu-ativo').checked,
      ...($('auto-menu-msg').value.trim() ? { menu_mensagem: $('auto-menu-msg').value.trim() } : {}),
      distribuicao_automatica: $('auto-distribuir').checked,
      alerta_espera_min: $('auto-alerta').value ? Number($('auto-alerta').value) : null,
      optout_mensagem: $('auto-optout-msg').value.trim() || null,
      optin_mensagem: $('auto-optin-msg').value.trim() || null,
  });
  if (!ok) return;
  limpar('automacoes');
  ctx.aoMudarEmpresa?.({ alerta_espera_min: $('auto-alerta').value ? Number($('auto-alerta').value) : null });
  toast('Automações salvas.', 'sucesso');
}

export async function carregar(opcoesCtx) {
  ctx = opcoesCtx;
  if (!pronto) {
    $('auto-menu-opcoes').addEventListener('input', (ev) => {
      const linha = ev.target.closest('[data-opcao]');
      if (!linha || !ev.target.dataset.campo) return;
      opcoes[Number(linha.dataset.opcao)][ev.target.dataset.campo] = ev.target.value;
      atualizarPrevia();
    });
    $('auto-menu-opcoes').addEventListener('change', (ev) => {
      const linha = ev.target.closest('[data-opcao]');
      if (linha && ev.target.dataset.campo) opcoes[Number(linha.dataset.opcao)][ev.target.dataset.campo] = ev.target.value;
    });
    $('auto-menu-opcoes').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-remover-opcao]');
      if (!b) return;
      opcoes.splice(Number(b.dataset.removerOpcao), 1);
      renderizarOpcoes();
      marcar('automacoes');
    });
    $('btn-auto-menu-add').addEventListener('click', () => {
      opcoes.push({ rotulo: '', departamento_id: '', resposta: '' });
      renderizarOpcoes();
      marcar('automacoes');
      $('auto-menu-opcoes').querySelector('[data-opcao]:last-child [data-campo="rotulo"]')?.focus();
    });
    $('auto-menu-msg').addEventListener('input', atualizarPrevia);
    $('auto-inat-ativo').addEventListener('change', atualizarBlocos);
    $('auto-menu-ativo').addEventListener('change', atualizarBlocos);
    aoClicar('btn-salvar-automacoes', salvar);
    pronto = true;
  }
  const [emp, mot, menu] = await Promise.all([
    supabase.from('empresas').select('inatividade_min, inatividade_mensagem, inatividade_motivo_id, menu_ativo, menu_mensagem, distribuicao_automatica, alerta_espera_min, optout_mensagem, optin_mensagem')
      .eq('id', ctx.perfil().empresa_id).maybeSingle(),
    supabase.from('motivos').select('id, nome').eq('tipo', 'encerramento').eq('ativo', true).order('ordem').order('nome'),
    supabase.from('menu_opcoes').select('numero, rotulo, departamento_id, resposta').order('numero'),
  ]);
  if (emp.error) return toast(emp.error.message, 'erro');
  const e = emp.data ?? {};
  $('auto-inat-ativo').checked = e.inatividade_min != null;
  $('auto-inat-min').value = e.inatividade_min ?? 10;
  $('auto-inat-msg').value = e.inatividade_mensagem ?? '';
  $('auto-inat-motivo').innerHTML = `<option value="">Sem motivo</option>${(mot.data ?? [])
    .map((m) => `<option value="${m.id}">${escaparHtml(m.nome)}</option>`).join('')}`;
  $('auto-inat-motivo').value = e.inatividade_motivo_id ?? '';
  $('auto-menu-ativo').checked = Boolean(e.menu_ativo);
  $('auto-menu-msg').value = e.menu_mensagem ?? '';
  $('auto-distribuir').checked = Boolean(e.distribuicao_automatica);
  $('auto-alerta').value = e.alerta_espera_min ? String(e.alerta_espera_min) : '';
  $('auto-optout-msg').value = e.optout_mensagem ?? '';
  $('auto-optin-msg').value = e.optin_mensagem ?? '';
  opcoes = (menu.data ?? []).map((o) => ({ rotulo: o.rotulo, departamento_id: o.departamento_id, resposta: o.resposta ?? '' }));
  $('auto-sem-equipes').classList.toggle('hidden', ctx.departamentos().length > 0);
  renderizarOpcoes();
  atualizarBlocos();
  limpar('automacoes');
}
