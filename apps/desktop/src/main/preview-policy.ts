import type { Session, WebContents, WebPreferences } from "electron";
import { type SiteGrant, siteAssets } from "./preview-assets.ts";
import { APP_SCHEME } from "./window.ts";

export { siteResource } from "./preview-assets.ts";

export const PREVIEW_URL = `${APP_SCHEME}://preview/index.html`;
export const PREVIEW_CSP = previewCsp();

function previewCsp(origin?: string) {
  const source = origin ? ` ${origin}` : "";
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src 'unsafe-inline' data: blob:${source}`,
    `style-src 'unsafe-inline' data: blob:${source}`,
    `img-src data: blob:${source}`,
    `font-src data: blob:${source}`,
    "media-src data: blob:",
    "worker-src 'none'",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function preferences(session: Session): WebPreferences {
  return {
    session,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    webviewTag: false,
    plugins: false,
    devTools: false,
    spellcheck: false,
    disableDialogs: true,
    disableHtmlFullscreenWindowResize: true,
    webgl: false,
  };
}

export function isolate(
  session: Session,
  guest: WebContents,
  html: string,
  resource = PREVIEW_URL,
  grant?: SiteGrant,
): () => void {
  const assets = grant && siteAssets(resource, grant);
  session.enableNetworkEmulation({ offline: true });
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
  session.setDevicePermissionHandler(() => false);
  session.setDisplayMediaRequestHandler((_request, answer) => answer(null));
  session.on("will-download", cancel);
  session.on("preconnect", cancel);
  guest.setWindowOpenHandler(() => ({ action: "deny" }));
  guest.on("will-attach-webview", cancel);
  guest.on("will-navigate", cancel);
  guest.on("will-frame-navigate", cancel);
  guest.on("will-redirect", cancel);
  guest.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  guest.setAudioMuted(true);

  // Отдельная in-memory session без обработчика app://bundle. Однократная выдача HTML.
  let available = true;
  const guestId = guest.id;
  session.webRequest.onBeforeRequest((details, answer) => {
    const allowed =
      !assets?.signal.aborted &&
      details.method === "GET" &&
      details.webContentsId === guestId &&
      (details.resourceType === "mainFrame"
        ? (available && details.url === resource) || details.url === "about:blank"
        : details.resourceType !== "subFrame" &&
          (/^(data|blob):/.test(details.url) ||
            (!available && assets?.allow(details.url, details.resourceType) === true)));
    answer({ cancel: !allowed });
  });
  session.protocol.handle(APP_SCHEME, (request) => {
    if (request.method !== "GET" || assets?.signal.aborted) return Response.error();
    if (!available) return assets?.respond(request) ?? Response.error();
    if (request.url !== resource) return Response.error();
    available = false;
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": assets ? previewCsp(assets.origin) : PREVIEW_CSP,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-DNS-Prefetch-Control": "off",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy":
          "camera=(), microphone=(), geolocation=(), fullscreen=(), display-capture=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), serial=(), hid=()",
      },
    });
  });
  return () => {
    available = false;
    assets?.close();
    session.protocol.unhandle(APP_SCHEME);
    session.webRequest.onBeforeRequest(null);
    session.removeListener("will-download", cancel);
    session.removeListener("preconnect", cancel);
    void session.closeAllConnections().catch(() => {});
  };
}

function cancel(event: { preventDefault(): void }) {
  event.preventDefault();
}

// WebRTC и системный выбор файлов не ограничиваются connect-src и disableDialogs.
// Устанавливаем защиту до первого скрипта документа, включая пустые дочерние окна.
const GUARD = `(() => {
  for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCIceTransport",
    "WebTransport", "showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker",
    "EyeDropper", "print"]) {
    Object.defineProperty(window, key, { value: undefined, writable: false, configurable: false });
  }
})();
`;

const BLOCK_TRANSFER = `(() => {
  for (const type of ["dragenter", "dragover", "drop", "dragstart", "paste", "copy", "cut"]) {
    addEventListener(type, e => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
  }
})();`;

export async function prepareGuest(guest: WebContents) {
  // Electron может задержать ответ CDP до первой навигации. Пока — только пустая страница.
  // Дополнительная защита для speculative preconnect в обход webRequest и системного PAC.
  // SOCKS5 исключает резолв имени назначения на клиенте. TCP-порт 0 недоступен.
  await guest.session.setProxy({
    mode: "fixed_servers",
    proxyRules: "socks5://127.0.0.1:0",
    proxyBypassRules: "<-loopback>",
  });
  await guest.loadURL("about:blank");
  const cdp = guest.debugger;
  cdp.attach();
  // Без Page.enable Electron 44 принимает addScript, но не исполняет его при навигации.
  await cdp.sendCommand("Page.enable");
  await cdp.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true, cancel: true });
  await cdp.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: GUARD });
  await cdp.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
    source: BLOCK_TRANSFER,
    worldName: "preview-transfer",
  });
}
