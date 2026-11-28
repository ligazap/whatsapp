/**
 * modal-atendimento.js
 * Modal "Criar atendimento": DDI + número do contato, Canal, Departamento e
 * Mensagem inicial. Cria (ou reaproveita) o contato, abre o ticket atribuído
 * ao atendente logado e grava a mensagem inicial — que o backend envia à Meta.
 */
import { supabase } from './supabase-client.js';
import { toast, abrirModal, fecharModal, escaparHtml, debounce, formatarTelefone } from './utils.js';

/** DDIs disponíveis. min/max = quantidade de dígitos do número nacional. */
export const DDIS = [
  { codigo: '55', pais: 'Brasil', bandeira: '🇧🇷', min: 10, max: 11 },
  { codigo: '351', pais: 'Portugal', bandeira: '🇵🇹', min: 9, max: 9 },
  { codigo: '1', pais: 'EUA / Canadá', bandeira: '🇺🇸', min: 10, max: 10 },
  { codigo: '54', pais: 'Argentina', bandeira: '🇦🇷', min: 10, max: 11 },
  { codigo: '598', pais: 'Uruguai', bandeira: '🇺🇾', min: 8, max: 9 },
  { codigo: '595', pais: 'Paraguai', bandeira: '🇵🇾', min: 9, max: 9 },
  { codigo: '56', pais: 'Chile', bandeira: '🇨🇱', min: 9, max: 9 },
  { codigo: '57', pais: 'Colômbia', bandeira: '🇨🇴', min: 10, max: 10 },
  { codigo: '51', pais: 'Peru', bandeira: '🇵🇪', min: 9, max: 9 },
  { codigo: '52', pais: 'México', bandeira: '🇲🇽', min: 10, max: 10 },
  { codigo: '34', pais: 'Espanha', bandeira: '🇪🇸', min: 9, max: 9 },
  { codigo: '44', pais: 'Reino Unido', bandeira: '🇬🇧', min: 10, max: 10 },
  { codigo: '49', pais: 'Alemanha', bandeira: '🇩🇪', min: 10, max: 11 },
  { codigo: '33', pais: 'França', bandeira: '🇫🇷', min: 9, max: 9 },
  { codigo: '39', pais: 'Itália', bandeira: '🇮🇹', min: 9, max: 10 },
  { codigo: '244', pais: 'Angola', bandeira: '🇦🇴', min: 9, max: 9 },
  { codigo: '258', pais: 'Moçambique', bandeira: '🇲🇿', min: 9, max: 9 },
];

const LIMITE_MENSAGEM = 4096; // limite da Cloud API para mensagens de texto
const $ = (id) => document.getElementById(id);
let ctx = null;

/**
 * @param {object} opcoes
 * @param {() => Array} opcoes.obterCanais
 * @param {() => Array} opcoes.obterDepartamentos
 * @param {() => object} opcoes.obterPerfil
 * @param {(id: string) => Promise<void>} opcoes.onCriado
 */
export function inicializarModalAtendimento(opcoes) {
  ctx = opcoes;

  const selDdi = $('campo-ddi');
  selDdi.innerHTML = DDIS
    .map((d) => `<option value="${d.codigo}">${d.bandeira} +${d.codigo}</option>`)
    .join('');
  selDdi.title = 'Código do país (DDI)';

  selDdi.addEventListener('change', () => { aplicarMascara(); verificarContato(); });
  $('campo-numero').addEventListener('input', () => { aplicarMascara(); verificarContatoAdiado(); });
  $('campo-mensagem').addEventListener('input', atualizarContador);
  $('campo-mensagem').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) $('form-atendimento').requestSubmit();
  });
  $('form-atendimento').addEventListener('submit', enviarFormulario);
}

export function abrirModalAtendimento(preset = {}) {
  $('form-atendimento').reset();
  $('campo-ddi').value = preset.ddi ?? '55';
  $('campo-numero').value = preset.numero ?? '';
  preencherSelects();
  limparErro();
  $('dica-contato').innerHTML = '&nbsp;';
  aplicarMascara();
  atualizarContador();
  abrirModal($('modal-atendimento'));
  setTimeout(() => $('campo-numero').focus(), 60);
}

