/**
 * config/feriados.js
 * Configurações → Feriados (admin). No feriado a empresa fica fora do expediente (se houver horário
 * configurado) e o paciente recebe a mensagem de feriado, ou a de fora do expediente.
 * As sugestões de Natal/RN são só sugestões: o administrador confere e marca o que vale.
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, toast, confirmar } from '../utils.js';
import { limpar } from './alteracoes.js';

const $ = (id) => document.getElementById(id);
let ctx = null;
let pronto = false;
let feriados = [];
let sugestoes = [];

const iso = (d) => d.toISOString().slice(0, 10);
const dataUTC = (ano, mes, dia) => new Date(Date.UTC(ano, mes - 1, dia));
const somarDias = (d, n) => new Date(d.getTime() + n * 86400000);
const SEMANA = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const diaSemana = (s) => SEMANA[new Date(`${s}T12:00:00Z`).getUTCDay()];
const ddmm = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
const ddmmaaaa = (s) => `${ddmm(s)}/${s.slice(0, 4)}`;

/** Domingo de Páscoa (calendário gregoriano, algoritmo de Meeus/Jones/Butcher). */
export function pascoa(ano) {
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), dia = ((h + l - 7 * m + 114) % 31) + 1;
  return dataUTC(ano, mes, dia);
}

/**
 * Sugestões para Natal (RN). marcado = já vem selecionado; confira = data móvel ou regra local
 * que vale a pena conferir no calendário oficial do ano.
 */
export function sugestoesNatalRN(ano) {
  const fixo = (mes, dia, nome, origem, extra = {}) => ({ data: iso(dataUTC(ano, mes, dia)), nome, origem, anual: true, marcado: true, ...extra });
  const p = pascoa(ano);
  const movel = (dias, nome, origem, extra = {}) => ({ data: iso(somarDias(p, dias)), nome, origem, anual: false, confira: true, marcado: true, ...extra });
  return [
    fixo(1, 1, 'Confraternização Universal', 'Nacional'),
    fixo(1, 6, 'Santos Reis', 'Municipal (Natal)'),
    movel(-48, 'Carnaval (segunda-feira)', 'Ponto facultativo', { marcado: false }),
    movel(-47, 'Carnaval (terça-feira)', 'Ponto facultativo', { marcado: false }),
    movel(-46, 'Quarta-feira de Cinzas (até 14h)', 'Ponto facultativo', { marcado: false }),
    movel(-2, 'Sexta-feira Santa', 'Nacional'),
    fixo(4, 21, 'Tiradentes', 'Nacional'),
    fixo(5, 1, 'Dia do Trabalho', 'Nacional'),
    movel(60, 'Corpus Christi', 'Ponto facultativo nacional; confira a lei municipal', { marcado: false }),
    fixo(9, 7, 'Independência do Brasil', 'Nacional'),
    fixo(10, 3, 'Mártires de Cunhaú e Uruaçu', 'Estadual (RN)'),
    fixo(10, 12, 'Nossa Senhora Aparecida', 'Nacional'),
    fixo(11, 2, 'Finados', 'Nacional'),
    fixo(11, 15, 'Proclamação da República', 'Nacional'),
    fixo(11, 20, 'Dia Nacional de Zumbi e da Consciência Negra', 'Nacional'),
    fixo(11, 21, 'Nossa Senhora da Apresentação (padroeira de Natal)', 'Municipal (Natal)'),
    fixo(12, 25, 'Natal', 'Nacional'),
  ];
}

/** O feriado já existe? Igual data, ou anual no mesmo dia e mês. */
function jaCadastrado(data) {
  return feriados.some((f) => f.data === data || (f.anual && f.data.slice(5) === data.slice(5)));
}

/** Próxima ocorrência (para ordenar e mostrar o dia da semana). */
function proxima(f) {
  if (!f.anual) return f.data;
  const hoje = iso(new Date());
  const ano = Number(hoje.slice(0, 4));
  const neste = `${ano}${f.data.slice(4)}`;
  return neste >= hoje ? neste : `${ano + 1}${f.data.slice(4)}`;
}

function renderizar() {
  const hoje = iso(new Date());
  const lista = feriados
    .map((f) => ({ ...f, quando: proxima(f) }))
    .sort((a, b) => a.quando.localeCompare(b.quando));
  const futuros = lista.filter((f) => f.quando >= hoje);
  const passados = lista.filter((f) => f.quando < hoje);
  const linha = (f) => `
    <div class="cad-linha ${f.quando < hoje ? 'opacity-60' : ''}">
      <span class="feriado-data">${f.anual ? ddmm(f.data) : ddmmaaaa(f.data)}<small>${diaSemana(f.quando)}</small></span>
      <span class="flex-1 min-w-0 text-sm"><b class="block truncate">${escaparHtml(f.nome)}</b>
        <small class="text-suave">${f.anual ? 'Todo ano' : 'Só neste ano'}</small></span>
      <button type="button" class="btn-icone" data-apagar-feriado="${f.id}" title="Apagar feriado" aria-label="Apagar ${escaparHtml(f.nome)}">✕</button>
    </div>`;
  $('lista-feriados').innerHTML = lista.length
    ? futuros.map(linha).join('') + (passados.length ? `<p class="secao-titulo mt-3 mb-1">Já passaram</p>${passados.map(linha).join('')}` : '')
    : '<p class="text-sm text-suave">Nenhum feriado cadastrado. Use as sugestões de Natal/RN ao lado ou adicione um.</p>';
  $('feriados-contagem').textContent = lista.length ? `${futuros.length} próximos` : '';
}

