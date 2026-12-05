/**
 * agenda.js
 * Módulo Agenda (barra lateral): consultas do dia por profissional, nova consulta com os horários
 * livres, remarcar, confirmar, marcar como realizada/falta e cancelar.
 * As consultas só mudam pelas RPCs do banco (marcar_consulta, remarcar_consulta, cancelar_consulta,
 * definir_status_consulta); o assistente virtual do WhatsApp usa as mesmas regras.
 * Pedidos (modo solicitação do assistente): a equipe encaixa o horário (atender_solicitacao) ou recusa
 * (recusar_solicitacao); o paciente é avisado na mesma conversa se a janela de 24 h estiver aberta.
 */
import { supabase } from './supabase-client.js';
import {
  escaparHtml, toast, abrirModal, fecharModal, perguntar, debounce, formatarTelefone, ic, hidratarIcones,
} from './utils.js';

/** CPF: mesmas regras do banco (privado.fn_cpf_valido); na tela aparece mascarado (***.456.789-**). */
function cpfValido(d) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
  const dig = (n) => { let s = 0; for (let i = 0; i < n; i++) s += Number(d[i]) * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
  return dig(9) === Number(d[9]) && dig(10) === Number(d[10]);
}
const mascararCpf = (d) => `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;

const $ = (id) => document.getElementById(id);
let ctx = null;
let pronto = false;
let dia = hojeIso();
let cad = { esp: [], prof: [], conv: [], temGrade: false };
let consultas = [];
let contatos = new Map();
let remarcando = null;       // consulta sendo remarcada (modal)
let slotEscolhido = null;    // { profissional_id, inicio }
let contatoEscolhido = null;
let atendimentoOrigem = null; // conversa de onde a consulta foi marcada (botão no chat)
let pedidos = [];
let vendoPedidos = false;
let atendendoPedido = null;   // pedido sendo atendido (modal)
const PERIODO = { manha: 'manhã', tarde: 'tarde', noite: 'noite' };

const STATUS = {
  agendada: { rotulo: 'Agendada', classe: 'st-agendada' },
  confirmada: { rotulo: 'Confirmada', classe: 'st-confirmada' },
  realizada: { rotulo: 'Realizada', classe: 'st-realizada' },
  faltou: { rotulo: 'Faltou', classe: 'st-faltou' },
  cancelada: { rotulo: 'Cancelada', classe: 'st-cancelada' },
};
const SEMANA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

function hojeIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const inicioDoDia = (iso) => new Date(`${iso}T00:00:00`);
function somarDias(iso, n) {
  const d = inicioDoDia(iso);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const hora = (t) => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const nomeDe = (lista, id) => lista.find((x) => x.id === id)?.nome ?? '';
function idade(nasc) {
  if (!nasc) return '';
  const n = new Date(`${nasc}T12:00:00`), h = new Date();
  let a = h.getFullYear() - n.getFullYear();
  if (h.getMonth() < n.getMonth() || (h.getMonth() === n.getMonth() && h.getDate() < n.getDate())) a -= 1;
  return `${a} anos`;
}

async function carregarCadastros() {
  const [esp, prof, conv, grade] = await Promise.all([
    supabase.from('especialidades').select('id, nome, ativo, tipo').order('nome'),
    supabase.from('profissionais').select('id, nome, registro, especialidade_id, ativo').order('nome'),
    supabase.from('convenios').select('id, nome, ativo').order('nome'),
    supabase.from('agenda_grade').select('id', { count: 'exact', head: true }),
  ]);
  const erro = esp.error ?? prof.error ?? conv.error;
  if (erro) throw erro;
  cad = { esp: esp.data ?? [], prof: prof.data ?? [], conv: conv.data ?? [], temGrade: (grade.count ?? 0) > 0 };
}

function preencherFiltros() {
  const espSel = $('agenda-filtro-esp').value;
  const profSel = $('agenda-filtro-prof').value;
  $('agenda-filtro-esp').innerHTML = `<option value="">Todas as especialidades</option>${cad.esp
    .map((e) => `<option value="${e.id}">${escaparHtml(e.nome)}</option>`).join('')}`;
  $('agenda-filtro-esp').value = cad.esp.some((e) => e.id === espSel) ? espSel : '';
  const esp = $('agenda-filtro-esp').value;
  $('agenda-filtro-prof').innerHTML = `<option value="">Todos os profissionais</option>${cad.prof
    .filter((p) => !esp || p.especialidade_id === esp)
    .map((p) => `<option value="${p.id}">${escaparHtml(p.nome)}</option>`).join('')}`;
  $('agenda-filtro-prof').value = [...$('agenda-filtro-prof').options].some((o) => o.value === profSel) ? profSel : '';
}

async function carregarDia() {
  const de = inicioDoDia(dia), ate = inicioDoDia(somarDias(dia, 1));
  const { data, error } = await supabase.from('consultas')
    .select('id, codigo, inicio, fim, status, paciente_nome, paciente_nascimento, paciente_cpf, para_outra_pessoa, lembrete_enviado_em, observacao, origem, profissional_id, especialidade_id, convenio_id, contato_id, cancelamento_motivo')
    .gte('inicio', de.toISOString()).lt('inicio', ate.toISOString()).order('inicio');
  if (error) return toast(error.message, 'erro');
  consultas = data ?? [];
  const ids = [...new Set(consultas.map((c) => c.contato_id).filter((id) => id && !contatos.has(id)))];
  if (ids.length) {
    const { data: cs } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone').in('id', ids);
    (cs ?? []).forEach((c) => contatos.set(c.id, c));
  }
  renderizar();
}

function renderizar() {
  if (vendoPedidos) return;
  const d = inicioDoDia(dia);
  $('agenda-dia').value = dia;
  const vazia = !cad.prof.length || !cad.temGrade;
  $('agenda-vazia').classList.toggle('hidden', !vazia || consultas.length > 0);
  $('agenda-ir-config').classList.toggle('hidden', !ctx.ehGestor());
  $('btn-nova-consulta').disabled = vazia;

  const esp = $('agenda-filtro-esp').value, prof = $('agenda-filtro-prof').value;
  const verCanceladas = $('agenda-ver-canceladas').checked;
  const visiveis = consultas.filter((c) => (!esp || c.especialidade_id === esp) && (!prof || c.profissional_id === prof));
  const ativas = visiveis.filter((c) => c.status !== 'cancelada');
  const conta = (s) => visiveis.filter((c) => c.status === s).length;
  $('agenda-resumo').innerHTML = `${SEMANA[d.getDay()]}, ${d.toLocaleDateString('pt-BR')} · <b>${ativas.length}</b> consulta(s)` +
    (conta('confirmada') ? ` · ${conta('confirmada')} confirmada(s)` : '') +
    (conta('cancelada') ? ` · ${conta('cancelada')} cancelada(s)` : '');

  const lista = visiveis.filter((c) => verCanceladas || c.status !== 'cancelada');
  if (!lista.length) {
    $('agenda-lista').innerHTML = vazia ? '' : `<p class="agenda-nada">Nenhuma consulta neste dia${esp || prof ? ' com estes filtros' : ''}.</p>`;
    return;
  }
  const grupos = new Map();
  for (const c of lista) {
    if (!grupos.has(c.profissional_id)) grupos.set(c.profissional_id, []);
    grupos.get(c.profissional_id).push(c);
  }
  $('agenda-lista').innerHTML = [...grupos.entries()]
    .sort((a, b) => nomeDe(cad.prof, a[0]).localeCompare(nomeDe(cad.prof, b[0])))
    .map(([profId, cs]) => {
      const p = cad.prof.find((x) => x.id === profId);
      return `<section class="agenda-grupo">
        <header><b>${escaparHtml(p?.nome ?? 'Profissional')}</b><small>${escaparHtml(nomeDe(cad.esp, p?.especialidade_id))}${p?.registro ? ` · ${escaparHtml(p.registro)}` : ''}</small>
          <span class="agenda-grupo-n">${cs.filter((c) => c.status !== 'cancelada').length}</span></header>
        ${cs.map(linhaConsulta).join('')}
      </section>`;
    }).join('');
  hidratarIcones($('agenda-lista'));
}

function linhaConsulta(c) {
  const st = STATUS[c.status] ?? STATUS.agendada;
  const contato = c.contato_id ? contatos.get(c.contato_id) : null;
  const futura = new Date(c.inicio) > new Date();
  const ativa = c.status === 'agendada' || c.status === 'confirmada';
  const botoes = [];
  if (c.status === 'agendada') botoes.push(['confirmada', 'Confirmar', 'check']);
  if (ativa && !futura) botoes.push(['realizada', 'Realizada', 'check_circulo'], ['faltou', 'Faltou', 'proibido']);
  if (ativa && futura) botoes.push(['remarcar', 'Remarcar', 'calendario']);
  if (ativa) botoes.push(['cancelar', 'Cancelar', 'fechar']);
  if (!ativa && c.status !== 'cancelada') botoes.push(['agendada', 'Desfazer', 'repetir']);
  return `<article class="consulta-linha ${st.classe}" data-consulta="${c.id}">
    <div class="consulta-hora"><b>${hora(c.inicio)}</b><small>${hora(c.fim)}</small></div>
    <div class="consulta-corpo">
      <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <b class="consulta-paciente">${escaparHtml(c.paciente_nome)}</b>
        ${c.paciente_nascimento ? `<small class="text-suave">${idade(c.paciente_nascimento)}</small>` : ''}
        <span class="consulta-status">${st.rotulo}</span>
        ${cad.esp.find((e) => e.id === c.especialidade_id)?.tipo === 'exame' ? '<span class="selo-exame">Exame</span>' : ''}
        ${c.lembrete_enviado_em ? `<span class="consulta-lembrete" title="Lembrete da véspera enviado em ${escaparHtml(new Date(c.lembrete_enviado_em).toLocaleString('pt-BR'))}">${ic('sino')} lembrete enviado</span>` : ''}
        ${c.para_outra_pessoa ? '<span class="consulta-origem" title="Marcada por outra pessoa (responsável ou familiar) pelo mesmo WhatsApp">para outra pessoa</span>' : ''}
        ${c.paciente_cpf ? `<button type="button" class="consulta-cpf" data-acao-consulta="cpf" title="Copiar o CPF completo">CPF ${escaparHtml(mascararCpf(c.paciente_cpf))} ${ic('copiar')}</button>` : ''}
        ${c.origem === 'assistente' ? `<span class="consulta-origem" title="Marcada pelo paciente no WhatsApp, com o assistente virtual">${ic('robo')} WhatsApp</span>` : ''}
      </div>
      <small class="text-suave">${escaparHtml(nomeDe(cad.esp, c.especialidade_id))}${c.convenio_id ? ` · ${escaparHtml(nomeDe(cad.conv, c.convenio_id))}` : ''} · código ${escaparHtml(c.codigo)}
        ${contato ? ` · <button type="button" class="link" data-acao-consulta="contato">${escaparHtml(formatarTelefone(contato.ddi, contato.numero_telefone))}</button>` : ''}</small>
      ${c.observacao ? `<small class="block">${escaparHtml(c.observacao)}</small>` : ''}
      ${c.status === 'cancelada' && c.cancelamento_motivo ? `<small class="block text-suave">Motivo: ${escaparHtml(c.cancelamento_motivo)}</small>` : ''}
    </div>
    <div class="consulta-acoes">${botoes.map(([acao, rotulo, icone]) =>
      `<button type="button" class="btn btn-secundario btn-xs" data-acao-consulta="${acao}" title="${rotulo}">${ic(icone)}<span>${rotulo}</span></button>`).join('')}</div>
  </article>`;
}

async function acaoConsulta(id, acao) {
  const c = consultas.find((x) => x.id === id);
  if (!c) return;
  if (acao === 'contato') return ctx.abrirContato?.(c.contato_id);
  if (acao === 'cpf') {
    try { await navigator.clipboard.writeText(c.paciente_cpf); toast('CPF copiado.', 'sucesso', 1800); }
    catch { toast('Não foi possível copiar.', 'aviso'); }
    return;
  }
  if (acao === 'remarcar') return abrirModalConsulta(c);
  if (acao === 'cancelar') {
    const motivo = await perguntar(`Cancelar a consulta?\n\n${c.paciente_nome} · ${inicioDoDia(dia).toLocaleDateString('pt-BR')} às ${hora(c.inicio)}. O horário volta a ficar livre.`,
      { placeholder: 'Motivo (opcional)', ok: 'Cancelar consulta', perigo: true, max: 200 });
    if (motivo === null) return;
    const { error } = await supabase.rpc('cancelar_consulta', { p_id: id, p_motivo: motivo.trim() || null });
    if (error) return toast(error.message, 'erro');
    toast('Consulta cancelada.', 'sucesso', 2500);
  } else {
    const { error } = await supabase.rpc('definir_status_consulta', { p_id: id, p_status: acao });
    if (error) return toast(error.message, 'erro');
  }
  carregarDia();
}

// ---------------------------------------------------------------------------
// Modal: nova consulta / remarcar
// ---------------------------------------------------------------------------
function opcoes(lista, vazio) {
  return `${vazio ? `<option value="">${vazio}</option>` : ''}${lista.map((x) => `<option value="${x.id}">${escaparHtml(x.nome)}</option>`).join('')}`;
}

function preencherProfissionais() {
  const esp = $('cons-esp').value;
  const atual = $('cons-prof').value;
  const lista = cad.prof.filter((p) => p.ativo && p.especialidade_id === esp);
  $('cons-prof').innerHTML = opcoes(lista, lista.length > 1 ? 'Qualquer profissional' : '');
  if (lista.some((p) => p.id === atual)) $('cons-prof').value = atual;
}

async function carregarHorarios() {
  slotEscolhido = null;
  const alvo = $('cons-horarios');
  if (!$('cons-esp').value || !$('cons-dia').value) { alvo.innerHTML = ''; return; }
  alvo.innerHTML = '<p class="text-xs text-suave">Buscando horários…</p>';
  const { data, error } = await supabase.rpc('agenda_horarios_livres', {
    p_especialidade_id: $('cons-esp').value, p_profissional_id: $('cons-prof').value || null,
    p_convenio_id: remarcando ? remarcando.convenio_id : ($('cons-conv').value || null), p_dia: $('cons-dia').value,
  });
  if (error) { alvo.innerHTML = ''; return toast(error.message, 'erro'); }
  const qualquer = !$('cons-prof').value;
  alvo.innerHTML = (data ?? []).length
    ? data.map((h, i) => `<button type="button" class="horario-opcao" data-horario="${i}">${hora(h.inicio)}${qualquer ? `<small>${escaparHtml(h.profissional)}</small>` : ''}</button>`).join('')
    : '<p class="text-xs text-suave">Nenhum horário livre neste dia. Tente outra data.</p>';
  alvo.horarios = data ?? [];
}

function mostrarContatoEscolhido() {
  const c = contatoEscolhido;
  $('cons-contato-escolhido').innerHTML = c
    ? `<div class="contato-escolhido"><b>${escaparHtml(c.nome)}</b> <small class="text-suave">${escaparHtml(formatarTelefone(c.ddi, c.numero_telefone))}</small>
        <button type="button" class="btn-icone" data-tirar-contato title="Tirar contato">✕</button></div>` : '';
  $('cons-busca-contato').classList.toggle('hidden', Boolean(c));
  if (c) { $('cons-busca-contato').value = ''; $('cons-contatos').innerHTML = ''; }
}

async function buscarContatos() {
  const termo = $('cons-busca-contato').value.trim();
  if (termo.length < 2) { $('cons-contatos').innerHTML = ''; return; }
  const digitos = termo.replace(/\D/g, '');
  const filtro = digitos.length >= 4 ? `numero_telefone.ilike.%${digitos}%` : `nome.ilike.%${termo.replace(/[%,()]/g, '')}%`;
  const { data } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone').or(filtro).is('anonimizado_em', null).order('nome').limit(6);
  $('cons-contatos').innerHTML = (data ?? []).map((c) => `
    <button type="button" class="resultado-contato" data-escolher-contato='${escaparHtml(JSON.stringify(c))}'>
      <b>${escaparHtml(c.nome)}</b> <small class="text-suave">${escaparHtml(formatarTelefone(c.ddi, c.numero_telefone))}</small>
    </button>`).join('') || '<p class="text-xs text-suave px-1">Nenhum contato encontrado.</p>';
}

/** consulta = remarcar essa consulta; preset = { contato } para marcar a partir de uma conversa. */
export async function abrirModalConsulta(consulta = null, preset = {}) {
  if (!cad.esp.length) await carregarCadastros().catch(() => {});
  remarcando = consulta;
  atendendoPedido = preset.pedido ?? null;
  contatoEscolhido = preset.contato ?? null;
  atendimentoOrigem = preset.atendimentoId ?? null;
  const ped = atendendoPedido;
  $('cons-pedido').classList.toggle('hidden', !ped);
  if (ped) {
    $('cons-pedido').innerHTML = `<b>${escaparHtml(ped.paciente_nome)}</b> · pedido ${escaparHtml(ped.codigo)}<br>
      <small>Preferência: ${escaparHtml(preferencia(ped))}${ped.convenio_id ? ` · ${escaparHtml(nomeDe(cad.conv, ped.convenio_id))}` : ''}${ped.profissional_id ? ` · ${escaparHtml(nomeDe(cad.prof, ped.profissional_id))}` : ''}</small>`;
  }
  $('titulo-consulta').textContent = ped ? 'Agendar pedido' : consulta ? 'Remarcar consulta' : 'Nova consulta';
  $('consulta-sub').textContent = consulta ? `${consulta.paciente_nome} · hoje marcada para ${new Date(consulta.inicio).toLocaleDateString('pt-BR')} às ${hora(consulta.inicio)}` : '';
  $('cons-salvar').textContent = ped ? 'Marcar e avisar o paciente' : consulta ? 'Remarcar' : 'Marcar consulta';
  const espFixa = consulta?.especialidade_id ?? ped?.especialidade_id;
  $('cons-esp').innerHTML = opcoes(cad.esp.filter((e) => e.ativo || e.id === espFixa), espFixa ? '' : 'Escolha…');
  $('cons-esp').value = espFixa ?? (cad.esp.filter((e) => e.ativo).length === 1 ? cad.esp.find((e) => e.ativo).id : '');
  $('cons-esp').disabled = Boolean(espFixa);
  const convAtivos = cad.conv.filter((c) => c.ativo);
  $('cons-conv').innerHTML = opcoes(convAtivos, 'Sem convênio');
  $('cons-conv').value = ped?.convenio_id ?? '';
  $('cons-conv-bloco').classList.toggle('hidden', Boolean(consulta || ped) || !convAtivos.length);
  preencherProfissionais();
  if (consulta) $('cons-prof').value = consulta.profissional_id;
  if (ped?.profissional_id && [...$('cons-prof').options].some((o) => o.value === ped.profissional_id)) $('cons-prof').value = ped.profissional_id;
  const diaPref = ped?.preferencia_dia && ped.preferencia_dia > hojeIso() ? ped.preferencia_dia : null;
  $('cons-dia').value = diaPref ?? (dia < hojeIso() ? hojeIso() : dia);
  $('cons-dia').min = hojeIso();
  $('cons-paciente-bloco').classList.toggle('hidden', Boolean(consulta || ped));
  $('cons-nome').required = !consulta && !ped;
  $('cons-nome').value = preset.contato && !/^[+\d\s()-]+$/.test(preset.contato.nome ?? '') ? preset.contato.nome : '';
  $('cons-nasc').value = '';
  $('cons-obs').value = '';
  $('cons-cpf').value = '';
  mostrarContatoEscolhido();
  await carregarHorarios();
  abrirModal($('modal-consulta'));
}

async function salvarConsulta(ev) {
  ev.preventDefault();
  if (!slotEscolhido) return toast('Escolha um horário livre.', 'aviso');
  const cpf = $('cons-cpf').value.replace(/\D/g, '');
  if (!remarcando && cpf && !cpfValido(cpf)) return toast('CPF inválido. Confira os números ou deixe em branco.', 'aviso');
  const botao = $('cons-salvar');
  if (atendendoPedido) {
    botao.disabled = true;
    const { data, error } = await supabase.rpc('atender_solicitacao', {
      p_id: atendendoPedido.id, p_profissional_id: slotEscolhido.profissional_id, p_inicio: slotEscolhido.inicio,
    });
    botao.disabled = false;
    if (error) {
      toast(error.message, 'erro');
      if (/ocupado|disponível/.test(error.message)) carregarHorarios();
      return;
    }
    toast(data?.avisado
      ? 'Consulta marcada. O paciente recebeu os dados no WhatsApp.'
      : 'Consulta marcada. A janela de 24 h do WhatsApp está fechada: avise o paciente com um modelo aprovado.', data?.avisado ? 'sucesso' : 'aviso', 6000);
    fecharModal($('modal-consulta'));
    atendendoPedido = null;
    await carregarPedidos();
    return;
  }
  botao.disabled = true;
  const { error } = remarcando
    ? await supabase.rpc('remarcar_consulta', { p_id: remarcando.id, p_profissional_id: slotEscolhido.profissional_id, p_inicio: slotEscolhido.inicio })
    : await supabase.rpc('marcar_consulta', {
      p_contato_id: contatoEscolhido?.id ?? null, p_profissional_id: slotEscolhido.profissional_id, p_inicio: slotEscolhido.inicio,
      p_convenio_id: $('cons-conv').value || null, p_paciente_nome: $('cons-nome').value.trim(),
      p_nascimento: $('cons-nasc').value || null, p_observacao: $('cons-obs').value.trim() || null,
      p_atendimento_id: atendimentoOrigem, p_cpf: $('cons-cpf').value.replace(/\D/g, '') || null,
    });
  botao.disabled = false;
  if (error) {
    toast(error.message, 'erro');
    if (/ocupado|disponível/.test(error.message)) carregarHorarios();
    return;
  }
  toast(remarcando ? 'Consulta remarcada.' : `Consulta marcada para ${new Date(slotEscolhido.inicio).toLocaleDateString('pt-BR')} às ${hora(slotEscolhido.inicio)}.`, 'sucesso');
  fecharModal($('modal-consulta'));
  dia = $('cons-dia').value;
  if (!$('view-agenda').classList.contains('hidden')) carregarDia();
}

// ---------------------------------------------------------------------------
export function inicializarAgenda(opcoesCtx) {
  ctx = opcoesCtx;
  if (pronto) return;
  pronto = true;
  $('agenda-anterior').addEventListener('click', () => { dia = somarDias(dia, -1); carregarDia(); });
  $('agenda-proximo').addEventListener('click', () => { dia = somarDias(dia, 1); carregarDia(); });
  $('agenda-hoje').addEventListener('click', () => { dia = hojeIso(); carregarDia(); });
  $('agenda-dia').addEventListener('change', () => { if ($('agenda-dia').value) { dia = $('agenda-dia').value; carregarDia(); } });
  $('agenda-filtro-esp').addEventListener('change', () => { preencherFiltros(); renderizar(); });
  $('agenda-filtro-prof').addEventListener('change', renderizar);
  $('agenda-ver-canceladas').addEventListener('change', renderizar);
  $('agenda-ver-pedidos').addEventListener('click', () => { vendoPedidos = !vendoPedidos; mostrarModoPedidos(); });
  $('agenda-pedidos').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-acao-pedido]');
    if (b) acaoPedido(b.closest('[data-pedido]').dataset.pedido, b.dataset.acaoPedido);
  });
  $('agenda-ir-config').addEventListener('click', () => ctx.abrirConfigAgenda?.());
  $('btn-nova-consulta').addEventListener('click', () => abrirModalConsulta());
  $('agenda-lista').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-acao-consulta]');
    if (b) acaoConsulta(b.closest('[data-consulta]').dataset.consulta, b.dataset.acaoConsulta);
  });

  $('cons-esp').addEventListener('change', () => { preencherProfissionais(); carregarHorarios(); });
  $('cons-prof').addEventListener('change', carregarHorarios);
  $('cons-conv').addEventListener('change', carregarHorarios);
  $('cons-dia').addEventListener('change', carregarHorarios);
  $('cons-horarios').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-horario]');
    if (!b) return;
    const h = $('cons-horarios').horarios[Number(b.dataset.horario)];
    slotEscolhido = { profissional_id: h.profissional_id, inicio: h.inicio };
    $('cons-horarios').querySelectorAll('.horario-opcao').forEach((x) => x.classList.toggle('ativo', x === b));
  });
  $('cons-busca-contato').addEventListener('input', debounce(buscarContatos, 250));
  $('cons-contatos').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-escolher-contato]');
    if (!b) return;
    contatoEscolhido = JSON.parse(b.dataset.escolherContato);
    if (!$('cons-nome').value.trim() && !/^[+\d\s()-]+$/.test(contatoEscolhido.nome)) $('cons-nome').value = contatoEscolhido.nome;
    mostrarContatoEscolhido();
  });
  $('cons-contato-escolhido').addEventListener('click', (ev) => {
    if (ev.target.closest('[data-tirar-contato]')) { contatoEscolhido = null; mostrarContatoEscolhido(); }
  });
  $('form-consulta').addEventListener('submit', salvarConsulta);
}

export async function mostrarAgenda() {
  try {
    await carregarCadastros();
  } catch (e) {
    return toast(e.message, 'erro');
  }
  preencherFiltros();
  await Promise.all([carregarDia(), carregarPedidos()]);
}

// ---------------------------------------------------------------------------
// Pedidos de agendamento (modo solicitação do assistente)
// ---------------------------------------------------------------------------
function preferencia(p) {
  const partes = [];
  if (p.preferencia_dia) partes.push(new Date(`${p.preferencia_dia}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' }));
  if (p.preferencia_periodo) partes.push(PERIODO[p.preferencia_periodo] ?? p.preferencia_periodo);
  return partes.join(', ') || 'qualquer horário';
}

