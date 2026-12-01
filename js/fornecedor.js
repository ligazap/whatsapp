/**
 * fornecedor.js
 * Painel do fornecedor (quem vende o LigaZap): cria empresas clientes com o convite do 1º
 * administrador, mantém o catálogo de planos (valor fixo + valor por atendente), contrata licenças,
 * troca nome e plano, suspende/reativa o acesso e gera novos convites de admin.
 * Tudo passa por RPCs que conferem no banco se o login está na lista privada de fornecedores;
 * o painel só recebe dados de cadastro e números agregados (nunca conversas ou pacientes).
 */
import { supabase } from './supabase-client.js';
import { exigirSessao, urlBase } from './auth.js';
import { listaMarcas } from './marcas.js';
import { escaparHtml, toast, abrirModal, fecharModal, registrarModaisGlobais, hidratarIcones, formatarDataHora, confirmar } from './utils.js';

const $ = (id) => document.getElementById(id);
let empresas = [];
let planos = [];
let editando = null;

const reais = (v) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const valorDe = (plano, licencas, uso = 0) => (plano ? Number(plano.valor_base) + Number(plano.valor_atendente) * (licencas || uso) : null);

const linkConvite = (token, email, marca = '') => `${urlBase()}index.html?${new URLSearchParams({ convite: token, email, ...(marca ? { empresa: marca } : {}) })}`;
const opcoesMarcas = () => `<option value="">Padrão (LigaZap)</option>${listaMarcas()
  .map((m) => `<option value="${escaparHtml(m.chave)}">${escaparHtml(m.nome)} (?empresa=${escaparHtml(m.chave)})</option>`).join('')}`;
const ACOES = {
  criou_empresa: 'Criou a empresa', alterou_empresa: 'Alterou a empresa', suspendeu_empresa: 'Suspendeu o acesso',
  reativou_empresa: 'Reativou o acesso', convidou_admin: 'Gerou convite de administrador',
  criou_plano: 'Criou o plano', alterou_plano: 'Alterou o plano',
};

function quando(iso) {
  if (!iso) return '<span class="text-suave">nunca</span>';
  const min = (Date.now() - new Date(iso).getTime()) / 60000;
  if (min < 5) return '<span class="selo-online">online</span>';
  if (min < 60 * 24) return `há ${Math.round(min / 60) || 1} h`;
  return escaparHtml(formatarDataHora(iso));
}

function renderizarIndicadores() {
  const ativas = empresas.filter((e) => e.ativa);
  const soma = (k) => empresas.reduce((n, e) => n + (e[k] ?? 0), 0);
  const cartoes = [
    ['Receita mensal prevista', reais(ativas.reduce((n, e) => n + Number(e.valor_mensal ?? 0), 0)), 'empresas ativas com plano'],
    ['Empresas ativas', ativas.length, `${empresas.length - ativas.length} suspensa(s)`],
    ['Usuários', soma('usuarios'), `${soma('convites_pendentes')} convite(s) pendente(s)`],
    ['Atendimentos (30 dias)', soma('atendimentos_30d').toLocaleString('pt-BR'), 'todas as empresas'],
    ['Números conectados', soma('canais'), 'canais ativos'],
  ];
  $('forn-indicadores').innerHTML = cartoes.map(([t, v, d]) => `
    <div class="forn-indicador"><small>${t}</small><b>${v}</b><span>${d}</span></div>`).join('');
}

