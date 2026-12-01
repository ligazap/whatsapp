/**
 * config/empresa.js
 * Configurações → Dados da empresa (admin): nome e fuso horário.
 * O fuso vale para o expediente, os feriados, as pausas, os agendamentos e os relatórios.
 */
import { supabase } from '../supabase-client.js';
import { toast } from '../utils.js';
import { limpar } from './alteracoes.js';

export const FUSOS = [
  ['America/Fortaleza', 'Nordeste: CE, RN, PB, PI e MA (UTC−3)'],
  ['America/Recife', 'Pernambuco (UTC−3)'],
  ['America/Maceio', 'Alagoas e Sergipe (UTC−3)'],
  ['America/Bahia', 'Bahia (UTC−3)'],
  ['America/Sao_Paulo', 'Horário de Brasília: Sul, Sudeste, GO e DF (UTC−3)'],
  ['America/Araguaina', 'Tocantins (UTC−3)'],
  ['America/Belem', 'Pará (leste) e Amapá (UTC−3)'],
  ['America/Santarem', 'Pará (oeste) (UTC−3)'],
  ['America/Noronha', 'Fernando de Noronha (UTC−2)'],
  ['America/Campo_Grande', 'Mato Grosso do Sul (UTC−4)'],
  ['America/Cuiaba', 'Mato Grosso (UTC−4)'],
  ['America/Porto_Velho', 'Rondônia (UTC−4)'],
  ['America/Boa_Vista', 'Roraima (UTC−4)'],
  ['America/Manaus', 'Amazonas (UTC−4)'],
  ['America/Eirunepe', 'Amazonas (oeste) (UTC−5)'],
  ['America/Rio_Branco', 'Acre (UTC−5)'],
];

const $ = (id) => document.getElementById(id);
let ctx = null;
let pronto = false;

/** Hora atual no fuso escolhido, para a pessoa conferir. */
function mostrarHoraLocal() {
  const fuso = $('empresa-fuso').value;
  try {
    const agora = new Intl.DateTimeFormat('pt-BR', { timeZone: fuso, weekday: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date());
    $('empresa-fuso-agora').textContent = `Agora nesse fuso: ${agora}.`;
  } catch { $('empresa-fuso-agora').textContent = ''; }
}

async function salvar() {
  const nome = $('empresa-nome').value.trim();
  if (!nome) return toast('Informe o nome da empresa.', 'aviso');
  const { error } = await supabase.from('empresas')
    .update({ nome, fuso: $('empresa-fuso').value })
    .eq('id', ctx.perfil().empresa_id);
  if (error) return toast(error.message, 'erro');
  limpar('empresa');
  toast('Dados da empresa salvos.', 'sucesso');
  ctx.aoMudarEmpresa?.({ nome });
}

export async function carregar(opcoes) {
  ctx = opcoes;
  if (!pronto) {
    $('empresa-fuso').innerHTML = FUSOS.map(([v, r]) => `<option value="${v}">${r}</option>`).join('');
    $('empresa-fuso').addEventListener('change', mostrarHoraLocal);
    $('btn-salvar-empresa').addEventListener('click', salvar);
    pronto = true;
  }
  const { data, error } = await supabase.from('empresas')
    .select('nome, fuso, plano, criado_em').eq('id', ctx.perfil().empresa_id).maybeSingle();
  if (error) return toast(error.message, 'erro');
  $('empresa-nome').value = data?.nome ?? '';
  $('empresa-fuso').value = data?.fuso ?? 'America/Fortaleza';
  $('empresa-plano').textContent = data?.plano ?? '—';
  $('empresa-desde').textContent = data?.criado_em ? new Date(data.criado_em).toLocaleDateString('pt-BR') : '—';
  mostrarHoraLocal();
  limpar('empresa');
}
