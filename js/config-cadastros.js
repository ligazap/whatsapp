/**
 * config-cadastros.js
 * Abas das Configurações para os cadastros da empresa:
 *   • Equipe (admin): usuários (função, acesso ativo/desativado) e convites pendentes;
 *   • Equipes (supervisor, gestor e administrador criam, editam, apagam e escolhem os membros);
 *   • Canais (admin): números do WhatsApp, IDs da Meta, situação e troca do token.
 * O token da Meta nunca volta para o navegador: só se sabe SE existe e quando mudou.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, formatarDataHora, confirmar, ic, fotoQuadrada } from './utils.js';
import { aoClicar, salvarEmpresa } from './config/comum.js';

const $ = (id) => document.getElementById(id);
const FUNCOES = { atendente: 'Operador', supervisor: 'Supervisor', gestor: 'Gestor', admin: 'Administrador' };
let ctx = null;
let usuarios = [];
let departamentos = [];
let membros = []; // { usuario_id, departamento_id }
let canais = [];

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.perfil
 * @param {() => Promise<void>} opcoes.aoMudar  recarrega equipes, canais e usuários no painel
 */
export function inicializarCadastros(opcoes) {
  ctx = opcoes;
  $('lista-usuarios-config').addEventListener('change', mudarUsuario);
  $('lista-convites-config').addEventListener('click', revogarConvite);
  $('form-equipe').addEventListener('submit', criarEquipe);
  $('lista-equipes-config').addEventListener('click', cliqueEquipes);
  $('lista-equipes-config').addEventListener('change', mudarEquipe);
  $('form-canal').addEventListener('submit', criarCanal);
  $('lista-canais-config').addEventListener('click', cliqueCanais);
  $('lista-canais-config').addEventListener('change', mudarCanal);
  aoClicar('btn-salvar-retencao', salvarRetencao);
  $('form-perfil-acesso').addEventListener('submit', salvarPerfil);
  $('btn-perfil-cancelar').addEventListener('click', limparPerfil);
  $('lista-perfis').addEventListener('click', cliquePerfis);
}

const admin = () => ctx.perfil().funcao === 'admin';
const configura = () => ['admin', 'gestor', 'supervisor'].includes(ctx.perfil().funcao); // equipes: liderança

/** Carrega e desenha as três abas (chamado ao abrir as Configurações). */
export async function carregarCadastros() {
  const [u, d, m, c] = await Promise.all([
    supabase.from('usuarios').select('id, nome, email, funcao, ativo, status_online, perfil_acesso_id').order('nome'),
    supabase.from('departamentos').select('id, nome, cor_identificacao').order('nome'),
    supabase.from('usuario_departamentos').select('usuario_id, departamento_id'),
    supabase.from('canais').select('id, nome, numero_whatsapp, phone_number_id_meta, waba_id_meta, status, meta_qualidade, meta_limite, meta_nome_verificado, meta_nome_status, meta_status, meta_verificado_em, meta_erro, meta_perfil, meta_perfil_em, meta_perfil_erro').order('nome'),
  ]);
  usuarios = u.data ?? [];
  departamentos = d.data ?? [];
  membros = m.data ?? [];
  canais = c.data ?? [];
  renderizarEquipes();
  if (admin()) {
    await carregarPerfis();
    renderizarUsuarios();
    await Promise.all([carregarConvites(), renderizarCanais(), carregarPrivacidade()]);
  }
}

// ---------------------------------------------------------------- licença (plano contratado)
const reais = (v) => Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Plano, licenças em uso e valor mensal (cada usuário ativo usa 1 licença). */
export async function carregarLicenca() {
  const el = $('licenca-resumo');
  const { data, error } = await supabase.rpc('minha_licenca');
  const l = data?.[0];
  if (error || !l) { el.classList.add('hidden'); return; }
  const cheio = l.licencas != null && l.em_uso + l.convites_pendentes >= l.licencas;
  const venc = l.licenca_ate ? new Date(`${l.licenca_ate}T12:00:00`) : null;
  const vencida = venc && venc < new Date();
  el.classList.remove('hidden');
  el.classList.toggle('cheia', cheio || vencida);
  el.innerHTML = `
    <div><small>Plano</small><b>${escaparHtml(l.plano ?? '—')}</b></div>
    <div><small>Licenças em uso</small><b>${l.em_uso}${l.licencas != null ? ` de ${l.licencas}` : ''}</b>
      ${l.convites_pendentes ? `<span>+${l.convites_pendentes} convite(s) pendente(s)</span>` : ''}</div>
    ${l.valor_mensal != null ? `<div><small>Valor mensal</small><b>${reais(l.valor_mensal)}</b>
      <span>${reais(l.valor_base)} fixo + ${reais(l.valor_atendente)} por atendente</span></div>` : ''}
    ${venc ? `<div><small>Licença válida até</small><b>${venc.toLocaleDateString('pt-BR')}</b>${vencida ? '<span>vencida: fale com o fornecedor</span>' : ''}</div>` : ''}
    ${cheio ? '<p class="licenca-aviso">Todas as licenças estão em uso. Para convidar mais alguém, desative um usuário, revogue um convite ou contrate mais licenças com o fornecedor.</p>' : ''}`;
}

