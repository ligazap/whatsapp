/**
 * config/pacotes.js
 * Pacotes prontos de configuração (equipes, motivos, pausas, respostas, etiquetas, variáveis, feriados, menu e textos).
 * Aplicados pela RPC aplicar_pacote: só ACRESCENTAM (nada é apagado ou sobrescrito com o mesmo nome) e o banco guarda
 * o que foi criado, para a RPC remover_pacote desfazer (itens já usados em atendimentos ficam, para não perder histórico).
 * Textos genéricos, sem dados reais de nenhuma empresa ou paciente (o repositório é público).
 */
const base = {
  formato: 'ligazap-configuracao', versao: 1,
  etiquetas: [
    { nome: 'Prioridade', cor: '#e5484d' }, { nome: 'Retorno', cor: '#53bdeb' },
    { nome: 'Convênio', cor: '#8e4ec6' }, { nome: 'Particular', cor: '#f5a623' },
  ],
};

// Feriados nacionais de data fixa (repetem todo ano). Os móveis e os locais ficam nas sugestões da seção Feriados.
const FERIADOS_NACIONAIS = [
  ['01-01', 'Confraternização Universal'], ['04-21', 'Tiradentes'], ['05-01', 'Dia do Trabalho'],
  ['09-07', 'Independência do Brasil'], ['10-12', 'Nossa Senhora Aparecida'], ['11-02', 'Finados'],
  ['11-15', 'Proclamação da República'], ['11-20', 'Dia Nacional de Zumbi e da Consciência Negra'], ['12-25', 'Natal'],
].map(([d, nome]) => ({ data: `2026-${d}`, nome, anual: true }));

// Textos automáticos comuns aos dois pacotes
const TEXTOS_COMUNS = {
  mensagem_transferencia: '{{cliente}}, estamos transferindo você para a equipe {{equipe}}. Em instantes alguém continua o seu atendimento.',
  mensagem_encerramento: 'Seu atendimento foi finalizado. Protocolo: {{protocolo}}. Se precisar, é só mandar uma nova mensagem!',
  mensagem_feriado: 'Olá! Hoje é {{feriado}} e não há atendimento pelo WhatsApp. Responderemos no próximo dia útil.',
  nps_pergunta: 'De 0 a 10, quanto você recomendaria o nosso atendimento? Responda apenas com o número.',
  nps_agradecimento: 'Obrigado pela sua avaliação! 💚',
  optout_mensagem: 'Pronto! Você não vai mais receber lembretes e avisos programados por aqui. Para voltar a receber, envie VOLTAR.',
  optin_mensagem: 'Combinado! Você voltou a receber nossos lembretes e avisos por aqui.',
  alta_demanda_mensagem: '{{cliente}}, estamos com muitas mensagens agora ({{fila}} pessoas na fila). Seu atendimento pode demorar um pouco mais, mas você não perde a vez.',
};

