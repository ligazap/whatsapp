# LigaZap-Alerta-Pausa.exe

Programa pequeno (cerca de 120 KB, sem instalador) que avisa o atendente do **fim da pausa** por cima de
tudo, com som. Roda na bandeja do Windows, perto do relógio, e **não depende do navegador**. Por isso o aviso
aparece com a aba minimizada, com o navegador fechado ou com as notificações do navegador bloqueadas.

| Quando | O que aparece |
|---|---|
| Início da pausa | Balão na bandeja |
| Faltam N min (padrão 5) | Janela amarela por cima de tudo, com som, uma vez |
| Limite da pausa | Janela vermelha piscando, com som e a barra de tarefas piscando |
| Depois do limite | A janela continua aberta com o contador; o som e o foco repetem a cada M min (padrão 2) até a pessoa voltar |
| Hora da pausa da escala e lembretes vencidos | Janela por cima de tudo, uma vez por aviso |
| Pessoa voltou da pausa | A janela fecha sozinha |

N e M são da empresa: Configurações → Pausas → **Aviso de fim da pausa** (só gestores, RPC
`definir_alerta_pausa`). Pausa com limite menor ou igual a N não recebe o aviso antes, só o do limite.

## Como funciona

```
LigaZap-Alerta-Pausa.exe ──GET a cada 20 s──▶ whatsapp-ligazap.vercel.app/api/agente-pausa
   Authorization: Bearer lzp_<64 hex>             │  confere o formato e calcula sha256(token)
                                                  ▼
                                   RPC agente_pausa_estado(hash)   ← só service_role
                                   (token válido? usuário ativo? empresa ativa?)
                                                  │
◀───── { em_pausa, pausa_motivo, pausa_desde, pausa_limite_min, aviso_antes_min, repetir_min, alertas[] }
```

- **Token só do alerta:** `gerar_agente_pausa` cria `lzp_` + 64 hex. Ele aparece uma única vez, dentro do arquivo
  baixado. O banco guarda só o hash (`agentes_pausa.token_hash`, coluna sem grant para o painel). O token
  **só** lê o estado da pausa da própria pessoa: não abre conversas nem dados de pacientes e não grava nada além do
  "último sinal". Vale 1 ano. Cada pessoa tem até 5 computadores e remove qualquer um na hora.
- **Sem dados de paciente:** a resposta tem só o motivo da pausa, horários, nome do operador e o título dos avisos.
- **Relógio:** o .exe conta o tempo da pausa sozinho, corrigido pelo horário do servidor (`agora`). Se a internet
  cair no meio da pausa, o aviso do limite sai na hora certa mesmo assim, com a nota "Sem conexão com o LigaZap desde HH:MM".
- **Falhas:** sem rede ou com o LigaZap fora do ar, o .exe tenta de novo com espera crescente (20 s, 40 s, 80 s,
  até 2 min). Token removido ou vencido, ou usuário desativado (HTTP 401): a dica do ícone vira "configuração desligada", a
  janela "Alerta de pausa desligado" explica o que fazer (no máximo uma vez por hora) e o .exe tenta de novo a cada 5 min. Fora de pausa, não faz nada.
- **Sem som em dobro:** enquanto o .exe dá sinal (últimos 2 min, `privado.fn_agente_online`), o banco não manda
  o Web Push da pausa e o painel mostra os avisos de pausa só na tela, sem som nem notificação do sistema.
- **Supervisão:** o painel da TV mostra "Alerta no computador ativo" (`painel_supervisao` → `alerta_desktop`).

### Arquivos no computador do atendente

| Caminho | O quê |
|---|---|
| `%LOCALAPPDATA%\LigaZap\LigaZap-Alerta-Pausa.exe` | Cópia do programa (a do Downloads pode ser apagada) |
| `%APPDATA%\LigaZap\alerta-pausa.dat` | Configuração **cifrada pelo Windows (DPAPI)** para aquele usuário do Windows |
| `%LOCALAPPDATA%\LigaZap\alerta-pausa.log` | Registro curto (até 200 KB), sem token e sem dados de paciente |
| `HKCU\...\Run\LigaZapAlertaPausa` | Liga com o Windows (desligável no menu do ícone) |

