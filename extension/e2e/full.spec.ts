import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  TEMP_DIR,
  activateTab,
  clickFetch,
  closeExt,
  enableDownloads,
  launchExt,
  openActionPopup,
  openPageOrSkip,
  readPopupState,
  startMockWhisper,
  waitForDownload,
  waitForResult,
  type ExtSession,
} from './_helpers/action-popup';

const VIMEO = 'https://vimeo.com/76979871';
const VIMEO_ID = '76979871';
const YT_CAPTIONS = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const YT_NOCAP = 'https://www.youtube.com/watch?v=GsFcOU2xGW0';
const RUTUBE = 'https://rutube.ru/video/32bd0dc08e8a0157db927ea37213d1a3/';
const VK = 'https://vkvideo.ru/video-228732394_456239276';

let ext: ExtSession | null = null;

test.afterEach(async () => {
  await closeExt(ext);
  ext = null;
});

test.describe('popup', () => {
  test('Vimeo: captions, modes, search/seek/highlight, translation, exports, history, theme, ads off', async ({}, testInfo) => {
    testInfo.setTimeout(120_000);
    ext = await launchExt();
    const page = await openPageOrSkip(ext.ctx, VIMEO, test, 5000);
    await activateTab(ext.sw, VIMEO_ID);
    const dl = path.join(TEMP_DIR, 'popup-dl');
    await enableDownloads(dl);
    const popup = await openActionPopup(ext.sw);
    await page.waitForTimeout(800);
    let state = await readPopupState(popup);
    expect(String(state.title)).toContain('Vimeo');
    expect(state.sdk).toBe(false);
    expect(state.banner).toBe(false);

    await clickFetch(popup);
    const res = await waitForResult(popup, 30_000);
    expect(res.ok).toBe(true);
    state = res.state;
    expect(String(state.meta)).toContain('en');
    expect((state.lines as string[]).length).toBeGreaterThanOrEqual(2);
    expect(state.translateVisible).toBe(true);
    expect(state.searchDisabled).toBe(false);

    // view mode: phrases
    await popup.ev(`(() => { const el = document.querySelector('input[name="view-mode"][value="phrases"]'); if (el) { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
    await page.waitForTimeout(400);
    const phraseLines = (await readPopupState(popup)).lines as string[];
    expect(phraseLines.length).toBeGreaterThanOrEqual(2);

    // click timestamp -> seek + current highlight
    const tsCount = await popup.ev<number>(`document.querySelectorAll('#output .out-ts').length`);
    expect(tsCount).toBeGreaterThanOrEqual(1);
    await popup.ev(`(() => { const b = document.querySelectorAll('#output .out-ts')[1] || document.querySelectorAll('#output .out-ts')[0]; if (b) b.click(); })()`);
    await page.waitForTimeout(1600);
    const currentTime = await page.evaluate(() => {
      const v = document.querySelector('video');
      return v ? v.currentTime : 0;
    });
    expect(currentTime).toBeGreaterThan(5);
    const currentCount = await popup.ev<number>(`document.querySelectorAll('#output .out-line.current').length`);
    expect(currentCount).toBe(1);

    // search
    const searchRes = await popup.ev<string>(`(async () => {
      const i = document.getElementById('result-search');
      i.value = 'Vimeo'; i.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const lines = document.querySelectorAll('#output .out-line').length;
      const marks = document.querySelectorAll('#output mark').length;
      i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      return JSON.stringify({ lines, marks, restored: document.querySelectorAll('#output .out-line').length });
    })()`);
    const sr = JSON.parse(searchRes) as { lines: number; marks: number; restored: number };
    expect(sr.lines).toBeGreaterThanOrEqual(1);
    expect(sr.marks).toBeGreaterThanOrEqual(1);
    expect(sr.restored).toBeGreaterThanOrEqual(2);

    // translate to Russian
    await popup.ev(`(() => { const s = document.getElementById('translate-lang'); s.value = 'ru'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    let translated = false;
    for (let i = 0; i < 50; i++) {
      const st = await readPopupState(popup);
      if (/[А-Яа-яЁё]/.test(String(st.output)) && /ru/.test(String(st.meta))) {
        translated = true;
        break;
      }
      await page.waitForTimeout(400);
    }
    expect(translated).toBe(true);

    // exports .txt/.srt/.json
    for (const [id, suffix] of [
      ['btn-txt', '.txt'],
      ['btn-srt', '.srt'],
      ['btn-json', '.json'],
    ] as const) {
      await popup.ev(`document.getElementById('${id}').click()`);
      const file = await waitForDownload(dl, suffix);
      expect(file, `export ${suffix}`).not.toBeNull();
      expect(fs.statSync(file!).size).toBeGreaterThan(10);
      fs.rmSync(file!);
    }

    // history + theme + clear history
    state = await readPopupState(popup);
    expect((state.history as string[]).length).toBeGreaterThanOrEqual(1);
    const themeBefore = await popup.ev<string>(`document.documentElement.getAttribute('data-theme') || ''`);
    await popup.ev(`document.getElementById('btn-theme').click()`);
    await page.waitForTimeout(300);
    const themeAfter = await popup.ev<string>(`document.documentElement.getAttribute('data-theme') || ''`);
    expect(themeAfter).not.toBe(themeBefore);
    await popup.ev(`document.getElementById('btn-clear-history').click()`);
    await page.waitForTimeout(300);
    await popup.ev(`document.getElementById('confirm-ok').click()`);
    await page.waitForTimeout(600);
    state = await readPopupState(popup);
    expect((state.history as string[]).length).toBe(0);
    await popup.close();
  });

  for (const c of [
    { name: 'YouTube', url: YT_CAPTIONS, part: 'jNQXAC9IVRw', meta: 'YouTube', min: 50 },
    { name: 'Rutube', url: RUTUBE, part: '32bd0dc08e8a0157db927ea37213d1a3', meta: 'Rutube', min: 500 },
    { name: 'VK', url: VK, part: 'video-228732394_456239276', meta: 'VK', min: 500 },
  ]) {
    test(`${c.name}: popup captions fetch`, async ({}, testInfo) => {
      testInfo.setTimeout(90_000);
      ext = await launchExt();
      const page = await openPageOrSkip(ext.ctx, c.url, test, 4000);
      await page.bringToFront();
      await activateTab(ext.sw, c.part);
      const popup = await openActionPopup(ext.sw);
      await page.waitForTimeout(800);
      const before = await readPopupState(popup);
      expect(String(before.title)).toContain(c.meta);
      await clickFetch(popup);
      const res = await waitForResult(popup, 45_000);
      const toast = String(res.state.toast || '');
      if (!res.ok && /Failed to fetch|Google|CORS|недоступ|Время|таймаут|сеть|сети/i.test(toast)) {
        test.skip(true, `external service unavailable (${c.name}): ${toast}`);
      }
      expect(res.ok, `fetch ${c.name}: toast=${toast}`).toBe(true);
      expect(String(res.state.output).length).toBeGreaterThan(c.min);
      expect(String(res.state.meta)).toContain(c.meta);
      await popup.close();
    });
  }

  test('non-video page: universal Whisper STT mode + mock health', async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    const stopMock = await startMockWhisper(8765);
    try {
      ext = await launchExt();
      const page = await openPageOrSkip(ext.ctx, 'https://vimeo.com/', test, 1500);
      await page.bringToFront();
      await activateTab(ext.sw, 'vimeo.com');
      const popup = await openActionPopup(ext.sw);
      await page.waitForTimeout(1200);
      const st = await readPopupState(popup);
      expect(String(st.title)).toContain('vimeo.com');
      expect(String(st.title)).toContain('Распознавание звука');
      expect(st.fetchMode).toBe('local-stt');
      expect(st.sttHidden).toBe(false);
      expect(String(st.status)).toContain('mock-small');
      await popup.close();
    } finally {
      await stopMock();
    }
  });

  test('YouTube without captions: clear error, no hang; STT hint visible', async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    ext = await launchExt();
    const page = await openPageOrSkip(ext.ctx, YT_NOCAP, test, 4000);
    await page.bringToFront();
    await activateTab(ext.sw, 'GsFcOU2xGW0');
    const popup = await openActionPopup(ext.sw);
    await page.waitForTimeout(800);
    await clickFetch(popup);
    const res = await waitForResult(popup, 30_000);
    expect(res.ok).toBe(false);
    expect(res.timeout).toBeFalsy();
    expect(String(res.state.toast).length).toBeGreaterThan(5);
    await popup.ev(`(() => { const el = document.querySelector('input[name="fetch-mode"][value="local-stt"]'); if (el) { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
    await page.waitForTimeout(400);
    const st = await readPopupState(popup);
    expect(st.fetchMode).toBe('local-stt');
    expect(st.sttHidden).toBe(false);
    await popup.close();
  });
});

test.describe('in-page panel', () => {
  test('Vimeo: button, transcript, modes, search, seek/highlight, translation, track selector', async ({}, testInfo) => {
    testInfo.setTimeout(90_000);
    ext = await launchExt();
    const page = await openPageOrSkip(ext.ctx, VIMEO, test, 5000);
    await page.locator('video, [class*="VideoPlayer__player"]').first().scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1200);
    const pre = await page.evaluate(() => {
      const host = document.getElementById('video-transcript-inpage-root');
      const btn = host?.shadowRoot?.querySelector('.fp-btn') as HTMLElement | null;
      return { host: !!host, hidden: btn?.hidden ?? true };
    });
    expect(pre.host).toBe(true);
    expect(pre.hidden).toBe(false);

    await page.evaluate(() => {
      (document.getElementById('video-transcript-inpage-root')?.shadowRoot?.querySelector('.fp-btn') as HTMLElement | null)?.click();
    });
    let body = '';
    for (let i = 0; i < 40; i++) {
      body = await page.evaluate(() => document.getElementById('video-transcript-inpage-root')?.shadowRoot?.querySelector('.fp-body')?.textContent || '');
      if (body.length > 10) break;
      await page.waitForTimeout(400);
    }
    expect(body.length).toBeGreaterThan(10);
    const meta = await page.evaluate(() => document.getElementById('video-transcript-inpage-root')?.shadowRoot?.querySelector('.fp-meta')?.textContent || '');
    expect(meta).toContain('Vimeo');
    expect(meta).toContain('en');

    // track selector exists
    const trackOpts = await page.evaluate(() => [...(document.getElementById('video-transcript-inpage-root')?.shadowRoot?.querySelector('.fp-track')?.querySelectorAll('option') || [])].map((o) => (o as HTMLOptionElement).value));
    expect(trackOpts).toEqual(['auto', 'ru', 'en']);

    // search in phrases mode
    const search = await page.evaluate(async () => {
      const sr = document.getElementById('video-transcript-inpage-root')?.shadowRoot;
      sr?.querySelector('.fp-mode-phr')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const inp = sr?.querySelector('.fp-search') as HTMLInputElement | null;
      if (inp) {
        inp.value = 'Vimeo';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await new Promise((r) => setTimeout(r, 500));
      const lines = sr?.querySelectorAll('.fp-line').length || 0;
      const marks = sr?.querySelectorAll('mark').length || 0;
      if (inp) {
        inp.value = '';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await new Promise((r) => setTimeout(r, 500));
      return { lines, marks, restored: sr?.querySelectorAll('.fp-line').length || 0 };
    });
    expect(search.lines).toBeGreaterThanOrEqual(1);
    expect(search.marks).toBeGreaterThanOrEqual(1);
    expect(search.restored).toBeGreaterThan(1);

    // seek click
    const seek = await page.evaluate(async () => {
      const sr = document.getElementById('video-transcript-inpage-root')?.shadowRoot;
      const btns = sr ? [...sr.querySelectorAll('.fp-ts')] : [];
      const target = (btns[1] || btns[0]) as HTMLButtonElement | undefined;
      const label = target?.textContent || '';
      target?.click();
      await new Promise((r) => setTimeout(r, 900));
      const v = document.querySelector('video');
      return { label, time: v?.currentTime ?? 0, current: sr?.querySelectorAll('.fp-line.current').length || 0 };
    });
    expect(seek.time).toBeGreaterThan(5);
    expect(seek.current).toBe(1);

    // translation
    const translated = await page.evaluate(async () => {
      const sr = document.getElementById('video-transcript-inpage-root')?.shadowRoot;
      const s = sr?.querySelector('.fp-lang') as HTMLSelectElement | null;
      if (s) s.value = 'ru';
      sr?.querySelector('.fp-apply')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const text = sr?.querySelector('.fp-body')?.textContent || '';
        if (/[А-Яа-яЁё]/.test(text)) return true;
      }
      return false;
    });
    expect(translated).toBe(true);
  });

  test('drag position saved across reload; option default position resets it', async ({}, testInfo) => {
    testInfo.setTimeout(90_000);
    ext = await launchExt();
    const page = await openPageOrSkip(ext.ctx, VIMEO, test, 5000);
    await page.locator('video').first().scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1200);
    const getRect = () =>
      page.evaluate(() => {
        const b = document.getElementById('video-transcript-inpage-root')?.shadowRoot?.querySelector('.fp-btn') as HTMLElement | null;
        const r = b?.getBoundingClientRect();
        return b && !b.hidden && r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null;
      });
    const before = await getRect();
    expect(before).not.toBeNull();
    const sx = before!.x + before!.w / 2;
    const sy = before!.y + before!.h / 2;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx - 120, sy + 30, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    const after = await getRect();
    expect(after).not.toBeNull();
    expect(Math.abs(after!.x - before!.x)).toBeGreaterThan(40);
    const saved = await ext.sw.evaluate(async () => (await chrome.storage.local.get('inPageButtonPositionSaved')).inPageButtonPositionSaved as { left: number; top: number } | undefined);
    expect(saved).toBeTruthy();
    expect(Math.abs(saved!.left - after!.x)).toBeLessThanOrEqual(2);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(4500);
    await page.locator('video').first().scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1200);
    const afterReload = await getRect();
    expect(afterReload).not.toBeNull();
    expect(Math.abs(afterReload!.x - after!.x)).toBeLessThanOrEqual(3);
    expect(Math.abs(afterReload!.y - after!.y)).toBeLessThanOrEqual(3);

    await ext.sw.evaluate(async () => {
      const cur = ((await chrome.storage.local.get('options')).options || {}) as Record<string, unknown>;
      await chrome.storage.local.set({ options: { ...cur, inPageButtonPosition: 'bottomRight' } });
    });
    await page.waitForTimeout(1000);
    const afterOpt = await getRect();
    const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    expect(afterOpt).not.toBeNull();
    expect(Math.abs(afterOpt!.x + afterOpt!.w - (vp.w - 12))).toBeLessThanOrEqual(5);
    expect(Math.abs(afterOpt!.y + afterOpt!.h - (vp.h - 12))).toBeLessThanOrEqual(5);
    const cleared = await ext.sw.evaluate(async () => Boolean((await chrome.storage.local.get('inPageButtonPositionSaved')).inPageButtonPositionSaved));
    expect(cleared).toBe(false);
  });

  test('YouTube without captions: panel shows error + Whisper hint', async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    ext = await launchExt();
    const page = await openPageOrSkip(ext.ctx, YT_NOCAP, test, 4000);
    await page.evaluate(() => {
      const el = document.querySelector('video') || document.querySelector('[class*="VideoPlayer__player"]');
      el?.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(1200);
    const hidden = await page.evaluate(() => {
      const b = document.getElementById('video-transcript-inpage-root')?.shadowRoot?.querySelector('.fp-btn') as HTMLElement | null;
      return b?.hidden ?? true;
    });
    expect(hidden).toBe(false);
    await page.evaluate(() => {
      (document.getElementById('video-transcript-inpage-root')?.shadowRoot?.querySelector('.fp-btn') as HTMLElement | null)?.click();
    });
    let status = '';
    for (let i = 0; i < 40; i++) {
      status = await page.evaluate(() => document.getElementById('video-transcript-inpage-root')?.shadowRoot?.querySelector('.fp-status')?.textContent || '');
      if (/Не удалось/.test(status)) break;
      await page.waitForTimeout(400);
    }
    expect(status).toContain('Не удалось');
    expect(status).toContain('Whisper');
  });
});

test.describe('batch', () => {
  test('Vimeo x2 -> translate ru, persist, exports md/txt/json/srt.zip, invalid URL', async ({}, testInfo) => {
    testInfo.setTimeout(150_000);
    ext = await launchExt();
    const probe = await openPageOrSkip(ext.ctx, VIMEO, test, 1000);
    await probe.close().catch(() => {});
    const page = await ext.ctx.newPage();
    await page.goto('about:blank');
    await page.bringToFront();
    const dl = path.join(TEMP_DIR, 'batch-dl');
    await enableDownloads(dl);
    await ext.sw.evaluate(async () => {
      await chrome.storage.local.remove('batchState');
    });
    const popup = await openActionPopup(ext.sw);
    await page.waitForTimeout(1000);
    const urls = [VIMEO, 'https://player.vimeo.com/video/76979871', 'not-a-url'].join('\n');
    await popup.ev(`(() => {
      const ta = document.getElementById('batch-input');
      ta.value = ${JSON.stringify(urls)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const l = document.getElementById('batch-lang');
      l.value = 'ru';
      l.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('btn-batch').click();
    })()`);
    let status = '';
    for (let i = 0; i < 90; i++) {
      status = await popup.ev<string>(`document.getElementById('batch-status')?.textContent || ''`);
      if (/Готово: 2\/3/.test(status)) break;
      await page.waitForTimeout(1000);
    }
    expect(status).toContain('Готово: 2/3');
    const list = await popup.ev<string[]>(`[...document.querySelectorAll('#batch-list li')].map(li => li.textContent || '')`);
    expect(list.filter((x) => x.includes('✓')).length).toBe(2);
    expect(list.some((x) => x.includes('✗') && x.includes('Неподдерживаемая ссылка'))).toBe(true);
    const stored = await ext.sw.evaluate(async () => {
      const st = (await chrome.storage.local.get('batchState')).batchState as { lang?: string; items?: Array<{ ok?: boolean; result?: { translatedTo?: string } }> } | undefined;
      return st?.items?.filter((i) => i.ok).map((i) => i.result?.translatedTo) ?? [];
    });
    expect(stored).toEqual(['ru', 'ru']);

    await popup.close();
    const popup2 = await openActionPopup(ext.sw);
    await page.waitForTimeout(1000);
    const restoredList = await popup2.ev<string[]>(`[...document.querySelectorAll('#batch-list li')].map(li => li.textContent || '')`);
    expect(restoredList.length).toBe(3);
    const restoredLang = await popup2.ev<string>(`document.getElementById('batch-lang')?.value || ''`);
    expect(restoredLang).toBe('ru');
    const restoredInput = await popup2.ev<string>(`document.getElementById('batch-input')?.value || ''`);
    expect(restoredInput.length).toBeGreaterThan(10);

    for (const [id, suffix] of [
      ['btn-batch-md', '.md'],
      ['btn-batch-txt', '.txt'],
      ['btn-batch-json', '.json'],
      ['btn-batch-srt', '.srt.zip'],
    ] as const) {
      await popup2.ev(`document.getElementById('${id}').click()`);
      const file = await waitForDownload(dl, suffix);
      expect(file, `batch export ${suffix}`).not.toBeNull();
      expect(fs.statSync(file!).size).toBeGreaterThan(50);
      if (suffix === '.srt.zip') {
        const head = fs.readFileSync(file!).subarray(0, 4).toString('hex');
        expect(head).toBe('504b0304');
      }
      fs.rmSync(file!);
    }
    await popup2.close();
  });
});

test.describe('options', () => {
  test('showAds off by default; inPageButtonPosition persists', async ({}, testInfo) => {
    testInfo.setTimeout(45_000);
    ext = await launchExt();
    const page = await ext.ctx.newPage();
    await page.goto(`chrome-extension://${ext.extId}/src/options/options.html`, { waitUntil: 'load' });
    await page.waitForTimeout(800);
    const initial = await page.evaluate(() => ({
      showAds: (document.getElementById('showAds') as HTMLInputElement).checked,
      pos: (document.getElementById('inPageButtonPosition') as HTMLSelectElement).value,
    }));
    expect(initial.showAds).toBe(false);
    expect(initial.pos).toBe('nearPlayer');
    await page.evaluate(() => {
      const sel = document.getElementById('inPageButtonPosition') as HTMLSelectElement;
      sel.value = 'topLeft';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForTimeout(500);
    const stored = await ext.sw.evaluate(async () => ((await chrome.storage.local.get('options')).options as { inPageButtonPosition?: string } | undefined)?.inPageButtonPosition);
    expect(stored).toBe('topLeft');
    await page.close();
  });
});
