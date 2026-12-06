/**
 * config/custos.js
 * Configurações → Custos da Meta (admin): liga e desliga o modo sem custo (empresas.modo_sem_custo).
 * Com o modo ligado, o banco recusa os envios que a Meta cobraria (privado.fn_exigir_envio_gratuito) e o painel
 * esconde ou trava as opções pagas (js/empresa-atual.js).
 */
import { confirmar, icone, toast } from '../utils.js';
import { $, lerEmpresa, salvarEmpresa } from './comum.js';

let ctx = null;
let pronto = false;
let ligado = true;

const TEXTOS = {
  ligado: 'Nenhuma mensagem cobrada sai do LigaZap: a equipe responde normalmente, mas não inicia conversa nem agenda mensagem para quem não escreveu nas últimas 24 h, e os modelos de marketing e autenticação ficam escondidos.',
  desligado: 'Os envios cobrados estão liberados: iniciar conversa, mensagens agendadas e lembrete na véspera para qualquer paciente, e modelos de marketing e autenticação. A Meta cobra cada um deles da forma de pagamento cadastrada no WhatsApp Manager.',
};

function renderizar() {
  const el = $('controle-custo');
  el.classList.toggle('desligado', !ligado);
  el.innerHTML = `
    <span class="controle-icone" aria-hidden="true">${icone('moeda', 'w-5 h-5')}</span>
    <div class="flex-1 min-w-0">
      <div class="flex flex-wrap items-center gap-2"><b>Modo sem custo</b>
        <span class="controle-situacao">${ligado ? 'Ativado' : 'Desativado'}</span></div>
      <p>${ligado ? TEXTOS.ligado : TEXTOS.desligado}</p>
    </div>
    <div class="controle-botoes" role="group" aria-label="Modo sem custo">
      <button type="button" data-ligar="1" class="${ligado ? 'ativo' : ''}" aria-pressed="${ligado}">Ativar</button>
      <button type="button" data-ligar="0" class="${ligado ? '' : 'ativo'}" aria-pressed="${!ligado}">Desativar</button>
    </div>`;
}

async function mudar(ev) {
  const b = ev.target.closest('[data-ligar]');
  if (!b || b.disabled || b.classList.contains('ativo')) return;
  const ligar = b.dataset.ligar === '1';
  if (!ligar && !await confirmar('Desativar o modo sem custo?\n\nA equipe passa a poder enviar mensagens que a Meta cobra (iniciar conversa fora das 24 h, agendamentos, lembretes e modelos de marketing). Confira antes se há forma de pagamento cadastrada na Meta.', { ok: 'Desativar', perigo: true })) return;
  b.disabled = true;
  try {
    if (!await salvarEmpresa(ctx.perfil().empresa_id, { modo_sem_custo: ligar })) return;
    ligado = ligar;
    ctx.aoMudarEmpresa?.({ modo_sem_custo: ligar });
    toast(ligar ? 'Modo sem custo ativado: nenhuma mensagem cobrada sai do LigaZap.' : 'Modo sem custo desativado.', ligar ? 'sucesso' : 'info', 5000);
  } finally {
    renderizar();
  }
}

export async function carregar(opcoes) {
  ctx = opcoes;
  if (!pronto) {
    $('controle-custo').addEventListener('click', mudar);
    pronto = true;
  }
  const emp = await lerEmpresa(ctx.perfil().empresa_id, 'modo_sem_custo');
  ligado = emp.modo_sem_custo !== false;
  renderizar();
}
