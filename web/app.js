const find = selector => document.querySelector(selector);
const workspace = find("#workspace");
const dialog = find("#dialog");
const boardList = find("#boards");
const sidebar = find("#sidebar");
const drawer = find("#drawer");
const profile = find("#account");
const profileMenu = find("#profile-menu");
const android = / EndlsBoard\/[12]\b/.test(navigator.userAgent);
const androidSSO = navigator.userAgent.includes(" EndlsBoard/2");
const login = find("#login");
const statusLine = find("#status");
const cacheKey = "board:last";
const returnBoardKey = "board:after-sign-in";
let session = null;
let board = null;
let offline = true;
let saving = false;
let syncing = null;
let showDone = false;
let draftBlocked = false;
let offlineReady = false;
let drag = null;
let mobileView = null;
let ssoAvailable = false;
let ssoOnly = false;

if (android) {
  document.documentElement.classList.add("android");
  drawer.append(sidebar);
}

function element(tag, value = "", className = "") {
  const item = document.createElement(tag);
  item.textContent = value;
  item.className = className;
  return item;
}

function button(label, action, className = "") {
  const item = element("button", label, className);
  item.type = "button";
  item.onclick = action;
  return item;
}

function notice(message = "") {
  statusLine.textContent = message;
  statusLine.hidden = !message;
}

