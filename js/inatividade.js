/**
 * inatividade.js
 * Saída por inatividade (Configurações → Saída por inatividade; empresas.sessao_inatividade_min, nulo = desligado).
 * Conta como uso: mouse, teclado, toque ou rolagem em QUALQUER aba do LigaZap deste navegador (a hora do último uso
 * fica em localStorage, então uma aba parada não derruba quem está usando outra) e a transcrição de ligação ativa.
 * Um minuto antes, aparece um aviso com contagem regressiva e "Continuar conectado"; no fim, sai e volta ao login.
 */
import { supabase } from './supabase-client.js';
import { definirStatusOnline } from './auth.js';
import { escaparHtml } from './utils.js';
import { limparSessaoTela } from './sessao-tela.js';

const CHAVE = 'ligazap.atividade';
const AVISO_MS = 60 * 1000;
let opcoes = null;
let ultimo = Date.now();
let gravadoEm = 0;
let saindo = false;

function lerUltimo() {
  let outro = 0;
  try { outro = Number(localStorage.getItem(CHAVE)) || 0; } catch { /* sem armazenamento: só esta aba conta */ }
  return Math.max(ultimo, outro);
}

function registrar() {
  ultimo = Date.now();
  if (ultimo - gravadoEm > 10 * 1000) {   // grava no máximo a cada 10 s (outras abas leem)
    gravadoEm = ultimo;
    try { localStorage.setItem(CHAVE, String(ultimo)); } catch { /* ignora */ }
  }
  esconderAviso();
}

function aviso() {
  let el = document.getElementById('aviso-inatividade');
  if (!el) {
    el = document.createElement('div');
    el.id = 'aviso-inatividade';
    el.className = 'aviso-inatividade hidden';
    el.setAttribute('role', 'alertdialog');
    el.setAttribute('aria-live', 'assertive');
    el.innerHTML = `
      <div class="aviso-inatividade-caixa">
        <h3>Você ainda está aí?</h3>
        <p>Por segurança, o LigaZap fecha a sessão depois de um tempo sem uso. Saindo em <b id="aviso-inatividade-seg">60</b> segundos.</p>
        <div class="flex gap-2 justify-end mt-3">
          <button type="button" class="btn btn-secundario" data-inatividade="sair">Sair agora</button>
          <button type="button" class="btn btn-primario" data-inatividade="ficar">Continuar conectado</button>
        </div>
      </div>`;
    el.addEventListener('click', (ev) => {
      const acao = ev.target.closest('[data-inatividade]')?.dataset.inatividade;
      if (acao === 'ficar') { gravadoEm = 0; registrar(); }
      if (acao === 'sair') sair();
    });
    document.body.appendChild(el);
  }
  return el;
}

function esconderAviso() {
  document.getElementById('aviso-inatividade')?.classList.add('hidden');
}

async function sair() {
  if (saindo) return;
  saindo = true;
  limparSessaoTela();
  try { await definirStatusOnline(false); } catch { /* segue mesmo assim */ }
  try { await supabase.auth.signOut({ scope: 'local' }); } catch { /* segue */ }
  const marca = new URLSearchParams(location.search).get('empresa');
  location.replace(`index.html?saiu=inatividade${marca ? `&empresa=${encodeURIComponent(marca)}` : ''}`);
}

function verificar() {
  const minutos = Number(opcoes.minutos?.()) || 0;
  if (!minutos || saindo) return esconderAviso();
  if (opcoes.emUso?.()) return registrar();
  const limite = minutos * 60 * 1000;
  const parado = Date.now() - lerUltimo();
  if (parado >= limite) return sair();
  if (parado >= limite - AVISO_MS) {
    const el = aviso();
    el.classList.remove('hidden');
    const seg = Math.max(0, Math.ceil((limite - parado) / 1000));
    const alvo = document.getElementById('aviso-inatividade-seg');
    if (alvo) alvo.textContent = escaparHtml(String(seg));
  } else {
    esconderAviso();
  }
}

/**
 * @param {object} o
 * @param {() => number|null} o.minutos  tempo configurado pela empresa (nulo/0 = desligado)
 * @param {() => boolean} [o.emUso]      algo em andamento que conta como uso (ex.: transcrição de ligação)
 */
export function iniciarInatividade(o) {
  opcoes = o;
  registrar();
  const aoUsar = () => { if (Date.now() - ultimo > 1000) registrar(); };
  for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll']) {
    window.addEventListener(ev, aoUsar, { passive: true, capture: true });
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) verificar(); });
  setInterval(verificar, 1000);
}
