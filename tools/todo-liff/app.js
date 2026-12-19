(function () {
  var C = window.TODO_LIFF || {};
  var $ = function (id) { return document.getElementById(id); };
  var list = $('list'), send = $('send'), count = $('count');

  function msg(t) { list.innerHTML = ''; var p = document.createElement('p'); p.className = 'msg'; p.textContent = t; list.appendChild(p); }

  function api(body) {
    // text/plain 是「簡單請求」，不會觸發 CORS 預檢（Apps Script 不支援預檢）
    return fetch(C.api, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (!j.ok) throw new Error(j.error || '失敗'); return j; });
  }

  function selected() { return [].slice.call(list.querySelectorAll('input:checked')).map(function (b) { return Number(b.value); }); }
  function refresh() { var n = selected().length; send.disabled = !n; send.textContent = n ? '送出（' + n + '）' : '送出'; }

  function render(todos) {
    count.textContent = todos.length ? '共 ' + todos.length + ' 項' : '';
    if (!todos.length) return msg('🎉 目前沒有未完成的待辦');
    list.innerHTML = '';
    todos.forEach(function (t) {
      var label = document.createElement('label'); label.className = 'row';
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = t.id; cb.addEventListener('change', refresh);
      var span = document.createElement('span');
      var id = document.createElement('span'); id.className = 'id'; id.textContent = '#' + t.id + ' ';
      span.appendChild(id);
      if (t.state) {
        var tag = document.createElement('span'); tag.className = 'tag ' + t.state;
        tag.textContent = t.state === 'late' ? '過期 ' : t.state === 'today' ? '今天 ' : t.due + ' ';
        span.appendChild(tag);
      }
      var area = document.createElement('span'); area.className = 'area'; area.textContent = '[' + t.area + '] ';
      span.appendChild(area);
      span.appendChild(document.createTextNode(t.content));  // textContent 方式，內容不會被當成 HTML
      label.appendChild(cb); label.appendChild(span); list.appendChild(label);
    });
    refresh();
  }

  function token() { return liff.getIDToken(); }

  $('cancel').onclick = function () { liff.closeWindow(); };
  send.onclick = function () {
    var ids = selected(); if (!ids.length) return;
    send.disabled = true; send.textContent = '送出中…';
    api({ action: 'liff-submit', idToken: token(), ids: ids })
      .then(function () { liff.closeWindow(); })       // 不自動回訊息；關掉後回到聊天室
      .catch(function (e) { send.disabled = false; send.textContent = '再送一次'; alert('沒送成功：' + e.message); });
  };

  if (!C.liffId || !C.api) return msg('尚未設定 LIFF ID 或 API 網址（config.js）');
  liff.init({ liffId: C.liffId }).then(function () {
    if (!liff.isLoggedIn()) { liff.login({ redirectUri: location.href }); return; }
    return api({ action: 'liff-todos', idToken: token() }).then(function (j) { render(j.todos); });
  }).catch(function (e) { msg('開啟失敗：' + e.message); });
})();
