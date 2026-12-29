// Import this module in the calling application. Call directly from a click handler.
export function pickEndlsFile() {
  const origin = "https://files.endls.ru";
  const popup = window.open(origin, "_blank", "popup,width=780,height=720");
  if (!popup) return Promise.reject(new Error("Разрешите всплывающие окна"));
  return new Promise((resolve, reject) => {
    function finish() {
      clearInterval(timer);
      window.removeEventListener("message", receive);
    }
    function receive(event) {
      if (event.origin !== origin || event.source !== popup) return;
      if (event.data === "endls-files-ready") popup.postMessage("endls-files-pick", origin);
      if (event.data?.type === "endls-files-selected" && event.data.file instanceof File) {
        finish();
        resolve(event.data.file);
        popup.close();
      }
    }
    const timer = setInterval(() => {
      if (popup.closed) {
        finish();
        reject(new DOMException("Выбор отменён", "AbortError"));
      }
    }, 500);
    window.addEventListener("message", receive);
  });
}
