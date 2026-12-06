/**
 * exportar-conversa.js
 * "Exportar conversa (PDF)": monta um registro do atendimento para imprimir ou salvar em PDF pelo próprio navegador
 * (Ctrl+P → Salvar como PDF), sem serviço externo. Usado para anexar ao prontuário.
 * O registro vai numa área própria (#area-impressao); o CSS de impressão esconde o resto da tela.
 * Contém dados pessoais e de saúde: o rodapé lembra a guarda conforme a LGPD.
 */
import { supabase } from './supabase-client.js';
import { escaparHtml, toast } from './utils.js';

const dataHora = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');

function autor(m, contato) {
  if (m.remetente_tipo === 'atendente') return m.remetente_nome || 'Equipe';
  if (m.remetente_tipo === 'sistema') return 'Sistema';
  return contato?.nome || m.remetente_nome || 'Paciente';
}

function linhaMensagem(m, contato) {
  let texto = escaparHtml(m.conteudo ?? '');
  if (m.midia_nome && !String(m.conteudo ?? '').includes(m.midia_nome)) texto += `<br/><i>Arquivo: ${escaparHtml(m.midia_nome)}</i>`;
  if (m.transcricao) texto += `<br/><i>Transcrição do áudio: ${escaparHtml(m.transcricao)}</i>`;
  if (m.status_leitura === 'erro') texto += '<br/><i>(não entregue)</i>';
  const classe = m.remetente_tipo === 'sistema' ? 'imp-sistema' : m.remetente_tipo === 'atendente' ? 'imp-equipe' : 'imp-paciente';
  return `<tr class="${classe}"><td class="imp-hora">${escaparHtml(dataHora(m.enviado_em))}</td>
    <td class="imp-autor">${escaparHtml(autor(m, contato))}</td><td class="imp-texto">${texto}</td></tr>`;
}

/**
 * @param {object} a       atendimento (com contato, canal, departamento e responsavel)
 * @param {object} perfil  quem está exportando (nome e empresa)
 */
export async function exportarConversa(a, perfil) {
  if (!a) return;
  const [msgs, notas] = await Promise.all([
    supabase.from('mensagens')
      .select('enviado_em, remetente_tipo, remetente_nome, conteudo, midia_nome, transcricao, status_leitura')
      .eq('atendimento_id', a.id).order('enviado_em', { ascending: true }).limit(5000),
    supabase.from('anotacoes').select('criado_em, autor_nome, texto').eq('atendimento_id', a.id).order('criado_em'),
  ]);
  if (msgs.error) return toast(`Não foi possível exportar: ${msgs.error.message}`, 'erro', 6000);
  const contato = a.contato ?? {};
  const telefone = contato.numero_telefone ? `+${contato.ddi ?? ''} ${contato.numero_telefone}` : '—';
  const campos = [
    ['Protocolo', a.codigo_ticket], ['Paciente', contato.nome ?? '—'], ['Telefone', telefone],
    ['Canal', a.canal?.nome ?? '—'], ['Equipe', a.departamento?.nome ?? 'Fila geral'],
    ['Responsável', a.responsavel?.nome ?? '—'], ['Aberto em', dataHora(a.criado_em)],
    ['Encerrado em', a.status === 'encerrado' ? dataHora(a.encerrado_em) : 'Em andamento'],
  ];
  const linhasNotas = (notas.data ?? []).map((n) => `<tr><td class="imp-hora">${escaparHtml(dataHora(n.criado_em))}</td>
    <td class="imp-autor">${escaparHtml(n.autor_nome ?? 'Equipe')}</td><td class="imp-texto">${escaparHtml(n.texto)}</td></tr>`).join('');

  let area = document.getElementById('area-impressao');
  if (!area) {
    area = document.createElement('div');
    area.id = 'area-impressao';
    document.body.appendChild(area);
  }
  area.innerHTML = `
    <header class="imp-topo">
      <div><h1>Registro de atendimento</h1><p>${escaparHtml(perfil?.empresa?.nome ?? '')} · WhatsApp</p></div>
      <p class="imp-gerado">Gerado em ${escaparHtml(dataHora(new Date().toISOString()))}<br/>por ${escaparHtml(perfil?.nome ?? '')}</p>
    </header>
    <dl class="imp-dados">${campos.map(([k, v]) => `<div><dt>${escaparHtml(k)}</dt><dd>${escaparHtml(String(v ?? '—'))}</dd></div>`).join('')}</dl>
    <h2>Mensagens (${msgs.data.length})</h2>
    <table class="imp-tabela"><thead><tr><th>Data e hora</th><th>De</th><th>Mensagem</th></tr></thead>
      <tbody>${msgs.data.map((m) => linhaMensagem(m, contato)).join('') || '<tr><td colspan="3">Sem mensagens.</td></tr>'}</tbody></table>
    ${linhasNotas ? `<h2>Anotações internas da equipe</h2>
      <table class="imp-tabela"><thead><tr><th>Data e hora</th><th>Autor</th><th>Anotação</th></tr></thead><tbody>${linhasNotas}</tbody></table>` : ''}
    <footer class="imp-rodape">Documento gerado pelo LigaZap. Contém dados pessoais e de saúde do paciente: guarde e compartilhe apenas
      conforme a LGPD e as regras do prontuário.</footer>`;
  const titulo = document.title;
  document.title = `Atendimento ${a.codigo_ticket}`; // vira o nome sugerido do PDF
  const limpar = () => { document.title = titulo; area.innerHTML = ''; window.removeEventListener('afterprint', limpar); };
  window.addEventListener('afterprint', limpar);
  toast('Na janela de impressão, escolha "Salvar como PDF" como destino.', 'info', 6000);
  setTimeout(() => window.print(), 50);
}
