import { createServer, request as requestHttp, type IncomingHttpHeaders } from 'node:http';
import { request as requestHttps } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { SonarError } from './sonar-api.js';

function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const connectionTokens = (headers.connection ?? '').toLowerCase().split(',').map((part) => part.trim());
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !connectionTokens.includes(key)
    && !/^(host|connection|keep-alive|upgrade|te|trailer|transfer-encoding|proxy-.*|forwarded|x-forwarded-.*)$/.test(key)));
}

/** Put the trusted scanner's HTTP protocol behind a redirect-denying, single-origin relay. */
export async function openScanTransport(serverUrl: string) {
  const backend = new URL(serverUrl);
  const request = backend.protocol === 'https:' ? requestHttps : requestHttp;
  const active = new Set<ReturnType<typeof requestHttp>>();
  let violation = false;
  let origin: string;
  const server = createServer({ requestTimeout: 180_000, headersTimeout: 8_000, maxHeaderSize: 16_384, connectionsCheckingInterval: 1_000 }, (req, res) => {
    const rejectRequest = () => {
      violation = true;
      if (!res.headersSent) res.writeHead(502);
      res.end();
    };
    const path = req.url ?? '';
    if (req.headers.host !== new URL(origin).host || !['GET', 'POST', 'HEAD'].includes(req.method ?? '')
        || !/^\/(?:api|batch|static)\//.test(path) || /[\\\x00-\x20]/.test(path)) return rejectRequest();
    const headers = endToEnd(req.headers);
    // Provisioning manifests are inspected before the scanner can follow a download URL.
    const manifest = req.method === 'GET' && headers.accept !== 'application/octet-stream'
      && /^\/api\/v2\/analysis\/(?:jres|engine)(?:\?|$)/.test(path);
    if (manifest) headers['accept-encoding'] = 'identity';
    const upstream = request(backend, { path, method: req.method, headers, agent: false }, (reply) => {
      const { statusCode = 502 } = reply;
      if (statusCode >= 300 && statusCode < 400) {
        reply.destroy();
        return rejectRequest();
      }
      const responseHeaders = endToEnd(reply.headers);
      if (!manifest || statusCode !== 200) {
        res.writeHead(statusCode, responseHeaders);
        void pipeline(reply, res).catch(() => res.destroy());
        return;
      }
      void (async () => {
        try {
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of reply) {
            length += chunk.length;
            if (length > 256 * 1024) throw new Error();
            chunks.push(chunk);
          }
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'), (key, value: unknown) => {
            if (key !== 'downloadUrl' || value === null) return value;
            if (typeof value !== 'string') throw new Error();
            const url = new URL(value, backend);
            if (url.origin !== backend.origin || url.username || url.password || url.hash) throw new Error();
            // Preserve Axios' internal/authenticated route for relative URLs.
            return /^\/(?!\/)/.test(value) ? value : `${origin}${url.pathname}${url.search}`;
          });
          const body = JSON.stringify(data);
          delete responseHeaders['content-encoding'];
          res.writeHead(statusCode, { ...responseHeaders, 'content-length': Buffer.byteLength(body) });
          res.end(body);
        } catch { rejectRequest(); }
      })();
    });
    active.add(upstream);
    upstream.once('close', () => active.delete(upstream));
    upstream.setTimeout(30_000, () => upstream.destroy());
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.on('close', () => upstream.destroy());
    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.maxConnections = 16;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  }).catch(() => { throw new SonarError('scanner_failed'); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new SonarError('scanner_failed');
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    assertNoViolation() { if (violation) throw new SonarError('api_redirect'); },
    async close() {
      for (const upstream of active) upstream.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}