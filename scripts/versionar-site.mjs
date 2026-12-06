#!/usr/bin/env node
// Põe "?v=<versão>" em todos os módulos e folhas de estilo do site já montado (pasta _site do CI).
//
// Por quê: o GitHub Pages deixa os arquivos em cache no navegador por até 10 minutos. Sem a versão no
// endereço, um navegador podia juntar um fornecedor.js novo com um marcas.js antigo do cache; a importação
// falhava ("does not provide an export named …") e a página ficava carregando para sempre. Com a versão,
// cada publicação só usa arquivos da própria publicação.
//
// Uso: node scripts/versionar-site.mjs <pasta-do-site> <versão>
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const [pasta, versao] = process.argv.slice(2);
if (!pasta || !/^[A-Za-z0-9._-]{1,40}$/.test(versao ?? '')) {
  console.error('Uso: node scripts/versionar-site.mjs <pasta-do-site> <versão>');
  process.exit(1);
}
const v = `?v=${versao}`;

function arquivos(dir) {
  return readdirSync(dir).flatMap((n) => {
    const c = join(dir, n);
    return statSync(c).isDirectory() ? arquivos(c) : [c];
  });
}

let trocas = 0;
const trocar = (texto, re, f) => texto.replace(re, (...m) => { trocas++; return f(...m); });

// Módulos: qualquer texto entre aspas (simples, duplas ou crase) que comece com ./ ou ../ e termine em .js
// (import, import() dinâmico, new URL(...) do worker e do worklet, `./${arquivo}.js`).
const RE_JS = /(['"`])(\.\.?\/[^'"`\s]*?\.js)\1/g;
// HTML: <script src="js/…"> e <link href="css/…">.
const RE_HTML = /((?:src|href)=")((?:js|css)\/[^"?]+\.(?:js|css))"/g;

for (const caminho of arquivos(pasta)) {
  const ext = extname(caminho);
  if (ext !== '.js' && ext !== '.html') continue;
  if (caminho.endsWith('sw.js')) continue; // o service worker precisa manter o endereço fixo
  const antes = readFileSync(caminho, 'utf8');
  const depois = ext === '.js'
    ? trocar(antes, RE_JS, (_, aspas, url) => `${aspas}${url}${v}${aspas}`)
    : trocar(antes, RE_HTML, (_, attr, url) => `${attr}${url}${v}"`);
  if (depois !== antes) writeFileSync(caminho, depois);
}
console.log(`versionar-site: ${trocas} referência(s) com ${v}`);
