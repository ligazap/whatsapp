# Guia de implantação: vender e colocar uma empresa cliente no ar

Para o **fornecedor** (quem vende o LigaZap). Do contrato ao primeiro atendimento. Nada aqui contém segredo:
tokens e senhas nunca vão para documento, e-mail ou chat; só para o próprio LigaZap ou para o painel da Meta.

| Quem | Faz o quê |
|---|---|
| **Fornecedor** (você) | Contrato, plano, empresa no Painel do fornecedor, tela de entrada, ligação do número com o app do LigaZap |
| **Responsável do cliente** | Chip/número, conta na Meta (Gerenciador de Negócios), verificação da empresa |
| **Administrador do cliente** | Primeiros passos dentro do LigaZap: canal, equipes, usuários, horários, mensagens |
| **Operadores** | Aceitar o convite e, no Windows, instalar o alerta de pausa |

Tempo típico: **1 a 3 dias úteis**, quase todo na Meta (verificação do número e da empresa).

---

## 0. Antes da primeira venda (uma vez só)

- [ ] **Planos** no Painel do fornecedor → *Planos*: valor fixo por empresa + valor por atendente.
- [ ] **Contrato e LGPD:** termos de uso, política de privacidade e acordo de tratamento de dados em `docs/lgpd/`,
      **revisados por advogado**. Com dados de saúde, o LigaZap é operador e o cliente é controlador.
- [ ] **Cobrança:** o LigaZap calcula o valor mensal, mas não emite boleto nem Pix. Use o seu banco ou um serviço de cobrança.
- [ ] **Capacidade:** com clientes pagantes, use plano pago no Supabase (backup diário, sem pausa) e confira os limites da Vercel.
- [ ] **Meta do fornecedor:** o seu Gerenciador de Negócios **verificado**, dono do app **Ligazap**. Veja a seção 3.

## 1. Fechar a venda

- [ ] Contrato assinado (com o acordo de tratamento de dados).
- [ ] Definidos: **plano**, **número de licenças** (cada usuário ativo usa uma; em branco = sem limite) e **validade**.
- [ ] Nome e e-mail do **administrador** do cliente (o e-mail não pode ter conta no LigaZap).
- [ ] O cliente sabe que precisa de **um número só para o LigaZap**: um número em uso no WhatsApp do celular
      (comum ou Business) tem de ser apagado de lá antes de ir para a API.

## 2. Criar a empresa (Painel do fornecedor)

Menu do atendente → **Painel do fornecedor**, `fornecedor.html` ou o **ícone pequeno de prédio** no canto do login
(entre com a sua conta de fornecedor e o painel abre direto).

1. **Telas de entrada → Nova tela de entrada** (opcional, recomendado):
   - *Endereço*: curto, sem acento (ex.: `clinica-exemplo`). Vira `https://ligazap.github.io/whatsapp/?empresa=clinica-exemplo`.
   - Preencha pelo menos o **nome da organização**. Opcional: **logo** (PNG, JPG ou WebP; o painel reduz sozinho),
     boas-vindas, **contato de suporte** e rodapé. O que ficar vazio usa o texto padrão do LigaZap (sem espaços em branco).
   - A conversa de exemplo é **fictícia**. Nunca use nome, telefone ou mensagem de paciente real.
   - A **prévia ao vivo** ao lado (computador ou celular) muda a cada letra digitada, sem salvar nada.
   - **Salvar** (ou Ctrl+S) publica na hora: a próxima abertura do login já mostra a versão nova, inclusive para quem
     já tinha aberto o endereço antes.
2. **Empresas → Nova empresa**: nome, e-mail do administrador, plano, licenças e a tela de entrada do convite. Sem tela
   ainda? O resultado oferece **Criar tela de entrada** já com o nome da empresa.
3. Copie o **link do convite** (vale **14 dias**, só funciona com aquele e-mail e não aparece de novo) e mande ao
   administrador. Venceu? *Gerenciar → Novo convite de administrador*.
