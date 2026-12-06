/**
 * config/mensagens.js
 * Configurações → Mensagens automáticas (administrador e gestor): saudação, transferência, encerramento, alta demanda,
 * posição na fila, pesquisa NPS e o comportamento "como no WhatsApp" (ticks azuis, assinatura).
 * Os limites conferidos aqui são os mesmos das constraints de `empresas` no schema.sql.
 */
import { toast } from '../utils.js';
import { $, aoClicar, lerEmpresa, salvarEmpresa, inteiroEntre } from './comum.js';
import { limpar } from './alteracoes.js';

const COLUNAS = 'saudacao_automatica, mensagem_transferencia, mensagem_encerramento, alta_demanda_limite, alta_demanda_mensagem, '
  + 'fila_mensagem, fila_intervalo_min, nps_ativo, nps_pergunta, nps_agradecimento, assinar_mensagens, confirmar_leitura';

let ctx = null;
const texto = (id) => $(id).value.trim();

export async function carregarMensagensAutomaticas() {
  const e = await lerEmpresa(ctx.perfil().empresa_id, COLUNAS);
  $('saudacao-texto').value = e.saudacao_automatica ?? '';
  $('transferencia-texto').value = e.mensagem_transferencia ?? '';
  $('encerramento-texto').value = e.mensagem_encerramento ?? '';
  $('alta-demanda-limite').value = e.alta_demanda_limite ?? '';
  $('alta-demanda-texto').value = e.alta_demanda_mensagem ?? '';
  $('fila-texto').value = e.fila_mensagem ?? '';
  $('fila-intervalo').value = e.fila_intervalo_min ?? 10;
  $('nps-ativo').checked = Boolean(e.nps_ativo);
  $('nps-pergunta').value = e.nps_pergunta ?? '';
  $('nps-agradecimento').value = e.nps_agradecimento ?? '';
  $('assinar-mensagens').checked = Boolean(e.assinar_mensagens);
  $('confirmar-leitura').checked = e.confirmar_leitura !== false;
}

/** Confere tudo antes de gravar; devolve o objeto para `empresas` ou null (já avisou). */
function validar() {
  const aviso = (m) => { toast(m, 'aviso', 5000); return null; };
  const fila = texto('fila-texto');
  if (fila && !fila.includes('{{posicao}}')) return aviso('A mensagem da fila precisa ter {{posicao}}.');
  const intervalo = inteiroEntre($('fila-intervalo').value, 1, 240);
  if (intervalo === null) return aviso('Intervalo da fila: de 1 a 240 minutos.');
  const limiteVazio = $('alta-demanda-limite').value === '';
  const limite = limiteVazio ? null : inteiroEntre($('alta-demanda-limite').value, 2, 500);
  if (!limiteVazio && limite === null) return aviso('Alta demanda: escolha de 2 a 500 pessoas na fila (vazio = desligado).');
  if (limite !== null && !texto('alta-demanda-texto')) return aviso('Escreva o aviso de alta demanda ou deixe o número vazio para desligar.');
  const pergunta = texto('nps-pergunta');
  if ($('nps-ativo').checked && !pergunta) return aviso('Escreva a pergunta da pesquisa de satisfação para ligá-la.');
  return {
    saudacao_automatica: texto('saudacao-texto') || null,
    mensagem_transferencia: texto('transferencia-texto') || null,
    mensagem_encerramento: texto('encerramento-texto') || null,
    alta_demanda_limite: limite,
    alta_demanda_mensagem: texto('alta-demanda-texto') || null,
    fila_mensagem: fila || null,
    fila_intervalo_min: intervalo,
    nps_ativo: $('nps-ativo').checked,
    ...(pergunta ? { nps_pergunta: pergunta } : {}), // a coluna não aceita vazio: sem texto, mantém a anterior
    nps_agradecimento: texto('nps-agradecimento') || null,
    assinar_mensagens: $('assinar-mensagens').checked,
    confirmar_leitura: $('confirmar-leitura').checked,
  };
}

async function salvar() {
  const dados = validar();
  if (!dados || !(await salvarEmpresa(ctx.perfil().empresa_id, dados))) return;
  limpar('saudacao');
  toast('Mensagens automáticas salvas.', 'sucesso');
}

export function inicializarConfigMensagens(opcoes) {
  ctx = opcoes;
  aoClicar('btn-salvar-saudacao', salvar);
}
