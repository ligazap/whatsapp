/**
 * config/agenda.js
 * Configurações → Agenda e assistente (administrador e gestor; ligar o assistente: só administrador):
 *   • assistente virtual (liga/desliga e regras; só administrador grava) e simulador de conversa;
 *   • privacidade (aceite da LGPD, CPF), triagem de emergência e base de conhecimento;
 *   • especialidades e exames, convênios, profissionais (convênios aceitos e grade semanal) e bloqueios.
 * Os cadastros gravam na hora (como os feriados). As regras ficam no banco (fn_assistente_passo).
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, toast, confirmar, perguntar, ic } from '../utils.js';
import { limpar } from './alteracoes.js';
import { aoClicar, salvarEmpresa } from './comum.js';

const $ = (id) => document.getElementById(id);
let ctx = null;
let pronto = false;
let d = { esp: [], conv: [], prof: [], pc: [], grade: [], bloq: [], con: [] };
let simEstado = null;

const DIAS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const hm = (t) => String(t ?? '').slice(0, 5);
const nome = (lista, id) => lista.find((x) => x.id === id)?.nome ?? '';
const ehAdmin = () => ctx.perfil()?.funcao === 'admin';

function erroAmigavel(error) {
  if (error?.code === '23503') return 'Está em uso (consultas ou profissionais). Desative em vez de apagar.';
  if (error?.code === '23505') return 'Já existe um cadastro com esse nome.';
  return error?.message ?? 'Não foi possível salvar.';
}

async function executar(promessa, ok) {
  const { error } = await promessa;
  if (error) { toast(erroAmigavel(error), 'erro'); return false; }
  if (ok) toast(ok, 'sucesso', 2000);
  await recarregar();
  return true;
}

async function recarregar() {
  const [esp, conv, prof, pc, grade, bloq, con] = await Promise.all([
    supabase.from('especialidades').select('id, nome, orientacoes, ativo, tipo, sinonimos').order('nome'),
    supabase.from('convenios').select('id, nome, ativo').order('nome'),
    supabase.from('profissionais').select('id, nome, registro, especialidade_id, ativo, externo_id').order('nome'),
    supabase.from('profissional_convenios').select('profissional_id, convenio_id'),
    supabase.from('agenda_grade').select('id, profissional_id, dia_semana, hora_inicio, hora_fim, duracao_min, origem').order('dia_semana').order('hora_inicio'),
    supabase.from('agenda_bloqueios').select('id, profissional_id, inicio, fim, motivo').gte('fim', new Date().toISOString()).order('inicio'),
    supabase.from('assistente_conhecimento').select('id, titulo, palavras, resposta, ativo').order('titulo'),
  ]);
  const erro = [esp, conv, prof, pc, grade, bloq, con].find((r) => r.error)?.error;
  if (erro) return toast(erro.message, 'erro');
  d = { esp: esp.data, conv: conv.data, prof: prof.data, pc: pc.data, grade: grade.data, bloq: bloq.data, con: con.data };
  renderizar();
}

// ---------------------------------------------------------------------------
// Cadastros
// ---------------------------------------------------------------------------
function renderizar() {
  $('lista-especialidades').innerHTML = d.esp.length ? d.esp.map((e) => `
    <div class="cad-linha flex-wrap ${e.ativo ? '' : 'opacity-60'}" data-esp="${e.id}">
      <span class="flex-1 min-w-0 text-sm"><b class="block truncate">${e.tipo === 'exame' ? '<span class="selo-exame">Exame</span> ' : ''}${escaparHtml(e.nome)}</b>
        <small class="text-suave line-clamp-2">${e.orientacoes ? escaparHtml(e.orientacoes) : 'Sem orientações'}</small>
        ${e.sinonimos ? `<small class="block text-suave truncate">Sinônimos: ${escaparHtml(e.sinonimos)}</small>` : ''}</span>
      <div class="w-full flex flex-wrap justify-end items-center gap-1.5">
      <button type="button" class="btn btn-secundario btn-xs" data-esp-acao="orientacoes">${e.tipo === 'exame' ? 'Preparo' : 'Orientações'}</button>
      <button type="button" class="btn btn-secundario btn-xs" data-esp-acao="sinonimos">Sinônimos</button>
      <button type="button" class="btn btn-secundario btn-xs" data-esp-acao="ativo">${e.ativo ? 'Desativar' : 'Ativar'}</button>
      <button type="button" class="btn-icone" data-esp-acao="apagar" title="Apagar" aria-label="Apagar ${escaparHtml(e.nome)}">✕</button>
      </div>
    </div>`).join('') : '<p class="text-sm text-suave">Nenhuma especialidade.</p>';

  $('lista-conhecimento').innerHTML = d.con.length ? d.con.map((c) => `
    <div class="cad-linha flex-wrap ${c.ativo ? '' : 'opacity-60'}" data-con="${c.id}">
      <span class="flex-1 min-w-0 text-sm"><b class="block truncate">${escaparHtml(c.titulo)}</b>
        <small class="text-suave line-clamp-2">${escaparHtml(c.resposta)}</small>
        ${c.palavras ? `<small class="block text-suave truncate">Palavras-chave: ${escaparHtml(c.palavras)}</small>` : ''}</span>
      <div class="w-full flex flex-wrap justify-end items-center gap-1.5">
      <button type="button" class="btn btn-secundario btn-xs" data-con-acao="editar">Editar</button>
      <button type="button" class="btn btn-secundario btn-xs" data-con-acao="ativo">${c.ativo ? 'Desativar' : 'Ativar'}</button>
      <button type="button" class="btn-icone" data-con-acao="apagar" title="Apagar" aria-label="Apagar ${escaparHtml(c.titulo)}">✕</button>
      </div>
    </div>`).join('') : '<p class="text-sm text-suave">Nenhuma resposta cadastrada: a opção "Informações" não aparece no menu.</p>';

  $('lista-convenios').innerHTML = d.conv.length ? d.conv.map((c) => `
    <div class="cad-linha ${c.ativo ? '' : 'opacity-60'}" data-conv="${c.id}">
      <b class="flex-1 min-w-0 truncate text-sm">${escaparHtml(c.nome)}</b>
      <button type="button" class="btn btn-secundario btn-xs" data-conv-acao="ativo">${c.ativo ? 'Desativar' : 'Ativar'}</button>
      <button type="button" class="btn-icone" data-conv-acao="apagar" title="Apagar" aria-label="Apagar ${escaparHtml(c.nome)}">✕</button>
    </div>`).join('') : '<p class="text-sm text-suave">Nenhum convênio: o assistente não pergunta o convênio.</p>';

  const espAtivas = d.esp.filter((e) => e.ativo);
  const espSel = $('prof-esp').value;
  $('prof-esp').innerHTML = espAtivas.length
    ? espAtivas.map((e) => `<option value="${e.id}">${escaparHtml(e.nome)}</option>`).join('')
    : '<option value="">Cadastre uma especialidade</option>';
  if (espAtivas.some((e) => e.id === espSel)) $('prof-esp').value = espSel;

  $('lista-profissionais').innerHTML = d.prof.length ? d.prof.map(cartaoProfissional).join('')
    : '<p class="text-sm text-suave">Nenhum profissional. Adicione acima e depois monte a grade de horários.</p>';

  $('bloq-prof').innerHTML = `<option value="">Todos os profissionais</option>${d.prof
    .map((p) => `<option value="${p.id}">${escaparHtml(p.nome)}</option>`).join('')}`;
  $('lista-bloqueios').innerHTML = d.bloq.length ? d.bloq.map((b) => `
    <div class="cad-linha" data-bloq="${b.id}">
      <span class="flex-1 min-w-0 text-sm"><b>${escaparHtml(b.motivo || 'Bloqueio')}</b> · ${escaparHtml(b.profissional_id ? nome(d.prof, b.profissional_id) : 'todos')}
        <small class="block text-suave">${new Date(b.inicio).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })} até ${new Date(b.fim).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</small></span>
      <button type="button" class="btn-icone" data-bloq-apagar title="Apagar bloqueio">✕</button>
    </div>`).join('') : '<p class="text-sm text-suave">Nenhum bloqueio em vigor ou futuro.</p>';
}

function cartaoProfissional(p) {
  const grade = d.grade.filter((g) => g.profissional_id === p.id);
  // Grade do sistema do hospital: a do profissional veio de lá, ou ele é da integração e a empresa recebe a grade de lá
  const externa = grade.some((g) => g.origem === 'integracao') || (Boolean(p.externo_id) && d.grade.some((g) => g.origem === 'integracao'));
  const aceitos = new Set(d.pc.filter((x) => x.profissional_id === p.id).map((x) => x.convenio_id));
  return `<article class="prof-cartao ${p.ativo ? '' : 'opacity-70'}" data-prof="${p.id}">
    <div class="flex flex-wrap items-end gap-2">
      <div class="flex-1 min-w-[12rem]"><label class="rotulo">Nome</label><input class="campo campo-sm" data-prof-campo="nome" maxlength="120" value="${escaparHtml(p.nome)}" data-nao-altera /></div>
      <div><label class="rotulo">Registro</label><input class="campo campo-sm" data-prof-campo="registro" maxlength="40" value="${escaparHtml(p.registro ?? '')}" data-nao-altera /></div>
      <div><label class="rotulo">Especialidade</label><select class="campo campo-sm" data-prof-campo="especialidade_id" data-nao-altera>${d.esp
        .map((e) => `<option value="${e.id}" ${e.id === p.especialidade_id ? 'selected' : ''}>${escaparHtml(e.nome)}</option>`).join('')}</select></div>
      <label class="flex items-center gap-1.5 text-sm pb-1.5"><input type="checkbox" class="w-4 h-4" data-prof-campo="ativo" ${p.ativo ? 'checked' : ''} data-nao-altera /> Ativo</label>
      <button type="button" class="btn-icone mb-0.5" data-prof-apagar title="Apagar profissional">✕</button>
    </div>
    ${d.conv.length ? `<div class="mt-2"><span class="rotulo">Convênios que atende <span class="font-normal">(nenhum marcado = todos)</span></span>
      <div class="flex flex-wrap gap-1.5">${d.conv.map((c) => `<label class="chip-check"><input type="checkbox" data-prof-conv="${c.id}" ${aceitos.has(c.id) ? 'checked' : ''} data-nao-altera />${escaparHtml(c.nome)}</label>`).join('')}</div></div>` : ''}
    <div class="mt-2">
      <span class="rotulo">Grade semanal</span>
      ${externa ? gradeExterna(grade) : grade.length ? `<div class="grade-linhas">${grade.map((g) => `
        <div class="grade-linha" data-grade="${g.id}">
          <select class="campo campo-sm" data-grade-campo="dia_semana" aria-label="Dia" data-nao-altera>${DIAS.map((n, i) => `<option value="${i}" ${i === g.dia_semana ? 'selected' : ''}>${n}</option>`).join('')}</select>
          <input type="time" class="campo campo-sm" data-grade-campo="hora_inicio" value="${hm(g.hora_inicio)}" aria-label="Início" data-nao-altera />
          <span class="text-suave text-xs">às</span>
          <input type="time" class="campo campo-sm" data-grade-campo="hora_fim" value="${hm(g.hora_fim)}" aria-label="Fim" data-nao-altera />
          <input type="number" min="5" max="240" step="5" class="campo campo-sm w-20" data-grade-campo="duracao_min" value="${g.duracao_min}" aria-label="Minutos por consulta" title="Minutos por consulta" data-nao-altera />
          <span class="text-suave text-xs">min</span>
          <button type="button" class="btn-icone" data-grade-apagar title="Tirar este horário">✕</button>
        </div>`).join('')}</div>` : '<p class="text-xs text-suave">Sem horários: este profissional não aparece para agendar.</p>'}
      ${externa ? '' : `<div class="grade-linha grade-nova">
        <select class="campo campo-sm" data-nova="dia" aria-label="Dia" data-nao-altera><option value="uteis">Seg a sex</option>${DIAS.map((n, i) => `<option value="${i}">${n}</option>`).join('')}</select>
        <input type="time" class="campo campo-sm" data-nova="inicio" value="08:00" aria-label="Início" data-nao-altera />
        <span class="text-suave text-xs">às</span>
        <input type="time" class="campo campo-sm" data-nova="fim" value="12:00" aria-label="Fim" data-nao-altera />
        <input type="number" min="5" max="240" step="5" class="campo campo-sm w-20" data-nova="duracao" value="30" aria-label="Minutos por consulta" data-nao-altera />
        <span class="text-suave text-xs">min</span>
        <button type="button" class="btn btn-secundario btn-xs" data-grade-adicionar>Adicionar horário</button>
      </div>`}
    </div>
  </article>`;
}

/** Grade que vem do sistema do hospital (integração): só leitura, alterada lá. */
function gradeExterna(grade) {
  return `<p class="text-xs text-suave mb-1">Vem do sistema do hospital (Integração da agenda). Para mudar, altere lá.</p>
    ${grade.length ? `<ul class="text-sm">${grade.map((g) => `<li>${DIAS[g.dia_semana]} · ${hm(g.hora_inicio)} às ${hm(g.hora_fim)} · ${g.duracao_min} min</li>`).join('')}</ul>`
      : '<p class="text-xs text-suave">Sem horários lá: este profissional não aparece para agendar.</p>'}`;
}