4. Em *Gerenciar → Contrato*, preencha **Válida até**. Atenção: a data **não bloqueia sozinha**; para cortar o acesso,
   use **Suspender acesso** (os dados ficam guardados). A lista marca quem está *vencendo* (30 dias) ou *vencida*.

## 3. Ligar o número do cliente ao LigaZap (Meta)

O backend do LigaZap recebe as mensagens de **todos** os clientes pelo **mesmo app da Meta (Ligazap)** e confere a
assinatura de cada aviso com o segredo desse app. Por isso, o número do cliente precisa estar numa conta do WhatsApp
Business (**WABA**) ligada ao app Ligazap. Um app criado pelo próprio cliente **não funciona** com o LigaZap.

### Caminho A (recomendado): a WABA é do cliente e ele compartilha com você

O número e a conta ficam no nome do cliente; se um dia ele sair, leva o número.

1. **Cliente:** cria o Gerenciador de Negócios (business.facebook.com), se ainda não tiver, e a conta do WhatsApp
   Business com o número (o código de verificação chega por SMS ou ligação).
2. **Cliente:** *Configurações do negócio → Contas → Contas do WhatsApp →* a conta → **Parceiros → Adicionar** e informa o
   **ID do seu negócio** (fornecedor), com **controle total**.
3. **Você:** no seu Gerenciador de Negócios, crie um **usuário do sistema** só para esse cliente (ex.: `ligazap-clinica-exemplo`),
   atribua a ele **só a WABA desse cliente** e o app Ligazap, e gere um **token permanente** com
   `whatsapp_business_messaging` e `whatsapp_business_management`. Um usuário do sistema por cliente = um token que só
   alcança aquele número.
4. **Você:** inscreva o app na WABA do cliente (assim a Meta manda as mensagens para o LigaZap):
   `POST https://graph.facebook.com/v21.0/{WABA_ID}/subscribed_apps` com o token do passo 3. No painel de desenvolvedor da Meta, a chave
   **Assinar webhooks** da conta faz o mesmo.
5. **Cliente:** **verificação da empresa** na Meta (CNPJ e documentos). Sem ela, os limites de envio são baixos e o
   nome exibido pode não ser aprovado.

O número de usuários do sistema por Gerenciador de Negócios é limitado pela Meta e aumenta com a verificação do seu negócio.

### Caminho B: a WABA fica no seu Gerenciador de Negócios

Mais rápido (sem compartilhamento), mas o número fica **no seu nome**. Use só se o contrato disser isso e se o
cliente concordar que a portabilidade do número depende de você.

### Caminho C (futuro): cadastro incorporado

Para muitos clientes, a Meta oferece o **cadastro incorporado** (*Embedded Signup*) para **provedores de tecnologia**:
o cliente conecta o número com alguns cliques, sem compartilhar nada à mão. Exige o cadastro do seu negócio como provedor de
tecnologia e uma tela nova no LigaZap. Quando a carteira crescer, vale a pena.

### Custos da Meta

O LigaZap vem com o **modo sem custo ligado**: só envia o que a Meta não cobra (respostas em até 24 h depois da
mensagem do paciente e modelos de utilidade com a janela aberta). **Forma de pagamento na Meta** só é necessária
se o cliente desligar esse modo para iniciar conversas ou enviar marketing.

## 4. Configurar o canal (administrador do cliente, no LigaZap)

O administrador entra pelo convite, cria a senha e cai em **Configurações → Primeiros passos**.

1. **Canais:** nome do canal, número, **Phone number ID** e **WABA ID** (os dois ficam no painel da Meta).
2. **Trocar token:** colar o token do passo 3.3. Ele vai direto para o cofre (Vault) e **nunca mais aparece**,
   nem para o administrador. Para não mandar o token por e-mail ou chat, faça este passo **junto com o administrador**
   (chamada com compartilhamento de tela): você cola o token na tela dele.
3. **Testar conexão:** mostra o nome aprovado, a qualidade e o limite de envio do número.
4. **Modelos de mensagem → Sincronizar com a Meta.** Para iniciar conversas, crie modelos de utilidade e espere a aprovação da Meta.

