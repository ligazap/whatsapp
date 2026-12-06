/**
 * login.js
 * Tela de entrada: login, ativação de acesso por convite (venda ou equipe), recuperação e
 * definição de nova senha. Arquivo separado (sem script inline) por causa da CSP.
 */
import { login, cadastrar, recuperarSenha, atualizarSenha, redirecionarSeLogado, aoMudarAutenticacao, obterSessao, paginaDestino } from './auth.js';
import { estaConfigurado, NOME_PRODUTO } from './supabase-client.js';
import { toast, hidratarIcones } from './utils.js';
import { chaveMarca, marcaImediata, carregarMarca, montarMarca, logoValida } from './marcas.js';

// Os imports deram certo: avisa o vigia de carregamento (js/vigia-carga.js).
document.documentElement.setAttribute('data-iniciado', '');

document.getElementById('ano').textContent = new Date().getFullYear();
document.querySelectorAll('[data-nome-produto]').forEach((el) => { el.textContent = NOME_PRODUTO; });

// Identidade da empresa (?empresa=liga). Só textContent: nada vira HTML. A logo só entra como
// imagem PNG/JPEG/WebP validada (logoValida). Campo vazio = texto padrão do LigaZap.
const parametros = new URLSearchParams(location.search);
// Prévia dentro do Painel do fornecedor (&previa=1): não muda a marca lembrada, não redireciona quem
// está logado e recebe o rascunho do editor por postMessage (só da própria página-mãe, mesma origem).
const previa = parametros.get('previa') === '1' && window.parent !== window;
// Na prévia, a marca vem só do editor (nada de banco nem da marca lembrada neste navegador)
const chave = previa ? null : chaveMarca(location.search);
const LOGO_PADRAO = 'img/ligazap.svg';

function aplicarMarca(marca) {
  const ler = (caminho) => caminho.split('.').reduce((o, k) => o?.[k], marca);
  document.querySelectorAll('[data-marca]').forEach((el) => {
    const v = el.dataset.marca === 'assinatura' ? (chave || previa ? `${marca.organizacao} · ` : '') : ler(el.dataset.marca);
    el.textContent = v ?? '';
  });
  document.querySelectorAll('[data-marca-bloco]').forEach((el) => el.classList.toggle('hidden', !String(ler(el.dataset.marcaBloco) ?? '').trim()));
  document.querySelectorAll('[data-marca-placeholder]').forEach((el) => { el.placeholder = ler(el.dataset.marcaPlaceholder) || el.placeholder; });
  document.querySelectorAll('[data-marca-logo]').forEach((img) => {
    const propria = logoValida(marca.logo);
    img.src = propria ? marca.logo : LOGO_PADRAO;
    img.alt = propria ? `Logo ${marca.organizacao}` : '';
    img.classList.toggle('logo-empresa', propria);
  });
  document.querySelector('[data-marca-rotulo]')?.setAttribute('aria-label', `${marca.selo} · ${marca.organizacao}`);
  document.title = `Entrar · ${NOME_PRODUTO}${chave || previa ? ` · ${marca.organizacao}` : ''}`;
}

// Mostra na hora o que este navegador já conhece e confere com o servidor em seguida (ETag)
const imediata = marcaImediata(chave);
if (chave && !imediata.conhecida && !previa) {
  // Primeira visita com uma marca do banco: espera um pouco para não piscar a tela neutra
  aplicarMarca((await carregarMarca(chave, { tempo: 2500 }))?.marca ?? imediata.marca);
} else {
  aplicarMarca(imediata.marca);
  if (chave) {
    carregarMarca(chave, { assinatura: imediata.assinatura ?? null })
      .then((r) => { if (r?.mudou) aplicarMarca(r.marca); });
  }
}

if (previa) {
  document.body.insertAdjacentHTML('afterbegin', '<div class="lz-previa-faixa">Prévia: nada aqui é salvo</div>');
  window.addEventListener('message', (ev) => {
    if (ev.origin !== location.origin || ev.source !== window.parent || ev.data?.tipo !== 'ligazap-marca') return;
    aplicarMarca(montarMarca(ev.data.dados));
  });
  window.parent.postMessage({ tipo: 'ligazap-previa-pronta' }, location.origin);
  // Na prévia os formulários não fazem nada
  document.querySelectorAll('form').forEach((f) => f.addEventListener('submit', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true));
}

