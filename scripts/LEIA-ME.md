# Alerta de pausa na área de trabalho (Windows)

Use quando o atendente **fecha o navegador** durante a pausa. Com o navegador fechado, nenhum site
consegue abrir janela ou tocar som. Este utilitário roda escondido no Windows e mostra o aviso por cima
de tudo, com som:

- **Hora da pausa:** inclusive quando a pausa foi postergada.
- **Faltam 5 minutos.**
- **Pausa estourada:** repete a cada 5 minutos.
- **Lembretes vencidos.**

Ele só avisa quando o LigaZap **não** está aberto. Com o site aberto, mesmo minimizado, quem avisa é o
próprio site.

## Instalar (uma vez por computador e usuário do Windows)

1. Baixe `alerta-pausa.ps1`. No GitHub, abra o arquivo e use **Download raw file**.
2. Clique com o botão direito no arquivo → **Propriedades** → marque **Desbloquear** → **OK**.
3. Abra o **PowerShell** na pasta do arquivo e rode o comando abaixo:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\alerta-pausa.ps1 -Instalar
   ```

4. Digite o **e-mail e a senha do LigaZap**. A senha não fica guardada. Fica salvo só o token de sessão,
   cifrado pelo Windows para esse usuário, em `%APPDATA%\LigaZap\alerta-pausa.dat`.
5. Pronto: aparece um ícone do LigaZap na bandeja, perto do relógio, e o alerta passa a ligar sozinho
   quando o Windows inicia. Esse ícone tem estas opções:
   - Clique duas vezes para abrir o LigaZap.
   - Use o botão direito → **Fechar o alerta de pausa** para desligar até o próximo login no Windows.

## Remover

```powershell
powershell -ExecutionPolicy Bypass -File "$env:APPDATA\LigaZap\alerta-pausa.ps1" -Desinstalar
```

Isso tira o alerta do início do Windows e apaga a sessão guardada.

## Como funciona

- A cada 30 segundos, o utilitário chama a RPC `meus_alertas_pausa` do LigaZap com o login da própria
  pessoa. A resposta traz só os avisos dela: título e texto curto, sem dados de pacientes.
- O utilitário não grava nada no LigaZap.
- Se o painel mandou sinal de presença há menos de 2,5 min (LigaZap aberto), o aviso é só marcado como
  visto, para não aparecer em dobro.
- Ao sair da conta ou trocar a senha no LigaZap, a sessão do utilitário termina. Ele avisa na bandeja:
  rode o `-Instalar` de novo.
- Requisitos: Windows 10 ou 11 com o Windows PowerShell 5.1, que já vem no sistema, e internet.
