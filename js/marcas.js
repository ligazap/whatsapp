/**
 * marcas.js
 * Identidade da tela de entrada de cada empresa cliente. Escolha: index.html?empresa=<chave>
 * (lembrada no navegador). Sem chave válida, vale a "padrao" (LigaZap neutro).
 *
 * Empresa nova: cadastre no Painel do fornecedor → Telas de entrada (fica no banco, sem publicar
 * código). O login lê pelo backend (/api/marca, que usa a service_role), então o banco continua sem
 * nenhum acesso anônimo. Os blocos abaixo são as marcas embutidas: valem quando o banco não tem
 * a chave ou o backend não responde. Campos vazios no banco usam os textos da "padrao".
 *
 * Velocidade: a tela aparece na hora com a última versão guardada neste navegador e, em paralelo,
 * pergunta ao backend se mudou (revalidação por ETag, sem cache na CDN). Salvou no Painel do
 * fornecedor, a próxima abertura do login já mostra o texto novo.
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
    boasVindas: 'Bem-vindo(a) de volta',
    suporte: '',
    rodape: 'Integração oficial com a WhatsApp Business Cloud API',
    logo: '',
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
    boasVindas: 'Bem-vindo(a) de volta',
    suporte: '',
    rodape: 'Integração oficial com a WhatsApp Business Cloud API',
    logo: '',
  },
};

const CHAVE = 'ligazap.marca';
const CACHE = 'ligazap.marca.dados';
export const API_MARCA = 'https://whatsapp-ligazap.vercel.app/api/marca';
export const formatoChave = (k) => typeof k === 'string' && /^[a-z0-9-]{2,40}$/.test(k) && k !== 'padrao';
/** Logo aceita: imagem PNG, JPEG ou WebP em data URL (o banco confere o mesmo; SVG fica de fora). */
export const logoValida = (v) => typeof v === 'string' && v.length <= 150000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v);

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
    if (lembrar) gravar(CHAVE, formatoChave(k) ? k : null);
    return formatoChave(k) ? k : null;
  }
  const salva = lerArmazenado(CHAVE);
  return formatoChave(salva) ? salva : null;
}

/** Junta os textos do banco com os da "padrao" (campo vazio = texto neutro do LigaZap). */
export function montarMarca(dados) {
  const p = MARCAS.padrao;
  if (!dados || typeof dados !== 'object') return p;
  const texto = (v) => (typeof v === 'string' && v.trim() ? v : undefined);
  const r = { ...p, chat: { ...p.chat } };
  for (const k of Object.keys(p)) if (k !== 'logo' && typeof p[k] === 'string' && texto(dados[k])) r[k] = dados[k];
  for (const k of Object.keys(p.chat)) if (texto(dados.chat?.[k])) r.chat[k] = dados.chat[k];
  for (const k of ['cartoes', 'recursos']) {
    const lista = Array.isArray(dados[k]) ? dados[k].filter((x) => texto(x?.titulo) && texto(x?.texto)) : [];
    if (lista.length) r[k] = lista.map((x) => ({ titulo: x.titulo, texto: x.texto }));
  }
  r.logo = logoValida(dados.logo) ? dados.logo : '';
  return r;
}

/** Marca sem esperar a rede: a última lida do banco (neste navegador), a embutida ou a padrão. */
export function marcaImediata(chave) {
  if (!chave) return { marca: MARCAS.padrao, conhecida: true };
  try {
    const c = JSON.parse(lerArmazenado(CACHE) ?? 'null');
    if (c?.chave === chave && c.dados) return { marca: montarMarca(c.dados), conhecida: true, assinatura: JSON.stringify(c.dados) };
  } catch { /* cache corrompido */ }
  if (Object.hasOwn(MARCAS, chave)) return { marca: MARCAS[chave], conhecida: true };
  return { marca: MARCAS.padrao, conhecida: false };
}

/**
 * Lê a marca no banco (pelo backend). O navegador revalida com o ETag: sem mudança, o backend
 * responde 304 e nada trafega. Devolve { marca, mudou }, ou null sem rede (fica a marca imediata).
 * Chave que não existe nem no banco nem embutida é esquecida (volta a "padrao").
 */
export async function carregarMarca(chave, { tempo = 4000, lembrar = true, assinatura = null } = {}) {
  if (!chave) return null;
  const ctrl = new AbortController();
  const relogio = setTimeout(() => ctrl.abort(), tempo);
  try {
    const r = await fetch(`${API_MARCA}?chave=${encodeURIComponent(chave)}`,
      { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-cache' });
    if (r.status === 404) {
      if (lembrar) gravar(CACHE, null);
      if (Object.hasOwn(MARCAS, chave)) return { marca: MARCAS[chave], mudou: assinatura !== null };
      if (lembrar) gravar(CHAVE, null);
      return { marca: MARCAS.padrao, mudou: true };
    }
    if (!r.ok) return null;
    const corpo = await r.json();
    if (corpo?.chave !== chave || !corpo.marca || typeof corpo.marca !== 'object') return null;
    const nova = JSON.stringify(corpo.marca);
    if (lembrar) gravar(CACHE, JSON.stringify({ chave, dados: corpo.marca }));
    return { marca: montarMarca(corpo.marca), mudou: nova !== assinatura };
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
