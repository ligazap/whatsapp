/**
 * demora.js
 * Alerta de demora para administradores, gestores e supervisores (Configurações → Automações):
 *   • paciente na fila há mais de N minutos;
 *   • paciente em atendimento esperando resposta da equipe há mais de N minutos.
 * Cada conversa avisa uma vez por espera (volta a avisar se a espera recomeçar). Só o nome do
 * paciente aparece no alerta, nunca o conteúdo.
 */
import { mostrarAlerta } from './alertas.js';

let ctx = null;
const avisados = new Map(); // atendimento_id → marco da espera já avisada

const minutos = (iso) => (Date.now() - new Date(iso).getTime()) / 60000;

function verificar() {
  const limite = ctx.limiteMin();
  if (!limite || !ctx.ehGestor()) return;
  for (const a of ctx.atendimentos()) {
    let desde = null;
    let titulo = '';
    if (a.status === 'pendente') {
      desde = a.entrou_fila_em ?? a.criado_em;
      titulo = 'Paciente esperando na fila';
    } else if (a.status === 'ativo' && a.ultima_remetente === 'cliente') {
      desde = a.ultima_mensagem_em;
      titulo = 'Paciente esperando resposta';
    }
    if (!desde || minutos(desde) < limite) { avisados.delete(a.id); continue; }
    if (avisados.get(a.id) === desde) continue;
    avisados.set(a.id, desde);
    const nome = a.contato?.nome ?? 'Paciente';
    const quem = a.status === 'ativo' && a.responsavel?.nome ? ` · com ${a.responsavel.nome}` : '';
    mostrarAlerta({
      id: `demora-${a.id}`,
      titulo,
      texto: `${nome} espera há ${Math.floor(minutos(desde))} min${quem}.`,
      tipo: 'aviso', som: 'aviso',
      acao: { rotulo: 'Abrir conversa', fn: () => ctx.abrir(a.id) },
      corpoDesktop: `${nome} espera há ${Math.floor(minutos(desde))} min.`,
    });
  }
}

/**
 * @param {object} opcoes
 * @param {() => number|null} opcoes.limiteMin    empresas.alerta_espera_min
 * @param {() => boolean} opcoes.ehGestor
 * @param {() => Iterable<object>} opcoes.atendimentos
 * @param {(id: string) => void} opcoes.abrir
 */
export function iniciarAlertaDemora(opcoes) {
  ctx = opcoes;
  setTimeout(verificar, 5000);
  setInterval(verificar, 60_000);
}