// ---------------------------------------------------------------- perfis de permissão
export const PERMISSOES = {
  ver_todas_filas: ['Ver a fila de todas as equipes', 'Além das equipes de que é membro.'],
  relatorios_empresa: ['Relatórios da empresa toda', 'Sem isso, vê só os próprios números.'],
  agendar_em_massa: ['Agendar para vários contatos', 'Grupos, planilha e até 500 contatos.'],
  gerenciar_contatos: ['Gerenciar contatos', 'Excluir contatos e criar/editar grupos.'],
  gerenciar_respostas: ['Gerenciar respostas rápidas', 'Criar, editar e apagar, com anexos.'],
  painel_supervisao: ['Painel de supervisão (TV)', 'Fila, equipe e números do dia.'],
};
let perfis = [];

async function carregarPerfis() {
  const { data } = await supabase.from('perfis_acesso').select('id, nome, permissoes').order('nome');
  perfis = data ?? [];
  const usam = (id) => usuarios.filter((u) => u.perfil_acesso_id === id).length;
  $('lista-perfis').innerHTML = perfis.length ? perfis.map((p) => `
    <div class="cad-linha items-start">
      <span class="min-w-0 flex-1"><b class="block text-sm">${escaparHtml(p.nome)}</b>
        <small class="text-suave">${p.permissoes.length ? p.permissoes.map((k) => escaparHtml(PERMISSOES[k]?.[0] ?? k)).join(' · ') : 'Nenhuma permissão extra'} · ${usam(p.id)} pessoa(s)</small></span>
      <button type="button" class="link text-xs" data-editar-perfil="${p.id}">Editar</button>
      <button type="button" class="text-xs text-red-500" data-apagar-perfil="${p.id}">Apagar</button>
    </div>`).join('') : '<p class="text-xs text-suave">Nenhum perfil ainda.</p>';
  if (!$('perfil-acesso-permissoes').children.length) {
    $('perfil-acesso-permissoes').innerHTML = Object.entries(PERMISSOES).map(([k, [t, d]]) => `
      <label class="perfil-perm"><input type="checkbox" value="${k}" class="w-4 h-4 mt-0.5" /><span><b>${t}</b><small>${d}</small></span></label>`).join('');
  }
}

function limparPerfil() {
  $('form-perfil-acesso').reset();
  $('perfil-acesso-id').value = '';
  $('btn-perfil-salvar').textContent = 'Criar perfil';
  $('btn-perfil-cancelar').classList.add('hidden');
}

async function salvarPerfil(ev) {
  ev.preventDefault();
  const id = $('perfil-acesso-id').value;
  const dados = {
    nome: $('perfil-acesso-nome').value.trim(),
    permissoes: [...document.querySelectorAll('#perfil-acesso-permissoes input:checked')].map((el) => el.value),
  };
  const { error } = id ? await supabase.from('perfis_acesso').update(dados).eq('id', id) : await supabase.from('perfis_acesso').insert(dados);
  if (error) return toast(error.code === '23505' ? 'Já existe um perfil com esse nome.' : error.message, 'erro');
  toast(id ? 'Perfil atualizado. Vale no próximo acesso de quem o usa.' : 'Perfil criado. Escolha-o na lista de usuários.', 'sucesso', 3500);
  limparPerfil();
  await carregarPerfis();
  renderizarUsuarios();
}

async function cliquePerfis(ev) {
  const ed = ev.target.closest('[data-editar-perfil]');
  const ap = ev.target.closest('[data-apagar-perfil]');
  const p = perfis.find((x) => x.id === (ed ?? ap)?.dataset[ed ? 'editarPerfil' : 'apagarPerfil']);
  if (!p) return;
  if (ed) {
    $('perfil-acesso-id').value = p.id;
    $('perfil-acesso-nome').value = p.nome;
    document.querySelectorAll('#perfil-acesso-permissoes input').forEach((el) => { el.checked = p.permissoes.includes(el.value); });
    $('btn-perfil-salvar').textContent = 'Salvar perfil';
    $('btn-perfil-cancelar').classList.remove('hidden');
    $('perfil-acesso-nome').focus();
    return;
  }
  if (!await confirmar(`Apagar o perfil "${p.nome}"? Quem o usa fica só com as permissões de atendente.`)) return;
  const { error } = await supabase.from('perfis_acesso').delete().eq('id', p.id);
  if (error) return toast(error.message, 'erro');
  await carregarCadastros();
}

