/**
 * atencao.js
 * Garante que os avisos do painel (lembretes e o alerta do gestor) sejam vistos com a aba minimizada:
 *   • título da aba piscando enquanto o LigaZap não está na frente;
 *   • ao voltar para a aba, faixa "Enquanto você estava em outra janela…";
 *   • faixa fixa no Windows quando o alerta de pausa no computador (LigaZap-Alerta-Pausa.exe), o único aviso
 *     de pausa do LigaZap, não está ativo.
 * Nada aqui guarda dado de paciente: só o título do aviso.
 */
import { escaparHtml, icone } from './utils.js';

const $ = (id) => document.getElementById(id);
const tituloOriginal = () => document.title.replace(/^\(!\) .*? · /, '');
let base = '';
let pisca = null;
let perdidos = [];          // avisos que chegaram com a aba escondida
const fora = () => document.hidden || !document.hasFocus();

/** Chamado pelos alertas com som do painel (lembretes e alerta do gestor). */
export function pedirAtencao(titulo, { pausa = true } = {}) {
  if (pausa) $('btn-pausa')?.classList.add('btn-atencao');
  if (!fora()) return;
  perdidos.push({ titulo, hora: new Date() });
  perdidos = perdidos.slice(-5);
  base ||= tituloOriginal();
  clearInterval(pisca);
  let ligado = false;
  pisca = setInterval(() => {
    ligado = !ligado;
    document.title = ligado ? `(!) ${titulo} · ${base}` : base;
  }, 1000);
}

/** O botão de pausa deixa de piscar quando a pessoa usa o menu ou volta da pausa. */
export function limparDestaquePausa() {
  $('btn-pausa')?.classList.remove('btn-atencao');
}

function aoVoltar() {
  if (fora()) return;
  if (pisca) { clearInterval(pisca); pisca = null; document.title = base || document.title; }
  if (!perdidos.length) return;
  const lista = perdidos;
  perdidos = [];
  let el = $('faixa-atencao');
  if (!el) {
    el = document.createElement('div');
    el.id = 'faixa-atencao';
    el.className = 'faixa-atencao';
    el.setAttribute('role', 'alert');
    document.body.appendChild(el);
    el.addEventListener('click', (ev) => { if (ev.target.closest('[data-fechar-faixa]')) el.remove(); });
  }
  const hora = (d) => d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  el.innerHTML = `
    <span class="faixa-atencao-icone" aria-hidden="true">${icone('alarme', 'w-6 h-6')}</span>
    <div class="flex-1 min-w-0">
      <b class="block">Enquanto você estava em outra janela</b>
      ${lista.map((p) => `<p>${hora(p.hora)} · ${escaparHtml(p.titulo)}</p>`).join('')}
    </div>
    <button type="button" class="btn btn-primario" data-fechar-faixa>Entendi</button>`;
  el.querySelector('button')?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- aviso de permissão
const CHAVE_ADIAR = 'ligazap.aviso-alertas';

const WINDOWS = /Windows/.test(navigator.userAgent) && !/Mobile/.test(navigator.userAgent);

/**
 * Mostra (ou esconde) a faixa "ninguém vai avisar você da pausa".
 * O aviso de pausa do LigaZap é só o do computador (LigaZap-Alerta-Pausa.exe, Windows): a faixa aparece no
 * Windows enquanto ele não está ativo. O navegador não avisa mais da pausa.
 * @param {object} o
 * @param {() => boolean} o.agenteAtivo       o .exe deu sinal há pouco?
 * @param {() => boolean} o.temAgente         já foi configurado alguma vez?
 * @param {() => void}    o.configurarAgente  abre a janela "Alerta de pausa no computador"
 * @param {() => boolean} [o.alertasAtivos]  alertas de pausa ligados na empresa (falso = sem faixa)
 */
export async function verificarPermissoes(o) {
  const el = $('aviso-alertas');
  if (!el) return;
  // Com os alertas de pausa desligados pela empresa, não há aviso de pausa para cobrar
  const tipo = !WINDOWS || o.agenteAtivo?.() || o.alertasAtivos?.() === false ? null : o.temAgente?.() ? 'agente-off' : 'agente';
  let adiado = 0;
  try { adiado = Number(localStorage.getItem(CHAVE_ADIAR)) || 0; } catch { /* sem armazenamento */ }
  if (!tipo || Date.now() < adiado) { el.classList.add('hidden'); return; }
  const textos = {
    agente: ['Instale o alerta de pausa no computador',
      'Os avisos de pausa do LigaZap chegam pelo alerta do computador: 10 minutos antes, no horário da pausa e ao fim do tempo, por cima de todas as janelas e com som. Leva 1 minuto.'],
    'agente-off': ['Alerta de pausa do computador desligado',
      'Seu alerta de pausa não deu sinal nos últimos minutos e você não será avisado da pausa. Abra o "LigaZap-Alerta-Pausa" no menu Iniciar (ou reinicie o computador).'],
  }[tipo];
  el.className = 'aviso-alertas aviso-alertas-aviso';
  el.innerHTML = `
    <span aria-hidden="true">${icone('computador', 'w-5 h-5')}</span>
    <div class="flex-1 min-w-0"><b class="block">${escaparHtml(textos[0])}</b><p>${escaparHtml(textos[1])}</p></div>
    <div class="aviso-alertas-botoes">
      <button type="button" class="btn btn-primario" data-aviso="agente">${tipo === 'agente' ? 'Configurar agora' : 'Ver como ligar'}</button>
      <button type="button" class="btn btn-secundario" data-aviso="adiar">Agora não</button>
    </div>`;
  el.onclick = (ev) => {
    const b = ev.target.closest('[data-aviso]');
    if (!b) return;
    if (b.dataset.aviso === 'agente') { o.configurarAgente(); return; }
    try { localStorage.setItem(CHAVE_ADIAR, String(Date.now() + 8 * 3600000)); } catch { /* sem armazenamento */ }
    verificarPermissoes(o);
  };
}

/** Liga os vigias: volta para a aba, permissão mudada e clique na notificação do sistema. */
export function inicializarAtencao(opcoesPermissao) {
  document.addEventListener('visibilitychange', aoVoltar);
  window.addEventListener('focus', aoVoltar);
  $('btn-pausa')?.addEventListener('click', limparDestaquePausa);
  verificarPermissoes(opcoesPermissao);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) verificarPermissoes(opcoesPermissao); });
}
