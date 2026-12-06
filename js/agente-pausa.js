/**
 * agente-pausa.js
 * Alerta de pausa no computador (LigaZap-Alerta-Pausa.exe). É ele quem avisa da pausa: roda na bandeja do
 * Windows, fora do navegador, e por isso funciona com a aba minimizada, o navegador fechado ou as
 * notificações do navegador bloqueadas.
 *
 * É o ÚNICO aviso de pausa do LigaZap (o site não alerta mais a pausa). Aqui ficam:
 *   • a janela "Alerta de pausa no computador" (Configurações → Minhas preferências): baixar o .exe JÁ CONFIGURADO
 *     (o painel acrescenta a configuração no fim do .exe publicado; o programa lê, instala-se sem ela e apaga o
 *     arquivo baixado), ou programa e ligazap-alerta.json separados; lista de computadores e remover.
 *     O .exe 1.4.0 ou mais novo se atualiza sozinho (agente/versao.json + SHA-256).
 *   • o estado "o alerta está ativo?" (último contato < 2,5 min), usado pela faixa de aviso quando ninguém está
 *     avisando a pessoa e para os lembretes não tocarem em dobro.
 *
 * Segurança: o token sai do banco UMA vez (gerar_agente_pausa) e vai direto para o arquivo baixado; nunca
 * aparece na tela nem fica no navegador. O banco guarda só o hash (sha256). O token só lê o estado da pausa
 * da própria pessoa pelo backend (/api/agente-pausa); não dá acesso a conversas nem a pacientes.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, icone, formatarDataHora, confirmar, perguntar } from './utils.js';

const $ = (id) => document.getElementById(id);
export const API_AGENTE = 'https://whatsapp-ligazap.vercel.app/api/agente-pausa';
const ONLINE_MS = 150000;   // o .exe consulta a cada 20 s e o banco anota o contato a cada 45 s
const ARQUIVO_EXE = 'agente/LigaZap-Alerta-Pausa.exe';

let ctx = null;
let agentes = [];
let intervalos = { aviso: 5, repetir: 2, previa: 10 };
let ultimoAtivo = null;
// Chaves da empresa (Configurações → Controles de Pausas / Controles de Alertas)
let controles = { pausas: true, alertas: true };
let ultimosControles = '';

const valido = (a) => !a.revogado_em && new Date(a.expira_em) > new Date();
const online = (a) => valido(a) && a.ultimo_uso_em && Date.now() - new Date(a.ultimo_uso_em).getTime() < ONLINE_MS;

/** Algum computador desta pessoa está com o alerta rodando agora? */
export const agenteAtivo = () => agentes.some(online);
/** A pessoa já gerou configuração (mesmo que o alerta esteja desligado agora)? */
export const temAgente = () => agentes.some(valido);
/** Minutos do aviso antes da pausa (previa), antes do fim (aviso) e de repetição do excedido (da empresa; usados pelo .exe). */
export const intervalosAlerta = () => intervalos;
/** Pausa pelo LigaZap (pausas) e alerta de pausa no computador (alertas) ligados nesta empresa? */
export const controlesPausa = () => controles;
/** Atualiza na hora depois que o gestor muda uma chave (sem esperar a próxima leitura). */
export function definirControles(novos) {
  controles = { ...controles, ...novos };
  ultimosControles = JSON.stringify(controles);
  ctx?.aoMudar?.();
}

/**
 * @param {object} o
 * @param {() => object} o.perfil
 * @param {() => void} [o.aoMudar]  chamado quando o alerta liga/desliga (atualiza a faixa de aviso)
 */
export function inicializarAgentePausa(o) {
  ctx = o;
  $('opcao-agente-pausa')?.addEventListener('click', abrirAgentePausa);
  $('lista-agentes-pausa')?.addEventListener('click', cliqueLista);
  $('btn-gerar-agente')?.addEventListener('click', () => gerar(false));
  $('btn-baixar-agente')?.addEventListener('click', () => gerar(true));
  carregar();
  setInterval(carregar, 60000);
}

