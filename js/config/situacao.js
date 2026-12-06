/**
 * config/situacao.js
 * Configurações → Situação do sistema (admin): RPC situacao_sistema(). Mostra só contagens, horários, protocolos e
 * motivos de erro (nunca nomes ou textos de pacientes), em cartões com selo OK / Atenção / Problema.
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, icone } from '../utils.js';
import { $, aoClicar, avisarErro } from './comum.js';

let pronto = false;

const QUALIDADE = { GREEN: 'Alta', YELLOW: 'Média', RED: 'Baixa', UNKNOWN: 'Ainda sem avaliação' };
const SELO = { ok: 'Tudo certo', aviso: 'Atenção', perigo: 'Problema', neutro: 'Sem dados' };

function haQuanto(iso) {
  if (!iso) return 'nunca';
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'agora há pouco';
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `há ${h} h`;
  return `há ${Math.round(h / 24)} dias`;
}
const dataHora = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');

function cartao(nivel, titulo, iconeNome, linhas, extra = '') {
  return `
    <section class="situacao-cartao ${nivel}">
      <header><span class="situacao-icone">${icone(iconeNome, 'w-5 h-5')}</span><h5>${escaparHtml(titulo)}</h5>
        <span class="situacao-selo">${SELO[nivel]}</span></header>
      <dl>${linhas.map(([k, v]) => `<dt>${escaparHtml(k)}</dt><dd>${escaparHtml(String(v))}</dd>`).join('')}</dl>
      ${extra}
    </section>`;
}

function cartoesCanais(canais) {
  if (!canais.length) {
    return [cartao('aviso', 'Número do WhatsApp', 'whatsapp', [['Canais', 'Nenhum canal cadastrado']],
      '<p class="situacao-dica">Cadastre o número em Configurações → Canais.</p>')];
  }
  return canais.map((c) => {
    let nivel = 'ok';
    const dicas = [];
    if (c.status === 'inativo') { nivel = 'aviso'; dicas.push('Canal marcado como inativo.'); }
    if (!c.token) { nivel = 'perigo'; dicas.push('Sem token da Meta: grave em Configurações → Canais → Trocar token.'); }
    if (c.erro) { nivel = 'perigo'; dicas.push(`Última verificação: ${c.erro}`); }
    if (c.qualidade === 'RED' || ['FLAGGED', 'RESTRICTED'].includes(c.situacao_meta)) { nivel = 'perigo'; dicas.push('A Meta marcou o número com qualidade baixa ou restrição: reduza envios de modelos.'); }
    else if (c.qualidade === 'YELLOW' && nivel === 'ok') { nivel = 'aviso'; dicas.push('Qualidade média: evite modelos de marketing e envios em massa.'); }
    return cartao(nivel, `Número: ${c.nome}`, 'whatsapp', [
      ['Qualidade na Meta', QUALIDADE[c.qualidade] ?? (c.qualidade || 'Não verificada')],
      ['Situação na Meta', c.situacao_meta || 'Não verificada'],
      ['Token da Meta', c.token ? 'Gravado' : 'Não gravado'],
      ['Última mensagem recebida', haQuanto(c.ultima_recebida)],
      ['Última mensagem enviada', haQuanto(c.ultima_enviada)],
      ['Verificado na Meta', haQuanto(c.verificado_em)],
    ], dicas.length ? `<p class="situacao-dica">${dicas.map(escaparHtml).join('<br/>')}</p>` : '');
  });
}

function renderizar(s) {
  const e = s.envios ?? {};
  const nivelEnvios = e.presos > 0 || e.erros_24h > 0 ? 'perigo' : e.erros_7d > 0 ? 'aviso' : 'ok';
  const erros = (s.ultimos_erros ?? []).map((x) =>
    `<li><b>${escaparHtml(x.protocolo ?? '')}</b> · ${escaparHtml(dataHora(x.em))}<br/><span>${escaparHtml(x.motivo)}</span></li>`).join('');
  const ag = s.agendamentos ?? {};
  const integ = s.integracao;
  const al = s.alertas_pausa ?? {};
  const esp = s.espaco ?? {};
  const html = [
    ...cartoesCanais(s.canais ?? []),
    cartao(nivelEnvios, 'Envios de mensagens', 'enviar', [
      ['Com erro nas últimas 24 h', e.erros_24h ?? 0],
      ['Com erro nos últimos 7 dias', e.erros_7d ?? 0],
      ['Presos há mais de 5 min', e.presos ?? 0],
    ], erros ? `<p class="situacao-dica">Últimos erros (o motivo também aparece no aviso da própria mensagem, no chat):</p><ul class="situacao-erros">${erros}</ul>` : ''),
    cartao(ag.falhas_7d > 0 ? 'aviso' : 'ok', 'Mensagens agendadas (7 dias)', 'relogio', [
      ['Enviadas', ag.enviados_7d ?? 0],
      ['Ignoradas (janela, SAIR ou modo sem custo)', ag.ignorados_7d ?? 0],
      ['Com falha', ag.falhas_7d ?? 0],
    ]),
    integ
      ? cartao(!integ.ativa ? 'neutro' : integ.falhas_24h > 0 ? 'aviso' : 'ok', 'Integração da agenda', 'repetir', [
        ['Situação', integ.ativa ? 'Ligada' : 'Desligada'],
        ['Falhas nas últimas 24 h', integ.falhas_24h ?? 0],
        ['Último erro', integ.ultimo_erro ? `${integ.ultimo_erro} (${haQuanto(integ.ultimo_erro_em)})` : 'Nenhum'],
      ])
      : cartao('neutro', 'Integração da agenda', 'repetir', [['Situação', 'Não configurada']]),
    cartao(!al.ativos ? 'neutro' : al.com_alerta < al.usuarios ? 'aviso' : 'ok', 'Alerta de pausa no computador', 'computador', [
      ['Alertas da empresa', al.ativos ? 'Ativados' : 'Desativados'],
      ['Pessoas com o alerta ativo agora', `${al.com_alerta ?? 0} de ${al.usuarios ?? 0}`],
    ], al.ativos && al.com_alerta < al.usuarios ? '<p class="situacao-dica">Quem não tem o alerta ativo aparece em Configurações → Controles de Alertas.</p>' : ''),
    cartao(s.modo_sem_custo ? 'ok' : 'aviso', 'Custos da Meta', 'moeda', [
      ['Modo sem custo', s.modo_sem_custo ? 'Ativado (nada cobrado sai)' : 'Desativado (envios cobrados liberados)'],
    ]),
    cartao('neutro', 'Arquivos guardados', 'arquivo', [
      ['Arquivos de conversas', esp.arquivos ?? 0],
      ['Espaço ocupado', `${String(esp.arquivos_mb ?? 0).replace('.', ',')} MB`],
    ], '<p class="situacao-dica">O prazo de guarda (Configurações → Privacidade) apaga os arquivos antigos automaticamente.</p>'),
  ];
  $('situacao-conteudo').innerHTML = html.join('');
  $('situacao-conteudo').insertAdjacentHTML('beforeend', `<p class="situacao-rodape">Atualizado em ${escaparHtml(dataHora(s.agora))}.</p>`);
}

async function atualizar() {
  const { data, error } = await supabase.rpc('situacao_sistema');
  if (avisarErro(error)) return;
  renderizar(data ?? {});
}

export async function carregar() {
  if (!pronto) {
    aoClicar('btn-situacao-atualizar', atualizar, 'Atualizando…');
    pronto = true;
  }
  await atualizar();
}
