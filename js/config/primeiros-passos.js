/**
 * config/primeiros-passos.js
 * Configurações → Primeiros passos (admin):
 *   • lista "sua empresa está X de 11 pronta", cada item com o atalho para a seção certa;
 *   • pacotes prontos (Hospital, Clínica) aplicados de uma vez;
 *   • backup: exportar as configurações num arquivo e importar de volta (ou em outra empresa).
 * Importar e aplicar pacote só ACRESCENTAM: nada que já existe com o mesmo nome é apagado ou trocado.
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, toast, confirmar, ic } from '../utils.js';
import { PACOTES } from './pacotes.js';

const $ = (id) => document.getElementById(id);
let ctx = null;
let pronto = false;

const contar = (tabela, filtro = (q) => q) => filtro(supabase.from(tabela).select('*', { count: 'exact', head: true })).then((r) => r.count ?? 0);

async function verificar() {
  const empresaId = ctx.perfil().empresa_id;
  const [emp, canais, tokens, modelos, feriados, equipes, membros, usuarios, convites, motivos, respostas, pausas] = await Promise.all([
    supabase.from('empresas').select('horario_inicio, saudacao_automatica, menu_ativo, inatividade_min, distribuicao_automatica, pausas_ativas').eq('id', empresaId).maybeSingle(),
    supabase.from('canais').select('id, phone_number_id_meta, status'),
    supabase.rpc('situacao_tokens_canais'),
    contar('modelos_mensagem', (q) => q.eq('status', 'APPROVED')),
    contar('feriados'),
    contar('departamentos'),
    contar('usuario_departamentos'),
    contar('usuarios', (q) => q.eq('ativo', true)),
    contar('convites', (q) => q.is('usado_em', null)),
    contar('motivos', (q) => q.eq('tipo', 'encerramento').eq('ativo', true)),
    contar('respostas_rapidas'),
    contar('motivos', (q) => q.eq('tipo', 'pausa').eq('ativo', true)),
  ]);
  const e = emp.data ?? {};
  const comToken = new Set((tokens.data ?? []).map((t) => t.canal_id));
  const canalOk = (canais.data ?? []).some((c) => c.status === 'ativo' && c.phone_number_id_meta && comToken.has(c.id));
  return [
    { ok: canalOk, titulo: 'Conectar o número do WhatsApp', texto: 'Canal ativo, com Phone number ID e token da Meta.', secao: 'canais' },
    { ok: modelos > 0, titulo: 'Ter modelos aprovados', texto: 'Para falar com quem está fora da janela de 24 h e para lembretes.', secao: 'modelos' },
    { ok: Boolean(e.horario_inicio), titulo: 'Definir o horário de atendimento', texto: 'Fora dele, o paciente recebe a mensagem automática.', secao: 'horarios' },
    { ok: feriados > 0, titulo: 'Cadastrar os feriados', texto: 'Nos feriados o atendimento fica fechado.', secao: 'feriados' },
    { ok: equipes > 0 && membros > 0, titulo: 'Criar as equipes e escolher os membros', texto: 'Cada equipe tem a sua fila (ex.: Agendamento, Exames).', secao: 'equipes' },
    { ok: usuarios > 1 || convites > 0, titulo: 'Convidar a equipe', texto: 'Cada pessoa recebe um link de acesso pessoal.', secao: 'equipe' },
    { ok: motivos > 0, titulo: 'Cadastrar os motivos de encerramento', texto: 'Com motivos, encerrar pede a tabulação (vai para os relatórios).', secao: 'motivos' },
    { ok: e.pausas_ativas === false || pausas > 0, titulo: 'Configurar as pausas', texto: 'Cadastre as pausas (ex.: Almoço) e a escala, ou desative a pausa se a empresa não usa.', secao: 'pausas' },
    { ok: respostas >= 3, titulo: 'Criar respostas rápidas', texto: 'Pelo menos 3 textos prontos para o "/" do chat.', secao: 'respostas' },
    { ok: Boolean(e.saudacao_automatica), titulo: 'Escrever a saudação automática', texto: 'Enviada quando alguém assume a conversa.', secao: 'saudacao' },
    { ok: Boolean(e.menu_ativo || e.inatividade_min || e.distribuicao_automatica), titulo: 'Ligar as automações', texto: 'Menu de boas-vindas, distribuição e encerramento por inatividade.', secao: 'automacoes' },
  ];
}

async function renderizar() {
  const itens = await verificar();
  const feitos = itens.filter((i) => i.ok).length;
  $('pp-progresso').innerHTML = `
    <div class="flex items-baseline justify-between gap-3"><b class="text-lg">${feitos === itens.length ? `${ic('check_circulo', 'ic-tom')}Tudo pronto!` : `Sua empresa está ${feitos} de ${itens.length} pronta`}</b>
      <small class="text-suave">${Math.round((feitos / itens.length) * 100)}%</small></div>
    <div class="pp-barra" role="progressbar" aria-valuemin="0" aria-valuemax="${itens.length}" aria-valuenow="${feitos}"><span style="width:${(feitos / itens.length) * 100}%"></span></div>`;
  $('pp-lista').innerHTML = itens.map((i) => `
    <li class="pp-item ${i.ok ? 'feito' : ''}">
      <span class="pp-marca" aria-hidden="true">${i.ok ? '✓' : ''}</span>
      <span class="flex-1 min-w-0"><b>${escaparHtml(i.titulo)}</b><small>${escaparHtml(i.texto)}</small></span>
      <button type="button" class="btn ${i.ok ? 'btn-secundario' : 'btn-primario'} btn-sm" data-ir-secao="${i.secao}">${i.ok ? 'Revisar' : 'Configurar'}</button>
      <span class="sr-only">${i.ok ? 'feito' : 'pendente'}</span>
    </li>`).join('');
  return feitos === itens.length;
}

const resumo = (n) => Object.entries(n).filter(([, v]) => v > 0).map(([k, v]) => `${v} ${k}`).join(', ') || 'nada novo (tudo já existia)';

async function aplicar(config, rotulo) {
  const { data, error } = await supabase.rpc('importar_configuracao', { p_config: config });
  if (error) return toast(error.message, 'erro', 6000);
  toast(`${rotulo}: ${resumo(data)}.`, 'sucesso', 7000);
  await ctx.aoMudar?.();
  await renderizar();
}

// ---------------------------------------------------------------- pacotes prontos (aplicar e remover)
const conteudo = (c) => [['equipes', 'equipes'], ['motivos', 'motivos e pausas'], ['respostas', 'respostas rápidas'],
  ['etiquetas', 'etiquetas'], ['variaveis', 'variáveis'], ['feriados', 'feriados'], ['menu', 'opções de menu']]
  .filter(([k]) => (c[k] ?? []).length).map(([k, r]) => `${c[k].length} ${r}`).join(', ');

/** Pacotes aplicados (registro do banco) e os aplicados antes do registro existir (detectados pelas respostas iguais). */
async function situacaoPacotes() {
  const [{ data: aplicados }, { data: respostas }] = await Promise.all([
    supabase.rpc('pacotes_aplicados'),
    supabase.from('respostas_rapidas').select('atalho, conteudo'),
  ]);
  const existentes = new Set((respostas ?? []).map((r) => `${r.atalho}\u0000${r.conteudo}`));
  return Object.fromEntries(Object.entries(PACOTES).map(([chave, p]) => {
    const reg = (aplicados ?? []).find((a) => a.chave === chave);
    if (reg) return [chave, { aplicado: true, em: reg.aplicado_em }];
    const iguais = (p.config.respostas ?? []).filter((r) => existentes.has(`${r.atalho}\u0000${r.conteudo}`)).length;
    return [chave, { aplicado: iguais >= 3, legado: iguais >= 3 }];
  }));
}

