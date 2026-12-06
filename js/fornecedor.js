/**
 * fornecedor.js
 * Painel do fornecedor (quem vende o LigaZap), em quatro abas:
 *   • Empresas: lista com busca e filtro por situação; "Nova empresa" (cria a empresa e o convite do 1º admin)
 *     e "Gerenciar" (contrato, tela de entrada, novo convite de admin, suspender/reativar);
 *   • Telas de entrada: o login de cada cliente (?empresa=endereço), com editor e PRÉVIA AO VIVO: o próprio
 *     index.html num iframe recebe o rascunho por postMessage a cada tecla, sem salvar nem recarregar;
 *   • Planos: catálogo da licença mista (valor fixo + valor por atendente);
 *   • Registro: o que foi feito neste painel.
 * Tudo passa por RPCs que conferem no banco se o login está na lista privada de fornecedores; o painel só
 * recebe dados de cadastro e números agregados (nunca conversas ou pacientes). Depois de salvar, o painel
 * atualiza só o que mudou (sem recarregar as quatro consultas).
 */
import { supabase } from './supabase-client.js';
import { exigirSessao, urlBase } from './auth.js';
import { listaMarcas, MARCAS, logoValida, formatoChave } from './marcas.js';
import { escaparHtml, toast, abrirModal, fecharModal, registrarModaisGlobais, hidratarIcones, formatarDataHora, confirmar, perguntar } from './utils.js';
import { comEspera, mensagemErro } from './config/comum.js';

// Os imports deram certo: avisa o vigia de carregamento (js/vigia-carga.js).
document.documentElement.setAttribute('data-iniciado', '');

const $ = (id) => document.getElementById(id);
const estado = { empresas: [], planos: [], marcas: [], registros: [], aba: 'empresas' };
let editando = null;      // empresa aberta em "Gerenciar"
let marcaAberta = null;   // { chave, nova, empresa_id, dados } no editor
let salvoAssinatura = ''; // rascunho salvo (para saber se há alterações)

const reais = (v) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const valorDe = (plano, licencas, uso = 0) => (plano ? Number(plano.valor_base) + Number(plano.valor_atendente) * (licencas || uso) : null);
const hoje = () => new Date().toISOString().slice(0, 10);
const dataBr = (iso) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
const diasAte = (iso) => Math.round((new Date(`${iso}T00:00:00`) - new Date(`${hoje()}T00:00:00`)) / 86400000);
const urlLogin = (chave) => `${urlBase()}index.html${chave ? `?empresa=${encodeURIComponent(chave)}` : ''}`;
const linkConvite = (token, email, marca = '') => `${urlBase()}index.html?${new URLSearchParams({ convite: token, email, ...(marca ? { empresa: marca } : {}) })}`;

function mostrarErro(el, error) {
  el.textContent = typeof error === 'string' ? error : mensagemErro(error);
  el.classList.remove('hidden');
}
async function copiar(texto, rotulo = 'Link copiado.') {
  try { await navigator.clipboard.writeText(texto); toast(rotulo, 'sucesso', 1800); } catch { toast('Não foi possível copiar. Selecione o texto e copie.', 'aviso'); }
}
/** Caixa com um link e o botão Copiar (convites e telas de entrada). */
function caixaLink(url, dica = '') {
  return `<div class="forn-link"><input class="campo campo-sm font-mono text-xs" readonly value="${escaparHtml(url)}" aria-label="Link" />
    <button type="button" class="btn btn-secundario btn-sm" data-copiar="${escaparHtml(url)}">Copiar</button></div>${dica ? `<p class="dica mt-1">${dica}</p>` : ''}`;
}

// ---------------------------------------------------------------- situação de cada empresa
function situacao(e) {
  if (!e.ativa) return { chave: 'suspensa', rotulo: 'Suspensa', classe: 'forn-selo-perigo' };
  if (e.licenca_ate && e.licenca_ate < hoje()) return { chave: 'vencida', rotulo: 'Contrato vencido', classe: 'forn-selo-alerta' };
  if (e.licenca_ate && diasAte(e.licenca_ate) <= 15) return { chave: 'vencendo', rotulo: `Vence em ${diasAte(e.licenca_ate)} dia(s)`, classe: 'forn-selo-alerta' };
  return { chave: 'ativa', rotulo: 'Ativa', classe: 'forn-selo-ok' };
}
function ultimoAcesso(iso) {
  if (!iso) return '<span class="text-suave">nunca</span>';
  const min = (Date.now() - new Date(iso).getTime()) / 60000;
  if (min < 5) return '<span class="selo-online">online</span>';
  if (min < 60) return `há ${Math.round(min)} min`;
  if (min < 60 * 24) return `há ${Math.round(min / 60)} h`;
  return escaparHtml(formatarDataHora(iso));
}
const marcaDaEmpresa = (id) => estado.marcas.find((m) => m.empresa_id === id);

// ---------------------------------------------------------------- carregar
async function carregarTudo() {
  const [emp, reg, pl, mc] = await Promise.all([
    supabase.rpc('fornecedor_empresas'),
    supabase.rpc('fornecedor_registros', { p_limite: 200 }),
    supabase.rpc('fornecedor_planos'),
    supabase.rpc('fornecedor_marcas'),
  ]);
  const erro = emp.error ?? pl.error ?? mc.error ?? reg.error;
  if (erro) throw erro;
  estado.empresas = emp.data ?? [];
  estado.registros = reg.data ?? [];
  estado.planos = pl.data ?? [];
  estado.marcas = mc.data ?? [];
  renderizarTudo();
}
async function recarregar(...quais) {
  const rpcs = { empresas: 'fornecedor_empresas', planos: 'fornecedor_planos', marcas: 'fornecedor_marcas', registros: 'fornecedor_registros' };
  const resultados = await Promise.all(quais.map((q) => supabase.rpc(rpcs[q], q === 'registros' ? { p_limite: 200 } : undefined)));
  resultados.forEach((r, i) => { if (!r.error) estado[quais[i]] = r.data ?? []; });
  renderizarTudo();
}
function renderizarTudo() {
  renderizarIndicadores();
  renderizarEmpresas();
  renderizarMarcas();
  renderizarPlanos();
  renderizarRegistros();
  document.querySelector('[data-contagem="empresas"]').textContent = estado.empresas.length;
  document.querySelector('[data-contagem="marcas"]').textContent = todasMarcas().length;
  document.querySelector('[data-contagem="planos"]').textContent = estado.planos.length;
}