function renderizarLista() {
  const termo = $('forn-busca').value.trim().toLowerCase();
  const lista = empresas.filter((e) => !termo || e.nome.toLowerCase().includes(termo));
  $('forn-lista').innerHTML = lista.length ? lista.map((e) => `
    <tr class="${e.ativa ? '' : 'opacity-60'}">
      <td><b>${escaparHtml(e.nome)}</b>${e.minha ? ' <small class="text-suave">(sua)</small>' : ''}
        <small class="block text-suave">desde ${new Date(e.criado_em).toLocaleDateString('pt-BR')}</small></td>
      <td><span class="selo-secao">${escaparHtml(e.plano)}</span></td>
      <td class="num ${e.licencas && e.usuarios >= e.licencas ? 'text-amber-600 font-semibold' : ''}" title="Usuários ativos / licenças contratadas">${e.usuarios} / ${e.licencas ?? '∞'}${e.convites_pendentes ? ` <small class="text-suave" title="Convites pendentes">+${e.convites_pendentes}</small>` : ''}
        ${e.licenca_ate ? `<small class="block ${e.licenca_ate < new Date().toISOString().slice(0, 10) ? 'text-red-500' : 'text-suave'}">até ${e.licenca_ate.split('-').reverse().join('/')}</small>` : ''}</td>
      <td class="num">${e.plano_id ? reais(e.valor_mensal) : '<span class="text-suave">—</span>'}</td>
      <td class="num">${e.atendimentos_30d.toLocaleString('pt-BR')}</td>
      <td>${quando(e.ultimo_acesso)}</td>
      <td>${e.ativa ? '<span class="situacao situacao-ag-enviado">Ativa</span>' : '<span class="situacao situacao-ag-falhou">Suspensa</span>'}</td>
      <td><button type="button" class="link text-xs" data-editar="${e.id}">Gerenciar</button></td>
    </tr>`).join('')
    : `<tr><td colspan="8" class="text-center text-sm text-suave py-6">${termo ? 'Nenhuma empresa com esse nome.' : 'Nenhuma empresa ainda.'}</td></tr>`;
}

function opcoesPlanos(selecionado) {
  const lista = planos.filter((p) => p.ativo || p.id === selecionado);
  return `<option value="">Sem plano</option>${lista.map((p) => `<option value="${p.id}" ${p.id === selecionado ? 'selected' : ''}>${escaparHtml(p.nome)} · ${reais(p.valor_base)} + ${reais(p.valor_atendente)}/atendente${p.ativo ? '' : ' (desativado)'}</option>`).join('')}`;
}

function renderizarPlanos() {
  $('forn-planos-lista').innerHTML = planos.length ? planos.map((p) => `
    <div class="cad-linha text-sm ${p.ativo ? '' : 'opacity-60'}">
      <span class="flex-1 min-w-0"><b>${escaparHtml(p.nome)}</b>
        <small class="block text-suave">${reais(p.valor_base)} fixo + ${reais(p.valor_atendente)} por atendente · ${p.empresas} empresa(s)${p.ativo ? '' : ' · desativado'}</small></span>
      <button type="button" class="link text-xs" data-editar-plano="${p.id}">Editar</button>
    </div>`).join('') : '<p class="text-xs text-suave">Nenhum plano ainda. Crie o primeiro abaixo.</p>';
  const atual = $('forn-plano').value;
  $('forn-plano').innerHTML = opcoesPlanos(atual || null);
  atualizarValorNovo();
}

function atualizarValorNovo() {
  const p = planos.find((x) => x.id === $('forn-plano').value);
  const lic = Number($('forn-licencas').value) || 0;
  $('forn-valor-novo').textContent = p ? `Valor mensal: ${reais(valorDe(p, lic, 1))}${lic ? '' : ' (sem limite: cobra pelos usuários ativos)'}.` : 'Sem plano: a empresa não tem valor calculado.';
}

function atualizarValorEditar() {
  const p = planos.find((x) => x.id === $('forn-ed-plano').value);
  const lic = Number($('forn-ed-licencas').value) || 0;
  $('forn-ed-valor').textContent = p ? `Valor mensal: ${reais(valorDe(p, lic, editando?.usuarios ?? 0))} · ${editando?.usuarios ?? 0} usuário(s) ativo(s) hoje.` : 'Sem plano.';
}

