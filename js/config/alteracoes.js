/**
 * config/alteracoes.js
 * Padrão único de salvar das Configurações:
 *   • blocos marcados com [data-salvavel] avisam "Alterações não salvas" quando algo muda;
 *   • trocar de seção ou fechar a janela com alterações pendentes pede confirmação;
 *   • quem salva chama limpar(secao).
 * Também cuida da busca no menu lateral.
 */
import { confirmar } from '../utils.js';

const pendentes = new Set();

const secaoDe = (el) => el.closest('[data-painel-config]')?.dataset.painelConfig;
const semAcento = (t = '') => t.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

function atualizar(secao) {
  const sujo = pendentes.has(secao);
  document.querySelector(`[data-config="${secao}"]`)?.classList.toggle('nao-salvo', sujo);
  document.querySelector(`[data-painel-config="${secao}"] .config-salvar`)?.classList.toggle('com-alteracoes', sujo);
}

export function marcar(secao) {
  if (!secao || pendentes.has(secao)) return;
  pendentes.add(secao);
  atualizar(secao);
}

/** Sem argumento, limpa todas (ao abrir a janela, depois de carregar os valores). */
export function limpar(secao) {
  const lista = secao ? [secao] : [...pendentes];
  lista.forEach((s) => { pendentes.delete(s); atualizar(s); });
}

export const temAlteracoes = (secao) => (secao ? pendentes.has(secao) : pendentes.size > 0);

/**
 * Pode sair? Sem pendências responde na hora (true); com pendências pergunta e devolve uma Promise<boolean>.
 */
export function podeSair(secao) {
  const lista = secao ? [secao].filter((s) => pendentes.has(s)) : [...pendentes];
  if (!lista.length) return true;
  const nomes = lista.map((s) => document.querySelector(`[data-config="${s}"] b`)?.textContent ?? s).join(', ');
  return confirmar(`Sair sem salvar?\n\nHá alterações não salvas em ${nomes}. Se sair agora, elas serão perdidas.`,
    { ok: 'Sair sem salvar', perigo: true }).then((ok) => { if (ok) limpar(secao); return ok; });
}

export function inicializarAlteracoes() {
  document.querySelectorAll('[data-salvavel]').forEach((bloco) => {
    const ao = (ev) => { if (!ev.target.closest('[data-nao-altera]')) marcar(secaoDe(bloco)); };
    bloco.addEventListener('input', ao);
    bloco.addEventListener('change', ao);
  });
  document.querySelectorAll('[data-painel-config] .config-salvar').forEach((barra) => {
    if (barra.querySelector('.config-aviso-salvar')) return;
    barra.insertAdjacentHTML('afterbegin', '<span class="config-aviso-salvar" role="status">● Alterações não salvas</span>');
  });
}

// ---------------------------------------------------------------- busca no menu
/** Filtra o menu pelo nome da seção e pelo texto dentro dela (ex.: "Natal" acha Feriados). */
export function inicializarBusca(aoEscolher) {
  const campo = document.getElementById('config-busca');
  if (!campo) return;
  const filtrar = () => {
    const termo = semAcento(campo.value.trim());
    const itens = [...document.querySelectorAll('.config-nav .config-item')];
    for (const item of itens) {
      const painel = document.querySelector(`[data-painel-config="${item.dataset.config}"]`);
      const texto = semAcento(`${item.textContent} ${painel?.textContent ?? ''}`);
      item.classList.toggle('filtrado', Boolean(termo) && !texto.includes(termo));
    }
    // Esconde o título do grupo quando nenhum item dele aparece
    for (const grupo of document.querySelectorAll('.config-nav .config-grupo')) {
      let el = grupo.nextElementSibling;
      let algum = false;
      while (el && !el.classList.contains('config-grupo')) {
        if (el.classList.contains('config-item') && !el.classList.contains('filtrado') && !el.classList.contains('hidden')) algum = true;
        el = el.nextElementSibling;
      }
      grupo.classList.toggle('filtrado', !algum);
    }
    document.getElementById('config-busca-vazia')?.classList.toggle('hidden',
      itens.some((i) => !i.classList.contains('filtrado') && !i.classList.contains('hidden')));
  };
  campo.addEventListener('input', filtrar);
  campo.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && campo.value) { ev.stopPropagation(); campo.value = ''; filtrar(); }
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    const primeiro = document.querySelector('.config-nav .config-item:not(.filtrado):not(.hidden)');
    if (primeiro) aoEscolher(primeiro.dataset.config);
  });
  return () => { campo.value = ''; filtrar(); };
}