async function api(url, method = "GET", data = null) {
  const options = { method, signal: AbortSignal.timeout(8000) };
  if (data !== null) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  const response = await fetch("/api/" + url, options);
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function cache() {
  try {
    localStorage.setItem(cacheKey, JSON.stringify({ session, board, mobileView }));
  } catch {
    // The board still works when storage is disabled.
  }
}

function draftKey(account = session) {
  return account?.accountId ? "board:draft:" + account.accountId : null;
}

function readDraft(account = session) {
  const key = draftKey(account);
  try { return key ? JSON.parse(localStorage.getItem(key)) : null; }
  catch { return null; }
}

function signedOut() {
  session = null;
  board = null;
  mobileView = null;
  try { localStorage.removeItem(cacheKey); } catch {}
  if (dialog.open) dialog.close();
  closeNavigation();
  render();
}

function report(error) {
  if (error.status === 401) signedOut();
  if (!error.status || error.status >= 500) {
    offline = true;
    render();
  }
  notice(readDraft() && offline ? "Изменения сохранены на устройстве. Ждём подключения."
    : error.status ? error.message : "Связи с сервером нет. Можно редактировать сохранённую доску.");
}

async function flush(current, pending) {
  const url = "boards/" + pending.id;
  const data = { revision: pending.revision, content: pending.content };
  let overwritten = false;
  try { await api(url, "PUT", data); }
  catch (error) {
    if (error.status !== 409) throw error;
    await api(url, "PUT", { ...data, overwrite: true });
    overwritten = true;
  }
  if (readDraft(current)?.changeId === pending.changeId) localStorage.removeItem(draftKey(current));
  return overwritten;
}

function sync(id = board?.id) {
  if (!syncing) syncing = refreshBoard(id).finally(() => { syncing = null; });
  return syncing;
}

async function refreshBoard(id) {
  saving = true;
  try {
    let current = await api("boards");
    const pending = readDraft(current);
    let overwritten = false;
    draftBlocked = false;
    if (pending) {
      const access = current.boards.find(item => item.id === pending.id);
      if (access && ["owner", "editor"].includes(access.role)) {
        overwritten = await flush(current, pending);
        current = await api("boards");
      } else {
        draftBlocked = true;
      }
    }
    const selected = current.boards.find(item => item.id === id) || current.boards[0];
    const snapshot = selected ? await api("boards/" + selected.id) : null;
    session = current;
    board = snapshot;
    offline = false;
    offlineReady = true;
    cache();
    render();
    notice(draftBlocked ? "Доступ к черновику изменился. Черновик остался на этом устройстве."
      : overwritten ? "Конфликт синхронизации: сохранена последняя локальная версия доски." : "");
  } finally { saving = false; }
}

function canEdit() {
  return offlineReady && session?.accountId && !draftBlocked && board && ["owner", "editor"].includes(board.role);
}

async function change(update) {
  const id = board?.id;
  while (syncing) await syncing.catch(report);
  if (!canEdit() || board.id !== id) return false;
  const next = structuredClone(board.content);
  update(next);
  const pending = { id: board.id, content: next, revision: board.revision, changeId: crypto.randomUUID() };
  try { localStorage.setItem(draftKey(), JSON.stringify(pending)); }
  catch {
    notice("Устройство не смогло сохранить черновик. Освободи место и повтори.");
    return false;
  }
  board = { ...board, content: next };
  const listed = session.boards.find(item => item.id === board.id);
  if (listed) listed.title = next.title;
  cache();
  render();
  if (offline) notice("Изменения сохранены на устройстве. Ждём подключения.");
  else await sync(board.id).catch(report);
  return true;
}

function field(title, control) {
  const label = element("label", title);
  control.setAttribute("aria-label", title);
  label.append(control);
  return label;
}

function input(name, value = "", type = "text") {
  const control = element("input");
  Object.assign(control, { name, value, type, maxLength: 300 });
  return control;
}

function select(name, values, active) {
  const control = element("select");
  control.name = name;
  for (const [value, title] of values) control.add(new Option(title, value));
  control.value = active;
  return control;
}

function modal(title, fields, submit, extras = []) {
  const form = element("form");
  const actions = element("div", "", "row");
  const save = element("button", "Сохранить", "primary");
  if (submit) actions.append(save);
  actions.append(button("Закрыть", () => dialog.close()), ...extras);
  form.append(element("h2", title), ...fields, actions);
  form.onsubmit = async event => {
    event.preventDefault();
    if (!submit) return;
    save.disabled = true;
    try {
      if (await submit(Object.fromEntries(new FormData(form)))) dialog.close();
    } finally { save.disabled = false; }
  };
  dialog.replaceChildren(form);
  if (!dialog.open) dialog.showModal();
}

function ask(title, initial, action) {
  const name = input("title", initial);
  name.required = true;
  name.autofocus = true;
  modal(title, [field("Название", name)], data => {
    const value = data.title.trim();
    if (!value) {
      name.value = "";
      name.reportValidity();
      return false;
    }
    return action(value);
  });
}

function boardLink() {
  const url = new URL(location.href);
  url.searchParams.set("board", board.id);
  return url.href;
}

function passwordInput(name, autocomplete) {
  const control = input(name, "", "password");
  control.required = true;
  control.maxLength = 256;
  control.autocomplete = autocomplete;
  if (autocomplete === "new-password") control.minLength = 12;
  return control;
}

async function saveAccount(url, method, data, after) {
  try {
    const result = await api(url, method, data);
    return await after(result);
  } catch (error) {
    if (error.status === 401) signedOut();
    const form = dialog.querySelector("form");
    if (!form) { report(error); return false; }
    form.querySelector(".form-error")?.remove();
    const message = element("p", error.status ? error.message : "Сервер недоступен. Повтори попытку.", "form-error");
    message.setAttribute("role", "alert");
    form.append(message);
    return false;
  }
}

function accountForm(rename) {
  const control = rename ? input("name", session.name) : passwordInput("password", "new-password");
  control.required = true;
  if (rename) control.maxLength = 80;
  modal(rename ? "Изменить логин" : "Сменить пароль", [
    field(rename ? "Новый логин" : "Новый пароль", control),
    field("Текущий пароль", passwordInput("currentPassword", "current-password"))
  ], data => saveAccount("account", "PUT", data, async () => { await sync(); return true; }));
}

async function logout() {
  if (saving) return;
  if (readDraft()) {
    notice("Перед выходом дождись синхронизации изменений.");
    return;
  }
  try {
    await api("logout", "POST", {});
    signedOut();
    if (ssoOnly && (!android || androidSSO)) location.assign(find("#sso-login").href);
    notice();
  } catch (error) { report(error); }
}

function showProfileMenu(open) {
  profileMenu.hidden = !open;
  profile.setAttribute("aria-expanded", String(open));
}

function closeNavigation() {
  showProfileMenu(false);
  if (drawer.open) drawer.close();
}

function accountSettings() {
  const actions = [button("Изменить логин", () => accountForm(true)),
    button("Сменить пароль", () => accountForm(false))];
  if (ssoAvailable) actions.push(button("Привязать Endls", () => {
    modal("Привязать Endls", [field("Текущий пароль приложения", passwordInput("password", "current-password"))],
      data => saveAccount("sso/link", "POST", data, result => { location.assign(result.url); return true; }));
  }));
  modal("Настройки аккаунта", [], null, actions);
}

async function adminUsers() {
  try {
    const { users } = await api("admin/users");
    const list = element("div", "", "admin-list");
    for (const user of users) {
      const row = element("div", "", "account-row");
      row.append(element("strong", user.name), element("span", [
        user.admin ? "Администратор" : "Пользователь", user.active ? "" : "Заблокирован"
      ].filter(Boolean).join(" · ")));
      if (user.name !== session.name) row.append(button("Настроить", () => editUser(user)));
      list.append(row);
    }
    if (ssoOnly) {
      modal("Пользователи", [list]);
      return;
    }
    const name = input("name");
    name.required = true;
    name.maxLength = 80;
    modal("Пользователи", [list, element("h3", "Новый пользователь"), field("Логин", name),
      field("Пароль", passwordInput("password", "new-password"))], data => saveAccount(
      "admin/users", "POST", data, async () => { await adminUsers(); return false; }
    ));
  } catch (error) { report(error); }
}

function editUser(user) {
  const role = select("admin", [["false", "Пользователь"], ["true", "Администратор"]], String(!!user.admin));
  const state = select("active", [["true", "Активен"], ["false", "Заблокирован"]], String(!!user.active));
  const password = passwordInput("password", "new-password");
  password.required = false;
  const revoke = input("revoke", "1", "checkbox");
  const fields = [field("Роль", role), field("Состояние", state)];
  if (!ssoOnly) fields.push(field("Новый пароль", password));
  fields.push(field("Завершить все сеансы", revoke));
  modal(user.name, fields, data => {
    const changes = { name: user.name, admin: data.admin === "true", active: data.active === "true", revoke: !!data.revoke };
    if (data.password) changes.password = data.password;
    return saveAccount("admin/users", "PUT", changes, async () => { await adminUsers(); return false; });
  }, [button("К списку", adminUsers)]);
}

function boardMenu() {
  const fields = [];
  if (board.role === "owner" && !offline) {
    const list = element("ul");
    for (const member of board.members) list.append(element("li", member.name + " · " +
      (member.role === "editor" ? "редактирование" : "просмотр")));
    const name = input("name");
    name.required = true;
    fields.push(list, field("Логин участника", name), field("Доступ", select("role", [
      ["viewer", "Просмотр"], ["editor", "Редактирование"], ["none", "Отозвать"]
    ], "viewer")));
  }
  const extras = [
    button(showDone ? "Скрыть выполненное" : "Показать выполненное", () => {
      showDone = !showDone;
      dialog.close();
      render();
    }),
    button("Обновить", () => { dialog.close(); sync().catch(report); }),
    button("Ссылка", async () => {
      try { await navigator.clipboard.writeText(boardLink()); notice("Ссылка скопирована"); }
      catch { prompt("Ссылка на доску", boardLink()); }
    })
  ];
  if (canEdit()) extras.push(button("Переименовать", () => ask("Переименовать доску", board.content.title,
    title => change(content => { content.title = title; }))));
  if (canEdit()) for (const [key, label] of [["columns", "столбец"], ["lanes", "дорожку"]]) {
    extras.push(button("Добавить " + label, () => ask("Добавить " + label, "",
      title => change(content => { content[key].push({ id: crypto.randomUUID(), title }); }))));
  }
  if (draftBlocked && readDraft()) extras.push(button("Удалить локальный черновик", () => {
    if (!confirm("Удалить несинхронизированные изменения с этого устройства?")) return;
    localStorage.removeItem(draftKey());
    dialog.close();
    sync().catch(report);
  }, "danger"));
  modal("Меню доски", fields, fields.length ? async data => {
    try {
      await api("boards/" + board.id, "POST", { ...data, name: data.name.trim() });
      await sync();
      return true;
    } catch (error) { report(error); return false; }
  } : null, extras);
}

function editGroup(key, id) {
  const content = board.content;
  const group = content[key].find(item => item.id === id);
  const label = key === "columns" ? "столбец" : "дорожку";
  const placement = key === "columns" ? "column" : "lane";
  const extras = [];
  if (content[key].length > 1) extras.push(button("Удалить", async () => {
    const target = content[key].find(item => item.id !== id);
    if (!confirm("Удалить " + label + "? Карточки перейдут в «" + target.title + "».")) return;
    if (await change(next => {
      next[key] = next[key].filter(item => item.id !== id);
      for (const card of next.cards) if (card[placement] === id) card[placement] = target.id;
    })) dialog.close();
  }, "danger"));
  const title = input("title", group.title);
  title.required = true;
  modal("Настроить " + label, [field("Название", title)], data => data.title.trim() && change(next => {
    next[key].find(item => item.id === id).title = data.title.trim();
  }), extras);
}

function makeCard(column, lane, title) {
  return { id: crypto.randomUUID(), title, column, lane, description: "", assignee: "", due: "", subtasks: [], done: false };
}

function cardActions(card) {
  return [
    button(card.done ? "Вернуть" : "Готово", async () => {
      if (await change(next => {
        const target = next.cards.find(item => item.id === card.id);
        target.done = !target.done;
        target.completedAt = target.done ? Date.now() : 0;
      })) dialog.close();
    }),
    button("Удалить", async () => {
      if (confirm("Удалить карточку и её подзадачи?") && await change(next => {
        next.cards = next.cards.filter(item => item.id !== card.id);
      })) dialog.close();
    }, "danger")
  ];
}

function openCard(card, actionsOnly = false) {
  const editable = canEdit();
  if (actionsOnly && editable) return modal(card.title, [], null, cardActions(card));
  const content = board.content;
  const title = input("title", card.title);
  title.required = true;
  const description = element("textarea");
  Object.assign(description, { name: "description", rows: 4, value: card.description, maxLength: 20000 });
  const details = element("details");
  const preview = (card.description || "").trim().split("\n")[0].slice(0, 100);
  details.append(element("summary", preview || "Описание"), field("Описание", description));
  const assignee = input("assignee", card.assignee);
  const due = input("due", card.due, "date");
  const column = select("column", content.columns.map(item => [item.id, item.title]), card.column);
  const lane = select("lane", content.lanes.map(item => [item.id, item.title]), card.lane);
  const tasks = structuredClone(card.subtasks);
  const list = element("div", "", "done-list");
  function taskFields() {
    list.replaceChildren();
    tasks.forEach((task, index) => {
      const row = element("div", "", "row");
      const check = input("", "", "checkbox");
      check.checked = task.done;
      check.disabled = !editable;
      check.setAttribute("aria-label", "Выполнена");
      check.onchange = () => { task.done = check.checked; };
      const name = input("", task.title);
      name.setAttribute("aria-label", "Подзадача");
      name.required = true;
      name.readOnly = !editable;
      name.oninput = () => { task.title = name.value; };
      row.append(check, name);
      if (editable) {
        if (index > 0) row.append(button("Выше", () => {
          [tasks[index - 1], tasks[index]] = [task, tasks[index - 1]];
          taskFields();
        }));
        row.append(button("Убрать", () => { tasks.splice(index, 1); taskFields(); }, "danger"));
      }
      list.append(row);
    });
  }
  taskFields();
  if (!editable) {
    for (const control of [title, description, assignee, due, column, lane]) control.disabled = true;
  }
  const fields = [
    field("Название", title), details, field("Исполнитель", assignee), field("Срок", due),
    field("Столбец", column), field("Дорожка", lane), element("h3", "Подзадачи"), list
  ];
  if (editable) fields.push(button("＋ Подзадача", () => {
    tasks.push({ id: crypto.randomUUID(), title: "", done: false });
    taskFields();
    list.lastElementChild.querySelector("input[type=text]").focus();
  }));
  modal("Карточка", fields, editable ? data => {
    if (!data.title.trim() || tasks.some(task => !task.title.trim())) return false;
    return change(next => Object.assign(next.cards.find(item => item.id === card.id), {
      ...data, title: data.title.trim(), subtasks: tasks.map(task => ({ ...task, title: task.title.trim() }))
    }));
  } : null, editable ? [button("⋯", () => openCard(card, true))] : []);
}

function move(destination, target) {
  const source = drag;
  if (!source || !canEdit()) return;
  if (source.task && (!target || source.card === target.id && source.task === destination.task)) return;
  if (!source.task && source.card === target?.id) return;
  change(content => {
    const origin = content.cards.find(item => item.id === source.card);
    if (source.task) {
      const to = content.cards.find(item => item.id === target.id);
      const index = origin.subtasks.findIndex(item => item.id === source.task);
      const [task] = origin.subtasks.splice(index, 1);
      const position = to.subtasks.findIndex(item => item.id === destination.task);
      to.subtasks.splice(position < 0 ? to.subtasks.length : position, 0, task);
      return;
    }
    origin.column = destination.column;
    origin.lane = destination.lane || origin.lane;
    content.cards.splice(content.cards.indexOf(origin), 1);
    const position = content.cards.findIndex(item => item.id === target?.id);
    content.cards.splice(position < 0 ? content.cards.length : position, 0, origin);
  });
}

function draggable(item, source) {
  item.draggable = true;
  item.ondragstart = event => {
    event.stopPropagation();
    event.dataTransfer.setData("text/plain", source.task || source.card);
    event.dataTransfer.effectAllowed = "move";
    drag = source;
  };
  item.ondragend = () => { drag = null; };
}

function dropzone(item, destination, target) {
  item.boardDrop = { destination, target };
  item.ondragover = event => {
    if (!drag || drag.task && !target) return;
    event.preventDefault();
    event.stopPropagation();
    item.classList.add("over");
  };
  item.ondragleave = () => item.classList.remove("over");
  item.ondrop = event => {
    if (!drag || drag.task && !target) return;
    event.preventDefault();
    event.stopPropagation();
    item.classList.remove("over");
    move(destination, target);
  };
}

function touchHandle(source, label) {
  const handle = button("⠿", () => {}, "touch-handle");
  handle.setAttribute("aria-label", label);
  let hovered;
  function clear() {
    hovered?.classList.remove("over");
    hovered = null;
    drag = null;
  }
  handle.onpointerdown = event => {
    if (event.pointerType === "mouse") return;
    handle.setPointerCapture(event.pointerId);
    drag = source;
  };
  handle.onpointermove = event => {
    if (drag !== source) return;
    hovered?.classList.remove("over");
    const node = document.elementFromPoint(event.clientX, event.clientY);
    hovered = node?.closest(source.task ? ".sublist li, .card" : ".card, .cell, .mobile-column");
    if (hovered?.boardDrop) hovered.classList.add("over");
    const scroller = android ? node?.closest(".mobile-columns") : handle.closest(".scroller");
    const bounds = scroller?.getBoundingClientRect();
    if (bounds && event.clientX > bounds.right - 32) scroller.scrollLeft += 22;
    if (bounds && event.clientX < bounds.left + 32) scroller.scrollLeft -= 22;
    if (android && event.clientY > innerHeight - 38) window.scrollBy(0, 20);
  };
  handle.onpointerup = () => {
    if (drag === source && hovered?.boardDrop) move(hovered.boardDrop.destination, hovered.boardDrop.target);
    clear();
  };
  handle.onpointercancel = clear;
  return handle;
}

function cardView(card) {
  const item = element("article", "", card.done ? "card completed" : "card");
  const title = button(card.title, () => { if (!dialog.open) openCard(card); }, "card-title");
  const heading = element("div", "", "card-heading");
  heading.append(title);
  if (canEdit() && !card.done) heading.append(touchHandle({ card: card.id }, "Перетащить карточку"));
  item.append(heading);
  if (!card.done && (card.assignee || card.due || card.subtasks.length)) {
    const meta = element("div", "", "card-meta");
    if (card.assignee) meta.append(element("span", card.assignee, "card-assignee"));
    if (card.due) meta.append(element("span", new Date(card.due + "T12:00:00").toLocaleDateString("ru", { day: "numeric", month: "short" })));
    if (card.subtasks.length) {
      const progress = element("span", card.subtasks.filter(task => task.done).length + "/" + card.subtasks.length);
      progress.setAttribute("aria-label", "Выполнено подзадач " + progress.textContent);
      meta.append(progress);
    }
    item.append(meta);
  }
  if (card.subtasks.length && !card.done) {
    const list = element("ul", "", "sublist");
    for (const task of card.subtasks) {
      const row = element("li");
      const check = input("", "", "checkbox");
      check.checked = task.done;
      check.disabled = !canEdit();
      check.setAttribute("aria-label", task.title);
      check.onchange = async () => {
        const checked = check.checked;
        check.checked = task.done;
        await change(next => { next.cards.find(entry => entry.id === card.id).subtasks
          .find(entry => entry.id === task.id).done = checked; });
      };
      row.append(check, element("span", task.title, task.done ? "checked" : ""));
      if (canEdit() && !card.done) {
        draggable(row, { card: card.id, task: task.id });
        dropzone(row, { ...card, task: task.id }, card);
        row.append(touchHandle({ card: card.id, task: task.id }, "Перетащить подзадачу"));
      }
      list.append(row);
    }
    const checklist = element("details", "", "card-checklist");
    checklist.append(element("summary", "Подзадачи"), list);
    item.append(checklist);
  }
  if (canEdit()) {
    if (!card.done) {
      draggable(item, { card: card.id });
      dropzone(item, card, card);
    }
    let timer;
    let start;
    const stop = () => clearTimeout(timer);
    title.onpointerdown = event => {
      if (event.pointerType === "mouse") return;
      start = [event.clientX, event.clientY];
      timer = setTimeout(() => openCard(card, true), 550);
    };
    title.onpointermove = event => {
      if (start && Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 8) stop();
    };
    title.onpointerup = title.onpointercancel = title.onpointerleave = stop;
    title.oncontextmenu = event => { event.preventDefault(); stop(); openCard(card, true); };
  }
  return item;
}
function renderNavigation() {
  sidebar.hidden = !session;
  const focused = boardList.contains(document.activeElement) ? document.activeElement.href : null;
  boardList.replaceChildren();
  if (!session) return;
  for (const item of session.boards) {
    const link = element("a", item.title, "board-link");
    link.href = "/?board=" + encodeURIComponent(item.id);
    if (item.id === board?.id) link.setAttribute("aria-current", "page");
    link.onclick = event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (item.id === board?.id) { closeNavigation(); return; }
      if (offline) { closeNavigation(); notice("Эту доску можно открыть после подключения."); return; }
      if (saving) return;
      closeNavigation();
      sync(item.id).then(() => {
        if (board?.id === item.id) history.replaceState(null, "", link.href);
      }).catch(report);
    };
    boardList.append(link);
    if (link.href === focused) link.focus({ preventScroll: true });
  }
  find("#new-board").disabled = offline;
  find("#profile-name").textContent = session.name;
  find("#profile-initial").textContent = Array.from(session.name)[0]?.toUpperCase() || "";
  profile.setAttribute("aria-label", "Профиль: " + session.name);
  find("#account-settings").disabled = offline;
  find("#administration").hidden = !session.admin;
  find("#administration").disabled = offline;
}

