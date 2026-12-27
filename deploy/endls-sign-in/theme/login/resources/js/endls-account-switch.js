function switchEndlsAccount() {
  const reset = document.querySelector("#reset-login");
  if (!reset) return;
  const query = new URLSearchParams(location.search);
  if (query.get("prompt") !== "login") return;
  try {
    const key = "endls:sign-in-flow";
    const pending = JSON.parse(sessionStorage.getItem(key));
    if (!pending || pending.restarted || Date.now() - pending.started > 300000) return;
    if (!(query.get("state") || "").startsWith(pending.flow + ".")) return;
    sessionStorage.setItem(key, JSON.stringify({ ...pending, restarted: true }));
    reset.click();
  } catch {}
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", switchEndlsAccount, { once: true });
} else {
  switchEndlsAccount();
}
