/**
 * In-page transcript button + panel.
 *
 * Adds a small "Стенограмма" button next to the video player on supported
 * sites. Clicking it asks the service worker for captions via the existing
 * GET_TRANSCRIPT message and renders the result in an isolated shadow-DOM
 * panel (copy / TXT / SRT), without opening the action popup.
 *
 * Captions-only: STT requires the action popup (tabCapture activeTab grant).
 */
import { parseVideoRef } from '../shared/url-parser';
import { downloadFile, formatTranscriptText, toSrt } from '../shared/export';
import type { TranscriptResult } from '../domain/types';

const HOST_ID = 'video-transcript-inpage-root';

interface Labels {
  button: string;
  title: string;
  loading: string;
  copy: string;
  copied: string;
  close: string;
  txt: string;
  srt: string;
  errorPrefix: string;
  sttHint: string;
}

const LABELS: Record<string, Labels> = {
  ru: {
    button: 'Стенограмма',
    title: 'Стенограмма видео',
    loading: 'Загружаю стенограмму…',
    copy: 'Копировать',
    copied: 'Скопировано',
    close: 'Закрыть',
    txt: '.txt',
    srt: '.srt',
    errorPrefix: 'Не удалось получить стенограмму',
    sttHint: 'Если субтитров нет — откройте расширение и выберите «Из аудио (Whisper)».',
  },
  en: {
    button: 'Transcript',
    title: 'Video transcript',
    loading: 'Loading transcript…',
    copy: 'Copy',
    copied: 'Copied',
    close: 'Close',
    txt: '.txt',
    srt: '.srt',
    errorPrefix: 'Could not get transcript',
    sttHint: 'No subtitles? Open the extension popup and choose "From audio (Whisper)".',
  },
  uk: {
    button: 'Стенограма',
    title: 'Стенограма відео',
    loading: 'Завантажую стенограму…',
    copy: 'Копіювати',
    copied: 'Скопійовано',
    close: 'Закрити',
    txt: '.txt',
    srt: '.srt',
    errorPrefix: 'Не вдалося отримати стенограму',
    sttHint: 'Якщо субтитрів немає — відкрийте розширення та виберіть «З аудіо (Whisper)».',
  },
  de: {
    button: 'Transkript',
    title: 'Video-Transkript',
    loading: 'Transkript wird geladen…',
    copy: 'Kopieren',
    copied: 'Kopiert',
    close: 'Schließen',
    txt: '.txt',
    srt: '.srt',
    errorPrefix: 'Transkript konnte nicht geladen werden',
    sttHint: 'Keine Untertitel? Öffne die Erweiterung und wähle „Aus Audio (Whisper)“.',
  },
  es: {
    button: 'Transcripción',
    title: 'Transcripción del video',
    loading: 'Cargando transcripción…',
    copy: 'Copiar',
    copied: 'Copiado',
    close: 'Cerrar',
    txt: '.txt',
    srt: '.srt',
    errorPrefix: 'No se pudo obtener la transcripción',
    sttHint: '¿Sin subtítulos? Abre la extensión y elige «Desde audio (Whisper)».',
  },
  fr: {
    button: 'Transcription',
    title: 'Transcription vidéo',
    loading: 'Chargement de la transcription…',
    copy: 'Copier',
    copied: 'Copié',
    close: 'Fermer',
    txt: '.txt',
    srt: '.srt',
    errorPrefix: 'Impossible d’obtenir la transcription',
    sttHint: 'Pas de sous-titres ? Ouvrez l’extension et choisissez « Depuis l’audio (Whisper) ».',
  },
};

function pickLabels(): Labels {
  const lang = (document.documentElement.lang || navigator.language || 'ru').slice(0, 2).toLowerCase();
  return LABELS[lang] ?? LABELS.en;
}