O `ligazap-alerta.json` baixado é apagado assim que o .exe o importa.

## Entrega pelo LigaZap

1. O CI (`.github/workflows/ci-pages.yml`, job `agente` em `windows-latest`) roda `build.cmd`, que compila e
   executa os testes. O .exe vai para o site em `agente/LigaZap-Alerta-Pausa.exe`, com `agente/versao.json`
   (versão, SHA-256, tamanho e commit).
2. No painel: menu do atendente → **Alerta de pausa no computador**. A janela mostra a situação (ativo,
   configurado mas desligado, ou não configurado), o botão de baixar o .exe, o botão **Gerar e baixar a
   configuração** e a lista de computadores com **Remover**.
3. Sem o alerta ativo, no Windows, uma faixa no canto do painel avisa e leva a essa janela.

## Compilar

O código é C# 5 (`src/AlertaPausa.cs`) e só usa o .NET Framework 4, que já vem no Windows 10 e 11. Não precisa
de Visual Studio.

**Windows:** dê dois cliques em `build.cmd`. Ele usa
`%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`, gera `dist\LigaZap-Alerta-Pausa.exe` e roda os testes
(`dist\testes.exe`).

**Linux (Mono), para desenvolver:**

```bash
sudo apt-get install -y mono-mcs mono-devel mono-runtime
```

```bash
./build.sh
```

```bash
./testes/rodar.sh
```

Os testes (`testes/Testes.cs`) cobrem as regras dos avisos (`RegrasPausa`), a leitura da configuração e a
leitura do estado. A janela e a bandeja só rodam no Windows.

Ao mudar o comportamento, suba `Versao` em `src/AlertaPausa.cs`: ela aparece no painel e na lista de computadores.

## Testar na prática (Windows)

Antes: Configurações → Pausas → Aviso de fim da pausa com **1** min antes e repetir a cada **1** min, e uma pausa
de teste com limite de **2** min.

1. **Instalar:** no painel, menu do atendente → Alerta de pausa no computador → baixe o .exe e gere a
   configuração. Abra o .exe. Se aparecer "O Windows protegeu o computador", clique em **Mais informações →
   Executar assim mesmo**. O balão "Alerta de pausa do LigaZap ligado" deve aparecer, e o ícone fica perto do relógio.
   Em até 1 min, a janela do painel mostra **Ativo agora** e a faixa do canto some.
2. **Testar o alerta:** botão direito no ícone → **Testar o alerta**. A janela abre por cima de tudo, com som.
3. **Aba minimizada:** inicie a pausa de 2 min e minimize o navegador. Em 1 min, a janela amarela "Falta 1 min".
   No limite, a janela vermelha com som e a barra de tarefas piscando. A cada 1 min, o som repete. Volte da pausa
   no painel: a janela fecha sozinha em até 20 s.
4. **Navegador fechado:** inicie a pausa e feche o navegador por completo (inclusive na bandeja). Os avisos saem
   do mesmo jeito.
5. **Notificações bloqueadas:** no cadeado do site, bloqueie as notificações e repita o passo 3. Os avisos do .exe
   não mudam.
6. **Sem internet:** com a pausa em andamento, desligue a rede. O aviso do limite sai na hora certa, com
   "Sem conexão com o LigaZap desde HH:MM". Religue a rede: o .exe volta sozinho.
7. **Token removido:** no painel, remova o computador. Em até 20 s, abre a janela "Alerta de pausa desligado",
   que explica como gerar outra configuração.
8. **Sem pausa:** fora de pausa, nada aparece. Em **Situação**, no menu do ícone, aparece "Em pausa: não".

## Limitações

- O .exe não é assinado digitalmente: o SmartScreen avisa na primeira vez. Para tirar o aviso, assine com um
  certificado de assinatura de código (`signtool`) no CI.
- Só Windows. No Mac, no Linux e no celular, continuam os avisos do navegador (notificação e Web Push).
- Precisa de acesso a `whatsapp-ligazap.vercel.app` (HTTPS, porta 443). Proxy do Windows é respeitado.
- O modo "Não perturbe" do Windows esconde os balões, mas não a janela do alerta.