function drawerButton() {
  const trigger = button("", () => {
    drawer.showModal();
    trigger.setAttribute("aria-expanded", "true");
  }, "icon-button burger");
  trigger.id = "open-drawer";
  trigger.setAttribute("aria-label", "Открыть меню");
  trigger.setAttribute("aria-controls", "drawer");
  trigger.setAttribute("aria-expanded", String(drawer.open));
  trigger.append(element("span"));
  return trigger;
}

function configureGroup(key, group) {
  const label = key === "columns" ? "столбец " : "дорожку ";
  const action = button("⋯", () => editGroup(key, group.id), "icon-button group-action");
  action.setAttribute("aria-label", "Настроить " + label + group.title);
  return action;
}

function laneSeparator(lane) {
  const row = element("div", "", "lane-heading");
  const caption = element("div", "", "lane-caption");
  caption.append(element("h2", lane.title));
  if (canEdit()) caption.append(configureGroup("lanes", lane));
  row.append(caption);
  return row;
}

function boardCell(column, lane, entries) {
  const cell = element("section", "", "cell");
  cell.setAttribute("aria-label", lane.title + " · " + column.title);
  const own = entries.filter(item => item.column === column.id && item.lane === lane.id);
  for (const card of own.filter(item => !item.done)) cell.append(cardView(card));
  if (showDone) {
    const completed = own.filter(item => item.done).sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0));
    for (const card of completed) cell.append(cardView(card));
  }
  if (canEdit()) {
    cell.append(button("＋ Карточка", () => ask("Новая карточка", "", name => change(next => {
      next.cards.push(makeCard(column.id, lane.id, name));
    }))));
    dropzone(cell, { column: column.id, lane: lane.id });
  }
  return cell;
}

