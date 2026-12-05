/**
 * config/historico.js
 * Configurações → Histórico de alterações (admin): quem mudou cada configuração, quando,
 * e o valor anterior e o novo. Gravado pelo banco (trigger); ninguém altera. Guarda 1 ano.
 */
import { supabase } from '../supabase-client.js';
import { escaparHtml, toast, formatarDataHora } from '../utils.js';
import { FUSOS } from './empresa.js';

const NOME_FUSO = Object.fromEntries(FUSOS);

const $ = (id) => document.getElementById(id);
const POR_PAGINA = 50;
let pronto = false;
let ultimoId = null;

export const SECOES = {
  empresas: 'Empresa e mensagens automáticas', departamentos: 'Equipes', usuario_departamentos: 'Membros das equipes',
  canais: 'Canais', usuarios: 'Usuários', convites: 'Convites', respostas_rapidas: 'Respostas rápidas',
  etiquetas: 'Etiquetas', motivos: 'Motivos e pausas', campos_personalizados: 'Variáveis', feriados: 'Feriados',
  pausas_escala: 'Escala de pausas', menu_opcoes: 'Menu de boas-vindas', integracoes_api: 'Integração da agenda',
};

const CAMPOS = {
  base_url: 'URL da API', operacoes: 'Operações', nome: 'Nome', fuso: 'Fuso horário', plano: 'Plano', ativa: 'Ativa', saudacao_automatica: 'Saudação ao assumir', mensagem_transferencia: 'Aviso de transferência', mensagem_encerramento: 'Mensagem de encerramento', alta_demanda_limite: 'Alta demanda (pessoas na fila)', alta_demanda_mensagem: 'Aviso de alta demanda',
  fila_mensagem: 'Mensagem da fila', fila_intervalo_min: 'Intervalo da fila (min)', horario_inicio: 'Início do expediente',
  horario_fim: 'Fim do expediente', dias_semana: 'Dias de atendimento', mensagem_fora_expediente: 'Mensagem fora do expediente',
  mensagem_feriado: 'Mensagem de feriado', nps_ativo: 'Pesquisa NPS', nps_pergunta: 'Pergunta do NPS',
  nps_agradecimento: 'Agradecimento do NPS', assinar_mensagens: 'Assinar mensagens', retencao_dias: 'Prazo de guarda (dias)',
  confirmar_leitura: 'Ticks azuis e "digitando…"', cor_identificacao: 'Cor', funcao: 'Função', ativo: 'Ativo',
  codinome: 'Codinome', ramal: 'Ramal', atalho: 'Atalho', conteudo: 'Texto', grupo: 'Grupo', tipo: 'Tipo', ordem: 'Ordem',
  pesquisa_nps: 'Envia NPS', duracao_max_min: 'Duração máxima (min)', rotulo: 'Nome', data: 'Data', anual: 'Repete todo ano',
  horario: 'Horário', duracao_min: 'Duração (min)', dias: 'Dias', numero_whatsapp: 'Número', phone_number_id_meta: 'Phone number ID',
  waba_id_meta: 'WABA', status: 'Situação', token: 'Token da Meta', email: 'E-mail', recebendo: 'Recebendo conversas', cor: 'Cor',
  saudacao: 'Saudação', inatividade_min: 'Encerrar após (min sem resposta)', inatividade_mensagem: 'Mensagem de inatividade',
  inatividade_motivo_id: 'Motivo da inatividade', menu_ativo: 'Menu de boas-vindas', menu_mensagem: 'Mensagem do menu',
  distribuicao_automatica: 'Distribuição automática', optout_mensagem: 'Resposta ao SAIR', optin_mensagem: 'Resposta ao VOLTAR', alerta_espera_min: 'Alerta de demora (min)', numero: 'Número', resposta: 'Resposta', usuario_id: 'Pessoa', departamento_id: 'Equipe', motivo_id: 'Pausa',
};
const DIAS = ['', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];
const ACOES = { criou: 'criou', alterou: 'alterou', apagou: 'apagou' };

function valor(v, campo) {
  if (v === null || v === undefined || v === '') return '<i class="text-suave">vazio</i>';
  if (typeof v === 'boolean') return v ? 'Sim' : 'Não';
  if (Array.isArray(v)) return escaparHtml(campo === 'dias_semana' || campo === 'dias' ? v.map((d) => DIAS[d] ?? d).join(', ') || 'nenhum' : v.join(', '));
  if (campo === 'fuso' && NOME_FUSO[v]) return escaparHtml(NOME_FUSO[v]);
  const t = String(v);
  if (/^\d{2}:\d{2}:\d{2}$/.test(t)) return t.slice(0, 5);
  const curto = t.length > 90 ? `${t.slice(0, 90)}…` : t;
  return `<span title="${escaparHtml(t)}">“${escaparHtml(curto)}”</span>`;
}

function linha(r) {
  const mudancas = Object.entries(r.alteracoes ?? {}).map(([campo, { de, para }]) =>
    `<li><b>${escaparHtml(CAMPOS[campo] ?? campo)}:</b> ${valor(de, campo)} → ${valor(para, campo)}</li>`).join('');
  return `
    <div class="historico-linha">
      <div class="flex items-baseline justify-between gap-3 flex-wrap">
        <span class="text-sm"><b>${escaparHtml(r.usuario_nome ?? 'Sistema')}</b> ${ACOES[r.acao] ?? escaparHtml(r.acao)}
          ${r.item ? `<b>${escaparHtml(r.item)}</b>` : ''} <span class="selo-secao">${escaparHtml(SECOES[r.secao] ?? r.secao)}</span></span>
        <small class="text-suave">${formatarDataHora(r.criado_em)}</small>
      </div>
      ${mudancas ? `<ul class="historico-mudancas">${mudancas}</ul>` : ''}
    </div>`;
}

async function buscar(continuar = false) {
  let q = supabase.from('config_registros')
    .select('id, usuario_nome, secao, acao, item, alteracoes, criado_em')
    .order('id', { ascending: false }).limit(POR_PAGINA);
  const secao = $('historico-secao').value;
  if (secao) q = q.eq('secao', secao);
  const pessoa = $('historico-pessoa').value.trim();
  if (pessoa) q = q.ilike('usuario_nome', `%${pessoa.replace(/[%_\\]/g, '')}%`);
  if (continuar && ultimoId) q = q.lt('id', ultimoId);
  const { data, error } = await q;
  if (error) return toast(error.message, 'erro');
  const lista = data ?? [];
  ultimoId = lista.at(-1)?.id ?? ultimoId;
  const html = lista.map(linha).join('');
  if (continuar) $('lista-historico').insertAdjacentHTML('beforeend', html);
  else $('lista-historico').innerHTML = html || '<p class="text-sm text-suave">Nada registrado com esses filtros. As alterações passam a aparecer aqui a partir de agora.</p>';
  $('btn-historico-mais').classList.toggle('hidden', lista.length < POR_PAGINA);
}

let espera = null;
export async function carregar() {
  if (!pronto) {
    $('historico-secao').innerHTML = '<option value="">Todas as seções</option>'
      + Object.entries(SECOES).map(([v, r]) => `<option value="${v}">${r}</option>`).join('');
    $('historico-secao').addEventListener('change', () => buscar());
    $('historico-pessoa').addEventListener('input', () => { clearTimeout(espera); espera = setTimeout(() => buscar(), 350); });
    $('btn-historico-mais').addEventListener('click', () => buscar(true));
    pronto = true;
  }
  ultimoId = null;
  await buscar();
}