function renderizarSugestoes() {
  const ano = Number($('feriados-ano').value);
  const hoje = iso(new Date());
  // Data móvel que já passou não serve para nada: fica desabilitada
  sugestoes = sugestoesNatalRN(ano).map((s) => ({ ...s, existe: jaCadastrado(s.data), passou: !s.anual && s.data < hoje }));
  const novas = sugestoes.filter((s) => !s.existe && !s.passou);
  $('lista-sugestoes-feriados').innerHTML = sugestoes.map((s, i) => `
    <label class="sugestao-feriado ${s.existe || s.passou ? 'opacity-50' : ''}">
      <input type="checkbox" data-nao-altera data-sugestao="${i}" ${s.existe ? 'disabled checked' : s.passou ? 'disabled' : s.marcado ? 'checked' : ''} />
      <span class="feriado-data">${ddmm(s.data)}<small>${diaSemana(s.data)}</small></span>
      <span class="flex-1 min-w-0"><b class="block text-sm">${escaparHtml(s.nome)}</b>
        <small class="text-suave">${escaparHtml(s.origem)}${s.anual ? ' · todo ano' : ` · só em ${ano}`}${s.existe ? ' · já cadastrado' : s.passou ? ' · já passou' : ''}</small></span>
      ${s.confira && !s.existe && !s.passou ? '<span class="selo-confira" title="Data móvel ou regra local: confira no calendário oficial">Confira</span>' : ''}
    </label>`).join('');
  $('btn-adicionar-sugestoes').disabled = !novas.length;
}

async function recarregar() {
  const { data, error } = await supabase.from('feriados').select('id, data, nome, anual').order('data');
  if (error) return toast(error.message, 'erro');
  feriados = data ?? [];
  renderizar();
  renderizarSugestoes();
}

async function adicionarSugestoes() {
  const escolhidas = [...document.querySelectorAll('[data-sugestao]:checked:not(:disabled)')]
    .map((el) => sugestoes[Number(el.dataset.sugestao)])
    .map(({ data, nome, anual }) => ({ data, nome, anual }));
  if (!escolhidas.length) return toast('Marque pelo menos um feriado.', 'aviso');
  const { error } = await supabase.from('feriados').insert(escolhidas);
  if (error) return toast(error.code === '23505' ? 'Algum desses dias já tem feriado cadastrado.' : error.message, 'erro');
  toast(`${escolhidas.length} feriado(s) adicionado(s).`, 'sucesso');
  await recarregar();
}

async function adicionar(ev) {
  ev.preventDefault();
  const data = $('feriado-data').value;
  const nome = $('feriado-nome').value.trim();
  if (!data || !nome) return toast('Informe a data e o nome.', 'aviso');
  const anual = $('feriado-anual').checked;
  if (jaCadastrado(data)) return toast('Esse dia já tem feriado cadastrado.', 'aviso');
  const { error } = await supabase.from('feriados').insert({ data, nome, anual });
  if (error) return toast(error.code === '23505' ? 'Esse dia já tem feriado cadastrado.' : error.message, 'erro');
  $('form-feriado').reset();
  toast('Feriado adicionado.', 'sucesso');
  await recarregar();
}

async function apagar(ev) {
  const b = ev.target.closest('[data-apagar-feriado]');
  if (!b) return;
  const f = feriados.find((x) => x.id === b.dataset.apagarFeriado);
  if (!f || !await confirmar(`Apagar o feriado "${f.nome}"? Nesse dia o atendimento volta a seguir o horário normal.`)) return;
  const { error } = await supabase.from('feriados').delete().eq('id', f.id);
  if (error) return toast(error.message, 'erro');
  await recarregar();
}

async function salvarMensagem() {
  const texto = $('feriado-mensagem').value.trim();
  const { error } = await supabase.from('empresas').update({ mensagem_feriado: texto || null }).eq('id', ctx.perfil().empresa_id);
  if (error) return toast(error.message, 'erro');
  limpar('feriados');
  toast(texto ? 'Mensagem de feriado salva.' : 'Mensagem de feriado desligada: vale a de fora do expediente.', 'sucesso');
}

export async function carregar(opcoes) {
  ctx = opcoes;
  if (!pronto) {
    const agora = new Date();
    const ano = agora.getFullYear();
    $('feriados-ano').innerHTML = [ano, ano + 1, ano + 2].map((a) => `<option value="${a}">${a}</option>`).join('');
    if (agora.getMonth() >= 9) $('feriados-ano').value = String(ano + 1); // a partir de outubro, já sugere o ano seguinte
    $('feriados-ano').addEventListener('change', renderizarSugestoes);
    $('btn-adicionar-sugestoes').addEventListener('click', adicionarSugestoes);
    $('form-feriado').addEventListener('submit', adicionar);
    $('lista-feriados').addEventListener('click', apagar);
    $('btn-salvar-feriado-msg').addEventListener('click', salvarMensagem);
    pronto = true;
  }
  const [, emp] = await Promise.all([
    recarregar(),
    supabase.from('empresas').select('mensagem_feriado, horario_inicio, horario_fim').eq('id', ctx.perfil().empresa_id).maybeSingle(),
  ]);
  $('feriado-mensagem').value = emp.data?.mensagem_feriado ?? '';
  $('feriados-sem-horario').classList.toggle('hidden', Boolean(emp.data?.horario_inicio && emp.data?.horario_fim));
  limpar('feriados');
}