async function renderizarPacotes() {
  const sit = await situacaoPacotes().catch(() => ({}));
  $('pp-pacotes').innerHTML = Object.entries(PACOTES).map(([chave, p]) => {
    const st = sit[chave] ?? {};
    return `
      <div class="pp-pacote ${st.aplicado ? 'aplicado' : ''}">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1"><b>${escaparHtml(p.nome)}</b>
          ${st.aplicado ? `<span class="pp-selo">${ic('check')}${st.em ? `Aplicado em ${new Date(st.em).toLocaleDateString('pt-BR')}` : 'Aplicado'}</span>` : ''}</div>
        <small>${escaparHtml(p.descricao)}</small>
        ${st.aplicado
          ? `<button type="button" class="btn btn-secundario btn-sm text-red-500" data-remover-pacote="${chave}" data-legado="${st.legado ? '1' : ''}">Remover pacote</button>`
          : `<button type="button" class="btn btn-primario btn-sm" data-pacote="${chave}">Aplicar pacote</button>`}
      </div>`;
  }).join('');
}

async function cliquePacote(ev) {
  const aplicarB = ev.target.closest('[data-pacote]');
  const removerB = ev.target.closest('[data-remover-pacote]');
  if (aplicarB) {
    const chave = aplicarB.dataset.pacote;
    const p = PACOTES[chave];
    if (!await confirmar(`Aplicar o pacote "${p.nome}"?\n\nAcrescenta ${conteudo(p.config)}, além dos textos automáticos. `
      + 'O que já existe com o mesmo nome fica como está; os textos automáticos do pacote substituem os atuais. '
      + 'Se mudar de ideia, use "Remover pacote".', { ok: 'Aplicar pacote' })) return;
    aplicarB.disabled = true;
    const { data, error } = await supabase.rpc('aplicar_pacote', { p_chave: chave, p_nome: p.nome, p_config: p.config });
    if (error) { aplicarB.disabled = false; return toast(error.message, 'erro', 6000); }
    toast(`Pacote "${p.nome}" aplicado: ${resumo(data)}.`, 'sucesso', 7000);
  } else if (removerB) {
    const chave = removerB.dataset.removerPacote;
    const p = PACOTES[chave];
    if (!await confirmar(`Remover o pacote "${p.nome}"?\n\nApaga o que o pacote criou. Equipes e motivos já usados em atendimentos ficam (os motivos são `
      + 'desativados) para não perder o histórico dos relatórios. Os textos automáticos voltam ao que eram, exceto os que foram editados depois.',
      { ok: 'Remover pacote', perigo: true })) return;
    removerB.disabled = true;
    const { data, error } = await supabase.rpc('remover_pacote', { p_chave: chave, p_config: removerB.dataset.legado ? p.config : null });
    if (error) { removerB.disabled = false; return toast(error.message, 'erro', 6000); }
    const mantidos = data?.mantidos ? ` · ${data.mantidos} item(ns) mantido(s) por já terem uso` : '';
    const { mantidos: _m, ...removidos } = data ?? {};
    toast(`Pacote "${p.nome}" removido: ${resumo(removidos).replace('nada novo (tudo já existia)', 'nada a apagar')}${mantidos}.`, 'sucesso', 8000);
  } else return;
  await ctx.aoMudar?.();
  await renderizar();
  await renderizarPacotes();
}

