# Acordo de tratamento de dados pessoais (modelo)

> Anexo do contrato entre a empresa cliente (controladora) e o fornecedor do LigaZap (operador).
> Modelo para revisão jurídica; preencha os campos entre colchetes.

**Controladora:** [RAZÃO SOCIAL DO CLIENTE], CNPJ [CNPJ].
**Operador:** [RAZÃO SOCIAL DO FORNECEDOR], CNPJ [CNPJ].

## 1. Objeto
O Operador trata dados pessoais em nome da Controladora exclusivamente para prestar o serviço LigaZap (atendimento
pelo WhatsApp, agenda, relatórios e recursos relacionados), conforme a Lei 13.709/2018 (LGPD).

## 2. Dados e titulares
- **Titulares:** pacientes e clientes da Controladora; pessoas da equipe da Controladora.
- **Dados:** identificação e contato (nome, telefone, e-mail), conteúdo das conversas e arquivos, dados de agendamento
  (nascimento, convênio, CPF quando exigido) e **dados sensíveis de saúde** contidos nas conversas.
- **Duração:** enquanto durar o contrato, mais o prazo de apagamento da cláusula 8.

## 3. Instruções da Controladora
O Operador segue as instruções documentadas da Controladora, que incluem as configurações feitas por ela no LigaZap
(prazo de guarda, mensagens automáticas, integrações, permissões). O Operador avisa se considerar uma instrução ilegal.

## 4. Confidencialidade
Quem trabalha para o Operador com acesso aos dados assume dever de sigilo. O acesso técnico à base de produção é
restrito, registrado e feito só para manutenção, suporte pedido pela Controladora ou segurança.

## 5. Segurança
O Operador mantém, no mínimo:
- separação lógica dos dados por empresa (políticas de acesso por linha no banco de dados);
- contas só por convite, permissões por função e desativação de acesso;
- criptografia em trânsito (HTTPS) e credenciais de integração guardadas em cofre;
- apagamento automático conforme o prazo de guarda e fila de remoção de arquivos;
- registro de alterações de configuração e de pedidos LGPD (exportação, anonimização, opt-out, consentimento);
- testes automatizados de segurança a cada alteração do sistema.

## 6. Suboperadores
A Controladora autoriza: Supabase (banco, arquivos e autenticação; região sa-east-1), Vercel (processamento de webhooks),
Meta Platforms (WhatsApp Business Cloud API) e GitHub (hospedagem do painel). Novos suboperadores serão avisados com
[N] dias de antecedência, e a Controladora poderá se opor com justificativa.

## 7. Transferência internacional
Alguns suboperadores podem tratar dados fora do Brasil (por exemplo, a Meta para entregar as mensagens e a Vercel para
processar webhooks). As transferências seguem o art. 33 da LGPD e as garantias contratuais desses fornecedores.

## 8. Fim do tratamento
Ao fim do contrato, o Operador disponibiliza a exportação por [N] dias e depois apaga os dados, inclusive cópias, em até
[N] dias, salvo obrigação legal de guarda.

## 9. Direitos dos titulares
O LigaZap oferece à Controladora as funções de exportar e anonimizar os dados de um contato. O Operador auxilia a
Controladora em pedidos que não puderem ser atendidos por essas funções, em até [N] dias úteis.

## 10. Incidentes
O Operador comunica à Controladora qualquer incidente de segurança que possa gerar risco aos titulares em até
[48] horas depois de tomar conhecimento, com a descrição, os dados afetados e as medidas adotadas, para que a
Controladora avalie a comunicação à ANPD e aos titulares.

## 11. Auditoria
A Controladora pode pedir informações e evidências do cumprimento deste acordo, uma vez por ano ou após incidente,
com aviso de [N] dias.

## 12. Responsabilidade
Cada parte responde pelos danos que causar por descumprir a LGPD ou este acordo, nos termos dos arts. 42 a 45 da LGPD.

[CIDADE], [DATA].

_______________________________ Controladora  _______________________________ Operador
