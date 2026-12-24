import {
  downloadBlobFile,
  downloadFile,
  formatResultMeta,
  formatTranscriptText,
  toSrt,
  type DisplayMode,
} from '../shared/export';
import { createZip } from '../shared/zip';
import { bindFetchButton } from '@stt/popup-fetch';
import { supportsLocalStt } from '../shared/browser-capabilities';
import { applyI18n, initI18n, localizeError, t } from '../shared/i18n';
import {
  clearAllHistory,
  formatHistoryLabel,
  getHistory,
  loadHistoryTranscript,
} from '../infra/storage/history.repo';
import { checkServerHealth } from '../infra/stt/local-stt';
import { sendRuntimeMessage, tryRuntimeMessage } from '../infra/chrome/runtime-message';
import { jobToProgress, loadJob } from '../infra/chrome/job-state';
import type { StoredJob } from '../domain/types';
import { getCachedTranslation, getCachedTranscript, getOptions } from '../infra/chrome/storage';
import { getTranslateLanguages } from '../infra/translate/languages';
import { isVideoPageUrl, parseVideoRef, platformLabel } from '../shared/url-parser';
import { formatTime } from '../shared/segmenter';
import type { HistoryEntry } from '../infra/storage/history.repo';
import type { BackgroundResponse, TranscriptResult } from '../domain/types';
import { mountPopupAds } from '../shared/ads';
import { mountDonationFooter, trackActivateOnce, trackInstallOnce } from '../shared/monetization';
import { WHISPER_SERVER_DOWNLOAD_URL } from '../shared/whisper-download';

const $ = (id: string) => document.getElementById(id)!;

let currentResult: TranscriptResult | null = null;
let progressTimer: ReturnType<typeof setInterval> | null = null;
let waitingForJob = false;

interface BatchItem {
  url: string;
  ok: boolean;
  pending?: boolean;
  result?: TranscriptResult;
  error?: string;
  warn?: string;
}
let batchItems: BatchItem[] = [];
let batchRunning = false;
const BATCH_STATE_KEY = 'batchState';
let popupSearchQuery = '';
let popupSearchTimer: ReturnType<typeof setTimeout> | null = null;
let popupLines: HTMLElement[] = [];
let popupLineStarts: number[] = [];
let popupTimeTimer: ReturnType<typeof setInterval> | null = null;

// ───────── Theme handling ─────────
type ThemeChoice = 'auto' | 'light' | 'dark';
const THEME_KEY = 'uiTheme';
const THEME_CYCLE: ThemeChoice[] = ['auto', 'light', 'dark'];

function applyTheme(t: ThemeChoice): void {
  document.documentElement.setAttribute('data-theme', t);
}

async function loadTheme(): Promise<ThemeChoice> {
  try {
    const got = await chrome.storage.sync.get(THEME_KEY);
    const v = (got?.[THEME_KEY] as ThemeChoice | undefined) ?? 'auto';
    return THEME_CYCLE.includes(v) ? v : 'auto';
  } catch {
    return 'auto';
  }
}

async function saveTheme(theme: ThemeChoice): Promise<void> {
  try {
    await chrome.storage.sync.set({ [THEME_KEY]: theme });
  } catch {
    /* ignore */
  }
}

async function cycleTheme(): Promise<void> {
  const cur = (document.documentElement.getAttribute('data-theme') as ThemeChoice) ?? 'auto';
  const next = THEME_CYCLE[(THEME_CYCLE.indexOf(cur) + 1) % THEME_CYCLE.length];
  applyTheme(next);
  await saveTheme(next);
}

// ───────── Toast ─────────
type ToastVariant = 'info' | 'error';

function showToast(message: string, variant: ToastVariant = 'info', durationMs = 3000): void {
  const host = document.getElementById('toast-host');
  if (!host || !message) return;
  const el = document.createElement('div');
  el.className = variant === 'error' ? 'toast toast-error' : 'toast';
  el.setAttribute('role', variant === 'error' ? 'alert' : 'status');

  const body = document.createElement('div');
  body.className = 'toast-body';
  body.textContent = message;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', t('toastClose') || 'Dismiss');
  close.textContent = '×';

  let timer: number | null = window.setTimeout(dismiss, durationMs);
  function dismiss(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    el.remove();
  }
  close.addEventListener('click', dismiss);

  el.append(body, close);
  host.appendChild(el);
}

function setExportButtonsEnabled(enabled: boolean): void {
  ['btn-copy', 'btn-txt', 'btn-srt', 'btn-json'].forEach((id) => {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.disabled = !enabled;
  });
}

