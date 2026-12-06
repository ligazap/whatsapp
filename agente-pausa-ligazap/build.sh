#!/usr/bin/env bash
# Compila o LigaZap-Alerta-Pausa.exe fora do Windows (Linux/macOS com Mono: apt-get install mono-mcs mono-devel).
# -langversion:5 garante que o código continua compilando no csc.exe do .NET Framework 4 que vem no Windows.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p dist
mcs -langversion:5 -sdk:4.5 -target:winexe -optimize+ -nologo \
  -out:dist/LigaZap-Alerta-Pausa.exe \
  -win32icon:recursos/ligazap.ico \
  -resource:recursos/pausa.wav,pausa.wav -resource:recursos/lembrete.wav,lembrete.wav -resource:recursos/aviso.wav,aviso.wav \
  -r:System.dll -r:System.Drawing.dll -r:System.Windows.Forms.dll -r:System.Security.dll -r:System.Web.Extensions.dll \
  src/AlertaPausa.cs
ls -l dist/LigaZap-Alerta-Pausa.exe
