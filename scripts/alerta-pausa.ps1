<#
  alerta-pausa.ps1 — Alerta de pausa do LigaZap na área de trabalho do Windows (navegador fechado)

  Para quê: se o atendente fechar o navegador durante a pausa, o site não consegue mais avisar
  (nenhum site abre janela com o navegador fechado). Este utilitário roda escondido no Windows e,
  a cada 30 segundos, pergunta ao LigaZap se há aviso de pausa para a pessoa. Quando há, e o
  LigaZap NÃO está aberto, mostra uma janela por cima de tudo, com som, e um ícone na bandeja.

  Segurança:
    • Usa o login normal do LigaZap (e-mail e senha da própria pessoa). A senha NÃO é guardada:
      fica salvo só o token de sessão, cifrado pelo Windows (DPAPI) para este usuário do computador.
    • Só lê os avisos da própria pessoa (RPC meus_alertas_pausa): título e texto curto, sem dados de
      pacientes. Não grava nada no LigaZap.
    • A chave abaixo é a chave PÚBLICA do site (a mesma de js/supabase-client.js); não é segredo.

  Uso (PowerShell do Windows, na pasta onde salvou o arquivo):
    powershell -ExecutionPolicy Bypass -File .\alerta-pausa.ps1 -Instalar     # entra e liga ao iniciar o Windows
    powershell -ExecutionPolicy Bypass -File .\alerta-pausa.ps1               # roda agora (entra se precisar)
    powershell -ExecutionPolicy Bypass -File .\alerta-pausa.ps1 -Desinstalar  # tira do início e esquece a sessão
  Detalhes em scripts/LEIA-ME.md.
#>
param(
  [switch]$Instalar,
  [switch]$Desinstalar,
  [switch]$Sair,
  [switch]$Oculto   # usado pelo atalho do início do Windows: sem janela para digitar a senha
)

$ErrorActionPreference = 'Stop'
$SupabaseUrl  = 'https://lcrypjoyqcjriplgoawh.supabase.co'
$ChavePublica = 'sb_publishable_tFB5o_WKkXIWxGG--JxqZA_krfVrOE3'
$UrlPainel    = 'https://ligazap.github.io/whatsapp/dashboard.html'
$Pasta        = Join-Path $env:APPDATA 'LigaZap'
$ArqSessao    = Join-Path $Pasta 'alerta-pausa.dat'
$Atalho       = Join-Path ([Environment]::GetFolderPath('Startup')) 'LigaZap - alerta de pausa.lnk'
$IntervaloSeg = 30

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

# ---------------------------------------------------------------- sessão (token cifrado pelo Windows)
function Salvar-Sessao([string]$refresh) {
  New-Item -ItemType Directory -Force -Path $Pasta | Out-Null
  ConvertTo-SecureString $refresh -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Path $ArqSessao -Encoding ASCII
}
function Ler-Sessao {
  if (-not (Test-Path $ArqSessao)) { return $null }
  try {
    $seg = Get-Content $ArqSessao -Raw | ConvertTo-SecureString
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($seg))
  } catch { return $null }
}
function Esquecer-Sessao { Remove-Item -Force -ErrorAction SilentlyContinue $ArqSessao }

$script:Acesso = $null
$script:ExpiraEm = [datetime]::MinValue

function Guardar-Token($r) {
  $script:Acesso = $r.access_token
  $script:ExpiraEm = (Get-Date).AddSeconds([int]$r.expires_in * 0.8)
  Salvar-Sessao $r.refresh_token
}

function Entrar {
  Write-Host ''
  Write-Host 'LigaZap: alerta de pausa na área de trabalho' -ForegroundColor Cyan
  Write-Host 'Entre com o mesmo e-mail e senha do LigaZap. A senha não fica guardada.'
  $email = Read-Host 'E-mail'
  $senhaSeg = Read-Host 'Senha' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($senhaSeg)
  try {
    $senha = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    $corpo = @{ email = $email.Trim(); password = $senha } | ConvertTo-Json
    $r = Invoke-RestMethod -Method Post -Uri "$SupabaseUrl/auth/v1/token?grant_type=password" `
      -Headers @{ apikey = $ChavePublica } -ContentType 'application/json; charset=utf-8' `
      -Body ([Text.Encoding]::UTF8.GetBytes($corpo))
  } catch {
    throw 'Não foi possível entrar. Confira o e-mail e a senha (os mesmos do LigaZap).'
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    $senha = $null
  }
  Guardar-Token $r
  Write-Host 'Pronto: você está conectado.' -ForegroundColor Green
}