function showSkeleton(show: boolean): void {
  const el = document.getElementById('skeleton');
  if (el) el.classList.toggle('hidden', !show);
}

function getViewMode(): DisplayMode {
  const el = document.querySelector<HTMLInputElement>('input[name="view-mode"]:checked');
  return (el?.value as DisplayMode) ?? 'minutes';
}

function getFetchMode(): 'captions' | 'local-stt' {
  const el = document.querySelector<HTMLInputElement>('input[name="fetch-mode"]:checked');
  return (el?.value as 'captions' | 'local-stt') ?? 'captions';
}

function showError(msg: string): void {
  showToast(localizeError(msg), 'error', 5000);
}

function hideError(): void {
  /* toasts auto-dismiss; no-op for compatibility */
}

function setLoading(loading: boolean): void {
  const btn = $('btn-fetch') as HTMLButtonElement;
  btn.disabled = loading;
  $('btn-cancel').classList.toggle('hidden', !loading);
  $('progress-wrap').classList.toggle('hidden', !loading);
  showSkeleton(loading && !currentResult);
}

function fillTranslateLanguages(): void {
  const select = $('translate-lang') as HTMLSelectElement;
  select.replaceChildren(
    ...getTranslateLanguages().map((l) => {
      const opt = document.createElement('option');
      opt.value = l.code;
      opt.textContent = l.label;
      return opt;
    }),
  );
}

function appendHighlightedPopup(parent: HTMLElement, text: string, q: string): void {
  if (!q) {
    parent.textContent = text;
    return;
  }
  const lower = text.toLowerCase();
  let pos = 0;
  while (pos < text.length) {
    const i = lower.indexOf(q, pos);
    if (i < 0) {
      parent.appendChild(document.createTextNode(text.slice(pos)));
      break;
    }
    if (i > pos) parent.appendChild(document.createTextNode(text.slice(pos, i)));
    const mark = document.createElement('mark');
    mark.textContent = text.slice(i, i + q.length);
    parent.appendChild(mark);
    pos = i + q.length;
  }
}

function seekActiveTabVideo(seconds: number): void {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (!tabId) return;
    chrome.scripting
      .executeScript({
        target: { tabId },
        func: (sec: number) => {
          const v = document.querySelector('video') as HTMLVideoElement | null;
          if (v) {
            try {
              v.currentTime = sec;
              void v.play().catch(() => {});
            } catch {
              /* ignore */
            }
          }
        },
        args: [seconds],
      })
      .catch(() => {});
  });
}

function updatePopupHighlight(t: number): void {
  if (!popupLines.length || !popupLineStarts.length) return;
  let idx = 0;
  for (let i = 0; i < popupLineStarts.length; i++) {
    if (popupLineStarts[i] <= t) idx = i;
    else break;
  }
  popupLines.forEach((el, i) => el.classList.toggle('current', i === idx));
  const out = $('output');
  const cur = popupLines[idx];
  if (cur && out) {
    const br = out.getBoundingClientRect();
    const cr = cur.getBoundingClientRect();
    if (cr.top < br.top) out.scrollTop += cr.top - br.top - 4;
    else if (cr.bottom > br.bottom) out.scrollTop += cr.bottom - br.bottom + 4;
  }
}

function renderPopupBody(): void {
  const out = $('output');
  popupLines = [];
  popupLineStarts = [];
  if (!out) return;
  out.replaceChildren();
  if (!currentResult) return;
  const q = popupSearchQuery.trim().toLowerCase();
  const items =
    getViewMode() === 'minutes'
      ? currentResult.byMinute.map((b) => ({
          start: b.start,
          label: `[${formatTime(b.start)} – ${formatTime(b.end)}]`,
          text: b.text,
        }))
      : currentResult.segments.map((s) => ({
          start: s.start,
          label: `[${formatTime(s.start)}]`,
          text: s.text,
        }));
  const visible = q
    ? items.filter((it) => it.text.toLowerCase().includes(q) || it.label.toLowerCase().includes(q))
    : items;
  if (q && !visible.length) {
    const empty = document.createElement('div');
    empty.textContent = t('resultNoMatches');
    out.appendChild(empty);
    return;
  }
  const canSeek = currentResult.platform !== 'vk';
  for (const item of visible) {
    const line = document.createElement('div');
    line.className = 'out-line';
    const ts = document.createElement('button');
    ts.type = 'button';
    ts.className = 'out-ts';
    ts.textContent = item.label;
    if (canSeek) {
      ts.addEventListener('click', () => seekActiveTabVideo(item.start));
    } else {
      ts.disabled = true;
    }
    const span = document.createElement('span');
    span.className = 'out-txt';
    appendHighlightedPopup(span, item.text, q);
    line.append(ts, span);
    out.appendChild(line);
    popupLines.push(line);
    popupLineStarts.push(item.start);
  }
}

