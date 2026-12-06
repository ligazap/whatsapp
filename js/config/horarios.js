/**
 * config/horarios.js
 * Configurações → Horário de atendimento (administrador e gestor): expediente da empresa (dias, início, fim, mensagem de fora do
 * expediente) e ajuste por equipe. Valida TUDO antes de gravar, para não salvar metade.
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, toast } from '../utils.js';
import { $, aoClicar, lerEmpresa, salvarEmpresa, avisarErro, hhmm, intervaloValido, vazio } from './comum.js';
import { limpar } from './alteracoes.js';

const DIAS = [[1, 'Seg'], [2, 'Ter'], [3, 'Qua'], [4, 'Qui'], [5, 'Sex'], [6, 'Sáb'], [7, 'Dom']];
let ctx = null;
let equipesSalvas = new Map(); // id → "ini|fim" lido do banco (só regrava o que mudou)

export async function carregarHorarios() {
  const [e, deps] = await Promise.all([
    lerEmpresa(ctx.perfil().empresa_id, 'horario_inicio, horario_fim, dias_semana, mensagem_fora_expediente'),
    supabase.from('departamentos').select('id, nome, horario_inicio, horario_fim').order('nome'),
  ]);
  if (deps.error) throw deps.error;
  $('hor-inicio').value = hhmm(e.horario_inicio);
  $('hor-fim').value = hhmm(e.horario_fim);
  $('hor-mensagem').value = e.mensagem_fora_expediente ?? '';
  const dias = new Set(e.dias_semana ?? [1, 2, 3, 4, 5]);
  $('hor-dias').innerHTML = DIAS.map(([n, r]) =>
    `<button type="button" class="dia-semana ${dias.has(n) ? 'ativo' : ''}" data-dia="${n}" aria-pressed="${dias.has(n)}">${r}</button>`).join('');
  const lista = deps.data ?? [];
  equipesSalvas = new Map(lista.map((d) => [d.id, `${hhmm(d.horario_inicio)}|${hhmm(d.horario_fim)}`]));
  $('hor-equipes').innerHTML = lista.map((d) => `
    <div class="cfg-linha" data-hor-equipe="${d.id}" data-nome="${escaparHtml(d.nome)}">
      <span class="flex-1 truncate">${escaparHtml(d.nome)}</span>
      <input type="time" class="campo campo-sm w-28" data-hor="inicio" value="${hhmm(d.horario_inicio)}" aria-label="Início, ${escaparHtml(d.nome)}" />
      <span class="text-suave">às</span>
      <input type="time" class="campo campo-sm w-28" data-hor="fim" value="${hhmm(d.horario_fim)}" aria-label="Fim, ${escaparHtml(d.nome)}" />
    </div>`).join('') || vazio('Nenhuma equipe cadastrada.', 'Crie as equipes em Equipe e pessoas → Equipes (filas).');
}

async function salvar() {
  const aviso = (m) => toast(m, 'aviso', 5000);
  const ini = $('hor-inicio').value || null;
  const fim = $('hor-fim').value || null;
  if (!intervaloValido(ini, fim)) return aviso('Horário da empresa: informe início e fim, com o início antes do fim (ou deixe os dois vazios).');
  const dias = [...document.querySelectorAll('#hor-dias .ativo')].map((el) => Number(el.dataset.dia));
  if (ini && !dias.length) return aviso('Marque pelo menos um dia de atendimento.');
  const equipes = [];
  for (const linha of document.querySelectorAll('[data-hor-equipe]')) {
    const i = linha.querySelector('[data-hor="inicio"]').value || null;
    const f = linha.querySelector('[data-hor="fim"]').value || null;
    if (!intervaloValido(i, f)) return aviso(`${linha.dataset.nome}: informe início e fim, com o início antes do fim (ou deixe os dois vazios).`);
    if (equipesSalvas.get(linha.dataset.horEquipe) !== `${i ?? ''}|${f ?? ''}`) equipes.push({ id: linha.dataset.horEquipe, i, f });
  }
  const ok = await salvarEmpresa(ctx.perfil().empresa_id, {
    horario_inicio: ini, horario_fim: fim, dias_semana: dias, mensagem_fora_expediente: $('hor-mensagem').value.trim() || null,
  });
  if (!ok) return;
  for (const e of equipes) {
    const { error } = await supabase.from('departamentos').update({ horario_inicio: e.i, horario_fim: e.f }).eq('id', e.id);
    if (avisarErro(error)) return;
    equipesSalvas.set(e.id, `${e.i ?? ''}|${e.f ?? ''}`);
  }
  limpar('horarios');
  toast(ini ? 'Horários salvos.' : 'Horários salvos. Sem horário da empresa, o atendimento fica sempre aberto.', 'sucesso');
}

export function inicializarConfigHorarios(opcoes) {
  ctx = opcoes;
  aoClicar('btn-salvar-horarios', salvar);
  $('hor-dias').addEventListener('click', (ev) => {
    const dia = ev.target.closest('[data-dia]');
    if (!dia) return;
    dia.classList.toggle('ativo');
    dia.setAttribute('aria-pressed', String(dia.classList.contains('ativo')));
    dia.dispatchEvent(new Event('input', { bubbles: true })); // conta como alteração não salva
  });
}
