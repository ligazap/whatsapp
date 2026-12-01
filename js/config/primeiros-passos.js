/**
 * config/primeiros-passos.js
 * Configurações → Primeiros passos (admin):
 *   • lista "sua empresa está X de 10 pronta", cada item com o atalho para a seção certa;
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
  const [emp, canais, tokens, modelos, feriados, equipes, membros, usuarios, convites, motivos, respostas] = await Promise.all([
    supabase.from('empresas').select('horario_inicio, saudacao_automatica, menu_ativo, inatividade_min, distribuicao_automatica').eq('id', empresaId).maybeSingle(),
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

async function aplicarPacote(ev) {
  const b = ev.target.closest('[data-pacote]');
  if (!b) return;
  const p = PACOTES[b.dataset.pacote];
  if (!await confirmar(`Aplicar o pacote "${p.nome}"?\n\nEle ACRESCENTA equipes, motivos, pausas, respostas, etiquetas, variáveis e o menu (se ainda não houver). `
    + 'O que já existe com o mesmo nome fica como está. Os textos automáticos do pacote substituem os atuais.')) return;
  await aplicar(p.config, `Pacote "${p.nome}" aplicado`);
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
    $('pp-pacotes').innerHTML = Object.entries(PACOTES).map(([chave, p]) => `
      <div class="pp-pacote"><b>${escaparHtml(p.nome)}</b><small>${escaparHtml(p.descricao)}</small>
        <button type="button" class="btn btn-secundario btn-sm mt-2" data-pacote="${chave}">Aplicar pacote</button></div>`).join('');
    $('pp-pacotes').addEventListener('click', aplicarPacote);
    $('pp-lista').addEventListener('click', (ev) => { const b = ev.target.closest('[data-ir-secao]'); if (b) ctx.irPara(b.dataset.irSecao); });
    $('btn-pp-exportar').addEventListener('click', exportar);
    $('btn-pp-importar').addEventListener('click', () => $('pp-arquivo').click());
    $('pp-arquivo').addEventListener('change', importar);
    pronto = true;
  }
  return renderizar();
}

/** Para abrir as Configurações já nos Primeiros passos enquanto a empresa não está pronta. */
export async function empresaPronta(opcoes) {
  ctx = opcoes;
  try { return (await verificar()).every((i) => i.ok); } catch { return true; }
}
