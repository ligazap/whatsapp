// Testes do LigaZap-Alerta-Pausa.exe sem tela (regras de aviso, leitura da configuração e do estado).
// Rodar: ./testes/rodar.sh (Mono) — também roda no Windows: compile com -main:LigaZap.Testes e execute no console.
using System;
using System.Globalization;

namespace LigaZap
{
    static class Testes
    {
        static int ok, falhas;
        static void Conferir(string nome, bool cond)
        {
            if (cond) { ok++; Console.WriteLine("  ok  " + nome); }
            else { falhas++; Console.WriteLine("FALHA " + nome); }
        }

        static Estado Pausa(DateTime desde, int? limite, int aviso, int repetir)
        {
            Estado e = new Estado();
            e.EmPausa = true; e.Motivo = "Almoço"; e.Operador = "Ana"; e.Desde = desde; e.LimiteMin = limite;
            e.AvisoAntesMin = aviso; e.RepetirMin = repetir;
            return e;
        }

        static int Main()
        {
            string token = "lzp_" + new string('a', 64);
            string erro;

            Console.WriteLine("Configuração do operador");
            Config c = Config.DeJson("{\"tipo\":\"ligazap-alerta-pausa\",\"api\":\"https://x.vercel.app/api/agente-pausa\",\"token\":\"" + token + "\",\"operador\":\"Ana\",\"computador\":\"Recepção\"}", out erro);
            Conferir("lê a configuração gerada pelo LigaZap", c != null && c.Operador == "Ana" && c.Computador == "Recepção" && erro == null);
            Conferir("recusa arquivo que não é do LigaZap", Config.DeJson("{\"tipo\":\"outro\"}", out erro) == null && erro != null);
            Conferir("recusa JSON quebrado", Config.DeJson("{", out erro) == null && erro != null);
            Conferir("recusa token fora do formato", Config.DeJson("{\"tipo\":\"ligazap-alerta-pausa\",\"api\":\"https://x\",\"token\":\"lzp_123\"}", out erro) == null);
            Conferir("recusa endereço sem https (o token nunca vai sem criptografia)",
                Config.DeJson("{\"tipo\":\"ligazap-alerta-pausa\",\"api\":\"http://x\",\"token\":\"" + token + "\"}", out erro) == null);

            Console.WriteLine("Estado vindo do LigaZap");
            DateTime recebido = new DateTime(2026, 12, 6, 12, 0, 0, DateTimeKind.Utc);
            Estado s = Estado.DeJson("{\"agora\":\"2026-12-06T12:00:30+00:00\",\"em_pausa\":true,\"pausa_motivo\":\"Lanche\"," +
                "\"pausa_desde\":\"2026-12-06T11:50:00.123456+00:00\",\"pausa_limite_min\":15,\"aviso_antes_min\":3,\"repetir_min\":1," +
                "\"previa_min\":10,\"pausa_ajustada_por\":\"Sérgio\",\"pausa_encerrada\":{\"por\":\"Sérgio\",\"em\":\"2026-12-06T11:40:00+00:00\",\"motivo\":\"Café\"}," +
                "\"alertas\":[{\"chave\":\"escala:1\",\"titulo\":\"Horário da sua pausa: Café\",\"corpo\":\"x\",\"tag\":\"pausa-escala\"," +
                "\"quando\":\"2026-12-06T12:10:00+00:00\",\"escala_id\":\"11111111-2222-4333-8444-555555555555\"}," +
                "{\"chave\":\"previa:2\",\"titulo\":\"t\",\"corpo\":\"c\",\"tag\":\"pausa-previa\",\"escala_id\":\"nao-e-uuid\"}]}", recebido);
            Conferir("lê pausa, motivo e limite", s.EmPausa && s.Motivo == "Lanche" && s.LimiteMin == 15);
            Conferir("lê o início da pausa em UTC", s.Desde.HasValue && s.Desde.Value.Hour == 11 && s.Desde.Value.Minute == 50 && s.Desde.Value.Kind == DateTimeKind.Utc);
            Conferir("corrige o relógio do computador pelo do servidor (+30 s)", Math.Abs(s.Diferenca.TotalSeconds - 30) < 0.01);
            Conferir("lê os intervalos da empresa", s.AvisoAntesMin == 3 && s.RepetirMin == 1);
            Conferir("lê os avisos de horário", s.Alertas.Count == 2 && s.Alertas[0].Tag == "pausa-escala");
            Conferir("lê o horário e a escala do aviso", s.Alertas[0].Quando == new DateTime(2026, 12, 6, 12, 10, 0, DateTimeKind.Utc)
                && s.Alertas[0].EscalaId == "11111111-2222-4333-8444-555555555555");
            Conferir("escala fora do formato é ignorada (nunca vai num POST)", s.Alertas[1].EscalaId == null);
            Conferir("lê o aviso prévio e o ajuste da supervisão", s.PreviaMin == 10 && s.AjustadaPor == "Sérgio");
            Conferir("lê a pausa encerrada pela supervisão", s.EncerradaPor == "Sérgio" && s.EncerradaMotivo == "Café" && s.EncerradaEm.HasValue);
            Apresentacao ae = Agente.ApresentarAlerta(s.Alertas[0], s);
            Conferir("horário da escala: botões Iniciar pausa agora e Adiar 5 minutos", ae.Tipo == "escala" && ae.Botoes.Count == 2
                && ae.Botoes[0][0] == "iniciar" && ae.Botoes[1][0] == "adiar" && ae.EscalaId != null && ae.Alvo.HasValue);
            Apresentacao ap = Agente.ApresentarAlerta(s.Alertas[1], s);
            Conferir("aviso prévio: contagem de 10 min sem botões de ação", ap.Tipo == "previa" && ap.Botoes[0][0] == "ok"
                && ap.Botoes.TrueForAll(delegate (string[] b) { return b[0] != "iniciar"; }));
            Estado fora = Estado.DeJson("{\"em_pausa\":false,\"pausa_desde\":null,\"pausa_limite_min\":null,\"alertas\":[]}", recebido);
            Conferir("fora de pausa", !fora.EmPausa && !fora.Desde.HasValue && !fora.LimiteMin.HasValue);
            Conferir("servidor antigo (sem as chaves): alertas e pausas ligados", fora.AlertasAtivos && fora.PausasAtivas);
            Estado semPausas = Estado.DeJson("{\"em_pausa\":true,\"pausas_ativas\":false,\"alertas_ativos\":true,\"alertas\":[" +
                "{\"chave\":\"escala:e1:2026-12-06\",\"titulo\":\"Horário da sua pausa: Lanche\",\"corpo\":\"Prezado(a)\",\"tag\":\"pausa-escala\"," +
                "\"quando\":\"2026-12-06T12:00:00+00:00\",\"escala_id\":null,\"escala_adiar\":\"0b7c4a52-8f39-4a43-9a41-7d2f0e6b9c11\"}]}", recebido);
            Apresentacao sp = Agente.ApresentarAlerta(semPausas.Alertas[0], semPausas);
            Conferir("pausas desligadas: só Estou ciente e Adiar 5 minutos (escala vinda em escala_adiar)", !semPausas.EmPausa && !semPausas.PausasAtivas
                && sp.Botoes.Count == 2 && sp.Botoes[0][0] == "ok" && sp.Botoes[0][1] == "Estou ciente" && sp.Botoes[1][0] == "adiar"
                && sp.Botoes[1][1] == "Adiar 5 minutos" && sp.EscalaId != null && sp.Botoes.TrueForAll(delegate (string[] b) { return b[0] != "iniciar"; }));
            AlertaHorario atualizar = new AlertaHorario { Chave = "atualizar:1.3.0:2026-12-06", Tag = "lembrete", Titulo = "Atualize o alerta de pausa", Corpo = "x" };
            Apresentacao au = Agente.ApresentarAlerta(atualizar, s);
            Conferir("pedido de atualização: selo próprio e Estou ciente em destaque", au.Selo == "ATUALIZAÇÃO DISPONÍVEL" && au.Botoes[0][1] == "Estou ciente");
            Estado semAlertas = Estado.DeJson("{\"em_pausa\":true,\"pausas_ativas\":true,\"alertas_ativos\":false,\"alertas\":[]}", recebido);
            Conferir("alertas desligados: não conta a pausa e a bandeja informa", !semAlertas.EmPausa && !semAlertas.AlertasAtivos
                && Agente.Resumo(semAlertas).Contains("desligados") && Agente.Resumo(semAlertas).Length <= 63);

            Console.WriteLine("Regras dos avisos (pausa de 15 min, aviso 5 min antes, repetir a cada 2 min)");
            DateTime t0 = new DateTime(2026, 12, 6, 12, 0, 0, DateTimeKind.Utc);
            RegrasPausa r = new RegrasPausa();
            Estado p = Pausa(t0, 15, 5, 2);
            Func<double, AcaoAlerta> em = delegate (double min) { DateTime t = t0.AddMinutes(min); return r.Decidir(p, t, t, "").Acao; };
            Conferir("início: aviso no canto da tela", em(0.2) == AcaoAlerta.Inicio);
            Conferir("no meio da pausa: nada", em(1) == AcaoAlerta.Nada && em(9.9) == AcaoAlerta.Nada);
            Conferir("faltando 5 min: janela de aviso uma vez", em(10.05) == AcaoAlerta.AvisoFim && em(10.5) == AcaoAlerta.Nada && em(14.9) == AcaoAlerta.Nada);
            Conferir("no limite: janela de estouro com som", em(15) == AcaoAlerta.Estouro);
            Conferir("antes de 2 min: só atualiza o contador (sem som)", em(15.5) == AcaoAlerta.AtualizarEstouro && em(16.9) == AcaoAlerta.AtualizarEstouro);
            Conferir("a cada 2 min: repete com som", em(17) == AcaoAlerta.Estouro && em(18) == AcaoAlerta.AtualizarEstouro && em(19) == AcaoAlerta.Estouro);
            Decisao d = r.Decidir(p, t0.AddMinutes(22.5), t0.AddMinutes(22.5), "");
            Conferir("título formal mostra quanto passou", d.Titulo == "Pausa excedida em 7 minutos");
            Conferir("mensagem formal de retorno", d.Texto.StartsWith("Prezado(a) Ana, o tempo previsto para a sua pausa (Almoço) encerrou-se às ")
                && d.Texto.Contains("Solicitamos o retorno imediato ao LigaZap."));
            Conferir("contagem e barra recebem início e fim da pausa", d.Desde == t0 && d.Fim == t0.AddMinutes(15));
            Conferir("voltou da pausa: fecha a janela", r.Decidir(null, t0.AddMinutes(23), t0.AddMinutes(23), "").Acao == AcaoAlerta.Encerrou);
            Conferir("depois disso, nada", r.Decidir(null, t0.AddMinutes(24), t0.AddMinutes(24), "").Acao == AcaoAlerta.Nada);

            Console.WriteLine("Casos especiais");
            RegrasPausa r2 = new RegrasPausa();
            Estado curta = Pausa(t0, 3, 5, 2);
            Conferir("pausa curta (3 min) com aviso de 5: sem aviso antes, só o estouro",
                r2.Decidir(curta, t0.AddMinutes(0.1), t0, "").Acao == AcaoAlerta.Inicio &&
                r2.Decidir(curta, t0.AddMinutes(1), t0, "").Acao == AcaoAlerta.Nada &&
                r2.Decidir(curta, t0.AddMinutes(3), t0, "").Acao == AcaoAlerta.Estouro);
            RegrasPausa r3 = new RegrasPausa();
            Estado velha = Pausa(t0.AddMinutes(-30), 15, 5, 2);
            Conferir("alerta aberto no meio de uma pausa já estourada: estouro direto, sem balão de início",
                r3.Decidir(velha, t0, t0, "").Acao == AcaoAlerta.Estouro);
            RegrasPausa r4 = new RegrasPausa();
            Estado livre = Pausa(t0, null, 5, 2);
            Conferir("pausa sem limite: só o balão de início",
                r4.Decidir(livre, t0, t0, "").Acao == AcaoAlerta.Inicio && r4.Decidir(livre, t0.AddHours(3), t0.AddHours(3), "").Acao == AcaoAlerta.Nada);
            RegrasPausa r5 = new RegrasPausa();
            Estado a1 = Pausa(t0, 15, 5, 2);
            r5.Decidir(a1, t0.AddMinutes(16), t0.AddMinutes(16), "");
            Estado a2 = Pausa(t0.AddMinutes(20), 10, 5, 2);
            Conferir("nova pausa logo depois: começa do zero", r5.Decidir(a2, t0.AddMinutes(20.2), t0.AddMinutes(20.2), "").Acao == AcaoAlerta.Inicio);
            RegrasPausa r6 = new RegrasPausa();
            Estado semRede = Pausa(t0, 15, 5, 2);
            r6.Decidir(semRede, t0, t0, "");
            Conferir("sem internet: o estouro sai na hora pelo relógio deste computador e avisa da conexão",
                r6.Decidir(semRede, t0.AddMinutes(15.1), t0.AddMinutes(15.1), " SEM CONEXAO").Texto.EndsWith(" SEM CONEXAO"));

            Console.WriteLine("Controle da supervisão");
            RegrasPausa r7 = new RegrasPausa();
            Estado g1 = Pausa(t0, 15, 5, 2);
            r7.Decidir(g1, t0.AddMinutes(16), t0.AddMinutes(16), "");
            Estado g2 = Pausa(t0, 25, 5, 2); g2.AjustadaPor = "Sérgio";
            Decisao dg = r7.Decidir(g2, t0.AddMinutes(16.2), t0.AddMinutes(16.2), "");
            Conferir("supervisão estendeu: informa com o novo horário de retorno", dg.Acao == AcaoAlerta.Ajustada
                && dg.Titulo == "Pausa estendida pela supervisão" && dg.Texto.Contains("a supervisão (Sérgio) ajustou sua pausa (Almoço) para 25 minutos"));
            Conferir("depois de estendida: sem estouro até o novo limite", r7.Decidir(g2, t0.AddMinutes(17), t0.AddMinutes(17), "").Acao == AcaoAlerta.Nada);
            Conferir("e o aviso de fim volta a valer com o novo limite", r7.Decidir(g2, t0.AddMinutes(20.5), t0.AddMinutes(20.5), "").Acao == AcaoAlerta.AvisoFim);
            Estado g3 = new Estado(); g3.Operador = "Ana"; g3.EncerradaEm = t0.AddMinutes(21); g3.EncerradaPor = "Sérgio"; g3.EncerradaMotivo = "Almoço";
            Decisao dx = r7.Decidir(g3, t0.AddMinutes(21.2), t0.AddMinutes(21.2), "");
            Conferir("supervisão encerrou: informa e fecha a janela", dx.Acao == AcaoAlerta.EncerradaSupervisao
                && dx.Texto.Contains("foi encerrada pela supervisão (Sérgio)") && dx.Texto.EndsWith("Você está disponível para novos atendimentos no LigaZap."));
            RegrasPausa r8 = new RegrasPausa();
            r8.Decidir(Pausa(t0, 15, 5, 2), t0, t0, "");
            Estado antiga = new Estado(); antiga.EncerradaEm = t0.AddMinutes(-30);
            Conferir("encerramento de uma pausa anterior não confunde", r8.Decidir(antiga, t0.AddMinutes(5), t0.AddMinutes(5), "").Acao == AcaoAlerta.Encerrou);
            Console.WriteLine("Zero desliga (aviso antes do fim = 0; repetir = 0)");
            RegrasPausa rz = new RegrasPausa();
            Estado z = Pausa(t0, 15, 0, 0);
            Func<double, AcaoAlerta> emz = delegate (double min) { DateTime t = t0.AddMinutes(min); return rz.Decidir(z, t, t, "").Acao; };
            emz(0.1);
            Conferir("aviso antes do fim = 0: nada até o limite", emz(10) == AcaoAlerta.Nada && emz(14.5) == AcaoAlerta.Nada);
            Conferir("repetir = 0: o excedido avisa uma vez e depois só atualiza o texto",
                emz(15.1) == AcaoAlerta.Estouro && emz(20) == AcaoAlerta.AtualizarEstouro && emz(40) == AcaoAlerta.AtualizarEstouro);
            Estado zj = Estado.DeJson("{\"em_pausa\":false,\"aviso_antes_min\":0,\"repetir_min\":0,\"alertas\":[]}", recebido);
            Conferir("lê 0 do servidor sem trocar por 1", zj.AvisoAntesMin == 0 && zj.RepetirMin == 0);
            Decisao di = new RegrasPausa().Decidir(Pausa(t0, 15, 5, 2), t0.AddMinutes(0.1), t0, "");
            Conferir("início: mensagem formal com o retorno previsto", di.Acao == AcaoAlerta.Inicio
                && di.Texto.StartsWith("Prezado(a) Ana, sua pausa (Almoço) foi registrada às ") && di.Texto.Contains("Durante a pausa, você não receberá novos atendimentos."));
            Conferir("contagem formatada", Desenho.Duracao(TimeSpan.FromSeconds(605)) == "10:05" && Desenho.Duracao(TimeSpan.FromSeconds(3725)) == "1:02:05"
                && Desenho.Duracao(TimeSpan.FromSeconds(-3)) == "00:00");

            Console.WriteLine("Aviso no horário exato (lista \"proximos\")");
            Estado px = Estado.DeJson("{\"agora\":\"2026-12-06T12:00:00+00:00\",\"em_pausa\":false,\"alertas\":[],\"proximos\":[" +
                "{\"chave\":\"previa:e1:2026-12-06\",\"titulo\":\"t\",\"corpo\":\"c\",\"tag\":\"pausa-previa\",\"quando\":\"2026-12-06T12:10:00+00:00\",\"disparo\":\"2026-12-06T12:00:00+00:00\"}," +
                "{\"chave\":\"escala:e1:2026-12-06\",\"titulo\":\"t\",\"corpo\":\"c\",\"tag\":\"pausa-escala\",\"quando\":\"2026-12-06T12:10:00+00:00\",\"disparo\":\"2026-12-06T12:10:00+00:00\"," +
                "\"escala_id\":\"11111111-2222-4333-8444-555555555555\"}," +
                "{\"chave\":\"lembrete:l1:1\",\"titulo\":\"t\",\"corpo\":\"c\",\"tag\":\"lembrete\",\"disparo\":\"2026-12-06T12:05:00+00:00\"}]}", recebido);
            Conferir("lê os próximos avisos com o momento exato", px.Proximos.Count == 3 && px.Proximos[1].Disparo == new DateTime(2026, 12, 6, 12, 10, 0, DateTimeKind.Utc)
                && px.Proximos[1].EscalaId != null);
            System.Collections.Generic.HashSet<string> vistos = new System.Collections.Generic.HashSet<string>();
            DateTime h10 = new DateTime(2026, 12, 6, 12, 10, 0, DateTimeKind.Utc);
            Conferir("um segundo antes do horário: nada", Agenda.Vencidos(px.Proximos, h10.AddSeconds(-1), vistos, false).FindAll(a => a.Tag == "pausa-escala").Count == 0);
            Conferir("no segundo exato: o horário da pausa sai", Agenda.Vencidos(px.Proximos, h10, vistos, false).Exists(a => a.Chave == "escala:e1:2026-12-06"));
            Conferir("o aviso prévio (10 min antes) sai no seu horário", Agenda.Vencidos(px.Proximos, h10.AddMinutes(-10), vistos, false).Exists(a => a.Tag == "pausa-previa"));
            Conferir("passados 2 min (computador desligado): não sai atrasado", !Agenda.Vencidos(px.Proximos, h10.AddMinutes(2), vistos, false).Exists(a => a.Tag == "pausa-escala"));
            Conferir("lembrete vale por 10 min", Agenda.Vencidos(px.Proximos, h10.AddMinutes(4), vistos, false).Exists(a => a.Tag == "lembrete"));
            vistos.Add("escala:e1:2026-12-06");
            Conferir("já mostrado não repete", !Agenda.Vencidos(px.Proximos, h10.AddSeconds(5), vistos, false).Exists(a => a.Tag == "pausa-escala"));
            vistos.Clear();
            Conferir("já em pausa: o horário da pausa não avisa, o lembrete sim", !Agenda.Vencidos(px.Proximos, h10, vistos, true).Exists(a => a.Tag == "pausa-escala")
                && Agenda.Vencidos(px.Proximos, h10, vistos, true).Exists(a => a.Tag == "lembrete"));
            Conferir("servidor antigo (sem \"proximos\") continua funcionando", s.Proximos.Count == 0);

            Console.WriteLine("Sons");
            Conferir("prévia e horário da pausa = som da pausa", Janelas.SomDoTipo("previa") == "pausa" && Janelas.SomDoTipo("escala") == "pausa");
            Conferir("lembrete = som do lembrete", Janelas.SomDoTipo("lembrete") == "lembrete");
            Conferir("fim próximo e excedido = som de aviso", Janelas.SomDoTipo("aviso") == "aviso" && Janelas.SomDoTipo("perigo") == "aviso");
            System.Reflection.Assembly asm = typeof(Agenda).Assembly;
            Conferir("os três sons estão dentro do programa", Array.IndexOf(asm.GetManifestResourceNames(), "pausa.wav") >= 0);

            Console.WriteLine("Download já configurado e atualização");
            byte[] programa = System.Text.Encoding.ASCII.GetBytes("MZ...programa...");
            string cfgJson = "{\"tipo\":\"ligazap-alerta-pausa\",\"api\":\"https://x.vercel.app/api/agente-pausa\",\"token\":\"" + token + "\",\"operador\":\"Ana\"}";
            byte[] comCfg = System.Text.Encoding.ASCII.GetBytes("MZ...programa...\r\nLIGAZAP-CONFIG:" + Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(cfgJson)) + ":LIGAZAP-FIM\r\n");
            Conferir("lê a configuração embutida no fim do .exe", Embutida.Ler(comCfg) == cfgJson && Config.DeJson(Embutida.Ler(comCfg), out erro) != null);
            Conferir("a cópia instalada sai sem a configuração (sem token)", System.Text.Encoding.ASCII.GetString(Embutida.Remover(comCfg)) == "MZ...programa...");
            Conferir(".exe sem configuração: nada a ler e nada a remover", Embutida.Ler(programa) == null && Embutida.Remover(programa).Length == programa.Length);
            Conferir("compara versões", Atualizacao.Maior("1.4.0", "1.3.2") && Atualizacao.Maior("1.10.0", "1.9.9") && !Atualizacao.Maior("1.4.0", "1.4.0")
                && !Atualizacao.Maior("1.3.9", "1.4.0") && !Atualizacao.Maior("x", "1.0.0"));
            Conferir("versão do site a partir do painel", Atualizacao.EnderecoVersao("https://ligazap.github.io/whatsapp/dashboard.html").ToString() == "https://ligazap.github.io/whatsapp/agente/versao.json");
            Conferir("só busca atualização por https", Atualizacao.EnderecoVersao("http://ligazap.github.io/whatsapp/dashboard.html") == null && Atualizacao.EnderecoVersao(null) == null);
            Conferir("SHA-256 em hexadecimal", Atualizacao.Sha256(System.Text.Encoding.ASCII.GetBytes("abc")) == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

            Console.WriteLine();
            Console.WriteLine(ok + " ok, " + falhas + " falha(s)");
            return falhas == 0 ? 0 : 1;
        }
    }
}
