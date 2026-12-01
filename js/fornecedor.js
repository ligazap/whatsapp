/**
 * fornecedor.js
 * Painel do fornecedor (quem vende o LigaZap): cria empresas clientes com o convite do 1º
 * administrador, troca nome e plano, suspende/reativa o acesso e gera novos convites de admin.
 * Tudo passa por RPCs que conferem no banco se o login está na lista privada de fornecedores;
 * o painel só recebe dados de cadastro e números agregados (nunca conversas ou pacientes).
 */
import { supabase } from './supabase-client.js';
import { exigirSessao, urlBase } from './auth.js';
import { escaparHtml, toast, abrirModal, fecharModal, registrarModaisGlobais, hidratarIcones, formatarDataHora } from './utils.js';

const $ = (id) => document.getElementById(id);
let empresas = [];
let editando = null;

const linkConvite = (token, email) => `${urlBase()}index.html?convite=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
const ACOES = {
  criou_empresa: 'Criou a empresa', alterou_empresa: 'Alterou a empresa', suspendeu_empresa: 'Suspendeu o acesso',
  reativou_empresa: 'Reativou o acesso', convidou_admin: 'Gerou convite de administrador',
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
      <td class="num">${e.usuarios}${e.convites_pendentes ? ` <small class="text-suave" title="Convites pendentes">+${e.convites_pendentes}</small>` : ''}</td>
      <td class="num">${e.atendimentos_30d.toLocaleString('pt-BR')}</td>
      <td>${quando(e.ultimo_acesso)}</td>
      <td>${e.ativa ? '<span class="situacao situacao-ag-enviado">Ativa</span>' : '<span class="situacao situacao-ag-falhou">Suspensa</span>'}</td>
      <td><button type="button" class="link text-xs" data-editar="${e.id}">Gerenciar</button></td>
    </tr>`).join('')
    : `<tr><td colspan="7" class="text-center text-sm text-suave py-6">${termo ? 'Nenhuma empresa com esse nome.' : 'Nenhuma empresa ainda.'}</td></tr>`;
}

async function carregar() {
  const [emp, reg] = await Promise.all([
    supabase.rpc('fornecedor_empresas'),
    supabase.rpc('fornecedor_registros', { p_limite: 50 }),
  ]);
  if (emp.error) return toast(emp.error.message, 'erro');
  empresas = emp.data ?? [];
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
    p_nome: $('forn-nome').value.trim(), p_email_admin: email, p_plano: $('forn-plano').value.trim() || 'teste',
  });
  if (error) { erro.textContent = error.message; erro.classList.remove('hidden'); return; }
  $('forn-link').value = linkConvite(data.token, email);
  $('forn-convite').classList.remove('hidden');
  $('form-forn-empresa').reset();
  $('forn-plano').value = 'teste';
  toast('Empresa criada. Copie o link do convite.', 'sucesso', 4000);
  await carregar();
}

function abrirEditar(id) {
  editando = empresas.find((e) => e.id === id);
  if (!editando) return;
  $('titulo-forn-editar').textContent = editando.nome;
  $('forn-ed-nome').value = editando.nome;
  $('forn-ed-plano').value = editando.plano;
  $('forn-ed-ativa').checked = editando.ativa;
  $('forn-ed-ativa').disabled = editando.minha && editando.ativa;
  $('forn-ed-convite').value = '';
  $('erro-forn-editar').classList.add('hidden');
  abrirModal($('modal-forn-editar'));
}

async function salvarEditar(ev) {
  ev.preventDefault();
  const ativa = $('forn-ed-ativa').checked;
  if (editando.ativa && !ativa && !confirm(`Suspender "${editando.nome}"? Ninguém da empresa conseguirá entrar até você reativar.`)) return;
  const { error } = await supabase.rpc('fornecedor_atualizar_empresa', {
    p_empresa_id: editando.id, p_nome: $('forn-ed-nome').value.trim(), p_plano: $('forn-ed-plano').value.trim(), p_ativa: ativa,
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
  $('forn-link').value = linkConvite(data, email);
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
  $('form-forn-empresa').addEventListener('submit', criarEmpresa);
  $('forn-busca').addEventListener('input', renderizarLista);
  $('forn-lista').addEventListener('click', (ev) => { const b = ev.target.closest('[data-editar]'); if (b) abrirEditar(b.dataset.editar); });
  $('form-forn-editar').addEventListener('submit', salvarEditar);
  $('btn-forn-convidar').addEventListener('click', convidar);
  $('btn-forn-copiar').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('forn-link').value); toast('Link copiado.', 'sucesso', 1500); } catch { $('forn-link').select(); }
  });
  await carregar();
}

iniciar();
