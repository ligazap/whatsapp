/**
 * auth.js
 * Fluxos de autenticação: login, cadastro, recuperação de senha, logout,
 * verificação de sessão e leitura do perfil (tabela public.usuarios).
 */
import { supabase } from './supabase-client.js';
import { limparSessaoTela } from './sessao-tela.js';

/** URL da pasta atual — funciona em domínio próprio e em usuario.github.io/repositorio/. */
export function urlBase() {
  return location.origin + location.pathname.replace(/[^/]*$/, '');
}

const TRADUCOES = {
  'Invalid login credentials': 'E-mail ou senha incorretos.',
  'Email not confirmed': 'Confirme seu e-mail antes de entrar (verifique a caixa de entrada).',
  'User already registered': 'Este e-mail já está cadastrado.',
  'Password should be at least': 'A senha deve ter pelo menos 8 caracteres.',   // Auth do Supabase: mínimo 8 (dez/2026)
  'Unable to validate email address: invalid format': 'Formato de e-mail inválido.',
  'Email rate limit exceeded': 'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
  'New password should be different from the old password.': 'A nova senha deve ser diferente da anterior.',
  // O trigger de cadastro recusa convites inválidos; o Supabase Auth devolve esta mensagem genérica
  'Database error saving new user': 'Não foi possível ativar o acesso. Confira se o link do convite está completo, se ainda é válido e se o e-mail é o mesmo do convite. Se estiver tudo certo, a empresa pode ter usado todas as licenças: fale com o administrador.',
};

function traduzirErro(error) {
  const msg = error?.message ?? String(error);
  const conhecida = Object.keys(TRADUCOES).find((k) => msg.includes(k));
  return new Error(conhecida ? TRADUCOES[conhecida] : msg);
}

export async function login(email, senha) {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password: senha });
  if (error) throw traduzirErro(error);
  return data;
}

/**
 * Cadastro. Sem convite → cria uma empresa nova (a pessoa vira admin).
 * Com convite → entra na empresa de quem convidou (o banco valida token + e-mail).
 */
export async function cadastrar(nome, email, senha, { empresa = '', convite = '' } = {}) {
  const { data, error } = await supabase.auth.signUp({
    email,
    password: senha,
    options: {
      data: convite ? { nome, convite } : { nome, empresa },
      emailRedirectTo: `${urlBase()}dashboard.html`,
    },
  });
  if (error) throw traduzirErro(error);
  return data; // data.session é null quando a confirmação de e-mail está ativa
}

export async function recuperarSenha(email) {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${urlBase()}index.html?recuperar=1`,
  });
  if (error) throw traduzirErro(error);
}

export async function atualizarSenha(novaSenha) {
  const { error } = await supabase.auth.updateUser({ password: novaSenha });
  if (error) throw traduzirErro(error);
}

export async function obterSessao() {
  const { data, error } = await supabase.auth.getSession();
  if (error) return null;
  return data.session;
}

/** Use nas páginas protegidas: redireciona para o login se não houver sessão (e volta para cá depois). */
export async function exigirSessao(destino = null) {
  const sessao = await obterSessao();
  if (!sessao) {
    location.replace(Object.hasOwn(DESTINOS, destino ?? '') ? `index.html?destino=${destino}` : 'index.html');
    return null;
  }
  return sessao;
}

/**
 * Páginas para onde o login pode mandar depois de entrar (?destino=). Lista fechada: nunca um
 * endereço vindo da URL, para o link de login não virar um redirecionamento para fora do LigaZap.
 */
export const DESTINOS = { fornecedor: 'fornecedor.html', supervisao: 'supervisao.html' };
export const paginaDestino = (nome) => (Object.hasOwn(DESTINOS, nome ?? '') ? DESTINOS[nome] : 'dashboard.html');

/** Use na tela de login: se já estiver logado, vai direto para o painel (ou para o destino pedido). */
export async function redirecionarSeLogado(destino = null) {
  const sessao = await obterSessao();
  if (sessao) location.replace(paginaDestino(destino));
}

/** Perfil de negócio do usuário logado (nome, função, status…). */
export async function obterPerfil() {
  const { data: { user }, error: erroUser } = await supabase.auth.getUser();
  if (erroUser || !user) throw erroUser ?? new Error('Sessão inválida.');

  const { data, error } = await supabase
    .from('usuarios')
    .select('id, empresa_id, nome, codinome, ramal, email, funcao, avatar_url, status_online, pausa_motivo, pausa_desde, pausa_limite_min, pausa_motivo_id, empresa:empresas ( id, nome, alerta_espera_min, modo_sem_custo, sessao_inatividade_min )')
    .eq('supabase_auth_id', user.id)
    .single();
  if (error) throw error;
  return data;
}

export async function definirStatusOnline(online) {
  const sessao = await obterSessao();
  if (!sessao) return;
  const { error } = await supabase
    .from('usuarios')
    .update({ status_online: online })
    .eq('supabase_auth_id', sessao.user.id);
  if (error) throw error;
}

export async function logout() {
  limparSessaoTela();
  try { await definirStatusOnline(false); } catch { /* segue mesmo assim */ }
  await supabase.auth.signOut();
  location.replace('index.html');
}

export function aoMudarAutenticacao(callback) {
  const { data } = supabase.auth.onAuthStateChange((evento, sessao) => callback(evento, sessao));
  return () => data.subscription.unsubscribe();
}