async function cliqueCadastros(ev) {
  const esp = ev.target.closest('[data-esp-acao]');
  if (esp) {
    const id = esp.closest('[data-esp]').dataset.esp;
    const e = d.esp.find((x) => x.id === id);
    if (esp.dataset.espAcao === 'ativo') return executar(supabase.from('especialidades').update({ ativo: !e.ativo }).eq('id', id));
    if (esp.dataset.espAcao === 'orientacoes') {
      const exame = e.tipo === 'exame';
      const t = await perguntar(`${exame ? 'Preparo' : 'Orientações'} de ${e.nome}\n\nVão na mensagem de confirmação${exame ? ' e respondem quem pergunta o preparo do exame' : ' da consulta'}.`,
        { valor: e.orientacoes ?? '', max: 1000, placeholder: exame ? 'Ex.: Jejum de 8 horas.' : 'Ex.: Chegue 15 minutos antes.' });
      if (t !== null) return executar(supabase.from('especialidades').update({ orientacoes: t.trim() || null }).eq('id', id), 'Orientações salvas.');
      return;
    }
    if (esp.dataset.espAcao === 'sinonimos') {
      const t = await perguntar(`Sinônimos de ${e.nome}\n\nOutras palavras que o paciente usa, separadas por vírgula.`,
        { valor: e.sinonimos ?? '', max: 300, placeholder: 'Ex.: cardiologista, coração' });
      if (t !== null) return executar(supabase.from('especialidades').update({ sinonimos: t.trim() || null }).eq('id', id), 'Sinônimos salvos.');
      return;
    }
    if (await confirmar(`Apagar a especialidade ${e.nome}?`)) return executar(supabase.from('especialidades').delete().eq('id', id));
    return;
  }
  const con = ev.target.closest('[data-con-acao]');
  if (con) {
    const id = con.closest('[data-con]').dataset.con;
    const c = d.con.find((x) => x.id === id);
    if (con.dataset.conAcao === 'ativo') return executar(supabase.from('assistente_conhecimento').update({ ativo: !c.ativo }).eq('id', id));
    if (con.dataset.conAcao === 'editar') {
      const resposta = await perguntar(`Resposta: ${c.titulo}\n\nO texto que o paciente recebe.`, { valor: c.resposta, max: 1000 });
      if (resposta === null) return;
      if (!resposta.trim()) return toast('A resposta não pode ficar vazia.', 'aviso');
      const palavras = await perguntar(`Palavras-chave: ${c.titulo}\n\nSeparadas por vírgula.`, { valor: c.palavras ?? '', max: 300 });
      if (palavras === null) return;
      return executar(supabase.from('assistente_conhecimento').update({ resposta: resposta.trim(), palavras: palavras.trim() || null }).eq('id', id), 'Resposta salva.');
    }
    if (await confirmar(`Apagar a resposta ${c.titulo}?`)) return executar(supabase.from('assistente_conhecimento').delete().eq('id', id));
    return;
  }
  const conv = ev.target.closest('[data-conv-acao]');
  if (conv) {
    const id = conv.closest('[data-conv]').dataset.conv;
    const c = d.conv.find((x) => x.id === id);
    if (conv.dataset.convAcao === 'ativo') return executar(supabase.from('convenios').update({ ativo: !c.ativo }).eq('id', id));
    if (await confirmar(`Apagar o convênio ${c.nome}?`)) return executar(supabase.from('convenios').delete().eq('id', id));
    return;
  }
  const bloq = ev.target.closest('[data-bloq-apagar]');
  if (bloq) return executar(supabase.from('agenda_bloqueios').delete().eq('id', bloq.closest('[data-bloq]').dataset.bloq), 'Bloqueio apagado.');

  const cartao = ev.target.closest('[data-prof]');
  if (!cartao) return;
  const profId = cartao.dataset.prof;
  if (ev.target.closest('[data-prof-apagar]')) {
    if (await confirmar(`Apagar ${nome(d.prof, profId)}?\n\nA grade de horários também é apagada. Se já houver consultas, desative em vez de apagar.`)) {
      executar(supabase.from('profissionais').delete().eq('id', profId));
    }
    return;
  }
  const apagarGrade = ev.target.closest('[data-grade-apagar]');
  if (apagarGrade) return executar(supabase.from('agenda_grade').delete().eq('id', apagarGrade.closest('[data-grade]').dataset.grade));
  if (ev.target.closest('[data-grade-adicionar]')) {
    const v = (k) => cartao.querySelector(`[data-nova="${k}"]`).value;
    if (!v('inicio') || !v('fim') || v('fim') <= v('inicio')) return toast('O fim precisa ser depois do início.', 'aviso');
    const dias = v('dia') === 'uteis' ? [1, 2, 3, 4, 5] : [Number(v('dia'))];
    executar(supabase.from('agenda_grade').insert(dias.map((dia) => ({
      profissional_id: profId, dia_semana: dia, hora_inicio: v('inicio'), hora_fim: v('fim'), duracao_min: Number(v('duracao')) || 30,
    }))), 'Horário adicionado.');
  }
}