function renderTable(columns, lanes, cards) {
  const scroller = element("div", "", "scroller");
  const grid = element("div", "", "grid");
  grid.style.gridTemplateColumns = "repeat(" + columns.length + ", minmax(13rem, 1fr))";
  for (const column of columns) {
    const heading = element("div", "", "column-heading");
    heading.append(element("h2", column.title));
    if (canEdit()) heading.append(configureGroup("columns", column));
    grid.append(heading);
  }
  for (const lane of lanes) {
    grid.append(laneSeparator(lane));
    for (const column of columns) grid.append(boardCell(column, lane, cards));
  }
  scroller.append(grid);
  return scroller;
}

function renderAndroid(columns, lanes, cards) {
  const view = element("div", "", "mobile-board");
  const strip = element("div", "", "mobile-strip");
  const tabs = element("nav", "", "mobile-columns");
  tabs.setAttribute("aria-label", "Столбцы доски");
  const selected = columns.find(column => mobileView?.board === board.id && column.id === mobileView.column) || columns[0];
  mobileView = { board: board.id, column: selected.id };
  for (const column of columns) {
    const tab = button(column.title, () => {
      if (column.id === selected.id) return;
      mobileView = { board: board.id, column: column.id };
      cache();
      render();
      find('.mobile-column[aria-pressed="true"]')?.focus({ preventScroll: true });
    }, "mobile-column");
    tab.setAttribute("aria-pressed", String(column.id === selected.id));
    if (canEdit()) dropzone(tab, { column: column.id });
    tabs.append(tab);
  }
  strip.append(tabs);
  if (canEdit()) strip.append(configureGroup("columns", selected));
  view.append(strip);
  for (const lane of lanes) view.append(laneSeparator(lane), boardCell(selected, lane, cards));
  requestAnimationFrame(() => {
    const active = tabs.querySelector('[aria-pressed="true"]');
    if (active && active.offsetLeft + active.offsetWidth > tabs.clientWidth) {
      tabs.scrollLeft = active.offsetLeft + active.offsetWidth - tabs.clientWidth;
    }
  });
  return view;
}