// ---------------------------------------------------------------- indicadores e abas
function renderizarIndicadores() {
  const ativas = estado.empresas.filter((e) => e.ativa);
  const soma = (k) => estado.empresas.reduce((n, e) => n + (e[k] ?? 0), 0);
  const atencao = estado.empresas.filter((e) => ['vencida', 'vencendo'].includes(situacao(e).chave)).length;
  const cartoes = [
    ['Receita mensal prevista', reais(ativas.reduce((n, e) => n + Number(e.valor_mensal ?? 0), 0)), estado.planos.length ? 'empresas ativas com plano' : 'crie um plano na aba Planos'],
    ['Empresas ativas', ativas.length, `${estado.empresas.length - ativas.length} suspensa(s)${atencao ? ` · ${atencao} com contrato a conferir` : ''}`],
    ['Usuários', soma('usuarios'), `${soma('convites_pendentes')} convite(s) pendente(s)`],
    ['Atendimentos (30 dias)', soma('atendimentos_30d').toLocaleString('pt-BR'), 'todas as empresas'],
    ['Números conectados', soma('canais'), 'canais ativos'],
  ];
  $('forn-indicadores').innerHTML = cartoes.map(([t, v, d]) => `
    <div class="forn-indicador"><small>${t}</small><b>${v}</b><span>${escaparHtml(String(d))}</span></div>`).join('');
}
function trocarAba(aba) {
  estado.aba = aba;
  document.querySelectorAll('.forn-aba').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.aba === aba)));
  document.querySelectorAll('[data-painel]').forEach((p) => p.classList.toggle('hidden', p.dataset.painel !== aba));
  history.replaceState(null, '', `#${aba}`);
}

// ---------------------------------------------------------------- Empresas
function renderizarEmpresas() {
  const termo = $('forn-busca').value.trim().toLowerCase();
  const filtro = $('forn-filtro').value;
  const lista = estado.empresas.filter((e) => (!termo || e.nome.toLowerCase().includes(termo)) && (!filtro || situacao(e).chave === filtro));
  $('forn-lista').innerHTML = lista.length ? lista.map((e) => {
    const s = situacao(e);
    const m = marcaDaEmpresa(e.id);
    return `
    <tr class="${e.ativa ? '' : 'forn-linha-suspensa'}">
      <td><button type="button" class="forn-nome" data-editar="${e.id}">${escaparHtml(e.nome)}</button>${e.minha ? ' <small class="text-suave">(sua)</small>' : ''}
        <small class="block text-suave">desde ${new Date(e.criado_em).toLocaleDateString('pt-BR')}</small></td>
      <td>${m ? `<code class="forn-chave">?empresa=${escaparHtml(m.chave)}</code>${m.ativa ? '' : ' <small class="text-suave">desativada</small>'}`
        : '<span class="text-suave text-xs">padrão</span>'}</td>
      <td><span class="selo-secao">${escaparHtml(e.plano_id ? e.plano : 'sem plano')}</span></td>
      <td class="num ${e.licencas && e.usuarios >= e.licencas ? 'text-amber-600 font-semibold' : ''}" title="Usuários ativos / licenças contratadas">${e.usuarios} / ${e.licencas ?? '∞'}${e.convites_pendentes ? ` <small class="text-suave" title="Convites pendentes">+${e.convites_pendentes}</small>` : ''}</td>
      <td class="num">${e.plano_id ? reais(e.valor_mensal) : '<span class="text-suave">—</span>'}</td>
      <td class="num">${e.atendimentos_30d.toLocaleString('pt-BR')}</td>
      <td class="whitespace-nowrap">${ultimoAcesso(e.ultimo_acesso)}</td>
      <td><span class="forn-selo ${s.classe}">${escaparHtml(s.rotulo)}</span>${e.licenca_ate && s.chave === 'ativa' ? `<small class="block text-suave">até ${dataBr(e.licenca_ate)}</small>` : ''}</td>
      <td class="text-right"><button type="button" class="btn btn-secundario btn-sm" data-editar="${e.id}">Gerenciar</button></td>
    </tr>`;
  }).join('')
    : `<tr><td colspan="9"><div class="forn-vazio">${termo || filtro ? 'Nenhuma empresa com esse filtro.' : 'Nenhuma empresa ainda. Use <b>Nova empresa</b> para cadastrar o primeiro cliente.'}</div></td></tr>`;
}

function opcoesPlanos(selecionado) {
  const lista = estado.planos.filter((p) => p.ativo || p.id === selecionado);
  return `<option value="">Sem plano</option>${lista.map((p) => `<option value="${p.id}" ${p.id === selecionado ? 'selected' : ''}>${escaparHtml(p.nome)} · ${reais(p.valor_base)} + ${reais(p.valor_atendente)}/atendente${p.ativo ? '' : ' (desativado)'}</option>`).join('')}`;
}
/** Marcas do banco + embutidas no código (a do banco vale quando a chave é a mesma). */
function todasMarcas() {
  const doBanco = estado.marcas.map((m) => ({ ...m, origem: 'banco' }));
  const embutidas = listaMarcas().filter((m) => !doBanco.some((b) => b.chave === m.chave))
    .map((m) => ({ chave: m.chave, dados: MARCAS[m.chave], ativa: true, origem: 'codigo' }));
  return [...doBanco, ...embutidas].sort((a, b) => (a.dados.organizacao ?? a.chave).localeCompare(b.dados.organizacao ?? b.chave, 'pt-BR'));
}
const opcoesMarcas = (selecionada = '') => `<option value="">Padrão (LigaZap)</option>${todasMarcas().filter((m) => m.ativa)
  .map((m) => `<option value="${escaparHtml(m.chave)}" ${m.chave === selecionada ? 'selected' : ''}>${escaparHtml(m.dados.organizacao ?? m.chave)} (?empresa=${escaparHtml(m.chave)})</option>`).join('')}`;