async function mudancaCadastros(ev) {
  const cartao = ev.target.closest('[data-prof]');
  if (!cartao) return;
  const profId = cartao.dataset.prof;
  const campo = ev.target.dataset.profCampo;
  if (campo) {
    const valor = campo === 'ativo' ? ev.target.checked : (ev.target.value.trim() || (campo === 'registro' ? null : ev.target.value));
    if (campo === 'nome' && !String(valor).trim()) return toast('O nome não pode ficar vazio.', 'aviso');
    return executar(supabase.from('profissionais').update({ [campo]: valor }).eq('id', profId), 'Salvo.');
  }
  const conv = ev.target.dataset.profConv;
  if (conv) {
    return executar(ev.target.checked
      ? supabase.from('profissional_convenios').insert({ profissional_id: profId, convenio_id: conv })
      : supabase.from('profissional_convenios').delete().eq('profissional_id', profId).eq('convenio_id', conv));
  }
  const gradeCampo = ev.target.dataset.gradeCampo;
  if (gradeCampo) {
    const linha = ev.target.closest('[data-grade]');
    const val = gradeCampo === 'dia_semana' || gradeCampo === 'duracao_min' ? Number(ev.target.value) : ev.target.value;
    return executar(supabase.from('agenda_grade').update({ [gradeCampo]: val }).eq('id', linha.dataset.grade), 'Salvo.');
  }
}

