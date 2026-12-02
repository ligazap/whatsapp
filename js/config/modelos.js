/**
 * config/modelos.js
 * Configurações → Modelos de mensagem (admin): lista os modelos do canal com a situação na Meta,
 * mostra os pedidos feitos pelo painel (e o motivo, se a Meta recusou) e cria um modelo novo:
 * nome amigável → nome técnico, categoria, texto com {{1}}, {{2}}…, um exemplo por variável e prévia.
 * O envio à Meta é feito pelo backend (RPC pedir_modelo → banco → backend).
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, toast, formatarDataHora } from '../utils.js';

const $ = (id) => document.getElementById(id);
let ctx = null;
let pronto = false;

const SITUACAO = {
  APPROVED: ['ok', 'Aprovado'], PENDING: ['espera', 'Em análise'], IN_APPEAL: ['espera', 'Em recurso'],
  REJECTED: ['ruim', 'Recusado'], PAUSED: ['ruim', 'Pausado pela Meta'], DISABLED: ['ruim', 'Desativado'],
};
const CATEGORIA = { UTILITY: 'Utilidade', MARKETING: 'Marketing', AUTHENTICATION: 'Autenticação' };

/** "Lembrete de Consulta!" → "lembrete_de_consulta" (o formato que a Meta aceita). */
export const nomeTecnico = (t) => t.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 512);

