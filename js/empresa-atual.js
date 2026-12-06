/**
 * empresa-atual.js
 * Chaves da empresa de quem está logado que vários módulos consultam (lidas no login, em auth.js → obterPerfil).
 *   • modo sem custo: a empresa não envia nada que a Meta cobre. Modelos de marketing e autenticação são cobrados
 *     em todo envio; os de utilidade só fora da janela de 24 h. O banco confere de novo (privado.fn_exigir_envio_gratuito).
 */
let empresa = {};

/** Guarda a linha da empresa (o mesmo objeto de estado.perfil.empresa, então alterações nele valem aqui). */
export function definirEmpresa(e) { empresa = e ?? {}; }

export const modoSemCusto = () => empresa.modo_sem_custo !== false;

/** Categorias que a Meta cobra em todo envio. */
export const categoriaCobrada = (c) => ['MARKETING', 'AUTHENTICATION'].includes(String(c ?? '').toUpperCase());

/** Modelos que podem ser usados agora (no modo sem custo, sem marketing nem autenticação). */
export const modelosPermitidos = (modelos) => (modoSemCusto() ? modelos.filter((m) => !categoriaCobrada(m.categoria)) : modelos);