interface InPageUi {
  host: HTMLDivElement;
  button: HTMLButtonElement;
  panel: HTMLDivElement;
  meta: HTMLDivElement;
  status: HTMLDivElement;
  body: HTMLPreElement;
  toast: HTMLDivElement;
  copyBtn: HTMLButtonElement;
  txtBtn: HTMLButtonElement;
  srtBtn: HTMLButtonElement;
  closeBtn: HTMLButtonElement;
}

let ui: InPageUi | null = null;
let currentResult: TranscriptResult | null = null;
let currentVideoKey = '';
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function createUi(labels: Labels): InPageUi {
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.all = 'initial';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
    .fp-btn {
      position: fixed; z-index: 2147483646; display: inline-flex; align-items: center; gap: 6px;
      height: 32px; padding: 0 12px; border: 1px solid rgba(255,255,255,.18); border-radius: 8px;
      background: rgba(17, 20, 28, .88); color: #fff; font-size: 13px; font-weight: 600;
      cursor: pointer; box-shadow: 0 4px 16px rgba(0,0,0,.35); backdrop-filter: blur(6px);
      transition: background .15s ease, opacity .15s ease; user-select: none;
    }
    .fp-btn:hover { background: rgba(34, 40, 56, .96); }
    .fp-btn[hidden] { display: none; }
    .fp-btn svg { width: 15px; height: 15px; flex: 0 0 auto; }
    .fp-panel {
      position: fixed; z-index: 2147483647; right: 16px; top: 72px; width: min(420px, calc(100vw - 32px));
      max-height: min(70vh, 620px); display: flex; flex-direction: column; overflow: hidden;
      background: #11141c; color: #e9edf5; border: 1px solid rgba(255,255,255,.14); border-radius: 12px;
      box-shadow: 0 16px 48px rgba(0,0,0,.55);
    }
    .fp-panel[hidden] { display: none; }
    .fp-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid rgba(255,255,255,.1); }
    .fp-title { font-size: 13px; font-weight: 700; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .fp-x { border: 0; background: transparent; color: #9aa4b8; font-size: 20px; line-height: 1; cursor: pointer; padding: 0 4px; }
    .fp-x:hover { color: #fff; }
    .fp-meta { padding: 6px 12px 0; font-size: 11px; color: #93a0b8; }
    .fp-bar { display: flex; gap: 6px; padding: 8px 12px; flex-wrap: wrap; }
    .fp-act {
      border: 1px solid rgba(255,255,255,.16); background: #1b2130; color: #dfe7f5; font-size: 12px;
      padding: 5px 9px; border-radius: 7px; cursor: pointer;
    }
    .fp-act:hover:not(:disabled) { background: #252d40; }
    .fp-act:disabled { opacity: .45; cursor: default; }
    .fp-status { padding: 8px 12px; font-size: 12px; color: #c9d3e6; }
    .fp-status:empty { display: none; }
    .fp-body {
      margin: 0; padding: 8px 12px 12px; overflow: auto; white-space: pre-wrap; word-break: break-word;
      font-size: 12px; line-height: 1.5; color: #e2e8f4; flex: 1 1 auto; min-height: 60px;
    }
    .fp-body:empty { display: none; }
    .fp-toast {
      position: fixed; z-index: 2147483647; right: 16px; bottom: 16px; padding: 8px 12px; border-radius: 8px;
      background: #1f7a4d; color: #fff; font-size: 12px; box-shadow: 0 6px 20px rgba(0,0,0,.4);
    }
    .fp-toast[hidden] { display: none; }
  `;
  shadow.appendChild(style);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'fp-btn';
  button.hidden = true;
  button.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg><span></span>';
  button.querySelector('span')!.textContent = labels.button;
  shadow.appendChild(button);

  const panel = document.createElement('div');
  panel.className = 'fp-panel';
  panel.hidden = true;
  panel.innerHTML = `
    <div class="fp-head">
      <div class="fp-title"></div>
      <button type="button" class="fp-x" aria-label=""></button>
    </div>
    <div class="fp-meta"></div>
    <div class="fp-bar">
      <button type="button" class="fp-act fp-copy"></button>
      <button type="button" class="fp-act fp-txt"></button>
      <button type="button" class="fp-act fp-srt"></button>
    </div>
    <div class="fp-status"></div>
    <pre class="fp-body"></pre>
  `;
  panel.querySelector('.fp-title')!.textContent = labels.title;
  const closeBtn = panel.querySelector('.fp-x') as HTMLButtonElement;
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', labels.close);
  const copyBtn = panel.querySelector('.fp-copy') as HTMLButtonElement;
  copyBtn.textContent = labels.copy;
  const txtBtn = panel.querySelector('.fp-txt') as HTMLButtonElement;
  txtBtn.textContent = labels.txt;
  const srtBtn = panel.querySelector('.fp-srt') as HTMLButtonElement;
  srtBtn.textContent = labels.srt;
  shadow.appendChild(panel);

  const toast = document.createElement('div');
  toast.className = 'fp-toast';
  toast.hidden = true;
  shadow.appendChild(toast);

  const root = document.documentElement;
  root.appendChild(host);

  const el = {
    host,
    button,
    panel,
    meta: panel.querySelector('.fp-meta') as HTMLDivElement,
    status: panel.querySelector('.fp-status') as HTMLDivElement,
    body: panel.querySelector('.fp-body') as HTMLPreElement,
    toast,
    copyBtn,
    txtBtn,
    srtBtn,
    closeBtn,
  };
  return el;
}

function showToast(text: string): void {
  if (!ui) return;
  ui.toast.textContent = text;
  ui.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (ui) ui.toast.hidden = true;
  }, 2000);
}

function setActionsEnabled(enabled: boolean): void {
  if (!ui) return;
  ui.copyBtn.disabled = !enabled;
  ui.txtBtn.disabled = !enabled;
  ui.srtBtn.disabled = !enabled;
}

function getPlayerEl(): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestArea = 0;
  const candidates: HTMLElement[] = [
    ...(Array.from(document.querySelectorAll('video')) as HTMLElement[]),
    ...(Array.from(
      document.querySelectorAll(
        '[class*="VideoPlayer__player"], [class*="VideoPlayer__aspectRatio"], iframe[src*="video_ext"]',
      ),
    ) as HTMLElement[]),
  ];
  for (const el of candidates) {
    const r = el.getBoundingClientRect();
    const area = r.width * r.height;
    if (r.width >= 200 && r.height >= 120 && area > bestArea) {
      best = el;
      bestArea = area;
    }
  }
  return best;
}

function positionButton(): void {
  if (!ui) return;
  const ref = parseVideoRef(location.href);
  const player = document.fullscreenElement ? null : getPlayerEl();
  if (!ref || !player || document.fullscreenElement) {
    ui.button.hidden = true;
    return;
  }
  const r = player.getBoundingClientRect();
  const visibleTop = Math.max(0, r.top);
  const visibleBottom = Math.min(window.innerHeight, r.bottom);
  if (visibleBottom - visibleTop < 40 || r.right < 0 || r.left > window.innerWidth) {
    ui.button.hidden = true;
    return;
  }
  ui.button.hidden = false;
  const btnW = ui.button.offsetWidth || 120;
  const btnH = ui.button.offsetHeight || 32;
  const left = Math.min(Math.max(8, r.right - btnW - 10), window.innerWidth - btnW - 8);
  const top = Math.min(Math.max(8, visibleTop + 10), window.innerHeight - btnH - 8);
  ui.button.style.left = `${Math.round(left)}px`;
  ui.button.style.top = `${Math.round(top)}px`;
}

function resetPanelForVideo(key: string): void {
  currentVideoKey = key;
  currentResult = null;
  if (!ui) return;
  ui.panel.hidden = true;
  ui.meta.textContent = '';
  ui.status.textContent = '';
  ui.body.textContent = '';
  setActionsEnabled(false);
}

async function requestTranscript(
  platform: 'youtube' | 'rutube' | 'vk',
  videoId: string,
): Promise<{ ok: boolean; result?: TranscriptResult; error?: string }> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        {
          type: 'GET_TRANSCRIPT',
          platform,
          videoId,
          force: false,
          mode: 'captions',
        },
        (response: { ok?: boolean; result?: TranscriptResult; error?: string } | undefined) => {
          const err = chrome.runtime.lastError?.message;
          if (err) {
            resolve({ ok: false, error: err });
            return;
          }
          resolve({
            ok: Boolean(response?.ok),
            result: response?.result,
            error: response?.error ?? (response ? undefined : 'Нет ответа от расширения'),
          });
        },
      );
    } catch (e) {
      resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
}

function renderResult(result: TranscriptResult, labels: Labels): void {
  if (!ui) return;
  currentResult = result;
  const text = formatTranscriptText(result, 'minutes');
  ui.body.textContent = text;
  const mins = Math.max(1, Math.ceil(result.durationSec / 60));
  const title = result.title?.trim() || result.videoId;
  ui.meta.textContent = `${title} · ${result.language || '—'} · ${mins} мин`;
  ui.status.textContent = '';
  setActionsEnabled(text.length > 0);
  ui.panel.hidden = false;
}

async function handleClick(labels: Labels): Promise<void> {
  const ref = parseVideoRef(location.href);
  if (!ref || !ui) return;
  currentVideoKey = `${ref.platform}:${ref.videoId}`;
  currentResult = null;
  ui.meta.textContent = '';
  ui.body.textContent = '';
  ui.status.textContent = labels.loading;
  setActionsEnabled(false);
  ui.panel.hidden = false;

  const res = await requestTranscript(ref.platform, ref.videoId);
  if (res.ok && res.result) {
    renderResult(res.result, labels);
  } else {
    ui.status.textContent = `${labels.errorPrefix}: ${res.error || ''}\n${labels.sttHint}`;
    setActionsEnabled(false);
  }
}

function bindUi(labels: Labels): void {
  if (!ui) return;
  ui.button.addEventListener('click', () => void handleClick(labels));
  ui.closeBtn.addEventListener('click', () => {
    if (ui) ui.panel.hidden = true;
  });
  ui.copyBtn.addEventListener('click', async () => {
    if (!ui || !currentResult) return;
    const text = formatTranscriptText(currentResult, 'minutes');
    try {
      await navigator.clipboard.writeText(text);
      showToast(labels.copied);
    } catch {
      // Fallback for pages where async clipboard is blocked
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast(labels.copied);
      } catch {
        /* ignore */
      }
      ta.remove();
    }
  });
  ui.txtBtn.addEventListener('click', () => {
    if (!ui || !currentResult) return;
    downloadFile(`${currentResult.videoId}.txt`, formatTranscriptText(currentResult, 'minutes'), 'text/plain;charset=utf-8');
  });
  ui.srtBtn.addEventListener('click', () => {
    if (!ui || !currentResult) return;
    downloadFile(`${currentResult.videoId}.srt`, toSrt(currentResult.segments), 'text/plain;charset=utf-8');
  });
}

function init(): void {
  if (document.getElementById(HOST_ID)) return;
  const labels = pickLabels();
  ui = createUi(labels);
  bindUi(labels);

  const sync = (): void => {
    const ref = parseVideoRef(location.href);
    const key = ref ? `${ref.platform}:${ref.videoId}` : '';
    if (key !== currentVideoKey) resetPanelForVideo(key);
    positionButton();
  };
  sync();
  setInterval(sync, 700);
  window.addEventListener('scroll', positionButton, { passive: true, capture: true });
  window.addEventListener('resize', positionButton, { passive: true });
  document.addEventListener('fullscreenchange', positionButton);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