const variaveisDo = (texto) => [...new Set([...texto.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);

function renderizarExemplos() {
  const nums = variaveisDo($('mod-corpo').value);
  const atuais = Object.fromEntries([...document.querySelectorAll('[data-exemplo]')].map((el) => [el.dataset.exemplo, el.value]));
  $('mod-exemplos').innerHTML = nums.length ? `<span class="rotulo">Exemplos (a Meta usa para aprovar)</span>${nums.map((n) => `
    <div class="flex items-center gap-2"><code class="text-xs w-12">{{${n}}}</code>
      <input class="campo campo-sm flex-1" data-exemplo="${n}" maxlength="200" required value="${escaparHtml(atuais[n] ?? '')}"
        placeholder="${n === 1 ? 'Ex.: Maria' : n === 2 ? 'Ex.: 10/12 às 9h' : 'Exemplo'}" /></div>`).join('')}` : '';
  atualizarPrevia();
}

function atualizarPrevia() {
  const ex = Object.fromEntries([...document.querySelectorAll('[data-exemplo]')].map((el) => [el.dataset.exemplo, el.value.trim()]));
  const texto = $('mod-corpo').value.trim().replace(/\{\{(\d+)\}\}/g, (t, n) => ex[n] || t);
  $('mod-previa').classList.toggle('hidden', !texto);
  $('mod-previa-texto').textContent = texto;
}

async function carregarLista() {
  const canal = $('mod-canal').value;
  if (!canal) { $('mod-lista').innerHTML = '<p class="text-sm text-suave">Cadastre um canal primeiro (WhatsApp → Canais).</p>'; return; }
  const [mods, peds] = await Promise.all([
    supabase.from('modelos_mensagem').select('nome, idioma, categoria, status, corpo, suportado, atualizado_em').eq('canal_id', canal).order('nome'),
    supabase.from('modelos_pedidos').select('nome, categoria, status, erro, criado_em').eq('canal_id', canal).neq('status', 'enviado').order('criado_em', { ascending: false }).limit(20),
  ]);
  const lista = mods.data ?? [];
  const ultima = lista.reduce((m, x) => (x.atualizado_em > m ? x.atualizado_em : m), '');
  $('mod-sinc').textContent = ultima ? `Última sincronização: ${formatarDataHora(ultima)} (automática de hora em hora).` : 'Ainda não sincronizado.';
  const pedidos = (peds.data ?? []).map((p) => `
    <div class="mod-item">
      <div class="flex items-center justify-between gap-2"><b class="truncate">${escaparHtml(p.nome)}</b>
        <span class="mod-status ${p.status === 'erro' ? 'ruim' : 'espera'}">${p.status === 'erro' ? 'Não enviado' : 'Enviando…'}</span></div>
      ${p.erro ? `<p class="text-xs text-red-500 mt-1">${escaparHtml(p.erro)}</p>` : ''}
    </div>`).join('');
  $('mod-lista').innerHTML = (pedidos + lista.map((m) => {
    const [cls, rotulo] = SITUACAO[m.status] ?? ['espera', m.status];
    return `
      <div class="mod-item">
        <div class="flex items-center justify-between gap-2">
          <b class="truncate">${escaparHtml(m.nome)} <small class="text-suave font-normal">${escaparHtml(m.idioma)} · ${escaparHtml(CATEGORIA[m.categoria] ?? m.categoria ?? '')}</small></b>
          <span class="mod-status ${cls}">${escaparHtml(rotulo)}</span></div>
        ${m.corpo ? `<p class="text-xs text-suave mt-1 whitespace-pre-wrap">${escaparHtml(m.corpo.slice(0, 220))}${m.corpo.length > 220 ? '…' : ''}</p>` : ''}
        ${m.status === 'APPROVED' && !m.suportado ? '<p class="text-[11px] text-amber-600 mt-1">Tem mídia no cabeçalho ou botão com variável: o LigaZap ainda não envia este tipo.</p>' : ''}
      </div>`;
  }).join('')) || '<p class="text-sm text-suave">Nenhum modelo neste canal ainda. Crie o primeiro ao lado.</p>';
}

async function criar(ev) {
  ev.preventDefault();
  const erro = $('erro-modelo');
  erro.classList.add('hidden');
  const exemplos = [...document.querySelectorAll('[data-exemplo]')].sort((a, b) => a.dataset.exemplo - b.dataset.exemplo).map((el) => el.value.trim());
  const { error } = await supabase.rpc('pedir_modelo', {
    p_canal_id: $('mod-canal').value, p_nome: nomeTecnico($('mod-titulo').value),
    p_categoria: document.querySelector('[name="mod-categoria"]:checked').value,
    p_corpo: $('mod-corpo').value, p_exemplos: exemplos,
  });
  if (error) { erro.textContent = error.message; erro.classList.remove('hidden'); return; }
  $('form-modelo-novo').reset();
  renderizarExemplos();
  $('mod-nome').textContent = '—';
  toast('Modelo enviado para a Meta. A análise costuma levar de minutos a 24 h; a situação aparece na lista.', 'sucesso', 6000);
  setTimeout(carregarLista, 4000);
  await carregarLista();
}

export async function carregar(opcoes) {
  ctx = opcoes;
  if (!pronto) {
    $('mod-canal').addEventListener('change', carregarLista);
    $('mod-titulo').addEventListener('input', () => { $('mod-nome').textContent = nomeTecnico($('mod-titulo').value) || '—'; });
    $('mod-corpo').addEventListener('input', renderizarExemplos);
    $('mod-exemplos').addEventListener('input', atualizarPrevia);
    $('btn-mod-variavel').addEventListener('click', () => {
      const proxima = (variaveisDo($('mod-corpo').value).at(-1) ?? 0) + 1;
      const c = $('mod-corpo');
      const pos = c.selectionStart ?? c.value.length;
      c.value = `${c.value.slice(0, pos)}{{${proxima}}}${c.value.slice(pos)}`;
      c.focus();
      renderizarExemplos();
    });
    $('btn-mod-sincronizar').addEventListener('click', async () => {
      const { error } = await supabase.rpc('sincronizar_modelos');
      if (error) return toast(error.message, 'erro');
      toast('Sincronizando com a Meta…', 'info', 2500);
      setTimeout(carregarLista, 5000);
    });
    $('form-modelo-novo').addEventListener('submit', criar);
    pronto = true;
  }
  const canais = ctx.canais().filter((c) => c.status !== 'inativo');
  const atual = $('mod-canal').value;
  $('mod-canal').innerHTML = canais.map((c) => `<option value="${c.id}">${escaparHtml(c.nome)}</option>`).join('');
  if (atual && canais.some((c) => c.id === atual)) $('mod-canal').value = atual;
  renderizarExemplos();
  await carregarLista();
}
