  /* ---------- 소통칸 (메신저) ---------- */
  var CHAT_NAMES = { chuchu: "초큐티", haram: "하람 비서", keyring: "키링", vee: "부이", boss: "이은석", all: "전체" };
  var CHAT_EMOJI = { chuchu: "🎯", haram: "🐰", keyring: "🔑", vee: "🐝", boss: "👑", all: "★" };
  var CHAT_TINT = { chuchu: "#FDEDE3", haram: "#FDF3DE", keyring: "#F3EEE4", vee: "#FDF6DA", boss: "#FDEAEC", all: "#F1E9DC" };
  var chatFilter = "all";
  var chatTo = "all";
  var chatNode = {};          /* DB office/chat 원본(암호문) */
  var chatDecoded = {};       /* id → { text, attachments } (복호화 결과) */
  var chatFiles = [];         /* 보내기 전 붙여 둔 사진·파일 */
  var chatSending = false;
  var chatAuth = { token: null, exp: 0 };
  var chatStream = null;
  var chatRenderTimer = null;
  var CHAT_KEEP = 40;
  var ATT_MAX = 3, IMG_MAX = 300 * 1024, FILE_MAX = 700 * 1024, ATT_TOTAL = 1200 * 1024;
  var CHAT_NOTE = "사진은 최대 1024px·300KB로 자동 압축 · Enter는 줄바꿈, Ctrl/⌘+Enter 전송";

  function chatName(id) { return CHAT_NAMES[id] || id || "?"; }
  function chatUrl() { return DB_BASE + "/chat"; }
  function chatEntryUrl(id) { return DB_BASE + "/chat/" + id + ".json"; }
  function cattUrl(id, i) { return DB_BASE + "/catt/" + id + "-" + i + ".json"; }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + "B";
    if (n < 1024 * 1024) return (Math.round(n / 1024 * 10) / 10) + "KB";
    return (Math.round(n / 1048576 * 10) / 10) + "MB";
  }
  function isoKST() {
    var d = new Date(Date.now() + 9 * 3600 * 1000);
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) + "T" +
      pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds()) + "+09:00";
  }
  function chatTime(iso) {
    var d = new Date(Date.parse(iso));
    if (isNaN(d.getTime())) return "—";
    var s = new Date(d.getTime() + (d.getTimezoneOffset() + 540) * 60000);
    var h = s.getHours(), ap = h < 12 ? "오전" : "오후", hh = h % 12;
    if (hh === 0) hh = 12;
    var t = ap + " " + hh + ":" + pad2(s.getMinutes());
    var n = new Date(Date.now() + (new Date().getTimezoneOffset() + 540) * 60000);
    var same = s.getFullYear() === n.getFullYear() && s.getMonth() === n.getMonth() && s.getDate() === n.getDate();
    return same ? t : (s.getMonth() + 1) + "/" + s.getDate() + " " + t;
  }
  function chatNewId() {
    var d = new Date(Date.now() + 9 * 3600 * 1000);
    return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate()) + "T" +
      pad2(d.getUTCHours()) + pad2(d.getUTCMinutes()) + pad2(d.getUTCSeconds()) + "-" +
      Math.random().toString(16).slice(2, 6);
  }
  function chatNote(msg) {
    var el = document.querySelector(".cnote");
    if (!el) return;
    el.textContent = msg;
    el.style.color = "#B4646E";
    clearTimeout(chatNote._t);
    chatNote._t = setTimeout(function () { el.textContent = CHAT_NOTE; el.style.color = ""; }, 4200);
  }

  /* --- 암호: 현황판과 같은 열쇠(liveKey)로 메시지 하나씩 AES-256-GCM --- */
  function chatEncrypt(obj) {
    var iv = window.crypto.getRandomValues(new Uint8Array(12));
    return subtle().encrypt({ name: "AES-GCM", iv: iv }, liveKey, new TextEncoder().encode(JSON.stringify(obj)))
      .then(function (buf) {
        return { salt: encMeta.salt, iv: bytesToB64(iv), ciphertext: bytesToB64(buf) };
      });
  }
  function chatDecrypt(env) {
    if (!env || !env.iv || !env.ciphertext) return Promise.reject(new Error("암호문 없음"));
    if (env.salt && encMeta && env.salt !== encMeta.salt) return Promise.reject(new Error("다른 열쇠"));
    return subtle().decrypt({ name: "AES-GCM", iv: b64ToBytes(env.iv) }, liveKey, b64ToBytes(env.ciphertext))
      .then(function (buf) { return JSON.parse(new TextDecoder().decode(buf)); });
  }

  /* --- 전송 자격: 잠금 열쇠에서 만드는 값 (저장소에 비밀번호를 두지 않는다) --- */
  function chatSignIn(force) {
    if (!force && chatAuth.token && chatAuth.exp - Math.floor(Date.now() / 1000) > 120) {
      return Promise.resolve(chatAuth.token);
    }
    if (!liveKey) return Promise.reject(new Error("잠금을 먼저 풀어 주세요"));
    return subtle().exportKey("raw", liveKey)
      .then(function (raw) {
        return subtle().digest("SHA-256", new TextEncoder().encode("pickle-office-boss-v1|" + bytesToB64(raw)));
      })
      .then(function (hash) {
        return fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + WEB_API_KEY, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: BOSS_EMAIL, password: bytesToB64(hash), returnSecureToken: true })
        });
      })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.idToken) throw new Error("전송 자격 확인 실패");
        chatAuth = { token: j.idToken, exp: Math.floor(Date.now() / 1000) + Number(j.expiresIn || 3600) };
        return chatAuth.token;
      });
  }
  function putJSON(url, tok, body, retried) {
    return fetch(url + "?auth=" + encodeURIComponent(tok), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    }).then(function (r) {
      if ((r.status === 401 || r.status === 403) && !retried) {
        return chatSignIn(true).then(function (t) { return putJSON(url, t, body, true); });
      }
      if (!r.ok) throw new Error("HTTP " + r.status);
      return true;
    });
  }

  /* --- DB 읽기·실시간 --- */
  function loadChat() {
    return fetch(chatUrl() + ".json?v=" + Date.now(), { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (node) { chatNode = (node && typeof node === "object") ? node : {}; })
      .catch(function () { chatNode = chatNode || {}; })
      .then(chatDecodeAll)
      .then(function () { renderChat(lastData); });
  }
  function chatDecodeAll() {
    if (!liveKey) return Promise.resolve();
    var ids = Object.keys(chatNode).filter(function (id) { return !chatDecoded[id] && !chatNode[id]._bad; });
    return ids.reduce(function (p, id) {
      return p.then(function () {
        return chatDecrypt(chatNode[id]).then(function (obj) { chatDecoded[id] = obj; })
          .catch(function () { chatNode[id]._bad = 1; });
      });
    }, Promise.resolve());
  }
  function startChatStream() {
    if (chatStream || !window.EventSource) return;
    try {
      chatStream = new EventSource(chatUrl() + ".json");
      chatStream.addEventListener("put", function (ev) {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        var path = msg.path || "/";
        if (path === "/") {
          chatNode = (msg.data && typeof msg.data === "object") ? msg.data : {};
          chatDecoded = {};
        } else {
          var id = path.replace(/^\//, "");
          if (id.indexOf("/") > -1) return;
          if (msg.data === null) { delete chatNode[id]; delete chatDecoded[id]; }
          else { chatNode[id] = msg.data; delete chatNode[id]._bad; }
        }
        clearTimeout(chatRenderTimer);
        chatRenderTimer = setTimeout(function () {
          chatDecodeAll().then(function () { renderChat(lastData); });
        }, 120);
      });
      chatStream.addEventListener("error", function () { /* 브라우저가 알아서 다시 붙는다 */ });
    } catch (e) { /* EventSource 없는 환경 */ }
  }

  /* --- 화면 --- */
  function chatAll() {
    var out = [];
    ((lastData && lastData.messages) || []).forEach(function (m) {
      if (!m || !m.id) return;
      var text = m.text || "", atts = m.attachments || [];
      if (!text && !atts.length) return;
      out.push({ id: m.id, at: m.at, from: m.from || "all", to: m.to || "all", text: text, attachments: atts, src: "status" });
    });
    Object.keys(chatNode).forEach(function (id) {
      var p = chatDecoded[id];
      if (!p) return;
      var e = chatNode[id], text = p.text || "", atts = p.attachments || [];
      if (!text && !atts.length) return;
      out.push({ id: id, at: e.at, from: e.from || "boss", to: e.to || "all", text: text, attachments: atts, src: "chat" });
    });
    out.sort(function (a, b) {
      var ta = Date.parse(a.at) || 0, tb = Date.parse(b.at) || 0;
      if (ta !== tb) return ta - tb;
      return String(a.id).localeCompare(String(b.id));
    });
    return out;
  }
  function attHtml(m) {
    var list = m.attachments || [];
    if (!list.length) return "";
    return "<div class='atts'>" + list.map(function (a, i) {
      var kind = a.kind || (/^image\//.test(a.type || "") ? "image" : "file");
      if (kind === "image") {
        var src = a.thumb || (a.data ? "data:" + (a.type || "image/jpeg") + ";base64," + a.data : "");
        return "<button type='button' class='att-img' data-act='img' data-mid='" + esc(m.id) + "' data-i='" + i + "'>" +
          (src ? "<img alt='" + esc(a.name || "사진") + "' src='" + src + "' loading='lazy'>" : "<span class='att-load'>사진 불러오는 중…</span>") +
          "</button>";
      }
      return "<button type='button' class='att-file' data-act='file' data-mid='" + esc(m.id) + "' data-i='" + i + "'>" +
        "<span class='afi' aria-hidden='true'>📎</span><span class='afb'><b>" + esc(a.name || "파일") + "</b>" +
        "<em>" + esc(fmtBytes(a.size)) + " · 눌러서 저장</em></span></button>";
    }).join("") + "</div>";
  }
  function chatRow(m) {
    var mine = m.from === "boss";
    var head = mine
      ? "<div class='mhead'><span class='mtime'>" + esc(chatTime(m.at)) + "</span>" +
        "<span class='mto'>→ " + esc(chatName(m.to)) + "</span><b>" + esc(chatName(m.from)) + "</b></div>"
      : "<div class='mhead'><b>" + esc(chatName(m.from)) + "</b><span class='aibadge'>AI</span>" +
        "<span class='mto'>→ " + esc(chatName(m.to)) + "</span><span class='mtime'>" + esc(chatTime(m.at)) + "</span></div>";
    var bubble = "<div class='bubble" + (mine ? " me" : "") + "'>" +
      (m.text ? "<span class='btext'>" + esc(m.text) + "</span>" : "") + attHtml(m) + "</div>";
    return "<li class='mrow" + (mine ? " me" : "") + "' data-id='" + esc(m.id) + "'>" +
      (mine ? "" : "<span class='mav' style='--mb:" + esc(CHAT_TINT[m.from] || "#FBF4E8") + "' aria-hidden='true'>" +
        esc(CHAT_EMOJI[m.from] || "·") + "</span>") +
      "<div class='mbody'>" + head + bubble + "</div></li>";
  }
  function renderChat(data) {
    var body = $("#chat-list");
    if (!body) return;
    var all = chatAll();
    var counts = { all: all.length };
    all.forEach(function (m) { counts[m.from] = (counts[m.from] || 0) + 1; });
    $$("#chat-filter .cf").forEach(function (b) {
      var f = b.getAttribute("data-f");
      var n = b.querySelector("b");
      if (n) n.textContent = counts[f] || 0;
      var on = f === chatFilter;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    var live = $("#chat-live");
    if (live) live.textContent = all.length ? "실시간 · " + all.length + "개" : "아직 비었어요";
    var shown = all.filter(function (m) { return chatFilter === "all" || (chatFilter === "boss" ? m.from === "boss" : m.from === chatFilter); });
    if (!shown.length) {
      body.innerHTML = "<li class='msg-empty'>" + (all.length
        ? esc(chatName(chatFilter)) + "의 말이 아직 없어요."
        : "아직 대화가 없어요.<br>아래에 한 줄 남기면 여기에 바로 쌓입니다.") + "</li>";
      return;
    }
    var nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 90;
    body.innerHTML = shown.map(chatRow).join("");
    if (nearBottom || !body.getAttribute("data-ready")) {
      body.scrollTop = body.scrollHeight;
      body.setAttribute("data-ready", "1");
    }
  }

  /* --- 첨부 열기/저장 --- */
  function b64ToBlob(b64, type) {
    var bin = atob(b64), len = bin.length, arr = new Uint8Array(len);
    for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: type || "application/octet-stream" });
  }
  function fetchAttachment(mid, a) {
    var i = (typeof a.i === "number") ? a.i : 0;
    return fetch(cattUrl(mid, i) + "?v=" + Date.now(), { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (env) { return chatDecrypt(env); })
      .then(function (obj) { return { data: obj.data, name: obj.name || a.name, type: obj.type || a.type }; });
  }
  function showLightbox(b64, name, type) {
    var lb = $("#chat-lb");
    if (!lb) return;
    var url = "data:" + (type || "image/jpeg") + ";base64," + b64;
    $("#chat-lb-img").src = url;
    $("#chat-lb-name").textContent = (name || "사진") + " · " + fmtBytes(Math.round(b64.length * 0.75));
    var save = $("#chat-lb-save");
    save.href = url;
    save.download = name || "photo.jpg";
    lb.hidden = false;
    document.body.style.overflow = "hidden";
  }
  function hideLightbox() {
    var lb = $("#chat-lb");
    if (!lb) return;
    lb.hidden = true;
    $("#chat-lb-img").src = "";
    document.body.style.overflow = "";
  }
  function saveFile(b64, name, type) {
    try {
      var url = URL.createObjectURL(b64ToBlob(b64, type));
      var a = document.createElement("a");
      a.href = url; a.download = name || "file";
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 5000);
      chatNote("저장했어요 — " + (name || "파일"));
    } catch (e) { chatNote("저장하지 못했어요."); }
  }
  function openAttachment(m, a, act) {
    var inline = a.data;
    var ready = inline
      ? Promise.resolve({ data: inline, name: a.name, type: a.type })
      : fetchAttachment(m.id, a);
    ready.then(function (got) {
      if (act === "img") showLightbox(got.data, got.name || a.name, got.type || a.type);
      else saveFile(got.data, got.name || a.name, got.type || a.type);
    }).catch(function () {
      chatNote("첨부를 불러오지 못했어요. 잠시 뒤 다시 눌러 주세요.");
    });
  }
  var chatListEl = $("#chat-list");
  if (chatListEl) {
    chatListEl.addEventListener("click", function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
      if (!btn) return;
      var mid = btn.getAttribute("data-mid"), idx = Number(btn.getAttribute("data-i"));
      var m = chatAll().filter(function (x) { return x.id === mid; })[0];
      if (!m || !m.attachments || !m.attachments[idx]) return;
      openAttachment(m, m.attachments[idx], btn.getAttribute("data-act"));
    });
  }
  var lbEl = $("#chat-lb");
  if (lbEl) {
    lbEl.addEventListener("click", function (ev) {
      if (ev.target === lbEl || ev.target.id === "chat-lb-close") hideLightbox();
    });
  }

  /* --- 보내기 --- */
  function setSending(busy) {
    var btn = $("#chat-send");
    if (btn) { btn.disabled = busy; btn.textContent = busy ? "보내는 중" : "보내기"; }
  }
  function readAsBase64(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result || "")); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsDataURL(file);
    });
  }
  function compressImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () {
        try {
          var max = 1024;
          var s = Math.min(1, max / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
          var w = Math.max(1, Math.round((img.naturalWidth || 1) * s));
          var h = Math.max(1, Math.round((img.naturalHeight || 1) * s));
          var canvas = document.createElement("canvas");
          var ctx = canvas.getContext("2d");
          function draw(scale) {
            canvas.width = Math.max(1, Math.round(w * scale));
            canvas.height = Math.max(1, Math.round(h * scale));
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          }
          draw(1);
          var q = 0.82, data = canvas.toDataURL("image/jpeg", q), tries = 0;
          while (data.length * 0.75 > IMG_MAX && tries < 9) {
            if (q > 0.52) { q -= 0.08; draw(1); }
            else { tries++; draw(Math.pow(0.85, tries)); }
            data = canvas.toDataURL("image/jpeg", Math.max(0.42, q));
            if (q <= 0.52) tries++;
          }
          var tCanvas = document.createElement("canvas");
          var ts = Math.min(1, 240 / Math.max(canvas.width, canvas.height));
          tCanvas.width = Math.max(1, Math.round(canvas.width * ts));
          tCanvas.height = Math.max(1, Math.round(canvas.height * ts));
          tCanvas.getContext("2d").drawImage(canvas, 0, 0, tCanvas.width, tCanvas.height);
          var thumb = tCanvas.toDataURL("image/jpeg", 0.7);
          URL.revokeObjectURL(url);
          var b64 = data.split(",")[1] || "";
          resolve({
            kind: "image", name: (file.name || "사진").replace(/\.[^.]+$/, "") + ".jpg", type: "image/jpeg",
            size: Math.round(b64.length * 0.75), data: b64, thumb: thumb, w: canvas.width, h: canvas.height
          });
        } catch (e) { URL.revokeObjectURL(url); reject(e); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("이 사진은 브라우저에서 열 수 없어요")); };
      img.src = url;
    });
  }
  function prepareFile(file) {
    var isImg = /^image\//.test(file.type || "") || /\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i.test(file.name || "");
    if (isImg) {
      return compressImage(file).catch(function () {
        chatNote("이 사진은 브라우저에서 열 수 없어요 (HEIC 등). JPEG로 바꿔 주세요.");
        return null;
      });
    }
    if (file.size > FILE_MAX) {
      chatNote("파일은 700KB까지 붙일 수 있어요 (" + fmtBytes(file.size) + ").");
      return Promise.resolve(null);
    }
    return readAsBase64(file).then(function (url) {
      return {
        kind: "file", name: file.name || "file", type: file.type || "application/octet-stream",
        size: file.size, data: String(url).split(",")[1] || ""
      };
    }).catch(function () { return null; });
  }
  function addFiles(list) {
    var picked = (list || []).filter(Boolean);
    if (!picked.length) return;
    picked.forEach(function (f) {
      if (chatFiles.length >= ATT_MAX) { chatNote("첨부는 한 번에 " + ATT_MAX + "개까지예요."); return; }
      var total = chatFiles.reduce(function (s, x) { return s + (x.size || 0); }, 0);
      if (total + (f.size || 0) > ATT_TOTAL) { chatNote("첨부는 한 번에 1.2MB까지예요."); return; }
      chatFiles.push(f);
    });
    renderPending();
  }
  function renderPending() {
    var box = $("#chat-pending");
    if (!box) return;
    if (!chatFiles.length) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    box.innerHTML = chatFiles.map(function (f, i) {
      var thumb = f.thumb ? "<img src='" + f.thumb + "' alt=''>" : "<span aria-hidden='true'>📎</span>";
      return "<span class='ap'>" + thumb + "<span>" + esc(f.name) + "</span>" +
        "<button type='button' class='x' data-x='" + i + "' aria-label='붙인 것 빼기'>×</button></span>";
    }).join("");
  }
  function chatSend() {
    if (chatSending) return;
    var input = $("#chat-input");
    var text = String(input.value || "").replace(/^\s+|\s+$/g, "");
    if (text.length > 400) text = text.slice(0, 400);
    var files = chatFiles.slice();
    if (!text && !files.length) { chatNote("보낼 내용을 적거나 사진·파일을 붙여 주세요."); input.focus(); return; }
    if (!liveKey) { chatNote("잠금을 먼저 풀어 주세요."); return; }
    chatSending = true;
    setSending(true);
    var id = chatNewId(), to = chatTo, at = isoKST();
    var meta = files.map(function (f, i) {
      return { i: i, name: f.name, type: f.type, kind: f.kind, size: f.size, w: f.w, h: f.h, thumb: f.thumb };
    });
    chatSignIn().then(function (tok) {
      return files.reduce(function (p, f, i) {
        return p.then(function () {
          return chatEncrypt({ data: f.data, name: f.name, type: f.type })
            .then(function (env) { return putJSON(cattUrl(id, i), tok, env); });
        });
      }, Promise.resolve());
    }).then(function () {
      return chatEncrypt({ text: text, attachments: meta });
    }).then(function (env) {
      return putJSON(chatEntryUrl(id), chatAuth.token, {
        at: at, from: "boss", to: to, salt: env.salt, iv: env.iv, ciphertext: env.ciphertext
      });
    }).then(function () {
      input.value = "";
      autoGrow(input);
      chatFiles = [];
      renderPending();
      return loadChat();
    }).then(function () {
      chatNote("보냈어요 · " + chatName(to) + "에게 전달");
      pruneChat();
    }).catch(function (e) {
      chatNote("전송하지 못했어요 — " + ((e && e.message) || "연결 확인") + ". 쓰던 글은 그대로 있어요.");
    }).then(function () {
      chatSending = false;
      setSending(false);
    });
  }
  function pruneChat() {
    var ids = Object.keys(chatNode).sort(function (a, b) {
      return (Date.parse(chatNode[a].at) || 0) - (Date.parse(chatNode[b].at) || 0);
    });
    var drop = ids.slice(0, Math.max(0, ids.length - CHAT_KEEP));
    if (!drop.length) return;
    chatSignIn().then(function (tok) {
      return drop.reduce(function (p, id) {
        return p.then(function () {
          var n = (chatDecoded[id] && chatDecoded[id].attachments ? chatDecoded[id].attachments.length : 0);
          var chain = Promise.resolve();
          for (var i = 0; i < n; i++) {
            (function (k) {
              chain = chain.then(function () { return putJSON(cattUrl(id, k), tok, null); }).catch(function () {});
            })(i);
          }
          return chain.then(function () { return putJSON(chatEntryUrl(id), tok, null); }).catch(function () {});
        });
      }, Promise.resolve());
    }).catch(function () {});
  }

  /* --- 입력바 --- */
  function autoGrow(el) {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(118, Math.max(38, el.scrollHeight)) + "px";
  }
  $$("#chat-filter .cf").forEach(function (b) {
    b.addEventListener("click", function () {
      chatFilter = b.getAttribute("data-f") || "all";
      if (lastData) renderChat(lastData);
    });
  });
  $$("#chat-targets .ct").forEach(function (b) {
    b.addEventListener("click", function () {
      chatTo = b.getAttribute("data-t") || "all";
      $$("#chat-targets .ct").forEach(function (x) {
        var on = x === b;
        x.classList.toggle("on", on);
        x.setAttribute("aria-pressed", on ? "true" : "false");
      });
    });
  });
  var formEl = $("#chat-form");
  if (formEl) {
    formEl.addEventListener("submit", function (ev) { ev.preventDefault(); chatSend(); });
  }
  var inputEl = $("#chat-input");
  if (inputEl) {
    inputEl.addEventListener("input", function () { autoGrow(inputEl); });
    inputEl.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); chatSend(); }
    });
    inputEl.addEventListener("focus", function () {
      setTimeout(function () {
        var room = $("#chat-list");
        if (room) room.scrollTop = room.scrollHeight;
      }, 260);
    });
  }
  var attachEl = $("#chat-attach");
  var fileEl = $("#chat-file");
  if (attachEl && fileEl) {
    attachEl.addEventListener("click", function () { fileEl.click(); });
    fileEl.addEventListener("change", function (ev) {
      var picked = Array.prototype.slice.call(ev.target.files || []);
      ev.target.value = "";
      if (!picked.length) return;
      chatNote("사진을 줄이는 중…");
      Promise.all(picked.map(prepareFile)).then(function (list) {
        chatNote(list.filter(Boolean).length ? "붙였어요 · 보내기를 누르면 전달됩니다" : "붙이지 못했어요");
        addFiles(list);
      });
    });
  }
  var pendingEl = $("#chat-pending");
  if (pendingEl) {
    pendingEl.addEventListener("click", function (ev) {
      var x = ev.target && ev.target.closest ? ev.target.closest("[data-x]") : null;
      if (!x) return;
      chatFiles.splice(Number(x.getAttribute("data-x")), 1);
      renderPending();
    });
  }
  var checkEl = $("#chat-check");
  if (checkEl) {
    checkEl.addEventListener("click", function () {
      if (chatSending) return;
      var input = $("#chat-input");
      var prev = input.value;
      input.value = "🔔 출첵 — 지금 현황 한 줄씩 남겨 주세요.";
      chatTo = "all";
      $$("#chat-targets .ct").forEach(function (x) {
        var on = x.getAttribute("data-t") === "all";
        x.classList.toggle("on", on);
        x.setAttribute("aria-pressed", on ? "true" : "false");
      });
      chatSend();
      setTimeout(function () { if (!input.value) input.value = ""; }, 0);
      if (prev) setTimeout(function () { if (!input.value) input.value = prev; }, 0);
    });
  }