function render() {
  login.hidden = !!session;
  workspace.hidden = !session;
  renderNavigation();
  if (!session) return;
  const toolbar = element("div", "", "toolbar");
  if (android) toolbar.append(drawerButton());
  toolbar.append(element("h1", board?.content.title || "Доски"));
  if (!board) {
    workspace.replaceChildren(toolbar, element("p", "Создай доску или попроси владельца открыть доступ.", "empty-board"));
    return;
  }
  const settings = button("⚙", boardMenu, "icon-button board-settings");
  settings.setAttribute("aria-label", "Меню доски");
  toolbar.append(settings);
  const { columns, lanes, cards } = board.content;
  const previousScroll = workspace.querySelector(".scroller")?.scrollLeft || 0;
  const content = android ? renderAndroid(columns, lanes, cards) : renderTable(columns, lanes, cards);
  workspace.replaceChildren(toolbar, content);
  if (!android) content.scrollLeft = previousScroll;
}

find("#close-drawer").onclick = closeNavigation;
drawer.addEventListener("click", event => { if (event.target === drawer) closeNavigation(); });
drawer.addEventListener("close", () => {
  showProfileMenu(false);
  const trigger = find("#open-drawer");
  trigger?.setAttribute("aria-expanded", "false");
  if (!dialog.open) trigger?.focus({ preventScroll: true });
});
profile.onclick = () => showProfileMenu(profileMenu.hidden);
document.addEventListener("click", event => {
  if (!profileMenu.hidden && !event.target.closest(".sidebar-footer")) showProfileMenu(false);
});
function closeProfileMenu() {
  if (profileMenu.hidden) return false;
  showProfileMenu(false);
  profile.focus({ preventScroll: true });
  return true;
}
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && closeProfileMenu()) event.preventDefault();
});
window.closeBoardOverlay = () => {
  if (dialog.open) { dialog.close(); return true; }
  if (closeProfileMenu()) return true;
  if (drawer.open) { drawer.close(); return true; }
  return false;
};
find("#account-settings").onclick = () => { closeNavigation(); accountSettings(); };
find("#administration").onclick = () => { closeNavigation(); adminUsers(); };
find("#logout").onclick = () => { closeNavigation(); logout(); };
find("#new-board").onclick = () => {
  if (saving) return;
  closeNavigation();
  ask("Новая доска", "", async title => {
    try {
      const result = await api("boards", "POST", { title });
      await sync(result.id);
      if (board?.id === result.id) history.replaceState(null, "", "/?board=" + encodeURIComponent(result.id));
      return true;
    } catch (error) { report(error); return false; }
  });
};
login.onsubmit = async event => {
  event.preventDefault();
  if (ssoOnly) return;
  const submit = login.querySelector("button");
  submit.disabled = true;
  try {
    await api("login", "POST", Object.fromEntries(new FormData(login)));
    login.reset();
    await sync(new URLSearchParams(location.search).get("board"));
    if (android) location.reload();
  } catch (error) { report(error); }
  finally { submit.disabled = false; }
};

