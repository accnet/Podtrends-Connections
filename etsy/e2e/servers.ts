/** The two servers between the browser and everything else: an invented Etsy, and a door to Merch Research that can fail. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildCaptchaBlockFixtureHtml, buildStandardSearchFixtureHtml } from '../tests/fixtures/etsy-fixtures';

const listen = (server: net.Server) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });

/** A name that exists only here: Merch Research behind HTTPS on another host. */
export const REMOTE_HOST = 'merch.example.test';

/**
 * A proxy that answers for etsy.com itself and lets nothing else through, so a test can never reach the real Etsy.
 * Every listing id lies in the synthetic range. `merch` is what REMOTE_HOST leads to.
 */
export async function startInventedEtsy(merch: string) {
  const folder = mkdtempSync(path.join(tmpdir(), 'invented-etsy-'));
  const [key, cert] = [path.join(folder, 'key.pem'), path.join(folder, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=www.etsy.com',
    '-addext', `subjectAltName=DNS:www.etsy.com,DNS:*.etsy.com,DNS:i.etsystatic.com,DNS:${REMOTE_HOST}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  /** `wave` moves every listing id, so a later session can see other listings. `captcha`: the page that asks for one. */
  const shape = { ads: 16, pages: 3, wave: 0, captcha: 0, symbol: '$' };
  const served: string[] = [];
  const refused = new Set<string>();

  const site = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    const url = new URL(request.url ?? '/', `https://${request.headers.host}`);
    if (url.hostname === REMOTE_HOST) {
      const forward = http.request(new URL(request.url ?? '/', merch), { method: request.method, headers: request.headers }, (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      });
      forward.on('error', () => response.destroy());
      request.pipe(forward);
      return;
    }
    if (url.hostname === 'i.etsystatic.com') {
      response.writeHead(200, { 'content-type': 'image/svg+xml' });
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="34" height="27"><rect width="34" height="27" fill="#7a9"/></svg>');
      return;
    }
    const search = url.pathname.startsWith('/search');
    if (!search && !url.pathname.startsWith('/c/')) {
      response.writeHead(404).end();
      return;
    }
    served.push(url.href);
    const page = Number(url.searchParams.get('page') ?? 1);
    const base = 9_900_000_000_000 + shape.wave * 20_000_000 + (search ? 0 : 1_000_000);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (page === shape.captcha) return void response.end(buildCaptchaBlockFixtureHtml());
    response.end(buildStandardSearchFixtureHtml(page, base, shape.ads, 48, page < shape.pages, search ? 'search' : 'category')
      .replaceAll('"currency-symbol">$<', `"currency-symbol">${shape.symbol}<`));
  });
  const sitePort = await listen(site);

  const proxy = http.createServer((request, response) => {
    refused.add(request.url ?? '');
    response.writeHead(403).end();
  });
  proxy.on('connect', (request, socket: net.Socket, head) => {
    const host = (request.url ?? '').split(':')[0] ?? '';
    if (host !== REMOTE_HOST && !/(^|\.)(etsy|etsystatic)\.com$/.test(host)) {
      refused.add(host);
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect(sitePort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  const port = await listen(proxy);
  return {
    port, shape, served, refused,
    close: () => {
      for (const server of [site, proxy]) {
        server.closeAllConnections();
        server.close();
      }
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

export type DoorMode =
  | 'open'
  /** Nothing gets through, like a server that is down. */
  | 'offline'
  /** The request is carried out, then the connection breaks before the answer arrives. */
  | 'lose-answer'
  /** The request is carried out, but the answer never comes. */
  | 'no-answer'
  /** The request waits at the door and has not reached the server. */
  | 'hold';

export interface Passed {
  method: string;
  path: string;
  mode: DoorMode;
  status: number | null;
  sha256: string | null;
  bytes: number;
}

/** Everything goes to Merch Research through here. `rule` decides for each sync request what happens to it. */
export async function startDoor(target: string) {
  const upstream = new URL(target);
  const state = { rule: ((): DoorMode => 'open') as (method: string, path: string) => DoorMode };
  const passed: Passed[] = [];
  const server = http.createServer((request, response) => {
    const url = request.url ?? '/';
    const sync = url.includes('/collectors/v1/');
    const mode = sync ? state.rule(request.method ?? '', url) : 'open';
    const entry: Passed = {
      method: request.method ?? '', path: url.replace(/^.*\/collectors\/v1/, ''), mode, status: null,
      sha256: (request.headers['x-content-sha256'] as string | undefined) ?? null, bytes: Number(request.headers['content-length'] ?? 0),
    };
    if (sync) passed.push(entry);
    if (mode === 'offline') return void request.socket.destroy();
    if (mode === 'hold') return void request.resume();
    const forward = http.request(
      { host: upstream.hostname, port: upstream.port, path: url, method: request.method, headers: request.headers },
      (answer) => {
        entry.status = answer.statusCode ?? null;
        if (mode === 'open') {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
          return;
        }
        // The whole answer has arrived, so the server has committed.
        answer.resume().on('end', () => {
          if (mode === 'lose-answer') request.socket.destroy();
        });
      }
    );
    forward.on('error', () => request.socket.destroy());
    request.pipe(forward);
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`, state, passed,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