// ---------------------------------------------------------------------------
// Assistente e simulador
// ---------------------------------------------------------------------------
async function carregarAssistente() {
  const { data, error } = await supabase.from('empresas')
    .select('assistente_ativo, assistente_nome, assistente_saudacao, assistente_dias, assistente_antecedencia_h, assistente_cancelar_h, assistente_espera_min, assistente_departamento_id, '
      + 'assistente_lgpd, assistente_privacidade_url, assistente_exigir_cpf, assistente_emergencia, assistente_urgente_departamento_id, '
      + 'assistente_modo, assistente_pedido_sem_horario, botoes_interativos, lembrete_ativo, lembrete_hora, lembrete_modelo_id, lembrete_variaveis')
    .eq('id', ctx.perfil().empresa_id).maybeSingle();
  if (error) return toast(error.message, 'erro');
  const e = data ?? {};
  $('ass-ativo').checked = Boolean(e.assistente_ativo);
  $('ass-nome').value = e.assistente_nome ?? '';
  $('ass-saudacao').value = e.assistente_saudacao ?? '';
  $('ass-dias').value = e.assistente_dias ?? 30;
  $('ass-antecedencia').value = e.assistente_antecedencia_h ?? 2;
  $('ass-cancelar').value = e.assistente_cancelar_h ?? 2;
  $('ass-espera').value = e.assistente_espera_min ?? 30;
  $('ass-equipe').innerHTML = `<option value="">Fila geral (ou menu de boas-vindas)</option>${ctx.departamentos()
    .map((x) => `<option value="${x.id}">${escaparHtml(x.nome)}</option>`).join('')}`;
  $('ass-equipe').value = e.assistente_departamento_id ?? '';
  $('ass-urgente').innerHTML = `<option value="">A mesma que recebe quem pede atendente</option>${ctx.departamentos()
    .map((x) => `<option value="${x.id}">${escaparHtml(x.nome)}</option>`).join('')}`;
  $('ass-urgente').value = e.assistente_urgente_departamento_id ?? '';
  $('ass-lgpd').checked = e.assistente_lgpd ?? true;
  $('ass-privacidade').value = e.assistente_privacidade_url ?? '';
  $('ass-cpf').checked = Boolean(e.assistente_exigir_cpf);
  $('ass-emergencia').value = e.assistente_emergencia ?? '';
  $('ass-botoes').checked = e.botoes_interativos ?? true;
  $('ass-modo').value = e.assistente_modo ?? 'agenda';
  $('ass-pedido-sem-horario').checked = e.assistente_pedido_sem_horario ?? true;
  await carregarLembrete(e);
  const admin = ehAdmin();
  $('ass-so-admin').classList.toggle('hidden', admin);
  document.querySelectorAll('[data-painel-config="agenda"] [data-salvavel] input, [data-painel-config="agenda"] [data-salvavel] textarea, [data-painel-config="agenda"] [data-salvavel] select')
    .forEach((el) => { el.disabled = !admin; });
  $('btn-salvar-assistente').disabled = !admin;
}

