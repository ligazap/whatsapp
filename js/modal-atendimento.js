/**
 * modal-atendimento.js
 * Modal "Criar atendimento": DDI + número do contato, Canal, Departamento e
 * Mensagem inicial. Cria (ou reaproveita) o contato, abre o ticket atribuído
 * ao atendente logado e grava a mensagem inicial — que o backend envia à Meta.
 * A regra de negócio roda no banco (RPC criar_atendimento, ver sql/schema.sql).
 */
import { supabase } from './supabase-client.js';
import { toast, abrirModal, fecharModal, escaparHtml, debounce } from './utils.js';
import { montarCampos, lerParametros, validarParametros, JANELA_MS } from './modelos.js';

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

  $('categorias-ini').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-categoria-ini]');
    if (b && !b.disabled) { categoria = b.dataset.categoriaIni; aplicarTipoInicial(); }
  });
  $('lista-modelos-ini').addEventListener('click', (ev) => {
    const c = ev.target.closest('[data-modelo-ini]');
    if (!c) return;
    modeloId = c.dataset.modeloIni;
    renderizarCartoes();
    montarCampos(modeloEscolhido(), $('campos-modelo'), $('previa-modelo'));
  });
  $('busca-modelo-ini').addEventListener('input', renderizarCartoes);
  $('ordenar-modelos-ini').addEventListener('click', () => { ordemAsc = !ordemAsc; renderizarCartoes(); });
  $('campo-canal').addEventListener('change', () => { modeloId = null; aplicarTipoInicial(); atualizarJanela(); });
}

// Estado do "Iniciar conversa"
let categoria = 'UTILITY';   // SERVICO = texto livre na janela; demais = categorias de modelo da Meta
let modeloId = null;
let ordemAsc = true;
let janelaAte = null;         // até quando a janela de 24 h está aberta

const tipoInicial = () => (categoria === 'SERVICO' ? 'texto' : 'modelo');
const modeloEscolhido = () => ctx.obterModelos().find((m) => m.id === modeloId);

function aplicarTipoInicial() {
  const modelo = tipoInicial() === 'modelo';
  document.querySelectorAll('[data-categoria-ini]').forEach((b) => b.classList.toggle('ativa', b.dataset.categoriaIni === categoria));
  $('bloco-inicial-modelo').classList.toggle('hidden', !modelo);
  $('bloco-inicial-texto').classList.toggle('hidden', modelo);
  if (modelo) renderizarCartoes();
}

function atualizarModelosDoCanal() {
  renderizarCartoes();
  montarCampos(modeloEscolhido(), $('campos-modelo'), $('previa-modelo'));
}

/** Cartões com prévia dos modelos do canal, da categoria escolhida. */
function renderizarCartoes() {
  const termo = $('busca-modelo-ini').value.trim().toLowerCase();
  const lista = ctx.obterModelos()
    .filter((m) => m.canal_id === $('campo-canal').value && (m.categoria ?? 'UTILITY') === categoria)
    .filter((m) => !termo || m.nome.toLowerCase().includes(termo) || (m.corpo ?? '').toLowerCase().includes(termo))
    .sort((a, b) => a.nome.localeCompare(b.nome) * (ordemAsc ? 1 : -1));
  if (modeloId && !lista.some((m) => m.id === modeloId)) {
    modeloId = null;
    montarCampos(null, $('campos-modelo'), $('previa-modelo'));
  }
  $('lista-modelos-ini').innerHTML = lista.length
    ? lista.map((m) => `
        <button type="button" class="cartao-modelo ${m.id === modeloId ? 'ativo' : ''}" data-modelo-ini="${m.id}" role="option">
          <div class="cartao-modelo-topo">${m.id === modeloId ? '◉' : '○'} ${escaparHtml(m.nome)} <span class="ml-auto font-normal opacity-80">${escaparHtml(m.idioma)}</span></div>
          <div class="cartao-modelo-corpo">${escaparHtml(m.corpo || m.nome)}</div>
        </button>`).join('')
    : `<p class="text-sm text-suave col-span-full py-6 text-center">Nenhum modelo aprovado nesta categoria para este canal.<br/>
         <span class="text-xs">Crie no WhatsApp Manager da Meta; depois de aprovado, ele aparece aqui.</span></p>`;
}

