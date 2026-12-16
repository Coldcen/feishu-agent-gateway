/**
 * HTTP routes for scan-to-bind.
 *
 * These live on the browser carrier (`ctx.webServer`) rather than on the Connection RPC layer,
 * because the page and the route already share an origin and the feature needs no request
 * correlation. The trade-off is that named routes are **not** authenticated — the connection only
 * gates the index request — so every response here is treated as public: the status carries no
 * secret (the Host writes the credentials itself), and the QR hop page carries nothing but a URL the
 * user is already being asked to open.
 *
 * @module src/channels/feishu/bind/routes
 */

import { BIND_PATH } from './session.js';

/** HTML-escape a value that goes into the hop page. */
const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  );

/** Send a JSON body and finish the response. */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendHtml(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * The scheme and authority the page is using, which is the best guess at a phone-reachable base
 * when `publicBaseUrl` is unset. Reverse proxies are taken at their word via the forwarding header.
 */
function originOf(req) {
  const host = req.headers?.host;
  if (!host) return undefined;
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim();
  const scheme = forwarded === 'https' || forwarded === 'http' ? forwarded : 'http';
  return `${scheme}://${host}`;
}

/**
 * Whether a browser made this request from another site.
 *
 * The routes are unauthenticated (see the module doc), so without this any web page the user opens
 * could start or cancel a bind against their local Harness. Browsers label every fetch with
 * `Sec-Fetch-Site`, and send `Origin` on a cross-origin one; a request with neither is not a
 * browser's, which this check is not about.
 */
function crossSite(req) {
  const site = String(req.headers?.['sec-fetch-site'] ?? '');
  if (site && site !== 'same-origin' && site !== 'none') return true;
  const origin = req.headers?.origin;
  if (!origin || origin === 'null') return Boolean(origin);
  try {
    return new URL(origin).host !== req.headers?.host;
  } catch {
    return true;
  }
}

/** Shared by both pages; light and dark. */
const PAGE_STYLE = `:root{color-scheme:light dark}
body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#f5f6f7;color:#1f2329}
.card{background:#fff;padding:28px 32px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.06);text-align:center;max-width:420px}
h1{font-size:17px;margin:0 0 10px}p{font-size:14px;color:#646a73;margin:0 0 18px;line-height:1.6}
a{display:inline-block;padding:10px 18px;border-radius:8px;background:#3370ff;color:#fff;text-decoration:none;font-size:14px}
@media (prefers-color-scheme:dark){body{background:#1a1a1a;color:#eee}.card{background:#242424}p{color:#a0a0a0}}`;

/**
 * A hop page rather than a `Location` redirect: the Feishu URL is ~2 KB, and the upstream
 * implementation deliberately keeps it out of the header. A phone that lands here is one tap — or
 * one automatic refresh — away from the confirmation page.
 */
function hopPage(url) {
  const safe = escapeHtml(url);
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>飞书应用创建</title>
<meta http-equiv="refresh" content="0;url=${safe}">
<style>${PAGE_STYLE}</style></head>
<body><div class="card"><h1>正在打开飞书</h1>
<p>若没有自动跳转，请点下面的按钮完成应用创建。</p>
<a href="${safe}">打开飞书完成创建</a></div>
<script>location.replace(${JSON.stringify(url)})</script>
</body></html>`;
}

/**
 * What a stale or unknown short link shows. A message and **no redirect**: the hop page aimed at
 * `about:blank` replaced itself with an empty page before the reader could see why.
 */
const EXPIRED_PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>链接已失效</title><style>${PAGE_STYLE}</style></head>
<body><div class="card"><h1>链接已失效</h1>
<p>二维码已过期，或已被新的绑定替换。请回到 Harness 设置页重新发起扫码绑定。</p></div>
</body></html>`;

/**
 * Register the four routes and return one disposer for all of them.
 *
 * @param {object} options
 * @param {{register: Function}} options.webServer
 * @param {import('./session.js').BindSession} options.session
 * @param {{warn: Function, debug: Function}} options.log
 * @returns {() => void}
 */
export function registerBindRoutes({ webServer, session, log }: any) {
  const disposers: any[] = [];

  const add = (kind, path, handler) => {
    disposers.push(
      webServer.register({
        kind,
        path,
        handler: async (req, res) => {
          try {
            await handler(req, res);
          } catch (error) {
            log.warn('scan-to-bind route failed', { path, error: String(error?.message ?? error) });
            if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
            else res.end();
          }
        },
      }),
    );
  };

  /** The page's own calls only: the right method, and never from another site. */
  const guarded = (method, handler) => (req, res) => {
    if (req.method && req.method !== method) {
      res.setHeader?.('allow', method);
      sendJson(res, 405, { error: 'method-not-allowed' });
      return;
    }
    if (crossSite(req)) {
      log.warn('refused a cross-site scan-to-bind request', { origin: String(req.headers?.origin ?? '') });
      sendJson(res, 403, { error: 'cross-site' });
      return;
    }
    return handler(req, res);
  };

  add('exact', `${BIND_PATH}/start`, guarded('POST', (req, res) => {
    const snapshot = session.start(originOf(req));
    log.debug('bind start requested', { state: snapshot.state });
    sendJson(res, 200, snapshot);
  }));

  add('exact', `${BIND_PATH}/status`, guarded('GET', (_req, res) => {
    sendJson(res, 200, session.snapshot());
  }));

  add('exact', `${BIND_PATH}/cancel`, guarded('POST', (_req, res) => {
    sendJson(res, 200, session.cancel());
  }));

  add('prefix', `${BIND_PATH}/qr`, (req, res) => {
    const path = String(req.url ?? '').split('?')[0];
    const token = path.startsWith(`${BIND_PATH}/qr/`) ? path.slice(`${BIND_PATH}/qr/`.length) : '';
    const url = session.hop(token);
    if (!url) {
      sendHtml(res, 410, EXPIRED_PAGE);
      return;
    }
    sendHtml(res, 200, hopPage(url));
  });

  return () => {
    for (const dispose of disposers.splice(0)) dispose();
  };
}