function renderResult(result: TranscriptResult): void {
  currentResult = result;
  void trackActivateOnce();
  renderPopupBody();
  $('result-section').classList.remove('hidden');
  $('translate-row').classList.remove('hidden');
  showSkeleton(false);
  setExportButtonsEnabled(true);

  const select = $('translate-lang') as HTMLSelectElement;
  select.value = result.translatedTo ?? '';

  $('result-meta').textContent = formatResultMeta(result);
  const titleEl = $('video-title');
  titleEl.textContent = result.title?.trim() || result.videoId;
  titleEl.classList.remove('muted');
  void renderHistoryList();
}

async function renderHistoryList(): Promise<void> {
  const list = $('history-list');
  const empty = $('history-empty');
  const entries = await getHistory();

  list.replaceChildren();
  if (!entries.length) {
    list.classList.add('hidden');
    empty.classList.remove('hidden');
    return;
  }

  empty.classList.add('hidden');
  list.classList.remove('hidden');

  for (const entry of entries) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = formatHistoryLabel(entry);
    if (
      currentResult?.platform === entry.platform &&
      currentResult?.videoId === entry.videoId
    ) {
      btn.classList.add('active');
    }
    btn.addEventListener('click', () => void openHistoryEntry(entry));
    li.appendChild(btn);
    list.appendChild(li);
  }
}

async function openHistoryEntry(entry: HistoryEntry): Promise<void> {
  hideError();
  const result = await loadHistoryTranscript(entry.platform, entry.videoId);
  if (!result) {
    showError(t('errHistoryNotFound'));
    void renderHistoryList();
    return;
  }
  renderResult(result);
}

function hideResultPanel(): void {
  currentResult = null;
  $('result-section').classList.add('hidden');
  $('translate-row').classList.add('hidden');
  setExportButtonsEnabled(false);
}

function confirmInPopup(
  message: string,
  options?: { title?: string; okLabel?: string },
): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = $('confirm-dialog');
    const okBtn = $('confirm-ok') as HTMLButtonElement;
    const cancelBtn = $('confirm-cancel') as HTMLButtonElement;

    $('confirm-title').textContent = options?.title ?? t('confirmTitle');
    $('confirm-message').textContent = message;
    okBtn.textContent = options?.okLabel ?? t('confirmDelete');

    const finish = (ok: boolean) => {
      dialog.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      dialog.querySelectorAll('[data-confirm-dismiss]').forEach((el) => {
        el.removeEventListener('click', onCancel);
      });
      resolve(ok);
    };

    const onOk = () => finish(true);
    const onCancel = () => finish(false);

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    dialog.querySelectorAll('[data-confirm-dismiss]').forEach((el) => {
      el.addEventListener('click', onCancel);
    });

    dialog.classList.remove('hidden');
    cancelBtn.focus();
  });
}

function renderBatch(): void {
  const list = document.getElementById('batch-list');
  const status = document.getElementById('batch-status');
  if (list) {
    list.replaceChildren();
    for (const item of batchItems) {
      const li = document.createElement('li');
      if (item.pending) {
        li.textContent = `… ${item.url}`;
      } else if (item.ok && item.result) {
        li.className = 'batch-ok';
        const warn = item.warn ? ` — ${item.warn}` : '';
        li.textContent = `✓ ${item.result.title?.trim() || item.url} (${item.result.language || '—'}, ${Math.max(1, Math.ceil(item.result.durationSec / 60))} мин)${warn}`;
      } else {
        li.className = 'batch-err';
        li.textContent = `✗ ${item.url} — ${item.error || t('errUnknown')}`;
      }
      list.appendChild(li);
    }
  }
  if (status && !batchRunning && batchItems.length) {
    const okCount = batchItems.filter((i) => i.ok).length;
    status.textContent = `${t('batchDone')}: ${okCount}/${batchItems.length}`;
  }
  const hasOk = batchItems.some((i) => i.ok && i.result);
  for (const id of ['btn-batch-md', 'btn-batch-txt', 'btn-batch-json', 'btn-batch-srt']) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.disabled = !hasOk || batchRunning;
  }
  const runBtn = document.getElementById('btn-batch') as HTMLButtonElement | null;
  if (runBtn) runBtn.disabled = batchRunning;
  const langSel = document.getElementById('batch-lang') as HTMLSelectElement | null;
  if (langSel) langSel.disabled = batchRunning;
}

