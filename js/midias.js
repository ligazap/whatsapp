/**
 * midias.js
 * Fotos, áudios, vídeos e documentos:
 *   • anexar pelo clipe, COLAR (Ctrl+V) no campo de mensagem ou ARRASTAR para o chat;
 *   • prévia com legenda antes de enviar; gravar áudio pelo microfone;
 *   • exibir mídias nas mensagens (links temporários do Storage privado);
 *   • Galeria do contato (Imagens, Vídeos, Áudios, Arquivos).
 * Os arquivos vão para o bucket privado "midias": <empresa>/<atendimento>/<arquivo>.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast, abrirModal, icone, formatarDataHora } from './utils.js';

const $ = (id) => document.getElementById(id);
const MB = 1024 * 1024;

// Limites e formatos aceitos pelo WhatsApp
const REGRAS = {
  image: { limite: 5 * MB, tipos: ['image/jpeg', 'image/png'] },
  audio: { limite: 16 * MB, tipos: ['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr'] },
  video: { limite: 16 * MB, tipos: ['video/mp4', 'video/3gpp'] },
  document: {
    limite: 16 * MB,
    tipos: ['application/pdf', 'text/plain', 'text/csv', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  },
};
const ROTULO = { image: '📷 Imagem', audio: '🎤 Áudio', video: '🎬 Vídeo', sticker: '💟 Figurinha' };
// Textos automáticos que o backend grava para mídias recebidas (escondidos quando a mídia aparece)
const ROTULOS_RECEBIDOS = new Set(['📷 Imagem', '🎬 Vídeo', '🎤 Áudio', '🎤 Mensagem de voz', '🎵 Áudio', '💟 Figurinha']);

let ctx = null;
let pendentes = []; // arquivos na prévia: { arquivo, tipo, url }
let gravador = null;

export function tipoDoMime(mime = '') {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return 'document';
}

/**
 * @param {object} opcoes
 * @param {() => object} opcoes.obterAtendimento  atendimento aberto
 * @param {() => string} opcoes.empresaId
 * @param {() => boolean} opcoes.podeEnviar        pode responder e a janela de 24 h está aberta
 * @param {() => string|null} opcoes.respondendo    id da mensagem citada (ou null)
 * @param {(msg: object) => void} opcoes.aoEnviar
 */
export function inicializarMidias(opcoes) {
  ctx = opcoes;
  $('btn-anexo').addEventListener('click', () => $('input-arquivo').click());
  $('input-arquivo').addEventListener('change', (ev) => { adicionar([...ev.target.files]); ev.target.value = ''; });

  // Colar imagem/arquivo (print, foto copiada, arquivo copiado no Explorer/Finder)
  $('input-mensagem').addEventListener('paste', (ev) => {
    const arquivos = [...(ev.clipboardData?.files ?? [])];
    if (!arquivos.length) return;
    ev.preventDefault();
    adicionar(arquivos.map((f, i) => (f.name && f.name !== 'image.png' ? f
      : new File([f], `imagem-colada-${Date.now()}${i ? `-${i}` : ''}.${f.type.split('/')[1] || 'png'}`, { type: f.type }))));
  });

  // Arrastar e soltar no chat
  const zona = $('painel-chat');
  zona.addEventListener('dragover', (ev) => {
    if (![...(ev.dataTransfer?.types ?? [])].includes('Files')) return;
    ev.preventDefault();
    zona.classList.add('arrastando');
  });
  zona.addEventListener('dragleave', (ev) => { if (!zona.contains(ev.relatedTarget)) zona.classList.remove('arrastando'); });
  zona.addEventListener('drop', (ev) => {
    zona.classList.remove('arrastando');
    if (!ev.dataTransfer?.files?.length) return;
    ev.preventDefault();
    adicionar([...ev.dataTransfer.files]);
  });

  $('anexos-previa').addEventListener('click', (ev) => {
    const remover = ev.target.closest('[data-remover-anexo]');
    if (remover) { remover_(Number(remover.dataset.removerAnexo)); return; }
    if (ev.target.closest('#btn-enviar-anexos')) enviarPendentes();
    if (ev.target.closest('#btn-cancelar-anexos')) limpar();
  });
  $('btn-gravar').addEventListener('click', alternarGravacao);
  $('btn-cancelar-gravacao').addEventListener('click', () => pararGravacao(false));
  document.querySelectorAll('[data-galeria-aba]').forEach((b) => b.addEventListener('click', () => mostrarAbaGaleria(b.dataset.galeriaAba)));
}

