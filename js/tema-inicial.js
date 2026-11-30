// Aplica o tema salvo antes de a página aparecer (evita "piscar" de tema).
// Script clássico (não-módulo) carregado no <head>; sem inline por causa da CSP.
(function () {
  try {
    if (localStorage.getItem('ligazap.tema') === 'escuro') document.documentElement.dataset.tema = 'escuro';
  } catch (e) { /* sem armazenamento: fica no tema claro */ }
}());