async function exportar() {
  const { data, error } = await supabase.rpc('exportar_configuracao');
  if (error) return toast(error.message, 'erro');
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `ligazap-configuracao-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast('Arquivo de configuração baixado. Ele não leva contatos, conversas nem o token.', 'sucesso', 5000);
}

async function importar() {
  const arquivo = $('pp-arquivo').files?.[0];
  $('pp-arquivo').value = '';
  if (!arquivo) return;
  if (arquivo.size > 1024 * 1024) return toast('Arquivo grande demais para uma configuração (máximo 1 MB).', 'aviso');
  let config;
  try { config = JSON.parse(await arquivo.text()); } catch { return toast('O arquivo não é um JSON válido.', 'erro'); }
  const partes = ['equipes', 'motivos', 'respostas', 'etiquetas', 'variaveis', 'feriados', 'menu']
    .map((k) => `${(config[k] ?? []).length} ${k}`).join(', ');
  if (!await confirmar(`Importar "${arquivo.name}"?\n\nContém: ${partes}.\nSó acrescenta o que ainda não existe; os textos automáticos do arquivo substituem os atuais.`)) return;
  await aplicar(config, 'Configuração importada');
}

export async function carregar(opcoes) {
  ctx = opcoes;
  if (!pronto) {
    $('pp-pacotes').addEventListener('click', cliquePacote);
    $('pp-lista').addEventListener('click', (ev) => { const b = ev.target.closest('[data-ir-secao]'); if (b) ctx.irPara(b.dataset.irSecao); });
    $('btn-pp-exportar').addEventListener('click', exportar);
    $('btn-pp-importar').addEventListener('click', () => $('pp-arquivo').click());
    $('pp-arquivo').addEventListener('change', importar);
    pronto = true;
  }
  renderizarPacotes();
  return renderizar();
}

/** Para abrir as Configurações já nos Primeiros passos enquanto a empresa não está pronta. */
export async function empresaPronta(opcoes) {
  ctx = opcoes;
  try { return (await verificar()).every((i) => i.ok); } catch { return true; }
}