// ---------------------------------------------------------------------------
// Campos
// ---------------------------------------------------------------------------
function preencherSelects() {
  const canais = ctx.obterCanais().filter((c) => c.status !== 'inativo');
  const selCanal = $('campo-canal');
  selCanal.innerHTML = canais.length
    ? '<option value="" disabled selected>Selecione o canal</option>' +
      canais.map((c) => `<option value="${c.id}">${escaparHtml(c.nome)} · ${escaparHtml(c.numero_whatsapp)}</option>`).join('')
    : '<option value="" disabled selected>Nenhum canal cadastrado</option>';
  if (canais.length === 1) selCanal.value = canais[0].id;

  const deps = ctx.obterDepartamentos();
  const selDep = $('campo-departamento');
  selDep.innerHTML = deps.length
    ? '<option value="" disabled selected>Selecione o departamento</option>' +
      deps.map((d) => `<option value="${d.id}">${escaparHtml(d.nome)}</option>`).join('')
    : '<option value="" disabled selected>Nenhum departamento cadastrado</option>';
  if (deps.length === 1) selDep.value = deps[0].id;
}

const infoDdi = (codigo) => DDIS.find((d) => d.codigo === codigo);
const digitos = (v) => String(v ?? '').replace(/\D/g, '');

function mascaraBrasil(d) {
  if (!d) return '';
  if (d.length <= 2) return `(${d}`;
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
}

function aplicarMascara() {
  const ddi = $('campo-ddi').value;
  const el = $('campo-numero');
  const d = digitos(el.value).slice(0, infoDdi(ddi)?.max ?? 15);
  el.value = ddi === '55' ? mascaraBrasil(d) : d.replace(/(\d{3})(?=\d)/g, '$1 ');
  el.placeholder = ddi === '55' ? '(85) 99999-9999' : 'Número com código de área';
}

function atualizarContador() {
  const n = $('campo-mensagem').value.length;
  const el = $('contador-mensagem');
  el.textContent = `${n}/${LIMITE_MENSAGEM}`;
  el.classList.toggle('text-red-400', n > LIMITE_MENSAGEM * 0.95);
}

const verificarContatoAdiado = debounce(verificarContato, 350);

/** Mostra se o número já é um contato conhecido. */
async function verificarContato() {
  const ddi = $('campo-ddi').value;
  const numero = digitos($('campo-numero').value);
  const dica = $('dica-contato');
  const info = infoDdi(ddi);
  if (numero.length < (info?.min ?? 8)) { dica.innerHTML = '&nbsp;'; return; }

  const { data } = await supabase
    .from('contatos').select('nome')
    .eq('ddi', ddi).eq('numero_telefone', numero)
    .maybeSingle();

  // Ignora respostas atrasadas (usuário continuou digitando)
  if (digitos($('campo-numero').value) !== numero || $('campo-ddi').value !== ddi) return;

  dica.innerHTML = data
    ? `<span class="text-destaque">●</span> Contato existente: <strong class="text-texto">${escaparHtml(data.nome)}</strong>`
    : '<span class="text-suave">○</span> Novo contato — será cadastrado automaticamente.';
}

function validar({ ddi, numero, canalId, departamentoId, mensagem }) {
  const info = infoDdi(ddi);
  if (!info) return 'Selecione o DDI.';
  if (numero.length < info.min || numero.length > info.max) {
    return info.min === info.max
      ? `O número para +${ddi} deve ter ${info.min} dígitos (com código de área).`
      : `O número para +${ddi} deve ter entre ${info.min} e ${info.max} dígitos (com código de área).`;
  }
  if (ddi === '55' && numero.length === 11 && numero[2] !== '9') {
    return 'Celular brasileiro com 11 dígitos deve começar com 9 após o DDD.';
  }
  if (!canalId) return 'Selecione o canal de envio.';
  if (!departamentoId) return 'Selecione o departamento.';
  if (!mensagem) return 'Escreva a mensagem inicial.';
  if (mensagem.length > LIMITE_MENSAGEM) return `A mensagem excede ${LIMITE_MENSAGEM} caracteres.`;
  return null;
}

