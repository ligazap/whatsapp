/** tema.js — alterna entre o tema claro (padrão) e o escuro, e lembra a escolha. */
export function alternarTema() {
  const raiz = document.documentElement;
  const escuro = raiz.dataset.tema !== 'escuro';
  if (escuro) raiz.dataset.tema = 'escuro'; else delete raiz.dataset.tema;
  try { localStorage.setItem('ligazap.tema', escuro ? 'escuro' : 'claro'); } catch { /* sem armazenamento */ }
}