// ---------------------------------------------------------------- usuários
function renderizarUsuarios() {
  const eu = ctx.perfil().id;
  $('lista-usuarios-config').innerHTML = usuarios.map((u) => `
    <div class="cad-linha ${u.ativo ? '' : 'opacity-60'}">
      <span class="min-w-0 flex-1">
        <b class="block truncate text-sm">${escaparHtml(u.nome)}${u.id === eu ? ' <small class="text-suave font-normal">(você)</small>' : ''}</b>
        <small class="text-suave truncate block">${escaparHtml(u.email)}</small>
      </span>
      <select class="campo campo-sm w-auto" data-funcao="${u.id}" ${u.id === eu ? 'disabled title="Você não pode mudar a sua própria função"' : ''}>
        ${Object.entries(FUNCOES).map(([v, r]) => `<option value="${v}" ${u.funcao === v ? 'selected' : ''}>${r}</option>`).join('')}
      </select>
      ${u.funcao === 'atendente' && perfis.length ? `<select class="campo campo-sm w-auto" data-perfil-usuario="${u.id}" aria-label="Perfil de permissão de ${escaparHtml(u.nome)}" title="Permissões extras">
        <option value="">Sem perfil extra</option>${perfis.map((p) => `<option value="${p.id}" ${u.perfil_acesso_id === p.id ? 'selected' : ''}>${escaparHtml(p.nome)}</option>`).join('')}
      </select>` : ''}
      <label class="flex items-center gap-1.5 text-xs shrink-0 ${u.id === eu ? 'invisible' : ''}" title="Usuário desativado não entra mais no sistema">
        <input type="checkbox" data-ativo="${u.id}" ${u.ativo ? 'checked' : ''} ${u.id === eu ? 'disabled' : ''} /> Acesso
      </label>
    </div>`).join('');
}

async function mudarUsuario(ev) {
  const perfilSel = ev.target.closest('[data-perfil-usuario]');
  if (perfilSel) {
    const { error } = await supabase.rpc('definir_perfil_acesso', { p_usuario_id: perfilSel.dataset.perfilUsuario, p_perfil_id: perfilSel.value || null });
    if (error) { toast(error.message, 'erro'); return carregarCadastros(); }
    const u = usuarios.find((x) => x.id === perfilSel.dataset.perfilUsuario);
    if (u) u.perfil_acesso_id = perfilSel.value || null;
    return toast('Perfil de permissão atualizado. Vale no próximo acesso da pessoa.', 'sucesso', 3000);
  }
  const sel = ev.target.closest('[data-funcao]');
  const chk = ev.target.closest('[data-ativo]');
  const id = sel?.dataset.funcao ?? chk?.dataset.ativo;
  if (!id) return;
  const u = usuarios.find((x) => x.id === id);
  const dados = sel ? { funcao: sel.value } : { ativo: chk.checked };
  if (chk && !chk.checked && !await confirmar(`Desativar o acesso de ${u.nome}? A pessoa sai do sistema e deixa de receber atendimentos. Os atendimentos em andamento continuam com ela até serem transferidos.`)) {
    chk.checked = true;
    return;
  }
  const { error } = await supabase.from('usuarios').update(dados).eq('id', id);
  if (error) { toast(error.message, 'erro'); return carregarCadastros(); }
  Object.assign(u, dados);
  renderizarUsuarios();
  if (chk) carregarLicenca();
  toast(sel ? `${u.nome} agora é ${FUNCOES[dados.funcao]}.` : (dados.ativo ? `Acesso de ${u.nome} reativado.` : `Acesso de ${u.nome} desativado.`), 'sucesso', 2500);
  await ctx.aoMudar();
}

// ---------------------------------------------------------------- convites
export async function carregarConvites() {
  const { data } = await supabase.from('convites').select('id, email, funcao, criado_em, expira_em, usado_em')
    .is('usado_em', null).order('criado_em', { ascending: false });
  const agora = Date.now();
  const lista = (data ?? []);
  $('lista-convites-config').innerHTML = lista.length
    ? lista.map((c) => {
      const vencido = new Date(c.expira_em).getTime() < agora;
      return `
      <div class="cad-linha">
        <span class="min-w-0 flex-1"><b class="block truncate text-sm">${escaparHtml(c.email)}</b>
          <small class="text-suave">${FUNCOES[c.funcao]} · ${vencido ? '<span class="text-red-500">vencido</span>' : `vale até ${formatarDataHora(c.expira_em)}`}</small></span>
        <button type="button" class="text-xs text-red-500" data-revogar="${c.id}">${vencido ? 'Remover' : 'Revogar'}</button>
      </div>`;
    }).join('')
    : '<p class="text-xs text-suave">Nenhum convite pendente.</p>';
  if (admin()) carregarLicenca(); // convites pendentes reservam licenças
}

async function revogarConvite(ev) {
  const b = ev.target.closest('[data-revogar]');
  if (!b || !await confirmar('Revogar este convite? O link deixa de funcionar.')) return;
  const { error } = await supabase.from('convites').delete().eq('id', b.dataset.revogar);
  if (error) return toast(error.message, 'erro');
  await carregarConvites();
}