async function salvarPlano(ev) {
  ev.preventDefault();
  const id = $('forn-plano-id').value || null;
  const { error } = await supabase.rpc('fornecedor_salvar_plano', {
    p_id: id, p_nome: $('forn-plano-nome').value.trim(), p_valor_base: Number($('forn-plano-base').value),
    p_valor_atendente: Number($('forn-plano-atendente').value), p_ativo: $('forn-plano-ativo').checked,
  });
  if (error) return toast(error.message, 'erro');
  toast(id ? 'Plano alterado. O valor das empresas desse plano foi recalculado.' : 'Plano criado.', 'sucesso', 3500);
  limparPlano();
  await carregar();
}

function limparPlano() {
  $('form-forn-plano').reset();
  $('forn-plano-id').value = '';
  $('forn-plano-ativo').checked = true;
  $('btn-forn-plano').textContent = 'Criar plano';
  $('btn-forn-plano-cancelar').classList.add('hidden');
}

function editarPlano(id) {
  const p = planos.find((x) => x.id === id);
  if (!p) return;
  $('forn-plano-id').value = p.id;
  $('forn-plano-nome').value = p.nome;
  $('forn-plano-base').value = p.valor_base;
  $('forn-plano-atendente').value = p.valor_atendente;
  $('forn-plano-ativo').checked = p.ativo;
  $('btn-forn-plano').textContent = 'Salvar plano';
  $('btn-forn-plano-cancelar').classList.remove('hidden');
  $('forn-plano-nome').focus();
}

async function carregar() {
  const [emp, reg, pl] = await Promise.all([
    supabase.rpc('fornecedor_empresas'),
    supabase.rpc('fornecedor_registros', { p_limite: 50 }),
    supabase.rpc('fornecedor_planos'),
  ]);
  if (emp.error) return toast(emp.error.message, 'erro');
  empresas = emp.data ?? [];
  planos = pl.data ?? [];
  renderizarPlanos();
  renderizarIndicadores();
  renderizarLista();
  $('forn-registros').innerHTML = (reg.data ?? []).length ? reg.data.map((r) => `
    <div class="cad-linha text-xs"><span class="flex-1 min-w-0"><b>${ACOES[r.acao] ?? escaparHtml(r.acao)}</b>
      ${r.empresa_nome ? `· ${escaparHtml(r.empresa_nome)}` : ''}${r.detalhe?.email ? ` · ${escaparHtml(r.detalhe.email)}` : ''}</span>
      <span class="text-suave whitespace-nowrap">${escaparHtml(formatarDataHora(r.criado_em))}</span></div>`).join('')
    : '<p class="text-xs text-suave">Nenhuma ação ainda.</p>';
}

async function criarEmpresa(ev) {
  ev.preventDefault();
  const erro = $('erro-forn');
  erro.classList.add('hidden');
  const email = $('forn-email').value.trim().toLowerCase();
  const { data, error } = await supabase.rpc('fornecedor_criar_empresa', {
    p_nome: $('forn-nome').value.trim(), p_email_admin: email, p_plano_id: $('forn-plano').value || null,
    p_licencas: $('forn-licencas').value ? Number($('forn-licencas').value) : null,
  });
  if (error) { erro.textContent = error.message; erro.classList.remove('hidden'); return; }
  $('forn-link').value = linkConvite(data.token, email, $('forn-marca').value);
  $('forn-convite').classList.remove('hidden');
  $('form-forn-empresa').reset();
  atualizarValorNovo();
  toast('Empresa criada. Copie o link do convite.', 'sucesso', 4000);
  await carregar();
}

function abrirEditar(id) {
  editando = empresas.find((e) => e.id === id);
  if (!editando) return;
  $('titulo-forn-editar').textContent = editando.nome;
  $('forn-ed-nome').value = editando.nome;
  $('forn-ed-plano').innerHTML = opcoesPlanos(editando.plano_id);
  $('forn-ed-licencas').value = editando.licencas ?? '';
  $('forn-ed-ate').value = editando.licenca_ate ?? '';
  atualizarValorEditar();
  $('forn-ed-ativa').checked = editando.ativa;
  $('forn-ed-ativa').disabled = editando.minha && editando.ativa;
  $('forn-ed-convite').value = '';
  $('erro-forn-editar').classList.add('hidden');
  abrirModal($('modal-forn-editar'));
}

