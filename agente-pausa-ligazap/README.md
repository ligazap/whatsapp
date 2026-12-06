# LigaZap-Alerta-Pausa.exe

Programa pequeno (cerca de 400 KB com os sons, sem instalador) e **único aviso de pausa do LigaZap**: o site não alerta mais a pausa.
Roda na bandeja do Windows, perto do relógio, e **não depende do navegador**. Por isso o aviso aparece com a aba
minimizada, com o navegador fechado ou com as notificações do navegador bloqueadas.

| Quando | O que aparece |
|---|---|
| P min antes da pausa da escala (padrão 10) | Janela "Sua pausa começa em 10 minutos" com contagem regressiva, uma vez |
| Horário da pausa da escala (ou o novo horário, se adiada) | Janela com **Iniciar pausa agora** e **Adiar 5 minutos** (pausas desativadas: **Estou ciente** e **Adiar 5 minutos**) |
| Início da pausa | Aviso no canto da tela (some sozinho) com o horário de retorno |
| Faltam N min (padrão 5) | Janela laranja com contagem e barra, uma vez |
| Limite da pausa | Janela vermelha com a borda pulsando, contagem do excedido, som e a barra de tarefas piscando |
| Depois do limite | A janela continua aberta; o som e o foco repetem a cada M min (padrão 2) até a pessoa voltar |
| Supervisão estendeu ou encerrou a pausa | Aviso no canto da tela com o novo horário (ou "encerrada pela supervisão") |
| Lembretes vencidos | Janela azul, uma vez por lembrete |
| Pessoa voltou da pausa | A janela fecha sozinha |

Todas as mensagens são formais ("Prezado(a) Ana, …"). P, N e M são da empresa: Configurações → **Controles de Alertas** → **Quando os avisos chegam**
(só gestores, RPC `definir_alerta_pausa(aviso, repetir, previa)`; P = 0 desliga o aviso prévio, N = 0 desliga o aviso antes do fim e M = 0 mostra o excedido uma vez só; o 0 vale a partir da 1.3.1). Pausa com limite menor ou
igual a N não recebe o aviso antes do fim, só o do limite.

Chaves da empresa (1.2.0): o estado traz `alertas_ativos` e `pausas_ativas`. Alertas desativados = o .exe não conta a pausa
nem avisa a escala, só lembretes (a bandeja e **Situação** informam). Pausas desativadas = o horário da escala chega com
**Estou ciente** e **Adiar 5 minutos**, sem **Iniciar pausa agora** (o servidor manda a escala em `escala_adiar`, então nem as
versões antigas oferecem iniciar). Executável abaixo da 1.4.0 recebe, uma vez por dia, o aviso "Atualize o alerta de pausa".
Padrão dos botões (1.3.0): a ação principal vem primeiro, em destaque; avisos informativos usam **Estou ciente**.

## Novidades da 1.4.0

- **Horário exato:** além de `alertas` (o que já vale agora), o estado traz `proximos`: os avisos dos próximos 15 minutos com
  `disparo` (momento exato). O .exe confere a lista a cada segundo pelo próprio relógio, corrigido pelo `agora` do servidor
  (medido no meio do caminho entre o pedido e a resposta), e mostra cada aviso no segundo certo, sem esperar a consulta de 20 s.
  Passados 2 min (lembrete, 10 min) o aviso não sai mais atrasado. Já em pausa, o horário da pausa não avisa.
- **Sons por tipo** (`recursos/*.wav`, os mesmos de `som/` do site, gerados por síntese): prévia e horário da pausa = `pausa.wav`
  (sino); lembrete = `lembrete.wav` (marimba); fim próximo, excedido e demais = `aviso.wav` (bipes).
- **Download já configurado:** o painel baixa `agente/LigaZap-Alerta-Pausa.exe` e acrescenta no fim
  `\r\nLIGAZAP-CONFIG:<base64 do json>:LIGAZAP-FIM\r\n` (`Embutida`). Ao abrir, o .exe importa (cifra por DPAPI), copia para
  `%LOCALAPPDATA%\LigaZap` **sem** esse trecho, abre a cópia instalada com `--origem <arquivo>` e ela apaga o arquivo baixado.
- **Atualização automática** (`Atualizacao`): 2 min depois de abrir e a cada 6 h, lê `agente/versao.json` no mesmo site do painel
  (só https, sem redirecionamento), baixa o .exe (até 8 MB), confere o SHA-256 publicado e abre o novo. O novo vê a versão
  aberta em `%APPDATA%\LigaZap\em-execucao.txt`, grava `trocar-versao.txt`, a antiga fecha e o novo assume e se instala.
  Nunca com uma janela de aviso aberta. Abrir manualmente um .exe mais novo faz a mesma troca; com a 1.3.x aberta, a pessoa
  sai pelo ícone uma última vez.

## Como funciona

```
LigaZap-Alerta-Pausa.exe ──GET a cada 20 s──▶ whatsapp-ligazap.vercel.app/api/agente-pausa
   Authorization: Bearer lzp_<64 hex>             │  confere o formato e calcula sha256(token)
                                                  ▼
                                   RPC agente_pausa_estado(hash)   ← só service_role
                                   (token válido? usuário ativo? empresa ativa?)
                                                  │
◀───── { em_pausa, pausa_motivo, pausa_desde, pausa_limite_min, aviso_antes_min, repetir_min, previa_min,
          pausa_ajustada_por, pausa_encerrada, alertas[{chave, titulo, corpo, tag, quando, escala_id}] }

Botões da janela:  POST /api/agente-pausa  {"acao": "iniciar" | "adiar", "escala_id": "<uuid>"}
                   → RPC agente_pausa_acao(hash, acao, escala)  (só a escala da própria pessoa; 422 = regra do banco)
```