// ---------------------------------------------------------------- equipes (departamentos)
function renderizarEquipes() {
  const podeEditar = configura();
  $('form-equipe').classList.toggle('hidden', !podeEditar);
  const ativos = usuarios.filter((u) => u.ativo);
  $('lista-equipes-config').innerHTML = departamentos.length
    ? departamentos.map((d) => {
      const doDep = new Set(membros.filter((m) => m.departamento_id === d.id).map((m) => m.usuario_id));
      return `
      <div class="cad-cartao" data-equipe-id="${d.id}">
        <div class="flex items-center gap-2">
          ${podeEditar
    ? `<input type="color" class="cad-cor" value="${escaparHtml(d.cor_identificacao ?? '#00a884')}" data-cor-equipe="${d.id}" title="Cor" />
             <input class="campo campo-sm flex-1" maxlength="60" value="${escaparHtml(d.nome)}" data-nome-equipe="${d.id}" aria-label="Nome da equipe" />
             <button type="button" class="text-xs text-red-500 shrink-0" data-apagar-equipe="${d.id}">Apagar</button>`
    : `<span class="grupo-cor" style="background:${escaparHtml(d.cor_identificacao ?? '#00a884')}"></span><b class="text-sm flex-1">${escaparHtml(d.nome)}</b>`}
        </div>
        <p class="text-[11px] text-suave mt-2 mb-1">Membros (${doDep.size}) — clique para incluir ou tirar</p>
        <div class="flex flex-wrap gap-1.5">
          ${ativos.map((u) => `<button type="button" class="etiqueta etiqueta-opcao ${doDep.has(u.id) ? 'marcada' : ''}"
              style="--etq-cor:${escaparHtml(d.cor_identificacao ?? '#00a884')}" data-membro="${u.id}" data-dep="${d.id}">${escaparHtml(u.nome)}</button>`).join('')
            || '<span class="text-xs text-suave">Ninguém na equipe ainda.</span>'}
        </div>
      </div>`;
    }).join('')
    : '<p class="text-sm text-suave">Nenhuma equipe. Sem equipes, todos os atendimentos ficam na fila geral.</p>';
}

async function criarEquipe(ev) {
  ev.preventDefault();
  const nome = $('equipe-nome').value.trim();
  const { error } = await supabase.from('departamentos').insert({ nome, cor_identificacao: $('equipe-cor').value });
  if (error) return toast(error.code === '23505' ? 'Já existe uma equipe com esse nome.' : error.message, 'erro');
  $('form-equipe').reset();
  toast('Equipe criada. Agora escolha os membros.', 'sucesso', 2500);
  await carregarCadastros();
  await ctx.aoMudar();
}

async function cliqueEquipes(ev) {
  const membro = ev.target.closest('[data-membro]');
  const apagar = ev.target.closest('[data-apagar-equipe]');
  if (membro) {
    const { membro: usuario_id, dep: departamento_id } = membro.dataset;
    const ja = membro.classList.contains('marcada');
    const { error } = ja
      ? await supabase.from('usuario_departamentos').delete().eq('usuario_id', usuario_id).eq('departamento_id', departamento_id)
      : await supabase.from('usuario_departamentos').insert({ usuario_id, departamento_id });
    if (error) return toast(error.message, 'erro');
    membros = ja ? membros.filter((m) => !(m.usuario_id === usuario_id && m.departamento_id === departamento_id))
      : [...membros, { usuario_id, departamento_id }];
    renderizarEquipes();
    await ctx.aoMudar();
  } else if (apagar) {
    const d = departamentos.find((x) => x.id === apagar.dataset.apagarEquipe);
    if (!await confirmar(`Apagar a equipe "${d.nome}"? Os atendimentos dela vão para a fila geral.`)) return;
    const { error } = await supabase.from('departamentos').delete().eq('id', d.id);
    if (error) return toast(error.message, 'erro');
    await carregarCadastros();
    await ctx.aoMudar();
  }
}

async function mudarEquipe(ev) {
  const nome = ev.target.closest('[data-nome-equipe]');
  const cor = ev.target.closest('[data-cor-equipe]');
  if (!nome && !cor) return;
  const id = nome?.dataset.nomeEquipe ?? cor.dataset.corEquipe;
  const dados = nome ? { nome: nome.value.trim() } : { cor_identificacao: cor.value };
  if (nome && !dados.nome) return carregarCadastros();
  const { error } = await supabase.from('departamentos').update(dados).eq('id', id);
  if (error) { toast(error.code === '23505' ? 'Já existe uma equipe com esse nome.' : error.message, 'erro'); return carregarCadastros(); }
  toast('Equipe atualizada.', 'sucesso', 1500);
  if (cor) await carregarCadastros();
  await ctx.aoMudar();
}

// ---------------------------------------------------------------- canais
const QUALIDADE = { GREEN: '✓ Alta', YELLOW: '● Média', RED: '▲ Baixa', UNKNOWN: 'Sem avaliação ainda' };
const LIMITE = { TIER_50: 'até 50', TIER_250: 'até 250', TIER_1K: 'até 1.000', TIER_10K: 'até 10.000', TIER_100K: 'até 100.000', TIER_UNLIMITED: 'sem limite' };
const SITUACAO_NUMERO = { CONNECTED: '✓ Conectado', PENDING: 'Pendente', FLAGGED: '▲ Sinalizado', RESTRICTED: '▲ Restrito', DISCONNECTED: '▲ Desconectado', BANNED: '▲ Banido' };

