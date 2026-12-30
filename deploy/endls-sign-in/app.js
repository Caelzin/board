const apps = new Map([
  ["watch-room", { name: "Watch Room", home: "https://watch.endls.ru/sso/finish", login: "https://watch.endls.ru/sso/login" }],
  ["board", {
    name: "Доски", home: "https://board.endls.ru/", login: "https://board.endls.ru/sso/login",
    androidStart: "https://board.endls.ru/sso/android/start",
    androidReturn: "https://board.endls.ru/sso/android/return",
  }],
]);
const params = new URLSearchParams(location.search);
const appId = params.get("app");
const app = apps.get(appId);
const challenge = params.get("android");
const android = app?.androidStart && /^[a-f0-9]{64}$/.test(challenge || "");
const storageKey = "endls:saved-accounts";
const flowKey = "endls:sign-in-flow";
const list = document.querySelector("#accounts");
const newAccount = document.querySelector("#new-account");

function savedAccounts() {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey));
    const accounts = Array.isArray(stored) ? stored : stored?.accounts;
    if (Array.isArray(accounts)) {
      const names = [...new Set(accounts.filter(name => typeof name === "string" && name.length > 0 && name.length <= 160))];
      const lastUsed = Array.isArray(stored) ? names[0] : stored.lastUsed;
      return { accounts: names, lastUsed: names.includes(lastUsed) ? lastUsed : null };
    }
  } catch {}
  return { accounts: [], lastUsed: null };
}

function saveAccounts(accounts, lastUsed) {
  try { localStorage.setItem(storageKey, JSON.stringify({ accounts: accounts.slice(0, 8), lastUsed })); } catch {}
}

function signIn(account, skipPicker = false) {
  const flow = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
  try { sessionStorage.setItem(flowKey, JSON.stringify({ appId, flow, started: Date.now() })); } catch {}
  const url = new URL(android ? app.androidStart : app.login);
  if (android) url.searchParams.set("challenge", challenge);
  url.searchParams.set("flow", flow);
  if (account) url.searchParams.set("account", account);
  if (skipPicker) location.replace(url);
  else location.assign(url);
}

function renderAccounts() {
  const { accounts, lastUsed } = savedAccounts();
  list.textContent = "";
  for (const account of accounts) {
    const row = document.createElement("li");
    const select = document.createElement("button");
    select.type = "button";
    select.textContent = account;
    select.setAttribute("aria-label", "Войти как " + account);
    if (account === lastUsed) {
      const marker = document.createElement("span");
      marker.className = "last-used";
      marker.id = "last-used";
      marker.textContent = "Последний вход";
      select.setAttribute("aria-describedby", marker.id);
      select.append(marker);
    }
    select.onclick = () => signIn(account);
    const forget = document.createElement("button");
    forget.type = "button";
    forget.textContent = "×";
    forget.setAttribute("aria-label", "Убрать аккаунт " + account + " из списка");
    forget.onclick = () => {
      if (!window.confirm(`Убрать «${account}» из сохранённого списка на этом устройстве?`)) return;
      const current = savedAccounts();
      saveAccounts(current.accounts.filter(name => name !== account), current.lastUsed === account ? null : current.lastUsed);
      renderAccounts();
      (list.querySelector("button") || newAccount).focus();
    };
    row.append(select, forget);
    list.append(row);
  }
  list.hidden = accounts.length === 0;
  newAccount.textContent = accounts.length ? "Войти в другой аккаунт" : "Ввести логин и пароль";
}

function finishSignIn() {
  const result = new URLSearchParams(location.hash.slice(1));
  const flow = result.get("flow");
  if (!/^[a-f0-9]{32}$/.test(flow || "")) return false;
  const account = result.get("account");
  const ticket = result.get("ticket");
  try {
    const pending = JSON.parse(sessionStorage.getItem(flowKey));
    if (pending?.appId === appId && pending.flow === flow && account && account.length <= 160) {
      saveAccounts([account, ...savedAccounts().accounts.filter(name => name !== account)], account);
      sessionStorage.removeItem(flowKey);
    }
  } catch {}
  history.replaceState(null, "", location.pathname + location.search);
  const destination = new URL(android && /^[A-Za-z0-9_-]{43}$/.test(ticket || "") ? app.androidReturn : app.home);
  if (destination.href === app.androidReturn) destination.searchParams.set("ticket", ticket);
  location.replace(destination);
  return true;
}

if (!app) {
  const status = document.querySelector("#status");
  status.hidden = false;
  status.textContent = "Открой вход из нужного сервиса.";
} else if (!finishSignIn()) {
  if (savedAccounts().accounts.length === 0) {
    signIn(undefined, true);
  } else {
    const appName = document.querySelector("#app-name");
    appName.hidden = false;
    appName.textContent = app.name;
    newAccount.hidden = false;
    newAccount.onclick = () => signIn();
    renderAccounts();
  }
}
