/**
 * marcas.js
 * Identidade da tela de entrada de cada empresa cliente. Escolha: index.html?empresa=<chave>
 * (lembrada no navegador). Sem chave válida, vale a "padrao" (LigaZap neutro).
 *
 * Empresa nova: cadastre no Painel do fornecedor → Telas de entrada (fica no banco, sem publicar
 * código). O login lê pelo backend (/api/marca, que usa a service_role), então o banco continua sem
 * nenhum acesso anônimo. Os blocos abaixo são as marcas embutidas: valem quando o banco não tem
 * a chave ou o backend não responde. Campos vazios no banco usam os textos da "padrao".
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
const CACHE = 'ligazap.marca.dados';
export const API_MARCA = 'https://whatsapp-ligazap.vercel.app/api/marca';
const formatoValido = (k) => typeof k === 'string' && /^[a-z0-9-]{2,40}$/.test(k) && k !== 'padrao';

function lerArmazenado(nome) { try { return localStorage.getItem(nome); } catch { return null; } }
function gravar(nome, valor) { try { if (valor == null) localStorage.removeItem(nome); else localStorage.setItem(nome, valor); } catch { /* sem armazenamento */ } }

/**
 * Chave da marca: ?empresa= na URL (e lembra), senão a última usada neste navegador.
 * Aceita qualquer chave no formato certo: quem decide se existe é o banco (carregarMarca).
 * `lembrar = false` (prévia do fornecedor) não muda a marca lembrada no navegador.
 */
export function chaveMarca(busca = location.search, { lembrar = true } = {}) {
  const daUrl = new URLSearchParams(busca).get('empresa');
  if (daUrl !== null) {
    const k = daUrl.trim().toLowerCase();
    if (lembrar) gravar(CHAVE, formatoValido(k) ? k : null);
    return formatoValido(k) ? k : null;
  }
  const salva = lerArmazenado(CHAVE);
  return formatoValido(salva) ? salva : null;
}

/** Junta os textos do banco com os da "padrao" (campo vazio = texto neutro). */
export function montarMarca(dados) {
  const p = MARCAS.padrao;
  if (!dados || typeof dados !== 'object') return p;
  const texto = (v) => (typeof v === 'string' && v.trim() ? v : undefined);
  const r = { ...p, chat: { ...p.chat } };
  for (const k of Object.keys(p)) if (typeof p[k] === 'string' && texto(dados[k])) r[k] = dados[k];
  for (const k of Object.keys(p.chat)) if (texto(dados.chat?.[k])) r.chat[k] = dados.chat[k];
  for (const k of ['cartoes', 'recursos']) {
    const lista = Array.isArray(dados[k]) ? dados[k].filter((x) => texto(x?.titulo) && texto(x?.texto)) : [];
    if (lista.length) r[k] = lista.map((x) => ({ titulo: x.titulo, texto: x.texto }));
  }
  return r;
}

/** Marca sem esperar a rede: a última lida do banco (deste navegador), a embutida ou a padrão. */
export function marcaImediata(chave) {
  if (!chave) return { marca: MARCAS.padrao, conhecida: true };
  try {
    const c = JSON.parse(lerArmazenado(CACHE) ?? 'null');
    if (c?.chave === chave && c.dados) return { marca: montarMarca(c.dados), conhecida: true };
  } catch { /* cache corrompido */ }
  if (Object.hasOwn(MARCAS, chave)) return { marca: MARCAS[chave], conhecida: true };
  return { marca: MARCAS.padrao, conhecida: false };
}

/**
 * Lê a marca no banco (pelo backend). Devolve a marca montada, ou null quando não há nada novo a
 * aplicar. Chave que não existe nem no banco nem embutida é esquecida (volta a "padrao").
 * `fresca` = sem cache da CDN (prévia logo depois de salvar no Painel do fornecedor).
 */
export async function carregarMarca(chave, { tempo = 4000, fresca = false, lembrar = true } = {}) {
  if (!chave) return null;
  const ctrl = new AbortController();
  const relogio = setTimeout(() => ctrl.abort(), tempo);
  try {
    const url = `${API_MARCA}?chave=${encodeURIComponent(chave)}${fresca ? `&v=${Date.now()}` : ''}`;
    const r = await fetch(url, { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (r.status === 404) {
      if (lembrar) gravar(CACHE, null);
      if (Object.hasOwn(MARCAS, chave)) return MARCAS[chave];
      if (lembrar) gravar(CHAVE, null);
      return MARCAS.padrao;
    }
    if (!r.ok) return null;
    const corpo = await r.json();
    if (corpo?.chave !== chave || !corpo.marca) return null;
    if (lembrar) gravar(CACHE, JSON.stringify({ chave, dados: corpo.marca }));
    return montarMarca(corpo.marca);
  } catch {
    return null; // sem rede ou backend fora: fica a marca imediata
  } finally {
    clearTimeout(relogio);
  }
}

export const marcaAtual = () => marcaImediata(chaveMarca()).marca;

/** Marcas embutidas no código (o Painel do fornecedor junta com as do banco). */
export const listaMarcas = () => Object.entries(MARCAS).filter(([k]) => k !== 'padrao')
  .map(([chave, m]) => ({ chave, nome: m.organizacao }));
