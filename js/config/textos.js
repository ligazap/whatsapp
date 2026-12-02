/**
 * config/textos.js
 * Para cada texto que o paciente recebe nas Configurações:
 *   • botões para inserir as variáveis aceitas naquele texto ({{cliente}}, {{posicao}}…);
 *   • aviso quando aparece uma variável que aquele texto não conhece (ex.: {{paciente}});
 *   • prévia em balão "como o paciente recebe", com exemplos no lugar das variáveis.
 * A prévia usa só textContent/escape: nenhum texto vira HTML (só o *negrito* do WhatsApp).
 */
import { escaparHtml } from '../utils.js';

const $ = (id) => document.getElementById(id);

const VARIAVEIS = {
  cliente: 'primeiro nome do paciente',
  atendente: 'codinome de quem atende',
  posicao: 'posição na fila',
  inicio: 'início do expediente',
  fim: 'fim do expediente',
  feriado: 'nome do feriado',
  equipe: 'nome da equipe',
  protocolo: 'número do protocolo',
  fila: 'pessoas na fila da equipe',
};

/** id do campo → variáveis aceitas e se alguma é obrigatória. */
const CAMPOS = {
  'saudacao-texto': { vars: ['cliente', 'atendente', 'protocolo'] },
  'transferencia-texto': { vars: ['cliente', 'equipe', 'protocolo'] },
  'encerramento-texto': { vars: ['cliente', 'atendente', 'protocolo'] },
  'alta-demanda-texto': { vars: ['cliente', 'fila', 'equipe'] },
  'fila-texto': { vars: ['posicao'], obrigatoria: 'posicao' },
  'hor-mensagem': { vars: ['inicio', 'fim'] },
  'feriado-mensagem': { vars: ['feriado'] },
  'nps-pergunta': { vars: [] },
  'nps-agradecimento': { vars: [] },
  'auto-inat-msg': { vars: [] },
  'auto-optout-msg': { vars: [] },
  'auto-optin-msg': { vars: [] },
  'resposta-conteudo': { vars: ['cliente', 'atendente'] },
};

let ctx = null;

function exemplos() {
  const perfil = ctx?.perfil?.() ?? {};
  return {
    cliente: 'Maria',
    atendente: (perfil.codinome || perfil.nome || 'Ana').split(' ')[0],
    posicao: '3',
    inicio: $('hor-inicio')?.value || '07:00',
    fim: $('hor-fim')?.value || '19:00',
    feriado: 'Natal',
    equipe: 'Agendamento',
    protocolo: '#1001',
    fila: '12',
  };
}

/** Texto do WhatsApp → HTML seguro (escapa tudo e só depois aplica *negrito* e _itálico_). */
function formatar(texto) {
  return escaparHtml(texto)
    .replace(/\*([^*\n]+)\*/g, '<b>$1</b>')
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1<i>$2</i>')
    .replace(/\n/g, '<br>');
}

function atualizar(campo) {
  const cfg = CAMPOS[campo.id];
  const caixa = campo.parentElement.querySelector(`[data-texto-de="${campo.id}"]`);
  if (!cfg || !caixa) return;
  const texto = campo.value;
  const usadas = [...texto.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1]);
  const desconhecidas = [...new Set(usadas.filter((v) => !cfg.vars.includes(v)))];
  const avisos = [];
  if (desconhecidas.length) {
    avisos.push(`Variável que este texto não conhece: ${desconhecidas.map((v) => `{{${v}}}`).join(', ')}. `
      + (cfg.vars.length ? `Use ${cfg.vars.map((v) => `{{${v}}}`).join(', ')}.` : 'Este texto não aceita variáveis; elas sairiam escritas assim para o paciente.'));
  }
  if (texto.trim() && cfg.obrigatoria && !usadas.includes(cfg.obrigatoria)) avisos.push(`Inclua {{${cfg.obrigatoria}}}: sem ela o texto não pode ser salvo.`);
  if (/\{\{[^}]*$|^[^{]*\}\}/.test(texto)) avisos.push('Há chaves sem fechar: confira se cada variável está como {{nome}}.');
  caixa.querySelector('.txt-aviso').textContent = avisos.join(' ');
  caixa.querySelector('.txt-aviso').classList.toggle('hidden', !avisos.length);
  const ex = exemplos();
  const final = texto.replace(/\{\{\s*([a-z]+)\s*\}\}/g, (todo, v) => (cfg.vars.includes(v) ? ex[v] ?? todo : todo)).trim();
  caixa.querySelector('.txt-previa').classList.toggle('hidden', !final);
  caixa.querySelector('.txt-balao').innerHTML = final ? formatar(final) : '';
}

function inserir(campo, variavel) {
  const ini = campo.selectionStart ?? campo.value.length;
  const fim = campo.selectionEnd ?? ini;
  const trecho = `{{${variavel}}}`;
  campo.value = campo.value.slice(0, ini) + trecho + campo.value.slice(fim);
  campo.focus();
  campo.setSelectionRange(ini + trecho.length, ini + trecho.length);
  campo.dispatchEvent(new Event('input', { bubbles: true })); // prévia e "alterações não salvas"
}

/** Monta as ferramentas debaixo de cada campo (uma vez). */
export function inicializarTextos(opcoes) {
  ctx = opcoes;
  for (const [id, cfg] of Object.entries(CAMPOS)) {
    const campo = $(id);
    if (!campo || campo.dataset.textoPronto) continue;
    campo.dataset.textoPronto = '1';
    campo.insertAdjacentHTML('afterend', `
      <div class="txt-ferramentas" data-texto-de="${id}">
        ${cfg.vars.length ? `<div class="flex flex-wrap items-center gap-1"><span class="text-[11px] text-suave">Inserir:</span>${cfg.vars.map((v) =>
          `<button type="button" class="txt-chip" data-inserir="${v}" data-nao-altera title="${escaparHtml(VARIAVEIS[v])}">{{${v}}}</button>`).join('')}</div>` : ''}
        <p class="txt-aviso hidden" role="status"></p>
        <div class="txt-previa hidden"><span>Como o paciente recebe</span><div class="txt-balao"></div></div>
      </div>`);
    const caixa = campo.parentElement.querySelector(`[data-texto-de="${id}"]`);
    caixa.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-inserir]');
      if (b) inserir(campo, b.dataset.inserir);
    });
    campo.addEventListener('input', () => atualizar(campo));
  }
  ['hor-inicio', 'hor-fim'].forEach((id) => $(id)?.addEventListener('input', () => $('hor-mensagem') && atualizar($('hor-mensagem'))));
}

/** Recalcula todas as prévias (depois que uma seção carrega os valores do banco). */
export function atualizarTextos() {
  for (const id of Object.keys(CAMPOS)) { const c = $(id); if (c?.dataset.textoPronto) atualizar(c); }
}