/** Saúde do número na Meta (gravada pelo backend no "Testar conexão" e a cada hora). */
function saudeHtml(c) {
  if (!c.meta_verificado_em) return '<p class="text-xs text-suave mt-2">Clique em <b>Testar conexão</b> para ver a qualidade e o limite do número na Meta.</p>';
  if (c.meta_erro) return `<p class="text-xs text-red-500 mt-2">${ic('alerta')}${escaparHtml(c.meta_erro)} <span class="text-suave">(${formatarDataHora(c.meta_verificado_em)})</span></p>`;
  return `
    <div class="canal-saude">
      <div><small>Qualidade na Meta</small><b>${escaparHtml(QUALIDADE[c.meta_qualidade] ?? c.meta_qualidade ?? '—')}</b></div>
      <div><small>Conversas iniciadas por dia</small><b>${escaparHtml(LIMITE[c.meta_limite] ?? c.meta_limite ?? '—')}</b></div>
      <div><small>Nome exibido</small><b>${escaparHtml(c.meta_nome_verificado ?? '—')}</b>${c.meta_nome_status && c.meta_nome_status !== 'APPROVED' ? ` <small>(${escaparHtml(c.meta_nome_status)})</small>` : ''}</div>
      <div><small>Situação</small><b>${escaparHtml(SITUACAO_NUMERO[c.meta_status] ?? c.meta_status ?? '—')}</b></div>
      <div class="col-span-full"><small>Conferido em ${formatarDataHora(c.meta_verificado_em)}${c.meta_qualidade === 'RED' ? ' · qualidade baixa reduz o limite de envio: revise campanhas e respeite o SAIR' : ''}</small></div>
    </div>`;
}

// ---------------------------------------------------------------- perfil do número no WhatsApp
const VERTICAIS = { HEALTH: 'Saúde', PROF_SERVICES: 'Serviços profissionais', NONPROFIT: 'Organização sem fins lucrativos',
  EDU: 'Educação', GOVT: 'Serviço público', BEAUTY: 'Beleza e estética', RETAIL: 'Comércio', FINANCE: 'Finanças', OTHER: 'Outra' };
const fotosPerfil = new Map(); // canal_id → data URL escolhida (ainda não enviada)

/** Prévia (como o paciente vê) e formulário do perfil comercial do número. */
function perfilHtml(c) {
  const p = c.meta_perfil ?? {};
  const sites = p.websites ?? [];
  const foto = fotosPerfil.get(c.id) ?? p.foto_url;
  return `
    <div class="perfil-wa-corpo">
      <div class="perfil-wa-previa">
        <span class="perfil-wa-foto">${foto ? `<img src="${escaparHtml(foto)}" alt="Foto do perfil" referrerpolicy="no-referrer" />` : ic('usuario', 'ic-so')}</span>
        <b>${escaparHtml(c.meta_nome_verificado ?? c.nome)}</b>
        <small>${escaparHtml(p.about || 'Sem recado')}</small>
        <span class="perfil-wa-acoes">
          <button type="button" class="btn btn-secundario btn-sm" data-foto-perfil="${c.id}">${ic('imagem')}Trocar foto</button>
          <input type="file" accept="image/jpeg,image/png" class="hidden" data-arquivo-perfil="${c.id}" />
        </span>
        <small class="text-suave">${c.meta_perfil_em ? `Lido da Meta em ${formatarDataHora(c.meta_perfil_em)}` : 'Ainda não lido da Meta'}</small>
      </div>
      <div class="perfil-wa-campos">
        ${c.meta_perfil_erro ? `<p class="text-xs text-red-500">${ic('alerta')}${escaparHtml(c.meta_perfil_erro)}</p>` : ''}
        <label class="text-xs text-suave">Recado (até 139)<input class="campo campo-sm mt-0.5" maxlength="139" data-pf="about" value="${escaparHtml(p.about ?? '')}" placeholder="Ex.: Atendimento de segunda a sexta, das 7h às 19h" /></label>
        <label class="text-xs text-suave">Descrição (até 512)<textarea class="campo campo-sm mt-0.5 resize-none" rows="3" maxlength="512" data-pf="description" placeholder="Quem somos e como atendemos pelo WhatsApp">${escaparHtml(p.description ?? '')}</textarea></label>
        <div class="grid sm:grid-cols-2 gap-2">
          <label class="text-xs text-suave">Endereço<input class="campo campo-sm mt-0.5" maxlength="256" data-pf="address" value="${escaparHtml(p.address ?? '')}" /></label>
          <label class="text-xs text-suave">E-mail<input type="email" class="campo campo-sm mt-0.5" maxlength="128" data-pf="email" value="${escaparHtml(p.email ?? '')}" /></label>
          <label class="text-xs text-suave">Site<input class="campo campo-sm mt-0.5" maxlength="256" data-pf="site1" value="${escaparHtml(sites[0] ?? '')}" placeholder="https://" /></label>
          <label class="text-xs text-suave">Outro site<input class="campo campo-sm mt-0.5" maxlength="256" data-pf="site2" value="${escaparHtml(sites[1] ?? '')}" placeholder="https://" /></label>
          <label class="text-xs text-suave">Categoria<select class="campo campo-sm mt-0.5" data-pf="vertical">
            <option value="">—</option>${Object.entries(VERTICAIS).map(([v, r]) => `<option value="${v}" ${p.vertical === v ? 'selected' : ''}>${r}</option>`).join('')}
          </select></label>
        </div>
        <p class="dica">O nome exibido é aprovado pela Meta e não muda aqui. A foto precisa ser quadrada (o LigaZap corta e reduz para 640 px).</p>
        <div class="flex flex-wrap gap-2 justify-end">
          <button type="button" class="btn btn-secundario btn-sm" data-ler-perfil="${c.id}">Atualizar da Meta</button>
          <button type="button" class="btn btn-primario btn-sm" data-salvar-perfil="${c.id}">Salvar no WhatsApp</button>
        </div>
      </div>
    </div>`;
}