try {
  const saved = JSON.parse(localStorage.getItem(cacheKey));
  if (saved?.session) {
    ({ session, board, mobileView = null } = saved);
    offlineReady = !!session.accountId;
    const pending = readDraft();
    if (board && pending?.id === board.id) board.content = pending.content;
  }
} catch {}
render();
if (session) notice("Последняя сохранённая доска. Проверяем подключение…");
const startupUrl = new URL(location.href);
const ssoOutcome = startupUrl.searchParams.get("sso");
const ssoConfig = api("sso").then(result => {
  ssoOnly = result.required === true;
  ssoAvailable = !android && !ssoOnly && result.enabled === true;
  login.querySelectorAll("[data-local-login]").forEach(control => { control.hidden = ssoOnly; });
  login.querySelectorAll("input").forEach(control => { control.disabled = ssoOnly; });
  find("#account-settings").hidden = ssoOnly;
  const link = find("#sso-login");
  if (androidSSO) link.href = "/sso/android/start";
  link.hidden = result.enabled !== true || (android && !androidSSO);
  find("#sso-android-update").hidden = !(ssoOnly && android && !androidSSO);
}).catch(error => { if (!session) report(error); });
let requestedBoard = startupUrl.searchParams.get("board");
try { requestedBoard ||= sessionStorage.getItem(returnBoardKey); } catch {}
sync(requestedBoard || board?.id).then(() => {
  try { sessionStorage.removeItem(returnBoardKey); } catch {}
}).catch(async error => {
  if (error.status !== 401) return report(error);
  signedOut();
  notice();
  await ssoConfig;
  if (ssoOnly && requestedBoard) {
    try { sessionStorage.setItem(returnBoardKey, requestedBoard); } catch {}
  }
  if (ssoOnly && !android && !ssoOutcome) location.replace("/sso/login");
}).finally(() => {
  if (!ssoOutcome) return;
  startupUrl.searchParams.delete("sso");
  history.replaceState(null, "", startupUrl);
  if (ssoOutcome !== "android") notice(ssoOutcome === "linked" ? "Аккаунт Endls привязан." : "Вход через Endls не завершён. Попробуй ещё раз.");
});
function retryDraft() {
  if (session && !saving && readDraft() && !draftBlocked) sync().catch(report);
}
window.addEventListener("online", () => { if (session) sync().catch(report); });
window.addEventListener("focus", retryDraft);
setInterval(retryDraft, 15000);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