async function salvarEditar(ev) {
  ev.preventDefault();
  const ativa = $('forn-ed-ativa').checked;
  if (editando.ativa && !ativa && !await confirmar(`Suspender "${editando.nome}"? Ninguém da empresa conseguirá entrar até você reativar.`)) return;
  const { error } = await supabase.rpc('fornecedor_atualizar_empresa', {
    p_empresa_id: editando.id, p_nome: $('forn-ed-nome').value.trim(), p_plano_id: $('forn-ed-plano').value || null,
    p_licencas: $('forn-ed-licencas').value ? Number($('forn-ed-licencas').value) : null,
    p_licenca_ate: $('forn-ed-ate').value || null, p_ativa: ativa,
  });
  if (error) { $('erro-forn-editar').textContent = error.message; $('erro-forn-editar').classList.remove('hidden'); return; }
  fecharModal($('modal-forn-editar'));
  toast('Empresa atualizada.', 'sucesso', 2500);
  await carregar();
}

async function convidar() {
  const email = $('forn-ed-convite').value.trim().toLowerCase();
  if (!email) return toast('Informe o e-mail do novo administrador.', 'aviso');
  const { data, error } = await supabase.rpc('fornecedor_convite_admin', { p_empresa_id: editando.id, p_email: email });
  if (error) { $('erro-forn-editar').textContent = error.message; $('erro-forn-editar').classList.remove('hidden'); return; }
  fecharModal($('modal-forn-editar'));
  $('forn-link').value = linkConvite(data, email, $('forn-ed-marca').value);
  $('forn-convite').classList.remove('hidden');
  $('forn-convite').scrollIntoView({ block: 'center', behavior: 'smooth' });
  toast('Convite gerado. Copie o link ao lado.', 'sucesso', 4000);
  await carregar();
}

async function iniciar() {
  hidratarIcones();
  registrarModaisGlobais();
  const sessao = await exigirSessao();
  if (!sessao) return;
  $('forn-quem').textContent = sessao.user?.email ?? '';
  const { data: eu, error } = await supabase.rpc('fornecedor_eu');
  $('forn-carregando').classList.add('hidden');
  if (error || !eu) { $('forn-restrito').classList.remove('hidden'); return; }
  $('forn-conteudo').classList.remove('hidden');
  $('forn-marca').innerHTML = opcoesMarcas();
  $('forn-ed-marca').innerHTML = opcoesMarcas();
  $('form-forn-empresa').addEventListener('submit', criarEmpresa);
  $('forn-busca').addEventListener('input', renderizarLista);
  $('forn-lista').addEventListener('click', (ev) => { const b = ev.target.closest('[data-editar]'); if (b) abrirEditar(b.dataset.editar); });
  $('form-forn-editar').addEventListener('submit', salvarEditar);
  $('btn-forn-convidar').addEventListener('click', convidar);
  $('form-forn-plano').addEventListener('submit', salvarPlano);
  $('btn-forn-plano-cancelar').addEventListener('click', limparPlano);
  $('forn-planos-lista').addEventListener('click', (ev) => { const b = ev.target.closest('[data-editar-plano]'); if (b) editarPlano(b.dataset.editarPlano); });
  $('forn-plano').addEventListener('change', atualizarValorNovo);
  $('forn-licencas').addEventListener('input', atualizarValorNovo);
  $('forn-ed-plano').addEventListener('change', atualizarValorEditar);
  $('forn-ed-licencas').addEventListener('input', atualizarValorEditar);
  $('btn-forn-copiar').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('forn-link').value); toast('Link copiado.', 'sucesso', 1500); } catch { $('forn-link').select(); }
  });
  await carregar();
}

iniciar();