/** Espera o backend gravar o resultado (meta_perfil_em muda) e redesenha o cartão aberto. */
async function aguardarPerfil(id, antes, msgOk) {
  for (let i = 0; i < 15; i += 1) {
    await new Promise((r) => setTimeout(r, 2000));
    const { data } = await supabase.from('canais').select('meta_perfil_em, meta_perfil_erro').eq('id', id).maybeSingle();
    if (data?.meta_perfil_em && data.meta_perfil_em !== antes) {
      fotosPerfil.delete(id);
      await carregarCadastros();
      document.querySelector(`[data-perfil-canal="${id}"]`)?.setAttribute('open', '');
      return toast(data.meta_perfil_erro ? 'A Meta recusou: veja o motivo no perfil do canal.' : msgOk, data.meta_perfil_erro ? 'aviso' : 'sucesso', 5000);
    }
  }
  toast('A Meta não respondeu em 30 s. Confira o diário do backend e tente de novo.', 'aviso', 6000);
}

async function lerPerfil(id) {
  const antes = canais.find((c) => c.id === id)?.meta_perfil_em ?? '';
  const { error } = await supabase.rpc('ler_perfil_whatsapp', { p_canal_id: id });
  if (error) return toast(error.message, 'erro');
  toast('Consultando a Meta…', 'info', 2500);
  await aguardarPerfil(id, antes, 'Perfil atualizado com o que está na Meta.');
}