## 5. Preparar a operação (administrador ou gestor do cliente)

Siga os **Primeiros passos** (11 itens). O caminho mais curto:

1. **Pacotes prontos → Aplicar** um pacote parecido com o negócio (equipes, motivos, respostas e feriados). Dá para remover depois.
2. **Equipes** e **Usuários**: convites com a função de cada um (Administrador, Gestor, Supervisor ou Operador). Cada
   usuário ativo usa uma licença; o administrador vê o uso em *Configurações → Usuários*.
3. **Horário de atendimento**, **Feriados** e **Mensagens automáticas** (saudação, fila, fora do horário, encerramento).
4. **Motivos de encerramento**, **Respostas rápidas**, **Etiquetas** e **Variáveis**.
5. **Pausas** (se usar): cadastro das pausas e escala dos operadores; **Controles de Alertas** para os avisos.
6. **Privacidade:** prazo de guarda dos dados e o texto de aceite da LGPD do assistente, se ligar o assistente.

Os manuais [do gestor e administrador](GESTOR.md) e [do atendente](ATENDENTE.md) explicam cada tela.

## 6. Operadores

- [ ] Cada pessoa abre o convite (vale 7 dias), cria a senha e entra.
- [ ] No Windows, com pausas: *Configurações → Minhas preferências → Alerta de pausa no computador → Baixar*. O
      programa já vem configurado. Na primeira vez o Windows pode mostrar "O Windows protegeu o computador":
      *Mais informações → Executar assim mesmo* (o programa ainda não tem assinatura digital).
- [ ] Ligue as notificações do navegador e, se quiser, instale o LigaZap como aplicativo.

## 7. Validar antes de entregar

- [ ] De um celular **que não seja o número da empresa**, mande "Olá" para o número: a conversa aparece na fila.
- [ ] Assuma, responda e encerre: o celular recebe a resposta (ticks azuis), a saudação e a mensagem de encerramento.
- [ ] Mande uma foto e um áudio nos dois sentidos.
- [ ] Fora do horário, confira a mensagem automática.
- [ ] **Configurações → Situação do sistema** sem alertas vermelhos.
- [ ] No Painel do fornecedor, a empresa aparece com usuários, número conectado e último acesso.

## 8. Depois da entrega

- **Mensalmente:** confira no Painel do fornecedor usuários × licenças, atendimentos e a validade; emita a cobrança.
- **Mais atendentes:** *Gerenciar → Licenças*. Não dá para reduzir abaixo do que já está em uso.
- **Inadimplência ou fim do contrato:** *Gerenciar → Suspender acesso*. Ao encerrar de vez, combine com o cliente a
  exportação dos dados (LGPD) e depois use *Gerenciar → Excluir empresa* (só com o acesso já suspenso; pede o nome da
  empresa e apaga tudo, inclusive contas de login e arquivos, sem volta).
- **Troca de responsável:** novo convite de administrador no Painel do fornecedor.
- **Token:** gire o token do usuário do sistema se ele vazar ou alguém sair da sua equipe; o administrador grava o novo em *Canais*.

## Problemas comuns

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| Mensagem do paciente não chega | App não inscrito na WABA | `GET /{WABA_ID}/subscribed_apps`; inscreva (passo 3.4) |
| Envio falha com "Invalid parameter" | Testando com o próprio número da empresa | Teste de outro celular |
| Erro 130497 | Número de fora do Brasil falando com brasileiro | Use número brasileiro |
| Token recusado (erro 190) | Token temporário, vencido ou sem a WABA atribuída | Token permanente do usuário do sistema com a WABA certa |
| Nome do número "pendente" | Nome exibido em análise na Meta | Aguarde; a verificação da empresa ajuda |
| Convite "inválido ou vencido" | Passou do prazo ou e-mail diferente | Gere outro convite com o e-mail certo |
| "Limite de licenças atingido" | Usuários ativos = licenças | Aumente as licenças ou desative alguém |
| Tela de entrada neutra | Endereço digitado errado ou tela desativada | Confira em *Telas de entrada*; o convite já leva o endereço |
