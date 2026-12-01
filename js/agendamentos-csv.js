/**
 * agendamentos-csv.js
 * Lê uma planilha CSV de contatos (exportada do Excel ou do Google Planilhas) para agendar mensagens.
 * Aceita ";" ou "," como separador, com ou sem cabeçalho. Colunas reconhecidas pelo cabeçalho:
 * telefone/celular/whatsapp/número e nome. Sem cabeçalho: a coluna com mais telefones e a primeira de texto.
 * Telefones do Brasil: DDD + número (10 ou 11 dígitos), com ou sem o 55 na frente.
 */

/** Divide o texto em linhas e colunas, respeitando aspas ("a;b" fica numa coluna só). */
export function lerCsv(texto) {
  const limpo = texto.replace(/^﻿/, '');
  const primeira = limpo.split(/\r?\n/, 1)[0] ?? '';
  const sep = (primeira.match(/;/g)?.length ?? 0) >= (primeira.match(/,/g)?.length ?? 0) ? ';' : ',';
  const linhas = [];
  let linha = [];
  let campo = '';
  let aspas = false;
  for (let i = 0; i < limpo.length; i += 1) {
    const c = limpo[i];
    if (aspas) {
      if (c === '"' && limpo[i + 1] === '"') { campo += '"'; i += 1; } else if (c === '"') aspas = false; else campo += c;
    } else if (c === '"') aspas = true;
    else if (c === sep) { linha.push(campo); campo = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && limpo[i + 1] === '\n') i += 1;
      linha.push(campo); linhas.push(linha); linha = []; campo = '';
    } else campo += c;
  }
  if (campo || linha.length) { linha.push(campo); linhas.push(linha); }
  return linhas.map((l) => l.map((x) => x.trim())).filter((l) => l.some(Boolean));
}

/** Telefone brasileiro normalizado (DDD + número) ou null. */
export function normalizarTelefone(valor) {
  let d = String(valor ?? '').replace(/\D/g, '');
  if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1); // 0 + DDD + número fixo
  return /^[1-9]\d{9,10}$/.test(d) ? d : null;
}

const semAcento = (t) => t.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

/** { contatos: [{ numero, nome }], invalidas: number } — números repetidos entram uma vez. */
export function contatosDoCsv(texto) {
  const linhas = lerCsv(texto);
  if (!linhas.length) return { contatos: [], invalidas: 0 };
  const cab = linhas[0].map(semAcento);
  let colTel = cab.findIndex((c) => /telefone|celular|whatsapp|numero|fone/.test(c));
  let colNome = cab.findIndex((c) => /nome|paciente|cliente/.test(c));
  const temCabecalho = colTel >= 0;
  const dados = temCabecalho ? linhas.slice(1) : linhas;
  if (!temCabecalho) {
    const largura = Math.max(...dados.map((l) => l.length));
    const pontos = Array.from({ length: largura }, (_, i) => dados.filter((l) => normalizarTelefone(l[i])).length);
    colTel = pontos.indexOf(Math.max(...pontos));
    colNome = Array.from({ length: largura }, (_, i) => i)
      .find((i) => i !== colTel && dados.some((l) => /[a-zA-ZÀ-ú]/.test(l[i] ?? ''))) ?? -1;
  }
  const vistos = new Map();
  let invalidas = 0;
  for (const l of dados) {
    const numero = normalizarTelefone(l[colTel]);
    if (!numero) { invalidas += 1; continue; }
    if (!vistos.has(numero)) vistos.set(numero, { numero, nome: colNome >= 0 ? (l[colNome] ?? '').slice(0, 120) : '' });
  }
  return { contatos: [...vistos.values()], invalidas };
}

/** Variações do mesmo celular (com e sem o 9 depois do DDD), para achar contatos já cadastrados. */
export function variacoes(numero) {
  const v = new Set([numero]);
  if (numero.length === 11 && numero[2] === '9') v.add(numero.slice(0, 2) + numero.slice(3));
  if (numero.length === 10 && /[6-9]/.test(numero[2])) v.add(`${numero.slice(0, 2)}9${numero.slice(2)}`);
  return [...v];
}