async function salvarAssistente() {
  const n = (id, min, max) => { const v = Number($(id).value); return v >= min && v <= max ? v : null; };
  const dados = {
    assistente_ativo: $('ass-ativo').checked,
    assistente_nome: $('ass-nome').value.trim(),
    assistente_saudacao: $('ass-saudacao').value.trim(),
    assistente_dias: n('ass-dias', 1, 180), assistente_antecedencia_h: n('ass-antecedencia', 0, 168),
    assistente_cancelar_h: n('ass-cancelar', 0, 168), assistente_espera_min: n('ass-espera', 5, 1440),
    assistente_departamento_id: $('ass-equipe').value || null,
    assistente_lgpd: $('ass-lgpd').checked,
    assistente_privacidade_url: $('ass-privacidade').value.trim() || null,
    assistente_exigir_cpf: $('ass-cpf').checked,
    assistente_emergencia: $('ass-emergencia').value.trim() || null,
    assistente_urgente_departamento_id: $('ass-urgente').value || null,
    botoes_interativos: $('ass-botoes').checked,
    assistente_modo: $('ass-modo').value === 'solicitacao' ? 'solicitacao' : 'agenda',
    assistente_pedido_sem_horario: $('ass-pedido-sem-horario').checked,
  };
  if (!dados.assistente_nome || !dados.assistente_saudacao) return toast('Preencha o nome do assistente e a saudação.', 'aviso');
  if (dados.assistente_privacidade_url && !/^https:\/\/\S+$/.test(dados.assistente_privacidade_url)) {
    return toast('O link da política de privacidade precisa começar com https://', 'aviso');
  }
  if (['assistente_dias', 'assistente_antecedencia_h', 'assistente_cancelar_h', 'assistente_espera_min'].some((k) => dados[k] === null)) {
    return toast('Confira os números: dias (1 a 180), horas (0 a 168) e minutos (5 a 1440).', 'aviso');
  }
  if (dados.assistente_ativo && dados.assistente_modo === 'agenda' && !d.grade.length) {
    if (!(await confirmar('Ligar sem agenda montada?\n\nNenhum profissional tem horários. O assistente vai passar todos os pedidos de agendamento para a equipe.', { ok: 'Ligar mesmo assim' }))) return;
  }
  if (!(await salvarEmpresa(ctx.perfil().empresa_id, dados))) return;
  limpar('agenda');
  toast(dados.assistente_ativo ? 'Assistente ligado. Ele atende as conversas novas.' : 'Assistente salvo (desligado).', 'sucesso');
}

