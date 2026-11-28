/**
 * tailwind-config.js
 * Configuração do Tailwind (Play CDN). Carregado logo após o script do CDN.
 * As cores apontam para variáveis CSS definidas em css/style.css, então o tema
 * inteiro pode ser trocado editando apenas o :root do CSS.
 */
/* global tailwind */
tailwind.config = {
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