// ---------------------------------------------------------------- prévia e envio
function validar(arquivo) {
  const tipo = tipoDoMime(arquivo.type);
  const regra = REGRAS[tipo];
  if (!regra.tipos.includes(arquivo.type)) {
    return tipo === 'image'
      ? `"${arquivo.name}": o WhatsApp aceita imagens JPG ou PNG.`
      : `"${arquivo.name}": formato não aceito pelo WhatsApp (${arquivo.type || 'desconhecido'}).`;
  }
  if (arquivo.size > regra.limite) return `"${arquivo.name}" passa do limite de ${regra.limite / MB} MB.`;
  return null;
}

function adicionar(arquivos) {
  if (!ctx.obterAtendimento()) return;
  if (!ctx.podeEnviar()) return toast('Assuma o atendimento (com a janela de 24 h aberta) para enviar arquivos.', 'aviso');
  for (const arquivo of arquivos) {
    const erro = validar(arquivo);
    if (erro) { toast(erro, 'erro', 6000); continue; }
    if (pendentes.length >= 10) { toast('Envie no máximo 10 arquivos por vez.', 'aviso'); break; }
    pendentes.push({ arquivo, tipo: tipoDoMime(arquivo.type), url: URL.createObjectURL(arquivo) });
  }
  renderizarPrevia();
}

function remover_(i) {
  URL.revokeObjectURL(pendentes[i]?.url);
  pendentes.splice(i, 1);
  renderizarPrevia();
}

export function limpar() {
  pendentes.forEach((p) => URL.revokeObjectURL(p.url));
  pendentes = [];
  renderizarPrevia();
}