function fillBatchLang(): void {
  const sel = document.getElementById('batch-lang') as HTMLSelectElement | null;
  if (!sel) return;
  const current = sel.value;
  sel.replaceChildren(
    ...getTranslateLanguages().map((l) => {
      const o = document.createElement('option');
      o.value = l.code;
      o.textContent = l.code === '' ? t('langOriginal') : l.label;
      return o;
    }),
  );
  if (current) sel.value = current;
}

function isYoutubePlaylistUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    if (host !== 'youtube.com' && !host.endsWith('.youtube.com')) return false;
    return u.pathname.includes('/playlist') || (Boolean(u.searchParams.get('list')) && !u.searchParams.get('v'));
  } catch {
    return false;
  }
}

async function saveBatchState(): Promise<void> {
  try {
    const input = (document.getElementById('batch-input') as HTMLTextAreaElement | null)?.value ?? '';
    const lang = (document.getElementById('batch-lang') as HTMLSelectElement | null)?.value ?? '';
    await chrome.storage.local.set({
      [BATCH_STATE_KEY]: {
        input,
        lang,
        items: batchItems.map((i) => ({ ...i, pending: false })),
      },
    });
  } catch {
    /* ignore */
  }
}

async function loadBatchState(): Promise<void> {
  try {
    const got = await chrome.storage.local.get(BATCH_STATE_KEY);
    const st = got?.[BATCH_STATE_KEY] as
      | { input?: string; lang?: string; items?: BatchItem[] }
      | undefined;
    if (!st) return;
    const inputEl = document.getElementById('batch-input') as HTMLTextAreaElement | null;
    if (inputEl && typeof st.input === 'string') inputEl.value = st.input;
    const langSel = document.getElementById('batch-lang') as HTMLSelectElement | null;
    if (langSel && typeof st.lang === 'string') langSel.value = st.lang;
    if (Array.isArray(st.items)) {
      batchItems = st.items.map((i) =>
        i.pending ? { ...i, pending: false, ok: false, error: t('errCancelled') } : i,
      );
      renderBatch();
    }
  } catch {
    /* ignore */
  }
}