// Nova empresa
function abrirNova() {
  $('form-forn-nova').reset();
  $('form-forn-nova').classList.remove('hidden');
  $('forn-nova-pronta').classList.add('hidden');
  $('erro-forn-nova').classList.add('hidden');
  $('forn-plano').innerHTML = opcoesPlanos(null);
  $('forn-marca').innerHTML = opcoesMarcas();
  atualizarValorNovo();
  abrirModal($('modal-forn-nova'));
  setTimeout(() => $('forn-nome').focus(), 60);
}
function atualizarValorNovo() {
  const p = estado.planos.find((x) => x.id === $('forn-plano').value);
  const lic = Number($('forn-licencas').value) || 0;
  $('forn-valor-novo').textContent = p ? `Valor mensal: ${reais(valorDe(p, lic, 1))}${lic ? '' : ' (sem limite: cobra pelos usuários ativos)'}.`
    : estado.planos.length ? 'Sem plano: a empresa não tem valor calculado.' : 'Nenhum plano cadastrado ainda (aba Planos).';
}
let empresaCriada = null;
async function criarEmpresa() {
  $('erro-forn-nova').classList.add('hidden');
  const nome = $('forn-nome').value.trim();
  const email = $('forn-email').value.trim().toLowerCase();
  const { data, error } = await supabase.rpc('fornecedor_criar_empresa', {
    p_nome: nome, p_email_admin: email, p_plano_id: $('forn-plano').value || null,
    p_licencas: $('forn-licencas').value ? Number($('forn-licencas').value) : null,
  });
  if (error) return mostrarErro($('erro-forn-nova'), error);
  empresaCriada = { id: data.empresa_id, nome };
  $('forn-nova-nome').textContent = nome;
  $('forn-nova-pronta').querySelector('[data-link-convite]').innerHTML = caixaLink(linkConvite(data.token, email, $('forn-marca').value));
  $('form-forn-nova').classList.add('hidden');
  $('forn-nova-pronta').classList.remove('hidden');
  $('btn-forn-nova-marca').classList.toggle('hidden', Boolean($('forn-marca').value));
  toast('Empresa criada. Copie o link do convite.', 'sucesso', 3500);
  await recarregar('empresas', 'registros');
}

// Gerenciar empresa
function abrirEmpresa(id) {
  editando = estado.empresas.find((e) => e.id === id);
  if (!editando) return;
  preencherEmpresa();
  $('forn-ed-convite').value = '';
  $('forn-emp-convite').innerHTML = '';
  abrirModal($('modal-forn-empresa'));
}
function preencherEmpresa() {
  const e = editando;
  const s = situacao(e);
  $('titulo-forn-empresa').textContent = e.nome;
  $('forn-emp-resumo').innerHTML = `<span class="forn-selo ${s.classe}">${escaparHtml(s.rotulo)}</span> · cliente desde ${new Date(e.criado_em).toLocaleDateString('pt-BR')}`;
  $('forn-emp-uso').innerHTML = [
    ['Usuários ativos', `${e.usuarios} / ${e.licencas ?? '∞'}`], ['Administradores', e.admins ?? '—'], ['Convites pendentes', e.convites_pendentes],
    ['Números', e.canais], ['Atend. 30 dias', e.atendimentos_30d.toLocaleString('pt-BR')], ['Último acesso', ultimoAcesso(e.ultimo_acesso)],
  ].map(([t, v]) => `<div><small>${t}</small><b>${v}</b></div>`).join('');
  $('forn-ed-nome').value = e.nome;
  $('forn-ed-plano').innerHTML = opcoesPlanos(e.plano_id);
  $('forn-ed-licencas').value = e.licencas ?? '';
  $('forn-ed-ate').value = e.licenca_ate ?? '';
  $('erro-forn-empresa').classList.add('hidden');
  atualizarValorEditar();
  const m = marcaDaEmpresa(e.id);
  $('forn-emp-marca').innerHTML = m
    ? `<div class="forn-marca-linha">${miniLogo(m.dados)}<div class="min-w-0 flex-1"><b>${escaparHtml(m.dados.organizacao ?? m.chave)}</b>
         <small class="block text-suave">${m.ativa ? 'Ativa' : 'Desativada'} · atualizada ${escaparHtml(formatarDataHora(m.atualizado_em))}</small></div>
         <button type="button" class="btn btn-secundario btn-sm" data-editar-marca="${escaparHtml(m.chave)}">Editar</button></div>
       ${caixaLink(urlLogin(m.chave), 'Endereço de login desta empresa. Os convites gerados aqui já levam esse endereço.')}`
    : `<div class="forn-marca-linha"><p class="text-sm text-suave flex-1">Usa a tela padrão do LigaZap. Crie uma com a logo e os textos do cliente.</p>
         <button type="button" class="btn btn-primario btn-sm" data-criar-marca="${e.id}">Criar tela de entrada</button></div>`;
  $('forn-ed-marca').innerHTML = opcoesMarcas(m?.ativa ? m.chave : '');
  $('forn-emp-acesso').innerHTML = e.ativa
    ? 'Acesso <b>liberado</b>. Suspender corta o acesso de todos e para as automações; os dados ficam guardados.'
    : 'Acesso <b>suspenso</b>: ninguém da empresa entra e as automações estão paradas.';
  const b = $('btn-forn-acesso');
  b.textContent = e.ativa ? 'Suspender acesso' : 'Reativar acesso';
  b.className = `btn btn-sm ${e.ativa ? 'btn-secundario text-red-600' : 'btn-primario'}`;
  b.disabled = e.minha && e.ativa;
  b.title = b.disabled ? 'Você não pode suspender a empresa em que trabalha.' : '';
  const x = $('btn-forn-excluir');
  x.disabled = e.minha || e.ativa;
  $('forn-emp-excluir').innerHTML = e.minha
    ? 'Esta é a empresa em que você trabalha: não pode ser excluída.'
    : e.ativa
      ? 'Apaga <b>tudo</b> da empresa, sem volta. Para liberar, primeiro <b>suspenda o acesso</b> acima.'
      : 'Apaga de vez contatos, conversas, arquivos, usuários (e as contas de login), números e configurações. <b>Não dá para desfazer.</b>';
}
function atualizarValorEditar() {
  const p = estado.planos.find((x) => x.id === $('forn-ed-plano').value);
  const lic = Number($('forn-ed-licencas').value) || 0;
  $('forn-ed-valor').textContent = p ? `Valor mensal: ${reais(valorDe(p, lic, editando?.usuarios ?? 0))}.` : 'Sem plano: sem valor calculado.';
}
async function atualizarEmpresa(ativa) {
  const { error } = await supabase.rpc('fornecedor_atualizar_empresa', {
    p_empresa_id: editando.id, p_nome: $('forn-ed-nome').value.trim(), p_plano_id: $('forn-ed-plano').value || null,
    p_licencas: $('forn-ed-licencas').value ? Number($('forn-ed-licencas').value) : null,
    p_licenca_ate: $('forn-ed-ate').value || null, p_ativa: ativa,
  });
  if (error) { mostrarErro($('erro-forn-empresa'), error); return false; }
  await recarregar('empresas', 'registros');
  editando = estado.empresas.find((x) => x.id === editando.id) ?? editando;
  preencherEmpresa();
  return true;
}
async function salvarContrato() {
  $('erro-forn-empresa').classList.add('hidden');
  if (await atualizarEmpresa(editando.ativa)) toast('Contrato salvo.', 'sucesso', 2200);
}
async function alternarAcesso() {
  const suspender = editando.ativa;
  if (suspender && !await confirmar(`Suspender "${editando.nome}"?\n\nNinguém da empresa conseguirá entrar e as automações param até você reativar. Os dados ficam guardados.`)) return;
  if (await atualizarEmpresa(!suspender)) toast(suspender ? 'Acesso suspenso.' : 'Acesso reativado.', 'sucesso', 2500);
}
async function excluirEmpresa() {
  const e = editando;
  if (!e || e.ativa || e.minha) return;
  const digitado = await perguntar(
    `Excluir "${e.nome}" de vez?\n\nSerão apagados os usuários com as contas de login (${e.usuarios ?? 0} ${(e.usuarios ?? 0) === 1 ? 'ativo' : 'ativos'} agora), todos os contatos, conversas, arquivos, números e configurações. Não dá para desfazer. Se o cliente pediu os dados (LGPD), exporte antes.\n\nPara confirmar, digite o nome da empresa:`,
    { placeholder: e.nome, ok: 'Excluir de vez', perigo: true, exigir: e.nome.trim().toUpperCase(), max: 120 });
  if (digitado == null) return;
  const { data, error } = await supabase.rpc('fornecedor_excluir_empresa', { p_empresa_id: e.id, p_confirmacao: digitado });
  if (error) return toast(mensagemErro(error), 'erro', 7000);
  editando = null;
  fecharModal($('modal-forn-empresa'));
  toast(`"${data?.nome ?? e.nome}" foi excluída. ${data?.arquivos ? `${data.arquivos} arquivo(s) serão apagados do armazenamento em instantes.` : ''}`, 'sucesso', 6000);
  await recarregar('empresas', 'marcas', 'registros');
}
async function convidar() {
  const email = $('forn-ed-convite').value.trim().toLowerCase();
  if (!email) { $('forn-ed-convite').focus(); return toast('Informe o e-mail do novo administrador.', 'aviso'); }
  const { data, error } = await supabase.rpc('fornecedor_convite_admin', { p_empresa_id: editando.id, p_email: email });
  if (error) return toast(mensagemErro(error), 'erro', 6000);
  $('forn-emp-convite').innerHTML = caixaLink(linkConvite(data, email, $('forn-ed-marca').value), 'Vale 14 dias e só funciona com esse e-mail. Ele não aparece de novo: copie agora.');
  toast('Convite gerado.', 'sucesso', 2500);
  await recarregar('empresas', 'registros');
  editando = estado.empresas.find((x) => x.id === editando.id) ?? editando;
}