- **Token só do alerta:** `gerar_agente_pausa` cria `lzp_` + 64 hex. Ele aparece uma única vez, dentro do arquivo
  baixado. O banco guarda só o hash (`agentes_pausa.token_hash`, coluna sem grant para o painel). O token
  **só** lê o estado da pausa da própria pessoa e, pelos botões da janela, inicia ou adia a pausa da escala dela: não abre
  conversas nem dados de pacientes. Vale 1 ano. Cada pessoa tem até 5 computadores e remove qualquer um na hora.
- **Sem dados de paciente:** a resposta tem só o motivo da pausa, horários, nome do operador e o título dos avisos.
- **Relógio:** o .exe conta o tempo da pausa sozinho, corrigido pelo horário do servidor (`agora`). Se a internet
  cair no meio da pausa, o aviso do limite sai na hora certa mesmo assim, com a nota "Sem conexão com o LigaZap desde HH:MM".
- **Falhas:** sem rede ou com o LigaZap fora do ar, o .exe tenta de novo com espera crescente (20 s, 40 s, 80 s,
  até 2 min). Token removido ou vencido, ou usuário desativado (HTTP 401): a dica do ícone vira "configuração desligada", a
  janela "Alerta de pausa desligado" explica o que fazer (no máximo uma vez por hora) e o .exe tenta de novo a cada 5 min. Fora de pausa, não faz nada.
- **Só ele avisa da pausa:** o painel não abre janela nem toca som de pausa, e o Web Push leva só lembretes (com o .exe
  ativo, nem os lembretes saem pelo push). Na escala, o gestor vê por pessoa se o alerta está ativo, sem sinal ou não instalado.
- **Controle do gestor:** em **Equipe em pausa**, o gestor estende (+5/+10/+15 min) ou encerra a pausa (RPC `controlar_pausa`).
  A janela de excedido fecha, e um aviso no canto informa o novo horário de retorno ou o encerramento pela supervisão.
- **Supervisão:** o painel da TV mostra "Alerta no computador ativo" (`painel_supervisao` → `alerta_desktop`).

### Arquivos no computador do atendente

| Caminho | O quê |
|---|---|
| `%LOCALAPPDATA%\LigaZap\LigaZap-Alerta-Pausa.exe` | Cópia do programa (a do Downloads pode ser apagada) |
| `%APPDATA%\LigaZap\alerta-pausa.dat` | Configuração **cifrada pelo Windows (DPAPI)** para aquele usuário do Windows |
| `%LOCALAPPDATA%\LigaZap\alerta-pausa.log` | Registro curto (até 200 KB), sem token e sem dados de paciente |
| `HKCU\...\Run\LigaZapAlertaPausa` | Liga com o Windows (desligável no menu do ícone) |

O `ligazap-alerta.json` baixado é apagado assim que o .exe o importa; o .exe baixado já configurado é apagado pela cópia instalada.
`%LOCALAPPDATA%\LigaZap\atualizacao\` guarda o download da atualização automática (apagado depois da troca).

## Entrega pelo LigaZap

1. O CI (`.github/workflows/ci-pages.yml`, job `agente` em `windows-latest`) roda `build.cmd`, que compila e
   executa os testes. O .exe vai para o site em `agente/LigaZap-Alerta-Pausa.exe`, com `agente/versao.json`
   (versão, SHA-256, tamanho e commit).
2. No painel: Configurações → Minhas preferências → **Alerta de pausa no computador**. A janela mostra a situação (ativo,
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

Antes: Configurações → Controles de Alertas com **2** min antes da pausa, **1** min antes do fim e repetir a cada
**1** min, e uma pausa de teste com limite de **2** min. Na escala, ponha essa pausa para você daqui a 3 minutos.

1. **Instalar:** no painel, Configurações → Minhas preferências → Alerta de pausa no computador → baixe o .exe e gere a
   configuração. Abra o .exe. Se aparecer "O Windows protegeu o computador", clique em **Mais informações →
   Executar assim mesmo**. O balão "Alerta de pausa do LigaZap ligado" deve aparecer, e o ícone fica perto do relógio.
   Em até 1 min, a janela do painel mostra **Ativo agora** e a faixa do canto some.
2. **Testar o alerta:** botão direito no ícone → **Testar o alerta**. A janela abre por cima de tudo, com som.
   **Aviso prévio e horário:** 2 min antes, "Sua pausa começa em 2 minutos"; no horário, a janela com **Iniciar pausa agora**
   (a pausa começa sem abrir o navegador) ou **Adiar 5 min** (a janela volta 5 min depois).
   **Gestor:** com a pausa estourada, em outro computador o gestor clica **+5 min** em Equipe em pausa: a janela vermelha fecha
   e o aviso "Pausa estendida pela supervisão" aparece no canto; **Encerrar pausa** mostra "Pausa encerrada pela supervisão".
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
- Só Windows. No Mac, no Linux e no celular não há aviso de pausa (o perfil do painel mostra o tempo restante).
- Precisa de acesso a `whatsapp-ligazap.vercel.app` (HTTPS, porta 443). Proxy do Windows é respeitado.
- O modo "Não perturbe" do Windows esconde os balões, mas não a janela do alerta.
