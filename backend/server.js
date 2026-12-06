/**
 * backend/server.js
 * Servidor Fastify para Render, Railway, Fly.io ou VPS.
 * Expõe:  GET/POST /webhook   (Meta + Database Webhook do Supabase)
 *         GET      /health    (health check)
 *         GET/POST /agente-pausa (LigaZap-Alerta-Pausa.exe)
 *         GET /marca?chave=... (textos da tela de entrada)
 *
 * Local:  cp .env.example .env  &&  npm install  &&  npm run dev
 */
import Fastify from 'fastify';
import { processarRequisicao, processarAgentePausa, processarMarca } from './webhook.js';

const app = Fastify({ logger: true, bodyLimit: 5 * 1024 * 1024 });

// Mantém o JSON como texto bruto: necessário para validar X-Hub-Signature-256
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, corpo, feito) => feito(null, corpo));

app.get('/health', async () => ({ ok: true, servico: 'ligazap-webhook', hora: new Date().toISOString() }));

app.route({
  method: ['GET', 'POST'],
  url: '/webhook',
  handler: async (req, reply) => {
    const resultado = await processarRequisicao({
      method: req.method,
      query: req.query,
      headers: req.headers,
      rawBody: typeof req.body === 'string' ? req.body : '',
    });
    return reply.code(resultado.status).send(resultado.body);
  },
});

app.get('/agente-pausa', async (req, reply) => {
  const r = await processarAgentePausa({ method: 'GET', headers: req.headers });
  return reply.code(r.status).header('Cache-Control', 'no-store').send(r.body);
});
app.post('/agente-pausa', async (req, reply) => {
  const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
  const r = await processarAgentePausa({ method: 'POST', headers: req.headers, body });
  return reply.code(r.status).header('Cache-Control', 'no-store').send(r.body);
});

app.get('/marca', async (req, reply) => {
  const r = await processarMarca({ method: 'GET', url: req.url, headers: req.headers });
  reply.code(r.status).header('Access-Control-Allow-Origin', '*').header('Cache-Control', r.cache);
  if (r.etag) reply.header('ETag', r.etag);
  return reply.send(r.body ?? '');
});

const porta = Number(process.env.PORT) || 3000;
app.listen({ port: porta, host: '0.0.0.0' }).catch((erro) => {
  app.log.error(erro);
  process.exit(1);
});