function mostrarErro(msg) {
  const el = $('erro-atendimento');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function limparErro() {
  $('erro-atendimento').classList.add('hidden');
}

async function enviarFormulario(ev) {
  ev.preventDefault();
  limparErro();

  const dados = {
    ddi: $('campo-ddi').value,
    numero: digitos($('campo-numero').value),
    canalId: $('campo-canal').value,
    departamentoId: $('campo-departamento').value,
    mensagem: $('campo-mensagem').value.trim(),
  };
  const erro = validar(dados);
  if (erro) return mostrarErro(erro);

  const botao = $('btn-criar-atendimento');
  const textoOriginal = botao.innerHTML;
  botao.disabled = true;
  botao.innerHTML = '<span class="spinner spinner-sm"></span> Criando…';

  try {
    const r = await criarAtendimento(dados, ctx.obterPerfil());
    fecharModal($('modal-atendimento'));
    toast(
      r.existente
        ? `Já havia um atendimento aberto (${r.codigo}). A mensagem foi enviada nele.`
        : `Atendimento ${r.codigo} criado!`,
      r.existente ? 'aviso' : 'sucesso',
    );
    await ctx.onCriado?.(r.id);
  } catch (e) {
    console.error(e);
    mostrarErro(e.message || 'Não foi possível criar o atendimento.');
  } finally {
    botao.disabled = false;
    botao.innerHTML = textoOriginal;
  }
}

// ---------------------------------------------------------------------------
// Regra de negócio (exportada para reuso, ex.: botão "iniciar conversa" na agenda)
// ---------------------------------------------------------------------------
export async function criarAtendimento({ ddi, numero, canalId, departamentoId, mensagem }, perfil) {
  // 1) Contato: reaproveita se existir, senão cria
  const contato = await obterOuCriarContato(ddi, numero);

  // 2) Já existe atendimento aberto para este contato neste canal?
  const { data: aberto, error: erroAberto } = await supabase
    .from('atendimentos')
    .select('id, codigo_ticket, status, usuario_id')
    .eq('contato_id', contato.id)
    .eq('canal_id', canalId)
    .in('status', ['pendente', 'ativo'])
    .maybeSingle();
  if (erroAberto) throw erroAberto;

  let atendimento;
  let existente = false;

  if (aberto) {
    existente = true;
    if (aberto.status === 'pendente') {
      // Estava na fila: o atendente assume
      const { error } = await supabase
        .from('atendimentos')
        .update({ usuario_id: perfil.id, status: 'ativo', departamento_id: departamentoId })
        .eq('id', aberto.id);
      if (error) throw error;
      await registrarSistema(aberto.id, `${perfil.nome} assumiu o atendimento`);
    } else if (aberto.usuario_id !== perfil.id) {
      throw new Error(`Este contato já está em atendimento (${aberto.codigo_ticket}) com outro atendente neste canal.`);
    }
    atendimento = aberto;
  } else {
    const { data, error } = await supabase
      .from('atendimentos')
      .insert({
        contato_id: contato.id,
        canal_id: canalId,
        departamento_id: departamentoId,
        usuario_id: perfil.id,
        status: 'ativo',
      })
      .select('id, codigo_ticket')
      .single();
    if (error) {
      if (error.code === '23505') {
        throw new Error('Já existe um atendimento aberto para este contato neste canal, com outro atendente.');
      }
      throw error;
    }
    atendimento = data;
    await registrarSistema(atendimento.id, `Atendimento iniciado por ${perfil.nome}`);
  }

  // 3) Mensagem inicial (status "pendente" → o backend envia pela Cloud API)
  const { error: erroMsg } = await supabase.from('mensagens').insert({
    atendimento_id: atendimento.id,
    remetente_tipo: 'atendente',
    remetente_nome: perfil.nome,
    remetente_usuario_id: perfil.id,
    conteudo: mensagem,
    status_leitura: 'pendente',
  });
  if (erroMsg) throw erroMsg;

  return { id: atendimento.id, codigo: atendimento.codigo_ticket, existente };
}

async function obterOuCriarContato(ddi, numero) {
  const buscar = () => supabase
    .from('contatos').select('id, nome')
    .eq('ddi', ddi).eq('numero_telefone', numero)
    .maybeSingle();

  const { data: existente, error } = await buscar();
  if (error) throw error;
  if (existente) return existente;

  const { data, error: erroInsert } = await supabase
    .from('contatos')
    .insert({ nome: formatarTelefone(ddi, numero), ddi, numero_telefone: numero })
    .select('id, nome')
    .single();

  if (erroInsert?.code === '23505') {
    const { data: criadoPorOutro } = await buscar(); // corrida com outro atendente
    return criadoPorOutro;
  }
  if (erroInsert) throw erroInsert;
  return data;
}

async function registrarSistema(atendimentoId, texto) {
  const { error } = await supabase.from('mensagens').insert({
    atendimento_id: atendimentoId,
    remetente_tipo: 'sistema',
    remetente_nome: 'Sistema',
    conteudo: texto,
    status_leitura: 'lida',
  });
  if (error) console.warn('Falha ao registrar mensagem de sistema:', error);
}
