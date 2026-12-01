/**
 * Configuração do Tailwind (build estático: gera css/tailwind.css).
 * As cores apontam para variáveis CSS definidas em css/style.css, então o tema
 * inteiro pode ser trocado editando apenas o :root do CSS.
 * Depois de mudar classes no HTML ou no JS, rode: npm run css
 */
module.exports = {
  content: ['./index.html', './dashboard.html', './fornecedor.html', './supervisao.html', './js/**/*.js'],
  theme: {
    extend: {
      colors: {
        app: 'rgb(var(--cor-fundo) / <alpha-value>)',
        painel: 'rgb(var(--cor-painel) / <alpha-value>)',
        elevado: 'rgb(var(--cor-elevado) / <alpha-value>)',
        borda: 'rgb(var(--cor-borda) / <alpha-value>)',
        texto: 'rgb(var(--cor-texto) / <alpha-value>)',
        suave: 'rgb(var(--cor-suave) / <alpha-value>)',
        destaque: 'rgb(var(--cor-destaque) / <alpha-value>)',
        'destaque-forte': 'rgb(var(--cor-destaque-forte) / <alpha-value>)',
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'],
      },
    },
  },
};