/** Indicador "Customer Care": a janela de 24 h do número neste canal. */
async function atualizarJanela() {
  const el = $('sessao-janela');
  const texto = $('sessao-janela-texto');
  const ddi = $('campo-ddi').value;
  const numero = digitos($('campo-numero').value);
  const canal = $('campo-canal').value;
  janelaAte = null;
  if (numero.length < (infoDdi(ddi)?.min ?? 8) || !canal) {
    el.className = 'sessao-janela fechada';
    texto.textContent = 'Informe o número para ver a janela de 24 h.';
  } else {
    const { data } = await supabase.rpc('janela_contato', { p_ddi: ddi, p_numero: numero, p_canal_id: canal });
    if (digitos($('campo-numero').value) !== numero) return; // resposta atrasada
    const fim = data ? new Date(data).getTime() + JANELA_MS : 0;
    if (fim > Date.now()) {
      janelaAte = fim;
      const min = Math.floor((fim - Date.now()) / 60000);
      el.className = 'sessao-janela aberta';
      texto.textContent = `Janela aberta: restam ${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}min desde a última mensagem do cliente.`;
    } else {
      el.className = 'sessao-janela fechada';
      texto.textContent = data ? 'Janela fechada: o cliente não escreve há mais de 24 h. Use um modelo.' : 'Sem conversa recente com este número: use um modelo.';
    }
  }
  const servico = document.querySelector('[data-categoria-ini="SERVICO"]');
  servico.disabled = !janelaAte;
  servico.title = janelaAte ? '' : 'Disponível só com a janela de 24 h aberta';
  if (!janelaAte && categoria === 'SERVICO') { categoria = 'UTILITY'; aplicarTipoInicial(); }
}

export function abrirModalAtendimento(preset = {}) {
  $('form-atendimento').reset();
  $('campo-ddi').value = preset.ddi ?? '55';
  $('campo-numero').value = preset.numero ?? '';
  preencherSelects();
  categoria = 'UTILITY';
  modeloId = null;
  $('busca-modelo-ini').value = '';
  aplicarTipoInicial();
  atualizarModelosDoCanal();
  atualizarJanela();
  ctx.recarregarModelos?.().then(atualizarModelosDoCanal);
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
  if (numero.length < (info?.min ?? 8)) { dica.innerHTML = '&nbsp;'; atualizarJanela(); return; }

  const { data } = await supabase
    .from('contatos').select('nome')
    .eq('ddi', ddi).eq('numero_telefone', numero)
    .maybeSingle();

  // Ignora respostas atrasadas (usuário continuou digitando)
  if (digitos($('campo-numero').value) !== numero || $('campo-ddi').value !== ddi) return;

  dica.innerHTML = data
    ? `<span class="text-destaque">●</span> Contato existente: <strong class="text-texto">${escaparHtml(data.nome)}</strong>`
    : '<span class="text-suave">○</span> Novo contato — será cadastrado automaticamente.';
  atualizarJanela();
}

function validar({ ddi, numero, canalId, departamentoId, mensagem, tipo, modelo, parametros }) {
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
  if (!departamentoId) return 'Selecione a equipe.';
  if (tipo === 'modelo') return validarParametros(modelo, parametros);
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
    tipo: tipoInicial(),
    modelo: modeloEscolhido(),
    parametros: lerParametros($('campos-modelo')),
  };
  const erro = validar(dados);
  if (erro) return mostrarErro(erro);

  const botao = $('btn-criar-atendimento');
  const textoOriginal = botao.innerHTML;
  botao.disabled = true;
  botao.innerHTML = '<span class="spinner spinner-sm"></span> Criando…';

  try {
    const r = await criarAtendimento(dados);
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
// Tudo acontece numa única transação no banco (RPC criar_atendimento):
// contato, ticket, mensagem de sistema e mensagem inicial.
// ---------------------------------------------------------------------------
export async function criarAtendimento({ ddi, numero, canalId, departamentoId, mensagem, tipo, modelo, parametros }) {
  const comModelo = tipo === 'modelo';
  const { data, error } = await supabase.rpc('criar_atendimento', {
    p_ddi: ddi,
    p_numero: numero,
    p_canal_id: canalId,
    p_departamento_id: departamentoId || null,
    p_mensagem: comModelo ? null : mensagem,
    p_modelo_id: comModelo ? modelo.id : null,
    p_parametros: comModelo ? parametros : null,
  });
  if (error) throw error;
  return data; // { id, codigo, existente }
}
