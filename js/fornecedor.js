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
import { listaMarcas, MARCAS } from './marcas.js';
import { escaparHtml, toast, abrirModal, fecharModal, registrarModaisGlobais, hidratarIcones, formatarDataHora, confirmar } from './utils.js';

const $ = (id) => document.getElementById(id);
let empresas = [];
let planos = [];
let editando = null;
let marcas = [];
let marcaEditando = null;

const reais = (v) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const valorDe = (plano, licencas, uso = 0) => (plano ? Number(plano.valor_base) + Number(plano.valor_atendente) * (licencas || uso) : null);

const linkConvite = (token, email, marca = '') => `${urlBase()}index.html?${new URLSearchParams({ convite: token, email, ...(marca ? { empresa: marca } : {}) })}`;
/** Marcas do banco + embutidas no código (a do banco vale quando a chave é a mesma). */
function todasMarcas() {
  const doBanco = marcas.filter((m) => m.ativa).map((m) => ({ chave: m.chave, nome: m.dados.organizacao }));
  return [...doBanco, ...listaMarcas().filter((m) => !doBanco.some((b) => b.chave === m.chave))]
    .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
}
const opcoesMarcas = () => `<option value="">Padrão (LigaZap)</option>${todasMarcas()
  .map((m) => `<option value="${escaparHtml(m.chave)}">${escaparHtml(m.nome)} (?empresa=${escaparHtml(m.chave)})</option>`).join('')}`;
