/**
 * marcas.js
 * Identidade da tela de entrada de cada empresa cliente. A tela de login abre ANTES do login,
 * então estes textos ficam no próprio site (públicos de propósito) e o banco continua sem
 * nenhum acesso anônimo. Escolha: index.html?empresa=<chave> (lembrada no navegador).
 * Sem chave válida, vale a "padrao" (LigaZap neutro).
 *
 * Empresa nova: copie um bloco, troque a chave (letras minúsculas, números e "-") e os textos,
 * e gere os convites com ?empresa=<chave> (o Painel do fornecedor já monta o link).
 * NUNCA coloque aqui dados reais de pacientes ou clientes: a conversa de exemplo é fictícia.
 */
export const MARCAS = {
  padrao: {
    nome: 'LigaZap',
    organizacao: 'Multiatendimento',
    selo: 'Plataforma de atendimento',
    sobretitulo: 'WhatsApp oficial para equipes',
    titulo: 'Todas as conversas da sua equipe em',
    destaque: 'um só lugar',
    texto: 'Fila por equipe, transferências, automações e relatórios para atender pelo WhatsApp com agilidade, organização e segurança.',
    chat: {
      canal: 'Central de Atendimento', equipe: 'Atendimento', protocolo: '#1024',
      cliente1: 'Olá! Gostaria de confirmar meu horário de amanhã.',
      autor: 'Carla · Atendimento',
      resposta: 'Olá! Está confirmado para amanhã, às 10h. Posso ajudar em algo mais?',
      cliente2: 'Não, era só isso. Obrigado! 👍',
      sistema: 'Horário confirmado · equipe Atendimento',
    },
    cartoes: [
      { titulo: 'Fila por equipe', texto: 'Atendimento, Financeiro, Suporte' },
      { titulo: 'Dados protegidos', texto: 'Acesso por convite · LGPD' },
    ],
    recursos: [
      { titulo: 'Atendimento organizado', texto: 'Fila com posição, saudação e menu de boas-vindas automáticos.' },
      { titulo: 'Equipes integradas', texto: 'Transferências com motivo e histórico completo de cada contato.' },
      { titulo: 'Gestão em tempo real', texto: 'Pausas, alertas de demora e relatórios para a supervisão.' },
    ],
    formulario: 'Acesse o painel de atendimento da sua empresa.',
    emailExemplo: 'voce@empresa.com.br',
  },

  liga: {
    nome: 'LigaZap',
    organizacao: 'Liga Contra o Câncer',
    selo: 'Central de Atendimento',
    sobretitulo: 'Hospital da Liga Contra o Câncer',
    titulo: 'Cuidado que começa na',
    destaque: 'primeira mensagem',
    texto: 'A central de WhatsApp que reúne agendamentos, exames, resultados e orientações aos pacientes em uma só caixa de entrada, com cada equipe no seu lugar e o histórico de cada paciente à mão.',
    chat: {
      canal: 'Central de Atendimento', equipe: 'Agendamento', protocolo: '#2048',
      cliente1: 'Bom dia! Preciso remarcar meu exame de imagem.',
      autor: 'Juliana · Agendamento',
      resposta: 'Bom dia! Já encontrei um novo horário na quinta, às 9h. Posso confirmar para você?',
      cliente2: 'Pode sim, muito obrigada! 💚',
      sistema: 'Exame remarcado · equipe Agendamento',
    },
    cartoes: [
      { titulo: 'Fila por equipe', texto: 'Agendamento, Exames, Resultados' },
      { titulo: 'Dados protegidos', texto: 'Acesso por convite · LGPD' },
    ],
    recursos: [
      { titulo: 'Atendimento humanizado', texto: 'Saudação, fila com posição e pesquisa de satisfação automáticas.' },
      { titulo: 'Equipes integradas', texto: 'Transferências com motivo e histórico completo de cada paciente.' },
      { titulo: 'Gestão em tempo real', texto: 'Pausas, alertas de demora e relatórios para a supervisão.' },
    ],
    formulario: 'Entre na Central de Atendimento da Liga Contra o Câncer.',
    emailExemplo: 'nome@liga.org.br',
  },
};

const CHAVE = 'ligazap.marca';
const valida = (k) => typeof k === 'string' && /^[a-z0-9-]{2,40}$/.test(k) && k !== 'padrao' && Object.hasOwn(MARCAS, k);

/** Chave da marca: ?empresa= na URL (e lembra), senão a última usada neste navegador. */
export function chaveMarca(busca = location.search) {
  const daUrl = new URLSearchParams(busca).get('empresa');
  if (daUrl !== null) {
    const k = daUrl.trim().toLowerCase();
    try { if (valida(k)) localStorage.setItem(CHAVE, k); else localStorage.removeItem(CHAVE); } catch { /* sem armazenamento */ }
    return valida(k) ? k : null;
  }
  try { const salva = localStorage.getItem(CHAVE); return valida(salva) ? salva : null; } catch { return null; }
}

export const marcaAtual = () => MARCAS[chaveMarca() ?? 'padrao'];

/** Lista para o Painel do fornecedor escolher a tela de entrada do convite. */
export const listaMarcas = () => Object.entries(MARCAS).filter(([k]) => k !== 'padrao')
  .map(([chave, m]) => ({ chave, nome: m.organizacao }));