async function runBatch(): Promise<void> {
  if (batchRunning) return;
  const input = (document.getElementById('batch-input') as HTMLTextAreaElement | null)?.value ?? '';
  const urls = input
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const status = document.getElementById('batch-status');
  if (!urls.length) {
    if (status) status.textContent = t('batchEmpty');
    return;
  }
  const targetLang = (document.getElementById('batch-lang') as HTMLSelectElement | null)?.value ?? '';
  batchRunning = true;
  const resolved: BatchItem[] = [];
  for (const line of urls) {
    if (isYoutubePlaylistUrl(line)) {
      if (status) status.textContent = `${t('batchRun')}: ${line}`;
      try {
        const exp = await sendRuntimeMessage<BackgroundResponse>(
          { type: 'EXPAND_PLAYLIST', url: line },
          60_000,
        );
        if (exp?.ok && exp.urls?.length) {
          for (const u of exp.urls) resolved.push({ url: u, ok: false, pending: true });
        } else {
          resolved.push({ url: line, ok: false, error: exp?.error ?? t('errUnknown') });
        }
      } catch (e) {
        resolved.push({
          url: line,
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    } else {
      resolved.push({ url: line, ok: false, pending: true });
    }
  }
  batchItems = resolved;
  renderBatch();
  void saveBatchState();
  let done = 0;
  for (let i = 0; i < batchItems.length; i++) {
    const item = batchItems[i];
    if (!item.pending) {
      done++;
      if (status) status.textContent = `${t('batchDone')}: ${done}/${batchItems.length}`;
      renderBatch();
      continue;
    }
    try {
      const res = await sendRuntimeMessage<BackgroundResponse>(
        { type: 'FETCH_URL_TRANSCRIPT', url: item.url },
        90_000,
      );
      if (res?.ok && res.result) {
        item.ok = true;
        item.result = res.result;
        if (targetLang) {
          if (status) {
            status.textContent = `${t('batchDone')}: ${done}/${batchItems.length} · ${t('progressTranslating')}`;
          }
          try {
            const tr = await sendRuntimeMessage<BackgroundResponse>(
              { type: 'TRANSLATE', result: item.result, targetLang },
              300_000,
            );
            if (tr?.ok && tr.result) {
              item.result = tr.result;
            } else {
              item.warn = tr?.error ?? t('errTranslateFailed');
            }
          } catch (e) {
            item.warn = e instanceof Error ? e.message : String(e);
          }
        }
      } else {
        item.ok = false;
        item.error = res?.error ?? t('errUnknown');
      }
    } catch (e) {
      item.ok = false;
      item.error = e instanceof Error ? e.message : String(e);
    }
    item.pending = false;
    done++;
    if (status) status.textContent = `${t('batchDone')}: ${done}/${batchItems.length}`;
    renderBatch();
    void saveBatchState();
  }
  batchRunning = false;
  renderBatch();
  void saveBatchState();
}

function batchOkItems(): Array<{ item: BatchItem; result: TranscriptResult }> {
  return batchItems
    .filter((i): i is BatchItem & { result: TranscriptResult } => Boolean(i.ok && i.result))
    .map((item) => ({ item, result: item.result }));
}

function exportBatch(kind: 'md' | 'txt' | 'json' | 'srtzip'): void {
  const ok = batchOkItems();
  if (!ok.length) return;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  if (kind === 'srtzip') {
    const used = new Set<string>();
    const entries = ok.map(({ result }, idx) => {
      const raw = (result.title?.trim() || result.videoId || `video-${idx + 1}`)
        .replace(/[\\/:*?"<>|]+/g, '_')
        .slice(0, 80) || `video-${idx + 1}`;
      let name = `${raw}.srt`;
      if (used.has(name)) name = `${raw}-${idx + 1}.srt`;
      used.add(name);
      return { name, data: toSrt(result.segments) };
    });
    downloadBlobFile(`transcripts-${stamp}.srt.zip`, createZip(entries));
  } else if (kind === 'md') {
    const md = ok
      .map(
        ({ item, result }) =>
          `# ${result.title?.trim() || result.videoId}\n\n${item.url}\n\n${formatTranscriptText(result, 'minutes')}`,
      )
      .join('\n\n---\n\n');
    downloadFile(`transcripts-${stamp}.md`, md, 'text/markdown;charset=utf-8');
  } else if (kind === 'txt') {
    const txt = ok
      .map(
        ({ item, result }) =>
          `=== ${result.title?.trim() || result.videoId} ===\n${item.url}\n\n${formatTranscriptText(result, 'minutes')}`,
      )
      .join('\n\n');
    downloadFile(`transcripts-${stamp}.txt`, txt, 'text/plain;charset=utf-8');
  } else {
    const json = JSON.stringify(
      ok.map(({ item, result }) => ({
        url: item.url,
        platform: result.platform,
        videoId: result.videoId,
        title: result.title,
        language: result.language,
        durationSec: result.durationSec,
        text: formatTranscriptText(result, 'minutes'),
        result,
      })),
      null,
      2,
    );
    downloadFile(`transcripts-${stamp}.json`, json, 'application/json;charset=utf-8');
  }
}

async function clearHistory(): Promise<void> {
  const ok = await confirmInPopup(t('clearHistoryMessage'), {
    title: t('clearHistoryTitle'),
    okLabel: t('confirmDelete'),
  });
  if (!ok) {
    return;
  }
  await clearAllHistory();
  hideResultPanel();
  void renderHistoryList();
  void refreshTabInfo();
}

async function applyTranslation(): Promise<void> {
  if (!currentResult) return;
  const targetLang = ($('translate-lang') as HTMLSelectElement).value;
  hideError();
  setTranslateLoading(true);
  $('progress-wrap').classList.remove('hidden');
  ($('progress-fill') as HTMLElement).style.width = '0%';
  $('progress-text').textContent = targetLang ? t('progressTranslating') : t('progressRestoring');
  startProgressPolling();
  try {
    const segCount =
      currentResult.originalSegments?.length ?? currentResult.segments.length;
    const byMinutes = segCount > 200;
    const minuteCount = Math.max(1, Math.ceil(currentResult.durationSec / 60));
    const timeoutMs = byMinutes
      ? Math.min(minuteCount * 12_000, 3_600_000)
      : Math.min(Math.max(segCount * 400, 120_000), 900_000);

    const res = await sendRuntimeMessage<BackgroundResponse>(
      {
        type: 'TRANSLATE',
        result: currentResult,
        targetLang,
      },
      timeoutMs,
    );
    if (!res?.ok || !res.result) {
      showError(res?.error ?? t('errTranslateFailed'));
      return;
    }
    renderResult(res.result);
  } catch (e) {
    const res = await tryRuntimeMessage<BackgroundResponse>({ type: 'GET_PROGRESS' }, 3000);
    if (!res?.progress?.active) {
      showError(e instanceof Error ? e.message : String(e));
    }
  } finally {
    setTranslateLoading(false);
    const res = await tryRuntimeMessage<BackgroundResponse>({ type: 'GET_PROGRESS' }, 3000);
    if (!res?.progress?.active) {
      stopProgressPolling();
      $('progress-wrap').classList.add('hidden');
    }
  }
}

function setTranslateLoading(loading: boolean): void {
  const btn = $('btn-translate') as HTMLButtonElement;
  const select = $('translate-lang') as HTMLSelectElement;
  btn.disabled = loading;
  select.disabled = loading;
  if (loading && !targetLangSelected()) {
    $('status-line').textContent = '';
  } else if (loading) {
    $('status-line').textContent = t('translating');
  } else if (currentResult) {
    $('status-line').textContent = '';
  }
}

function targetLangSelected(): boolean {
  return Boolean(($('translate-lang') as HTMLSelectElement).value);
}

function setVideoTitle(text: string, muted = false): void {
  const el = $('video-title');
  el.textContent = text;
  el.classList.toggle('muted', muted);
}

function isGenericWebUrl(url?: string): boolean {
  try {
    const u = new URL(url ?? '');
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function hostLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

async function refreshTabInfo(): Promise<{ platform: import('../domain/types').VideoPlatform; videoId: string } | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url) {
    setVideoTitle(t('errNoTab'), true);
    return null;
  }
  const ref = parseVideoRef(tab.url);
  if (!ref || !isVideoPageUrl(tab.url)) {
    if (supportsLocalStt() && isGenericWebUrl(tab.url)) {
      const sttRadio = document.querySelector<HTMLInputElement>(
        'input[name="fetch-mode"][value="local-stt"]',
      );
      if (sttRadio && !sttRadio.checked) {
        sttRadio.checked = true;
        updateSttHint();
      }
      setVideoTitle(`${hostLabel(tab.url)} · ${t('sttGenericTitle')}`, true);
      await updateServerStatusLine();
      return null;
    }
    setVideoTitle(t('errOpenVideo'), true);
    $('status-line').textContent = t('statusOpenVideo');
    return null;
  }

  setVideoTitle(`${platformLabel(ref.platform)} · ${ref.videoId}`, true);
  preferCaptionsModeForPlatform(ref.platform);
  await updateServerStatusLine();
  return ref;
}

async function updateServerStatusLine(): Promise<void> {
  if (currentResult) return;
  const sttMode = getFetchMode() === 'local-stt';
  const el = $('status-line');
  try {
    const opts = await getOptions();
    const h = await checkServerHealth(opts.serverUrl);
    if (sttMode) {
      el.textContent = t('statusWhisperReady', h.model ?? 'ok');
      return;
    }
    if (h.translate === 'argos') {
      el.textContent = t('statusArgos');
      return;
    }
    el.textContent = t('statusNoArgos');
  } catch {
    renderServerDownStatus(el, sttMode);
  }
}

/** When the local server is down, show a clickable download link instead of plain text. */
function renderServerDownStatus(el: HTMLElement, sttMode: boolean): void {
  const text = sttMode ? t('statusStartServer') : t('statusWhisperDown');
  el.textContent = '';
  const span = document.createElement('span');
  span.textContent = `${text} `;
  el.appendChild(span);
  const link = document.createElement('a');
  link.href = WHISPER_SERVER_DOWNLOAD_URL;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = t('downloadLink');
  el.appendChild(link);
}

function applyProgressUI(p: { processedSec: number; totalSec: number; phase: string }): void {
  const pct = p.totalSec > 0 ? Math.min(100, (p.processedSec / p.totalSec) * 100) : 0;
  ($('progress-fill') as HTMLElement).style.width = `${pct}%`;
  $('progress-text').textContent = p.phase;
}

async function loadResultForJob(job?: StoredJob | null): Promise<void> {
  if (!job?.platform || !job.videoId) return;
  if (job.kind === 'translate' && job.targetLang) {
    const translated = await getCachedTranslation(job.platform, job.videoId, job.targetLang);
    if (translated) {
      renderResult(translated);
      return;
    }
  }
  const cached = await getCachedTranscript(job.platform, job.videoId);
  if (cached) renderResult(cached);
}

function startProgressPolling(): void {
  stopProgressPolling();
  waitingForJob = true;
  progressTimer = setInterval(async () => {
    const res = await tryRuntimeMessage<BackgroundResponse>({ type: 'GET_PROGRESS' }, 3000);
    const p = res?.progress;
    const job = res?.job;

    if (p?.active) {
      setLoading(true);
      $('progress-wrap').classList.remove('hidden');
      applyProgressUI(p);
      return;
    }

    if (!waitingForJob) return;
    waitingForJob = false;
    stopProgressPolling();
    setLoading(false);

    if (job?.error) {
      showError(job.error);
      return;
    }
    await loadResultForJob(job);
  }, 400);
}

function stopProgressPolling(): void {
  waitingForJob = false;
  if (progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
}

async function restoreSession(): Promise<void> {
  const res = await tryRuntimeMessage<BackgroundResponse>({ type: 'GET_PROGRESS' }, 3000);
  const job = res?.job ?? (await loadJob());
  const p = res?.progress ?? (job.active ? jobToProgress(job) : undefined);

  if (p?.active || job.active) {
    hideError();
    setLoading(true);
    $('progress-wrap').classList.remove('hidden');
    applyProgressUI(p ?? jobToProgress(job));
    startProgressPolling();
    return;
  }

  const ref = await refreshTabInfo();

  const jobMatchesTab =
    !!ref && job.platform === ref.platform && job.videoId === ref.videoId;
  if (jobMatchesTab && job.finishedAt && Date.now() - job.finishedAt < 10 * 60_000) {
    if (job.error) showError(job.error);
    else await loadResultForJob(job);
    return;
  }

  if (ref) {
    const cached = await getCachedTranscript(ref.platform, ref.videoId);
    if (cached) renderResult(cached);
  }
}

async function fetchTranscript(force = false, streamIdFromClick?: string): Promise<void> {
  hideError();
  const mode = getFetchMode();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const ref = tab?.url ? parseVideoRef(tab.url) : null;
  const videoPage = Boolean(ref && tab?.url && isVideoPageUrl(tab.url));
  const genericSttPage = !videoPage && mode === 'local-stt' && supportsLocalStt() && isGenericWebUrl(tab?.url);
  if (!videoPage && !genericSttPage) {
    showError(t('errOpenVideoFirst'));
    return;
  }
  if (!tab?.url) {
    showError(t('errOpenVideoFirst'));
    return;
  }
  const platform: import('../domain/types').VideoPlatform = videoPage && ref ? ref.platform : 'web';
  const videoId =
    videoPage && ref ? ref.videoId : `web-${tab.id}-${Math.floor(Date.now() / 1000)}`;
  setVideoTitle(
    videoPage && ref
      ? `${platformLabel(ref.platform)} · ${ref.videoId}`
      : `${hostLabel(tab.url)} · ${t('sttGenericTitle')}`,
    true,
  );

  const options = await getOptions();
  setLoading(true);
  $('progress-text').textContent =
    mode === 'local-stt' ? t('progressCapturing') : t('progressLoading');
  startProgressPolling();

  try {
    let streamId = streamIdFromClick;
    if (mode === 'local-stt' && !__FIREFOX_BUILD__) {
      if (!tab.id) throw new Error(t('errNoActiveTab'));
      if (!streamId) {
        const { acquireTabCaptureStreamId } = await import('@stt/tab-capture');
        streamId = await acquireTabCaptureStreamId(tab.id);
      }
    }

    const maxRecord = Math.min(Math.max(options.sttMaxRecordSec || 300, 30), 3600);
    const timeoutMs =
      mode === 'local-stt'
        ? (maxRecord + 600) * 1000
        : platform === 'rutube'
          ? 90_000
          : 60_000;

    const res = await sendRuntimeMessage<BackgroundResponse>(
      {
        type: 'GET_TRANSCRIPT',
        platform,
        videoId,
        force,
        mode,
        streamId,
      },
      timeoutMs,
    );

    if (!res) {
      showError(t('errNoResponse'));
      return;
    }
    if (!res.ok || !res.result) {
      showError(res.error ?? t('errUnknown'));
      return;
    }
    renderResult(res.result);
  } catch (e) {
    const res = await tryRuntimeMessage<BackgroundResponse>({ type: 'GET_PROGRESS' }, 3000);
    if (!res?.progress?.active) {
      showError(e instanceof Error ? e.message : String(e));
    }
  } finally {
    const res = await tryRuntimeMessage<BackgroundResponse>({ type: 'GET_PROGRESS' }, 3000);
    if (!res?.progress?.active) {
      setLoading(false);
      stopProgressPolling();
    }
  }
}

function applyBrowserUiLimits(): void {
  if (supportsLocalStt()) return;
  $('stt-mode-label').classList.add('hidden');
  $('stt-hint').classList.add('hidden');
  const cap = document.querySelector<HTMLInputElement>(
    'input[name="fetch-mode"][value="captions"]',
  );
  if (cap) cap.checked = true;
}

function updateSttHint(): void {
  const stt = getFetchMode() === 'local-stt';
  $('stt-hint').classList.toggle('hidden', !stt || !supportsLocalStt());
  $('captions-hint').classList.toggle('hidden', stt);
}

function preferCaptionsModeForPlatform(platform: import('../domain/types').VideoPlatform): void {
  if (platform === 'rutube' || platform === 'vk') {
    const cap = document.querySelector<HTMLInputElement>('input[name="fetch-mode"][value="captions"]');
    if (cap) cap.checked = true;
    updateSttHint();
  }
}

document.querySelectorAll('input[name="fetch-mode"]').forEach((el) => {
  el.addEventListener('change', () => {
    updateSttHint();
    void updateServerStatusLine();
  });
});
updateSttHint();

document.querySelectorAll('input[name="view-mode"]').forEach((el) => {
  el.addEventListener('change', () => {
    if (currentResult) renderPopupBody();
  });
});

const popupSearchEl = document.getElementById('result-search') as HTMLInputElement | null;
popupSearchEl?.addEventListener('input', () => {
  popupSearchQuery = popupSearchEl.value;
  if (popupSearchTimer) clearTimeout(popupSearchTimer);
  popupSearchTimer = setTimeout(() => {
    if (currentResult) renderPopupBody();
  }, 180);
});

bindFetchButton({
  $,
  getFetchMode,
  fetchTranscript,
  showError,
  hideError,
  setLoading,
  t,
});

$('btn-cancel').addEventListener('click', async () => {
  await tryRuntimeMessage({ type: 'CANCEL_STT' }, 5000);
  setLoading(false);
  stopProgressPolling();
});

$('open-options').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

$('btn-copy').addEventListener('click', async () => {
  if (!currentResult) return;
  await navigator.clipboard.writeText(formatTranscriptText(currentResult, getViewMode()));
});

$('btn-txt').addEventListener('click', () => {
  if (!currentResult) return;
  const text = formatTranscriptText(currentResult, getViewMode());
  downloadFile(`${currentResult.videoId}.txt`, text, 'text/plain;charset=utf-8');
});

$('btn-srt').addEventListener('click', () => {
  if (!currentResult) return;
  downloadFile(`${currentResult.videoId}.srt`, toSrt(currentResult.segments), 'text/plain');
});

$('btn-json').addEventListener('click', () => {
  if (!currentResult) return;
  downloadFile(
    `${currentResult.videoId}.json`,
    JSON.stringify(currentResult, null, 2),
    'application/json',
  );
});

$('btn-translate').addEventListener('click', () => void applyTranslation());
$('translate-lang').addEventListener('change', () => void applyTranslation());
$('btn-clear-history').addEventListener('click', () => void clearHistory());
document.getElementById('btn-batch')?.addEventListener('click', () => void runBatch());
document.getElementById('btn-batch-md')?.addEventListener('click', () => exportBatch('md'));
document.getElementById('btn-batch-txt')?.addEventListener('click', () => exportBatch('txt'));
document.getElementById('btn-batch-json')?.addEventListener('click', () => exportBatch('json'));
document.getElementById('btn-batch-srt')?.addEventListener('click', () => exportBatch('srtzip'));
document.getElementById('batch-input')?.addEventListener('input', () => void saveBatchState());
document.getElementById('batch-lang')?.addEventListener('change', () => void saveBatchState());

const themeBtn = document.getElementById('btn-theme');
if (themeBtn) themeBtn.addEventListener('click', () => void cycleTheme());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.uiJob) return;
  const job = changes.uiJob.newValue as StoredJob | undefined;
  if (!job) return;
  if (job.active) {
    hideError();
    setLoading(true);
    $('progress-wrap').classList.remove('hidden');
    applyProgressUI(job);
    if (!progressTimer) startProgressPolling();
    return;
  }
  if (waitingForJob) return;
  if (job.error) showError(job.error);
  else void loadResultForJob(job);
});

void (async () => {
  applyTheme(await loadTheme());
  await initI18n();
  applyI18n();
  applyBrowserUiLimits();
  fillTranslateLanguages();
  fillBatchLang();
  void renderHistoryList();
  void loadBatchState();
  void restoreSession();
  if (popupTimeTimer) clearInterval(popupTimeTimer);
  popupTimeTimer = setInterval(() => {
    if (!currentResult || document.hidden) return;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs[0]?.id;
      if (!tabId) return;
      chrome.scripting
        .executeScript({
          target: { tabId },
          func: () => {
            const v = document.querySelector('video') as HTMLVideoElement | null;
            return v ? v.currentTime : null;
          },
        })
        .then((res) => {
          const cur = res?.[0]?.result;
          if (typeof cur === 'number') updatePopupHighlight(cur);
        })
        .catch(() => {});
    });
  }, 800);
  void trackInstallOnce();
  void mountPopupAds();
  const donationHost = document.getElementById('donation-host');
  if (donationHost) void mountDonationFooter(donationHost);
})();