// Acesso do fornecedor: ícone discreto no canto. Usa o mesmo login e, depois, abre o Painel do fornecedor.
let destino = paginaDestino(parametros.get('destino')) === 'dashboard.html' ? null : parametros.get('destino');
function modoFornecedor(ligar) {
  destino = ligar ? 'fornecedor' : null;
  document.getElementById('modo-fornecedor').classList.toggle('hidden', !ligar);
  document.getElementById('btn-acesso-fornecedor').setAttribute('aria-pressed', String(ligar));
  const url = new URLSearchParams(location.search);
  if (ligar) url.set('destino', 'fornecedor'); else url.delete('destino');
  if (!previa) history.replaceState(null, '', location.pathname + (`${url}` ? `?${url}` : ''));
  if (ligar) document.getElementById('login-email').focus();
}
hidratarIcones();
if (destino === 'fornecedor') modoFornecedor(true);
document.getElementById('btn-acesso-fornecedor').addEventListener('click', async () => {
  if (previa) return;
  // Já logado (outra aba): vai direto. O painel confere no banco se a conta é de fornecedor.
  if (await obterSessao()) { location.href = paginaDestino('fornecedor'); return; }
  modoFornecedor(destino !== 'fornecedor');
});
document.getElementById('btn-sair-fornecedor').addEventListener('click', () => modoFornecedor(false));

const telas = document.querySelectorAll('[data-tela]');
function irPara(nome) {
  telas.forEach((f) => {
    f.classList.toggle('hidden', f.dataset.tela !== nome);
    f.querySelector('[data-erro]')?.classList.add('hidden');
  });
  document.querySelector(`[data-tela="${nome}"] input`)?.focus();
}
document.querySelectorAll('[data-ir]').forEach((b) => b.addEventListener('click', () => irPara(b.dataset.ir)));

/** Envolve o submit: trava o botão, mostra erro no próprio formulário. */
function aoEnviar(form, acao) {
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const botao = form.querySelector('button[type="submit"]');
    const erro = form.querySelector('[data-erro]');
    const texto = botao.textContent;
    erro.classList.add('hidden');
    botao.disabled = true;
    botao.innerHTML = '<span class="spinner spinner-sm"></span> Aguarde…';
    try {
      await acao();
    } catch (e) {
      erro.textContent = e.message;
      erro.classList.remove('hidden');
    } finally {
      botao.disabled = false;
      botao.textContent = texto;
    }
  });
}

const valor = (id) => document.getElementById(id).value.trim();

aoEnviar(document.getElementById('form-login'), async () => {
  await login(valor('login-email'), document.getElementById('login-senha').value);
  location.replace(paginaDestino(destino));
});

// Link de convite: index.html?convite=TOKEN&email=pessoa@empresa.com
// Saída por inatividade (js/inatividade.js): explica por que a pessoa voltou para cá
if (parametros.get('saiu') === 'inatividade') {
  toast('Você saiu do LigaZap por inatividade. Entre de novo para continuar.', 'info', 9000);
  history.replaceState(null, '', location.pathname + (parametros.get('empresa') ? `?empresa=${encodeURIComponent(parametros.get('empresa'))}` : ''));
}
const convite = parametros.get('convite') ?? '';
if (convite) {
  document.getElementById('cad-bloco-empresa').classList.add('hidden');
  document.getElementById('cad-subtitulo').textContent =
    'Você recebeu um convite para uma equipe. Use o mesmo e-mail para o qual o convite foi enviado.';
  const emailConvite = parametros.get('email');
  if (emailConvite) document.getElementById('cad-email').value = emailConvite;
  // Tira o token da barra de endereço (histórico, prints, compartilhamento de tela)
  history.replaceState(null, '', location.pathname + (chave ? `?empresa=${chave}` : ''));
}

aoEnviar(document.getElementById('form-cadastro'), async () => {
  const senha = document.getElementById('cad-senha').value;
  if (senha.length < 8) throw new Error('A senha deve ter pelo menos 8 caracteres.');
  // O LigaZap é vendido por licença: o acesso só é criado a partir de um convite
  if (!convite) throw new Error('O acesso ao LigaZap é por convite. Abra o link que você recebeu.');
  const dados = await cadastrar(valor('cad-nome'), valor('cad-email'), senha, { convite });
  if (dados.session) return location.replace('dashboard.html');
  toast('Conta criada! Confirme pelo link enviado ao seu e-mail.', 'sucesso', 7000);
  irPara('login');
});

aoEnviar(document.getElementById('form-recuperar'), async () => {
  await recuperarSenha(valor('rec-email'));
  toast('Se o e-mail estiver cadastrado, você receberá o link em instantes.', 'sucesso', 7000);
  irPara('login');
});

aoEnviar(document.getElementById('form-nova-senha'), async () => {
  const senha = document.getElementById('nova-senha').value;
  if (senha.length < 8) throw new Error('A senha deve ter pelo menos 8 caracteres.');
  await atualizarSenha(senha);
  location.replace('dashboard.html');
});

// Fluxo de inicialização
const emRecuperacao = new URLSearchParams(location.search).has('recuperar') || location.hash.includes('type=recovery');

if (!estaConfigurado()) {
  document.getElementById('aviso-config').classList.remove('hidden');
} else if (emRecuperacao) {
  irPara('nova-senha');
} else if (convite) {
  irPara('cadastro');
} else if (!previa) {
  redirecionarSeLogado(destino);
}

aoMudarAutenticacao((evento) => { if (evento === 'PASSWORD_RECOVERY') irPara('nova-senha'); });
