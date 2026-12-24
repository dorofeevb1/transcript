import { chromium, type BrowserContext, type Page, type TestType } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const CDP_PORT = 9333;
export const TEMP_DIR = path.join(os.tmpdir(), 'transcript-e2e');

export interface ExtSession {
  ctx: BrowserContext;
  sw: import('@playwright/test').Worker;
  extId: string;
  dialogs: string[];
}

export interface PopupSession {
  ev: <T = unknown>(expression: string) => Promise<T>;
  close: () => Promise<void>;
  logs: string[];
}

export function distDir(): string {
  const p = path.resolve(process.cwd(), 'dist');
  if (!fs.existsSync(path.join(p, 'manifest.json'))) {
    throw new Error(`dist/manifest.json missing — run "npm run build" before E2E (looked at ${p})`);
  }
  return p;
}

function resolveChromeExe(): string | undefined {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  try {
    const dirs = fs
      .readdirSync(root)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const d of dirs) {
      const exe = path.join(root, d, 'chrome-win64', 'chrome.exe');
      if (fs.existsSync(exe)) return exe;
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

export async function launchExt(): Promise<ExtSession> {
  const ext = distDir();
  const ctx = await chromium.launchPersistentContext('', {
    headless: false,
    acceptDownloads: true,
    executablePath: resolveChromeExe(),
    args: [
      `--disable-extensions-except=${ext}`,
      `--load-extension=${ext}`,
      `--remote-debugging-port=${CDP_PORT}`,
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  const dialogs: string[] = [];
  ctx.on('page', (p) => {
    p.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss().catch(() => {});
    });
  });
  return { ctx, sw, extId, dialogs };
}

export async function closeExt(s: ExtSession | null): Promise<void> {
  await s?.ctx.close().catch(() => {});
  if (browserWs) {
    try {
      browserWs.close();
    } catch {
      /* ignore */
    }
    browserWs = null;
    browserPending.clear();
  }
}

export async function openPageOrSkip(
  ctx: BrowserContext,
  url: string,
  test: TestType<unknown, unknown>,
  waitMs = 3000,
): Promise<Page> {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  } catch {
    await page.close().catch(() => {});
    test.skip(true, `network unavailable: ${url}`);
  }
  await page.waitForTimeout(waitMs);
  await page.bringToFront();
  return page;
}

export async function activateTab(sw: ExtSession['sw'], urlPart: string): Promise<void> {
  const ok = await sw.evaluate(async (part) => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => x.url && x.url.includes(part));
    if (!t?.id) return false;
    await chrome.tabs.update(t.id, { active: true });
    if (t.windowId != null) await chrome.windows.update(t.windowId, { focused: true });
    return true;
  }, urlPart);
  if (!ok) throw new Error(`tab not found for ${urlPart}`);
  await new Promise((r) => setTimeout(r, 400));
}

async function listTargets(): Promise<Array<{ id: string; url: string; webSocketDebuggerUrl: string }>> {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
  return (await res.json()) as Array<{ id: string; url: string; webSocketDebuggerUrl: string }>;
}

export async function closeActionPopups(): Promise<void> {
  const browser = await browserSend('Browser.getVersion').then(() => true).catch(() => false);
  if (!browser) return;
  const list = await listTargets().catch(() => []);
  for (const t of list.filter((x) => x.url.includes('/src/popup/popup.html'))) {
    await browserSend('Target.closeTarget', { targetId: t.id }).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 300));
}

async function getBrowserWs(): Promise<WebSocket> {
  const ver = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
  };
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error('browser ws error'));
  });
  return ws;
}

let browserWs: WebSocket | null = null;
let browserPending: Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }> = new Map();
let browserNextId = 1;

async function ensureBrowserWs(): Promise<void> {
  if (browserWs && browserWs.readyState === WebSocket.OPEN) return;
  browserWs = await getBrowserWs();
  browserPending = new Map();
  browserNextId = 1;
  browserWs.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data)) as {
      id?: number;
      result?: unknown;
      error?: unknown;
    };
    if (m.id && browserPending.has(m.id)) {
      const p = browserPending.get(m.id)!;
      browserPending.delete(m.id);
      if (m.error) p.rej(new Error(JSON.stringify(m.error)));
      else p.res(m.result);
    }
  };
}

export async function browserSend<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  await ensureBrowserWs();
  return new Promise<T>((res, rej) => {
    const id = browserNextId++;
    browserPending.set(id, { res: res as (v: unknown) => void, rej });
    browserWs!.send(JSON.stringify({ id, method, params }));
  });
}

export async function enableDownloads(dir: string): Promise<void> {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await browserSend('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: dir,
    eventsEnabled: true,
  });
}

