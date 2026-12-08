/**
 * Supabase falso, em memória, só com o que o webhook usa:
 * from().select/insert/update/upsert/delete + eq/in/is/lt/gt/gte/order/limit + single/maybeSingle,
 * embeds "alias:tabela(colunas)" e as restrições de unicidade relevantes (erro 23505).
 */
import { randomUUID } from 'node:crypto';

const UNICOS = {
  contatos: [['empresa_id', 'ddi', 'numero_telefone']],
  mensagens: [['wa_message_id']],
  status_orfaos: [['wa_message_id', 'status']],
  canais_segredos: [['canal_id']],
  modelos_mensagem: [['canal_id', 'nome', 'idioma']],
};

const PADROES = {
  atendimentos: () => ({ status: 'pendente', nao_lidas: 0, criado_em: new Date().toISOString() }),
  mensagens: () => ({ enviado_em: new Date().toISOString(), wa_message_id: null, processado_em: null, erro_detalhe: null }),
  status_orfaos: () => ({ recebido_em: new Date().toISOString() }),
};

export function criarSupabaseFalso(inicial = {}) {
  const tabelas = structuredClone(inicial);
  const tabela = (nome) => (tabelas[nome] ??= []);

  function violaUnico(nome, linha, ignorar) {
    for (const cols of UNICOS[nome] ?? []) {
      if (cols.some((c) => linha[c] == null)) continue;
      if (tabela(nome).some((r) => r !== ignorar && cols.every((c) => r[c] === linha[c]))) return true;
    }
    // Índice único parcial: um atendimento aberto por contato em cada canal
    if (nome === 'atendimentos' && ['pendente', 'ativo'].includes(linha.status)) {
      return tabela(nome).some((r) => r !== ignorar && r.contato_id === linha.contato_id
        && r.canal_id === linha.canal_id && ['pendente', 'ativo'].includes(r.status));
    }
    return false;
  }

  function comEmbeds(linha, colunas) {
    const saida = { ...linha };
    for (const [, alias, outra] of (colunas ?? '').matchAll(/(\w+):(\w+)\s*\(/g)) {
      saida[alias] = tabela(outra).find((r) => r.id === linha[`${alias}_id`]) ?? null;
    }
    return saida;
  }

  class Consulta {
    constructor(nome) { Object.assign(this, { nome, op: 'select', filtros: [], colunas: '*', retornar: null }); }
    select(colunas = '*') { if (this.op === 'select') this.colunas = colunas; else this.retornar = colunas; return this; }
    insert(dados) { this.op = 'insert'; this.dados = dados; return this; }
    update(dados) { this.op = 'update'; this.dados = dados; return this; }
    upsert(dados, opcoes = {}) { this.op = 'upsert'; this.dados = dados; this.opcoes = opcoes; return this; }
    delete() { this.op = 'delete'; return this; }
    eq(c, v) {
      const [col, chave] = c.split('->>');   // "dados->>chave": texto do campo JSON
      this.filtros.push(chave ? (r) => r[col]?.[chave] != null && String(r[col][chave]) === String(v) : (r) => r[c] === v);
      return this;
    }
    in(c, vs) { this.filtros.push((r) => vs.includes(r[c])); return this; }
    is(c, v) { this.filtros.push((r) => (r[c] ?? null) === v); return this; }
    lt(c, v) { this.filtros.push((r) => r[c] != null && r[c] < v); return this; }
    gt(c, v) { this.filtros.push((r) => r[c] != null && r[c] > v); return this; }
    gte(c, v) { this.filtros.push((r) => r[c] != null && r[c] >= v); return this; }
    order(c, { ascending = true } = {}) { this.ordem = { c, ascending }; return this; }
    limit(n) { this.limite = n; return this; }
    single() { this.unico = 'single'; return this; }
    maybeSingle() { this.unico = 'maybe'; return this; }
    then(ok, falha) { return Promise.resolve().then(() => this.executar()).then(ok, falha); }

    filtrar() {
      let linhas = tabela(this.nome).filter((r) => this.filtros.every((f) => f(r)));
      if (this.ordem) {
        const { c, ascending } = this.ordem;
        linhas = [...linhas].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (ascending ? 1 : -1));
      }
      return this.limite ? linhas.slice(0, this.limite) : linhas;
    }

    responder(linhas, colunas) {
      const dados = linhas.map((l) => comEmbeds(l, colunas));
      if (this.unico === 'single') {
        return dados.length === 1 ? { data: dados[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'esperava 1 linha' } };
      }
      if (this.unico === 'maybe') {
        return dados.length > 1 ? { data: null, error: { code: 'PGRST116', message: 'mais de 1 linha' } } : { data: dados[0] ?? null, error: null };
      }
      return { data: dados, error: null };
    }

    executar() {
      const nome = this.nome;
      if (this.op === 'select') return this.responder(this.filtrar(), this.colunas);

      if (this.op === 'insert' || this.op === 'upsert') {
        const novos = [];
        for (const d of [].concat(this.dados)) {
          const linha = { id: randomUUID(), ...(PADROES[nome]?.() ?? {}), ...d };
          if (this.op === 'upsert' && this.opcoes.onConflict && !this.opcoes.ignoreDuplicates) {
            const cols = this.opcoes.onConflict.split(',');
            const existente = tabela(nome).find((r) => cols.every((c) => r[c] === linha[c]));
            if (existente) { Object.assign(existente, d); novos.push(existente); continue; }
          }
          if (violaUnico(nome, linha)) {
            if (this.op === 'upsert' && this.opcoes.ignoreDuplicates) continue;
            return { data: null, error: { code: '23505', message: 'duplicate key value' } };
          }
          tabela(nome).push(linha);
          novos.push(linha);
        }
        return this.retornar ? this.responder(novos, this.retornar) : { data: null, error: null };
      }

      if (this.op === 'update') {
        const alvo = this.filtrar();
        for (const r of alvo) {
          const nova = { ...r, ...this.dados };
          if (violaUnico(nome, nova, r)) return { data: null, error: { code: '23505', message: 'duplicate key value' } };
          Object.assign(r, this.dados);
        }
        return this.retornar ? this.responder(alvo, this.retornar) : { data: null, error: null };
      }

      if (this.op === 'delete') {
        const alvo = new Set(this.filtrar());
        tabelas[nome] = tabela(nome).filter((r) => !alvo.has(r));
        return { data: null, error: null };
      }
      throw new Error(`operação não suportada: ${this.op}`);
    }
  }

  const arquivos = new Map();
  const storage = {
    from: (bucket) => ({
      upload: async (caminho, corpo, opcoes = {}) => { arquivos.set(`${bucket}/${caminho}`, { corpo, ...opcoes }); return { data: { path: caminho }, error: null }; },
      remove: async (caminhos) => {
        if (storage.falhar) return { data: null, error: { message: storage.falhar } };
        const removidos = caminhos.filter((c) => arquivos.delete(`${bucket}/${c}`));
        return { data: removidos.map((name) => ({ name })), error: null };
      },
      createSignedUrl: async (caminho) => (arquivos.has(`${bucket}/${caminho}`)
        ? { data: { signedUrl: `https://storage.falso/${bucket}/${caminho}?token=t` }, error: null }
        : { data: null, error: { message: 'Object not found' } }),
    }),
  };
  // RPCs usadas pelo backend. token_canal imita a função do banco (que lê do Vault).
  const rpc = async (nome, args = {}) => {
    if (nome === 'token_canal') {
      const s = tabela('canais_segredos').find((r) => r.canal_id === args.p_canal_id);
      return { data: s?.token_meta ?? null, error: null };
    }
    // Respostas fixas que o teste define (ex.: reservar_alertas_pausa)
    if (falso.rpcRespostas && nome in falso.rpcRespostas) {
      const r = falso.rpcRespostas[nome];
      if (typeof r !== 'function') return { data: r, error: null };
      try { return { data: r(args), error: null }; } catch (e) { return { data: null, error: { message: e.message, code: e.code } }; }
    }
    return { data: null, error: { message: `RPC desconhecida no Supabase falso: ${nome}` } };
  };
  const falso = { tabelas, arquivos, storage, rpc, rpcRespostas: null, from: (nome) => new Consulta(nome) };
  return falso;
}
