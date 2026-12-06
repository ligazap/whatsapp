// LigaZap-Alerta-Pausa.exe: alerta de pausa do LigaZap no computador do operador.
//
// Roda na bandeja do Windows (perto do relógio) e consulta o LigaZap a cada 20 s. É o ÚNICO aviso de pausa do
// LigaZap: avisa 10 min antes da pausa da escala (configurável), no horário dela (com "Iniciar pausa agora" e
// "Adiar 5 minutos"), perto do fim e quando o tempo é excedido, sempre POR CIMA DE TUDO e com som próprio, sem
// depender do navegador. Também informa quando a supervisão estende ou encerra a pausa.
//
// Leve de propósito: um único arquivo C# 5, compilado pelo csc.exe que já vem no Windows (.NET Framework 4),
// sem bibliotecas externas. Como compilar: ver ../README.md.
//
// Segurança:
//   • A configuração (ligazap-alerta.json, gerada no painel) traz um token próprio deste computador. Ao importar,
//     ela é cifrada pelo Windows (DPAPI, só este usuário do Windows lê) e o .json é apagado.
//   • O token só vai para a URL https da configuração, no cabeçalho Authorization. O backend guarda só o SHA-256.
//   • Nada de dados de pacientes: só o estado da pausa, os horários da escala e os lembretes do próprio operador.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Media;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("LigaZap - Alerta de pausa")]
[assembly: AssemblyDescription("Alerta de pausa do LigaZap na área de trabalho")]
[assembly: AssemblyProduct("LigaZap")]
[assembly: AssemblyVersion("1.3.2.0")]
[assembly: AssemblyFileVersion("1.3.2.0")]

namespace LigaZap
{
    static class Programa
    {
        public const string Versao = "1.4.0";
        public const string NomeExe = "LigaZap-Alerta-Pausa.exe";

        [STAThread]
        static void Main(string[] args)
        {
            ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool primeiro;
            using (Mutex mutex = new Mutex(true, "Local\\LigaZapAlertaPausa", out primeiro))
            {
                // Configuração embutida no próprio .exe (baixado já configurado pelo LigaZap) ou .json ao lado
                string erroImportar;
                bool importou = Config.ImportarDoProprioArquivo(out erroImportar);
                if (!importou && erroImportar == null) importou = Config.ImportarSeHouver(args, out erroImportar);
                if (erroImportar != null) Aviso(erroImportar, MessageBoxIcon.Warning);

                if (!primeiro)
                {
                    // Já há um alerta aberto. Se ele for mais antigo, pede para ele fechar e assume no lugar (atualização
                    // sem precisar sair pelo ícone). Versões até a 1.3.2 não atendem o pedido: aí a pessoa fecha pelo ícone.
                    string aberta = Atualizacao.VersaoAberta();
                    if (aberta != null && Atualizacao.Maior(Versao, aberta))
                    {
                        Atualizacao.PedirTroca(Versao);
                        try { primeiro = mutex.WaitOne(30000); } catch (AbandonedMutexException) { primeiro = true; }
                    }
                    if (!primeiro)
                    {
                        Atualizacao.LimparPedido();
                        Aviso(importou
                            ? "Configuração atualizada. O alerta de pausa que já está aberto passa a usá-la em até 1 minuto."
                            : aberta == null
                                ? "Há uma versão antiga do alerta de pausa aberta. Para atualizar: clique com o botão direito no ícone do LigaZap " +
                                  "perto do relógio do Windows, escolha \"Sair\" e abra este arquivo de novo. Das próximas vezes a atualização é automática."
                                : "O alerta de pausa do LigaZap já está aberto: procure o ícone perto do relógio do Windows.",
                            MessageBoxIcon.Information);
                        return;
                    }
                }
                Atualizacao.LimparPedido();

                Config cfg = Config.Carregar();
                if (cfg == null)
                {
                    cfg = Config.PedirArquivo(null);
                    if (cfg == null) return;
                }
                // Instala em %LOCALAPPDATA%\LigaZap e passa a rodar de lá (o arquivo baixado pode ser apagado)
                if (Instalacao.Garantir() && !Instalacao.RodandoInstalado)
                {
                    try
                    {
                        mutex.ReleaseMutex();
                        Process.Start(Instalacao.Destino, "--origem \"" + Application.ExecutablePath + "\"");
                        return;
                    }
                    catch (Exception e) { Log.Escrever("não abriu a cópia instalada: " + e.Message); }
                }
                Instalacao.ApagarOrigem(args);
                Log.Escrever("início da versão " + Versao);
                Atualizacao.MarcarAberta();
                try { Application.Run(new Agente(cfg)); }
                finally { Atualizacao.DesmarcarAberta(); }
            }
        }

        public static void Aviso(string texto, MessageBoxIcon icone)
        {
            MessageBox.Show(texto, "LigaZap - Alerta de pausa", MessageBoxButtons.OK, icone,
                MessageBoxDefaultButton.Button1, MessageBoxOptions.DefaultDesktopOnly);
        }

        public static Icon Icone()
        {
            try { return Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Information; }
            catch { return SystemIcons.Information; }
        }

        public static void AbrirPainel(string url)
        {
            try
            {
                if (url != null && url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) Process.Start(url);
            }
            catch (Exception e) { Log.Escrever("não abriu o painel: " + e.Message); }
        }
    }

    // ------------------------------------------------------------------ configuração do operador
    class Config
    {
        public string Api, Token, Painel, Operador, Empresa, Computador;

        static readonly Regex FormatoToken = new Regex("^lzp_[0-9a-f]{64}$");
        static readonly byte[] Entropia = Encoding.UTF8.GetBytes("LigaZap.AlertaPausa.v1");