function Renovar {
  $refresh = Ler-Sessao
  if (-not $refresh) { return $false }
  try {
    $r = Invoke-RestMethod -Method Post -Uri "$SupabaseUrl/auth/v1/token?grant_type=refresh_token" `
      -Headers @{ apikey = $ChavePublica } -ContentType 'application/json' `
      -Body (@{ refresh_token = $refresh } | ConvertTo-Json)
    Guardar-Token $r
    return $true
  } catch {
    $codigo = $_.Exception.Response.StatusCode.value__
    if ($codigo -ge 400 -and $codigo -lt 500) { Esquecer-Sessao; return $false } # sessão encerrada no LigaZap
    throw  # sem internet: tenta de novo na próxima rodada
  }
}

function Consultar {
  if (-not $script:Acesso -or (Get-Date) -ge $script:ExpiraEm) {
    if (-not (Renovar)) { return 'sem-sessao' }
  }
  return Invoke-RestMethod -Method Post -Uri "$SupabaseUrl/rest/v1/rpc/meus_alertas_pausa" `
    -Headers @{ apikey = $ChavePublica; Authorization = "Bearer $($script:Acesso)" } -ContentType 'application/json' -Body '{}'
}

# ---------------------------------------------------------------- instalar / desinstalar
if ($Desinstalar -or $Sair) {
  Remove-Item -Force -ErrorAction SilentlyContinue $Atalho
  Esquecer-Sessao
  Write-Host 'Alerta de pausa do LigaZap removido deste computador.' -ForegroundColor Green
  return
}

if (-not (Ler-Sessao)) {
  if ($Oculto) {
    $aviso = New-Object System.Windows.Forms.NotifyIcon
    $aviso.Icon = [System.Drawing.SystemIcons]::Warning; $aviso.Visible = $true
    $aviso.ShowBalloonTip(15000, 'LigaZap: alerta de pausa desligado', 'Rode o alerta-pausa.ps1 -Instalar de novo para entrar com o seu e-mail e senha.', 'Warning')
    Start-Sleep -Seconds 15; $aviso.Dispose()
    return
  }
  Entrar
}

if ($Instalar) {
  $destino = Join-Path $Pasta 'alerta-pausa.ps1'
  New-Item -ItemType Directory -Force -Path $Pasta | Out-Null
  if ($PSCommandPath -ne $destino) { Copy-Item -Force $PSCommandPath $destino }
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut($Atalho)
  $lnk.TargetPath = (Get-Command powershell.exe).Source
  $lnk.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$destino`" -Oculto"
  $lnk.WorkingDirectory = $Pasta
  $lnk.Description = 'LigaZap: alerta de pausa com o navegador fechado'
  $lnk.Save()
  Write-Host 'Instalado: o alerta liga sozinho quando o Windows iniciar. Iniciando agora...' -ForegroundColor Green
  Start-Process -FilePath $lnk.TargetPath -ArgumentList $lnk.Arguments -WindowStyle Hidden
  return
}

# ---------------------------------------------------------------- bandeja e janela de alerta
$icone = New-Object System.Windows.Forms.NotifyIcon
$icone.Icon = [System.Drawing.SystemIcons]::Information
$icone.Text = 'LigaZap: alerta de pausa ligado'
$icone.Visible = $true
$menu = New-Object System.Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add('Abrir o LigaZap', $null, { Start-Process $UrlPainel })
$script:Rodando = $true
[void]$menu.Items.Add('Fechar o alerta de pausa', $null, { $script:Rodando = $false })
$icone.ContextMenuStrip = $menu
$icone.add_DoubleClick({ Start-Process $UrlPainel })

