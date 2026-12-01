/**
 * alertas.js
 * Alertas que ficam na tela até a pessoa fechar (diferente do toast, que some sozinho).
 * Usados nos lembretes das anotações e nos avisos de pausa. Cada alerta pode tocar som,
 * mostrar notificação na área de trabalho e ter um botão de ação.
 */
import { escaparHtml, tocarNotificacao } from './utils.js';
import { notificar } from './notificacoes.js';

const acoes = new Map(); // id → função do botão

function caixa() {
  let el = document.getElementById('alertas-fixos');
  if (!el) {
    el = document.createElement('div');
    el.id = 'alertas-fixos';
    el.setAttribute('aria-live', 'assertive');
    document.body.appendChild(el);
    el.addEventListener('click', (ev) => {
      const fechar = ev.target.closest('[data-fechar-alerta]');
      const acao = ev.target.closest('[data-acao-alerta]');
      const id = (fechar ?? acao)?.closest('[data-alerta]')?.dataset.alerta;
      if (!id) return;
      if (acao) acoes.get(id)?.();
      fecharAlerta(id);
    });
  }
  return el;
}

/**
 * @param {object} a
 * @param {string} a.id         mesmo id substitui o alerta anterior
 * @param {string} a.titulo
 * @param {string} [a.texto]
 * @param {'info'|'aviso'|'perigo'|'sucesso'} [a.tipo]
 * @param {{rotulo: string, fn: Function}} [a.acao]
 * @param {boolean} [a.som]
 * @param {boolean} [a.desktop]  também como notificação do navegador
 */
export function mostrarAlerta({ id, titulo, texto = '', tipo = 'info', acao, som = true, desktop = true }) {
  fecharAlerta(id);
  const icone = { info: 'ℹ️', aviso: '⏰', perigo: '⚠️', sucesso: '✅' }[tipo] ?? 'ℹ️';
  if (acao) acoes.set(id, acao.fn);
  caixa().insertAdjacentHTML('beforeend', `
    <div class="alerta-fixo alerta-${tipo}" data-alerta="${escaparHtml(id)}" role="alert">
      <span class="alerta-icone" aria-hidden="true">${icone}</span>
      <div class="flex-1 min-w-0">
        <b class="block">${escaparHtml(titulo)}</b>
        ${texto ? `<p>${escaparHtml(texto)}</p>` : ''}
        ${acao ? `<button type="button" class="alerta-acao" data-acao-alerta>${escaparHtml(acao.rotulo)}</button>` : ''}
      </div>
      <button type="button" class="alerta-fechar" data-fechar-alerta title="Fechar">✕</button>
    </div>`);
  if (som) tocarNotificacao();
  if (desktop) notificar({ titulo, corpo: texto, tag: id, aoClicar: acao?.fn, forcar: true });
}

export function fecharAlerta(id) {
  acoes.delete(id);
  document.querySelector(`#alertas-fixos [data-alerta="${CSS.escape(id)}"]`)?.remove();
}