        public static string Pasta
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "LigaZap"); }
        }
        public static string Arquivo { get { return Path.Combine(Pasta, "alerta-pausa.dat"); } }

        /// Lê e valida o .json gerado pelo LigaZap. Devolve null e o motivo se não servir.
        public static Config DeJson(string texto, out string erro)
        {
            erro = null;
            Dictionary<string, object> d;
            try { d = new JavaScriptSerializer().DeserializeObject(texto) as Dictionary<string, object>; }
            catch { d = null; }
            if (d == null || Json.Str(d, "tipo") != "ligazap-alerta-pausa")
            {
                erro = "Este arquivo não é uma configuração do alerta de pausa do LigaZap.";
                return null;
            }
            Config c = new Config();
            c.Api = Json.Str(d, "api");
            c.Token = Json.Str(d, "token");
            c.Painel = Json.Str(d, "painel");
            c.Operador = Json.Str(d, "operador");
            c.Empresa = Json.Str(d, "empresa");
            c.Computador = Json.Str(d, "computador");
            if (c.Token == null || !FormatoToken.IsMatch(c.Token) || c.Api == null || !c.Api.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                erro = "A configuração está incompleta. Gere uma nova no LigaZap: Configurações → Minhas preferências → Alerta de pausa no computador.";
                return null;
            }
            return c;
        }

        string ParaJson()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["tipo"] = "ligazap-alerta-pausa";
            d["api"] = Api; d["token"] = Token; d["painel"] = Painel;
            d["operador"] = Operador; d["empresa"] = Empresa; d["computador"] = Computador;
            return new JavaScriptSerializer().Serialize(d);
        }

        /// Grava cifrado pelo Windows (DPAPI): só este usuário do Windows, neste computador, consegue ler.
        public void Salvar()
        {
            Directory.CreateDirectory(Pasta);
            byte[] cifrado = ProtectedData.Protect(Encoding.UTF8.GetBytes(ParaJson()), Entropia, DataProtectionScope.CurrentUser);
            File.WriteAllBytes(Arquivo, cifrado);
        }

        public static Config Carregar()
        {
            try
            {
                if (!File.Exists(Arquivo)) return null;
                byte[] claro = ProtectedData.Unprotect(File.ReadAllBytes(Arquivo), Entropia, DataProtectionScope.CurrentUser);
                string erro;
                return DeJson(Encoding.UTF8.GetString(claro), out erro);
            }
            catch (Exception e)
            {
                Log.Escrever("configuração ilegível: " + e.Message);
                return null;
            }
        }

        public static DateTime DataArquivo()
        {
            try { return File.Exists(Arquivo) ? File.GetLastWriteTimeUtc(Arquivo) : DateTime.MinValue; }
            catch { return DateTime.MinValue; }
        }

        /// .exe baixado já configurado: o LigaZap acrescenta a configuração no fim do arquivo (depois do programa).
        /// Importa só se for diferente da que está guardada. Fora da pasta de instalação.
        public static bool ImportarDoProprioArquivo(out string erro)
        {
            erro = null;
            try
            {
                if (Instalacao.RodandoInstalado) return false;
                string json = Embutida.Ler(File.ReadAllBytes(Application.ExecutablePath));
                if (json == null) return false;
                Config c = DeJson(json, out erro);
                if (c == null) return false;
                Config atual = Carregar();
                if (atual != null && atual.Token == c.Token) return false;
                c.Salvar();
                Log.Escrever("configuração embutida importada (" + (c.Computador ?? "computador") + ")");
                return true;
            }
            catch (Exception e)
            {
                Log.Escrever("configuração embutida: " + e.Message);
                return false;
            }
        }

        /// Importa o .json passado na linha de comando ou que está na mesma pasta do executável
        /// (o navegador baixa os dois na pasta Downloads). Depois de importar, apaga o .json.
        public static bool ImportarSeHouver(string[] args, out string erro)
        {
            erro = null;
            List<string> candidatos = new List<string>();
            foreach (string a in args) if (a.EndsWith(".json", StringComparison.OrdinalIgnoreCase) && File.Exists(a)) candidatos.Add(a);
            if (candidatos.Count == 0)
            {
                try
                {
                    string pasta = Path.GetDirectoryName(Application.ExecutablePath);
                    string maisNovo = null;
                    foreach (string f in Directory.GetFiles(pasta, "ligazap-alerta*.json"))
                        if (maisNovo == null || File.GetLastWriteTimeUtc(f) > File.GetLastWriteTimeUtc(maisNovo)) maisNovo = f;
                    if (maisNovo != null) candidatos.Add(maisNovo);
                }
                catch { /* pasta sem permissão de leitura */ }
            }
            foreach (string f in candidatos)
            {
                if (Importar(f, out erro)) return true;
            }
            return false;
        }

        public static bool Importar(string arquivo, out string erro)
        {
            erro = null;
            try
            {
                Config c = DeJson(File.ReadAllText(arquivo, Encoding.UTF8), out erro);
                if (c == null) return false;
                c.Salvar();
                try { File.Delete(arquivo); } catch { /* o operador pode apagar depois */ }
                Log.Escrever("configuração importada (" + (c.Computador ?? "computador") + ")");
                return true;
            }
            catch (Exception e)
            {
                erro = "Não foi possível ler a configuração: " + e.Message;
                return false;
            }
        }

        /// Primeira execução sem configuração: explica e pede o arquivo.
        public static Config PedirArquivo(IWin32Window dono)
        {
            if (dono == null)
            {
                DialogResult r = MessageBox.Show(
                    "Para ligar o alerta de pausa, escolha o arquivo de configuração deste computador.\n\n" +
                    "Ele é gerado no LigaZap: Configurações → Minhas preferências → Alerta de pausa no computador → Gerar configuração. " +
                    "O nome começa com \"ligazap-alerta\".",
                    "LigaZap - Alerta de pausa", MessageBoxButtons.OKCancel, MessageBoxIcon.Information);
                if (r != DialogResult.OK) return null;
            }
            using (OpenFileDialog dlg = new OpenFileDialog())
            {
                dlg.Title = "Configuração do alerta de pausa do LigaZap";
                dlg.Filter = "Configuração do LigaZap (ligazap-alerta*.json)|ligazap-alerta*.json|Arquivos JSON (*.json)|*.json";
                dlg.InitialDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
                if (dlg.ShowDialog(dono) != DialogResult.OK) return null;
                string erro;
                if (!Importar(dlg.FileName, out erro))
                {
                    Programa.Aviso(erro ?? "Configuração inválida.", MessageBoxIcon.Warning);
                    return null;
                }
            }
            return Carregar();
        }
    }

    // ------------------------------------------------------------------ instalação (pasta própria + início do Windows)
    static class Instalacao
    {
        const string ChaveRun = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string NomeRun = "LigaZapAlertaPausa";

        public static string Destino
        {
            get { return Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LigaZap"), Programa.NomeExe); }
        }

        public static bool RodandoInstalado
        {
            get
            {
                try { return string.Equals(Path.GetFullPath(Application.ExecutablePath), Path.GetFullPath(Destino), StringComparison.OrdinalIgnoreCase); }
                catch { return false; }
            }
        }

        /// Copia o executável para %LOCALAPPDATA%\LigaZap (assim ele não some se o operador limpar a pasta Downloads),
        /// SEM a configuração embutida (o token fica só no arquivo cifrado), e liga o início automático com o Windows
        /// na primeira vez. Devolve true se a cópia instalada está pronta.
        public static bool Garantir()
        {
            bool pronto = RodandoInstalado;
            try
            {
                if (!pronto)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(Destino));
                    byte[] programa = Embutida.Remover(File.ReadAllBytes(Application.ExecutablePath));
                    string temp = Destino + ".novo";
                    File.WriteAllBytes(temp, programa);
                    // A versão anterior pode estar terminando de fechar: tenta por alguns segundos
                    for (int t = 0; ; t++)
                    {
                        try
                        {
                            if (File.Exists(Destino)) File.Delete(Destino);
                            File.Move(temp, Destino);
                            break;
                        }
                        catch (IOException) { if (t >= 15) throw; Thread.Sleep(400); }
                        catch (UnauthorizedAccessException) { if (t >= 15) throw; Thread.Sleep(400); }
                    }
                    pronto = true;
                }
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(ChaveRun, true))
                {
                    if (k != null && k.GetValue(NomeRun) == null && !File.Exists(Path.Combine(Config.Pasta, "sem-inicio-automatico")))
                        k.SetValue(NomeRun, "\"" + Destino + "\"");
                }
            }
            catch (Exception e) { Log.Escrever("instalação: " + e.Message); }
            return pronto;
        }

        /// "--origem <arquivo>": a cópia instalada apaga o arquivo de onde veio quando ele guarda a configuração (o
        /// token) ou é o download da atualização automática. Não mexe em mais nada.
        public static void ApagarOrigem(string[] args)
        {
            string origem = null;
            for (int i = 0; i + 1 < args.Length; i++) if (args[i] == "--origem") origem = args[i + 1];
            if (origem == null || !RodandoInstalado) return;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string cheio = Path.GetFullPath(origem);
                    string nome = Path.GetFileName(cheio);
                    if (!nome.StartsWith("LigaZap-Alerta-Pausa", StringComparison.OrdinalIgnoreCase) || !nome.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return;
                    if (string.Equals(cheio, Path.GetFullPath(Destino), StringComparison.OrdinalIgnoreCase)) return;
                    bool daAtualizacao = string.Equals(Path.GetDirectoryName(cheio), Path.GetFullPath(Atualizacao.Pasta), StringComparison.OrdinalIgnoreCase);
                    for (int t = 0; t < 20 && File.Exists(cheio); t++)
                    {
                        try
                        {
                            if (!daAtualizacao && Embutida.Ler(File.ReadAllBytes(cheio)) == null) return; // sem token: deixa como está
                            File.Delete(cheio);
                            Log.Escrever("arquivo baixado apagado: " + nome);
                        }
                        catch { Thread.Sleep(500); } // o processo de origem ainda está fechando
                    }
                }
                catch (Exception e) { Log.Escrever("apagar origem: " + e.Message); }
            });
        }

        public static bool IniciaComWindows
        {
            get
            {
                try
                {
                    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(ChaveRun, false))
                        return k != null && k.GetValue(NomeRun) != null;
                }
                catch { return false; }
            }
            set
            {
                try
                {
                    string marca = Path.Combine(Config.Pasta, "sem-inicio-automatico");
                    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(ChaveRun, true))
                    {
                        if (k == null) return;
                        if (value)
                        {
                            k.SetValue(NomeRun, "\"" + (File.Exists(Destino) ? Destino : Application.ExecutablePath) + "\"");
                            if (File.Exists(marca)) File.Delete(marca);
                        }
                        else
                        {
                            k.DeleteValue(NomeRun, false);
                            Directory.CreateDirectory(Config.Pasta);
                            File.WriteAllText(marca, "o operador desligou o início automático");
                        }
                    }
                }
                catch (Exception e) { Log.Escrever("início automático: " + e.Message); }
            }
        }
    }

    // ------------------------------------------------------------------ configuração embutida no .exe
    /// O painel baixa o .exe publicado e acrescenta no fim: "\r\nLIGAZAP-CONFIG:" + base64(json) + ":LIGAZAP-FIM\r\n".
    /// O Windows ignora bytes depois do programa, então o arquivo continua o mesmo executável.
    static class Embutida
    {
        static readonly byte[] Inicio = Encoding.ASCII.GetBytes("\r\nLIGAZAP-CONFIG:");
        static readonly byte[] Fim = Encoding.ASCII.GetBytes(":LIGAZAP-FIM");

        static int Achar(byte[] dados)
        {
            int limite = Math.Max(0, dados.Length - 65536);   // a configuração fica nos últimos bytes
            for (int i = dados.Length - Inicio.Length; i >= limite; i--)
            {
                bool igual = true;
                for (int j = 0; j < Inicio.Length && igual; j++) igual = dados[i + j] == Inicio[j];
                if (igual) return i;
            }
            return -1;
        }

        /// JSON da configuração embutida, ou null
        public static string Ler(byte[] dados)
        {
            int i = Achar(dados);
            if (i < 0) return null;
            int ini = i + Inicio.Length;
            string resto = Encoding.ASCII.GetString(dados, ini, dados.Length - ini);
            int f = resto.IndexOf(Encoding.ASCII.GetString(Fim), StringComparison.Ordinal);
            if (f <= 0) return null;
            try { return Encoding.UTF8.GetString(Convert.FromBase64String(resto.Substring(0, f))); }
            catch { return null; }
        }

        /// O programa sem a configuração (para a cópia instalada)
        public static byte[] Remover(byte[] dados)
        {
            int i = Achar(dados);
            if (i < 0) return dados;
            byte[] r = new byte[i];
            Buffer.BlockCopy(dados, 0, r, 0, i);
            return r;
        }
    }

    // ------------------------------------------------------------------ atualização automática
    /// Uma vez a cada 6 horas o alerta lê agente/versao.json do site do LigaZap (o mesmo endereço do painel). Versão
    /// nova: baixa o .exe para %LOCALAPPDATA%\LigaZap\atualizacao, confere o SHA-256 publicado e abre o novo, que pede
    /// para este fechar, instala-se no lugar e continua com a mesma configuração. Nunca durante um aviso na tela.
    static class Atualizacao
    {
        public static string Pasta
        {
            get { return Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LigaZap"), "atualizacao"); }
        }
        static string ArquivoAberta { get { return Path.Combine(Config.Pasta, "em-execucao.txt"); } }
        static string ArquivoPedido { get { return Path.Combine(Config.Pasta, "trocar-versao.txt"); } }
        static readonly Regex FormatoVersao = new Regex("^\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}$");

        /// a > b ("1.4.0" > "1.3.2")
        public static bool Maior(string a, string b)
        {
            if (a == null || b == null || !FormatoVersao.IsMatch(a) || !FormatoVersao.IsMatch(b)) return false;
            string[] x = a.Split('.'), y = b.Split('.');
            for (int i = 0; i < 3; i++)
            {
                int p = int.Parse(x[i], CultureInfo.InvariantCulture), q = int.Parse(y[i], CultureInfo.InvariantCulture);
                if (p != q) return p > q;
            }
            return false;
        }

        public static void MarcarAberta()
        {
            try { Directory.CreateDirectory(Config.Pasta); File.WriteAllText(ArquivoAberta, Programa.Versao); } catch { }
        }
        public static void DesmarcarAberta()
        {
            try { File.Delete(ArquivoAberta); } catch { }
        }
        public static string VersaoAberta()
        {
            try { return File.Exists(ArquivoAberta) ? File.ReadAllText(ArquivoAberta).Trim() : null; } catch { return null; }
        }
        public static void PedirTroca(string versao)
        {
            try { Directory.CreateDirectory(Config.Pasta); File.WriteAllText(ArquivoPedido, versao); } catch { }
        }
        public static void LimparPedido()
        {
            try { if (File.Exists(ArquivoPedido)) File.Delete(ArquivoPedido); } catch { }
        }
        /// Outra versão mais nova pediu para assumir?
        public static bool TrocaPedida()
        {
            try { return File.Exists(ArquivoPedido) && Maior(File.ReadAllText(ArquivoPedido).Trim(), Programa.Versao); } catch { return false; }
        }

        /// Endereço de agente/versao.json a partir do painel (https://.../dashboard.html → https://.../agente/versao.json)
        public static Uri EnderecoVersao(string painel)
        {
            Uri u;
            if (painel == null || !Uri.TryCreate(painel, UriKind.Absolute, out u) || u.Scheme != Uri.UriSchemeHttps) return null;
            return new Uri(u, "agente/versao.json");
        }

        public static string Sha256(byte[] dados)
        {
            using (SHA256 h = SHA256.Create())
            {
                StringBuilder sb = new StringBuilder();
                foreach (byte b in h.ComputeHash(dados)) sb.Append(b.ToString("x2"));
                return sb.ToString();
            }
        }

        static byte[] Baixar(Uri u, int limite)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(u);
            req.Timeout = 30000; req.ReadWriteTimeout = 30000;
            req.AllowAutoRedirect = false;
            req.UserAgent = "LigaZap-Alerta-Pausa/" + Programa.Versao;
            if (req.Proxy != null) req.Proxy.Credentials = CredentialCache.DefaultCredentials;
            using (HttpWebResponse r = (HttpWebResponse)req.GetResponse())
            using (Stream s = r.GetResponseStream())
            using (MemoryStream m = new MemoryStream())
            {
                if (r.StatusCode != HttpStatusCode.OK) throw new WebException("HTTP " + (int)r.StatusCode);
                byte[] buf = new byte[65536]; int n;
                while ((n = s.Read(buf, 0, buf.Length)) > 0)
                {
                    m.Write(buf, 0, n);
                    if (m.Length > limite) throw new InvalidDataException("arquivo maior que o esperado");
                }
                return m.ToArray();
            }
        }

        /// Em segundo plano. Devolve o caminho do .exe novo já conferido, ou null (sem versão nova ou falha).
        public static string Verificar(string painel)
        {
            Uri uv = EnderecoVersao(painel);
            if (uv == null) return null;
            Dictionary<string, object> d = new JavaScriptSerializer().DeserializeObject(Encoding.UTF8.GetString(Baixar(uv, 4096))) as Dictionary<string, object>;
            if (d == null) return null;
            string versao = Json.Str(d, "versao"), sha = (Json.Str(d, "sha256") ?? "").ToLowerInvariant();
            if (!Maior(versao, Programa.Versao) || !Regex.IsMatch(sha, "^[0-9a-f]{64}$")) return null;
            byte[] exe = Baixar(new Uri(uv, Programa.NomeExe), 8 * 1024 * 1024);
            if (Sha256(exe) != sha) throw new InvalidDataException("o arquivo baixado não confere com o SHA-256 publicado");
            Directory.CreateDirectory(Pasta);
            string destino = Path.Combine(Pasta, Programa.NomeExe);
            File.WriteAllBytes(destino, exe);
            Log.Escrever("atualização " + versao + " baixada e conferida");
            return destino;
        }
    }

    // ------------------------------------------------------------------ estado vindo do LigaZap
    class AlertaHorario
    {
        public string Chave, Titulo, Corpo, Tag, EscalaId;
        public DateTime? Quando;    // UTC: horário da pausa (prévia/escala) ou do lembrete
        public DateTime? Disparo;   // UTC (relógio do servidor): momento exato de mostrar o aviso (lista "proximos")
    }

    /// Avisos programados: o servidor manda os próximos com o horário exato e o executável mostra no segundo certo,
    /// pelo próprio relógio corrigido, sem esperar a próxima consulta (que é a cada 20 s).
    static class Agenda
    {
        /// Tolerância depois do horário: passou disso (computador desligado, sem rede), o aviso não sai mais
        public static TimeSpan Tolerancia(AlertaHorario a)
        {
            return a.Tag == "lembrete" ? TimeSpan.FromMinutes(10) : TimeSpan.FromMinutes(2);
        }

        public static List<AlertaHorario> Vencidos(List<AlertaHorario> proximos, DateTime agoraServidor, ICollection<string> mostrados, bool emPausa)
        {
            List<AlertaHorario> r = new List<AlertaHorario>();
            if (proximos == null) return r;
            foreach (AlertaHorario a in proximos)
            {
                if (!a.Disparo.HasValue || mostrados.Contains(a.Chave)) continue;
                if (agoraServidor < a.Disparo.Value || agoraServidor >= a.Disparo.Value + Tolerancia(a)) continue;
                // Já em pausa (iniciada pelo painel nos últimos segundos): o horário da pausa não avisa mais
                if (emPausa && a.Tag != "lembrete") continue;
                r.Add(a);
            }
            return r;
        }
    }

    class Estado
    {
        public bool EmPausa;
        public string Motivo, Operador, Empresa, Computador;
        public DateTime? Desde;          // UTC
        public int? LimiteMin;
        public int AvisoAntesMin = 5, RepetirMin = 2, PreviaMin = 10;
        // Chaves da empresa (Configurações → Controles de Alertas / Controles de Pausas). Ausentes = ligadas (servidor antigo).
        public bool AlertasAtivos = true, PausasAtivas = true;
        public string AjustadaPor;       // gestor que ajustou o limite da pausa em andamento
        public string EncerradaPor, EncerradaMotivo;
        public DateTime? EncerradaEm;    // pausa encerrada pela supervisão (últimos 10 min)
        public TimeSpan Diferenca;       // relógio do servidor - relógio deste computador
        public List<AlertaHorario> Alertas = new List<AlertaHorario>();
        public List<AlertaHorario> Proximos = new List<AlertaHorario>();   // avisos dos próximos minutos (com "disparo")

        public static Estado DeJson(string texto, DateTime recebidoUtc)
        {
            Dictionary<string, object> d = new JavaScriptSerializer().DeserializeObject(texto) as Dictionary<string, object>;
            if (d == null) throw new FormatException("resposta inesperada do LigaZap");
            Estado e = new Estado();
            if (d.ContainsKey("alertas_ativos")) e.AlertasAtivos = Json.Bool(d, "alertas_ativos");
            if (d.ContainsKey("pausas_ativas")) e.PausasAtivas = Json.Bool(d, "pausas_ativas");
            // Com os alertas ou as pausas desligados, o executável não conta a pausa (só lembretes)
            e.EmPausa = Json.Bool(d, "em_pausa") && e.AlertasAtivos && e.PausasAtivas;
            e.Motivo = Json.Str(d, "pausa_motivo") ?? "Pausa";
            e.Operador = Json.Str(d, "operador");
            e.Empresa = Json.Str(d, "empresa");
            e.Computador = Json.Str(d, "computador");
            e.Desde = Json.Data(d, "pausa_desde");
            e.LimiteMin = Json.Int(d, "pausa_limite_min");
            e.AjustadaPor = Json.Str(d, "pausa_ajustada_por");
            int? aviso = Json.Int(d, "aviso_antes_min"), repetir = Json.Int(d, "repetir_min"), previa = Json.Int(d, "previa_min");
            if (aviso.HasValue) e.AvisoAntesMin = Math.Max(0, Math.Min(30, aviso.Value));     // 0 = sem aviso antes do fim
            if (repetir.HasValue) e.RepetirMin = Math.Max(0, Math.Min(15, repetir.Value));    // 0 = avisa o excedido uma vez só
            if (previa.HasValue) e.PreviaMin = Math.Max(0, Math.Min(60, previa.Value));
            DateTime? agora = Json.Data(d, "agora");
            e.Diferenca = agora.HasValue ? agora.Value - recebidoUtc : TimeSpan.Zero;
            object enc;
            if (d.TryGetValue("pausa_encerrada", out enc) && enc is Dictionary<string, object>)
            {
                Dictionary<string, object> x = (Dictionary<string, object>)enc;
                e.EncerradaEm = Json.Data(x, "em");
                e.EncerradaPor = Json.Str(x, "por");
                e.EncerradaMotivo = Json.Str(x, "motivo");
            }
            LerAlertas(d, "alertas", e.Alertas);
            LerAlertas(d, "proximos", e.Proximos);
            return e;
        }

        static void LerAlertas(Dictionary<string, object> d, string campo, List<AlertaHorario> destino)
        {
            object lista;
            if (!d.TryGetValue(campo, out lista) || !(lista is object[])) return;
            foreach (object o in (object[])lista)
            {
                Dictionary<string, object> a = o as Dictionary<string, object>;
                if (a == null || Json.Str(a, "chave") == null) continue;
                AlertaHorario h = new AlertaHorario();
                h.Chave = Json.Str(a, "chave"); h.Titulo = Json.Str(a, "titulo") ?? "LigaZap";
                h.Corpo = Json.Str(a, "corpo") ?? ""; h.Tag = Json.Str(a, "tag") ?? "";
                h.Quando = Json.Data(a, "quando");
                h.Disparo = Json.Data(a, "disparo");
                // Pausas desligadas: o servidor manda a escala só em "escala_adiar" (sem "Iniciar pausa agora")
                string esc = Json.Str(a, "escala_id") ?? Json.Str(a, "escala_adiar");
                h.EscalaId = esc != null && FormatoUuid.IsMatch(esc) ? esc : null;
                destino.Add(h);
            }
        }

        public static readonly Regex FormatoUuid = new Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");
    }

    static class Json
    {
        public static string Str(Dictionary<string, object> d, string k)
        {
            object v; return d.TryGetValue(k, out v) && v != null ? Convert.ToString(v, CultureInfo.InvariantCulture) : null;
        }
        public static bool Bool(Dictionary<string, object> d, string k)
        {
            object v; return d.TryGetValue(k, out v) && v is bool && (bool)v;
        }
        public static int? Int(Dictionary<string, object> d, string k)
        {
            object v;
            if (!d.TryGetValue(k, out v) || v == null) return null;
            try { return Convert.ToInt32(v, CultureInfo.InvariantCulture); } catch { return null; }
        }
        public static DateTime? Data(Dictionary<string, object> d, string k)
        {
            string s = Str(d, k);
            DateTime r;
            if (s != null && DateTime.TryParse(s, CultureInfo.InvariantCulture,
                    DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out r)) return r;
            return null;
        }
    }

    // ------------------------------------------------------------------ o que a janela mostra
    class Apresentacao
    {
        public string Tipo = "info";      // previa, escala, aviso, perigo, sucesso, lembrete, info
        public string Selo, Titulo, Texto;
        public DateTime? Alvo, Base;      // relógio do servidor (UTC): contagem até Alvo; barra de Base até Alvo
        public bool ContaExcedido;        // conta o tempo DEPOIS do Alvo (pausa excedida)
        public string RotuloAntes, RotuloDepois;
        public string EscalaId;
        public readonly List<string[]> Botoes = new List<string[]>();   // { id, texto }; o primeiro é o principal
        public Apresentacao Botao(string id, string texto) { Botoes.Add(new string[] { id, texto }); return this; }
    }

    // ------------------------------------------------------------------ o agente (bandeja + consultas + regras)
    class Agente : ApplicationContext
    {
        const int ConsultaSeg = 20;
        Config cfg;
        DateTime cfgData;
        readonly NotifyIcon icone;
        readonly Control ui;                       // para voltar à thread da tela depois da consulta
        readonly System.Windows.Forms.Timer relogio;
        readonly ToolStripMenuItem itemCabecalho, itemInicio;

        Estado estado;
        DateTime ultimaRespostaUtc = DateTime.MinValue;
        DateTime proximaConsultaUtc = DateTime.MinValue;
        int falhasSeguidas;
        bool consultando, revogado;
        DateTime revogadoAvisoUtc = DateTime.MinValue;
        AlertaHorario ultimoAlerta;      // último aviso de escala/prévia mostrado (para refazer os botões)
        bool pausasAtivasAntes = true;

        readonly RegrasPausa regras = new RegrasPausa();      // anti-spam: cada aviso tem a sua hora
        readonly HashSet<string> mostrados = new HashSet<string>();
        JanelaAlerta janela;
        JanelaAviso aviso;

        public Agente(Config c)
        {
            cfg = c;
            cfgData = Config.DataArquivo();
            ui = new Control();
            ui.CreateControl();

            ContextMenuStrip menu = new ContextMenuStrip();
            itemCabecalho = new ToolStripMenuItem("LigaZap") { Enabled = false };
            menu.Items.Add(itemCabecalho);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Abrir o LigaZap", null, delegate { Programa.AbrirPainel(cfg.Painel); });
            menu.Items.Add("Verificar agora", null, delegate { proximaConsultaUtc = DateTime.MinValue; revogado = false; });
            menu.Items.Add("Testar o alerta", null, delegate { Testar(); });
            menu.Items.Add("Situação", null, delegate { MostrarSituacao(); });
            menu.Items.Add(new ToolStripSeparator());
            itemInicio = new ToolStripMenuItem("Iniciar com o Windows");
            itemInicio.Checked = Instalacao.IniciaComWindows;
            itemInicio.Click += delegate
            {
                Instalacao.IniciaComWindows = !itemInicio.Checked;
                itemInicio.Checked = Instalacao.IniciaComWindows;
            };
            menu.Items.Add(itemInicio);
            menu.Items.Add("Trocar a configuração...", null, delegate
            {
                Config nova = Config.PedirArquivo(ui);
                if (nova != null) UsarConfig(nova);
            });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Sair", null, delegate { Sair(); });

            icone = new NotifyIcon();
            icone.Icon = Programa.Icone();
            icone.ContextMenuStrip = menu;
            icone.Visible = true;
            icone.DoubleClick += delegate { Programa.AbrirPainel(cfg.Painel); };
            AtualizarCabecalho();
            Dica("LigaZap: conectando...");
            Avisar(new Apresentacao
            {
                Tipo = "sucesso", Selo = "ALERTA DE PAUSA",
                Titulo = "Alerta de pausa ativo",
                Texto = "O LigaZap avisará você 10 minutos antes da pausa programada, no horário dela e ao fim do tempo previsto, mesmo com o navegador fechado.",
            });

            relogio = new System.Windows.Forms.Timer();
            relogio.Interval = 1000;
            relogio.Tick += delegate { Tique(); };
            relogio.Start();
        }

        void UsarConfig(Config nova)
        {
            cfg = nova;
            cfgData = Config.DataArquivo();
            revogado = false;
            estado = null;
            proximaConsultaUtc = DateTime.MinValue;
            AtualizarCabecalho();
        }

        void AtualizarCabecalho()
        {
            string nome = estado != null && estado.Operador != null ? estado.Operador : (cfg.Operador ?? "Operador");
            string pc = estado != null && estado.Computador != null ? estado.Computador : (cfg.Computador ?? "este computador");
            itemCabecalho.Text = Limitar(nome + " · " + pc, 60);
        }

        static string Limitar(string s, int n) { return s.Length > n ? s.Substring(0, n - 1) + "…" : s; }
        void Dica(string s) { icone.Text = Limitar(s, 63); }

        DateTime AgoraServidor()
        {
            return DateTime.UtcNow + (estado != null ? estado.Diferenca : TimeSpan.Zero);
        }

        // A cada segundo: confere se é hora de consultar e aplica as regras com o último estado conhecido.
        // O tempo da pausa é contado AQUI: se a internet cair no meio da pausa, o aviso sai na hora certa.
        DateTime proximaAtualizacaoUtc = DateTime.UtcNow.AddMinutes(2);
        bool atualizando;

        void ConferirAtualizacao()
        {
            // Uma versão mais nova foi aberta (download manual ou atualização automática): fecha para ela assumir
            if (Atualizacao.TrocaPedida())
            {
                Log.Escrever("versão mais nova aberta: encerrando esta");
                Encerrar();
                return;
            }
            if (atualizando || DateTime.UtcNow < proximaAtualizacaoUtc) return;
            // Nunca no meio de um aviso na tela: tenta de novo em 10 min
            if (janela != null && !janela.IsDisposed && janela.Visible) { proximaAtualizacaoUtc = DateTime.UtcNow.AddMinutes(10); return; }
            atualizando = true;
            proximaAtualizacaoUtc = DateTime.UtcNow.AddHours(6);
            string painel = cfg.Painel;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string novo = null;
                try { novo = Atualizacao.Verificar(painel); }
                catch (Exception e) { Log.Escrever("atualização: " + e.Message); }
                try
                {
                    ui.BeginInvoke((MethodInvoker)delegate
                    {
                        atualizando = false;
                        if (novo == null) return;
                        try { Process.Start(novo); }   // o novo pede a troca; este fecha no próximo segundo
                        catch (Exception e) { Log.Escrever("atualização: não abriu o novo: " + e.Message); }
                    });
                }
                catch { }
            });
        }

        void Tique()
        {
            ConferirAtualizacao();
            if (!relogio.Enabled) return;   // encerrando para a versão nova
            // Configuração trocada por outra instância (duplo clique no .exe com um .json novo)
            if (Config.DataArquivo() != cfgData)
            {
                Config nova = Config.Carregar();
                if (nova != null) UsarConfig(nova);
            }
            if (!consultando && DateTime.UtcNow >= proximaConsultaUtc)
            {
                if (revogado)
                {
                    proximaConsultaUtc = DateTime.UtcNow.AddMinutes(5); // tenta de novo de vez em quando
                    revogado = false;
                }
                else Consultar();
            }
            ConferirAgenda();
            Avaliar();
        }

        // GET = estado; POST = botão da janela ("iniciar"/"adiar"). Sempre fora da thread da tela.
        void Chamar(string metodo, string corpoPedido, Action<int, string, string, DateTime> pronto)
        {
            string api = cfg.Api, token = cfg.Token;
            ThreadPool.QueueUserWorkItem(delegate
            {
                DateTime enviado = DateTime.UtcNow;
                int status = 0; string corpo = null; string erro = null;
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(api);
                    req.Method = metodo;
                    req.Timeout = 15000;
                    req.ReadWriteTimeout = 15000;
                    req.AllowAutoRedirect = false; // o token nunca segue para outro endereço
                    req.UserAgent = "LigaZap-Alerta-Pausa/" + Programa.Versao;
                    req.Accept = "application/json";
                    req.Headers["Authorization"] = "Bearer " + token;
                    req.Headers["X-LigaZap-Agente"] = Programa.Versao;
                    if (req.Proxy != null) req.Proxy.Credentials = CredentialCache.DefaultCredentials; // proxy da rede do hospital
                    if (corpoPedido != null)
                    {
                        byte[] b = Encoding.UTF8.GetBytes(corpoPedido);
                        req.ContentType = "application/json; charset=utf-8";
                        req.ContentLength = b.Length;
                        using (Stream s = req.GetRequestStream()) s.Write(b, 0, b.Length);
                    }
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        status = (int)resp.StatusCode; corpo = sr.ReadToEnd();
                    }
                }
                catch (WebException we)
                {
                    HttpWebResponse r = we.Response as HttpWebResponse;
                    if (r != null)
                    {
                        status = (int)r.StatusCode;
                        try { using (StreamReader sr = new StreamReader(r.GetResponseStream(), Encoding.UTF8)) corpo = sr.ReadToEnd(); } catch { }
                        r.Close();
                    }
                    erro = we.Message;
                }
                catch (Exception e) { erro = e.Message; }
                // Meio do caminho entre o pedido e a resposta: corrige o relógio sem o atraso da rede
                DateTime recebido = enviado + TimeSpan.FromTicks((DateTime.UtcNow - enviado).Ticks / 2);
                try { ui.BeginInvoke((MethodInvoker)delegate { pronto(status, corpo, erro, recebido); }); }
                catch { /* encerrando */ }
            });
        }

        void Consultar()
        {
            consultando = true;
            Chamar("GET", null, AoResponder);
        }

        void AoResponder(int status, string corpo, string erro, DateTime recebidoUtc)
        {
            consultando = false;
            if (status == 200 && corpo != null)
            {
                try
                {
                    estado = Estado.DeJson(corpo, recebidoUtc);
                    ultimaRespostaUtc = recebidoUtc;
                    falhasSeguidas = 0;
                    proximaConsultaUtc = DateTime.UtcNow.AddSeconds(ConsultaSeg);
                    AtualizarCabecalho();
                    Dica(Resumo(estado));
                    // Pausas ligadas/desligadas com a janela da escala aberta: refaz os botões sem tocar o som de novo
                    if (estado.PausasAtivas != pausasAtivasAntes && janela != null && !janela.IsDisposed && janela.Categoria == "escala" && ultimoAlerta != null)
                        janela.Mostrar(ApresentarAlerta(ultimoAlerta, estado), false);
                    pausasAtivasAntes = estado.PausasAtivas;
                    // Avisos que já valem agora (servidor antigo ou o horário passou entre duas consultas)
                    foreach (AlertaHorario a in estado.Alertas) MostrarHorario(a);
                    ConferirAgenda();
                    return;
                }
                catch (Exception e) { erro = e.Message; }
            }
            if (status == 401)
            {
                // Token revogado/vencido ou usuário desativado: avisa uma vez por hora, sem insistir com o servidor
                revogado = true;
                estado = null;
                proximaConsultaUtc = DateTime.UtcNow.AddMinutes(5);
                Dica("LigaZap: configuração desligada");
                Log.Escrever("401: configuração recusada");
                if (DateTime.UtcNow - revogadoAvisoUtc > TimeSpan.FromHours(1))
                {
                    revogadoAvisoUtc = DateTime.UtcNow;
                    Mostrar("config", new Apresentacao
                    {
                        Tipo = "perigo", Selo = "CONFIGURAÇÃO",
                        Titulo = "Alerta de pausa desligado",
                        Texto = "O LigaZap recusou a configuração deste computador (desligada no painel, vencida ou acesso desativado). " +
                                "Gere uma nova no LigaZap: Configurações → Minhas preferências → Alerta de pausa no computador, e abra o alerta novamente.",
                    }.Botao("abrir", "Abrir o LigaZap").Botao("ok", "Fechar"));
                }
                return;
            }
            // Sem internet ou LigaZap fora do ar: tenta de novo com espera crescente (20 s → 2 min)
            falhasSeguidas++;
            int espera = Math.Min(ConsultaSeg * (1 << Math.Min(falhasSeguidas - 1, 3)), 120);
            proximaConsultaUtc = DateTime.UtcNow.AddSeconds(espera);
            string desde = ultimaRespostaUtc == DateTime.MinValue ? "" : " desde " + ultimaRespostaUtc.ToLocalTime().ToString("HH:mm");
            Dica("LigaZap: sem conexão" + desde + " (tentando)");
            if (falhasSeguidas == 1 || falhasSeguidas % 10 == 0) Log.Escrever("falha na consulta (" + status + "): " + erro);
        }

        // Padrão dos botões: a ação principal vem primeiro (em destaque); "Estou ciente" fecha o aviso
        public const string BotaoCiente = "Estou ciente", BotaoAdiar = "Adiar 5 minutos";

        /// Texto curto do ícone da bandeja
        public static string Resumo(Estado e)
        {
            if (!e.AlertasAtivos) return "LigaZap: alertas de pausa desligados (só lembretes)";
            if (e.EmPausa) return "LigaZap: em pausa (" + e.Motivo + ")";
            return "LigaZap: alerta de pausa ativo";
        }

        /// Aviso prévio, horário da escala, pausa adiada e lembrete: textos formais vêm do banco.
        public static Apresentacao ApresentarAlerta(AlertaHorario a, Estado e)
        {
            Apresentacao p = new Apresentacao { Titulo = a.Titulo, Texto = a.Corpo, EscalaId = a.EscalaId };
            if (a.Tag == "pausa-previa")
            {
                p.Tipo = "previa"; p.Selo = "AVISO PRÉVIO DE PAUSA";
                p.Alvo = a.Quando;
                if (a.Quando.HasValue) p.Base = a.Quando.Value.AddMinutes(-Math.Max(1, e != null ? e.PreviaMin : 10));
                p.RotuloAntes = "para o início da sua pausa";
                p.RotuloDepois = "desde o horário programado";
                p.Botao("ok", BotaoCiente).Botao("abrir", "Abrir o LigaZap");
            }
            else if (a.Tag == "pausa-escala")
            {
                p.Tipo = "escala"; p.Selo = a.Chave != null && a.Chave.StartsWith("adiado:") ? "NOVO HORÁRIO DE PAUSA" : "HORÁRIO DE PAUSA";
                p.Alvo = a.Quando; p.ContaExcedido = true;
                p.RotuloDepois = "desde o horário programado";
                // Com as pausas do LigaZap desligadas, a escala só avisa o horário (não há pausa para iniciar no sistema):
                // apenas "Estou ciente" e "Adiar 5 minutos"
                if (e == null || e.PausasAtivas)
                {
                    if (a.EscalaId != null) p.Botao("iniciar", "Iniciar pausa agora").Botao("adiar", BotaoAdiar);
                    else p.Botao("ok", BotaoCiente);
                }
                else
                {
                    p.Botao("ok", BotaoCiente);
                    if (a.EscalaId != null) p.Botao("adiar", BotaoAdiar);
                }
            }
            else
            {
                p.Tipo = "lembrete"; p.Selo = a.Chave != null && a.Chave.StartsWith("atualizar:") ? "ATUALIZAÇÃO DISPONÍVEL" : "LEMBRETE";
                p.Botao("ok", BotaoCiente).Botao("abrir", "Abrir o LigaZap");
            }
            return p;
        }

        void MostrarHorario(AlertaHorario a)
        {
            if (mostrados.Contains(a.Chave)) return;
            if (mostrados.Count > 500) mostrados.Clear();
            mostrados.Add(a.Chave);
            if (a.Tag != "lembrete") ultimoAlerta = a;
            Mostrar(a.Tag == "lembrete" ? "lembrete" : "escala", ApresentarAlerta(a, estado));
        }

        // A cada segundo: mostra o aviso programado no segundo exato (prévia, horário da pausa, adiada, lembrete)
        void ConferirAgenda()
        {
            if (estado == null) return;
            foreach (AlertaHorario a in Agenda.Vencidos(estado.Proximos, AgoraServidor(), mostrados, estado.EmPausa))
            {
                Log.Escrever("no horário: " + a.Chave);
                MostrarHorario(a);
            }
        }

        void Avaliar()
        {
            Decisao d = regras.Decidir(estado, AgoraServidor(), DateTime.UtcNow, SemConexaoTexto());
            switch (d.Acao)
            {
                case AcaoAlerta.Encerrou:
                    FecharPausa();
                    break;
                case AcaoAlerta.Inicio:
                    Avisar(new Apresentacao { Tipo = "escala", Selo = "PAUSA REGISTRADA", Titulo = d.Titulo, Texto = d.Texto });
                    break;
                case AcaoAlerta.AvisoFim:
                    Mostrar("pausa", new Apresentacao
                    {
                        Tipo = "aviso", Selo = "FIM DA PAUSA SE APROXIMA", Titulo = d.Titulo, Texto = d.Texto,
                        Alvo = d.Fim, Base = d.Desde, RotuloAntes = "para o fim da sua pausa", RotuloDepois = "além do horário previsto",
                    }.Botao("ok", BotaoCiente).Botao("abrir", "Abrir o LigaZap"));
                    break;
                case AcaoAlerta.Estouro:
                    Mostrar("pausa", new Apresentacao                     // abre (ou traz de volta) com som
                    {
                        Tipo = "perigo", Selo = "PAUSA EXCEDIDA", Titulo = d.Titulo, Texto = d.Texto,
                        Alvo = d.Fim, Base = d.Desde, ContaExcedido = true, RotuloDepois = "além do horário previsto de retorno",
                    }.Botao("abrir", "Retornar ao LigaZap").Botao("ok", BotaoCiente));
                    Dica("LigaZap: " + d.Titulo.ToLowerInvariant());
                    break;
                case AcaoAlerta.AtualizarEstouro:
                    if (janela != null && !janela.IsDisposed && janela.Categoria == "pausa")
                        janela.AtualizarTexto(d.Titulo, d.Texto); // só o texto; o contador anda sozinho, sem som
                    Dica("LigaZap: " + d.Titulo.ToLowerInvariant());
                    break;
                case AcaoAlerta.Ajustada:
                    FecharPausa();
                    Avisar(new Apresentacao { Tipo = "escala", Selo = "SUPERVISÃO", Titulo = d.Titulo, Texto = d.Texto });
                    break;
                case AcaoAlerta.EncerradaSupervisao:
                    FecharPausa();
                    Avisar(new Apresentacao { Tipo = "info", Selo = "SUPERVISÃO", Titulo = d.Titulo, Texto = d.Texto });
                    break;
            }
        }

        void FecharPausa()
        {
            if (janela != null && !janela.IsDisposed && janela.Categoria == "pausa") janela.Close();
        }

        string SemConexaoTexto()
        {
            if (ultimaRespostaUtc == DateTime.MinValue || DateTime.UtcNow - ultimaRespostaUtc < TimeSpan.FromMinutes(2)) return "";
            return "\n\nSem conexão com o LigaZap desde " + ultimaRespostaUtc.ToLocalTime().ToString("HH:mm") +
                   ": o tempo continua sendo contado neste computador. Caso já tenha retornado, desconsidere este aviso.";
        }

        void Mostrar(string categoria, Apresentacao a)
        {
            if (janela == null || janela.IsDisposed)
            {
                janela = new JanelaAlerta(AgoraServidor);
                janela.AoAcao = AoBotao;
            }
            janela.Categoria = categoria;
            janela.Mostrar(a, true);
            Log.Escrever("alerta: " + a.Titulo);
        }

        void Avisar(Apresentacao a)
        {
            if (aviso == null || aviso.IsDisposed)
            {
                aviso = new JanelaAviso();
                aviso.AoClicar = delegate { Programa.AbrirPainel(cfg.Painel); };
            }
            aviso.Mostrar(a);
            Log.Escrever("aviso: " + a.Titulo);
        }

        void AoBotao(string acao, string escalaId)
        {
            if (acao == "abrir") { Programa.AbrirPainel(cfg.Painel); janela.Close(); return; }
            if ((acao != "iniciar" && acao != "adiar") || escalaId == null) { janela.Close(); return; }
            JanelaAlerta alvo = janela;
            alvo.Ocupado(true, acao == "iniciar" ? "Iniciando a pausa..." : "Adiando a pausa...");
            string corpo = new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { "acao", acao }, { "escala_id", escalaId } });
            Chamar("POST", corpo, delegate (int status, string resp, string erro, DateTime quando)
            {
                string msg = null;
                try
                {
                    Dictionary<string, object> d = resp == null ? null : new JavaScriptSerializer().DeserializeObject(resp) as Dictionary<string, object>;
                    if (d != null) msg = Json.Str(d, "mensagem");
                }
                catch { }
                if (status == 200)
                {
                    if (!alvo.IsDisposed) alvo.Close();
                    proximaConsultaUtc = DateTime.MinValue; // busca o estado novo na hora
                    if (acao == "adiar")
                    {
                        string nome = estado != null && estado.Operador != null ? estado.Operador : cfg.Operador;
                        Avisar(new Apresentacao
                        {
                            Tipo = "escala", Selo = "PAUSA ADIADA", Titulo = "Pausa adiada por 5 minutos",
                            Texto = "Prezado(a) " + (string.IsNullOrEmpty(nome) ? "colaborador(a)" : nome) + ", o novo horário da sua pausa é " +
                                    DateTime.Now.AddMinutes(5).ToString("HH:mm") + ". Você receberá um novo aviso nesse horário.",
                        });
                    }
                    Log.Escrever("ação " + acao + ": ok");
                    return;
                }
                if (!alvo.IsDisposed) alvo.Ocupado(false, null);
                if (status == 401) { proximaConsultaUtc = DateTime.MinValue; }
                if (acao == "iniciar" && status == 422 && msg != null && msg.Contains("desativadas"))
                {
                    // As pausas foram desligadas depois que a janela abriu: troca para "Estou ciente" / "Adiar 5 minutos"
                    if (estado != null) estado.PausasAtivas = false;
                    if (!alvo.IsDisposed && ultimoAlerta != null) alvo.Mostrar(ApresentarAlerta(ultimoAlerta, estado), false);
                    Avisar(new Apresentacao { Tipo = "info", Selo = "PAUSAS NO LIGAZAP", Titulo = "Pausa não registrada no sistema", Texto = msg });
                    return;
                }
                Avisar(new Apresentacao
                {
                    Tipo = "perigo", Selo = "NÃO CONCLUÍDO",
                    Titulo = acao == "iniciar" ? "Não foi possível iniciar a pausa" : "Não foi possível adiar a pausa",
                    Texto = status == 422 && msg != null ? msg
                          : status == 401 ? "A configuração deste computador não é mais aceita pelo LigaZap. Gere uma nova no painel."
                          : "Sem resposta do LigaZap no momento. Tente novamente ou use o painel do LigaZap.",
                });
                Log.Escrever("ação " + acao + ": " + status + " " + (erro ?? ""));
            });
        }

        void Testar()
        {
            Mostrar("teste", new Apresentacao
            {
                Tipo = "previa", Selo = "TESTE DO ALERTA",
                Titulo = "Sua pausa começa em 10 minutos",
                Texto = "Este é um teste. Prezado(a) " + (cfg.Operador ?? "colaborador(a)") + ", é assim que o LigaZap avisa da sua pausa: " +
                        "10 minutos antes, no horário programado, perto do fim e se o tempo for excedido, sempre na frente das outras janelas e com som.",
                Alvo = AgoraServidor().AddMinutes(10), Base = AgoraServidor(),
                RotuloAntes = "para o início da sua pausa (exemplo)",
            }.Botao("ok", BotaoCiente).Botao("abrir", "Abrir o LigaZap"));
        }

        void MostrarSituacao()
        {
            string ultima = ultimaRespostaUtc == DateTime.MinValue ? "ainda não respondeu" : ultimaRespostaUtc.ToLocalTime().ToString("dd/MM HH:mm:ss");
            string pausa = estado == null ? "—" : estado.EmPausa ? (estado.Motivo + (estado.LimiteMin.HasValue ? " (limite " + estado.LimiteMin.Value + " min)" : "")) : "não";
            Programa.Aviso(
                "Operador: " + (estado != null && estado.Operador != null ? estado.Operador : cfg.Operador) + "\n" +
                "Empresa: " + (estado != null && estado.Empresa != null ? estado.Empresa : cfg.Empresa) + "\n" +
                "Computador: " + (estado != null && estado.Computador != null ? estado.Computador : cfg.Computador) + "\n" +
                "Última resposta do LigaZap: " + ultima + "\n" +
                "Em pausa: " + pausa + "\n" +
                (estado != null ? "Alertas de pausa: " + (estado.AlertasAtivos ? "ligados" : "desligados pela empresa (só lembretes)") + "\n" +
                                  "Pausa pelo LigaZap: " + (estado.PausasAtivas ? "ligada" : "desligada pela empresa") + "\n" : "") +
                (estado != null ? "Aviso antes da pausa: " + (estado.PreviaMin > 0 ? estado.PreviaMin + " min" : "desligado") +
                                  "; antes do fim: " + (estado.AvisoAntesMin > 0 ? estado.AvisoAntesMin + " min" : "desligado") +
                                  "; excedido: " + (estado.RepetirMin > 0 ? "repete a cada " + estado.RepetirMin + " min" : "avisa uma vez") + "\n" : "") +
                "Início com o Windows: " + (Instalacao.IniciaComWindows ? "ligado" : "desligado") + "\n" +
                "Versão: " + Programa.Versao,
                MessageBoxIcon.Information);
        }

        void Sair()
        {
            DialogResult r = MessageBox.Show(
                "Sem o alerta, você não será avisado da sua pausa (antes, no horário e ao fim do tempo previsto).\n\nFechar o alerta de pausa mesmo assim?",
                "LigaZap - Alerta de pausa", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
            if (r != DialogResult.Yes) return;
            Log.Escrever("fechado pelo operador");
            Encerrar();
        }

        void Encerrar()
        {
            relogio.Stop();
            icone.Visible = false;
            icone.Dispose();
            if (janela != null && !janela.IsDisposed) janela.Close();
            if (aviso != null && !aviso.IsDisposed) aviso.Close();
            ExitThread();
        }
    }

    // ------------------------------------------------------------------ regras dos avisos (sem tela: testável)
    enum AcaoAlerta { Nada, Inicio, AvisoFim, Estouro, AtualizarEstouro, Encerrou, Ajustada, EncerradaSupervisao }

    class Decisao
    {
        public AcaoAlerta Acao; public string Titulo, Texto;
        public DateTime? Desde, Fim;     // UTC: início e fim previsto da pausa (contagem e barra da janela)
        public Decisao(AcaoAlerta a, string t, string x) { Acao = a; Titulo = t; Texto = x; }
        public static readonly Decisao Nada = new Decisao(AcaoAlerta.Nada, null, null);
    }

    /// Anti-spam dos avisos de uma pausa:
    ///   • início: um aviso no canto da tela, só se a pausa começou há menos de 3 min;
    ///   • fim próximo: UMA janela quando faltam "aviso_antes_min" (só se o limite for maior que isso);
    ///   • excedida: janela com som no limite e de novo a cada "repetir_min" enquanto a pausa continuar;
    ///     entre uma repetição e outra, só atualiza o texto da janela aberta, sem som;
    ///   • limite mudou (supervisão estendeu ou reduziu): informa e recomeça os avisos com o novo limite;
    ///   • fim da pausa: fecha a janela (e informa, se foi a supervisão que encerrou).
    class RegrasPausa
    {
        string pausaAtual, motivoAtual;
        int? limiteAtual;
        DateTime desdeAtual;
        bool avisouFim;
        DateTime ultimoEstouroUtc = DateTime.MinValue;

        public static string Saudacao(Estado e)
        {
            return "Prezado(a) " + (e == null || string.IsNullOrEmpty(e.Operador) ? "colaborador(a)" : e.Operador) + ", ";
        }

        static string Minutos(int n) { return n + (n == 1 ? " minuto" : " minutos"); }

        public Decisao Decidir(Estado e, DateTime agoraServidor, DateTime agoraLocalUtc, string notaConexao)
        {
            if (e == null || !e.EmPausa || !e.Desde.HasValue)
            {
                if (pausaAtual == null) return Decisao.Nada;
                pausaAtual = null;
                if (e != null && e.EncerradaEm.HasValue && e.EncerradaEm.Value >= desdeAtual)
                {
                    return new Decisao(AcaoAlerta.EncerradaSupervisao, "Pausa encerrada pela supervisão",
                        Saudacao(e) + "sua pausa (" + (e.EncerradaMotivo ?? motivoAtual) + ") foi encerrada pela supervisão" +
                        (string.IsNullOrEmpty(e.EncerradaPor) ? "" : " (" + e.EncerradaPor + ")") + " às " + Hora(e.EncerradaEm.Value) +
                        ". Você está disponível para novos atendimentos no LigaZap.");
                }
                return new Decisao(AcaoAlerta.Encerrou, null, null);
            }
            string chave = e.Desde.Value.Ticks.ToString(CultureInfo.InvariantCulture);
            DateTime? fimPrevisto = e.LimiteMin.HasValue ? e.Desde.Value.AddMinutes(e.LimiteMin.Value) : (DateTime?)null;
            if (pausaAtual != chave)
            {
                pausaAtual = chave;
                motivoAtual = e.Motivo;
                desdeAtual = e.Desde.Value;
                limiteAtual = e.LimiteMin;
                avisouFim = false;
                ultimoEstouroUtc = DateTime.MinValue;
                if (agoraServidor - e.Desde.Value < TimeSpan.FromMinutes(3))
                {
                    string retorno = fimPrevisto.HasValue
                        ? "O retorno está previsto para as " + Hora(fimPrevisto.Value) + " (" + Minutos(e.LimiteMin.Value) + ")."
                        : "Esta pausa não tem limite de tempo definido.";
                    Decisao di = new Decisao(AcaoAlerta.Inicio, "Pausa iniciada: " + e.Motivo,
                        Saudacao(e) + "sua pausa (" + e.Motivo + ") foi registrada às " + Hora(e.Desde.Value) + ". " + retorno +
                        " Durante a pausa, você não receberá novos atendimentos.");
                    di.Desde = e.Desde; di.Fim = fimPrevisto;
                    return di;
                }
            }
            else if (limiteAtual != e.LimiteMin)
            {
                bool estendeu = e.LimiteMin.HasValue && (!limiteAtual.HasValue || e.LimiteMin.Value > limiteAtual.Value);
                limiteAtual = e.LimiteMin;
                avisouFim = false;
                ultimoEstouroUtc = DateTime.MinValue;
                string quem = string.IsNullOrEmpty(e.AjustadaPor) ? "a supervisão" : "a supervisão (" + e.AjustadaPor + ")";
                Decisao da = new Decisao(AcaoAlerta.Ajustada,
                    estendeu ? "Pausa estendida pela supervisão" : "Horário da pausa atualizado",
                    Saudacao(e) + quem + " ajustou sua pausa (" + e.Motivo + ")" +
                    (fimPrevisto.HasValue
                        ? " para " + Minutos(e.LimiteMin.Value) + ". O novo horário de retorno é " + Hora(fimPrevisto.Value) + "."
                        : ", que passa a não ter limite de tempo."));
                da.Desde = e.Desde; da.Fim = fimPrevisto;
                return da;
            }
            if (!fimPrevisto.HasValue) return Decisao.Nada;

            DateTime fim = fimPrevisto.Value;
            TimeSpan resta = fim - agoraServidor;
            if (!avisouFim && e.AvisoAntesMin > 0 && resta > TimeSpan.Zero && resta <= TimeSpan.FromMinutes(e.AvisoAntesMin) && e.LimiteMin.Value > e.AvisoAntesMin)
            {
                avisouFim = true;
                int min = (int)Math.Ceiling(resta.TotalMinutes);
                Decisao df = new Decisao(AcaoAlerta.AvisoFim, "Sua pausa termina em " + Minutos(min),
                    Saudacao(e) + "sua pausa (" + e.Motivo + ") se encerra às " + Hora(fim) + ". " +
                    "Pedimos que se prepare para retornar ao atendimento no horário previsto." + notaConexao);
                df.Desde = e.Desde; df.Fim = fim;
                return df;
            }
            if (resta > TimeSpan.Zero) return Decisao.Nada;

            avisouFim = true;
            int excedido = (int)Math.Floor(-resta.TotalMinutes);
            string titulo = excedido < 1 ? "Tempo de pausa encerrado" : "Pausa excedida em " + Minutos(excedido);
            string texto = Saudacao(e) + "o tempo previsto para a sua pausa (" + e.Motivo + ") encerrou-se às " + Hora(fim) + ". " +
                           "Solicitamos o retorno imediato ao LigaZap. O tempo excedente fica registrado e é acompanhado pela supervisão." + notaConexao;
            Decisao de = new Decisao(AcaoAlerta.AtualizarEstouro, titulo, texto);
            de.Desde = e.Desde; de.Fim = fim;
            if (ultimoEstouroUtc == DateTime.MinValue || (e.RepetirMin > 0 && agoraLocalUtc - ultimoEstouroUtc >= TimeSpan.FromMinutes(e.RepetirMin)))
            {
                ultimoEstouroUtc = agoraLocalUtc;
                de.Acao = AcaoAlerta.Estouro;
            }
            return de;
        }

        static string Hora(DateTime utc) { return utc.ToLocalTime().ToString("HH:mm"); }
    }

    // ------------------------------------------------------------------ visual dos alertas
    /// Cores de cada tipo de aviso: degradê do cabeçalho, cor de destaque e fundo suave.
    class Tema
    {
        public Color Inicio, Fim, Destaque, Suave;
        public string Glifo;

        public static Tema De(string tipo)
        {
            switch (tipo)
            {
                case "previa":   return Novo("#0B3B4F", "#0E7C86", "#0E7C86", "#E6F4F5", "relogio");
                case "escala":   return Novo("#0B5D57", "#14A38B", "#0F8B78", "#E7F6F2", "relogio");
                case "aviso":    return Novo("#8A3B05", "#E58A0B", "#C2650A", "#FDF3E3", "ampulheta");
                case "perigo":   return Novo("#7F1020", "#DC2F3E", "#C81E33", "#FDECEE", "alerta");
                case "sucesso":  return Novo("#0D5B3A", "#1FA968", "#15874F", "#E8F7EF", "check");
                case "lembrete": return Novo("#1D2F6F", "#3D6BE0", "#2F57C7", "#ECF1FD", "sino");
                default:         return Novo("#1F2D3D", "#4A6178", "#3B5168", "#EEF2F6", "info");
            }
        }

        static Tema Novo(string a, string b, string c, string d, string g)
        {
            return new Tema { Inicio = ColorTranslator.FromHtml(a), Fim = ColorTranslator.FromHtml(b),
                              Destaque = ColorTranslator.FromHtml(c), Suave = ColorTranslator.FromHtml(d), Glifo = g };
        }

        public static readonly Color Texto = ColorTranslator.FromHtml("#1E293B");
        public static readonly Color TextoSuave = ColorTranslator.FromHtml("#64748B");
        public static readonly Color Linha = ColorTranslator.FromHtml("#E2E8F0");
        public static readonly Color Coral = ColorTranslator.FromHtml("#F26B5B");   // cor do ícone do LigaZap

        public static Font Fonte(float tamanho, FontStyle estilo)
        {
            try { return new Font("Segoe UI", tamanho, estilo); } catch { return new Font(FontFamily.GenericSansSerif, tamanho, estilo); }
        }
        public static Font FonteNumeros(float tamanho)
        {
            try { return new Font("Segoe UI Semibold", tamanho, FontStyle.Bold); } catch { return Fonte(tamanho, FontStyle.Bold); }
        }
    }

    static class Desenho
    {
        public static GraphicsPath Arredondado(RectangleF r, float raio)
        {
            GraphicsPath p = new GraphicsPath();
            float d = Math.Min(raio * 2, Math.Min(r.Width, r.Height));
            if (d <= 0.5f) { p.AddRectangle(r); return p; }
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        public static Color Misturar(Color a, Color b, double t)
        {
            t = Math.Max(0, Math.Min(1, t));
            return Color.FromArgb((int)(a.R + (b.R - a.R) * t), (int)(a.G + (b.G - a.G) * t), (int)(a.B + (b.B - a.B) * t));
        }

        /// Selo do LigaZap: balão circular coral com a cruz branca (mesmo desenho do ícone).
        public static void Logo(Graphics g, RectangleF r)
        {
            using (SolidBrush b = new SolidBrush(Tema.Coral)) g.FillEllipse(b, r);
            float t = r.Width * 0.16f, m = r.Width * 0.27f;
            using (SolidBrush w = new SolidBrush(Color.White))
            {
                g.FillRectangle(w, r.X + r.Width / 2 - t / 2, r.Y + m, t, r.Height - 2 * m);
                g.FillRectangle(w, r.X + m, r.Y + r.Height / 2 - t / 2, r.Width - 2 * m, t);
            }
        }

        /// Ícones de traço (sem emoji): relógio, ampulheta, alerta, check, sino, info.
        public static void Glifo(Graphics g, string nome, RectangleF r, Color cor, float espessura)
        {
            using (Pen p = new Pen(cor, espessura))
            {
                p.StartCap = p.EndCap = LineCap.Round; p.LineJoin = LineJoin.Round;
                float cx = r.X + r.Width / 2, cy = r.Y + r.Height / 2, w = r.Width, h = r.Height;
                switch (nome)
                {
                    case "relogio":
                        g.DrawEllipse(p, r.X + w * 0.1f, r.Y + h * 0.1f, w * 0.8f, h * 0.8f);
                        g.DrawLine(p, cx, cy, cx, r.Y + h * 0.3f);
                        g.DrawLine(p, cx, cy, cx + w * 0.17f, cy + h * 0.1f);
                        break;
                    case "ampulheta":
                        g.DrawLine(p, r.X + w * 0.22f, r.Y + h * 0.12f, r.X + w * 0.78f, r.Y + h * 0.12f);
                        g.DrawLine(p, r.X + w * 0.22f, r.Y + h * 0.88f, r.X + w * 0.78f, r.Y + h * 0.88f);
                        g.DrawLines(p, new PointF[] {
                            new PointF(r.X + w * 0.3f, r.Y + h * 0.12f), new PointF(cx, cy), new PointF(r.X + w * 0.7f, r.Y + h * 0.88f) });
                        g.DrawLines(p, new PointF[] {
                            new PointF(r.X + w * 0.7f, r.Y + h * 0.12f), new PointF(cx, cy), new PointF(r.X + w * 0.3f, r.Y + h * 0.88f) });
                        break;
                    case "alerta":
                        g.DrawPolygon(p, new PointF[] {
                            new PointF(cx, r.Y + h * 0.1f), new PointF(r.X + w * 0.92f, r.Y + h * 0.86f), new PointF(r.X + w * 0.08f, r.Y + h * 0.86f) });
                        g.DrawLine(p, cx, r.Y + h * 0.38f, cx, r.Y + h * 0.6f);
                        g.DrawLine(p, cx, r.Y + h * 0.73f, cx, r.Y + h * 0.735f);
                        break;
                    case "check":
                        g.DrawEllipse(p, r.X + w * 0.1f, r.Y + h * 0.1f, w * 0.8f, h * 0.8f);
                        g.DrawLines(p, new PointF[] {
                            new PointF(r.X + w * 0.32f, cy), new PointF(r.X + w * 0.45f, r.Y + h * 0.63f), new PointF(r.X + w * 0.69f, r.Y + h * 0.38f) });
                        break;
                    case "sino":
                        g.DrawArc(p, r.X + w * 0.25f, r.Y + h * 0.14f, w * 0.5f, h * 0.6f, 180, 180);
                        g.DrawLine(p, r.X + w * 0.25f, r.Y + h * 0.44f, r.X + w * 0.2f, r.Y + h * 0.72f);
                        g.DrawLine(p, r.X + w * 0.75f, r.Y + h * 0.44f, r.X + w * 0.8f, r.Y + h * 0.72f);
                        g.DrawLine(p, r.X + w * 0.14f, r.Y + h * 0.72f, r.X + w * 0.86f, r.Y + h * 0.72f);
                        g.DrawArc(p, cx - w * 0.09f, r.Y + h * 0.74f, w * 0.18f, h * 0.14f, 0, 180);
                        break;
                    default:
                        g.DrawEllipse(p, r.X + w * 0.1f, r.Y + h * 0.1f, w * 0.8f, h * 0.8f);
                        g.DrawLine(p, cx, r.Y + h * 0.45f, cx, r.Y + h * 0.7f);
                        g.DrawLine(p, cx, r.Y + h * 0.31f, cx, r.Y + h * 0.315f);
                        break;
                }
            }
        }

        public static string Duracao(TimeSpan t)
        {
            if (t < TimeSpan.Zero) t = TimeSpan.Zero;
            int s = (int)Math.Floor(t.TotalSeconds);
            return s >= 3600
                ? (s / 3600) + ":" + (s / 60 % 60).ToString("00") + ":" + (s % 60).ToString("00")
                : (s / 60).ToString("00") + ":" + (s % 60).ToString("00");
        }
    }

    static class Janelas
    {
        [DllImport("user32.dll")] static extern bool ReleaseCapture();
        [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
        [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int valor, int tamanho);

        /// Arrasta a janela sem borda pelo cabeçalho.
        public static void Arrastar(Form f)
        {
            try { ReleaseCapture(); SendMessage(f.Handle, 0xA1, (IntPtr)2, IntPtr.Zero); } catch { /* fora do Windows */ }
        }

        /// Windows 11: cantos arredondados com sombra nativa. Nos outros, recorta a janela (Region).
        public static void Arredondar(Form f, int raio)
        {
            try
            {
                int preferencia = 2; // DWMWCP_ROUND
                if (DwmSetWindowAttribute(f.Handle, 33, ref preferencia, 4) == 0) { f.Region = null; return; }
            }
            catch { /* Windows 10 ou anterior, ou fora do Windows */ }
            using (GraphicsPath p = Desenho.Arredondado(new RectangleF(0, 0, f.Width, f.Height), raio)) f.Region = new Region(p);
        }

        // Um som para cada tipo (os mesmos do site, em som/): pausa = sino; lembrete = marimba; aviso = bipes firmes
        static readonly Dictionary<string, SoundPlayer> sons = new Dictionary<string, SoundPlayer>();
        public static string SomDoTipo(string tipo)
        {
            if (tipo == "previa" || tipo == "escala") return "pausa";
            if (tipo == "lembrete") return "lembrete";
            return "aviso";
        }
        public static void Tocar(string som, int vezes)
        {
            try
            {
                SoundPlayer p;
                if (!sons.TryGetValue(som, out p))
                {
                    Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream(som + ".wav");
                    if (s != null) { p = new SoundPlayer(s); p.Load(); }
                    sons[som] = p;
                }
                if (p == null) { SystemSounds.Exclamation.Play(); return; }
                if (vezes <= 1) { p.Play(); return; }
                ThreadPool.QueueUserWorkItem(delegate
                {
                    for (int i = 0; i < vezes; i++) { try { p.PlaySync(); } catch { } Thread.Sleep(250); }
                });
            }
            catch { SystemSounds.Exclamation.Play(); }
        }
    }

    /// Botão chapado e arredondado (principal = cor do aviso; secundário = contorno).
    class BotaoPlano : Control
    {
        public bool Principal;
        public Color Cor = Color.Teal;
        bool sobre, pressionado;

        public BotaoPlano()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint |
                     ControlStyles.ResizeRedraw | ControlStyles.SupportsTransparentBackColor | ControlStyles.Selectable, true);
            Cursor = Cursors.Hand;
            Font = Tema.Fonte(10f, FontStyle.Bold);
            Height = 40;
            TabStop = true;
        }

        public int LarguraIdeal() { return TextRenderer.MeasureText(Text, Font).Width + 40; }

        protected override void OnMouseEnter(EventArgs e) { sobre = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { sobre = false; pressionado = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnMouseDown(MouseEventArgs e) { pressionado = true; Invalidate(); base.OnMouseDown(e); }
        protected override void OnMouseUp(MouseEventArgs e) { pressionado = false; Invalidate(); base.OnMouseUp(e); }
        protected override void OnEnabledChanged(EventArgs e) { Invalidate(); base.OnEnabledChanged(e); }
        protected override void OnGotFocus(EventArgs e) { Invalidate(); base.OnGotFocus(e); }
        protected override void OnLostFocus(EventArgs e) { Invalidate(); base.OnLostFocus(e); }
        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Space || e.KeyCode == Keys.Enter) { OnClick(EventArgs.Empty); e.Handled = true; }
            base.OnKeyDown(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Parent != null ? Parent.BackColor : Color.White);
            RectangleF r = new RectangleF(0.5f, 0.5f, Width - 1.5f, Height - 1.5f);
            Color fundo, borda, texto;
            if (Principal)
            {
                fundo = pressionado ? Desenho.Misturar(Cor, Color.Black, 0.18) : sobre ? Desenho.Misturar(Cor, Color.Black, 0.08) : Cor;
                borda = fundo; texto = Color.White;
            }
            else
            {
                fundo = pressionado ? ColorTranslator.FromHtml("#E2E8F0") : sobre ? ColorTranslator.FromHtml("#F1F5F9") : Color.White;
                borda = ColorTranslator.FromHtml("#CBD5E1"); texto = Tema.Texto;
            }
            if (!Enabled) { fundo = Desenho.Misturar(fundo, Color.White, 0.45); texto = Desenho.Misturar(texto, Color.White, 0.4); }
            using (GraphicsPath p = Desenho.Arredondado(r, 9))
            {
                using (SolidBrush b = new SolidBrush(fundo)) g.FillPath(b, p);
                using (Pen pen = new Pen(borda, 1f)) g.DrawPath(pen, p);
            }
            if (Focused && ShowFocusCues)
                using (GraphicsPath p = Desenho.Arredondado(new RectangleF(3, 3, Width - 7, Height - 7), 7))
                using (Pen pen = new Pen(Principal ? Color.FromArgb(170, Color.White) : Cor, 1f) { DashStyle = DashStyle.Dot }) g.DrawPath(pen, p);
            TextRenderer.DrawText(g, Text, Font, new Rectangle(0, 0, Width, Height), texto,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
        }
    }

    // ------------------------------------------------------------------ janela de alerta (na frente de tudo)
    /// Janela sem borda, arredondada, com cabeçalho em degradê da cor do aviso, contagem ao vivo e barra de progresso.
    /// Avisos de pausa excedida pulsam a borda; todos tocam o som do LigaZap e piscam na barra de tarefas.
    class JanelaAlerta : Form
    {
        [StructLayout(LayoutKind.Sequential)]
        struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
        [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FLASHWINFO pwfi);

        const int Largura = 620, Cabecalho = 118, Margem = 30;
        public string Categoria;
        public Action<string, string> AoAcao;      // (botão, escala_id)
        public bool SemAnimacao { get; set; }       // capturas de tela e testes

        readonly Func<DateTime> agoraServidor;
        readonly System.Windows.Forms.Timer tique;
        readonly List<BotaoPlano> botoes = new List<BotaoPlano>();
        readonly Font fSelo = Tema.Fonte(8.5f, FontStyle.Bold), fTitulo = Tema.Fonte(17f, FontStyle.Bold),
                      fTexto = Tema.Fonte(10.5f, FontStyle.Regular), fNumero = Tema.FonteNumeros(26f),
                      fRotulo = Tema.Fonte(9.5f, FontStyle.Regular), fRodape = Tema.Fonte(8.5f, FontStyle.Regular);
        Apresentacao ap = new Apresentacao();
        Tema tema = Tema.De("info");
        string ocupado;
        int fase, quadros;
        Rectangle rTexto, rContagem, rFechar;
        bool sobreFechar, mostradaUmaVez;

        public JanelaAlerta(Func<DateTime> agora)
        {
            agoraServidor = agora;
            Text = "LigaZap - Alerta de pausa";
            Icon = Programa.Icone();
            FormBorderStyle = FormBorderStyle.None;
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            KeyPreview = true;
            DoubleBuffered = true;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            ClientSize = new Size(Largura, 360);

            tique = new System.Windows.Forms.Timer();
            tique.Interval = 40;
            tique.Tick += delegate { Animar(); };
        }

        protected override CreateParams CreateParams
        {
            get { CreateParams cp = base.CreateParams; cp.ClassStyle |= 0x20000; return cp; } // CS_DROPSHADOW
        }

        public void Mostrar(Apresentacao a, bool chamarAtencao)
        {
            ap = a;
            tema = Tema.De(a.Tipo);
            ocupado = null;
            Montar();
            if (!chamarAtencao) { Invalidate(); return; }
            if (!SemAnimacao) Opacity = 0;
            fase = 0; quadros = 0;
            Trazer();
            tique.Start();
            Janelas.Tocar(Janelas.SomDoTipo(a.Tipo), a.Tipo == "perigo" ? 2 : 1);
        }

        public void AtualizarTexto(string titulo, string texto)
        {
            ap.Titulo = titulo; ap.Texto = texto;
            Montar();
            Invalidate();
        }

        /// Enquanto o botão "Iniciar pausa agora"/"Adiar" conversa com o LigaZap.
        public void Ocupado(bool sim, string texto)
        {
            ocupado = sim ? texto : null;
            foreach (BotaoPlano b in botoes) b.Enabled = !sim;
            Invalidate();
        }

        void Montar()
        {
            foreach (BotaoPlano b in botoes) { Controls.Remove(b); b.Dispose(); }
            botoes.Clear();
            int largTexto = Largura - 2 * Margem;
            int hTexto = TextRenderer.MeasureText(ap.Texto ?? "", fTexto, new Size(largTexto, 1000), TextFormatFlags.WordBreak).Height;
            int y = Cabecalho + 22;
            rTexto = new Rectangle(Margem, y, largTexto, hTexto);
            y += hTexto + 18;
            if (ap.Alvo.HasValue) { rContagem = new Rectangle(Margem, y, largTexto, 78); y += 78 + 20; }
            else rContagem = Rectangle.Empty;
            y += 6; // linha divisória
            int hBotoes = 40, x = Largura - Margem;
            for (int i = ap.Botoes.Count - 1; i >= 0; i--)
            {
                string[] def = ap.Botoes[i];
                BotaoPlano b = new BotaoPlano();
                b.Text = def[1];
                b.Principal = i == 0;
                b.Cor = tema.Destaque;
                b.Width = Math.Max(112, b.LarguraIdeal());
                x -= b.Width;
                b.Location = new Point(x, y + 14);
                x -= 10;
                string id = def[0], esc = ap.EscalaId;
                b.Click += delegate
                {
                    if (id == "ok") { Close(); return; }
                    if (AoAcao != null) AoAcao(id, esc); else Close();
                };
                botoes.Add(b);
                Controls.Add(b);
            }
            botoes.Reverse();
            if (botoes.Count > 0) AcceptButtonPrincipal(botoes[0]);
            ClientSize = new Size(Largura, y + 14 + hBotoes + 22);
            rFechar = new Rectangle(Largura - 46, 14, 30, 30);
            if (IsHandleCreated) Janelas.Arredondar(this, 16);
            if (Visible && !mostradaUmaVez) CenterToScreen();
        }

        void AcceptButtonPrincipal(BotaoPlano b) { b.TabIndex = 0; ActiveControl = b; }

        public void Trazer()
        {
            if (!Visible) { Show(); mostradaUmaVez = true; }
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            TopMost = false; TopMost = true; // reforça o "sempre na frente"
            BringToFront();
            Activate();
            try
            {
                FLASHWINFO f = new FLASHWINFO();
                f.cbSize = (uint)Marshal.SizeOf(typeof(FLASHWINFO));
                f.hwnd = Handle; f.dwFlags = 3 | 12; // janela + barra de tarefas, até a pessoa olhar
                FlashWindowEx(ref f);
            }
            catch { /* fora do Windows (testes) */ }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Janelas.Arredondar(this, 16);
        }

        void Animar()
        {
            quadros++;
            if (Opacity < 1) Opacity = Math.Min(1, Opacity + 0.12);
            fase = (fase + 1) % 50;                          // 2 s por ciclo de pulso
            if (ap.Tipo == "perigo") Invalidate(new Rectangle(0, 0, Width, 4));
            if (quadros % 5 == 0)                            // 5 vezes por segundo: contagem e barra
            {
                if (!rContagem.IsEmpty) Invalidate(rContagem);
                if (ap.Tipo == "perigo") { Invalidate(new Rectangle(0, 0, 4, Height)); Invalidate(new Rectangle(Width - 4, 0, 4, Height)); Invalidate(new Rectangle(0, Height - 4, Width, 4)); }
            }
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape) { Close(); e.Handled = true; }
            base.OnKeyDown(e);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (rFechar.Contains(e.Location)) { Close(); return; }
            if (e.Button == MouseButtons.Left && e.Y < Cabecalho) Janelas.Arrastar(this);
            base.OnMouseDown(e);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            bool s = rFechar.Contains(e.Location);
            if (s != sobreFechar) { sobreFechar = s; Invalidate(rFechar); Cursor = s ? Cursors.Hand : Cursors.Default; }
            base.OnMouseMove(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            g.Clear(Color.White);

            // Cabeçalho em degradê, com um brilho diagonal discreto
            Rectangle rc = new Rectangle(0, 0, Width, Cabecalho);
            using (LinearGradientBrush b = new LinearGradientBrush(rc, tema.Inicio, tema.Fim, 12f)) g.FillRectangle(b, rc);
            using (SolidBrush brilho = new SolidBrush(Color.FromArgb(18, Color.White)))
            {
                g.FillEllipse(brilho, Width - 210, -120, 300, 240);
                g.FillEllipse(brilho, Width - 120, 30, 200, 160);
            }

            // Ícone do aviso num círculo branco
            RectangleF ri = new RectangleF(Margem, 30, 58, 58);
            using (SolidBrush b = new SolidBrush(Color.FromArgb(40, Color.Black))) g.FillEllipse(b, ri.X + 1, ri.Y + 3, ri.Width, ri.Height);
            using (SolidBrush b = new SolidBrush(Color.White)) g.FillEllipse(b, ri);
            Desenho.Glifo(g, tema.Glifo, new RectangleF(ri.X + 14, ri.Y + 14, 30, 30), tema.Destaque, 2.6f);

            // Marca + selo do tipo
            float xt = ri.Right + 18;
            Desenho.Logo(g, new RectangleF(xt, 30, 14, 14));
            TextRenderer.DrawText(g, "LIGAZAP  ·  " + (ap.Selo ?? "ALERTA"), fSelo, new Point((int)xt + 18, 29), Color.FromArgb(225, Color.White),
                TextFormatFlags.NoPadding);
            TextRenderer.DrawText(g, ap.Titulo ?? "", fTitulo, new Rectangle((int)xt - 2, 48, Width - (int)xt - 56, 60), Color.White,
                TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding);

            // Fechar (×)
            if (sobreFechar) using (SolidBrush b = new SolidBrush(Color.FromArgb(45, Color.White))) g.FillEllipse(b, rFechar);
            using (Pen p = new Pen(Color.FromArgb(230, Color.White), 2f))
            {
                int c = 10;
                g.DrawLine(p, rFechar.X + c, rFechar.Y + c, rFechar.Right - c, rFechar.Bottom - c);
                g.DrawLine(p, rFechar.Right - c, rFechar.Y + c, rFechar.X + c, rFechar.Bottom - c);
            }

            // Mensagem formal
            TextRenderer.DrawText(g, ap.Texto ?? "", fTexto, rTexto, Tema.Texto, TextFormatFlags.WordBreak | TextFormatFlags.NoPadding);

            if (!rContagem.IsEmpty) DesenharContagem(g);

            // Rodapé: linha, situação à esquerda, botões à direita
            int yLinha = (botoes.Count > 0 ? botoes[0].Top : Height - 54) - 14;
            using (Pen p = new Pen(Tema.Linha)) g.DrawLine(p, Margem, yLinha, Width - Margem, yLinha);
            string rodape = ocupado ?? "Mantido sempre à frente das outras janelas";
            int largRodape = (botoes.Count > 0 ? botoes[0].Left : Width - Margem) - Margem - 14;
            if (largRodape >= 150 || (ocupado != null && largRodape >= 60))
                TextRenderer.DrawText(g, rodape, fRodape, new Rectangle(Margem, yLinha + 14, largRodape, 40),
                    ocupado != null ? tema.Destaque : Tema.TextoSuave, TextFormatFlags.VerticalCenter | TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis);

            // Borda (pulsa nos avisos de pausa excedida)
            Color borda = Tema.Linha;
            float esp = 1f;
            if (ap.Tipo == "perigo")
            {
                double t = (Math.Sin(fase / 50.0 * 2 * Math.PI) + 1) / 2;
                borda = Desenho.Misturar(tema.Destaque, Desenho.Misturar(tema.Destaque, Color.White, 0.65), t);
                esp = 4f;
            }
            using (Pen p = new Pen(borda, esp))
            using (GraphicsPath gp = Desenho.Arredondado(new RectangleF(esp / 2, esp / 2, Width - esp, Height - esp), 16))
                g.DrawPath(p, gp);
        }

        void DesenharContagem(Graphics g)
        {
            DateTime agora = agoraServidor();
            TimeSpan resta = ap.Alvo.Value - agora;
            bool depois = resta <= TimeSpan.Zero;
            Color cor = tema.Destaque;
            RectangleF r = rContagem;
            using (GraphicsPath p = Desenho.Arredondado(r, 12))
            {
                using (SolidBrush b = new SolidBrush(tema.Suave)) g.FillPath(b, p);
                using (Pen pen = new Pen(Color.FromArgb(40, tema.Destaque))) g.DrawPath(pen, p);
            }
            string numero = depois ? (ap.ContaExcedido || ap.RotuloDepois != null ? "+" + Desenho.Duracao(-resta) : "00:00") : Desenho.Duracao(resta);
            string rotulo = depois ? (ap.RotuloDepois ?? "horário atingido") : (ap.RotuloAntes ?? "restantes");
            Size tn = TextRenderer.MeasureText(numero, fNumero);
            TextRenderer.DrawText(g, numero, fNumero, new Point((int)r.X + 18, (int)(r.Y + (r.Height - tn.Height) / 2)), cor, TextFormatFlags.NoPadding);
            int xr = (int)r.X + 18 + Math.Max(tn.Width, 120) + 20;
            int lr = (int)r.Right - 20 - xr;
            string horario = (ap.Tipo == "aviso" || ap.Tipo == "perigo" ? "Retorno previsto às " : ap.Tipo == "escala" ? "Programada para as " : "Início previsto às ")
                             + ap.Alvo.Value.ToLocalTime().ToString("HH:mm");
            TextRenderer.DrawText(g, rotulo, fRotulo, new Rectangle(xr, (int)r.Y + 14, lr, 20), Tema.Texto, TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding);
            TextRenderer.DrawText(g, horario, fRodape, new Rectangle(xr, (int)r.Y + 34, lr, 18), Tema.TextoSuave, TextFormatFlags.NoPadding);

            // Barra: quanto do tempo já passou (cheia e na cor forte quando excede)
            double frac = 1;
            if (ap.Base.HasValue && ap.Alvo.Value > ap.Base.Value)
                frac = (agora - ap.Base.Value).TotalSeconds / (ap.Alvo.Value - ap.Base.Value).TotalSeconds;
            frac = Math.Max(0, Math.Min(1, frac));
            RectangleF trilho = new RectangleF(xr, r.Y + 56, lr, 7);
            using (GraphicsPath p = Desenho.Arredondado(trilho, 3.5f))
            using (SolidBrush b = new SolidBrush(Color.FromArgb(38, tema.Destaque))) g.FillPath(b, p);
            if (frac > 0.01)
            {
                RectangleF cheio = new RectangleF(trilho.X, trilho.Y, (float)(trilho.Width * frac), trilho.Height);
                using (GraphicsPath p = Desenho.Arredondado(cheio, 3.5f))
                using (LinearGradientBrush b = new LinearGradientBrush(new RectangleF(trilho.X - 1, trilho.Y, trilho.Width + 2, trilho.Height), tema.Fim, tema.Destaque, 0f))
                    g.FillPath(b, p);
            }
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            tique.Stop();
            base.OnFormClosed(e);
        }
    }

    // ------------------------------------------------------------------ aviso discreto no canto da tela
    /// Para informações que não exigem ação (pausa registrada, ajuste da supervisão, resultado de um botão):
    /// aparece no canto inferior direito sem roubar o foco e some sozinho em 14 s (para enquanto o mouse está em cima).
    class JanelaAviso : Form
    {
        const int Largura = 430;
        public Action AoClicar;
        public bool SemAnimacao { get; set; }
        readonly System.Windows.Forms.Timer tique;
        readonly Font fSelo = Tema.Fonte(8f, FontStyle.Bold), fTitulo = Tema.Fonte(12f, FontStyle.Bold), fTexto = Tema.Fonte(9.5f, FontStyle.Regular);
        Apresentacao ap = new Apresentacao();
        Tema tema = Tema.De("info");
        int restante;
        Rectangle rFechar, rTexto;

        public JanelaAviso()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.White;
            DoubleBuffered = true;
            Cursor = Cursors.Hand;
            tique = new System.Windows.Forms.Timer();
            tique.Interval = 40;
            tique.Tick += delegate
            {
                if (Opacity < 1) Opacity = Math.Min(1, Opacity + 0.1);
                if (ClientRectangle.Contains(PointToClient(MousePosition))) return;
                restante -= tique.Interval;
                if (restante <= 0) { tique.Stop(); Close(); }
                else if (restante % 200 < tique.Interval) Invalidate(new Rectangle(0, Height - 4, Width, 4));
            };
        }

        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ClassStyle |= 0x20000;                 // sombra
                cp.ExStyle |= 0x80 | 0x8;                 // fora do Alt+Tab, sempre na frente
                return cp;
            }
        }

        public void Mostrar(Apresentacao a)
        {
            ap = a;
            tema = Tema.De(a.Tipo);
            int largTexto = Largura - 84 - 22;
            int h = TextRenderer.MeasureText(a.Texto ?? "", fTexto, new Size(largTexto, 600), TextFormatFlags.WordBreak).Height;
            rTexto = new Rectangle(84, 62, largTexto, h);
            ClientSize = new Size(Largura, Math.Max(112, 62 + h + 22));
            rFechar = new Rectangle(Largura - 34, 10, 24, 24);
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(area.Right - Width - 18, area.Bottom - Height - 18);
            restante = 14000;
            if (!SemAnimacao && !Visible) Opacity = 0;
            if (!Visible) Show();
            Janelas.Arredondar(this, 14);
            Invalidate();
            tique.Start();
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (!rFechar.Contains(e.Location) && AoClicar != null) AoClicar();
            Close();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.White);
            using (LinearGradientBrush b = new LinearGradientBrush(new Rectangle(0, 0, 6, Height), tema.Fim, tema.Inicio, 90f))
                g.FillRectangle(b, 0, 0, 6, Height);
            RectangleF ri = new RectangleF(24, 22, 44, 44);
            using (SolidBrush b = new SolidBrush(tema.Suave)) g.FillEllipse(b, ri);
            Desenho.Glifo(g, tema.Glifo, new RectangleF(ri.X + 10, ri.Y + 10, 24, 24), tema.Destaque, 2.2f);
            Desenho.Logo(g, new RectangleF(84, 19, 11, 11));
            TextRenderer.DrawText(g, "LIGAZAP  ·  " + (ap.Selo ?? "AVISO"), fSelo, new Point(99, 17), tema.Destaque, TextFormatFlags.NoPadding);
            TextRenderer.DrawText(g, ap.Titulo ?? "", fTitulo, new Rectangle(83, 34, Width - 83 - 40, 24), Tema.Texto,
                TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding);
            TextRenderer.DrawText(g, ap.Texto ?? "", fTexto, rTexto, Tema.TextoSuave, TextFormatFlags.WordBreak | TextFormatFlags.NoPadding);
            using (Pen p = new Pen(Tema.TextoSuave, 1.6f))
            {
                int c = 7;
                g.DrawLine(p, rFechar.X + c, rFechar.Y + c, rFechar.Right - c, rFechar.Bottom - c);
                g.DrawLine(p, rFechar.Right - c, rFechar.Y + c, rFechar.X + c, rFechar.Bottom - c);
            }
            // Tempo até sumir
            float frac = Math.Max(0, restante / 14000f);
            using (SolidBrush b = new SolidBrush(Color.FromArgb(70, tema.Destaque))) g.FillRectangle(b, 6, Height - 3, (Width - 6) * frac, 3);
            using (Pen p = new Pen(Tema.Linha))
            using (GraphicsPath gp = Desenho.Arredondado(new RectangleF(0.5f, 0.5f, Width - 1, Height - 1), 14)) g.DrawPath(p, gp);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            tique.Stop();
            base.OnFormClosed(e);
        }
    }

    // ------------------------------------------------------------------ diário local (sem token nem dados de paciente)
    static class Log
    {
        static readonly object trava = new object();
        public static void Escrever(string texto)
        {
            try
            {
                lock (trava)
                {
                    string pasta = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LigaZap");
                    Directory.CreateDirectory(pasta);
                    string arq = Path.Combine(pasta, "alerta-pausa.log");
                    if (File.Exists(arq) && new FileInfo(arq).Length > 200 * 1024) File.Delete(arq);
                    File.AppendAllText(arq, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + texto + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch { /* o diário nunca derruba o alerta */ }
        }
    }
}
