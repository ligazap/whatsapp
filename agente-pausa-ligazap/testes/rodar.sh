#!/usr/bin/env bash
# Testes sem tela do alerta de pausa (precisa do Mono: apt-get install mono-mcs mono-devel mono-runtime).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p dist
mcs -langversion:5 -sdk:4.5 -target:exe -nologo -main:LigaZap.Testes -out:dist/testes.exe \
  -resource:recursos/pausa.wav,pausa.wav -r:System.dll -r:System.Drawing.dll -r:System.Windows.Forms.dll -r:System.Security.dll -r:System.Web.Extensions.dll \
  src/AlertaPausa.cs testes/Testes.cs
mono dist/testes.exe
