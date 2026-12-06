/**
 * alertas.js
 * Alertas que ficam na tela até a pessoa fechar (diferente do toast, que some sozinho).
 * Usados nos lembretes e no alerta do gestor (alguém passou do tempo de pausa). Os avisos da PRÓPRIA pausa
 * não passam por aqui: são só do LigaZap-Alerta-Pausa.exe. Cada alerta pode tocar som, mostrar notificação na
 * área de trabalho e ter um botão de ação. Com o .exe ativo, os lembretes ficam só na tela (ele toca e mostra).
 */
import { escaparHtml, tocarNotificacao, tocarAlerta, icone as svgIcone, temIcone } from './utils.js';
import { notificar } from './notificacoes.js';
import { pedirAtencao } from './atencao.js';

const acoes = new Map(); // id → função do botão
let agenteCuida = () => false;

/** O painel informa se o alerta de pausa no computador está ativo (ele assume som e janela). */
export function definirAgentePausa(fn) { agenteCuida = fn; }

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
 * @param {boolean|'pausa'|'lembrete'|'aviso'} [a.som]  true = som de mensagem; texto = som de alerta desse tipo
 * @param {boolean} [a.desktop]  também como notificação do navegador
 * @param {string} [a.tagDesktop] tag da notificação do sistema (a mesma do Web Push substitui em vez de duplicar)
 */
export function mostrarAlerta({ id, titulo, texto = '', tipo = 'info', acao, som = true, desktop = true, corpoDesktop, tagDesktop }) {
  fecharAlerta(id);
  if (som === 'pausa' && !String(id).startsWith('pausa-gestor') && agenteCuida()) { som = false; desktop = false; }
  const icone = svgIcone({ info: 'info', aviso: 'alarme', perigo: 'alerta', sucesso: 'check_circulo' }[tipo] ?? 'info', 'w-6 h-6');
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
  if (typeof som === 'string') tocarAlerta(som); else if (som) tocarNotificacao();
  // Na área de trabalho, quem chama pode trocar o texto (ex.: não expor o conteúdo de uma anotação)
  // (clicar na notificação só traz o LigaZap para a frente: a ação fica no botão do alerta)
  if (desktop) notificar({ titulo, corpo: corpoDesktop ?? texto, tag: tagDesktop ?? id, forcar: true });
  // Aviso de pausa com a aba escondida: título piscando e faixa ao voltar
  if (som === 'pausa') pedirAtencao(titulo, { pausa: /^pausa-(?!gestor)/.test(String(id)) });
}

export function fecharAlerta(id) {
  acoes.delete(id);
  document.querySelector(`#alertas-fixos [data-alerta="${CSS.escape(id)}"]`)?.remove();
}

// ---------------------------------------------------------------- alerta central
let somCentral = null;

/**
 * Alerta no MEIO da tela, com fundo escurecido, para o que exige atenção total (hora da pausa,
 * pausa estourada). Toca som a cada 8 s até alguém escolher um botão. Só um por vez.
 * @param {object} a
 * @param {string} a.titulo
 * @param {string} [a.texto]
 * @param {string} [a.icone]
 * @param {'info'|'aviso'|'perigo'} [a.tipo]
 * @param {Array<{rotulo: string, fn?: Function, primario?: boolean}>} a.botoes
 * @param {string} [a.tagDesktop]  tag da notificação do sistema (a mesma do Web Push)
 * @param {boolean} [a.pausa]       destaca o botão de pausa (falso nos lembretes)
 * @param {'pausa'|'lembrete'|'aviso'} [a.som]  som repetido a cada 8 s
 */
export function mostrarAlertaCentral({ titulo, texto = '', icone = 'alarme', tipo = 'aviso', botoes = [], tagDesktop = 'alerta-central', pausa = true, som = 'pausa' }) {
  fecharAlertaCentral();
  const el = document.createElement('div');
  el.id = 'alerta-central';
  el.className = `alerta-central alerta-${tipo}`;
  el.setAttribute('role', 'alertdialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-labelledby', 'alerta-central-titulo');
  el.innerHTML = `
    <div class="alerta-central-caixa">
      <div class="alerta-central-icone" aria-hidden="true">${temIcone(icone) ? svgIcone(icone, 'w-14 h-14') : escaparHtml(icone)}</div>
      <h2 id="alerta-central-titulo">${escaparHtml(titulo)}</h2>
      ${texto ? `<p>${escaparHtml(texto)}</p>` : ''}
      <div class="alerta-central-botoes">
        ${botoes.map((b, i) => `<button type="button" class="btn ${b.primario ? 'btn-primario' : 'btn-secundario'}" data-botao-central="${i}">${escaparHtml(b.rotulo)}</button>`).join('')}
      </div>
    </div>`;
  el.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-botao-central]');
    if (!b) return;
    const botao = botoes[Number(b.dataset.botaoCentral)];
    fecharAlertaCentral();
    botao?.fn?.();
  });
  document.body.appendChild(el);
  el.querySelector('.btn-primario, .btn')?.focus();
  pedirAtencao(titulo, { pausa });
  if (agenteCuida()) return; // o alerta do computador já tocou e abriu a janela dele
  // Toque do tipo do alerta, repetido a cada 8 s até a pessoa responder
  tocarAlerta(som);
  somCentral = setInterval(() => tocarAlerta(som), 8000);
  notificar({ titulo, corpo: texto, tag: tagDesktop, forcar: true });
}

export function fecharAlertaCentral() {
  clearInterval(somCentral);
  somCentral = null;
  document.getElementById('alerta-central')?.remove();
}