// ---------------------------------------------------------------- Telas de entrada (lista)
function miniLogo(dados) {
  return logoValida(dados?.logo)
    ? `<span class="forn-mini-logo forn-mini-logo-empresa"><img src="${escaparHtml(dados.logo)}" alt="" /></span>`
    : '<span class="forn-mini-logo"><img src="img/ligazap.svg" alt="" /></span>';
}
function renderizarMarcas() {
  const termo = $('forn-busca-marca').value.trim().toLowerCase();
  const lista = todasMarcas().filter((m) => !termo || `${m.chave} ${m.dados.organizacao ?? ''}`.toLowerCase().includes(termo));
  const nomeEmpresa = (id) => estado.empresas.find((e) => e.id === id)?.nome;
  $('forn-marcas-lista').innerHTML = lista.length ? lista.map((m) => `
    <article class="forn-marca ${m.ativa ? '' : 'forn-marca-off'}">
      <div class="forn-marca-topo">${miniLogo(m.dados)}
        <div class="min-w-0 flex-1"><b class="block truncate">${escaparHtml(m.dados.organizacao ?? m.chave)}</b>
          <code class="forn-chave">?empresa=${escaparHtml(m.chave)}</code></div>
        ${m.ativa ? '' : '<span class="forn-selo forn-selo-perigo">Desativada</span>'}
      </div>
      <p class="text-xs text-suave forn-marca-texto">${escaparHtml([m.dados.titulo, m.dados.destaque].filter(Boolean).join(' ') || 'Textos padrão do LigaZap')}</p>
      <p class="text-xs text-suave">${m.origem === 'codigo' ? 'No código do site · editar copia para o banco'
        : `${nomeEmpresa(m.empresa_id) ? `${escaparHtml(nomeEmpresa(m.empresa_id))} · ` : ''}atualizada ${escaparHtml(formatarDataHora(m.atualizado_em))}`}</p>
      <div class="forn-marca-acoes">
        <button type="button" class="btn btn-primario btn-sm" data-editar-marca="${escaparHtml(m.chave)}">Editar</button>
        <button type="button" class="btn btn-secundario btn-sm" data-copiar="${escaparHtml(urlLogin(m.chave))}">Copiar link</button>
        <a class="btn btn-secundario btn-sm" href="${escaparHtml(urlLogin(m.chave))}" target="_blank" rel="noopener">Abrir</a>
      </div>
    </article>`).join('')
    : `<div class="forn-vazio">${termo ? 'Nenhuma tela com esse nome.' : 'Nenhuma tela de entrada própria ainda.'}</div>`;
}