async function carregarPedidos() {
  const { data, error } = await supabase.from('solicitacoes_agendamento')
    .select('id, codigo, contato_id, especialidade_id, convenio_id, profissional_id, preferencia_dia, preferencia_periodo, paciente_nome, paciente_nascimento, paciente_cpf, para_outra_pessoa, motivo, criado_em')
    .eq('status', 'pendente').order('criado_em');
  if (error) return toast(error.message, 'erro');
  pedidos = data ?? [];
  const ids = [...new Set(pedidos.map((p) => p.contato_id).filter((id) => id && !contatos.has(id)))];
  if (ids.length) {
    const { data: cs } = await supabase.from('contatos').select('id, nome, ddi, numero_telefone').in('id', ids);
    (cs ?? []).forEach((c) => contatos.set(c.id, c));
  }
  $('agenda-pedidos-n').textContent = pedidos.length;
  $('agenda-pedidos-n').classList.toggle('hidden', !pedidos.length);
  mostrarModoPedidos();
}

function mostrarModoPedidos() {
  $('agenda-ver-pedidos').setAttribute('aria-pressed', String(vendoPedidos));
  $('agenda-pedidos').classList.toggle('hidden', !vendoPedidos);
  $('agenda-lista').classList.toggle('hidden', vendoPedidos);
  if (vendoPedidos) $('agenda-vazia').classList.add('hidden');
  else renderizar();
  ['agenda-anterior', 'agenda-proximo', 'agenda-hoje', 'agenda-dia', 'agenda-filtro-esp', 'agenda-filtro-prof', 'agenda-ver-canceladas']
    .forEach((id) => { $(id).disabled = vendoPedidos; });
  if (!vendoPedidos) return;
  $('agenda-resumo').innerHTML = `<b>${pedidos.length}</b> pedido(s) esperando horário`;
  $('agenda-pedidos').innerHTML = pedidos.length ? pedidos.map(cartaoPedido).join('')
    : '<p class="agenda-nada">Nenhum pedido esperando. Os pedidos feitos pelo WhatsApp aparecem aqui.</p>';
  hidratarIcones($('agenda-pedidos'));
}

