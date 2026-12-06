@echo off
rem Compila o LigaZap-Alerta-Pausa.exe no Windows com o compilador que ja vem no .NET Framework 4.x.
rem Nao precisa instalar Visual Studio nem SDK. Uso: abra esta pasta e de dois cliques em build.cmd.
setlocal
cd /d "%~dp0"
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo Nao achei o csc.exe do .NET Framework 4. Ative o .NET Framework 4.8 em "Recursos do Windows".
  exit /b 1
)
if not exist dist mkdir dist
"%CSC%" /nologo /codepage:65001 /target:winexe /optimize+ /out:dist\LigaZap-Alerta-Pausa.exe /win32icon:recursos\ligazap.ico ^
  /resource:recursos\pausa.wav,pausa.wav /resource:recursos\lembrete.wav,lembrete.wav /resource:recursos\aviso.wav,aviso.wav /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll ^
  /r:System.Security.dll /r:System.Web.Extensions.dll src\AlertaPausa.cs
if errorlevel 1 exit /b 1
"%CSC%" /nologo /codepage:65001 /target:exe /main:LigaZap.Testes /out:dist\testes.exe /resource:recursos\pausa.wav,pausa.wav /r:System.dll /r:System.Drawing.dll ^
  /r:System.Windows.Forms.dll /r:System.Security.dll /r:System.Web.Extensions.dll src\AlertaPausa.cs testes\Testes.cs
if errorlevel 1 exit /b 1
dist\testes.exe
if errorlevel 1 exit /b 1
echo.
echo Pronto: dist\LigaZap-Alerta-Pausa.exe