// ---------------------------------------------------------------- Editor da tela de entrada
// [rótulo, caminho, tamanho máximo (o mesmo do banco), texto longo]
const CAMPOS = {
  identidade: [['Nome da organização *', 'organizacao', 80], ['Nome do produto', 'nome', 40], ['Selo (no topo)', 'selo', 60]],
  formulario: [['Boas-vindas (título)', 'boasVindas', 60], ['Frase abaixo do título', 'formulario', 160], ['E-mail de exemplo', 'emailExemplo', 80],
    ['Contato de suporte', 'suporte', 200, true]],
  apresentacao: [['Sobretítulo', 'sobretitulo', 90], ['Título', 'titulo', 80], ['Destaque do título', 'destaque', 60],
    ['Texto de apresentação', 'texto', 400, true], ['Rodapé', 'rodape', 120, true]],
  chat: [['Canal', 'chat.canal', 60], ['Equipe', 'chat.equipe', 40], ['Protocolo', 'chat.protocolo', 12],
    ['Mensagem do cliente', 'chat.cliente1', 200, true], ['Atendente · equipe', 'chat.autor', 60],
    ['Resposta', 'chat.resposta', 240, true], ['Segunda mensagem do cliente', 'chat.cliente2', 200], ['Linha do sistema', 'chat.sistema', 100]],
  cartoes: [
    ...[0, 1].flatMap((i) => [[`Cartão ${i + 1}: título`, `cartoes.${i}.titulo`, 40], [`Cartão ${i + 1}: texto`, `cartoes.${i}.texto`, 80]]),
    ...[0, 1, 2].flatMap((i) => [[`Recurso ${i + 1}: título`, `recursos.${i}.titulo`, 60], [`Recurso ${i + 1}: texto`, `recursos.${i}.texto`, 160]])],
};
const TODOS_CAMPOS = Object.values(CAMPOS).flat();
const ler = (obj, caminho) => caminho.split('.').reduce((o, k) => o?.[k], obj);
const idCampo = (caminho) => `forn-mc-${caminho.replaceAll('.', '-')}`;
const AJUDAS = { suporte: 'Ex.: Problemas para entrar? Fale com a TI no ramal 2000.', boasVindas: 'Ex.: Bem-vindo(a) à Central' };

function montarCampos() {
  for (const [grupo, campos] of Object.entries(CAMPOS)) {
    document.querySelector(`[data-grupo-campos="${grupo}"]`).innerHTML = campos.map(([rotulo, caminho, max, longo]) => `
      <div class="${longo ? 'sm:col-span-2' : ''}"><label class="rotulo" for="${idCampo(caminho)}">${escaparHtml(rotulo)}</label>
        ${longo ? `<textarea id="${idCampo(caminho)}" class="campo campo-sm" rows="2" maxlength="${max}" data-campo="${caminho}"></textarea>`
          : `<input id="${idCampo(caminho)}" class="campo campo-sm" maxlength="${max}" data-campo="${caminho}" />`}
        ${AJUDAS[caminho] ? `<p class="dica">${AJUDAS[caminho]}</p>` : ''}</div>`).join('');
  }
}

let logoAtual = '';
function mostrarLogo() {
  const caixa = $('forn-mc-logo-previa');
  caixa.classList.toggle('forn-logo-propria', Boolean(logoAtual));
  caixa.querySelector('img').src = logoAtual || 'img/ligazap.svg';
  $('btn-forn-mc-logo-remover').classList.toggle('hidden', !logoAtual);
}
/** Reduz a logo no navegador (até 400 × 120, sem cortar) para caber no limite do banco (150 mil caracteres). */
async function reduzirLogo(arquivo) {
  if (!/^image\/(jpeg|png|webp)$/.test(arquivo?.type ?? '')) throw new Error('Escolha uma imagem PNG, JPG ou WebP.');
  if (arquivo.size > 8 * 1024 * 1024) throw new Error('A imagem passa de 8 MB.');
  const img = await createImageBitmap(arquivo);
  const escala = Math.min(1, 400 / img.width, 120 / img.height);
  const tela = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(img.width * escala)), height: Math.max(1, Math.round(img.height * escala)) });
  const g = tela.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, tela.width, tela.height);
  img.close?.();
  // PNG mantém a transparência; se ficar grande, WebP (também transparente) com qualidade menor
  const tentativas = [() => tela.toDataURL('image/png'), ...[0.92, 0.8, 0.65].map((q) => () => tela.toDataURL('image/webp', q))];
  for (const t of tentativas) {
    const url = t();
    if (logoValida(url) && url.length <= 140000) return url;
  }
  throw new Error('Não foi possível reduzir esta imagem. Tente uma versão menor ou mais simples.');
}

function dadosDoFormulario() {
  const dados = {};
  for (const [, caminho] of TODOS_CAMPOS) {
    const v = $(idCampo(caminho)).value.trim();
    if (!v) continue;
    const partes = caminho.split('.');
    let alvo = dados;
    partes.slice(0, -1).forEach((p, i) => { alvo[p] ??= /^\d+$/.test(partes[i + 1]) ? [] : {}; alvo = alvo[p]; });
    alvo[partes.at(-1)] = v;
  }
  for (const k of ['cartoes', 'recursos']) {
    if (!dados[k]) continue;
    if (dados[k].some((x) => x && (!x.titulo || !x.texto))) {
      throw new Error(`Em ${k === 'cartoes' ? 'Cartões' : 'Recursos'}, preencha título e texto juntos (ou deixe os dois vazios).`);
    }
    dados[k] = dados[k].filter(Boolean);
  }
  if (logoAtual) dados.logo = logoAtual;
  return dados;
}
/** Retrato do formulário inteiro (para saber se há alterações não salvas). */
const assinaturaAtual = () => JSON.stringify([$('forn-mc-chave').value.trim().toLowerCase(), $('forn-mc-empresa').value, $('forn-mc-ativa').checked,
  logoAtual, TODOS_CAMPOS.map(([, c]) => $(idCampo(c)).value.trim())]);
const temAlteracoes = () => marcaAberta && assinaturaAtual() !== salvoAssinatura;

function marcarEstado(texto = null) {
  const sujo = temAlteracoes();
  $('forn-mc-estado').textContent = texto ?? (sujo ? 'Alterações não salvas' : marcaAberta?.nova ? 'Nova tela: ainda não publicada' : 'Tudo salvo e publicado');
  $('forn-mc-estado').classList.toggle('forn-estado-sujo', sujo);
}