export async function carregar() {
  const p = ctx?.perfil();
  if (!p) return;
  const [ag, em] = await Promise.all([
    supabase.from('agentes_pausa').select('id, nome, criado_em, expira_em, ultimo_uso_em, versao, revogado_em')
      .eq('usuario_id', p.id).order('criado_em', { ascending: false }),
    supabase.from('empresas').select('alerta_pausa_aviso_min, alerta_pausa_repetir_min, alerta_pausa_previa_min, pausas_ativas, alertas_pausa_ativos').maybeSingle(),
  ]);
  if (!ag.error) agentes = ag.data ?? [];
  if (!em.error && em.data) {
    intervalos = { aviso: em.data.alerta_pausa_aviso_min ?? 5, repetir: em.data.alerta_pausa_repetir_min ?? 2, previa: em.data.alerta_pausa_previa_min ?? 10 };
    controles = { pausas: em.data.pausas_ativas !== false, alertas: em.data.alertas_pausa_ativos !== false };
  }
  const ativo = agenteAtivo();
  const chaves = JSON.stringify(controles);
  if (ativo !== ultimoAtivo || chaves !== ultimosControles) { ultimoAtivo = ativo; ultimosControles = chaves; ctx.aoMudar?.(); }
  if (!$('modal-agente-pausa')?.classList.contains('hidden')) renderizar();
}

// ---------------------------------------------------------------- janela
export async function abrirAgentePausa() {
  document.getElementById('menu-perfil')?.classList.add('hidden');
  renderizar();
  abrirModal($('modal-agente-pausa'));
  carregar();
  // Versão publicada pelo CI (com o sha256 para quem quiser conferir o arquivo)
  try {
    const r = await fetch('agente/versao.json', { cache: 'no-store' });
    if (r.ok) {
      const v = await r.json();
      $('agente-versao').textContent = `Versão ${String(v.versao ?? '').slice(0, 20)} · ${Math.round((v.bytes ?? 0) / 1024)} KB · SHA-256 ${String(v.sha256 ?? '').slice(0, 64)}`;
    }
  } catch { /* sem versao.json (ambiente local): segue sem */ }
}

function renderizar() {
  const ativo = agenteAtivo();
  const tem = temAgente();
  const st = $('agente-situacao');
  st.className = `agente-situacao ${ativo ? 'ok' : tem ? 'aviso' : 'perigo'}`;
  st.innerHTML = `${icone(ativo ? 'check_circulo' : 'alerta', 'w-5 h-5')}<div class="min-w-0"><b class="block">${
    ativo ? 'Alerta de pausa ativo neste usuário'
      : tem ? 'Alerta de pausa configurado, mas desligado'
        : 'Alerta de pausa ainda não configurado'}</b><p>${
    ativo ? 'O LigaZap-Alerta-Pausa está rodando: ele avisa antes e no horário da sua pausa, perto do fim e se o tempo for excedido, mesmo com o navegador fechado.'
      : tem ? 'Nenhum computador seu deu sinal nos últimos minutos. Abra o "LigaZap-Alerta-Pausa" no menu Iniciar ou reinicie o computador (ele liga sozinho com o Windows).'
        : 'Os avisos de pausa do LigaZap chegam só por ele: sem o alerta instalado, você não é avisado da pausa. Siga os 3 passos abaixo (uma vez por computador).'}</p></div>`;
  const lista = agentes.filter(valido);
  $('lista-agentes-pausa').innerHTML = lista.length ? lista.map((a) => `
    <div class="agente-linha">
      <span class="agente-ponto ${online(a) ? 'on' : ''}" title="${online(a) ? 'Ativo agora' : 'Sem sinal'}"></span>
      <div class="flex-1 min-w-0">
        <b class="block truncate">${escaparHtml(a.nome)}</b>
        <small class="text-suave">${online(a) ? 'Ativo agora' : a.ultimo_uso_em ? `Último sinal: ${escaparHtml(formatarDataHora(a.ultimo_uso_em))}` : 'Ainda não foi aberto'}${
          a.versao ? ` · versão ${escaparHtml(a.versao)}` : ''} · vale até ${escaparHtml(new Date(a.expira_em).toLocaleDateString('pt-BR'))}</small>
      </div>
      <button type="button" class="btn btn-secundario btn-sm" data-revogar-agente="${escaparHtml(a.id)}">Remover</button>
    </div>`).join('')
    : '<p class="text-sm text-suave">Nenhum computador configurado.</p>';
}

