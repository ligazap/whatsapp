# Documentos da LGPD (modelos)

> **Atenção:** estes textos são **modelos** para ganhar tempo. Eles **não substituem** a revisão de um advogado.
> Antes de usar com clientes, peça a revisão jurídica, preencha os campos entre colchetes e confira se o texto
> bate com o que o LigaZap faz na versão em uso.

| Documento | Para quem | Quando usar |
|---|---|---|
| [Termos de uso](TERMOS-DE-USO.md) | Empresa cliente (contratante) e as pessoas da equipe dela | No contrato e na primeira entrada |
| [Política de privacidade](POLITICA-DE-PRIVACIDADE.md) | Pacientes e clientes finais da empresa cliente | Link no assistente virtual (`empresas.assistente_privacidade_url`) e no site da empresa |
| [Acordo de tratamento de dados](ACORDO-TRATAMENTO-DE-DADOS.md) | Empresa cliente (controladora) e fornecedor do LigaZap (operador) | Anexo do contrato |

## Papéis na LGPD

- **Controladora:** a empresa cliente (hospital, clínica, loja). Ela decide para que os dados dos pacientes são usados.
- **Operador:** o fornecedor do LigaZap. Trata os dados só para prestar o serviço, conforme as instruções da controladora.
- **Suboperadores** (serviços usados pelo LigaZap): Supabase (banco, arquivos e login; região São Paulo, sa-east-1),
  Vercel (recebe os webhooks da Meta), Meta Platforms (WhatsApp Business Cloud API) e GitHub Pages (site do painel).
  Recursos opcionais do navegador, como a transcrição de ligações pelo Chrome, usam serviços do Google; a tela avisa antes.

## O que o LigaZap já oferece para a LGPD

- Isolamento por empresa no banco (cada empresa só vê os próprios dados).
- Aceite do paciente no assistente virtual, registrado com data e hora.
- Exportar e anonimizar os dados de um paciente (Configurações → Privacidade), com registro de cada pedido.
- Prazo de guarda configurável (30 a 3650 dias): textos e arquivos de atendimentos antigos são apagados automaticamente.
- Opt-out: o paciente que responde "SAIR" deixa de receber mensagens programadas.
- Saída por inatividade, convites com prazo e contas só por convite.
- CPF mascarado nas mensagens e apagado quando a consulta termina.
