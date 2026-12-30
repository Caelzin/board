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
const columnTabs = android && !navigator.userAgent.includes(" BoardTable/1");
const login = find("#login");
const statusLine = find("#status");
const cacheKey = "board:last";
const returnBoardKey = "board:after-sign-in";
const inviteKey = "board:invite";
const narrowScreen = matchMedia("(max-width: 720px)");
let session = null;
let board = null;
let offline = true;
let syncing = null;
let expandedColumns = [];
let draftBlocked = false;
let draftConflict = null;
let offlineReady = false;
let drag = null;
let suppressColumnDragClick = false;
let creationDraft = null;
const boardSortables = [];
workspace.addEventListener("pointerdown", () => { suppressColumnDragClick = false; }, true);
workspace.addEventListener("click", event => {
  if (!suppressColumnDragClick || !event.detail) return;
  suppressColumnDragClick = false;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);
let signingOut = false;
let mobileView = null;
let ssoAvailable = false;
let ssoOnly = false;

if (android) document.documentElement.classList.add("android");

function useDrawer() { return android || narrowScreen.matches; }

function placeSidebar() {
  if (useDrawer()) drawer.append(sidebar);
  else {
    if (drawer.open) drawer.close();
    find("#shell").prepend(sidebar);
  }
}
placeSidebar();

function element(tag, value = "", className = "") {
  const item = document.createElement(tag);
  item.textContent = value;
  item.className = className;
  return item;
}

function lineIcon(path, className = "") {
  const namespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(namespace, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("class", "line-icon " + className);
  icon.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(namespace, "path");
  shape.setAttribute("d", path);
  icon.append(shape);
  return icon;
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
    localStorage.setItem(cacheKey, JSON.stringify({ session, board, mobileView, expandedColumns }));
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
  if (inbox.open) inbox.close();
  session = null;
  board = null;
  mobileView = null;
  expandedColumns = [];
  creationDraft = null;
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
  await api(url, "PUT", { revision: pending.revision, content: pending.content });
  if (readDraft(current)?.changeId === pending.changeId) localStorage.removeItem(draftKey(current));
}

function sync(id = board?.id) {
  if (!syncing) syncing = refreshBoard(id).finally(() => { syncing = null; });
  return syncing;
}

async function refreshBoard(id) {
  const url = "boards?active=" + encodeURIComponent(id || "");
  let { board: snapshot, ...current } = await api(url);
  const pending = readDraft(current);
  if (drag && !pending && id === board?.id) return;
  const wasBlocked = draftBlocked;
  const wasOffline = offline;
  draftBlocked = false;
  if (pending) {
    const access = current.boards.find(item => item.id === pending.id);
    draftBlocked = draftConflict === pending.changeId || !access || !["owner", "editor"].includes(access.role);
    if (!draftBlocked) {
      try {
        await flush(current, pending);
        ({ board: snapshot, ...current } = await api(url));
      } catch (error) {
        if (error.status !== 409) throw error;
        draftBlocked = true;
        draftConflict = pending.changeId;
      }
    }
  }
  if (inbox.open && session?.accountId !== current.accountId) inbox.close();
  const inboxChanged = current.inbox?.latest !== session?.inbox?.latest ||
    current.inbox?.unread !== session?.inbox?.unread ||
    (inbox.open && JSON.stringify(current.boards) !== JSON.stringify(session?.boards));
  if (session) session.inbox = current.inbox;
  const changed = !offlineReady || wasOffline || draftBlocked !== wasBlocked ||
    JSON.stringify(current) !== JSON.stringify(session) ||
    snapshot?.id !== board?.id || snapshot?.role !== board?.role ||
    (snapshot?.revision !== board?.revision && (!pending || JSON.stringify(snapshot?.content) !== JSON.stringify(board?.content))) ||
    JSON.stringify(snapshot?.assignees) !== JSON.stringify(board?.assignees) ||
    JSON.stringify(snapshot?.displayNames) !== JSON.stringify(board?.displayNames) ||
    JSON.stringify(snapshot?.commentCounts) !== JSON.stringify(board?.commentCounts) ||
    JSON.stringify(snapshot?.members) !== JSON.stringify(board?.members);
  session = current;
  board = snapshot;
  offline = false;
  offlineReady = true;
  if (changed || pending) cache();
  if (changed) render();
  if (inboxChanged) {
    showBadge();
    if (inbox.open) loadInbox();
  }
  if (draftBlocked) notice(draftConflict === pending?.changeId
    ? "Доску изменили на другом устройстве. Локальный черновик сохранён."
    : "Доступ к черновику изменился. Черновик остался на этом устройстве.");
  else if (wasBlocked || wasOffline || pending) notice();
}

function canEdit() {
  return offlineReady && session?.accountId && !draftBlocked && board && ["owner", "editor"].includes(board.role);
}

async function change(update, redraw = render) {
  const id = board?.id;
  while (syncing) await syncing.catch(report);
  if (!canEdit() || board.id !== id) return false;
  const next = structuredClone(board.content);
  if (update(next) === false) return false;
  const pending = { id, content: next, revision: board.revision, changeId: crypto.randomUUID() };
  try { localStorage.setItem(draftKey(), JSON.stringify(pending)); }
  catch {
    notice("Устройство не смогло сохранить черновик. Освободи место и повтори.");
    return false;
  }
  board = { ...board, content: next };
  const listed = session.boards.find(item => item.id === board.id);
  if (listed) listed.title = next.title;
  cache();
  redraw();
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

function modal(title, fields, submit, extras = [], lockFields = false) {
  const form = element("form");
  const actions = element("div", "", "row");
  const save = element("button", "Сохранить", "primary");
  if (submit) actions.append(save);
  const close = button("×", () => dialog.close(), "icon-button dialog-close");
  close.setAttribute("aria-label", "Закрыть");
  close.title = "Закрыть";
  if (title) {
    const header = element("div", "", "dialog-header");
    header.append(element("h2", title), close);
    form.append(header);
  } else {
    form.classList.add("card-dialog");
    form.append(close);
  }
  actions.append(...extras);
  form.append(...fields);
  if (submit || extras.length) form.append(actions);
  form.onsubmit = async event => {
    event.preventDefault();
    if (!submit || save.disabled) return;
    const data = Object.fromEntries(new FormData(form));
    const controls = lockFields ? [...form.querySelectorAll("input, select, textarea, button:not(.dialog-close)")] : [save];
    const enabled = controls.filter(control => !control.disabled);
    for (const control of enabled) control.disabled = true;
    try {
      if (await submit(data) && dialog.open && dialog.firstElementChild === form) dialog.close();
    } finally {
      for (const control of enabled) control.disabled = false;
    }
  };
  dialog.setAttribute("aria-label", title || "Карточка");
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
  if (signingOut) return;
  signingOut = true;
  try {
    while (syncing) await syncing.catch(report);
    if (readDraft()) {
      notice("Перед выходом дождись синхронизации изменений.");
      return;
    }
    await api("logout", "POST", {});
    signedOut();
    if (ssoOnly && (!android || androidSSO)) location.assign(find("#sso-login").href);
    notice();
  } catch (error) { report(error); }
  finally { signingOut = false; }
}

function showProfileMenu(open) {
  profileMenu.hidden = !open;
  profile.setAttribute("aria-expanded", String(open));
}

function closeNavigation() {
  showProfileMenu(false);
  if (drawer.open) drawer.close();
}

async function tokenSettings() {
  const rights = { read: "Чтение", write: "Изменение", delete: "Удаление" };
  const list = element("div", "", "done-list");
  const error = element("div", "", "form-error");
  error.setAttribute("role", "alert");
  const docs = element("a", "OpenAPI");
  docs.href = "/openapi.json";
  docs.target = "_blank";
  docs.rel = "noopener";
  function failure(e) {
    error.textContent = e.status ? e.message : "Нет связи. Попробуй ещё раз.";
  }
  function create() {
    const label = input("label");
    label.required = true;
    label.maxLength = 80;
    const days = input("days", "30", "number");
    Object.assign(days, { min: 1, max: 365, required: true });
    const scopes = element("div", "", "row");
    for (const [key, title] of Object.entries(rights)) {
      const box = input(key, "yes", "checkbox");
      box.checked = key === "read";
      scopes.append(field(title, box));
    }
    error.textContent = "";
    modal("Новый API-токен", [field("Название", label), field("Срок в днях", days), scopes,
      element("small", "Действует на всех доступных тебе досках в пределах твоих прав."), error], async data => {
      const selected = Object.keys(rights).filter(key => data[key]);
      if (!selected.length) { error.textContent = "Выбери права"; return; }
      try {
        const result = await api("tokens", "POST", { label: data.label, days: Number(data.days), scopes: selected });
        if (!dialog.open || !dialog.contains(label)) return;
        const secret = input("token", result.token);
        secret.readOnly = true;
        secret.autocomplete = "off";
        const copy = button("Скопировать", async () => {
          try { await navigator.clipboard.writeText(secret.value); copy.textContent = "Скопировано"; }
          catch { secret.select(); }
        });
        modal("API-токен", [field("Сохрани токен. Повторно он не появится.", secret)], null,
          [copy, button("Готово", tokenSettings)]);
        dialog.addEventListener("close", () => { secret.value = ""; }, { once: true });
      } catch (e) { failure(e); }
    }, [button("Назад", tokenSettings)], true);
  }
  modal("API-токены", [list, error], null, [button("Создать", create, "primary"), docs]);
  try {
    const tokens = await api("tokens");
    if (!tokens.length) list.append(element("small", "Нет токенов"));
    for (const token of tokens) {
      const row = element("div", "", "token-row");
      const info = element("div");
      const expires = new Date(token.expires * 1000);
      const used = token.used ? new Date(token.used * 1000).toLocaleString("ru") : "никогда";
      info.append(element("strong", token.label), element("small", token.scopes.map(s => rights[s]).join(", ")),
        element("small", (expires <= new Date() ? "Истёк " : "До ") + expires.toLocaleString("ru")),
        element("small", "Последний запрос — " + used));
      const revoke = button("Отозвать", async () => {
        if (!confirm("Отозвать токен «" + token.label + "»?")) return;
        try {
          await api("tokens/" + token.id, "DELETE");
          if (dialog.open && dialog.contains(row)) await tokenSettings();
        } catch (e) { failure(e); }
      }, "danger");
      row.append(info, revoke);
      list.append(row);
    }
  } catch (e) { failure(e); list.append(button("Повторить", tokenSettings)); }
}

function accountSettings() {
  const actions = [button("Изменить логин", () => accountForm(true)),
    button("Сменить пароль", () => accountForm(false))];
  if (ssoAvailable) actions.push(button("Привязать Endls", () => {
    modal("Привязать Endls", [field("Текущий пароль канбана", passwordInput("password", "current-password"))],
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
  const snapshot = board;
  const owner = snapshot.role === "owner";
  const fields = [];
  if (owner) fields.push(accessSettings(snapshot));
  if (draftBlocked && readDraft()) fields.push(button("Удалить локальный черновик", () => {
    if (!confirm("Удалить несинхронизированные изменения с этого устройства?")) return;
    localStorage.removeItem(draftKey());
    dialog.close();
    sync().catch(report);
  }, "danger"));
  const error = element("div");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const showError = message => {
    error.textContent = message;
    error.hidden = false;
    return false;
  };
  const actions = [];
  if (owner && !offline) {
    const link = input("");
    link.readOnly = true;
    const linkField = field("Ссылка с правом редактирования", link);
    linkField.hidden = true;
    const share = button("Поделиться доской", async () => {
      share.disabled = true;
      error.hidden = true;
      try {
        const { token } = await api("boards/" + snapshot.id + "/invite", "POST", {});
        link.value = location.origin + "/#invite=" + encodeURIComponent(token);
        linkField.hidden = false;
        try { await navigator.clipboard.writeText(link.value); }
        catch { link.focus(); link.select(); }
      } catch (failure) { showError(failure.message || "Не удалось создать приглашение."); }
      finally { share.disabled = false; }
    });
    fields.push(settingsSection("Приглашение", [share, linkField]));
  }
  if (!offline) {
    const remove = button(owner ? "Удалить доску" : "Покинуть доску", async () => {
      if (owner && !confirm("Удалить доску «" + snapshot.content.title + "» со всеми карточками? Восстановить её не получится.")) return;
      if (!owner && !confirm("Покинуть доску «" + snapshot.content.title + "»?")) return;
      const form = dialog.firstElementChild;
      const account = session;
      remove.disabled = true;
      error.hidden = true;
      try {
        while (syncing) await syncing.catch(report);
        if (!account || session?.accountId !== account.accountId) return;
        if (!owner && readDraft(account)?.id === snapshot.id) {
          showError("Дождись сохранения изменений перед выходом с доски.");
          return;
        }
        await api("boards/" + snapshot.id + (owner ? "" : "/leave"), owner ? "DELETE" : "POST", {});
        while (syncing) await syncing.catch(report);
        if (readDraft(account)?.id === snapshot.id) localStorage.removeItem(draftKey(account));
        if (session?.accountId !== account.accountId) return;
        session.boards = session.boards.filter(item => item.id !== snapshot.id);
        if (board?.id === snapshot.id) board = null;
        if (new URL(location.href).searchParams.get("board") === snapshot.id) {
          history.replaceState(null, "", "/");
        }
        if (mobileView?.board === snapshot.id) mobileView = null;
        if (dialog.open && dialog.firstElementChild === form) dialog.close();
        cache();
        render();
        await sync().catch(report);
      } catch (failure) {
        if (failure.status === 401) signedOut();
        else showError(failure.message || "Не удалось выполнить действие.");
      } finally { remove.disabled = false; }
    }, "danger");
    actions.push(remove);
  }
  fields.push(error);
  modal("Меню доски", fields, null, actions);
}

function renameBoard(snapshot) {
  const rename = title => board?.id === snapshot.id && change(next => { next.title = title; });
  if (snapshot.role !== "owner") return ask("Переименовать доску", snapshot.content.title, rename);

  const title = input("title", snapshot.content.title);
  title.required = title.autofocus = true;
  const initialDescription = snapshot.content.description || "";
  const description = element("textarea");
  Object.assign(description, { name: "description", rows: 3, value: initialDescription, maxLength: 20000 });
  modal("Переименовать доску", [field("Название", title), field("Описание", description)], data => {
    const name = data.title.trim();
    const notes = data.description.trim();
    if (!name || board?.id !== snapshot.id || board.role !== "owner") return false;
    return change(next => {
      if (name !== snapshot.content.title) next.title = name;
      if (notes !== initialDescription) next.description = notes;
    });
  });
}

function settingsSection(title, fields) {
  const section = element("section", "", "settings-section");
  section.append(element("h3", title), ...fields);
  return section;
}

function accessSettings(snapshot) {
  const owner = session.name;
  const list = element("ul", "", "settings-members");
  const name = input("");
  name.autocomplete = "off";
  name.maxLength = 90;
  name.placeholder = "Имя или логин";
  const role = select("", [["viewer", "Просмотр"], ["editor", "Редактирование"], ["none", "Отозвать"]], "viewer");
  const editor = element("div", "", "settings-member-editor");
  const results = element("ul", "", "settings-members member-results");
  const message = element("p", "", "form-error");
  message.setAttribute("role", "status");
  editor.hidden = true;
  message.hidden = true;
  let selected = null;
  let searchTimer;
  let searchVersion = 0;
  const feedback = text => {
    message.textContent = text;
    message.hidden = !text;
  };
  const clearSearch = () => {
    clearTimeout(searchTimer);
    ++searchVersion;
    results.replaceChildren();
    feedback("");
  };
  const choose = person => {
    selected = person;
    name.value = person.name;
    save.disabled = false;
    clearSearch();
    role.focus();
  };
  const open = member => {
    if (name.disabled) return;
    clearSearch();
    selected = member || null;
    name.value = member ? member.displayName || personLabel(member.name, snapshot) : "";
    role.value = member?.role || "viewer";
    role.options[2].hidden = !member;
    role.options[2].disabled = !member;
    name.readOnly = !!member;
    save.disabled = !member;
    editor.hidden = false;
    (member ? role : name).focus();
  };
  const close = () => {
    clearSearch();
    editor.hidden = true;
    add.focus();
  };
  const save = button("Сохранить доступ", async () => {
    if (!selected || save.disabled) return;
    const person = selected;
    save.disabled = name.disabled = role.disabled = cancel.disabled = true;
    feedback("");
    try {
      const { members } = await api("boards/" + snapshot.id, "POST", {
        name: person.name, role: role.value, ...(person.id ? { subject: person.id } : {})
      });
      draw(members);
      close();
      pollBoard();
    } catch (error) {
      if (error.status === 401) signedOut();
      else feedback(error.status ? error.message : "Нет связи с сервером. Повтори попытку.");
    } finally {
      save.disabled = name.disabled = role.disabled = cancel.disabled = false;
    }
  }, "primary");
  const cancel = button("Отмена", close);
  const controls = element("div", "", "row");
  controls.append(save, cancel);
  editor.append(field("Поиск по Endls", name), results, field("Права", role), controls, message);
  name.oninput = () => {
    clearSearch();
    selected = null;
    save.disabled = true;
    const term = name.value.trim();
    if (term.length < 2) return;
    const version = searchVersion;
    searchTimer = setTimeout(async () => {
      try {
        const { people } = await api("boards/" + snapshot.id + "/participants?q=" + encodeURIComponent(term));
        if (version !== searchVersion || !dialog.open || !editor.isConnected) return;
        if (!people.length) feedback("В Endls ничего не найдено");
        for (const person of people) {
          const row = element("li");
          const text = person.displayName && person.displayName !== person.name
            ? person.displayName + " · " + person.name : person.name;
          row.append(button(text, () => choose(person), "settings-member"));
          results.append(row);
        }
      } catch (error) {
        if (version === searchVersion) feedback(error.status ? error.message : "Нет связи с каталогом Endls");
      }
    }, 250);
  };
  name.onkeydown = event => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (selected) save.click();
    else results.querySelector("button")?.focus();
  };
  const add = button("＋ Добавить участника", () => open(), "add-action");
  function draw(members) {
    list.replaceChildren(element("li", personLabel(owner, snapshot) + " · Владелец"));
    for (const member of members) {
      const row = element("li");
      const description = (member.displayName || personLabel(member.name, snapshot)) +
        " · " + (member.role === "editor" ? "Редактирование" : "Просмотр");
      if (offline) row.textContent = description;
      else row.append(button(description, () => open(member), "settings-member"));
      list.append(row);
    }
  }
  draw(snapshot.members || []);
  return settingsSection("Доступ", offline ? [list] : [list, add, editor]);
}

function makeCard(column, lane, title) {
  return { id: crypto.randomUUID(), title, column, lane, description: "", assignees: [], due: "", subtasks: [], done: false };
}

function setCardDone(card, done) {
  if (Boolean(card.done) === done) return;
  card.done = done;
  card.completedAt = done ? Date.now() : 0;
}

function cardAssignees(card) { return card.assignees || (card.assignee ? [card.assignee] : []); }

function personLabel(name, snapshot = board) {
  return snapshot?.displayNames && Object.hasOwn(snapshot.displayNames, name) ? snapshot.displayNames[name] : name;
}

function assigneeTag(name, action) {
  const classes = "card-assignee" + (action ? " assignee-chip" : name === session?.name ? "" : " other-assignee");
  const label = personLabel(name);
  return action ? button(label, action, classes) : element("span", label, classes);
}

function assigneeChips(card, editable, onChange) {
  const section = element("div", "", "card-assignees");
  const list = element("div", "", "assignee-chips");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "Исполнители");
  const selected = new Set(cardAssignees(card));
  const label = element("span", "Исполнители (" + selected.size + ")");
  section.append(label, list);
  const people = editable ? new Set([...(board.assignees || []), ...selected]) : selected;
  for (const name of people) {
    const chip = assigneeTag(name, editable ? () => {
      const add = !selected.has(name);
      if (add && !board.assignees?.includes(name)) return;
      if (add) selected.add(name);
      else selected.delete(name);
      label.textContent = "Исполнители (" + selected.size + ")";
      chip.setAttribute("aria-pressed", String(add));
      if (!add && !board.assignees?.includes(name)) chip.remove();
      onChange(name, add);
    } : null);
    if (editable) chip.setAttribute("aria-pressed", String(selected.has(name)));
    list.append(chip);
  }
  if (!editable && !people.size) list.append(element("span", "Без исполнителей"));
  return section;
}

const priorities = { low: ["↓", "Низкий"], normal: ["=", "Обычный"], high: ["↑", "Высокий"] };

function priorityPicker(card, editable, setPriority) {
  const section = element("div", "", "card-assignees");
  const controls = element("div", "", "priority-options");
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", "Важность");
  const selected = card.priority || "normal";
  for (const [key, [icon, label]] of Object.entries(priorities)) {
    const control = button(icon, () => {
      for (const sibling of controls.children) sibling.setAttribute("aria-pressed", String(sibling === control));
      setPriority(key);
    }, "icon-button priority-" + key);
    control.disabled = !editable;
    control.setAttribute("aria-label", label);
    control.title = label;
    control.setAttribute("aria-pressed", String(selected === key));
    controls.append(control);
  }
  section.append(element("span", "Приоритет"), controls);
  return section;
}

function cardFiles(board, card, editable) {
  const box = element("div", "", "card-files");
  const rows = element("div", "", "card-file-rows");
  const controls = element("div", "", "card-file-controls row");
  const message = element("small");
  message.setAttribute("role", "status");
  const url = params => "/api/storage/?" + new URLSearchParams({ board, card, ...params });
  const toggle = button("", () => {
    controls.hidden = !controls.hidden;
    toggle.setAttribute("aria-expanded", String(!controls.hidden));
    if (!controls.hidden) controls.firstElementChild.focus();
  }, "icon-button");
  toggle.append(lineIcon("M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l9.4-9.4a3.7 3.7 0 0 1 5.2 5.2l-9.4 9.4a1.8 1.8 0 0 1-2.6-2.6l8.6-8.6"));
  toggle.title = "Прикрепить файл";
  toggle.setAttribute("aria-label", toggle.title);
  toggle.setAttribute("aria-expanded", "false");
  controls.hidden = true;

  function showPhoto(file, src) {
    const viewer = element("dialog", "", "card-photo-viewer");
    const image = element("img");
    image.src = src;
    image.alt = file.name;
    viewer.setAttribute("aria-label", file.name);
    const close = button("×", () => viewer.close(), "icon-button");
    close.setAttribute("aria-label", "Закрыть фото");
    viewer.append(close, image);
    viewer.addEventListener("close", () => viewer.remove(), { once: true });
    dialog.append(viewer);
    viewer.showModal();
  }
  async function request(params = {}, method = "GET", body) {
    const response = await fetch(url(params), { method, body });
    if (response.status === 413) throw Error("До 50 МБ на файл");
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "Файлы недоступны");
    return result;
  }
  async function update(action) {
    controls.inert = rows.inert = true;
    message.textContent = "…";
    try {
      if (action) await action();
      const { files } = await request();
      rows.replaceChildren(...files.map(file => {
        const row = element("div", "", file.image ? "card-file-photo" : "card-file-document");
        if (file.image) {
          const src = url({ id: file.id, inline: 1 });
          const open = button("", () => showPhoto(file, src), "card-photo-thumb");
          const image = element("img");
          image.src = src;
          image.alt = file.name;
          image.loading = "lazy";
          open.setAttribute("aria-label", "Открыть фото «" + file.name + "»");
          open.append(image);
          row.append(open);
        } else {
          const link = element("a", "", "card-file-download");
          link.href = url({ id: file.id });
          link.download = file.name;
          link.setAttribute("aria-label", "Скачать «" + file.name + "»");
          link.append(lineIcon("M6 3h8l4 4v14H6z M14 3v5h4"), element("span", file.name),
            lineIcon("M12 3v12m-5-5 5 5 5-5M4 20h16"));
          row.append(link);
        }
        if (editable) {
          const remove = button("×", () => {
            if (confirm("Убрать файл из карточки?")) update(() => request({ id: file.id }, "DELETE"));
          }, "icon-button");
          remove.title = "Убрать из карточки";
          remove.setAttribute("aria-label", remove.title);
          row.append(remove);
        }
        return row;
      }));
      message.textContent = "";
    } catch (error) {
      message.textContent = error.message;
      message.append(button("Повторить", () => update(action), "add-action"));
    } finally { controls.inert = rows.inert = false; }
  }
  if (editable) {
    const picker = element("select");
    picker.setAttribute("aria-label", "Выбрать файл");
    picker.hidden = true;
    picker.style.maxWidth = "100%";
    const attach = async source => {
      await request({ source }, "POST");
      controls.hidden = true;
      picker.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
    };
    picker.onchange = () => {
      const source = picker.value;
      if (source) update(() => attach(source));
      picker.selectedIndex = 0;
    };
    const browse = button("Из Файлов", () => update(async () => {
      const { files } = await request({ personal: 1 });
      picker.replaceChildren(new Option(files.length ? "Выбрать файл…" : "Нет файлов", ""),
        ...files.map(f => new Option([f.folder, f.name].filter(Boolean).join(" / "), f.id)));
      picker.hidden = false;
    }), "add-action");
    const upload = element("input");
    upload.type = "file";
    upload.hidden = true;
    upload.onchange = () => {
      const file = upload.files[0];
      upload.value = "";
      let id;
      if (file) update(async () => {
        id ??= (await request({ personal: 1, name: file.name }, "POST", file)).id;
        await attach(id);
      });
    };
    const add = button("Загрузить", () => upload.click(), "add-action");
    controls.append(add, upload, browse, picker);
  }
  box.append(rows, controls, message);
  update();
  return { box, toggle: editable ? toggle : null };
}

const inbox = element("dialog", "", "notification-panel");
inbox.setAttribute("aria-label", "Уведомления");
document.body.append(inbox);
let inboxVersion = 0;
const eventLabels = {
  assigned: "Назначение исполнителем",
  descriptionMention: "Упоминание в описании",
  commentMention: "Упоминание в комментарии",
  comment: "Новый комментарий",
  status: "Изменение статуса",
  description: "Изменение описания"
};

function showBadge() {
  const bell = find(".notification-bell");
  if (!bell) return;
  const count = session?.inbox?.unread || 0;
  const badge = bell.querySelector("span");
  badge.hidden = !count;
  badge.textContent = count > 99 ? "99+" : String(count);
  bell.title = count ? "Непрочитанных — " + count : "Уведомления";
}

let inboxUpdates = Promise.resolve();
function updateNotifications(method, selection) {
  const account = session.accountId;
  const pending = inboxUpdates.then(async () => {
    if (session?.accountId !== account) return;
    const summary = method === "DELETE"
      ? await api("notifications?" + new URLSearchParams(selection), method)
      : await api("notifications", method, selection);
    if (session?.accountId !== account) return;
    session.inbox = summary;
    showBadge();
    if (!summary.unread) inbox.querySelector(".inbox-header .add-action")?.remove();
  });
  inboxUpdates = pending.catch(() => {});
  return pending;
}

function bellButton() {
  const bell = button("", () => {
    const rect = bell.getBoundingClientRect();
    inbox.classList.toggle("full-screen", useDrawer());
    inbox.style.setProperty("--top", Math.max(8, rect.bottom + 5) + "px");
    inbox.style.setProperty("--right", Math.max(8, innerWidth - rect.right) + "px");
    inbox.replaceChildren(element("div", "Загрузка…", "inbox-empty"));
    inbox.showModal();
    loadInbox();
  }, "icon-button notification-bell");
  bell.setAttribute("aria-label", "Уведомления");
  bell.append(lineIcon("M5 10a7 7 0 0 1 14 0v4l2 3H3l2-3z M9 20q3 3 6 0 M12 2v1"), element("span"));
  return bell;
}

inbox.onclose = () => { inboxVersion++; inbox.replaceChildren(); };
inbox.onclick = event => {
  if (event.target !== inbox) return;
  const rect = inbox.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) inbox.close();
};

async function loadInbox(before) {
  const version = ++inboxVersion;
  const close = button("×", () => inbox.close(), "icon-button");
  close.title = "Закрыть";
  close.setAttribute("aria-label", close.title);
  const header = element("div", "", "inbox-header");
  const list = before ? inbox.querySelector(".inbox-list") : element("div", "", "inbox-list");
  header.append(element("strong", "Уведомления"));
  try {
    const result = await api("notifications" + (before ? "?before=" + before : ""));
    if (version !== inboxVersion || !inbox.open) return;
    if (!before) {
      session.inbox = { unread: result.unread, latest: result.latest };
      showBadge();
      if (result.unread) header.append(button("Прочитать все", async event => {
        event.currentTarget.disabled = true;
        try {
          await updateNotifications("POST", { through: result.items[0].id });
          if (!header.isConnected || !inbox.open) return;
          loadInbox();
        } catch { if (header.isConnected && inbox.open) inboxFailure(); }
      }, "add-action"));
      header.append(close);
      inbox.replaceChildren(header, list);
      if (!result.items.length) list.append(element("div", "Уведомлений пока нет", "inbox-empty"));
    }
    list.querySelector(".inbox-more")?.remove();
    for (const item of result.items) {
      const row = button("", () => openNotification(item), "inbox-item");
      row.classList.toggle("unread", !item.seen);
      const time = new Date(item.created * 1000).toLocaleString("ru", { dateStyle: "short", timeStyle: "short" });
      row.append(element("small", item.actor + " · " + eventLabels[item.kind]),
        element("strong", item.cardTitle), element("small", item.boardTitle + " · " + time));
      const wrapper = element("div", "", "inbox-entry");
      wrapper.append(android && !item.seen ? swipeNotification(row, item) : row);
      const error = element("small");
      error.setAttribute("role", "status");
      const clear = button("×", async () => {
        if (clear.hasAttribute("aria-disabled")) return;
        clear.setAttribute("aria-disabled", "true");
        error.remove();
        try {
          await updateNotifications("DELETE", { id: item.id });
          if (!wrapper.isConnected) return;
          if (document.activeElement === clear) {
            const next = wrapper.nextElementSibling?.querySelector(".inbox-item") ||
              wrapper.previousElementSibling?.querySelector(".inbox-item") ||
              list.querySelector(".inbox-more") || inbox.querySelector(".inbox-header .icon-button");
            next?.focus();
          }
          wrapper.remove();
          if (!list.childElementCount) list.append(element("div", "Уведомлений пока нет", "inbox-empty"));
        } catch {
          error.textContent = "Не удалось убрать уведомление. Попробуйте ещё раз.";
          row.append(error);
        } finally {
          clear.removeAttribute("aria-disabled");
        }
      }, "inbox-clear");
      clear.title = "Убрать уведомление";
      clear.setAttribute("aria-label", clear.title);
      wrapper.append(clear);
      list.append(wrapper);
    }
    if (result.more) list.append(button("Показать ещё", () => loadInbox(result.items.at(-1).id), "inbox-more"));
  } catch { if (version === inboxVersion) inboxFailure(); }

  function inboxFailure() {
    inbox.replaceChildren(element("div", "Не удалось обновить уведомления", "inbox-empty"),
      button("Повторить", () => loadInbox()), close);
  }
}

function swipeNotification(row, item) {
  const shell = element("div", "", "inbox-swipe");
  const action = element("span", "✓", "inbox-swipe-action");
  action.setAttribute("aria-hidden", "true");
  shell.append(action, row);

  const error = element("small");
  error.setAttribute("role", "status");
  let start, distance = 0, dragging = false, suppressClick = false, saving = false;
  const threshold = () => Math.min(96, row.offsetWidth * .32);
  row.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || event.pointerType !== "touch") return;
    suppressClick = false;
    if (item.seen || saving) return;
    start = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  row.onpointermove = event => {
    if (start?.id !== event.pointerId) return;
    const dx = start.x - event.clientX;
    const dy = Math.abs(start.y - event.clientY);
    if (!dragging) {
      if (Math.max(Math.abs(dx), dy) < 10) return;
      if (dx <= dy) { start = null; return; }
      dragging = suppressClick = true;
      row.setPointerCapture(event.pointerId);
      shell.classList.add("dragging");
    }
    distance = Math.min(row.offsetWidth * .65, Math.max(0, dx));
    shell.classList.toggle("armed", distance >= threshold());
    row.style.transform = "translateX(" + -distance + "px)";
  };
  async function finish(event) {
    if (start?.id !== event.pointerId) return;
    const commit = dragging && event.type === "pointerup" && distance >= threshold();
    start = null;
    distance = 0;
    dragging = false;
    shell.classList.remove("dragging", "armed");
    row.style.transform = "";
    if (!commit) return;

    saving = true;
    error.remove();
    try {
      await updateNotifications("POST", { id: item.id });
      item.seen = true;
      row.classList.remove("unread");
    } catch {
      error.textContent = "Не удалось отметить прочитанным. Смахните ещё раз.";
      row.append(error);
    } finally { saving = false; }
  }
  row.onpointerup = row.onpointercancel = row.onlostpointercapture = finish;
  row.addEventListener("click", event => {
    if (event.detail && suppressClick) {
      event.stopImmediatePropagation();
      suppressClick = false;
    }
  }, true);
  return shell;
}

async function openNotification(item) {
  inbox.close();
  try {
    while (syncing) await syncing;
    await sync(item.board);
    const card = board?.id === item.board && board.content.cards.find(c => c.id === item.card);
    if (!card) { notice("Карточка больше недоступна."); return; }
    history.replaceState(null, "", "/?board=" + encodeURIComponent(item.board));
    openCard(card);
    if (!item.seen) await updateNotifications("POST", { id: item.id });
  } catch (e) { notice(e.message || "Не удалось открыть уведомление"); }
}

function watchButton(boardId, cardId) {
  const url = "watch?" + new URLSearchParams({ board: boardId, card: cardId });
  let active;
  const control = button("", () => update(active === undefined ? null : !active), "icon-button watch-card");
  async function update(next) {
    control.disabled = true;
    try {
      const result = next === null ? await api(url) : await api(url, "POST", { watching: next });
      active = result.watching;
      control.title = active ? "Перестать наблюдать" : "Наблюдать за карточкой";
      control.setAttribute("aria-pressed", String(active));
    } catch {
      active = undefined;
      control.title = "Повторить загрузку подписки";
      control.removeAttribute("aria-pressed");
    }
    control.setAttribute("aria-label", control.title);
    control.replaceChildren(lineIcon(active === undefined ? "M12 5v9 M12 18v1" :
      "M2 12Q12 -3 22 12Q12 27 2 12Z M15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0" + (active ? "" : " M3 3l18 18")));
    control.disabled = false;
  }
  update(null);
  return control;
}

function highlightMentions(target, value, members) {
  const fragment = document.createDocumentFragment();
  let start = 0;
  for (const match of value.matchAll(/(?<![\p{L}\p{N}_.@-])@([\p{L}\p{N}_.@-]+)/gu)) {
    const name = match[1].replace(/\.+$/, "");
    if (!members.has(name)) continue;
    fragment.append(value.slice(start, match.index), element("mark", "@" + name, "person-tag"));
    start = match.index + name.length + 1;
  }
  fragment.append(value.slice(start));
  target.replaceChildren(fragment);
}

function highlightField(text, members) {
  const box = element("div", "", "mention-field");
  const layer = element("div", "", "mention-layer");
  layer.setAttribute("aria-hidden", "true");
  text.replaceWith(box);
  box.append(layer, text);
  function align() {
    layer.style.width = text.clientWidth + "px";
    layer.scrollTop = text.scrollTop;
  }
  function paint() {
    highlightMentions(layer, text.value + "\n", members);
    align();
  }
  const observer = new ResizeObserver(align);
  observer.observe(text);
  dialog.addEventListener("close", () => observer.disconnect(), { once: true });
  text.addEventListener("scroll", align);
  text.addEventListener("input", paint);
  paint();
  return paint;
}

function mentionPicker(text) {
  const results = element("div", "", "mention-results");
  const members = board.assignees || [];
  const labels = board.displayNames || {};
  let selected = 0;
  function hide() { results.remove(); }
  text.addEventListener("input", () => {
    const cursor = text.selectionStart;
    const match = text.value.slice(0, cursor).match(/(?:^|[^\p{L}\p{N}_.@-])@([\p{L}\p{N}_.@-]*)$/u);
    hide();
    if (!match) return;
    const query = match[1].toLowerCase();
    const options = members.filter(name => (name + " " + (labels[name] || "")).toLowerCase().includes(query));
    if (!options.length) return;
    selected = 0;
    results.replaceChildren(...options.map(name => {
      const label = labels[name] && labels[name] !== name ? labels[name] + "  @" + name : "@" + name;
      const option = button(label, () => {
        text.focus();
        text.setRangeText("@" + name + " ", cursor - match[1].length - 1, cursor, "end");
        text.dispatchEvent(new Event("input", { bubbles: true }));
      });
      option.onmousedown = e => e.preventDefault();
      return option;
    }));
    results.firstChild.classList.add("selected");
    text.parentElement.after(results);
    results.scrollTop = 0;
  });
  text.addEventListener("focusout", () => setTimeout(() => {
    if (!results.contains(document.activeElement)) hide();
  }, 150));
  text.addEventListener("keydown", event => {
    if (!results.isConnected || event.isComposing || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") { event.preventDefault(); hide(); return; }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      results.children[selected].click();
    } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const options = results.children;
      options[selected].classList.remove("selected");
      selected = (selected + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
      options[selected].classList.add("selected");
      options[selected].scrollIntoView({ block: "nearest" });
    }
  });
}

function cardComments(board, card, editable, members, paintDescription) {
  const section = element("section", "", "card-comments");
  const list = element("div");
  const message = element("div", "", "form-error");
  message.setAttribute("role", "alert");
  const url = "comments?" + new URLSearchParams({ board, card });
  const draft = editable ? composer() : null;
  const date = seconds => new Date(seconds * 1000).toLocaleString("ru", { dateStyle: "short", timeStyle: "short" });
  let busy = false;

  async function update(method = "GET", id, input) {
    if (busy) return;
    busy = true;
    list.inert = true;
    if (draft) draft.querySelector("button").disabled = true;
    message.replaceChildren();
    if (input) input.readOnly = true;
    let loading = method === "GET";
    try {
      if (!loading) {
        await api(url + (id ? "&id=" + id : ""), method, input ? { text: input.value } : null);
        if (input) {
          input.value = "";
          input.dispatchEvent(new Event("input"));
        }
        loading = true;
      }
      const { comments, mentions } = await api(url + "&highlight=1");
      for (const name of mentions) members.add(name);
      paintDescription();
      list.replaceChildren(...comments.map(renderComment));
    } catch (e) {
      message.textContent = e.status ? e.message : "Нет связи с сервером.";
      if (loading) message.append(button("Повторить", () => update(), "add-action"));
    } finally {
      if (input) input.readOnly = false;
      if (draft) draft.querySelector("button").disabled = !!list.querySelector("textarea");
      list.inert = busy = false;
    }
  }

  function composer(comment, cancel) {
    const box = element("div", "", "comment-compose");
    const text = element("textarea");
    Object.assign(text, { rows: 2, maxLength: 20000, value: comment?.text || "", placeholder: "Комментарий" });
    text.setAttribute("aria-label", comment ? "Редактировать текст" : "Комментарий");
    const send = button(comment ? "Сохранить" : "Отправить", () => {
      if (text.value.trim()) update(comment ? "PATCH" : "POST", comment?.id, text);
    }, "primary");
    send.title = "Ctrl+Enter";
    text.onkeydown = event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        send.click();
      }
    };
    const actions = element("div", "", "row");
    if (cancel) actions.append(button("Отмена", cancel));
    actions.append(send);
    box.append(text, actions);
    highlightField(text, members);
    mentionPicker(text);
    return box;
  }

  function renderComment(comment) {
    const row = element("article");
    const header = element("div", "", "comment-header");
    const meta = element("div");
    const edited = comment.edited ? " · изменён " + date(comment.edited) : "";
    meta.append(element("strong", comment.author), element("small", date(comment.created) + edited));
    header.append(meta);
    function action(label, path, click) {
      const control = button("", click, "icon-button");
      control.title = label;
      control.setAttribute("aria-label", label);
      control.append(lineIcon(path));
      header.append(control);
    }
    if (editable && comment.canEdit) action("Редактировать комментарий", "M4 16L16 4l4 4L8 20H4z M14 6l4 4", () => {
      for (const control of section.querySelectorAll("button")) control.disabled = true;
      const editor = composer(comment, () => {
        row.replaceWith(renderComment(comment));
        for (const control of section.querySelectorAll("button")) control.disabled = false;
      });
      row.replaceChildren(editor);
      editor.querySelector("textarea").focus();
    });
    if (editable && comment.canDelete) action("Удалить комментарий", "M6 6l12 12M18 6L6 18", () => {
      if (confirm("Удалить комментарий?")) update("DELETE", comment.id);
    });
    const text = element("div", "", "comment-text");
    highlightMentions(text, comment.text, members);
    row.append(header, text);
    return row;
  }

  section.append(element("h3", "Комментарии"), list, message);
  if (draft) section.append(draft);
  update();
  return section;
}

