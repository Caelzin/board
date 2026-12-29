const $ = id => document.getElementById(id);
const endpoint = params => "/api/storage/?" + new URLSearchParams(params);
let files = [];
const folders = new Set();
const statusLine = $("status");
let recipient;
if (window.opener) {
  const allowed = ["https://board.endls.ru"];
  window.addEventListener("message", event => {
    if (event.source !== window.opener || !allowed.includes(event.origin) ||
        event.data !== "endls-files-pick") return;
    recipient = event.origin;
    render();
  });
  for (const origin of allowed) window.opener.postMessage("endls-files-ready", origin);
}

async function request(params = {}, method = "GET", body) {
  const response = await fetch(endpoint(params), {method, body});
  if (response.status === 401) location.assign("/sso/login");
  if (response.status === 413) throw Error("Максимум 50 МБ на файл");
  if (!response.headers.get("content-type")?.includes("json")) throw Error("Повторите позже");
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "Повторите позже");
  return result;
}

function report(error) {
  statusLine.textContent = error.message;
}

function action(label, icon, run) {
  const button = document.createElement("button");
  button.title = label;
  button.setAttribute("aria-label", label);
  button.textContent = icon;
  button.onclick = run;
  return button;
}

function choose(current) {
  $("folder").replaceChildren(new Option("Все файлы", ""));
  $("folders").replaceChildren();
  for (const folder of [...folders].sort()) {
    $("folder").add(new Option(folder, folder));
    $("folders").append(new Option(folder, folder));
  }
  $("folder").value = current;
  render();
}

function render() {
  const items = files.filter(f => (!$("folder").value || f.folder === $("folder").value)
    && f.name.toLowerCase().includes($("search").value.toLowerCase()));
  statusLine.textContent = items.length ? items.length + " · " +
    (items.reduce((sum, f) => sum + f.size, 0) / 1048576).toFixed(2) + " МБ" : "Нет файлов";
  $("list").replaceChildren(...items.map(file => {
    const row = document.createElement("article");
    const link = document.createElement("a");
    link.href = endpoint({id:file.id});
    link.download = file.name;
    link.textContent = file.name;
    const info = document.createElement("small");
    info.textContent = [file.folder, Math.ceil(file.size/1024)+" КБ",
      new Date(file.created*1000).toLocaleDateString("ru")].filter(Boolean).join(" · ");
    link.append(info);
    if (recipient) {
      const select = action("Передать копию", "Выбрать", async () => {
        if (!confirm("Передать копию «" + file.name + "» в " + recipient + "?")) return;
        try {
          const response = await fetch(link.href);
          if (!response.ok) throw Error("Не удалось получить файл");
          const copy = new File([await response.blob()], file.name);
          window.opener.postMessage({type:"endls-files-selected",file:copy}, recipient);
        } catch (error) { report(error); }
      });
      row.append(link, select);
      return row;
    }
    const usages = document.createElement("details");
    const summary = document.createElement("summary");
    const count = file.usages?.length ?? 0;
    summary.textContent = "Использования (" + count + ")";
    usages.append(summary);
    if (count) {
      for (const { board, card, boardTitle, cardTitle } of file.usages) {
        const usage = document.createElement("a");
        usage.href = "https://board.endls.ru/?" + new URLSearchParams({ board, card });
        usage.textContent = ["Доски", boardTitle, cardTitle || "Открыть карточку"].filter(Boolean).join(" › ");
        usages.append(usage);
      }
    } else {
      const empty = document.createElement("small");
      empty.textContent = file.managed ? "Автоудаление после суток без использования" : "Нет использований";
      usages.append(empty);
    }
    const remove = action("Удалить", "×", () => {
      if (confirm("Удалить «"+file.name+"»?"))
        request({id:file.id}, "DELETE").then(refresh).catch(report);
    });
    remove.disabled = count > 0;
    row.append(link, action("Переименовать или переместить", "✎", () => {
      $("name").value = file.name;
      $("path").value = file.folder;
      document.querySelector("dialog").showModal();
      document.querySelector("form").onsubmit = async event => {
        event.preventDefault();
        try {
          await request({id:file.id, name:$("name").value, folder:$("path").value}, "POST");
          $("cancel").click();
          await refresh();
        } catch (error) { alert(error.message); }
      };
    }), remove, usages);
    return row;
  }));
}

async function refresh() {
  const result = await request();
  $("login").textContent = result.login;
  files = result.files;
  files.forEach(f => { if (f.folder) folders.add(f.folder); });
  choose($("folder").value);
}

async function upload(batch) {
  if ($("upload").disabled) return;
  $("upload").disabled = true;
  const folder = $("folder").value;
  try {
    for (const file of batch) {
      statusLine.textContent = "Загрузка · " + file.name;
      await request({name:file.name, folder}, "POST", file);
      await refresh();
    }
  } catch (error) { report(error); }
  finally { $("upload").disabled = false; $("input").value = ""; }
}

$("cancel").onclick = () => document.querySelector("dialog").close();
$("search").oninput = $("folder").onchange = render;
$("new").onclick = () => {
  const name = prompt("Папка для загрузки")?.trim();
  if (name) { folders.add(name); choose(name); }
};
$("upload").onclick = () => $("input").click();
$("input").onchange = () => upload([...$("input").files]);
document.ondragover = event => { event.preventDefault(); document.body.classList.add("drag"); };
document.ondragleave = () => document.body.classList.remove("drag");
document.ondrop = event => {
  event.preventDefault();
  document.body.classList.remove("drag");
  upload([...event.dataTransfer.files]);
};
$("leave").onclick = async () => {
  const response = await fetch("/logout", {method:"POST"});
  if (response.ok) location.replace("https://endls.ru/");
};
refresh().catch(report);