function renderizarPrevia() {
  const el = $('anexos-previa');
  el.classList.toggle('hidden', !pendentes.length);
  if (!pendentes.length) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <div class="anexos-itens">
      ${pendentes.map((p, i) => `
        <div class="anexo-item" title="${escaparHtml(p.arquivo.name)}">
          ${p.tipo === 'image' ? `<img src="${p.url}" alt="" />`
            : p.tipo === 'audio' ? `<audio src="${p.url}" controls></audio>`
              : `<div class="anexo-doc">${icone(p.tipo === 'video' ? 'video' : 'arquivo', 'w-7 h-7')}<span>${escaparHtml(p.arquivo.name)}</span></div>`}
          <span class="anexo-tamanho">${tamanho(p.arquivo.size)}</span>
          <button type="button" class="anexo-remover" data-remover-anexo="${i}" title="Remover">✕</button>
        </div>`).join('')}
    </div>
    <div class="flex gap-2 items-center">
      <input id="anexo-legenda" class="campo campo-sm flex-1" maxlength="1024" placeholder="Legenda (opcional, vai com o primeiro arquivo)" />
      <button type="button" id="btn-cancelar-anexos" class="btn btn-secundario btn-sm">Cancelar</button>
      <button type="button" id="btn-enviar-anexos" class="btn btn-primario btn-sm">${icone('enviar', 'w-4 h-4')}Enviar ${pendentes.length > 1 ? `(${pendentes.length})` : ''}</button>
    </div>`;
  setTimeout(() => $('anexo-legenda')?.focus(), 30);
  $('anexo-legenda').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); enviarPendentes(); } });
}

const tamanho = (b) => (b >= MB ? `${(b / MB).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.ceil(b / 1024))} KB`);
const nomeSeguro = (nome) => nome.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w.-]+/g, '_').slice(-80);

async function enviarPendentes() {
  const a = ctx.obterAtendimento();
  if (!a || !pendentes.length) return;
  const legenda = $('anexo-legenda')?.value.trim() ?? '';
  const botao = $('btn-enviar-anexos');
  botao.disabled = true;
  botao.innerHTML = '<span class="spinner spinner-sm"></span> Enviando…';
  const fila = [...pendentes];
  let enviados = 0;
  for (const [i, p] of fila.entries()) {
    const caminho = `${ctx.empresaId()}/${a.id}/${crypto.randomUUID()}-${nomeSeguro(p.arquivo.name)}`;
    const up = await supabase.storage.from('midias').upload(caminho, p.arquivo, { contentType: p.arquivo.type, upsert: false });
    if (up.error) { toast(`Falha ao enviar "${p.arquivo.name}": ${up.error.message}`, 'erro', 7000); continue; }
    const { data, error } = await supabase.from('mensagens').insert({
      atendimento_id: a.id,
      conteudo: i === 0 ? legenda : '',
      midia_caminho: caminho, midia_mime: p.arquivo.type, midia_nome: p.arquivo.name, midia_tamanho: p.arquivo.size,
      ...(i === 0 && ctx.respondendo() ? { resposta_a: ctx.respondendo() } : {}),
    }).select().single();
    if (error) { toast(`Falha ao registrar "${p.arquivo.name}": ${error.message}`, 'erro', 7000); continue; }
    enviados += 1;
    ctx.aoEnviar(data);
  }
  limpar();
  if (enviados) toast(enviados > 1 ? `${enviados} arquivos enviados.` : 'Arquivo enviado.', 'sucesso', 2000);
}

// ---------------------------------------------------------------- gravação de áudio
function formatoGravacao() {
  // O WhatsApp aceita OGG/Opus e MP4/AAC; WebM (padrão de alguns navegadores) não
  return ['audio/ogg;codecs=opus', 'audio/mp4'].find((t) => window.MediaRecorder?.isTypeSupported?.(t)) ?? null;
}

async function alternarGravacao() {
  if (gravador) return pararGravacao(true);
  if (!ctx.podeEnviar()) return toast('Assuma o atendimento (com a janela de 24 h aberta) para enviar áudio.', 'aviso');
  const formato = formatoGravacao();
  if (!formato) return toast('Este navegador grava áudio em um formato que o WhatsApp não aceita. Use o Firefox ou o Safari, ou envie um arquivo de áudio.', 'aviso', 8000);
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch {
    return toast('Permita o uso do microfone no navegador para gravar áudio.', 'aviso');
  }
  const partes = [];
  const rec = new MediaRecorder(stream, { mimeType: formato });
  gravador = { rec, stream, inicio: Date.now(), enviar: true, partes };
  rec.ondataavailable = (ev) => { if (ev.data.size) partes.push(ev.data); };
  rec.onstop = () => {
    stream.getTracks().forEach((t) => t.stop());
    const { enviar } = gravador;
    clearInterval(gravador.relogio);
    gravador = null;
    $('gravando').classList.add('hidden');
    $('btn-gravar').classList.remove('gravando');
    if (!enviar || !partes.length) return;
    const tipo = formato.split(';')[0];
    adicionar([new File(partes, `audio-${Date.now()}.${tipo === 'audio/ogg' ? 'ogg' : 'm4a'}`, { type: tipo })]);
  };
  rec.start(250);
  $('gravando').classList.remove('hidden');
  $('btn-gravar').classList.add('gravando');
  gravador.relogio = setInterval(() => {
    const s = Math.floor((Date.now() - gravador.inicio) / 1000);
    $('gravando-tempo').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, 250);
}

function pararGravacao(enviar) {
  if (!gravador) return;
  gravador.enviar = enviar;
  gravador.rec.stop();
}

// ---------------------------------------------------------------- exibição
const cacheLinks = new Map(); // caminho → { url, expira }

/** Bloco da mídia dentro do balão (o link temporário é preenchido por hidratarMidias). */
export function htmlMidia(m) {
  const c = escaparHtml(m.midia_caminho);
  const nome = escaparHtml(m.midia_nome || 'arquivo');
  if (m.tipo === 'image' || (m.midia_mime || '').startsWith('image/')) {
    return `<a class="midia midia-imagem" data-midia="${c}" target="_blank" rel="noopener"><img alt="Imagem" loading="lazy" /></a>`;
  }
  if (m.tipo === 'audio') {
    // Transcrição feita no navegador (aba Transcrição de áudio): aparece embaixo do áudio para toda a equipe
    const transcricao = m.transcricao
      ? `<p class="audio-transcricao" title="Transcrição automática (pode conter erros)">${icone('mensagem', 'w-3.5 h-3.5 shrink-0 mt-0.5')}<span>${escaparHtml(m.transcricao)}</span></p>`
      : m._transcrevendo ? '<p class="audio-transcricao carregando"><span class="spinner spinner-sm"></span><span>Transcrevendo o áudio…</span></p>' : '';
    return `<div class="audio-caixa"><audio class="midia midia-audio" data-midia="${c}" controls preload="none"></audio>
      <button type="button" class="audio-vel" data-vel title="Velocidade">1x</button></div>${transcricao}`;
  }
  if (m.tipo === 'video') return `<video class="midia midia-video" data-midia="${c}" controls preload="metadata"></video>`;
  const kb = m.midia_tamanho ? ` · ${tamanho(m.midia_tamanho)}` : '';
  return `<a class="midia midia-doc" data-midia="${c}" data-baixar="${nome}" target="_blank" rel="noopener">
    ${icone('arquivo', 'w-6 h-6')}<span class="min-w-0"><b class="block truncate">${nome}</b><small>Baixar${kb}</small></span></a>`;
}

/** Texto do balão: esconde o rótulo automático quando a mídia já aparece. */
export function textoVisivel(m) {
  if (!m.midia_caminho) return m.conteudo;
  const padrao = m.tipo === 'document' ? `📄 ${m.midia_nome ?? 'Documento'}` : ROTULO[m.tipo];
  if (m.conteudo === padrao || ROTULOS_RECEBIDOS.has(m.conteudo)) return '';
  // Recebidas com legenda chegam como "📷 Imagem: legenda": mostra só a legenda
  const comLegenda = /^(📷 Imagem|🎬 Vídeo|📄 Documento(: [^:]+)?): ([\s\S]+)$/u.exec(m.conteudo);
  return comLegenda ? comLegenda[3] : m.conteudo;
}

/** Busca links temporários (1 h) para as mídias visíveis, em lote. */
export async function hidratarMidias(raiz) {
  const elementos = [...raiz.querySelectorAll('[data-midia]:not([data-pronto])')];
  if (!elementos.length) return;
  const agora = Date.now();
  const faltam = [...new Set(elementos.map((el) => el.dataset.midia))]
    .filter((c) => !(cacheLinks.get(c)?.expira > agora));
  if (faltam.length) {
    const { data } = await supabase.storage.from('midias').createSignedUrls(faltam, 3600);
    for (const item of data ?? []) {
      if (item.signedUrl) cacheLinks.set(item.path, { url: item.signedUrl, expira: agora + 50 * 60 * 1000 });
    }
  }
  for (const el of elementos) {
    const link = cacheLinks.get(el.dataset.midia)?.url;
    el.dataset.pronto = '1';
    if (!link) { el.classList.add('midia-indisponivel'); el.title = 'Arquivo indisponível'; continue; }
    if (el.tagName === 'A') {
      el.href = el.dataset.baixar ? `${link}&download=${encodeURIComponent(el.dataset.baixar)}` : link;
      el.querySelector('img')?.setAttribute('src', link);
    } else {
      el.src = link;
    }
  }
}

// ---------------------------------------------------------------- galeria
let galeria = [];

export async function abrirGaleria(atendimento) {
  $('galeria-contato').textContent = atendimento.contato?.nome ?? '';
  $('galeria-conteudo').innerHTML = '<div class="spinner mx-auto"></div>';
  abrirModal($('modal-galeria'));
  // Mídias de todos os atendimentos do contato que a pessoa enxerga
  const { data: ats } = await supabase.from('atendimentos').select('id').eq('contato_id', atendimento.contato_id).limit(100);
  const ids = (ats ?? []).map((x) => x.id);
  const { data, error } = ids.length
    ? await supabase.from('mensagens')
      .select('id, tipo, conteudo, midia_caminho, midia_mime, midia_nome, midia_tamanho, enviado_em, remetente_tipo')
      .in('atendimento_id', ids).not('midia_caminho', 'is', null)
      .order('enviado_em', { ascending: false }).limit(300)
    : { data: [] };
  galeria = error ? [] : data;
  mostrarAbaGaleria('image');
}

function mostrarAbaGaleria(aba) {
  document.querySelectorAll('[data-galeria-aba]').forEach((b) => b.classList.toggle('ativa', b.dataset.galeriaAba === aba));
  const itens = galeria.filter((m) => (aba === 'document' ? !['image', 'audio', 'video'].includes(m.tipo) : m.tipo === aba));
  const el = $('galeria-conteudo');
  el.className = aba === 'image' ? 'galeria-grade' : 'galeria-lista';
  el.innerHTML = itens.length
    ? itens.map((m) => `<div class="galeria-item">${htmlMidia(m)}
        <small>${m.remetente_tipo === 'cliente' ? 'Cliente' : 'Equipe'} · ${formatarDataHora(m.enviado_em)}</small></div>`).join('')
    : '<p class="text-sm text-suave p-4 text-center col-span-full">Nenhuma mídia encontrada.</p>';
  hidratarMidias(el);
}

// Usados pelo agendamento com arquivo (js/agendamentos.js)
export { validar as validarArquivo, nomeSeguro, tamanho as tamanhoLegivel };