function removeCompletedCard(content, id) {
  const index = content.cards.findIndex(card => card.id === id && card.done);
  if (index < 0) return false;
  content.cards.splice(index, 1);
}

function openCard(card, highlightedTask = null) {
  const editable = canEdit();
  const boardId = board.id;
  const title = input("title", card.title);
  title.required = true;
  const titleField = field("Название", title);
  titleField.classList.add("card-title-field");
  const description = element("textarea");
  Object.assign(description, { name: "description", rows: 4, value: card.description ?? "", maxLength: 20000 });
  const due = input("due", card.due ?? "", "date");
  const tasks = structuredClone(card.subtasks);
  const knownTasks = new Set(tasks.map(task => task.id));
  const pending = new Map();
  const error = element("p", "", "form-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  let timer;
  let saving = false;

  async function flush() {
    clearTimeout(timer);
    if (saving || !pending.size || board?.id !== boardId) return;
    saving = true;
    try {
      while (pending.size && board?.id === boardId) {
        const batch = [...pending];
        pending.clear();
        let problem = "";
        const saved = await change(next => {
          const current = next.cards.find(item => item.id === card.id);
          if (!current) {
            problem = "Карточка больше недоступна.";
            return false;
          }
          for (const [, update] of batch) {
            problem = update(current) || "";
            if (problem) return false;
          }
        });
        if (!saved) {
          error.textContent = problem || "Не удалось сохранить изменения карточки.";
          error.hidden = false;
          for (const [key, update] of batch) if (!pending.has(key)) pending.set(key, update);
          break;
        }
        error.hidden = true;
        const current = board?.content.cards.find(item => item.id === card.id);
        for (const task of current?.subtasks || []) knownTasks.add(task.id);
      }
    } finally { saving = false; }
  }

  function queue(key, update, immediate = false) {
    pending.set(key, update);
    clearTimeout(timer);
    if (immediate) void flush();
    else timer = setTimeout(flush, 350);
  }

  function setField(key, value, immediate = false) {
    queue(key, current => { current[key] = value; }, immediate);
  }

  if (editable) {
    title.oninput = () => {
      const value = title.value.trim();
      if (value) setField("title", value);
      else pending.delete("title");
    };
    title.onblur = flush;
    description.oninput = () => setField("description", description.value);
    description.onblur = flush;
    mentionPicker(description);
  } else {
    for (const control of [title, description, due]) control.disabled = true;
  }

  function saveTask(task, field, immediate = false) {
    const title = task.title.trim();
    const key = task.id + ":" + field;
    if (!title) {
      pending.delete(key);
      return;
    }
    const value = field === "title" ? title : task.done;
    const draft = { ...task, title };
    queue(key, current => {
      const existing = current.subtasks.find(item => item.id === task.id);
      if (existing) existing[field] = value;
      else if (!knownTasks.has(task.id) && current.subtasks.length < 200) current.subtasks.push(draft);
      else return "Подзадача больше недоступна или список заполнен.";
    }, immediate);
  }

  const list = element("div", "", "done-list");
  function taskFields() {
    list.replaceChildren();
    tasks.forEach((task, index) => {
      const row = element("div", "", "subtask-field");
      row.dataset.task = task.id;
      const check = input("", "", "checkbox");
      check.checked = task.done;
      check.disabled = !editable;
      check.setAttribute("aria-label", "Выполнена");
      check.onchange = () => {
        if (!task.title.trim()) {
          check.checked = task.done;
          name.reportValidity();
          return;
        }
        task.done = check.checked;
        saveTask(task, "done", true);
      };
      const name = input("", task.title);
      name.setAttribute("aria-label", "Подзадача");
      name.required = true;
      name.readOnly = !editable;
      name.oninput = () => {
        task.title = name.value;
        saveTask(task, "title");
      };
      name.onblur = flush;
      row.append(check, name);
      if (editable) {
        const remove = button("×", () => {
          tasks.splice(index, 1);
          pending.delete(task.id + ":title");
          pending.delete(task.id + ":done");
          queue(task.id + ":remove", current => {
            current.subtasks = current.subtasks.filter(item => item.id !== task.id);
          }, true);
          taskFields();
        }, "icon-button");
        remove.setAttribute("aria-label", "Удалить подзадачу");
        remove.title = "Удалить подзадачу";
        row.append(remove);
      }
      list.append(row);
    });
  }
  taskFields();

  const dateField = element("div", "", "card-date-field");
  due.id = "card-due-input";
  const dateLabel = element("label", "Срок");
  dateLabel.htmlFor = due.id;
  const dateInput = element("div", "", "card-date-input");
  dateInput.append(due);
  if (editable) {
    const clear = button("×", () => {
      due.value = "";
      due.onchange();
      due.focus();
    }, "icon-button date-clear");
    clear.setAttribute("aria-label", "Сбросить срок");
    clear.title = "Сбросить срок";
    clear.hidden = !due.value;
    due.onchange = () => {
      clear.hidden = !due.value;
      setField("due", due.value, true);
    };
    dateInput.append(clear);
  }
  dateField.append(dateLabel, dateInput);
  const metadata = element("div", "", "card-fields");
  metadata.append(priorityPicker(card, editable, value => setField("priority", value, true)), dateField);
  const assignees = assigneeChips(card, editable, (name, add) => queue("assignee:" + name, current => {
    if (add && !board.assignees?.includes(name)) return "Этот исполнитель больше не участник доски";
    const people = cardAssignees(current);
    current.assignees = add ? [...new Set([...people, name])] : people.filter(person => person !== name);
  }, true));
  const members = new Set(board.assignees || []);
  const descriptionField = element("div", "", "card-description");
  const descriptionHead = element("div", "", "card-description-head");
  description.id = "card-description-input";
  const descriptionLabel = element("label", "Описание");
  descriptionLabel.htmlFor = description.id;
  const { box: attachments, toggle: attachFile } = cardFiles(boardId, card.id, editable);
  descriptionHead.append(descriptionLabel);
  if (attachFile) descriptionHead.append(attachFile);
  descriptionField.append(descriptionHead, description, attachments);
  const paintDescription = highlightField(description, members);
  const fields = [titleField, descriptionField, cardComments(boardId, card.id, editable, members, paintDescription),
    metadata, assignees, element("h3", "Подзадачи"), list];
  if (editable) fields.push(button("＋ Подзадача", () => {
    if (tasks.length >= 200) return;
    tasks.push({ id: crypto.randomUUID(), title: "", done: false });
    taskFields();
    list.lastElementChild.querySelector("input[type=text]").focus();
  }, "add-action"));
  fields.push(error);
  const actions = editable && card.done ? [button("Удалить карточку", async () => {
    const form = dialog.firstElementChild;
    while (syncing) await syncing.catch(report);
    if (offline || readDraft()?.id === boardId) {
      error.textContent = "Для удаления дождись синхронизации с сервером.";
      error.hidden = false;
      return;
    }
    pending.clear();
    clearTimeout(timer);
    if (await change(next => removeCompletedCard(next, card.id)) && dialog.firstElementChild === form) dialog.close();
  }, "danger")] : [];
  modal(null, fields, null, actions);
  dialog.firstElementChild.append(watchButton(boardId, card.id));
  if (highlightedTask) requestAnimationFrame(() => {
    const task = Array.from(list.children).find(row => row.dataset.task === highlightedTask);
    if (!task?.isConnected || !dialog.open) return;
    task.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
    task.classList.add("subtask-highlight");
  });
  if (editable) {
    const sort = window.Sortable?.create(list, {
      ...sortableMotion,
      fallbackOnBody: false,
      draggable: ">.subtask-field",
      filter: "input, button",
      preventOnFilter: false,
      onEnd: event => {
        const { oldIndex, newIndex, originalEvent } = event;
        const hit = releaseTarget(event);
        if (originalEvent?.type.endsWith("cancel") || (hit !== undefined && !list.contains(hit))) {
          queueMicrotask(taskFields);
          return;
        }
        if (oldIndex === newIndex) return;
        tasks.splice(newIndex, 0, tasks.splice(oldIndex, 1)[0]);
        const order = tasks.map(task => task.id);
        queueMicrotask(() => {
          taskFields();
          queue("task-order", current => {
            const byId = new Map(current.subtasks.map(task => [task.id, task]));
            current.subtasks = [...order.map(id => byId.get(id)).filter(Boolean),
              ...current.subtasks.filter(task => !order.includes(task.id))];
          }, true);
        });
      }
    });
    dialog.addEventListener("close", () => { sort?.destroy(); void flush(); }, { once: true });
  }
}

const sortableMotion = {
  animation: 180,
  forceFallback: true,
  fallbackOnBody: true,
  fallbackTolerance: 4,
  delay: 300,
  delayOnTouchOnly: true,
  touchStartThreshold: 8,
  ghostClass: "board-sort-placeholder",
  chosenClass: "board-sort-chosen",
  fallbackClass: "board-sort-preview",
};

function boardSortable(list, options, drop) {
  if (!canEdit() || !window.Sortable) return;
  const sort = window.Sortable.create(list, {
    ...sortableMotion,
    onChoose: () => { drag = options.group; },
    onUnchoose: () => { drag = null; },
    onStart: () => {
      workspace.dataset.moving = options.group;
      if (options.group === "board-columns") suppressColumnDragClick = true;
    },
    onEnd: event => {
      delete workspace.dataset.moving;
      if (event.originalEvent?.type.endsWith("cancel")) {
        queueMicrotask(render);
        return;
      }
      const update = drop(event);
      if (update) queueMicrotask(update);
      else if (event.from !== event.to || event.oldDraggableIndex !== event.newDraggableIndex) queueMicrotask(render);
    },
    ...options
  });
  boardSortables.push(sort);
}

function releaseTarget(event) {
  const pointer = event.originalEvent?.changedTouches?.[0] || event.originalEvent;
  if (Number.isFinite(pointer?.clientX) && Number.isFinite(pointer?.clientY)) {
    return document.elementFromPoint(pointer.clientX, pointer.clientY);
  }
}

function cardDrop(event) {
  const pointer = event.originalEvent?.changedTouches?.[0] || event.originalEvent;
  const hit = pointer && document.elementFromPoint(pointer.clientX, pointer.clientY);
  const heading = hit?.closest(".mobile-column-entry, .column-heading, .lane-heading");
  const cell = hit?.closest(".cell");
  if (Number.isFinite(pointer?.clientX) && !heading && !cell) return;
  const source = event.from.boardPlacement;
  const stack = cell?.querySelector(".card-stack") || event.to;
  const destination = heading?.boardPlacement ? { ...source, ...heading.boardPlacement } : stack.boardPlacement;
  if (!destination) return;
  if (heading ? destination.column.id === source.column.id && destination.lane === source.lane
              : event.from === stack && stack === event.to && event.oldDraggableIndex === event.newDraggableIndex) return;
  const id = event.item.dataset.card;
  let before;
  if (!heading && stack === event.to) before = event.item.nextElementSibling?.dataset.card;
  else if (!heading) {
    const neighbor = hit?.closest(".card");
    if (neighbor?.parentElement === stack) {
      const bounds = neighbor.getBoundingClientRect();
      before = (pointer.clientY < bounds.top + bounds.height / 2 ? neighbor : neighbor.nextElementSibling)?.dataset.card;
    }
  }
  const boardId = board.id;
  return async () => {
    if (board?.id !== boardId) return;
    const saved = await change(content => {
      const card = content.cards.find(item => item.id === id);
      if (!card) return false;
      const { column, lane = card.lane } = destination;
      if (!content.lanes.some(item => item.id === lane)) return false;
      const currentColumn = content.columns.find(item => item.id === column.id);
      if (!currentColumn) return false;
      card.column = currentColumn.id;
      card.lane = lane;
      setCardDone(card, Boolean(currentColumn.completed));
      content.cards.splice(content.cards.indexOf(card), 1);
      const position = content.cards.findIndex(item => item.id === before);
      content.cards.splice(position < 0 ? content.cards.length : position, 0, card);
    });
    if (!saved) render();
    else if (heading?.classList.contains("mobile-column-entry") && board?.id === boardId &&
             mobileView?.column === source.column.id) {
      const card = board.content.cards.find(item => item.id === id);
      const { column } = destination;
      if (card?.column === column.id && !columnCollapsed(column)) {
        mobileView = { board: boardId, column: column.id };
        render();
        cache();
      }
    }
  };
}

function subtaskDrop(event) {
  const hit = releaseTarget(event);
  if (hit !== undefined && hit?.closest(".subtask-list") !== event.to) return;
  if (event.from === event.to && event.oldDraggableIndex === event.newDraggableIndex) return;
  const source = event.from.dataset.parentCard;
  const destination = event.to.dataset.parentCard;
  const id = event.item.dataset.task;
  const before = event.item.nextElementSibling?.dataset.task;
  const boardId = board.id;
  return async () => {
    if (board?.id !== boardId) return;
    if (!await change(content => {
      const origin = content.cards.find(item => item.id === source);
      const target = content.cards.find(item => item.id === destination);
      const index = origin?.subtasks.findIndex(item => item.id === id) ?? -1;
      if (!target || index < 0 || (target !== origin && target.subtasks.length >= 200)) return false;
      const [task] = origin.subtasks.splice(index, 1);
      const position = target.subtasks.findIndex(item => item.id === before);
      target.subtasks.splice(position < 0 ? target.subtasks.length : position, 0, task);
    })) render();
  };
}

function completionCheck(title, done, update) {
  const check = input("", "", "checkbox");
  check.className = "card-completion";
  check.checked = Boolean(done);
  check.disabled = !canEdit();
  check.setAttribute("aria-label", title);
  check.onchange = async () => {
    const checked = check.checked;
    check.checked = Boolean(done);
    await change(content => update(content, checked));
  };
  return check;
}

function cardView(card) {
  const priority = card.priority || "normal";
  const item = element("article", "", "card priority-" + priority + (card.done ? " completed" : ""));
  item.dataset.card = card.id;
  const face = element("div", "", "card-face");
  const heading = element("div", "", "card-heading");
  const title = button(card.title, () => { if (!dialog.open) openCard(card); }, "card-title");
  heading.append(title);
  if (card.done && canEdit() && !android && !navigator.maxTouchPoints) {
    const remove = button("", event => {
      if (event.detail > 1 || drag) return;
      change(next => {
        if (offline || readDraft()?.id === board.id) {
          notice("Для удаления дождись синхронизации с сервером.");
          return false;
        }
        return removeCompletedCard(next, card.id);
      });
    }, "quick-delete danger");
    remove.title = "Удалить карточку";
    remove.setAttribute("aria-label", remove.title);
    remove.append(lineIcon("M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7"));
    heading.append(remove);
  }
  face.append(heading);
  const meta = element("div", "", "card-meta");
  if (card.description?.trim()) {
    const description = element("span", "", "card-description-icon");
    description.setAttribute("role", "img");
    description.setAttribute("aria-label", "Есть описание");
    description.title = "Есть описание";
    description.append(lineIcon("M6 3h8l4 4v14H6z M14 3v5h4 M9 11h.2 M9 14h.2 M9 17h.2 M12 11h3 M12 14h3 M12 17h3"));
    meta.append(description);
  }
  const count = board.commentCounts?.[card.id];
  if (count > 0) {
    const comments = element("span", "", "card-comment-count");
    comments.setAttribute("role", "img");
    comments.setAttribute("aria-label", `Комментарии (${count})`);
    comments.append(lineIcon("M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2Z"), ` (${count})`);
    meta.append(comments);
  }
  if (priority !== "normal" && priorities[priority]) {
    const [priorityText, priorityName] = priorities[priority];
    const indicator = element("span", priorityText, "priority-indicator");
    indicator.setAttribute("aria-label", "Приоритет: " + priorityName.toLowerCase());
    indicator.title = priorityName + " приоритет";
    meta.append(indicator);
  }
  for (const name of cardAssignees(card)) meta.append(assigneeTag(name));
  if (card.due) meta.append(element("span", new Date(card.due + "T12:00:00").toLocaleDateString("ru", { day: "numeric", month: "short" })));
  if (meta.childElementCount) face.append(meta);
  const list = element("ul", "", "subtask-list");
  list.dataset.parentCard = card.id;
  for (const task of card.subtasks) {
    const row = element("li", "", task.done ? "subtask-card completed" : "subtask-card");
    row.dataset.task = task.id;
    row.append(completionCheck("Выполнена: " + task.title, task.done, (content, checked) => {
      const current = content.cards.find(entry => entry.id === card.id)?.subtasks.find(entry => entry.id === task.id);
      if (!current) return false;
      current.done = checked;
    }), button(task.title, () => { if (!dialog.open) openCard(card, task.id); }, "card-title"));
    list.append(row);
  }
  item.append(face, list);
  boardSortable(list, {
    group: "subtasks",
    draggable: ">.subtask-card",
    filter: "input",
    preventOnFilter: false
  }, subtaskDrop);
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
    link.onclick = async event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (item.id === board?.id) { closeNavigation(); return; }
      if (offline) { closeNavigation(); notice("Эту доску можно открыть после подключения."); return; }
      closeNavigation();
      while (syncing) await syncing.catch(report);
      if (!session) return;
      sync(item.id).then(() => {
        if (board?.id === item.id) history.replaceState(null, "", link.href);
      }).catch(report);
    };
    boardList.append(link);
    if (link.href === focused) link.focus({ preventScroll: true });
  }
  find("#new-board").disabled = offline;
  const profileName = session.displayName || session.name;
  find("#profile-name").textContent = profileName;
  find("#profile-initial").textContent = Array.from(profileName)[0]?.toUpperCase() || "";
  profile.setAttribute("aria-label", "Профиль: " + session.name);
  find("#account-settings").disabled = offline;
  find("#api-tokens").disabled = offline;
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