const formatarWhats = (texto) => escaparHtml(texto).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/(^|\s)_([^_\n]+)_/g, '$1<i>$2</i>');

function balaoSim(texto, lado, interativo = null) {
  const div = document.createElement('div');
  div.className = `sim-balao sim-${lado}`;
  // *negrito* e _itálico_ como no WhatsApp; o texto é escapado antes
  div.innerHTML = formatarWhats(interativo ? interativo.corpo : texto);
  if (interativo) {
    // Como o paciente vê: botões (até 3) ou "Ver opções" com a lista. Clicar responde com o número da opção.
    const opcoes = interativo.opcoes.map((o) => `<button type="button" class="sim-opcao" data-sim-opcao="${Number(o.n)}">
      <b>${escaparHtml(o.titulo)}</b>${o.descricao ? `<small>${escaparHtml(o.descricao)}</small>` : ''}</button>`).join('');
    div.insertAdjacentHTML('beforeend', interativo.tipo === 'botoes'
      ? `<div class="sim-botoes">${opcoes}</div>`
      : `<details class="sim-lista"><summary>${ic('lista')} Ver opções</summary><div>${opcoes}</div></details>`);
  }
  $('sim-mensagens').appendChild(div);
  $('sim-mensagens').scrollTop = $('sim-mensagens').scrollHeight;
}

async function enviarSim(ev, textoBotao = null, numero = null) {
  ev?.preventDefault();
  const texto = textoBotao ?? $('sim-texto').value.trim();
  if (!texto) return;
  if (!textoBotao) $('sim-texto').value = '';
  balaoSim(texto, 'paciente');
  const { data, error } = await supabase.rpc('simular_assistente', { p_estado: simEstado, p_texto: numero ?? texto });
  if (error) return toast(error.message, 'erro');
  // Com botões, o WhatsApp mostra uma mensagem só (as respostas vão juntas, como no envio de verdade)
  if (data.interativo) balaoSim('', 'robo', data.interativo);
  else (data.respostas ?? []).forEach((r) => balaoSim(r, 'robo'));
  if (data.acao === 'continuar') simEstado = data.estado;
  else {
    simEstado = null;
    balaoSim(data.acao === 'transferir' ? 'A conversa iria para a equipe (fila).' : 'Conversa concluída: o atendimento seria encerrado.', 'sistema');
  }
}

function recomecarSim() {
  simEstado = null;
  $('sim-mensagens').innerHTML = '';
  balaoSim('Escreva como se fosse o paciente. Ex.: "oi" ou "quero marcar uma consulta".', 'sistema');
}

