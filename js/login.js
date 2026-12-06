/**
 * login.js
 * Tela de entrada: login, ativação de acesso por convite (venda ou equipe), recuperação e
 * definição de nova senha. Arquivo separado (sem script inline) por causa da CSP.
 */
import { login, cadastrar, recuperarSenha, atualizarSenha, redirecionarSeLogado, aoMudarAutenticacao } from './auth.js';
import { estaConfigurado, NOME_PRODUTO } from './supabase-client.js';
import { toast } from './utils.js';
import { chaveMarca, marcaImediata, carregarMarca } from './marcas.js';

document.getElementById('ano').textContent = new Date().getFullYear();
document.querySelectorAll('[data-nome-produto]').forEach((el) => { el.textContent = NOME_PRODUTO; });

// Identidade da empresa (?empresa=liga). Só textContent: nada vira HTML.
// Prévia do Painel do fornecedor (&previa=1): lê sem cache e não muda a marca lembrada.
const previa = new URLSearchParams(location.search).get('previa') === '1';
const chave = chaveMarca(location.search, { lembrar: !previa });
function aplicarMarca(marca) {
  const ler = (caminho) => caminho.split('.').reduce((o, k) => o?.[k], marca);
  document.querySelectorAll('[data-marca]').forEach((el) => {
    const v = el.dataset.marca === 'rodape' ? (chave ? `${marca.organizacao} · ` : '') : ler(el.dataset.marca);
    el.textContent = v ?? '';
  });
  document.querySelectorAll('[data-marca-placeholder]').forEach((el) => { el.placeholder = ler(el.dataset.marcaPlaceholder) ?? el.placeholder; });
  document.querySelector('[data-marca-rotulo]')?.setAttribute('aria-label', `${marca.selo} · ${marca.organizacao}`);
  document.title = `Entrar · ${NOME_PRODUTO}${chave ? ` · ${marca.organizacao}` : ''}`;
}
const imediata = marcaImediata(chave);
if (chave && (!imediata.conhecida || previa)) {
  // Primeira visita com uma marca do banco: espera um pouco para não piscar a tela neutra
  aplicarMarca((await carregarMarca(chave, { tempo: 2500, fresca: previa, lembrar: !previa })) ?? imediata.marca);
} else {
  aplicarMarca(imediata.marca);
  if (chave) carregarMarca(chave).then((m) => { if (m) aplicarMarca(m); });
}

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
  location.replace('dashboard.html');
});

// Link de convite: index.html?convite=TOKEN&email=pessoa@empresa.com
const parametros = new URLSearchParams(location.search);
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
} else {
  redirecionarSeLogado();
}

aoMudarAutenticacao((evento) => { if (evento === 'PASSWORD_RECOVERY') irPara('nova-senha'); });
