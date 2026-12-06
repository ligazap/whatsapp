// Vigia de carregamento (script comum, não módulo): se o módulo principal da página não começar a rodar,
// mostra um aviso com "Recarregar" em vez de deixar a tela girando para sempre.
// O módulo principal marca <html data-iniciado> logo depois de importar tudo. Se a importação falhar
// (rede caiu, arquivo antigo no cache do navegador, CDN fora), o módulo nunca roda e este aviso aparece.
(function () {
  var mostrado = false;
  function mostrar() {
    if (mostrado || document.documentElement.hasAttribute('data-iniciado')) return;
    mostrado = true;
    var caixa = document.createElement('div');
    caixa.setAttribute('role', 'alert');
    caixa.style.cssText = 'position:fixed;left:50%;top:84px;transform:translateX(-50%);z-index:9999;max-width:min(440px,calc(100vw - 32px));' +
      'padding:16px 18px;border-radius:12px;background:#fff;color:#111b21;border:1px solid #f0b4b4;' +
      'box-shadow:0 10px 30px rgba(0,0,0,.25);font:14px/1.45 Inter,system-ui,sans-serif;text-align:center';
    var titulo = document.createElement('b');
    titulo.textContent = 'O LigaZap não terminou de carregar';
    var texto = document.createElement('p');
    texto.style.cssText = 'margin:6px 0 12px;color:#54656f';
    texto.textContent = 'A conexão pode ter falhado ou o navegador guardou uma versão antiga do site. Recarregue a página.';
    var botao = document.createElement('button');
    botao.type = 'button';
    botao.textContent = 'Recarregar';
    botao.style.cssText = 'padding:8px 18px;border:0;border-radius:8px;background:#00a884;color:#fff;font-weight:600;cursor:pointer';
    botao.addEventListener('click', function () {
      // Endereço novo = HTML novo, que já aponta para os arquivos da versão atual (?v=…).
      var u = new URL(location.href);
      u.searchParams.set('recarregar', Date.now().toString(36));
      location.replace(u.href);
    });
    caixa.appendChild(titulo); caixa.appendChild(texto); caixa.appendChild(botao);
    var carregando = document.getElementById('forn-carregando');
    if (carregando) carregando.style.display = 'none';
    document.body.appendChild(caixa);
  }
  // Erro de importação do módulo chega como erro da janela antes de ele rodar.
  window.addEventListener('error', function () { setTimeout(mostrar, 1500); });
  window.addEventListener('load', function () { setTimeout(mostrar, 12000); });
})();