export const PACOTES = {
  hospital: {
    nome: 'Hospital',
    descricao: 'Agendamento, exames, resultados, financeiro e atendimento geral: 5 equipes, 12 respostas, menu de boas-vindas, motivos, pausas, feriados nacionais e todos os textos automáticos.',
    config: {
      ...base,
      empresa: {
        ...TEXTOS_COMUNS,
        saudacao_automatica: 'Olá, {{cliente}}! Meu nome é {{atendente}} e vou seguir com o seu atendimento (protocolo {{protocolo}}). Como posso ajudar?',
        fila_mensagem: 'Recebemos sua mensagem! Você é o número {{posicao}} na fila. Em instantes alguém da nossa equipe vai te atender.',
        fila_intervalo_min: 10,
        mensagem_fora_expediente: 'Olá! Nosso atendimento pelo WhatsApp funciona das {{inicio}} às {{fim}}. Sua mensagem ficou registrada e responderemos assim que possível.',
        alerta_espera_min: 10,
        alta_demanda_limite: 10,
        inatividade_mensagem: 'Como não tivemos retorno, estamos encerrando este atendimento. Se precisar, é só mandar uma nova mensagem.',
        menu_mensagem: 'Olá! Para agilizar o seu atendimento, responda com o número da opção desejada:',
      },
      equipes: [
        { nome: 'Agendamento', cor: '#00a884' }, { nome: 'Exames', cor: '#53bdeb' },
        { nome: 'Resultados', cor: '#8e4ec6' }, { nome: 'Financeiro', cor: '#f5a623' },
        { nome: 'Atendimento geral', cor: '#64748b' },
      ],
      motivos: [
        { tipo: 'encerramento', nome: 'Consulta agendada' }, { tipo: 'encerramento', nome: 'Exame agendado' },
        { tipo: 'encerramento', nome: 'Resultado enviado' }, { tipo: 'encerramento', nome: 'Dúvida esclarecida' },
        { tipo: 'encerramento', nome: 'Encaminhado para outro setor' },
        { tipo: 'encerramento', nome: 'Consulta remarcada' }, { tipo: 'encerramento', nome: 'Exame remarcado' },
        { tipo: 'encerramento', nome: 'Cancelamento a pedido do paciente' },
        { tipo: 'encerramento', nome: 'Sem resposta do paciente', pesquisa_nps: false },
        { tipo: 'encerramento', nome: 'Atendimento expirado', pesquisa_nps: false },
        { tipo: 'pausa', nome: 'Almoço', duracao_max_min: 60 }, { tipo: 'pausa', nome: 'Lanche', duracao_max_min: 15 },
        { tipo: 'pausa', nome: 'Banheiro', duracao_max_min: 10 }, { tipo: 'pausa', nome: 'Reunião', duracao_max_min: 60 },
        { tipo: 'pausa', nome: 'Treinamento', duracao_max_min: 60 },
      ],
      respostas: [
        { atalho: 'ola', grupo: 'Geral', conteudo: 'Olá, {{cliente}}! Aqui é {{atendente}}. Como posso ajudar?' },
        { atalho: 'documentos', grupo: 'Agendamento', equipe: 'Agendamento', conteudo: 'Para o agendamento, envie por aqui uma foto do documento com foto, da carteirinha do convênio (se tiver) e do pedido médico.' },
        { atalho: 'confirmado', grupo: 'Agendamento', equipe: 'Agendamento', conteudo: 'Prontinho, {{cliente}}! Seu horário está confirmado. Chegue com 15 minutos de antecedência e traga um documento com foto.' },
        { atalho: 'preparo', grupo: 'Exames', equipe: 'Exames', conteudo: 'Vou te enviar as orientações de preparo do exame. Qualquer dúvida, é só perguntar por aqui.' },
        { atalho: 'resultado', grupo: 'Resultados', equipe: 'Resultados', conteudo: 'Para liberar o resultado, preciso do nome completo e da data de nascimento do paciente.' },
        { atalho: 'aguarde', grupo: 'Geral', conteudo: 'Um momento, {{cliente}}, estou verificando para você.' },
        { atalho: 'encerrar', grupo: 'Geral', conteudo: 'Posso ajudar em algo mais? Se não, vou encerrar o atendimento. Obrigado pelo contato!' },
        { atalho: 'transferir', grupo: 'Geral', conteudo: 'Vou transferir você para a equipe responsável, que vai continuar o atendimento. Só um momento!' },
        { atalho: 'remarcar', grupo: 'Agendamento', equipe: 'Agendamento', conteudo: 'Claro, {{cliente}}! Para remarcar, me informe o nome completo do paciente e as datas e horários de sua preferência.' },
        { atalho: 'jejum', grupo: 'Exames', equipe: 'Exames', conteudo: 'Este exame pede preparo. Vou te enviar as orientações completas; siga com atenção e, se tiver dúvida, pergunte por aqui antes do dia do exame.' },
        { atalho: 'retirada', grupo: 'Resultados', equipe: 'Resultados', conteudo: 'Seu resultado está disponível. Você pode recebê-lo por aqui, em PDF, ou retirar presencialmente com um documento com foto.' },
        { atalho: 'convenio', grupo: 'Financeiro', equipe: 'Financeiro', conteudo: 'Para verificar a cobertura, envie uma foto da carteirinha do convênio (frente e verso) e do pedido médico.' },
      ],
      variaveis: [
        { rotulo: 'Nome do paciente', ordem: 1 }, { rotulo: 'Data de nascimento', ordem: 2 }, { rotulo: 'Convênio', ordem: 3 },
        { rotulo: 'Número da carteirinha', ordem: 4 }, { rotulo: 'Médico solicitante', ordem: 5 },
      ],
      feriados: FERIADOS_NACIONAIS,
      menu: [
        { rotulo: 'Agendar consulta', equipe: 'Agendamento' }, { rotulo: 'Agendar exame', equipe: 'Exames' },
        { rotulo: 'Resultado de exame', equipe: 'Resultados' }, { rotulo: 'Financeiro e convênios', equipe: 'Financeiro' },
        { rotulo: 'Outros assuntos', equipe: 'Atendimento geral' },
      ],
    },
  },
  clinica: {
    nome: 'Clínica ou consultório',
    descricao: 'Recepção e financeiro: 2 equipes, 8 respostas, menu de boas-vindas, motivos, pausas, feriados nacionais e todos os textos automáticos.',
    config: {
      ...base,
      empresa: {
        ...TEXTOS_COMUNS,
        saudacao_automatica: 'Olá, {{cliente}}! Aqui é {{atendente}}, da recepção. Como posso ajudar?',
        alerta_espera_min: 15,
        alta_demanda_limite: 6,
        fila_mensagem: 'Recebemos sua mensagem! Você é o número {{posicao}} na fila de atendimento.',
        mensagem_fora_expediente: 'Olá! Atendemos das {{inicio}} às {{fim}}. Responderemos sua mensagem assim que possível.',
        inatividade_mensagem: 'Como não tivemos retorno, estamos encerrando o atendimento. É só chamar quando precisar!',
        menu_mensagem: 'Olá! Responda com o número da opção desejada:',
      },
      equipes: [{ nome: 'Recepção', cor: '#00a884' }, { nome: 'Financeiro', cor: '#f5a623' }],
      motivos: [
        { tipo: 'encerramento', nome: 'Consulta agendada' }, { tipo: 'encerramento', nome: 'Consulta remarcada' },
        { tipo: 'encerramento', nome: 'Dúvida esclarecida' }, { tipo: 'encerramento', nome: 'Retorno agendado' },
        { tipo: 'encerramento', nome: 'Cancelamento a pedido do paciente' },
        { tipo: 'encerramento', nome: 'Sem resposta do paciente', pesquisa_nps: false },
        { tipo: 'pausa', nome: 'Almoço', duracao_max_min: 60 }, { tipo: 'pausa', nome: 'Lanche', duracao_max_min: 15 },
        { tipo: 'pausa', nome: 'Banheiro', duracao_max_min: 10 },
      ],
      respostas: [
        { atalho: 'ola', conteudo: 'Olá, {{cliente}}! Aqui é {{atendente}}. Como posso ajudar?' },
        { atalho: 'confirmado', conteudo: 'Prontinho, {{cliente}}! Sua consulta está confirmada. Chegue com 10 minutos de antecedência.' },
        { atalho: 'aguarde', conteudo: 'Um momento, estou verificando para você.' },
        { atalho: 'remarcar', conteudo: 'Claro, {{cliente}}! Me diga os dias e horários de sua preferência que eu vejo a agenda.' },
        { atalho: 'documentos', conteudo: 'No dia da consulta, traga um documento com foto e a carteirinha do convênio (se tiver).' },
        { atalho: 'pagamento', conteudo: 'Você pode pagar na recepção, no dia da consulta. Se preferir, posso te passar as formas de pagamento disponíveis.' },
        { atalho: 'retorno', conteudo: 'Seu retorno pode ser marcado por aqui. Qual o melhor dia e horário para você?' },
        { atalho: 'encerrar', conteudo: 'Posso ajudar em algo mais? Se não, vou encerrar o atendimento. Obrigado pelo contato!' },
      ],
      variaveis: [{ rotulo: 'Nome do paciente', ordem: 1 }, { rotulo: 'Data de nascimento', ordem: 2 }, { rotulo: 'Convênio', ordem: 3 }],
      feriados: FERIADOS_NACIONAIS,
      menu: [
        { rotulo: 'Marcar ou remarcar consulta', equipe: 'Recepção' }, { rotulo: 'Retorno e resultados', equipe: 'Recepção' },
        { rotulo: 'Financeiro', equipe: 'Financeiro' },
      ],
    },
  },
};