function laneSeparator(lane, showTitle) {
  const row = element("div", "", "lane-heading");
  row.boardPlacement = { lane: lane.id };
  const caption = element("div", "", "lane-caption");
  const title = lane.title?.trim();
  if (showTitle && (title || canEdit())) {
    caption.append(element("h2", title ? lane.title : "Без названия", "group-drag-handle"));
  }
  if (canEdit()) {
    row.classList.add("editable-lane");
    row.oncontextmenu = event => {
      event.preventDefault();
      openGroupMenu("lanes", lane, event.target, event);
    };
    caption.append(groupMenuButton("lanes", lane));
  }
  row.append(caption);
  return row;
}

function inlineCreator(text, label, position, save, className) {
  function editor(draft) {
    const title = input("", draft.title);
    if (position.kind === "lane") title.removeAttribute("maxlength");
    title.className = "inline-title";
    title.placeholder = label;
    title.setAttribute("aria-label", label);
    draft.control = title;
    title.oninput = () => { draft.title = title.value; };
    const finish = async cancelled => {
      if (creationDraft !== draft || draft.control !== title) return;
      const name = title.value.trim();
      creationDraft = null;
      title.replaceWith(add);
      if (cancelled || !name || board?.id !== draft.board) {
        if (cancelled) add.focus();
        return;
      }
      if (!await save(name, add) && add.isConnected && !creationDraft && canEdit()) {
        creationDraft = draft;
        add.replaceWith(title);
      }
    };
    title.onblur = () => finish(false);
    title.onkeydown = event => {
      if (event.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
      event.preventDefault();
      if (event.key === "Escape") event.stopPropagation();
      finish(event.key === "Escape");
    };
    return title;
  }
  const add = button(text, () => {
    creationDraft = { board: board.id, ...position, title: "" };
    const title = editor(creationDraft);
    add.replaceWith(title);
    title.focus();
  }, className + " add-action");
  const active = creationDraft?.board === board.id &&
    Object.keys(position).every(key => position[key] === creationDraft[key]);
  return active ? editor(creationDraft) : add;
}

function laneFooter() {
  const footer = element("div", "", "lane-footer");
  footer.append(inlineCreator("＋ Лайн", "Название лайна", { kind: "lane" }, name => {
    const lane = { id: crypto.randomUUID(), title: name };
    return change(next => {
      if (next.lanes.length >= 1000) return false;
      next.lanes.push(lane);
    });
  }, "add-lane"));
  return footer;
}

function boardCell(column, lane, entries) {
  const compact = columnCollapsed(column);
  const cell = element("section", "", compact ? "cell completed-compact" : "cell");
  cell.setAttribute("aria-label", lane.title?.trim() ? lane.title + " · " + column.title : column.title);
  const stack = element("div", "", "card-stack");
  stack.boardPlacement = { column, lane: lane.id };
  for (const card of entries) {
    if (card.lane === lane.id && card.column === column.id) {
      if (compact) {
        const preview = element("div", "", "completed-preview-group");
        preview.setAttribute("aria-hidden", "true");
        preview.append(element("div", card.title, "completed-preview"));
        for (const task of card.subtasks) {
          preview.append(element("div", task.title, "completed-preview completed-subtask-preview"));
        }
        stack.append(preview);
      } else stack.append(cardView(card));
    }
  }
  if (canEdit() && !compact) {
    stack.append(inlineCreator("＋ Карточка", "Название карточки", {
      kind: "card", column: column.id, lane: lane.id
    }, (name, add) => {
      const card = makeCard(column.id, lane.id, name);
      setCardDone(card, Boolean(column.completed));
      return change(next => {
        if (!next.columns.some(item => item.id === column.id) || !next.lanes.some(item => item.id === lane.id)) return false;
        next.cards.push(card);
      }, () => {
        if (add.isConnected) add.before(cardView(card));
        else render();
      });
    }, "add-card"));
  }
  cell.append(stack);
  if (compact) cell.onclick = () => toggleCompleted(column);
  boardSortable(stack, {
    group: "cards",
    draggable: ">.card",
    filter: ".subtask-card, .add-card, .inline-title, .quick-delete",
    preventOnFilter: false
  }, cardDrop);
  return cell;
}

function laneRow(columns, lane, cards, showTitle) {
  const row = element("div", "", "board-lane");
  row.style.gridTemplateColumns = columnTabs ? "minmax(0, 1fr)" : columnTracks(columns);
  row.dataset.orderId = lane.id;
  if (showTitle || canEdit()) row.append(laneSeparator(lane, showTitle));
  for (const column of columns) row.append(boardCell(column, lane, cards));
  return row;
}

function renderLanes(columns, lanes, cards) {
  const rows = element("div", "", "board-lanes");
  for (const lane of lanes) {
    rows.append(laneRow(columns, lane, cards, lanes.length > 1));
  }
  sortableGroups(rows, "lanes", {
    draggable: ">.board-lane",
    handle: ".group-drag-handle",
    direction: "vertical"
  });
  return rows;
}

function columnTracks(columns) {
  return columns.map(column => columnCollapsed(column) ? "2.65rem" : "minmax(15rem, 1fr)").join(" ");
}

function renderTable(columns, lanes, cards) {
  const scroller = element("div", "", "scroller");
  scroller.tabIndex = 0;
  scroller.setAttribute("role", "region");
  scroller.setAttribute("aria-label", "Прокручиваемая доска");
  const grid = element("div", "", "grid");
  const tracks = columnTracks(columns);
  const addControl = canEdit() && addColumnButton();
  const narrowCount = columns.filter(columnCollapsed).length;
  grid.style.minWidth = ((columns.length - narrowCount) * 15 + narrowCount * 2.65 + (addControl ? 2.5 : 0)) + "rem";
  grid.style.gridTemplateColumns = tracks;
  const headings = element("div", "", "column-headings");
  headings.style.gridTemplateColumns = tracks + (addControl ? " 2.5rem" : "");
  for (const column of columns) {
    const heading = element("div", "", "column-heading");
    heading.boardPlacement = { column };
    initializeColumnHeading(heading, column);
    if (column.completed) {
      const toggle = button("", event => { event.stopPropagation(); toggleCompleted(column); }, "completed-toggle");
      labelCompletedToggle(toggle, column);
      toggle.classList.toggle("group-drag-handle", !columnCollapsed(column));
      heading.append(toggle);
      if (columnCollapsed(column)) heading.onclick = () => toggleCompleted(column);
    } else heading.append(element("h2", column.title, "group-drag-handle"));
    if (canEdit() && !columnCollapsed(column)) {
      const tools = element("div", "", "column-tools");
      tools.append(groupMenuButton("columns", column));
      heading.append(tools);
    }
    headings.append(heading);
  }
  if (addControl) headings.append(addControl);
  sortableColumns(headings);
  const rows = renderLanes(columns, lanes, cards);
  if (addControl) rows.classList.add("with-column-add");
  grid.append(headings, rows);
  if (canEdit()) grid.append(laneFooter());
  scroller.append(grid);
  return scroller;
}

function initializeColumnHeading(heading, column) {
  heading.classList.add("manual-column");
  heading.dataset.orderId = column.id;
  if (!canEdit()) return;
  heading.classList.add("editable-column");
  if (columnCollapsed(column)) return;
  heading.oncontextmenu = event => {
    event.preventDefault();
    openGroupMenu("columns", column, event.target, event);
  };
}

function groupMenuButton(key, group) {
  const control = button("⋯", () => openGroupMenu(key, group, control), "icon-button board-group-menu-button");
  const label = key === "lanes" ? "Меню лайна" : "Меню столбца";
  control.setAttribute("aria-label", group.title ? label + " «" + group.title + "»" : label);
  control.setAttribute("aria-haspopup", "dialog");
  const [backward, forward] = key === "lanes" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  control.setAttribute("aria-keyshortcuts", backward + " " + forward);
  control.onkeydown = async event => {
    if (event.key !== backward && event.key !== forward) return;
    event.preventDefault();
    const direction = event.key === backward ? -1 : 1;
    if (!await change(next => {
      const from = next[key].findIndex(item => item.id === group.id);
      const to = from + direction;
      if (from < 0 || to < 0 || to >= next[key].length) return false;
      [next[key][from], next[key][to]] = [next[key][to], next[key][from]];
    })) return;
    const selector = columnTabs && key === "columns"
      ? ".mobile-strip > .board-group-menu-button"
      : (key === "lanes" ? ".board-lane" : ".column-heading") +
        '[data-order-id="' + CSS.escape(group.id) + '"] .board-group-menu-button';
    find(selector)?.focus({ preventScroll: true });
  };
  return control;
}

function addColumn(after) {
  const boardId = board.id;
  ask("Новый столбец", "", title => {
    if (board?.id !== boardId || !canEdit()) return;
    return change(next => {
      const index = after ? next.columns.findIndex(column => column.id === after) : next.columns.length - 1;
      if (next.columns.length >= 1000 || (after && index < 0)) return false;
      next.columns.splice(index + 1, 0, { id: crypto.randomUUID(), title });
    });
  });
}

function addColumnButton() {
  const control = button("＋", () => addColumn(), "icon-button column-add add-action");
  control.setAttribute("aria-label", "Добавить столбец");
  control.title = "Добавить столбец";
  control.disabled = board.content.columns.length >= 1000;
  return control;
}

function openGroupMenu(key, group, anchor, pointer) {
  if (!canEdit()) return;
  const id = board.id;
  find(".column-menu")?.remove();
  const menu = element("div", "", "column-menu");
  menu.setAttribute("popover", "auto");
  menu.setAttribute("role", "dialog");
  const lane = key === "lanes";
  const itemName = lane ? "лайн" : "столбец";
  const placement = lane ? "lane" : "column";
  menu.setAttribute("aria-label", lane ? "Меню лайна" : "Меню столбца");
  const changeGroup = update => board?.id === id && change(update);
  const editName = (heading, previous, submit) => {
    if (!lane) return ask(heading, previous, submit);
    const name = input("title", previous);
    name.removeAttribute("maxlength");
    name.required = true;
    name.autofocus = true;
    modal(heading, [field("Название", name)], data => {
      const title = data.title.trim();
      if (!title) {
        name.value = "";
        name.reportValidity();
        return false;
      }
      return submit(title);
    });
  };
  const addAction = (label, action, className = "") => {
    const control = button(label, () => {
      menu.hidePopover();
      if (board?.id === id && canEdit()) action();
    }, className);
    menu.append(control);
    return control;
  };
  addAction("Переименовать", () => editName("Переименовать " + itemName, group.title, title => changeGroup(next => {
    const current = next[key].find(item => item.id === group.id);
    if (!current) return false;
    current.title = title;
  })));
  if (!lane) {
    addAction(group.completed ? "Снять отметку «Выполнено»" : "Пометить как выполненный", () => changeGroup(next => {
      const current = next.columns.find(item => item.id === group.id);
      if (!current) return false;
      current.completed = !group.completed;
      for (const card of next.cards) if (card.column === current.id) setCardDone(card, current.completed);
    }));
    if (group.completed) addAction("Очистить столбец", async () => {
      if (!confirm("Безвозвратно удалить все карточки из столбца «" + group.title + "»?")) return;
      while (syncing) await syncing.catch(report);
      if (offline || readDraft()?.id === id) { notice("Дождись сохранения изменений перед очисткой."); return; }
      changeGroup(next => {
        if (!next.columns.some(column => column.id === group.id && column.completed)) return false;
        next.cards = next.cards.filter(card => card.column !== group.id);
      });
    }, "danger").disabled = !board.content.cards.some(card => card.column === group.id);
  }
  if (lane) addAction("Добавить новый лайн", () => editName("Новый лайн", "", title => changeGroup(next => {
    if (next[key].length >= 1000) return false;
    next[key].push({ id: crypto.randomUUID(), title });
  }))).disabled = board.content[key].length >= 1000;
  else addAction("Добавить новый столбец", () => addColumn(group.id)).disabled = board.content.columns.length >= 1000;
  addAction("Удалить " + itemName, () => {
    const lastColumn = !lane && board.content.columns.length === 1;
    const erase = lastColumn && board.content.cards.some(card => card.column === group.id);
    if (erase && !confirm("Удалить последний столбец и безвозвратно удалить все его карточки?")) return;
    if (!lastColumn && !confirm("Удалить " + itemName + (group.title ? " «" + group.title + "»" : "") + "?")) return;
    changeGroup(next => {
      const index = next[key].findIndex(item => item.id === group.id);
      if (index < 0 || (lane && next.lanes.length <= 1)) return false;
      if (!lane && next.columns.length === 1) {
        if (!lastColumn || (!erase && next.cards.some(card => card.column === group.id))) return false;
        next.cards = next.cards.filter(card => card.column !== group.id);
      }
      next[key].splice(index, 1);
      const fallback = next[key][lane ? 0 : Math.max(0, index - 1)];
      if (!fallback) return;
      for (const card of next.cards) {
        if (card[placement] !== group.id) continue;
        card[placement] = fallback.id;
        if (!lane) setCardDone(card, Boolean(fallback.completed));
      }
    });
  }, "danger").disabled = lane && board.content.lanes.length <= 1;
  menu.addEventListener("toggle", event => { if (event.newState === "closed") menu.remove(); });
  document.body.append(menu);
  menu.showPopover();
  const bounds = anchor.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(pointer?.clientX || bounds.left, innerWidth - menu.offsetWidth - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(pointer?.clientY || bounds.bottom, innerHeight - menu.offsetHeight - 4)) + "px";
  menu.querySelector("button")?.focus({ preventScroll: true });
}

function sortableColumns(headings) {
  sortableGroups(headings, "columns", {
    draggable: ">.manual-column",
    handle: ".group-drag-handle",
    direction: "horizontal"
  });
}

function sortableGroups(list, key, options) {
  boardSortable(list, { group: "board-" + key, ...options }, event => {
    const hit = releaseTarget(event);
    if ((hit !== undefined && !list.contains(hit)) || event.oldDraggableIndex === event.newDraggableIndex) return;
    const id = event.item.dataset.orderId;
    const before = event.item.nextElementSibling?.dataset.orderId;
    const boardId = board.id;
    return async () => {
      if (board?.id !== boardId) return;
      if (!await change(next => {
        const index = next[key].findIndex(item => item.id === id);
        if (index < 0) return false;
        const [group] = next[key].splice(index, 1);
        const target = next[key].findIndex(item => item.id === before);
        next[key].splice(target < 0 ? next[key].length : target, 0, group);
      })) render();
    };
  });
}

function columnCollapsed(column) {
  return Boolean(column.completed && !expandedColumns.includes(board.id + "/" + column.id));
}

function labelCompletedToggle(control, column) {
  const expanded = !columnCollapsed(column);
  const icon = element("span", "✓", "completed-icon");
  icon.setAttribute("aria-hidden", "true");
  control.replaceChildren(icon);
  if (expanded) control.append(document.createTextNode(column.title));
  const label = (expanded ? "Свернуть" : "Развернуть") + " столбец «" + column.title + "»";
  control.setAttribute("aria-label", label);
  control.setAttribute("aria-expanded", String(expanded));
  control.title = label;
}

function toggleCompleted(column) {
  const key = board.id + "/" + column.id;
  if (columnCollapsed(column)) {
    expandedColumns.push(key);
    if (columnTabs) mobileView = { board: board.id, column: column.id };
  } else expandedColumns = expandedColumns.filter(item => item !== key);
  render();
  cache();
}

function renderAndroid(columns, lanes, cards) {
  const view = element("div", "", "mobile-board");
  const strip = element("div", "", "mobile-strip");
  const tabs = element("nav", "", "mobile-columns");
  tabs.setAttribute("aria-label", "Столбцы доски");
  const selected = columns.find(column => mobileView?.board === board.id && column.id === mobileView.column &&
    !columnCollapsed(column)) || columns.find(column => !columnCollapsed(column));
  mobileView = { board: board.id, column: selected?.id };
  for (const column of columns) {
    const entry = element("div", "", "mobile-column-entry");
    entry.boardPlacement = { column };
    initializeColumnHeading(entry, column);
    const tab = button(column.title, () => {
      if (column.completed && (columnCollapsed(column) || column.id === selected?.id)) return toggleCompleted(column);
      if (column.id === selected?.id) return;
      mobileView = { board: board.id, column: column.id };
      cache();
      render();
      find('.mobile-column[aria-pressed="true"]')?.focus({ preventScroll: true });
    }, "mobile-column");
    tab.classList.toggle("group-drag-handle", !columnCollapsed(column));
    if (column.completed) {
      tab.classList.add("completed-toggle");
      labelCompletedToggle(tab, column);
      if (!columnCollapsed(column) && column.id !== selected?.id) {
        tab.setAttribute("aria-label", column.title);
        tab.title = column.title;
      }
    }
    tab.setAttribute("aria-pressed", String(column.id === selected?.id));
    entry.append(tab);
    tabs.append(entry);
  }
  if (canEdit()) tabs.append(addColumnButton());
  sortableColumns(tabs);
  strip.append(tabs);
  if (canEdit() && selected) strip.append(groupMenuButton("columns", selected));
  view.append(strip);
  const visible = selected ? [selected] : [];
  const rows = renderLanes(visible, lanes, cards);
  view.append(rows);
  if (canEdit()) view.append(laneFooter());
  requestAnimationFrame(() => {
    const active = tabs.querySelector('[aria-pressed="true"]');
    if (active && active.offsetLeft + active.offsetWidth > tabs.clientWidth) {
      tabs.scrollLeft = active.offsetLeft + active.offsetWidth - tabs.clientWidth;
    }
  });
  return view;
}

function render() {
  const draftFocused = creationDraft?.control === document.activeElement;
  const caret = draftFocused ? [creationDraft.control.selectionStart, creationDraft.control.selectionEnd] : null;
  drag = null;
  find(".column-menu")?.remove();
  for (const sort of boardSortables.splice(0)) sort.destroy();
  delete workspace.dataset.moving;
  login.hidden = !!session;
  workspace.hidden = !session;
  renderNavigation();
  if (!session) return;
  const toolbar = element("div", "", "toolbar");
  if (useDrawer()) toolbar.append(drawerButton());
  const heading = element("h1");
  if (canEdit()) {
    const snapshot = board;
    heading.append(button(board.content.title, () => renameBoard(snapshot), "board-title"));
  } else heading.textContent = board?.content.title || "Доски";
  toolbar.append(heading, bellButton());
  if (!board) {
    workspace.replaceChildren(toolbar, element("p", "Создай доску или попроси владельца открыть доступ.", "empty-board"));
    showBadge();
    return;
  }
  if (!offline || board.role === "owner" || (draftBlocked && readDraft())) {
    const settings = button("", boardMenu, "icon-button board-settings");
    settings.setAttribute("aria-label", "Меню доски");
    settings.append(lineIcon("M10 2h4l.8 3 2 .9 2.7-1.3 2 3.5-2 2.2v2.4l2 2.2-2 3.5-2.7-1.3-2 .9-.8 3h-4l-.8-3-2-.9-2.7 1.3-2-3.5 2-2.2v-2.4l-2-2.2 2-3.5 2.7 1.3 2-.9z M15 11.5a3 3 0 1 1-6 0 3 3 0 1 1 6 0"));
    toolbar.append(settings);
  }
  const { columns, lanes, cards } = board.content;
  const description = board.content.description?.trim();
  const descriptionText = description ? element("p", description, "board-description") : null;
  if (!columns.length) {
    workspace.replaceChildren(toolbar);
    showBadge();
    if (descriptionText) workspace.append(descriptionText);
    if (canEdit()) workspace.append(addColumnButton());
    return;
  }
  const previous = workspace.querySelector(".scroller");
  const previousLeft = previous?.scrollLeft || 0;
  const previousTop = previous?.scrollTop || 0;
  const content = columnTabs ? renderAndroid(columns, lanes, cards) : renderTable(columns, lanes, cards);
  if (descriptionText) content.prepend(descriptionText);
  workspace.replaceChildren(toolbar, content);
  showBadge();
  if (previous && !columnTabs) content.scrollTo(previousLeft, previousTop);
  if (creationDraft) {
    if (!creationDraft.control.isConnected) creationDraft = null;
    else if (draftFocused) {
      creationDraft.control.focus({ preventScroll: true });
      creationDraft.control.setSelectionRange(...caret);
    }
  }
}

narrowScreen.addEventListener("change", () => { placeSidebar(); render(); });
function outsideCardDialog(event) {
  if (event.target !== dialog || !dialog.firstElementChild?.classList.contains("card-dialog")) return false;
  const bounds = dialog.getBoundingClientRect();
  return event.clientX < bounds.left || event.clientX > bounds.right ||
    event.clientY < bounds.top || event.clientY > bounds.bottom;
}

let cardBackdropDown = false;
dialog.addEventListener("pointerdown", event => { cardBackdropDown = outsideCardDialog(event); });
dialog.addEventListener("click", event => {
  if (cardBackdropDown && outsideCardDialog(event)) dialog.close();
  cardBackdropDown = false;
});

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
  const photo = dialog.querySelector(".card-photo-viewer[open]");
  if (photo) { photo.close(); return true; }
  const menu = find(".column-menu");
  if (menu) { menu.remove(); return true; }
  const mentions = find(".mention-results");
  if (mentions) { mentions.remove(); return true; }
  if (inbox.open) { inbox.close(); return true; }
  if (dialog.open) { dialog.close(); return true; }
  if (closeProfileMenu()) return true;
  if (drawer.open) { drawer.close(); return true; }
  return false;
};
find("#account-settings").onclick = () => { closeNavigation(); accountSettings(); };
find("#api-tokens").onclick = () => { closeNavigation(); tokenSettings(); };
find("#administration").onclick = () => { closeNavigation(); adminUsers(); };
find("#logout").onclick = () => { closeNavigation(); logout(); };
find("#new-board").onclick = () => {
  closeNavigation();
  ask("Новая доска", "", async title => {
    try {
      const result = await api("boards", "POST", { title });
      while (syncing) await syncing.catch(report);
      await sync(result.id);
      if (board?.id === result.id) history.replaceState(null, "", "/?board=" + encodeURIComponent(result.id));
      return true;
    } catch (error) { report(error); return false; }
  });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    find("#new-board").blur();
  }, { once: true });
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
    await joinInvitation();
    if (android) location.reload();
  } catch (error) { report(error); }
  finally { submit.disabled = false; }
};

