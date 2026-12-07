// バージョンは Rust 側が initialization_script で window.__KIRISQL_VERSION__ に入れる
(function () {
  var v = window.__KIRISQL_VERSION__;
  if (v) document.getElementById("ver").textContent = "v" + v;
})();