function cartaoPedido(p) {
  const contato = p.contato_id ? contatos.get(p.contato_id) : null;
  const esp = cad.esp.find((e) => e.id === p.especialidade_id);
  return `<article class="pedido-cartao" data-pedido="${p.id}">
    <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
      <b class="consulta-paciente">${escaparHtml(p.paciente_nome)}</b>
      ${p.paciente_nascimento ? `<small>${idade(p.paciente_nascimento)}</small>` : ''}
      ${esp?.tipo === 'exame' ? '<span class="selo-exame">Exame</span>' : ''}
      ${p.para_outra_pessoa ? '<span class="consulta-origem">para outra pessoa</span>' : ''}
      <small class="ml-auto" title="${escaparHtml(new Date(p.criado_em).toLocaleString('pt-BR'))}">pedido ${escaparHtml(p.codigo)} · ${escaparHtml(new Date(p.criado_em).toLocaleDateString('pt-BR'))}</small>
    </div>
    <dl>
      <dt>${esp?.tipo === 'exame' ? 'Exame' : 'Especialidade'}</dt><dd>${escaparHtml(esp?.nome ?? '')}</dd>
      ${p.convenio_id ? `<dt>Convênio</dt><dd>${escaparHtml(nomeDe(cad.conv, p.convenio_id))}</dd>` : ''}
      ${p.profissional_id ? `<dt>Profissional</dt><dd>${escaparHtml(nomeDe(cad.prof, p.profissional_id))}</dd>` : ''}
      <dt>Preferência</dt><dd>${escaparHtml(preferencia(p))}</dd>
      ${p.paciente_cpf ? `<dt>CPF</dt><dd><button type="button" class="consulta-cpf" data-acao-pedido="cpf" title="Copiar o CPF completo">${escaparHtml(mascararCpf(p.paciente_cpf))} ${ic('copiar')}</button></dd>` : ''}
      ${contato ? `<dt>WhatsApp</dt><dd><button type="button" class="link" data-acao-pedido="contato">${escaparHtml(formatarTelefone(contato.ddi, contato.numero_telefone))}</button></dd>` : ''}
    </dl>
    ${p.motivo === 'sem_horario' ? `<small>${ic('relogio')} Feito porque não havia horário livre no assistente.</small>` : ''}
    <div class="pedido-acoes">
      <button type="button" class="btn btn-secundario btn-xs" data-acao-pedido="recusar">${ic('fechar')}<span>Recusar</span></button>
      <button type="button" class="btn btn-primario btn-xs" data-acao-pedido="agendar">${ic('calendario')}<span>Agendar</span></button>
    </div>
  </article>`;
}