/** Nome sugerido: sistema + navegador (a pessoa troca por "Recepção 2", por exemplo). */
function nomeSugerido() {
  const ua = navigator.userAgent;
  const so = /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Computador';
  return `${so} de ${String(ctx.perfil().codinome || ctx.perfil().nome || '').split(' ')[0]}`.trim().slice(0, 60);
}

function baixar(partes, nome, tipo) {
  const url = URL.createObjectURL(new Blob(partes, { type: tipo }));
  const a = Object.assign(document.createElement('a'), { href: url, download: nome });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Configuração no fim do .exe (o .exe 1.4.0+ procura este trecho nos últimos 64 KB do próprio arquivo). */
function configEmbutida(cfg) {
  const bytes = new TextEncoder().encode(JSON.stringify(cfg));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return new TextEncoder().encode(`\r\nLIGAZAP-CONFIG:${btoa(bin)}:LIGAZAP-FIM\r\n`);
}

/** @param {boolean} comPrograma  true = .exe já configurado; false = só o ligazap-alerta.json */
async function gerar(comPrograma) {
  const nome = await perguntar('Nome deste computador\n\nDê um nome para reconhecer este computador na lista (ex.: "Recepção 2").', {
    valor: nomeSugerido(), ok: comPrograma ? 'Baixar o alerta' : 'Gerar e baixar', max: 60,
  });
  if (nome == null) return;
  const b = $(comPrograma ? 'btn-baixar-agente' : 'btn-gerar-agente');
  const texto = b.textContent;
  b.disabled = true;
  b.textContent = 'Preparando…';
  try {
    // Primeiro o programa (se o site não tiver o .exe, nenhuma configuração é criada à toa)
    let exe = null;
    if (comPrograma) {
      try {
        const r = await fetch(ARQUIVO_EXE, { cache: 'no-store' });
        if (!r.ok) throw new Error(String(r.status));
        exe = await r.arrayBuffer();
        if (exe.byteLength < 10000 || new Uint8Array(exe, 0, 2).join() !== '77,90') throw new Error('arquivo inválido'); // "MZ"
      } catch {
        return toast('Não foi possível baixar o programa agora. Tente de novo em instantes ou use "Outra forma".', 'erro', 7000);
      }
    }
    const { data, error } = await supabase.rpc('gerar_agente_pausa', { p_nome: nome.trim() || null });
    if (error) return toast(error.message, 'erro', 6000);
    const p = ctx.perfil();
    const cfg = {
      tipo: 'ligazap-alerta-pausa',
      versao: 1,
      api: API_AGENTE,
      painel: new URL('dashboard.html', location.href).href,
      token: data.token,
      operador: p.codinome || p.nome || '',
      empresa: p.empresa?.nome ?? '',
      computador: data.nome,
      gerado_em: new Date().toISOString(),
    };
    // O token vai direto para o arquivo: não aparece na tela e não fica guardado no navegador
    if (comPrograma) {
      baixar([exe, configEmbutida(cfg)], 'LigaZap-Alerta-Pausa.exe', 'application/octet-stream');
      toast('Alerta baixado. Abra o arquivo LigaZap-Alerta-Pausa.exe: ele se instala sozinho, já ligado ao seu usuário.', 'sucesso', 9000);
    } else {
      baixar([JSON.stringify(cfg, null, 2)], 'ligazap-alerta.json', 'application/json');
      toast('Configuração baixada. Agora abra o LigaZap-Alerta-Pausa.exe: ele encontra o arquivo em Downloads, guarda cifrado e apaga o original.', 'sucesso', 9000);
    }
    await carregar();
  } finally {
    b.disabled = false;
    b.textContent = texto;
  }
}

async function cliqueLista(ev) {
  const b = ev.target.closest('[data-revogar-agente]');
  if (!b) return;
  const a = agentes.find((x) => x.id === b.dataset.revogarAgente);
  if (!await confirmar(`Remover "${a?.nome ?? 'computador'}"?\n\nO alerta desse computador para de funcionar na hora (a configuração deixa de valer). Para usar de novo, gere outra configuração.`, { ok: 'Remover', perigo: true })) return;
  b.disabled = true;
  const { error } = await supabase.rpc('revogar_agente_pausa', { p_id: b.dataset.revogarAgente });
  if (error) { b.disabled = false; return toast(error.message, 'erro', 6000); }
  toast('Computador removido.', 'info', 3000);
  carregar();
}

export { ARQUIVO_EXE };