// ---------------------------------------------------------------------------
// Lembrete na véspera
// ---------------------------------------------------------------------------
const VARIAVEIS_LEMBRETE = [
  ['nome', 'Primeiro nome do paciente'], ['paciente', 'Nome completo do paciente'], ['especialidade', 'Especialidade ou exame'],
  ['profissional', 'Profissional'], ['data', 'Data (10/12)'], ['dia_semana', 'Dia da semana'], ['hora', 'Hora (14:30)'],
  ['data_completa', 'Data e hora por extenso'], ['codigo', 'Código da consulta'], ['empresa', 'Nome da empresa'],
];
const MODELO_PRONTO = {
  nome: 'lembrete_vespera',
  corpo: 'Olá, {{1}}! Passando para lembrar do seu atendimento de {{2}} amanhã, {{3}}, às {{4}}, com {{5}}. Você confirma a presença?',
  exemplos: ['Maria', 'Cardiologia', '10/12', '14:30', 'Dra. Ana Costa'],
  variaveis: ['nome', 'especialidade', 'data', 'hora', 'profissional'],
  botoes: ['Confirmar', 'Remarcar', 'Cancelar'],
};
let modelosLembrete = [];
let variaveisLembrete = [];

const botoesRapidos = (m) => (m?.componentes ?? []).filter((c) => c.type === 'BUTTONS')
  .flatMap((c) => c.buttons ?? []).filter((b) => b.type === 'QUICK_REPLY').map((b) => b.text);

async function carregarLembrete(e) {
  const { data } = await supabase.from('modelos_mensagem')
    .select('id, nome, idioma, status, suportado, qtd_parametros, corpo, componentes').eq('status', 'APPROVED').eq('suportado', true).order('nome');
  modelosLembrete = data ?? [];
  $('lem-ativo').checked = Boolean(e.lembrete_ativo);
  $('lem-hora').value = String(e.lembrete_hora ?? '10:00').slice(0, 5);
  variaveisLembrete = [...(e.lembrete_variaveis ?? MODELO_PRONTO.variaveis)];
  $('lem-modelo').innerHTML = `<option value="">${modelosLembrete.length ? 'Escolha o modelo' : 'Nenhum modelo aprovado ainda'}</option>${modelosLembrete
    .map((m) => `<option value="${m.id}">${escaparHtml(m.nome)} (${escaparHtml(m.idioma)})</option>`).join('')}`;
  $('lem-modelo').value = modelosLembrete.some((m) => m.id === e.lembrete_modelo_id) ? e.lembrete_modelo_id : '';
  renderizarVariaveisLembrete();
  const admin = ehAdmin();
  ['lem-ativo', 'lem-hora', 'lem-modelo', 'lem-criar-modelo', 'btn-salvar-lembrete'].forEach((id) => { $(id).disabled = !admin; });
}

function renderizarVariaveisLembrete() {
  const m = modelosLembrete.find((x) => x.id === $('lem-modelo').value);
  if (!m) {
    $('lem-variaveis').innerHTML = '';
    $('lem-botoes-info').textContent = 'Use o botão abaixo para pedir à Meta um modelo pronto com os três botões.';
    return;
  }
  $('lem-variaveis').innerHTML = `<p class="text-sm text-suave whitespace-pre-line">${escaparHtml(m.corpo ?? '')}</p>${Array.from({ length: m.qtd_parametros }, (_, i) => `
    <div class="flex items-center gap-2 text-sm"><b class="w-10 shrink-0">{{${i + 1}}}</b>
      <select class="campo campo-sm" data-lem-var="${i}" aria-label="Valor de {{${i + 1}}}">${VARIAVEIS_LEMBRETE
        .map(([k, rotulo]) => `<option value="${k}" ${k === (variaveisLembrete[i] ?? 'nome') ? 'selected' : ''}>${rotulo}</option>`).join('')}</select></div>`).join('')}`;
  const botoes = botoesRapidos(m);
  const reconhecidos = botoes.filter((t) => /confirm|sim|vou|remarc|reagend|cancel|desmarc/i.test(t.normalize('NFD').replace(/[\u0300-\u036f]/g, '')));
  $('lem-botoes-info').textContent = botoes.length
    ? `Botões do modelo: ${botoes.join(' · ')}.${reconhecidos.length < botoes.length ? ' Botões sem "confirmar", "remarcar" ou "cancelar" no texto chegam como mensagem comum.' : ''}`
    : 'Este modelo não tem botões de resposta rápida: o paciente precisará responder por texto.';
}

async function salvarLembrete() {
  const m = modelosLembrete.find((x) => x.id === $('lem-modelo').value);
  if ($('lem-ativo').checked && !m) return toast('Escolha um modelo aprovado para ligar o lembrete.', 'aviso');
  if (!$('lem-hora').value) return toast('Escolha o horário de envio.', 'aviso');
  const variaveis = m ? Array.from({ length: m.qtd_parametros }, (_, i) => document.querySelector(`[data-lem-var="${i}"]`)?.value ?? 'nome') : variaveisLembrete;
  const ok = await salvarEmpresa(ctx.perfil().empresa_id, {
    lembrete_ativo: $('lem-ativo').checked, lembrete_hora: $('lem-hora').value, lembrete_modelo_id: m?.id ?? null, lembrete_variaveis: variaveis,
  });
  if (!ok) return;
  variaveisLembrete = variaveis;
  limpar('agenda');
  toast($('lem-ativo').checked ? `Lembrete ligado: sai todo dia às ${$('lem-hora').value} para as consultas do dia seguinte.` : 'Lembrete salvo (desligado).', 'sucesso');
}

