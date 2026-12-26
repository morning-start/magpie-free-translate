// Sidebar page → the local companion service. This frame has a strict CSP
// (connect-src 'none'), so it must navigate straight to the service and must
// not probe with fetch/WebSocket first.
//
// magpie gives pages with a host service `magpie.service` (the service URL,
// including the web proxy path when magpie web is remote). When an older
// magpie doesn't provide it, fall back to the service's loopback port; the
// port comes from magpie.options (magpie may move it when two plugins name the
// same one), then from the package default.
(async () => {
  var DEFAULT_PORT = 3491;
  var port = DEFAULT_PORT;
  var theme = "";
  var lang = "";
  var service = "";
  var tokens = null;

  try {
    var t = window.magpie && (await window.magpie.ready);
    if (t) {
      if (typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
      if (t.lang) lang = String(t.lang);
      if (t.tokens && typeof t.tokens === "object") tokens = t.tokens;
    }
  } catch (e) { /* no bridge: built-in theme */ }

  try {
    var s = window.magpie && window.magpie.service;
    if (typeof s === "string" && s.trim()) {
      // A page served to a browser (magpie web) gets a relative proxy path
      // ("../_magpie/service/"), relative to the page's own address.
      service = /^https?:\/\//.test(s) ? s : new URL(s, location.href).href;
    }
  } catch (e) { /* older magpie has no service */ }

  try {
    var o = window.magpie && window.magpie.options && (await window.magpie.options.get());
    if (o && Number(o.pagePort) > 0) port = Number(o.pagePort);
  } catch (e) { /* keep the package default */ }

  var q = [];
  if (theme) q.push("theme=" + encodeURIComponent(theme));
  if (lang) q.push("lang=" + encodeURIComponent(lang));
  if (tokens) {
    try {
      var slim = {};
      for (var k in tokens) {
        var v = tokens[k];
        if (typeof v === "string" && v.trim()) slim[k] = v.trim();
      }
      if (Object.keys(slim).length) {
        q.push("tokens=" + encodeURIComponent(btoa(unescape(encodeURIComponent(JSON.stringify(slim))))));
      }
    } catch (e) { /* theme only */ }
  }
  var qs = q.length ? "?" + q.join("&") : "";

  setTimeout(function () {
    var said = document.getElementById("said");
    if (!said) return;
    said.textContent = "";
    var p1 = document.createElement("p");
    p1.textContent = "本地翻译服务没有在运行（127.0.0.1:" + port + "）。";
    var p2 = document.createElement("p");
    p2.textContent = "在 magpie 里把本插件关一下再开，或重启 magpie 后重试。";
    said.appendChild(p1);
    said.appendChild(p2);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "重试";
    btn.addEventListener("click", function () { location.reload(); });
    said.appendChild(btn);
    var spin = document.getElementById("spin");
    if (spin) spin.style.display = "none";
  }, 5000);

  if (service) {
    location.replace(service + qs);
    return;
  }
  location.replace("http://127.0.0.1:" + port + "/" + qs);
})();