export async function waitForDownload(dir: string, ext: string, timeoutMs = 12000): Promise<string | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(ext) && !f.endsWith('.crdownload'));
    if (files.length) return path.join(dir, files[0]);
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

export async function openActionPopup(sw: ExtSession['sw']): Promise<PopupSession> {
  await closeActionPopups();
  await sw.evaluate(async () => {
    await chrome.storage.local.set({
      uiJob: { active: false, kind: 'idle', processedSec: 0, totalSec: 0, phase: '' },
    });
    const win = await chrome.windows.getCurrent();
    await chrome.action.openPopup({ windowId: win.id });
  });
  let target: { id: string; url: string; webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 100; i++) {
    const list = await listTargets();
    target = list.find((x) => x.url.includes('/src/popup/popup.html'));
    if (target) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!target) throw new Error('action popup target not found');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error('popup ws error'));
  });
  let id = 1;
  const pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  const logs: string[] = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data)) as {
      id?: number;
      method?: string;
      params?: { type?: string; args?: Array<{ value?: unknown; description?: string }>; exceptionDetails?: { exception?: { description?: string }; text?: string } };
      result?: { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } };
      error?: unknown;
    };
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id)!;
      pending.delete(m.id);
      if (m.error) p.rej(new Error(JSON.stringify(m.error)));
      else p.res(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const ex = m.params?.exceptionDetails;
      logs.push('EXC ' + (ex?.exception?.description || ex?.text || ''));
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<unknown>((res, rej) => {
      const i = id++;
      pending.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  await send('Runtime.enable');
  const ev = async <T = unknown>(expression: string): Promise<T> => {
    const r = (await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    })) as { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } };
    if (r?.exceptionDetails) {
      throw new Error('EVAL: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r?.result?.value as T;
  };
  return {
    ev,
    logs,
    close: async () => {
      await send('Page.close').catch(() => {});
      ws.close();
      await new Promise((r) => setTimeout(r, 300));
    },
  };
}

export async function readPopupState(p: PopupSession): Promise<Record<string, unknown>> {
  const raw = await p.ev<string>(`JSON.stringify({
    title: document.getElementById('video-title')?.textContent || '',
    status: document.getElementById('status-line')?.textContent || '',
    fetchDisabled: !!document.getElementById('btn-fetch')?.disabled,
    resultHidden: !!document.getElementById('result-section')?.classList.contains('hidden'),
    lines: [...document.querySelectorAll('#output .out-line')].map(e => e.textContent || ''),
    output: document.getElementById('output')?.textContent || '',
    meta: document.getElementById('result-meta')?.textContent || '',
    toast: [...document.querySelectorAll('.toast')].map(e => e.textContent.trim()).join(' | '),
    sdk: !!document.getElementById('extads-sdk'),
    banner: !!document.getElementById('ext-ads-banner-container'),
    history: [...document.querySelectorAll('#history-list li')].map(e => e.textContent.trim()),
    translateVisible: !document.getElementById('translate-row')?.classList.contains('hidden'),
    searchDisabled: (document.getElementById('result-search')?.disabled) ?? true,
    viewMode: document.querySelector('input[name="view-mode"]:checked')?.value || '',
    fetchMode: document.querySelector('input[name="fetch-mode"]:checked')?.value || '',
    sttHidden: !!document.getElementById('stt-mode-label')?.classList.contains('hidden'),
  })`);
  return JSON.parse(raw) as Record<string, unknown>;
}

export async function clickFetch(p: PopupSession): Promise<void> {
  await p.ev(`document.querySelectorAll('.toast').forEach(e => e.remove()); document.getElementById('btn-fetch').click()`);
}

export async function waitForResult(
  p: PopupSession,
  timeoutMs = 45_000,
): Promise<{ ok: boolean; state: Record<string, unknown>; timeout?: boolean }> {
  const t0 = Date.now();
  let state: Record<string, unknown> = {};
  while (Date.now() - t0 < timeoutMs) {
    state = await readPopupState(p);
    if (String(state.output || '').length > 0) return { ok: true, state };
    if (String(state.toast || '').length > 0) return { ok: false, state };
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false, state, timeout: true };
}

export function startMockWhisper(port = 8765): Promise<() => Promise<void>> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/health')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, model: 'mock-small', translate: 'google', translatePairs: [] }));
        return;
      }
      if (req.url?.startsWith('/transcribe') && req.method === 'POST') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              segments: [
                { start: 0, end: 2, text: 'мок распознавание' },
                { start: 2, end: 4, text: 'второй сегмент' },
              ],
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    server.listen(port, '127.0.0.1', () => {
      resolve(
        () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      );
    });
  });
}