async function criarModeloLembrete() {
  const { data: canais } = await supabase.from('canais').select('id, nome, waba_id_meta').neq('status', 'inativo').order('nome');
  const canal = (canais ?? []).find((c) => c.waba_id_meta);
  if (!canal) return toast('Cadastre um canal com o ID da conta do WhatsApp (WABA) em Configurações → Canais.', 'aviso');
  if (!(await confirmar(`Pedir o modelo "${MODELO_PRONTO.nome}" à Meta?\n\nCanal ${canal.nome}. Texto: "${MODELO_PRONTO.corpo}" com os botões Confirmar, Remarcar e Cancelar. A Meta costuma analisar em minutos ou poucas horas.`, { ok: 'Pedir à Meta' }))) return;
  const { error } = await supabase.rpc('pedir_modelo', {
    p_canal_id: canal.id, p_nome: MODELO_PRONTO.nome, p_categoria: 'UTILITY', p_corpo: MODELO_PRONTO.corpo,
    p_exemplos: MODELO_PRONTO.exemplos, p_idioma: 'pt_BR', p_botoes: MODELO_PRONTO.botoes,
  });
  if (error) return toast(error.message, 'erro');
  variaveisLembrete = [...MODELO_PRONTO.variaveis];
  toast('Modelo enviado para análise da Meta. Quando for aprovado, escolha-o aqui e ligue o lembrete.', 'sucesso', 6000);
}

// ---------------------------------------------------------------------------
export async function carregar(opcoesCtx) {
  ctx = opcoesCtx;
  if (!pronto) {
    pronto = true;
    const painel = document.querySelector('[data-painel-config="agenda"]');
    painel.addEventListener('click', cliqueCadastros);
    painel.addEventListener('change', mudancaCadastros);
    aoClicar('btn-salvar-assistente', salvarAssistente);
    $('form-sim').addEventListener('submit', enviarSim);
    $('sim-recomecar').addEventListener('click', recomecarSim);
    $('sim-mensagens').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-sim-opcao]');
      if (b) enviarSim(null, b.querySelector('b').textContent, b.dataset.simOpcao);
    });
    $('lem-modelo').addEventListener('change', renderizarVariaveisLembrete);
    aoClicar('btn-salvar-lembrete', salvarLembrete);
    $('lem-criar-modelo').addEventListener('click', criarModeloLembrete);
    $('form-especialidade').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const tipo = $('esp-tipo').value;
      if (await executar(supabase.from('especialidades').insert({
        nome: $('esp-nome').value.trim(), tipo, orientacoes: $('esp-orientacoes').value.trim() || null, sinonimos: $('esp-sinonimos').value.trim() || null,
      }), tipo === 'exame' ? 'Exame adicionado.' : 'Especialidade adicionada.')) ev.target.reset();
    });
    $('form-conhecimento').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (await executar(supabase.from('assistente_conhecimento').insert({
        titulo: $('con-titulo').value.trim(), palavras: $('con-palavras').value.trim() || null, resposta: $('con-resposta').value.trim(),
      }), 'Resposta adicionada.')) ev.target.reset();
    });
    $('form-convenio').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (await executar(supabase.from('convenios').insert({ nome: $('conv-nome').value.trim() }), 'Convênio adicionado.')) ev.target.reset();
    });
    $('form-profissional').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!$('prof-esp').value) return toast('Cadastre uma especialidade antes.', 'aviso');
      if (await executar(supabase.from('profissionais').insert({
        nome: $('prof-nome').value.trim(), registro: $('prof-registro').value.trim() || null, especialidade_id: $('prof-esp').value,
      }), 'Profissional adicionado. Agora monte a grade de horários.')) { $('prof-nome').value = ''; $('prof-registro').value = ''; }
    });
    $('form-bloqueio').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const inicio = new Date($('bloq-inicio').value), fim = new Date($('bloq-fim').value);
      if (!(fim > inicio)) return toast('O fim precisa ser depois do início.', 'aviso');
      if (await executar(supabase.from('agenda_bloqueios').insert({
        profissional_id: $('bloq-prof').value || null, inicio: inicio.toISOString(), fim: fim.toISOString(), motivo: $('bloq-motivo').value.trim() || null,
      }), 'Bloqueio criado.')) ev.target.reset();
    });
  }
  recomecarSim();
  await Promise.all([carregarAssistente(), recarregar()]);
  limpar('agenda');
}