const ACOES = {
  criou_empresa: 'Criou a empresa', alterou_empresa: 'Alterou a empresa', suspendeu_empresa: 'Suspendeu o acesso',
  reativou_empresa: 'Reativou o acesso', convidou_admin: 'Gerou convite de administrador',
  criou_plano: 'Criou o plano', alterou_plano: 'Alterou o plano',
  criou_marca: 'Criou a tela de entrada', alterou_marca: 'Alterou a tela de entrada', apagou_marca: 'Apagou a tela de entrada',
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
  const [emp, reg, pl, mc] = await Promise.all([
    supabase.rpc('fornecedor_empresas'),
    supabase.rpc('fornecedor_registros', { p_limite: 50 }),
    supabase.rpc('fornecedor_planos'),
    supabase.rpc('fornecedor_marcas'),
  ]);
  if (emp.error) return toast(emp.error.message, 'erro');
  empresas = emp.data ?? [];
  planos = pl.data ?? [];
  marcas = mc.data ?? [];
  renderizarMarcas();
  renderizarPlanos();
  renderizarIndicadores();
  renderizarLista();
  $('forn-registros').innerHTML = (reg.data ?? []).length ? reg.data.map((r) => `
    <div class="cad-linha text-xs"><span class="flex-1 min-w-0"><b>${ACOES[r.acao] ?? escaparHtml(r.acao)}</b>
      ${r.empresa_nome ? `· ${escaparHtml(r.empresa_nome)}` : ''}${r.detalhe?.email ? ` · ${escaparHtml(r.detalhe.email)}` : ''}${r.detalhe?.marca ? ` · ?empresa=${escaparHtml(r.detalhe.marca)}` : ''}</span>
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

// ---------------------------------------------------------------- telas de entrada (marcas)
// Rótulo, caminho no objeto da marca, tamanho máximo (o mesmo do banco) e se é texto longo.
const CAMPOS_MARCA = [
  ['Lado esquerdo do login', [
    ['Nome da organização', 'organizacao', 80], ['Nome do produto', 'nome', 40], ['Selo', 'selo', 60],
    ['Sobretítulo', 'sobretitulo', 90], ['Título', 'titulo', 80], ['Destaque do título', 'destaque', 60],
    ['Texto de apresentação', 'texto', 400, true]]],
  ['Formulário', [['Frase acima do formulário', 'formulario', 160], ['E-mail de exemplo', 'emailExemplo', 80]]],
  ['Conversa de exemplo (fictícia)', [
    ['Canal', 'chat.canal', 60], ['Equipe', 'chat.equipe', 40], ['Protocolo', 'chat.protocolo', 12],
    ['Mensagem do cliente', 'chat.cliente1', 200, true], ['Atendente · equipe', 'chat.autor', 60],
    ['Resposta', 'chat.resposta', 240, true], ['Segunda mensagem do cliente', 'chat.cliente2', 200],
    ['Linha do sistema', 'chat.sistema', 100]]],
  ['Cartões (até 2)', [0, 1].flatMap((i) => [[`Cartão ${i + 1}: título`, `cartoes.${i}.titulo`, 40], [`Cartão ${i + 1}: texto`, `cartoes.${i}.texto`, 80]])],
  ['Recursos (até 3)', [0, 1, 2].flatMap((i) => [[`Recurso ${i + 1}: título`, `recursos.${i}.titulo`, 60], [`Recurso ${i + 1}: texto`, `recursos.${i}.texto`, 160]])],
];
const ler = (obj, caminho) => caminho.split('.').reduce((o, k) => o?.[k], obj);
const idCampo = (caminho) => `forn-mc-${caminho.replaceAll('.', '-')}`;

function camposMarca() {
  return CAMPOS_MARCA.map(([grupo, campos], gi) => `
    <details class="border border-borda rounded-lg px-3 py-2" ${gi === 0 ? 'open' : ''}>
      <summary class="text-sm font-semibold cursor-pointer">${escaparHtml(grupo)}</summary>
      ${/^(Cartões|Recursos)/.test(grupo) ? '<p class="dica mt-1">Todos vazios = os do LigaZap (em cinza). Preenchendo algum, aparecem só os preenchidos.</p>' : ''}
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
        ${campos.map(([rotulo, caminho, max, longo]) => `
          <div class="${longo ? 'sm:col-span-2' : ''}"><label class="rotulo" for="${idCampo(caminho)}">${escaparHtml(rotulo)}${caminho === 'organizacao' ? ' *' : ''}</label>
            ${longo ? `<textarea id="${idCampo(caminho)}" class="campo campo-sm" rows="2" maxlength="${max}"></textarea>`
              : `<input id="${idCampo(caminho)}" class="campo campo-sm" maxlength="${max}" />`}</div>`).join('')}
      </div>
    </details>`).join('');
}

function renderizarMarcas() {
  const embutidas = listaMarcas().filter((m) => !marcas.some((b) => b.chave === m.chave));
  $('forn-marcas-lista').innerHTML = (marcas.length || embutidas.length) ? [
    ...marcas.map((m) => `
      <div class="cad-linha text-sm ${m.ativa ? '' : 'opacity-60'}">
        <span class="flex-1 min-w-0"><b>${escaparHtml(m.dados.organizacao ?? m.chave)}</b>
          <small class="block text-suave truncate">?empresa=${escaparHtml(m.chave)}${m.empresa_nome ? ` · ${escaparHtml(m.empresa_nome)}` : ''}${m.ativa ? '' : ' · desativada'}</small></span>
        <button type="button" class="link text-xs" data-editar-marca="${escaparHtml(m.chave)}">Editar</button>
      </div>`),
    ...embutidas.map((m) => `
      <div class="cad-linha text-sm">
        <span class="flex-1 min-w-0"><b>${escaparHtml(m.nome)}</b>
          <small class="block text-suave truncate">?empresa=${escaparHtml(m.chave)} · no código do site</small></span>
        <button type="button" class="link text-xs" data-editar-marca="${escaparHtml(m.chave)}" title="Copia para o banco e passa a valer a versão editada">Editar</button>
      </div>`),
  ].join('') : '<p class="text-xs text-suave">Nenhuma tela de entrada própria ainda.</p>';
  $('forn-marca').innerHTML = opcoesMarcas();
  $('forn-ed-marca').innerHTML = opcoesMarcas();
}

const urlPrevia = (chave) => `${urlBase()}index.html?${new URLSearchParams({ empresa: chave, previa: '1' })}`;
function mostrarUrlMarca() {
  const k = $('forn-mc-chave').value.trim().toLowerCase();
  $('forn-mc-url').textContent = /^[a-z0-9-]{2,40}$/.test(k) && k !== 'padrao'
    ? `${urlBase()}index.html?empresa=${k}` : 'De 2 a 40 letras minúsculas, números ou "-".';
}

function abrirMarca(chave) {
  const doBanco = marcas.find((m) => m.chave === chave);
  const embutida = !doBanco && chave && Object.hasOwn(MARCAS, chave) ? MARCAS[chave] : null;
  marcaEditando = doBanco ?? (embutida ? { chave, dados: embutida, ativa: true, nova: true } : null);
  const dados = marcaEditando?.dados ?? {};
  $('titulo-forn-marca').textContent = marcaEditando ? `Tela de entrada · ${dados.organizacao ?? chave}` : 'Nova tela de entrada';
  $('forn-mc-chave').value = marcaEditando?.chave ?? '';
  $('forn-mc-chave').readOnly = !!marcaEditando;
  $('forn-mc-empresa').innerHTML = `<option value="">Nenhuma</option>${empresas.map((e) => `<option value="${e.id}">${escaparHtml(e.nome)}</option>`).join('')}`;
  $('forn-mc-empresa').value = doBanco?.empresa_id ?? '';
  for (const [, campos] of CAMPOS_MARCA) {
    for (const [, caminho] of campos) {
      const el = $(idCampo(caminho));
      el.value = ler(dados, caminho) ?? '';
      el.placeholder = ler(MARCAS.padrao, caminho) ?? '';
    }
  }
  $('forn-mc-ativa').checked = marcaEditando?.ativa ?? true;
  $('btn-forn-mc-apagar').classList.toggle('hidden', !doBanco);
  $('btn-forn-mc-previa').classList.toggle('hidden', !doBanco);
  $('erro-forn-marca').classList.add('hidden');
  mostrarUrlMarca();
  abrirModal($('modal-forn-marca'));
  (marcaEditando ? $(idCampo('organizacao')) : $('forn-mc-chave')).focus();
}

function dadosDoFormulario() {
  const dados = {};
  for (const [, campos] of CAMPOS_MARCA) {
    for (const [, caminho] of campos) {
      const v = $(idCampo(caminho)).value.trim();
      if (!v) continue;
      const partes = caminho.split('.');
      let alvo = dados;
      partes.slice(0, -1).forEach((p, i) => {
        const proxima = /^\d+$/.test(partes[i + 1]) ? [] : {};
        alvo[p] ??= proxima;
        alvo = alvo[p];
      });
      alvo[partes.at(-1)] = v;
    }
  }
  for (const k of ['cartoes', 'recursos']) {
    if (!dados[k]) continue;
    const incompleto = dados[k].some((x) => x && (!x.titulo || !x.texto));
    if (incompleto) throw new Error(`Em ${k === 'cartoes' ? 'Cartões' : 'Recursos'}, preencha título e texto juntos (ou deixe os dois vazios).`);
    dados[k] = dados[k].filter(Boolean);
  }
  return dados;
}

async function salvarMarca(ev) {
  ev.preventDefault();
  const erro = $('erro-forn-marca');
  erro.classList.add('hidden');
  let dados;
  try { dados = dadosDoFormulario(); } catch (e) { erro.textContent = e.message; erro.classList.remove('hidden'); return; }
  const chave = $('forn-mc-chave').value.trim().toLowerCase();
  if (!marcaEditando && (marcas.some((m) => m.chave === chave) || Object.hasOwn(MARCAS, chave))) {
    erro.textContent = 'Já existe uma tela de entrada com esse endereço. Edite a existente na lista.';
    erro.classList.remove('hidden');
    return;
  }
  const { error } = await supabase.rpc('fornecedor_salvar_marca', {
    p_chave: chave, p_empresa_id: $('forn-mc-empresa').value || null, p_dados: dados, p_ativa: $('forn-mc-ativa').checked,
  });
  if (error) { erro.textContent = error.message; erro.classList.remove('hidden'); return; }
  fecharModal($('modal-forn-marca'));
  toast('Tela de entrada salva. Quem já abriu o endereço vê a mudança em até 5 minutos.', 'sucesso', 5000);
  await carregar();
}

async function apagarMarca() {
  const embutida = Object.hasOwn(MARCAS, marcaEditando.chave);
  const ok = await confirmar(`Apagar a tela de entrada "?empresa=${marcaEditando.chave}"?\n\n${embutida
    ? 'O endereço volta a mostrar a versão que está no código do site.'
    : 'Quem abrir esse endereço passa a ver a tela padrão do LigaZap. Os convites continuam funcionando.'}`, { ok: 'Apagar', perigo: true });
  if (!ok) return;
  const { error } = await supabase.rpc('fornecedor_apagar_marca', { p_chave: marcaEditando.chave });
  if (error) { $('erro-forn-marca').textContent = error.message; $('erro-forn-marca').classList.remove('hidden'); return; }
  fecharModal($('modal-forn-marca'));
  toast('Tela de entrada apagada.', 'sucesso', 2500);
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
  $('forn-mc-campos').innerHTML = camposMarca();
  $('btn-forn-marca-nova').addEventListener('click', () => abrirMarca(null));
  $('forn-marcas-lista').addEventListener('click', (ev) => { const b = ev.target.closest('[data-editar-marca]'); if (b) abrirMarca(b.dataset.editarMarca); });
  $('form-forn-marca').addEventListener('submit', salvarMarca);
  $('btn-forn-mc-apagar').addEventListener('click', apagarMarca);
  $('btn-forn-mc-previa').addEventListener('click', () => window.open(urlPrevia(marcaEditando.chave), '_blank', 'noopener'));
  $('forn-mc-chave').addEventListener('input', mostrarUrlMarca);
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