async function salvarPerfilWhatsapp(id) {
  const caixa = document.querySelector(`[data-perfil-canal="${id}"]`);
  const v = (k) => caixa.querySelector(`[data-pf="${k}"]`).value.trim();
  const dados = { about: v('about'), description: v('description'), address: v('address'), email: v('email'),
    websites: [v('site1'), v('site2')].filter(Boolean), vertical: v('vertical') || undefined };
  if (dados.websites.some((w) => !/^https?:\/\//.test(w))) return toast('Os sites precisam começar com https://', 'aviso');
  const foto = fotosPerfil.get(id) ?? null;
  if (!await confirmar(`Salvar o perfil no WhatsApp?\n\nOs pacientes passam a ver ${foto ? 'a nova foto e ' : ''}estas informações no perfil do número.`, { ok: 'Salvar no WhatsApp' })) return;
  const antes = canais.find((c) => c.id === id)?.meta_perfil_em ?? '';
  const { error } = await supabase.rpc('salvar_perfil_whatsapp', { p_canal_id: id, p_dados: dados, p_foto: foto });
  if (error) return toast(error.message, 'erro', 6000);
  toast('Enviando para a Meta…', 'info', 3000);
  await aguardarPerfil(id, antes, 'Perfil salvo no WhatsApp. Pode levar alguns minutos para aparecer para os pacientes.');
}

async function escolherFotoPerfil(input) {
  const id = input.dataset.arquivoPerfil;
  const arquivo = input.files?.[0];
  input.value = '';
  if (!arquivo) return;
  try {
    fotosPerfil.set(id, await fotoQuadrada(arquivo, 640, 2900000));
  } catch (e) { return toast(e.message, 'aviso', 5000); }
  const img = document.querySelector(`[data-perfil-canal="${id}"] .perfil-wa-foto`);
  img.innerHTML = `<img src="${fotosPerfil.get(id)}" alt="Nova foto do perfil" />`;
  toast('Foto pronta. Clique em "Salvar no WhatsApp" para enviar.', 'info', 4000);
}

async function testarCanal(id) {
  const antes = canais.find((c) => c.id === id)?.meta_verificado_em ?? '';
  const { error } = await supabase.rpc('verificar_canal', { p_canal_id: id });
  if (error) return toast(error.message, 'erro');
  toast('Consultando a Meta…', 'info', 2500);
  for (let i = 0; i < 10; i += 1) {
    await new Promise((r) => setTimeout(r, 2000));
    const { data } = await supabase.from('canais').select('meta_verificado_em, meta_erro').eq('id', id).maybeSingle();
    if (data?.meta_verificado_em && data.meta_verificado_em !== antes) {
      await carregarCadastros();
      return toast(data.meta_erro ? 'A Meta respondeu com um problema: veja no cartão do canal.' : 'Conexão com a Meta funcionando.', data.meta_erro ? 'aviso' : 'sucesso', 4000);
    }
  }
  toast('A Meta não respondeu em 20 s. Confira o diário do backend e tente de novo.', 'aviso', 6000);
}

async function renderizarCanais() {
  const { data: tokens } = await supabase.rpc('situacao_tokens_canais');
  const tokenDe = new Map((tokens ?? []).map((t) => [t.canal_id, t.token_atualizado_em]));
  $('lista-canais-config').innerHTML = canais.length
    ? canais.map((c) => {
      const token = tokenDe.get(c.id);
      return `
      <div class="cad-cartao" data-canal-id="${c.id}">
        <div class="grid sm:grid-cols-2 gap-2">
          <label class="text-xs text-suave">Nome<input class="campo campo-sm mt-0.5" maxlength="80" value="${escaparHtml(c.nome)}" data-campo-canal="nome" /></label>
          <label class="text-xs text-suave">Número do WhatsApp<input class="campo campo-sm mt-0.5" maxlength="30" value="${escaparHtml(c.numero_whatsapp)}" data-campo-canal="numero_whatsapp" /></label>
          <label class="text-xs text-suave">Phone number ID (Meta)<input class="campo campo-sm mt-0.5 font-mono" maxlength="40" inputmode="numeric" value="${escaparHtml(c.phone_number_id_meta ?? '')}" data-campo-canal="phone_number_id_meta" /></label>
          <label class="text-xs text-suave">ID da conta WhatsApp (WABA)<input class="campo campo-sm mt-0.5 font-mono" maxlength="40" inputmode="numeric" value="${escaparHtml(c.waba_id_meta ?? '')}" data-campo-canal="waba_id_meta" /></label>
        </div>
        <div class="flex flex-wrap items-center gap-2 mt-2">
          <select class="campo campo-sm w-auto" data-campo-canal="status" aria-label="Situação do canal">
            <option value="ativo" ${c.status === 'ativo' ? 'selected' : ''}>Ativo</option>
            <option value="inativo" ${c.status === 'inativo' ? 'selected' : ''}>Inativo (não envia)</option>
            <option value="desconectado" ${c.status === 'desconectado' ? 'selected' : ''}>Desconectado</option>
          </select>
          <span class="text-xs ${token ? 'text-destaque-forte' : 'text-red-500'}">${token ? `${ic('cadeado')}Token configurado (${formatarDataHora(token)})` : `${ic('alerta')}Sem token: o canal não envia mensagens`}</span>
          <span class="flex-1"></span>
          <button type="button" class="link text-xs" data-testar-canal="${c.id}">Testar conexão</button>
          <button type="button" class="link text-xs" data-trocar-token="${c.id}">${token ? 'Trocar token' : 'Configurar token'}</button>
          <button type="button" class="text-xs text-red-500" data-apagar-canal="${c.id}">Apagar</button>
        </div>
        ${saudeHtml(c)}
        <details class="perfil-wa" data-perfil-canal="${c.id}">
          <summary>${ic('usuario')}Perfil no WhatsApp <small>foto e informações que o paciente vê</small></summary>
          ${perfilHtml(c)}
        </details>
        <form class="hidden mt-2 flex gap-2" data-form-token="${c.id}" autocomplete="off">
          <input type="password" class="campo campo-sm flex-1 font-mono" placeholder="Cole o token permanente (System User) da Meta" minlength="20" required autocomplete="new-password" />
          <button class="btn btn-primario btn-sm">Salvar token</button>
        </form>
      </div>`;
    }).join('')
    : '<p class="text-sm text-suave">Nenhum canal. Cadastre o número do WhatsApp abaixo.</p>';
  document.querySelectorAll('[data-form-token]').forEach((f) => f.addEventListener('submit', salvarToken));
}

async function salvarToken(ev) {
  ev.preventDefault();
  const form = ev.target;
  const campo = form.querySelector('input');
  const { error } = await supabase.rpc('definir_token_canal', { p_canal_id: form.dataset.formToken, p_token: campo.value });
  campo.value = ''; // o token não fica na tela
  if (error) return toast(error.message, 'erro');
  toast('Token salvo com segurança. Ele não pode ser lido de volta pelo painel.', 'sucesso', 4000);
  await renderizarCanais();
}

function cliqueCanais(ev) {
  const trocar = ev.target.closest('[data-trocar-token]');
  const apagar = ev.target.closest('[data-apagar-canal]');
  const testar = ev.target.closest('[data-testar-canal]');
  if (testar) return testarCanal(testar.dataset.testarCanal);
  const ler = ev.target.closest('[data-ler-perfil]');
  if (ler) return lerPerfil(ler.dataset.lerPerfil);
  const salvarP = ev.target.closest('[data-salvar-perfil]');
  if (salvarP) return salvarPerfilWhatsapp(salvarP.dataset.salvarPerfil);
  const fotoB = ev.target.closest('[data-foto-perfil]');
  if (fotoB) return document.querySelector(`[data-arquivo-perfil="${fotoB.dataset.fotoPerfil}"]`).click();
  if (trocar) {
    const f = document.querySelector(`[data-form-token="${trocar.dataset.trocarToken}"]`);
    f.classList.toggle('hidden');
    f.querySelector('input').focus();
  } else if (apagar) {
    apagarCanal(apagar.dataset.apagarCanal);
  }
}

async function apagarCanal(id) {
  const c = canais.find((x) => x.id === id);
  if (!await confirmar(`Apagar o canal "${c.nome}"? Os modelos e o token dele também serão apagados.`)) return;
  const { error } = await supabase.from('canais').delete().eq('id', id);
  if (error) {
    return toast(error.code === '23503'
      ? 'Este canal já tem atendimentos e não pode ser apagado. Marque-o como "Inativo".'
      : error.message, 'erro', 7000);
  }
  toast('Canal apagado.', 'sucesso', 2000);
  await carregarCadastros();
  await ctx.aoMudar();
}

async function mudarCanal(ev) {
  const arquivoPerfil = ev.target.closest('[data-arquivo-perfil]');
  if (arquivoPerfil) return escolherFotoPerfil(arquivoPerfil);
  const campo = ev.target.closest('[data-campo-canal]');
  if (!campo) return;
  const id = campo.closest('[data-canal-id]').dataset.canalId;
  const nomeCampo = campo.dataset.campoCanal;
  let valor = campo.value.trim();
  if (['phone_number_id_meta', 'waba_id_meta'].includes(nomeCampo)) valor = valor.replace(/\D/g, '') || null;
  if (['nome', 'numero_whatsapp'].includes(nomeCampo) && !valor) return carregarCadastros();
  const { error } = await supabase.from('canais').update({ [nomeCampo]: valor }).eq('id', id);
  if (error) {
    toast(error.code === '23505' ? 'Esse Phone number ID já está em outro canal.' : error.message, 'erro');
    return carregarCadastros();
  }
  Object.assign(canais.find((x) => x.id === id), { [nomeCampo]: valor });
  campo.value = valor ?? '';
  toast('Canal atualizado.', 'sucesso', 1500);
  await ctx.aoMudar();
}

async function criarCanal(ev) {
  ev.preventDefault();
  const dados = {
    nome: $('canal-nome').value.trim(),
    numero_whatsapp: $('canal-numero').value.trim(),
    phone_number_id_meta: $('canal-phone-id').value.replace(/\D/g, '') || null,
    waba_id_meta: $('canal-waba').value.replace(/\D/g, '') || null,
  };
  const { error } = await supabase.from('canais').insert(dados);
  if (error) return toast(error.code === '23505' ? 'Esse Phone number ID já está em outro canal.' : error.message, 'erro');
  $('form-canal').reset();
  toast('Canal criado. Configure o token para ele enviar mensagens.', 'sucesso', 4000);
  await carregarCadastros();
  await ctx.aoMudar();
}

// ---------------------------------------------------------------- privacidade (LGPD)
const ACOES_LGPD = {
  exportar_contato: 'Exportou os dados de um contato',
  anonimizar_contato: 'Anonimizou um contato',
  excluir_contato: 'Excluiu um contato',
  prazo_de_guarda: 'Prazo de guarda aplicado',
  opt_out: 'Contato deixou de receber mensagens programadas',
  opt_in: 'Contato voltou a receber mensagens programadas',
};

async function carregarPrivacidade() {
  const [emp, reg] = await Promise.all([
    supabase.from('empresas').select('retencao_dias').eq('id', ctx.perfil().empresa_id).maybeSingle(),
    supabase.from('registros_lgpd').select('acao, usuario_nome, detalhe, criado_em').order('criado_em', { ascending: false }).limit(100),
  ]);
  $('retencao-dias').value = emp.data?.retencao_dias ? String(emp.data.retencao_dias) : '';
  const lista = reg.data ?? [];
  $('lista-registros-lgpd').innerHTML = lista.length
    ? lista.map((r) => {
      const d = r.detalhe ?? {};
      const extra = r.acao === 'prazo_de_guarda' ? ` · ${d.atendimentos} atendimentos, ${d.mensagens} mensagens`
        : r.acao === 'anonimizar_contato' ? ` · ${d.mensagens ?? 0} mensagens`
          : r.acao === 'excluir_contato' && d.final_telefone ? ` · telefone final ${escaparHtml(d.final_telefone)}` : '';
      return `<div class="cad-linha text-xs"><span class="flex-1"><b>${ACOES_LGPD[r.acao] ?? escaparHtml(r.acao)}</b>${extra}</span>
        <span class="text-suave">${escaparHtml(r.usuario_nome ?? 'Automático')} · ${formatarDataHora(r.criado_em)}</span></div>`;
    }).join('')
    : '<p class="text-xs text-suave">Nenhuma ação registrada ainda.</p>';
}

async function salvarRetencao() {
  const valor = $('retencao-dias').value ? Number($('retencao-dias').value) : null;
  if (valor && !await confirmar(`Ativar o prazo de guarda de ${valor} dias?\n\nTodos os dias, o texto e os arquivos das conversas encerradas há mais de ${valor} dias serão apagados. O que já passou do prazo some na próxima madrugada e não pode ser recuperado.`, { ok: 'Ativar prazo', perigo: true })) return;
  if (!(await salvarEmpresa(ctx.perfil().empresa_id, { retencao_dias: valor }))) return;
  toast(valor ? 'Prazo de guarda ativado.' : 'Prazo de guarda desligado: as conversas ficam guardadas.', 'sucesso', 3000);
}
