/**
 * modelos.js
 * Modelos de mensagem (templates) aprovados pela Meta: carregar, escolher,
 * preencher as variáveis {{1}}, {{2}}… e mostrar a prévia.
 * Usado no chat (janela de 24 h fechada) e no modal "Novo atendimento".
 * Os modelos são sincronizados da Meta pelo backend (tabela modelos_mensagem).
 */
import { supabase } from './supabase-client.js';
import { escaparHtml } from './utils.js';
import { modelosPermitidos } from './empresa-atual.js';

export const JANELA_MS = 24 * 60 * 60 * 1000;

/** A Meta só aceita texto livre até 24 h depois da última mensagem do cliente. */
export function janelaAberta(atendimento) {
  const ultima = atendimento?.ultima_msg_cliente_em;
  return Boolean(ultima && Date.now() - new Date(ultima).getTime() < JANELA_MS);
}

/** Modelos que o LigaZap consegue enviar (aprovados e só com texto/variáveis no corpo). */
export async function carregarModelos() {
  const { data, error } = await supabase
    .from('modelos_mensagem')
    .select('id, canal_id, nome, idioma, categoria, status, corpo, qtd_parametros, suportado')
    .eq('status', 'APPROVED')
    .eq('suportado', true)
    .order('nome');
  if (error) throw error;
  return data;
}

const ROTULO_CATEGORIA = { UTILITY: 'Utilidade', MARKETING: 'Marketing', AUTHENTICATION: 'Autenticação' };

/** Preenche um <select> com os modelos do canal. Retorna quantos há. */
export function preencherSeletor(select, modelos, canalId) {
  // Modo sem custo: modelos de marketing e autenticação (cobrados em todo envio) nem aparecem
  const doCanal = modelosPermitidos(modelos).filter((m) => m.canal_id === canalId);
  select.innerHTML = doCanal.length
    ? '<option value="" disabled selected>Selecione o modelo</option>' +
      doCanal.map((m) => `<option value="${m.id}">${escaparHtml(m.nome)} · ${escaparHtml(m.idioma)}` +
        `${m.categoria ? ` · ${ROTULO_CATEGORIA[m.categoria] ?? escaparHtml(m.categoria)}` : ''}</option>`).join('')
    : '<option value="" disabled selected>Nenhum modelo aprovado para este canal</option>';
  return doCanal.length;
}

/** Cria os campos das variáveis do modelo e liga a prévia. */
export function montarCampos(modelo, containerCampos, elPrevia) {
  containerCampos.innerHTML = '';
  if (!modelo) {
    elPrevia.textContent = '';
    return;
  }
  for (let i = 1; i <= modelo.qtd_parametros; i += 1) {
    const wrap = document.createElement('div');
    wrap.innerHTML = `<label class="rotulo">Variável {{${i}}}</label>`;
    const input = document.createElement('input');
    input.className = 'campo campo-sm';
    input.maxLength = 1024;
    input.dataset.variavel = String(i);
    input.addEventListener('input', () => atualizarPrevia(modelo, containerCampos, elPrevia));
    wrap.appendChild(input);
    containerCampos.appendChild(wrap);
  }
  atualizarPrevia(modelo, containerCampos, elPrevia);
}

export function lerParametros(containerCampos) {
  return [...containerCampos.querySelectorAll('[data-variavel]')].map((el) => el.value.trim());
}

function atualizarPrevia(modelo, containerCampos, elPrevia) {
  const params = lerParametros(containerCampos);
  // textContent: a prévia nunca interpreta HTML
  elPrevia.textContent = (modelo.corpo || modelo.nome)
    .replace(/\{\{(\d+)\}\}/g, (_, n) => params[Number(n) - 1] || `{{${n}}}`);
}

/** Valida as variáveis; devolve a mensagem de erro ou null. */
export function validarParametros(modelo, params) {
  if (!modelo) return 'Selecione um modelo aprovado.';
  const vazia = params.findIndex((p) => !p);
  if (vazia >= 0) return `Preencha a variável {{${vazia + 1}}}.`;
  return null;
}
