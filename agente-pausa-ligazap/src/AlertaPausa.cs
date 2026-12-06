// LigaZap-Alerta-Pausa.exe: alerta de pausa do LigaZap no computador do operador.
//
// Roda na bandeja do Windows (perto do relógio) e consulta o LigaZap a cada 20 s. Quando a pausa está
// perto do fim ou passa do limite, abre uma janela POR CIMA DE TUDO, com som próprio, sem depender do
// navegador (aba minimizada, navegador fechado ou notificações do navegador bloqueadas).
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
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace LigaZap
{
    static class Programa
    {
        public const string Versao = "1.0.0";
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
                string erroImportar;
                bool importou = Config.ImportarSeHouver(args, out erroImportar);
                if (erroImportar != null) Aviso(erroImportar, MessageBoxIcon.Warning);

                if (!primeiro)
                {
                    Aviso(importou
                        ? "Configuração atualizada. O alerta de pausa que já está aberto passa a usá-la em até 1 minuto."
                        : "O alerta de pausa do LigaZap já está aberto: procure o ícone perto do relógio do Windows.",
                        MessageBoxIcon.Information);
                    return;
                }

                Config cfg = Config.Carregar();
                if (cfg == null)
                {
                    cfg = Config.PedirArquivo(null);
                    if (cfg == null) return;
                }
                Instalacao.Garantir();
                Log.Escrever("início da versão " + Versao);
                Application.Run(new Agente(cfg));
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
                erro = "A configuração está incompleta. Gere uma nova no LigaZap: menu do atendente → Alerta de pausa no computador.";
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
                    "Ele é gerado no LigaZap: menu do atendente → Alerta de pausa no computador → Gerar configuração. " +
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

        /// Copia o executável para %LOCALAPPDATA%\LigaZap (assim ele não some se o operador limpar a pasta Downloads)
        /// e liga o início automático com o Windows na primeira vez.
        public static void Garantir()
        {
            try
            {
                string atual = Application.ExecutablePath;
                if (!string.Equals(Path.GetFullPath(atual), Path.GetFullPath(Destino), StringComparison.OrdinalIgnoreCase))
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(Destino));
                    File.Copy(atual, Destino, true);
                }
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(ChaveRun, true))
                {
                    if (k != null && k.GetValue(NomeRun) == null && !File.Exists(Path.Combine(Config.Pasta, "sem-inicio-automatico")))
                        k.SetValue(NomeRun, "\"" + Destino + "\"");
                }
            }
            catch (Exception e) { Log.Escrever("instalação: " + e.Message); }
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

    // ------------------------------------------------------------------ estado vindo do LigaZap
    class AlertaHorario { public string Chave, Titulo, Corpo, Tag; }

    class Estado
    {
        public bool EmPausa;
        public string Motivo, Operador, Empresa, Computador;
        public DateTime? Desde;          // UTC
        public int? LimiteMin;
        public int AvisoAntesMin = 5, RepetirMin = 2;
        public TimeSpan Diferenca;       // relógio do servidor - relógio deste computador
        public List<AlertaHorario> Alertas = new List<AlertaHorario>();

        public static Estado DeJson(string texto, DateTime recebidoUtc)
        {
            Dictionary<string, object> d = new JavaScriptSerializer().DeserializeObject(texto) as Dictionary<string, object>;
            if (d == null) throw new FormatException("resposta inesperada do LigaZap");
            Estado e = new Estado();
            e.EmPausa = Json.Bool(d, "em_pausa");
            e.Motivo = Json.Str(d, "pausa_motivo") ?? "Pausa";
            e.Operador = Json.Str(d, "operador");
            e.Empresa = Json.Str(d, "empresa");
            e.Computador = Json.Str(d, "computador");
            e.Desde = Json.Data(d, "pausa_desde");
            e.LimiteMin = Json.Int(d, "pausa_limite_min");
            int? aviso = Json.Int(d, "aviso_antes_min"), repetir = Json.Int(d, "repetir_min");
            if (aviso.HasValue) e.AvisoAntesMin = Math.Max(1, Math.Min(30, aviso.Value));
            if (repetir.HasValue) e.RepetirMin = Math.Max(1, Math.Min(15, repetir.Value));
            DateTime? agora = Json.Data(d, "agora");
            e.Diferenca = agora.HasValue ? agora.Value - recebidoUtc : TimeSpan.Zero;
            object lista;
            if (d.TryGetValue("alertas", out lista) && lista is object[])
            {
                foreach (object o in (object[])lista)
                {
                    Dictionary<string, object> a = o as Dictionary<string, object>;
                    if (a == null || Json.Str(a, "chave") == null) continue;
                    AlertaHorario h = new AlertaHorario();
                    h.Chave = Json.Str(a, "chave"); h.Titulo = Json.Str(a, "titulo") ?? "LigaZap";
                    h.Corpo = Json.Str(a, "corpo") ?? ""; h.Tag = Json.Str(a, "tag") ?? "";
                    e.Alertas.Add(h);
                }
            }
            return e;
        }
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

        readonly RegrasPausa regras = new RegrasPausa();      // anti-spam: cada aviso tem a sua hora
        readonly HashSet<string> mostrados = new HashSet<string>();
        JanelaAlerta janela;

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
            menu.Items.Add("Testar o alerta", null, delegate
            {
                Mostrar("teste", "aviso", "Teste do alerta de pausa",
                    "É assim que o aviso aparece quando a pausa estiver acabando ou passar do limite. Ele fica na frente das outras janelas e toca o som do LigaZap.");
            });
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
            icone.BalloonTipClicked += delegate { Programa.AbrirPainel(cfg.Painel); };
            AtualizarCabecalho();
            Dica("LigaZap: conectando...");
            icone.ShowBalloonTip(6000, "Alerta de pausa do LigaZap ligado",
                "Ele fica aqui, perto do relógio, e avisa quando a sua pausa estiver acabando ou passar do limite.", ToolTipIcon.Info);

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
        void Tique()
        {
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
            Avaliar();
        }

        void Consultar()
        {
            consultando = true;
            string api = cfg.Api, token = cfg.Token;
            ThreadPool.QueueUserWorkItem(delegate
            {
                int status = 0; string corpo = null; string erro = null;
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(api);
                    req.Method = "GET";
                    req.Timeout = 15000;
                    req.ReadWriteTimeout = 15000;
                    req.AllowAutoRedirect = false; // o token nunca segue para outro endereço
                    req.UserAgent = "LigaZap-Alerta-Pausa/" + Programa.Versao;
                    req.Accept = "application/json";
                    req.Headers["Authorization"] = "Bearer " + token;
                    req.Headers["X-LigaZap-Agente"] = Programa.Versao;
                    if (req.Proxy != null) req.Proxy.Credentials = CredentialCache.DefaultCredentials; // proxy da rede do hospital
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        status = (int)resp.StatusCode; corpo = sr.ReadToEnd();
                    }
                }
                catch (WebException we)
                {
                    HttpWebResponse r = we.Response as HttpWebResponse;
                    if (r != null) { status = (int)r.StatusCode; r.Close(); }
                    erro = we.Message;
                }
                catch (Exception e) { erro = e.Message; }
                DateTime recebido = DateTime.UtcNow;
                try { ui.BeginInvoke((MethodInvoker)delegate { AoResponder(status, corpo, erro, recebido); }); }
                catch { consultando = false; }
            });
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
                    Dica(estado.EmPausa ? "LigaZap: em pausa (" + estado.Motivo + ")" : "LigaZap: alerta de pausa ligado");
                    foreach (AlertaHorario a in estado.Alertas)
                    {
                        if (mostrados.Contains(a.Chave)) continue;
                        mostrados.Add(a.Chave);
                        Mostrar(a.Tag == "lembrete" ? "lembrete" : "escala", "aviso", a.Titulo, a.Corpo);
                    }
                    if (mostrados.Count > 500) mostrados.Clear();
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
                    Mostrar("config", "perigo", "Alerta de pausa desligado",
                        "O LigaZap recusou a configuração deste computador (desligada no painel, vencida ou acesso desativado). " +
                        "Gere uma nova no LigaZap: menu do atendente → Alerta de pausa no computador, e abra o alerta de novo.");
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

        void Avaliar()
        {
            Decisao d = regras.Decidir(estado, AgoraServidor(), DateTime.UtcNow, SemConexaoTexto());
            switch (d.Acao)
            {
                case AcaoAlerta.Encerrou:
                    if (janela != null && !janela.IsDisposed && janela.Categoria == "pausa") janela.Close();
                    break;
                case AcaoAlerta.Inicio:
                    icone.ShowBalloonTip(8000, d.Titulo, d.Texto, ToolTipIcon.Info);
                    break;
                case AcaoAlerta.AvisoFim:
                    Mostrar("pausa", "aviso", d.Titulo, d.Texto);
                    break;
                case AcaoAlerta.Estouro:
                    Mostrar("pausa", "perigo", d.Titulo, d.Texto);          // abre (ou traz de volta) com som
                    Dica("LigaZap: " + d.Titulo.ToLowerInvariant());
                    break;
                case AcaoAlerta.AtualizarEstouro:
                    if (janela != null && !janela.IsDisposed && janela.Categoria == "pausa")
                        janela.Atualizar("perigo", d.Titulo, d.Texto, false); // só o contador, sem som
                    Dica("LigaZap: " + d.Titulo.ToLowerInvariant());
                    break;
            }
        }

        string SemConexaoTexto()
        {
            if (ultimaRespostaUtc == DateTime.MinValue || DateTime.UtcNow - ultimaRespostaUtc < TimeSpan.FromMinutes(2)) return "";
            return "\n\nSem conexão com o LigaZap desde " + ultimaRespostaUtc.ToLocalTime().ToString("HH:mm") +
                   ": o tempo continua sendo contado neste computador. Se você já voltou da pausa, ignore.";
        }

        void Mostrar(string categoria, string tipo, string titulo, string texto)
        {
            if (janela == null || janela.IsDisposed)
            {
                janela = new JanelaAlerta(cfg.Painel);
            }
            janela.Categoria = categoria;
            janela.Atualizar(tipo, titulo, texto, true);
            janela.Trazer();
            Log.Escrever("alerta: " + titulo);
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
                (estado != null ? "Aviso " + estado.AvisoAntesMin + " min antes do fim; estouro repetido a cada " + estado.RepetirMin + " min\n" : "") +
                "Início com o Windows: " + (Instalacao.IniciaComWindows ? "ligado" : "desligado") + "\n" +
                "Versão: " + Programa.Versao,
                MessageBoxIcon.Information);
        }

        void Sair()
        {
            DialogResult r = MessageBox.Show(
                "Sem o alerta, você não será avisado do fim da pausa com o LigaZap fechado ou minimizado.\n\nFechar o alerta de pausa mesmo assim?",
                "LigaZap - Alerta de pausa", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
            if (r != DialogResult.Yes) return;
            Log.Escrever("fechado pelo operador");
            relogio.Stop();
            icone.Visible = false;
            icone.Dispose();
            if (janela != null && !janela.IsDisposed) janela.Close();
            ExitThread();
        }
    }

    // ------------------------------------------------------------------ regras dos avisos (sem tela: testável)
    enum AcaoAlerta { Nada, Inicio, AvisoFim, Estouro, AtualizarEstouro, Encerrou }

    class Decisao
    {
        public AcaoAlerta Acao; public string Titulo, Texto;
        public Decisao(AcaoAlerta a, string t, string x) { Acao = a; Titulo = t; Texto = x; }
        public static readonly Decisao Nada = new Decisao(AcaoAlerta.Nada, null, null);
    }

    /// Anti-spam dos avisos de uma pausa:
    ///   • início: um balão, só se a pausa começou há menos de 3 min;
    ///   • fim próximo: UMA janela quando faltam "aviso_antes_min" (só se o limite for maior que isso);
    ///   • estouro: janela com som no limite e de novo a cada "repetir_min" enquanto a pausa continuar;
    ///     entre uma repetição e outra, só atualiza o contador da janela aberta, sem som;
    ///   • fim da pausa (ou outra pausa): zera tudo e fecha a janela.
    class RegrasPausa
    {
        string pausaAtual;
        bool avisouFim;
        DateTime ultimoEstouroUtc = DateTime.MinValue;

        public Decisao Decidir(Estado e, DateTime agoraServidor, DateTime agoraLocalUtc, string notaConexao)
        {
            if (e == null || !e.EmPausa || !e.Desde.HasValue)
            {
                if (pausaAtual == null) return Decisao.Nada;
                pausaAtual = null;
                return new Decisao(AcaoAlerta.Encerrou, null, null);
            }
            string chave = e.Desde.Value.Ticks.ToString(CultureInfo.InvariantCulture);
            if (pausaAtual != chave)
            {
                pausaAtual = chave;
                avisouFim = false;
                ultimoEstouroUtc = DateTime.MinValue;
                if (agoraServidor - e.Desde.Value < TimeSpan.FromMinutes(3))
                {
                    string ate = e.LimiteMin.HasValue
                        ? "Limite de " + e.LimiteMin.Value + " min (até as " + Hora(e.Desde.Value.AddMinutes(e.LimiteMin.Value)) + ")."
                        : "Sem limite de tempo.";
                    return new Decisao(AcaoAlerta.Inicio, "Pausa iniciada: " + e.Motivo, ate + " Este alerta avisa quando estiver acabando.");
                }
            }
            if (!e.LimiteMin.HasValue) return Decisao.Nada;

            DateTime fim = e.Desde.Value.AddMinutes(e.LimiteMin.Value);
            TimeSpan resta = fim - agoraServidor;
            if (!avisouFim && resta > TimeSpan.Zero && resta <= TimeSpan.FromMinutes(e.AvisoAntesMin) && e.LimiteMin.Value > e.AvisoAntesMin)
            {
                avisouFim = true;
                int min = (int)Math.Ceiling(resta.TotalMinutes);
                return new Decisao(AcaoAlerta.AvisoFim, "Sua pausa termina em " + min + " min",
                    e.Motivo + ": limite de " + e.LimiteMin.Value + " min, até as " + Hora(fim) + ". " +
                    "Termine o que está fazendo e volte ao LigaZap." + notaConexao);
            }
            if (resta > TimeSpan.Zero) return Decisao.Nada;

            avisouFim = true;
            int excedido = (int)Math.Floor(-resta.TotalMinutes);
            string titulo = excedido < 1 ? "Sua pausa acabou" : "Pausa excedida há " + excedido + " min";
            string texto = e.Motivo + ": o limite de " + e.LimiteMin.Value + " min acabou às " + Hora(fim) + ". " +
                           "Volte ao LigaZap e fique disponível. A supervisão vê as pausas que passam do tempo." + notaConexao;
            if (ultimoEstouroUtc == DateTime.MinValue || agoraLocalUtc - ultimoEstouroUtc >= TimeSpan.FromMinutes(e.RepetirMin))
            {
                ultimoEstouroUtc = agoraLocalUtc;
                return new Decisao(AcaoAlerta.Estouro, titulo, texto);
            }
            return new Decisao(AcaoAlerta.AtualizarEstouro, titulo, texto);
        }

        static string Hora(DateTime utc) { return utc.ToLocalTime().ToString("HH:mm"); }
    }

    // ------------------------------------------------------------------ janela de alerta (na frente de tudo)
    class JanelaAlerta : Form
    {
        [StructLayout(LayoutKind.Sequential)]
        struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
        [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FLASHWINFO pwfi);

        public string Categoria;
        readonly Label lblTitulo, lblTexto;
        readonly Panel faixa;
        readonly System.Windows.Forms.Timer pisca;
        int piscadas;
        Color corForte, corClara;
        static SoundPlayer som;

        public JanelaAlerta(string painel)
        {
            Text = "LigaZap - Alerta de pausa";
            Icon = Programa.Icone();
            TopMost = true;
            ShowInTaskbar = true;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false; MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(560, 270);
            BackColor = Color.White;
            Font = new Font("Segoe UI", 10f);

            faixa = new Panel(); faixa.Dock = DockStyle.Left; faixa.Width = 14;
            lblTitulo = new Label();
            lblTitulo.Font = new Font("Segoe UI", 17f, FontStyle.Bold);
            lblTitulo.SetBounds(34, 22, 506, 64);
            lblTexto = new Label();
            lblTexto.Font = new Font("Segoe UI", 10.5f);
            lblTexto.SetBounds(34, 88, 506, 120);

            Button abrir = new Button();
            abrir.Text = "Abrir o LigaZap";
            abrir.SetBounds(270, 218, 150, 36);
            abrir.Click += delegate { Programa.AbrirPainel(painel); Close(); };
            Button ok = new Button();
            ok.Text = "Entendi";
            ok.SetBounds(430, 218, 110, 36);
            ok.Click += delegate { Close(); };
            Controls.Add(lblTitulo); Controls.Add(lblTexto); Controls.Add(abrir); Controls.Add(ok); Controls.Add(faixa);
            AcceptButton = abrir;
            CancelButton = ok;

            pisca = new System.Windows.Forms.Timer();
            pisca.Interval = 500;
            pisca.Tick += delegate
            {
                piscadas++;
                BackColor = piscadas % 2 == 0 ? Color.White : corClara;
                if (piscadas >= 16) { pisca.Stop(); BackColor = corClara; }
            };
        }

        public void Atualizar(string tipo, string titulo, string texto, bool chamarAtencao)
        {
            bool perigo = tipo == "perigo";
            corForte = perigo ? Color.FromArgb(220, 38, 38) : Color.FromArgb(217, 119, 6);
            corClara = perigo ? Color.FromArgb(254, 226, 226) : Color.FromArgb(254, 243, 199);
            faixa.BackColor = corForte;
            lblTitulo.ForeColor = perigo ? Color.FromArgb(153, 27, 27) : Color.FromArgb(146, 64, 14);
            lblTitulo.Text = titulo;
            lblTexto.Text = texto;
            if (!chamarAtencao) return;
            BackColor = corClara;
            piscadas = 0;
            pisca.Start();
            Tocar(perigo ? 2 : 1);
        }

        public void Trazer()
        {
            if (!Visible) Show();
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

        static void Tocar(int vezes)
        {
            try
            {
                if (som == null)
                {
                    Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("alerta.wav");
                    if (s != null) { som = new SoundPlayer(s); som.Load(); }
                }
                if (som == null) { SystemSounds.Exclamation.Play(); return; }
                if (vezes <= 1) { som.Play(); return; }
                ThreadPool.QueueUserWorkItem(delegate
                {
                    for (int i = 0; i < vezes; i++) { try { som.PlaySync(); } catch { } Thread.Sleep(250); }
                });
            }
            catch { SystemSounds.Exclamation.Play(); }
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            pisca.Stop();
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