# A dica do ícone da bandeja aceita no máximo 63 caracteres
function Definir-Dica([string]$texto) { $icone.Text = if ($texto.Length -gt 63) { $texto.Substring(0, 60) + '...' } else { $texto } }

$script:Janela = $null
function Mostrar-Janela([string]$titulo, [string]$texto, [bool]$urgente) {
  if ($script:Janela -and -not $script:Janela.IsDisposed) { $script:Janela.Close() }
  $f = New-Object System.Windows.Forms.Form
  $f.Text = 'LigaZap'
  $f.TopMost = $true
  $f.StartPosition = 'CenterScreen'
  $f.FormBorderStyle = 'FixedDialog'
  $f.MinimizeBox = $false; $f.MaximizeBox = $false
  $f.ClientSize = New-Object System.Drawing.Size(460, 210)
  $f.BackColor = if ($urgente) { [System.Drawing.Color]::FromArgb(255, 235, 235) } else { [System.Drawing.Color]::FromArgb(255, 248, 230) }
  $t = New-Object System.Windows.Forms.Label
  $t.Text = $titulo; $t.Font = New-Object System.Drawing.Font('Segoe UI', 14, [System.Drawing.FontStyle]::Bold)
  $t.SetBounds(20, 18, 420, 60)
  $c = New-Object System.Windows.Forms.Label
  $c.Text = $texto; $c.Font = New-Object System.Drawing.Font('Segoe UI', 10)
  $c.SetBounds(20, 80, 420, 70)
  $abrir = New-Object System.Windows.Forms.Button
  $abrir.Text = 'Abrir o LigaZap'; $abrir.SetBounds(200, 160, 130, 34)
  $abrir.add_Click({ Start-Process $UrlPainel; $this.FindForm().Close() })
  $ok = New-Object System.Windows.Forms.Button
  $ok.Text = 'Entendi'; $ok.SetBounds(340, 160, 100, 34)
  $ok.add_Click({ $this.FindForm().Close() })
  $f.Controls.AddRange(@($t, $c, $abrir, $ok))
  $f.AcceptButton = $abrir
  $f.Show()
  $f.Activate()
  $script:Janela = $f
  if ($urgente) { [System.Media.SystemSounds]::Hand.Play() } else { [System.Media.SystemSounds]::Exclamation.Play() }
}

# ---------------------------------------------------------------- laço principal
$vistos = New-Object 'System.Collections.Generic.HashSet[string]'
$proxima = Get-Date
while ($script:Rodando) {
  [System.Windows.Forms.Application]::DoEvents()
  if ((Get-Date) -ge $proxima) {
    $proxima = (Get-Date).AddSeconds($IntervaloSeg)
    try {
      $r = Consultar
      if ($r -eq 'sem-sessao') {
        $icone.ShowBalloonTip(15000, 'LigaZap: entre de novo', 'A sessão do alerta de pausa terminou. Rode o alerta-pausa.ps1 de novo para entrar.', 'Warning')
        $fim = (Get-Date).AddSeconds(15)
        while ((Get-Date) -lt $fim) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 250 }
        break
      }
      if ($r.em_pausa) { Definir-Dica "LigaZap: em pausa ($($r.pausa_motivo))" } else { Definir-Dica 'LigaZap: alerta de pausa ligado' }
      foreach ($a in @($r.alertas)) {
        if (-not $a -or -not $vistos.Add([string]$a.chave)) { continue }
        # Com o LigaZap aberto (mesmo minimizado), o próprio site avisa: aqui só marca como visto
        if ($r.painel_aberto) { continue }
        if ($a.tag -eq 'pausa-inicio') {
          $icone.ShowBalloonTip(10000, $a.titulo, $a.corpo, 'Info')
        } else {
          Mostrar-Janela $a.titulo $a.corpo ($a.tag -eq 'pausa-estouro')
        }
      }
    } catch {
      Definir-Dica 'LigaZap: sem conexão (tentando de novo)'
    }
  }
  Start-Sleep -Milliseconds 250
}
$icone.Visible = $false
$icone.Dispose()
