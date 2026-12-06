/**
 * atencao.js
 * Garante que o aviso de pausa seja visto com a aba minimizada ou atrás de outra janela:
 *   • título da aba piscando ("(!) Pausa estourada") enquanto o LigaZap não está na frente;
 *   • ao voltar para a aba, faixa "Enquanto você estava em outra janela…" e o botão de pausa em destaque;
 *   • faixa fixa quando as notificações do navegador estão bloqueadas ou os alertas com o LigaZap fechado
 *     estão desligados, para ninguém ficar sem aviso sem saber.
 * Nada aqui guarda dado de paciente: só o título do aviso.
 */
import { escaparHtml, icone } from './utils.js';
import { permissao } from './notificacoes.js';

const $ = (id) => document.getElementById(id);
const tituloOriginal = () => document.title.replace(/^\(!\) .*? · /, '');
let base = '';
let pisca = null;
let perdidos = [];          // avisos que chegaram com a aba escondida
const fora = () => document.hidden || !document.hasFocus();

/** Chamado por todo alerta de pausa/lembrete. */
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

/**
 * Mostra (ou esconde) a faixa sobre as permissões de aviso.
 * @param {object} o
 * @param {() => Promise<boolean>} o.pushAtivo   alertas com o LigaZap fechado ligados neste navegador?
 * @param {() => Promise<{ok: boolean, motivo?: string}>} o.ativar
 * @param {boolean} o.pushSuportado
 */
export async function verificarPermissoes(o) {
  const el = $('aviso-alertas');
  if (!el) return;
  const p = permissao();
  let tipo = null;
  if (p === 'denied') tipo = 'bloqueado';
  else if (p === 'default') tipo = 'pedir';
  else if (p === 'granted' && o.pushSuportado && !(await o.pushAtivo())) tipo = 'push';
  let adiado = 0;
  try { adiado = Number(localStorage.getItem(CHAVE_ADIAR)) || 0; } catch { /* sem armazenamento */ }
  // Bloqueado não some com "Agora não": o atendente precisa saber que não vai ser avisado
  if (!tipo || (tipo !== 'bloqueado' && Date.now() < adiado)) { el.classList.add('hidden'); return; }
  const textos = {
    bloqueado: ['Notificações bloqueadas neste navegador',
      'Com a aba minimizada ou o LigaZap fechado, você NÃO verá o aviso de pausa. Clique no cadeado ao lado do endereço do site → Notificações → Permitir, e depois em "Já liberei".'],
    pedir: ['Ative os alertas de pausa',
      'Sem a permissão do navegador, o aviso de pausa só aparece com o LigaZap na frente. Ative para ser avisado com a aba minimizada ou o LigaZap fechado.'],
    push: ['Alertas com o LigaZap fechado desligados',
      'Com a aba aberta você é avisado normalmente. Ative para receber o aviso de pausa também com o LigaZap fechado (o navegador precisa ficar aberto em segundo plano).'],
  }[tipo];
  el.className = `aviso-alertas aviso-alertas-${tipo === 'bloqueado' ? 'perigo' : 'aviso'}`;
  el.innerHTML = `
    <span aria-hidden="true">${icone(tipo === 'bloqueado' ? 'alerta' : 'sino', 'w-5 h-5')}</span>
    <div class="flex-1 min-w-0"><b class="block">${escaparHtml(textos[0])}</b><p>${escaparHtml(textos[1])}</p></div>
    <div class="aviso-alertas-botoes">
      ${tipo === 'bloqueado'
    ? '<button type="button" class="btn btn-secundario" data-aviso="recheck">Já liberei</button>'
    : `<button type="button" class="btn btn-primario" data-aviso="ativar">Ativar alertas</button>
         <button type="button" class="btn btn-secundario" data-aviso="adiar">Agora não</button>`}
    </div>`;
  el.onclick = async (ev) => {
    const b = ev.target.closest('[data-aviso]');
    if (!b) return;
    if (b.dataset.aviso === 'adiar') {
      try { localStorage.setItem(CHAVE_ADIAR, String(Date.now() + 8 * 3600000)); } catch { /* sem armazenamento */ }
    } else if (b.dataset.aviso === 'ativar') {
      b.disabled = true;
      const r = await o.ativar();
      b.disabled = false;
      if (!r.ok && r.motivo) el.querySelector('p').textContent = r.motivo;
    }
    verificarPermissoes(o);
  };
}

/** Liga os vigias: volta para a aba, permissão mudada e clique na notificação do sistema. */
export function inicializarAtencao(opcoesPermissao) {
  document.addEventListener('visibilitychange', aoVoltar);
  window.addEventListener('focus', aoVoltar);
  $('btn-pausa')?.addEventListener('click', limparDestaquePausa);
  verificarPermissoes(opcoesPermissao);
  navigator.permissions?.query({ name: 'notifications' })
    .then((st) => { st.onchange = () => verificarPermissoes(opcoesPermissao); })
    .catch(() => {});
  // A permissão pode mudar pelo cadeado sem evento (Safari/Firefox): confere ao voltar para a aba
  document.addEventListener('visibilitychange', () => { if (!document.hidden) verificarPermissoes(opcoesPermissao); });
}