async function acaoPedido(id, acao) {
  const p = pedidos.find((x) => x.id === id);
  if (!p) return;
  if (acao === 'contato') return ctx.abrirContato?.(p.contato_id);
  if (acao === 'cpf') {
    try { await navigator.clipboard.writeText(p.paciente_cpf); toast('CPF copiado.', 'sucesso', 1800); }
    catch { toast('Não foi possível copiar.', 'aviso'); }
    return;
  }
  if (acao === 'agendar') {
    if (!cad.prof.some((x) => x.ativo && x.especialidade_id === p.especialidade_id)) {
      return toast('Cadastre um profissional dessa especialidade, com horários, em Configurações → Agenda e assistente.', 'aviso', 6000);
    }
    return abrirModalConsulta(null, { pedido: p });
  }
  if (acao === 'recusar') {
    const motivo = await perguntar(`Recusar o pedido ${p.codigo}?

O paciente recebe esta explicação no WhatsApp (se a janela de 24 h estiver aberta).`,
      { placeholder: 'Ex.: A agenda de neurologia deste mês está completa. Ligue para…', ok: 'Recusar pedido', perigo: true, max: 300 });
    if (motivo === null) return;
    if (motivo.trim().length < 3) return toast('Escreva o motivo para o paciente.', 'aviso');
    const { data, error } = await supabase.rpc('recusar_solicitacao', { p_id: id, p_motivo: motivo.trim() });
    if (error) return toast(error.message, 'erro');
    toast(data?.avisado ? 'Pedido recusado. O paciente foi avisado.' : 'Pedido recusado. A janela de 24 h está fechada: avise o paciente com um modelo aprovado.',
      data?.avisado ? 'sucesso' : 'aviso', 5000);
    carregarPedidos();
  }
}