// Prévia ao vivo: o login real num iframe, recebendo o rascunho por postMessage (sem salvar nada)
let previaPronta = false;
let relogioPrevia = null;
function enviarPrevia() {
  clearTimeout(relogioPrevia);
  relogioPrevia = setTimeout(() => {
    if (!previaPronta) return;
    let dados;
    try { dados = dadosDoFormulario(); } catch { dados = { ...dadosParciais() }; }
    $('forn-previa').contentWindow?.postMessage({ tipo: 'ligazap-marca', dados }, location.origin);
  }, 120);
}
/** Para a prévia não travar enquanto um cartão está pela metade. */
function dadosParciais() {
  const d = {};
  for (const [, c] of TODOS_CAMPOS) if (!c.includes('.')) { const v = $(idCampo(c)).value.trim(); if (v) d[c] = v; }
  if (logoAtual) d.logo = logoAtual;
  return d;
}
function ajustarPrevia() {
  const moldura = $('forn-previa-moldura');
  const celular = moldura.dataset.tela === 'celular';
  const [w, h] = celular ? [390, 780] : [1366, 820];
  const escala = Math.min(1, moldura.clientWidth / w);
  const f = $('forn-previa');
  f.style.width = `${w}px`; f.style.height = `${h}px`;
  f.style.transform = `scale(${escala})`;
  moldura.style.height = `${Math.round(h * escala)}px`;
}
function telaPrevia(tela) {
  $('forn-previa-moldura').dataset.tela = tela;
  document.querySelectorAll('[data-tela-previa]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.telaPrevia === tela)));
  ajustarPrevia();
}

function mostrarEndereco() {
  const k = $('forn-mc-chave').value.trim().toLowerCase();
  const ok = formatoChave(k);
  $('forn-mc-url').innerHTML = ok ? `Login: <code class="forn-chave">${escaparHtml(urlLogin(k))}</code>` : 'Use de 2 a 40 letras minúsculas, números ou "-" (ex.: hospital-sao-lucas).';
  const salvo = !marcaAberta?.nova;
  $('btn-forn-mc-copiar').classList.toggle('hidden', !salvo);
  $('btn-forn-mc-abrir').classList.toggle('hidden', !salvo);
  $('btn-forn-mc-abrir').href = salvo ? urlLogin(marcaAberta.chave) : '#';
}
const paraChave = (nome) => String(nome ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** Abre o editor: uma tela do banco, uma embutida (vira cópia no banco) ou nova (opcionalmente já ligada a uma empresa). */
function abrirMarca(chave, { empresa = null } = {}) {
  const doBanco = estado.marcas.find((m) => m.chave === chave);
  const embutida = !doBanco && chave && Object.hasOwn(MARCAS, chave) ? MARCAS[chave] : null;
  marcaAberta = doBanco ? { ...doBanco, nova: false }
    : embutida ? { chave, dados: embutida, ativa: true, nova: true, empresa_id: null }
      : { chave: empresa ? paraChave(empresa.nome) : '', dados: empresa ? { organizacao: empresa.nome } : {}, ativa: true, nova: true, empresa_id: empresa?.id ?? null };
  const dados = marcaAberta.dados ?? {};
  $('titulo-forn-marca').textContent = doBanco || embutida ? `Tela de entrada · ${dados.organizacao ?? chave}` : 'Nova tela de entrada';
  $('forn-mc-chave').value = marcaAberta.chave;
  $('forn-mc-chave').readOnly = Boolean(doBanco || embutida);
  $('forn-mc-empresa').innerHTML = `<option value="">Nenhuma</option>${estado.empresas.map((e) => `<option value="${e.id}">${escaparHtml(e.nome)}</option>`).join('')}`;
  $('forn-mc-empresa').value = marcaAberta.empresa_id ?? '';
  $('forn-mc-ativa').checked = marcaAberta.ativa ?? true;
  for (const [, caminho] of TODOS_CAMPOS) {
    const el = $(idCampo(caminho));
    el.value = ler(dados, caminho) ?? '';
    el.placeholder = ler(MARCAS.padrao, caminho) || '';
  }
  logoAtual = logoValida(dados.logo) ? dados.logo : '';
  mostrarLogo();
  $('btn-forn-mc-apagar').classList.toggle('hidden', !doBanco);
  $('erro-forn-marca').classList.add('hidden');
  salvoAssinatura = marcaAberta.nova ? '' : assinaturaAtual();
  mostrarEndereco();
  marcarEstado();
  // A prévia carrega uma vez e depois só recebe mensagens
  if (!$('forn-previa').src) $('forn-previa').src = 'index.html?previa=1';
  else enviarPrevia();
  abrirModal($('modal-forn-marca'));
  requestAnimationFrame(ajustarPrevia);
  setTimeout(() => (marcaAberta.nova && !marcaAberta.chave ? $('forn-mc-chave') : $(idCampo('organizacao'))).focus(), 80);
}

async function salvarMarca() {
  const erro = $('erro-forn-marca');
  erro.classList.add('hidden');
  let dados;
  try { dados = dadosDoFormulario(); } catch (e) { return mostrarErro(erro, e.message); }
  const chave = $('forn-mc-chave').value.trim().toLowerCase();
  if (!formatoChave(chave)) { $('forn-mc-chave').focus(); return mostrarErro(erro, 'Endereço inválido: use de 2 a 40 letras minúsculas, números ou "-".'); }
  if (!dados.organizacao) { $(idCampo('organizacao')).focus(); return mostrarErro(erro, 'Informe o nome da organização.'); }
  if (marcaAberta.nova) {
    if (estado.marcas.some((m) => m.chave === chave)) return mostrarErro(erro, 'Já existe uma tela com esse endereço. Edite a existente na lista.');
    if (Object.hasOwn(MARCAS, chave) && chave !== marcaAberta.chave) return mostrarErro(erro, 'Esse endereço já é usado por uma tela embutida no site. Escolha outro.');
  }
  const { data, error } = await supabase.rpc('fornecedor_salvar_marca', {
    p_chave: chave, p_empresa_id: $('forn-mc-empresa').value || null, p_dados: dados, p_ativa: $('forn-mc-ativa').checked,
  });
  if (error) return mostrarErro(erro, error);
  // Atualiza só esta tela na memória (sem recarregar o painel)
  const salva = { chave, empresa_id: $('forn-mc-empresa').value || null, dados: data, ativa: $('forn-mc-ativa').checked, atualizado_em: new Date().toISOString() };
  salva.empresa_nome = estado.empresas.find((e) => e.id === salva.empresa_id)?.nome ?? null;
  estado.marcas = [...estado.marcas.filter((m) => m.chave !== chave), salva];
  marcaAberta = { ...salva, nova: false };
  $('forn-mc-chave').readOnly = true;
  $('btn-forn-mc-apagar').classList.remove('hidden');
  $('titulo-forn-marca').textContent = `Tela de entrada · ${data.organizacao}`;
  salvoAssinatura = assinaturaAtual();
  mostrarEndereco();
  marcarEstado(`Publicado às ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}: quem abrir o login já vê esta versão`);
  renderizarTudo();
  if (editando && $('modal-forn-empresa').classList.contains('aberto')) preencherEmpresa();
  toast('Tela de entrada publicada.', 'sucesso', 2500);
  recarregar('registros');
}

async function apagarMarca() {
  const embutida = Object.hasOwn(MARCAS, marcaAberta.chave);
  const ok = await confirmar(`Apagar a tela "?empresa=${marcaAberta.chave}"?\n\n${embutida
    ? 'O endereço volta a mostrar a versão que está no código do site.'
    : 'Quem abrir esse endereço passa a ver a tela padrão do LigaZap. Os convites continuam funcionando.'}`, { ok: 'Apagar', perigo: true });
  if (!ok) return;
  const { error } = await supabase.rpc('fornecedor_apagar_marca', { p_chave: marcaAberta.chave });
  if (error) return mostrarErro($('erro-forn-marca'), error);
  estado.marcas = estado.marcas.filter((m) => m.chave !== marcaAberta.chave);
  salvoAssinatura = assinaturaAtual();
  fecharModal($('modal-forn-marca'));
  renderizarTudo();
  if (editando && $('modal-forn-empresa').classList.contains('aberto')) preencherEmpresa();
  toast('Tela de entrada apagada.', 'sucesso', 2500);
  recarregar('registros');
}

// ---------------------------------------------------------------- Planos
function renderizarPlanos() {
  $('forn-planos-lista').innerHTML = estado.planos.length ? `
    <table class="forn-tabela"><thead><tr><th>Plano</th><th class="num">Fixo/mês</th><th class="num">Por atendente</th><th class="num">Empresas</th><th>Situação</th><th></th></tr></thead>
    <tbody>${estado.planos.map((p) => `
      <tr class="${p.ativo ? '' : 'forn-linha-suspensa'}"><td><b>${escaparHtml(p.nome)}</b></td><td class="num">${reais(p.valor_base)}</td>
        <td class="num">${reais(p.valor_atendente)}</td><td class="num">${p.empresas}</td>
        <td>${p.ativo ? '<span class="forn-selo forn-selo-ok">Disponível</span>' : '<span class="forn-selo">Desativado</span>'}</td>
        <td class="text-right"><button type="button" class="btn btn-secundario btn-sm" data-editar-plano="${p.id}">Editar</button></td></tr>`).join('')}
    </tbody></table>`
    : '<div class="forn-vazio">Nenhum plano ainda. Crie o primeiro ao lado: ele define o valor mensal de cada empresa.</div>';
}
function limparPlano() {
  $('form-forn-plano').reset();
  $('forn-plano-id').value = '';
  $('forn-plano-ativo').checked = true;
  $('forn-plano-titulo').textContent = 'Novo plano';
  $('btn-forn-plano').textContent = 'Criar plano';
  $('btn-forn-plano-cancelar').classList.add('hidden');
  $('erro-forn-plano').classList.add('hidden');
}
function editarPlano(id) {
  const p = estado.planos.find((x) => x.id === id);
  if (!p) return;
  $('forn-plano-id').value = p.id;
  $('forn-plano-nome').value = p.nome;
  $('forn-plano-base').value = p.valor_base;
  $('forn-plano-atendente').value = p.valor_atendente;
  $('forn-plano-ativo').checked = p.ativo;
  $('forn-plano-titulo').textContent = `Editar plano · ${p.nome}`;
  $('btn-forn-plano').textContent = 'Salvar plano';
  $('btn-forn-plano-cancelar').classList.remove('hidden');
  $('forn-plano-nome').focus();
}
async function salvarPlano() {
  $('erro-forn-plano').classList.add('hidden');
  const id = $('forn-plano-id').value || null;
  const { error } = await supabase.rpc('fornecedor_salvar_plano', {
    p_id: id, p_nome: $('forn-plano-nome').value.trim(), p_valor_base: Number($('forn-plano-base').value),
    p_valor_atendente: Number($('forn-plano-atendente').value), p_ativo: $('forn-plano-ativo').checked,
  });
  if (error) return mostrarErro($('erro-forn-plano'), error);
  toast(id ? 'Plano alterado. O valor das empresas desse plano foi recalculado.' : 'Plano criado.', 'sucesso', 3500);
  limparPlano();
  await recarregar('planos', 'empresas', 'registros');
}

// ---------------------------------------------------------------- Registro
const ACOES = {
  criou_empresa: 'Criou a empresa', alterou_empresa: 'Alterou a empresa', suspendeu_empresa: 'Suspendeu o acesso',
  reativou_empresa: 'Reativou o acesso', excluiu_empresa: 'Excluiu a empresa', convidou_admin: 'Gerou convite de administrador',
  criou_plano: 'Criou o plano', alterou_plano: 'Alterou o plano',
  criou_marca: 'Criou a tela de entrada', alterou_marca: 'Alterou a tela de entrada', apagou_marca: 'Apagou a tela de entrada',
};
// Empresa excluída não existe mais: o nome fica guardado no próprio registro.
const nomeNoRegistro = (r) => r.empresa_nome ?? (r.acao === 'excluiu_empresa' && typeof r.detalhe?.nome === 'string' ? r.detalhe.nome : '');
function renderizarRegistros() {
  const termo = $('forn-busca-registro').value.trim().toLowerCase();
  const lista = estado.registros.filter((r) => !termo || `${ACOES[r.acao] ?? r.acao} ${nomeNoRegistro(r)} ${r.email ?? ''} ${r.detalhe?.email ?? ''} ${r.detalhe?.marca ?? ''}`.toLowerCase().includes(termo));
  $('forn-registros').innerHTML = lista.length ? lista.map((r) => `
    <div class="forn-registro">
      <span class="forn-registro-quando">${escaparHtml(formatarDataHora(r.criado_em))}</span>
      <span class="min-w-0 flex-1"><b>${escaparHtml(ACOES[r.acao] ?? r.acao)}</b>${nomeNoRegistro(r) ? ` · ${escaparHtml(nomeNoRegistro(r))}` : ''}
        ${r.detalhe?.email ? ` · ${escaparHtml(r.detalhe.email)}` : ''}${r.detalhe?.marca ? ` <code class="forn-chave">?empresa=${escaparHtml(r.detalhe.marca)}</code>` : ''}</span>
      <small class="text-suave truncate">${escaparHtml(r.email ?? '')}</small>
    </div>`).join('') : `<div class="forn-vazio">${termo ? 'Nada com esse filtro.' : 'Nenhuma ação ainda.'}</div>`;
}

// ---------------------------------------------------------------- início
function ligarEventos() {
  const clique = (id, fn, texto) => $(id).addEventListener('click', (ev) => comEspera(ev.currentTarget, fn, texto));
  const envio = (id, fn, texto) => $(id).addEventListener('submit', (ev) => {
    ev.preventDefault();
    comEspera(ev.submitter ?? ev.currentTarget.querySelector('button:not([type="button"])'), fn, texto);
  });

  document.querySelectorAll('.forn-aba').forEach((b) => b.addEventListener('click', () => trocarAba(b.dataset.aba)));
  $('forn-busca').addEventListener('input', renderizarEmpresas);
  $('forn-filtro').addEventListener('change', renderizarEmpresas);
  $('forn-busca-marca').addEventListener('input', renderizarMarcas);
  $('forn-busca-registro').addEventListener('input', renderizarRegistros);

  // Ações por delegação (listas, janelas e caixas de link)
  document.addEventListener('click', (ev) => {
    const alvo = ev.target.closest('[data-editar],[data-editar-marca],[data-criar-marca],[data-editar-plano],[data-copiar]');
    if (!alvo) return;
    if (alvo.dataset.editar) abrirEmpresa(alvo.dataset.editar);
    else if (alvo.dataset.editarMarca) abrirMarca(alvo.dataset.editarMarca);
    else if (alvo.dataset.criarMarca) abrirMarca(null, { empresa: estado.empresas.find((e) => e.id === alvo.dataset.criarMarca) });
    else if (alvo.dataset.editarPlano) editarPlano(alvo.dataset.editarPlano);
    else if (alvo.dataset.copiar) copiar(alvo.dataset.copiar);
  });

  $('btn-forn-nova').addEventListener('click', abrirNova);
  envio('form-forn-nova', criarEmpresa, 'Criando…');
  $('forn-plano').addEventListener('change', atualizarValorNovo);
  $('forn-licencas').addEventListener('input', atualizarValorNovo);
  $('btn-forn-nova-marca').addEventListener('click', () => {
    fecharModal($('modal-forn-nova'));
    abrirMarca(null, { empresa: estado.empresas.find((e) => e.id === empresaCriada?.id) ?? empresaCriada });
  });

  envio('form-forn-empresa', salvarContrato);
  $('forn-ed-plano').addEventListener('change', atualizarValorEditar);
  $('forn-ed-licencas').addEventListener('input', atualizarValorEditar);
  clique('btn-forn-convidar', convidar, 'Gerando…');
  clique('btn-forn-acesso', alternarAcesso, 'Aguarde…');
  clique('btn-forn-excluir', excluirEmpresa, 'Excluindo…');

  envio('form-forn-plano', salvarPlano);
  $('btn-forn-plano-cancelar').addEventListener('click', limparPlano);

  // Editor da tela de entrada
  montarCampos();
  $('btn-forn-marca-nova').addEventListener('click', () => abrirMarca(null));
  envio('form-forn-marca', salvarMarca, 'Publicando…');
  clique('btn-forn-mc-apagar', apagarMarca, 'Apagando…');
  $('btn-forn-mc-copiar').addEventListener('click', () => copiar(urlLogin(marcaAberta.chave)));
  $('form-forn-marca').addEventListener('input', (ev) => {
    if (ev.target.id === 'forn-mc-chave') mostrarEndereco();
    marcarEstado();
    enviarPrevia();
  });
  $('form-forn-marca').addEventListener('change', () => marcarEstado());
  $('forn-mc-logo-arquivo').addEventListener('change', async (ev) => {
    const arquivo = ev.target.files?.[0];
    ev.target.value = '';
    if (!arquivo) return;
    try { logoAtual = await reduzirLogo(arquivo); mostrarLogo(); marcarEstado(); enviarPrevia(); } catch (e) { toast(e.message, 'erro', 5000); }
  });
  $('btn-forn-mc-logo-remover').addEventListener('click', () => { logoAtual = ''; mostrarLogo(); marcarEstado(); enviarPrevia(); });
  document.querySelectorAll('[data-tela-previa]').forEach((b) => b.addEventListener('click', () => telaPrevia(b.dataset.telaPrevia)));
  window.addEventListener('message', (ev) => {
    if (ev.origin === location.origin && ev.source === $('forn-previa').contentWindow && ev.data?.tipo === 'ligazap-previa-pronta') {
      previaPronta = true;
      enviarPrevia();
    }
  });
  new ResizeObserver(ajustarPrevia).observe($('forn-previa-moldura'));
  // Fechar com alterações não salvas pergunta antes
  $('modal-forn-marca').antesDeFechar = () => (!temAlteracoes() ? true
    : confirmar('Há alterações não salvas nesta tela de entrada.\n\nSair sem publicar?', { ok: 'Sair sem salvar', perigo: true }));
  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's' && $('modal-forn-marca').classList.contains('aberto')) {
      ev.preventDefault();
      $('btn-forn-mc-salvar').click();
    }
  });
  window.addEventListener('beforeunload', (ev) => { if (temAlteracoes() && $('modal-forn-marca').classList.contains('aberto')) ev.preventDefault(); });
  $('btn-forn-tentar').addEventListener('click', iniciarDados);
}

async function iniciarDados() {
  $('forn-falha').classList.add('hidden');
  $('forn-carregando').classList.remove('hidden');
  try {
    await carregarTudo();
    $('forn-conteudo').classList.remove('hidden');
  } catch (e) {
    $('forn-falha-texto').textContent = mensagemErro(e) || 'Confira a conexão e tente de novo.';
    $('forn-falha').classList.remove('hidden');
  } finally {
    $('forn-carregando').classList.add('hidden');
  }
}

async function iniciar() {
  hidratarIcones();
  registrarModaisGlobais();
  const sessao = await exigirSessao('fornecedor');
  if (!sessao) return;
  $('forn-quem').textContent = sessao.user?.email ?? '';
  const { data: eu, error } = await supabase.rpc('fornecedor_eu');
  if (error || !eu) {
    $('forn-carregando').classList.add('hidden');
    $('forn-restrito').classList.remove('hidden');
    return;
  }
  ligarEventos();
  const aba = location.hash.slice(1);
  trocarAba(['empresas', 'marcas', 'planos', 'registro'].includes(aba) ? aba : 'empresas');
  await iniciarDados();
}

iniciar();
