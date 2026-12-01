/**
 * config/pacotes.js
 * Pacotes prontos de configuração (equipes, motivos, pausas, respostas, etiquetas, variáveis, menu e textos).
 * Aplicados pela RPC importar_configuracao: só ACRESCENTAM (nada é apagado ou sobrescrito com o mesmo nome).
 * Textos genéricos, sem dados reais de nenhuma empresa ou paciente (o repositório é público).
 */
const base = {
  formato: 'ligazap-configuracao', versao: 1,
  etiquetas: [
    { nome: 'Prioridade', cor: '#e5484d' }, { nome: 'Retorno', cor: '#53bdeb' },
    { nome: 'Convênio', cor: '#8e4ec6' }, { nome: 'Particular', cor: '#f5a623' },
  ],
};

export const PACOTES = {
  hospital: {
    nome: 'Hospital',
    descricao: 'Agendamento, exames, resultados e financeiro, com menu de boas-vindas, pausas e textos para pacientes.',
    config: {
      ...base,
      empresa: {
        saudacao_automatica: 'Olá, {{cliente}}! Meu nome é {{atendente}} e vou seguir com o seu atendimento. Como posso ajudar?',
        fila_mensagem: 'Recebemos sua mensagem! Você é o número {{posicao}} na fila. Em instantes alguém da nossa equipe vai te atender.',
        fila_intervalo_min: 10,
        mensagem_fora_expediente: 'Olá! Nosso atendimento pelo WhatsApp funciona das {{inicio}} às {{fim}}. Sua mensagem ficou registrada e responderemos assim que possível.',
        mensagem_feriado: 'Olá! Hoje é {{feriado}} e não há atendimento pelo WhatsApp. Responderemos no próximo dia útil.',
        nps_pergunta: 'De 0 a 10, quanto você recomendaria o nosso atendimento? Responda apenas com o número.',
        nps_agradecimento: 'Obrigado pela sua avaliação! 💚',
        inatividade_mensagem: 'Como não tivemos retorno, estamos encerrando este atendimento. Se precisar, é só mandar uma nova mensagem.',
        menu_mensagem: 'Olá! Para agilizar o seu atendimento, responda com o número da opção desejada:',
      },
      equipes: [
        { nome: 'Agendamento', cor: '#00a884' }, { nome: 'Exames', cor: '#53bdeb' },
        { nome: 'Resultados', cor: '#8e4ec6' }, { nome: 'Financeiro', cor: '#f5a623' },
      ],
      motivos: [
        { tipo: 'encerramento', nome: 'Consulta agendada' }, { tipo: 'encerramento', nome: 'Exame agendado' },
        { tipo: 'encerramento', nome: 'Resultado enviado' }, { tipo: 'encerramento', nome: 'Dúvida esclarecida' },
        { tipo: 'encerramento', nome: 'Encaminhado para outro setor' },
        { tipo: 'encerramento', nome: 'Sem resposta do paciente', pesquisa_nps: false },
        { tipo: 'pausa', nome: 'Almoço', duracao_max_min: 60 }, { tipo: 'pausa', nome: 'Lanche', duracao_max_min: 15 },
        { tipo: 'pausa', nome: 'Banheiro', duracao_max_min: 10 }, { tipo: 'pausa', nome: 'Reunião', duracao_max_min: 60 },
      ],
      respostas: [
        { atalho: 'ola', grupo: 'Geral', conteudo: 'Olá, {{cliente}}! Aqui é {{atendente}}. Como posso ajudar?' },
        { atalho: 'documentos', grupo: 'Agendamento', equipe: 'Agendamento', conteudo: 'Para o agendamento, envie por aqui uma foto do documento com foto, da carteirinha do convênio (se tiver) e do pedido médico.' },
        { atalho: 'confirmado', grupo: 'Agendamento', equipe: 'Agendamento', conteudo: 'Prontinho, {{cliente}}! Seu horário está confirmado. Chegue com 15 minutos de antecedência e traga um documento com foto.' },
        { atalho: 'preparo', grupo: 'Exames', equipe: 'Exames', conteudo: 'Vou te enviar as orientações de preparo do exame. Qualquer dúvida, é só perguntar por aqui.' },
        { atalho: 'resultado', grupo: 'Resultados', equipe: 'Resultados', conteudo: 'Para liberar o resultado, preciso do nome completo e da data de nascimento do paciente.' },
        { atalho: 'aguarde', grupo: 'Geral', conteudo: 'Um momento, {{cliente}}, estou verificando para você.' },
        { atalho: 'encerrar', grupo: 'Geral', conteudo: 'Posso ajudar em algo mais? Se não, vou encerrar o atendimento. Obrigado pelo contato!' },
      ],
      variaveis: [{ rotulo: 'Nome do paciente', ordem: 1 }, { rotulo: 'Data de nascimento', ordem: 2 }, { rotulo: 'Convênio', ordem: 3 }],
      menu: [
        { rotulo: 'Agendar consulta', equipe: 'Agendamento' }, { rotulo: 'Agendar exame', equipe: 'Exames' },
        { rotulo: 'Resultado de exame', equipe: 'Resultados' }, { rotulo: 'Financeiro e convênios', equipe: 'Financeiro' },
      ],
    },
  },
  clinica: {
    nome: 'Clínica ou consultório',
    descricao: 'Recepção e financeiro, com confirmação de consulta, pausas e textos curtos para pacientes.',
    config: {
      ...base,
      empresa: {
        saudacao_automatica: 'Olá, {{cliente}}! Aqui é {{atendente}}, da recepção. Como posso ajudar?',
        fila_mensagem: 'Recebemos sua mensagem! Você é o número {{posicao}} na fila de atendimento.',
        mensagem_fora_expediente: 'Olá! Atendemos das {{inicio}} às {{fim}}. Responderemos sua mensagem assim que possível.',
        inatividade_mensagem: 'Como não tivemos retorno, estamos encerrando o atendimento. É só chamar quando precisar!',
        menu_mensagem: 'Olá! Responda com o número da opção desejada:',
      },
      equipes: [{ nome: 'Recepção', cor: '#00a884' }, { nome: 'Financeiro', cor: '#f5a623' }],
      motivos: [
        { tipo: 'encerramento', nome: 'Consulta agendada' }, { tipo: 'encerramento', nome: 'Consulta remarcada' },
        { tipo: 'encerramento', nome: 'Dúvida esclarecida' }, { tipo: 'encerramento', nome: 'Sem resposta do paciente', pesquisa_nps: false },
        { tipo: 'pausa', nome: 'Almoço', duracao_max_min: 60 }, { tipo: 'pausa', nome: 'Lanche', duracao_max_min: 15 },
      ],
      respostas: [
        { atalho: 'ola', conteudo: 'Olá, {{cliente}}! Aqui é {{atendente}}. Como posso ajudar?' },
        { atalho: 'confirmado', conteudo: 'Prontinho, {{cliente}}! Sua consulta está confirmada. Chegue com 10 minutos de antecedência.' },
        { atalho: 'aguarde', conteudo: 'Um momento, estou verificando para você.' },
      ],
      variaveis: [{ rotulo: 'Nome do paciente', ordem: 1 }, { rotulo: 'Convênio', ordem: 2 }],
      menu: [{ rotulo: 'Marcar ou remarcar consulta', equipe: 'Recepção' }, { rotulo: 'Financeiro', equipe: 'Financeiro' }],
    },
  },
};