try {
  const saved = JSON.parse(localStorage.getItem(cacheKey));
  if (saved?.session) {
    ({ session, board, mobileView = null, expandedColumns = [] } = saved);
    if (saved.showDone && board) expandedColumns.push(board.id + "/__completed__");
    offlineReady = !!session.accountId;
    const pending = readDraft();
    if (board && pending?.id === board.id) board.content = pending.content;
  }
} catch {}
render();
if (session) notice("Последняя сохранённая доска. Проверяем подключение…");
const startupUrl = new URL(location.href);
const ssoOutcome = startupUrl.searchParams.get("sso");
let pendingInvite;
let joiningInvite = false;
try { pendingInvite = sessionStorage.getItem(inviteKey); } catch {}

function captureInvite() {
  const url = new URL(location.href);
  const invite = new URLSearchParams(url.hash.slice(1)).get("invite");
  if (!invite) return false;
  pendingInvite = invite;
  try { sessionStorage.setItem(inviteKey, invite); } catch {}
  url.hash = "";
  history.replaceState(null, "", url);
  return true;
}
captureInvite();
window.addEventListener("hashchange", () => { if (captureInvite()) void joinInvitation(); });

async function joinInvitation() {
  if (!pendingInvite || !session || joiningInvite) return;
  const token = pendingInvite;
  joiningInvite = true;
  try {
    const result = await api("invites/join", "POST", { token });
    history.replaceState(null, "", "/?board=" + encodeURIComponent(result.id));
    while (syncing) await syncing.catch(report);
    await sync(result.id);
    if (pendingInvite === token) {
      pendingInvite = null;
      try { sessionStorage.removeItem(inviteKey); } catch {}
    }
  } catch (error) {
    if ((error.status === 400 || error.status === 404) && pendingInvite === token) {
      pendingInvite = null;
      try { sessionStorage.removeItem(inviteKey); } catch {}
    }
    report(error);
  } finally {
    joiningInvite = false;
    if (pendingInvite && pendingInvite !== token) void joinInvitation();
  }
}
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
sync(requestedBoard || board?.id).then(async () => {
  try { sessionStorage.removeItem(returnBoardKey); } catch {}
  await joinInvitation();
  const requestedCard = startupUrl.searchParams.get("card");
  if (requestedCard && board?.id === requestedBoard) {
    const card = board.content.cards.find(item => item.id === requestedCard);
    if (card && !dialog.open) openCard(card);
  }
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
  const url = new URL(location.href);
  url.searchParams.delete("sso");
  history.replaceState(null, "", url);
  if (ssoOutcome !== "android") notice(ssoOutcome === "linked" ? "Аккаунт Endls привязан." : "Вход через Endls не завершён. Попробуй ещё раз.");
});
function pollBoard() {
  if (session && !syncing && !drag && !signingOut && !document.hidden) sync().catch(error => {
    if (!offline || error.status === 401) report(error);
  });
}
window.addEventListener("online", pollBoard);
window.addEventListener("focus", pollBoard);
document.addEventListener("visibilitychange", pollBoard);
setInterval(pollBoard, 1500);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
