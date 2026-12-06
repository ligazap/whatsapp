/**
 * config/sessao.js
 * Configurações → Saída por inatividade (admin): empresas.sessao_inatividade_min (nulo = desligado, 5 a 720 = 12 h).
 * Quem aplica é o navegador (js/inatividade.js).
 */
import { toast } from '../utils.js';
import { limpar, marcar } from './alteracoes.js';
import { $, aoEnviar, lerEmpresa, salvarEmpresa } from './comum.js';

let ctx = null;
let pronto = false;

async function salvar() {
  const v = $('sessao-minutos').value;
  const minutos = v ? Number(v) : null;
  if (!await salvarEmpresa(ctx.perfil().empresa_id, { sessao_inatividade_min: minutos })) return;
  ctx.aoMudarEmpresa?.({ sessao_inatividade_min: minutos });
  limpar('sessao');
  toast(minutos ? `Salvo: depois de ${$('sessao-minutos').selectedOptions[0].textContent} sem uso, o LigaZap pede a senha de novo.` : 'Saída por inatividade desligada.', 'sucesso', 5000);
}

export async function carregar(opcoes) {
  ctx = opcoes;
  if (!pronto) {
    aoEnviar('form-sessao', salvar);
    $('sessao-minutos').addEventListener('change', () => marcar('sessao'));
    pronto = true;
  }
  const emp = await lerEmpresa(ctx.perfil().empresa_id, 'sessao_inatividade_min');
  const atual = emp.sessao_inatividade_min ? String(emp.sessao_inatividade_min) : '';
  const sel = $('sessao-minutos');
  // Valor fora da lista (gravado por outro meio): aparece como opção própria
  if (atual && ![...sel.options].some((o) => o.value === atual)) sel.add(new Option(`${atual} minutos`, atual));
  sel.value = atual;
}
