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
import { formatTime } from '../shared/segmenter';
import { getOptions } from '../infra/chrome/storage';
import type { ExtensionOptions, TranscriptResult, VideoPlatform } from '../domain/types';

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
  viewMinutes: string;
  viewPhrases: string;
  translate: string;
  apply: string;
  translating: string;
  original: string;
  translateError: string;
  searchPlaceholder: string;
  noMatches: string;
  trackAuto: string;
  trackRu: string;
  trackEn: string;
}

type ExtraLabels = Pick<
  Labels,
  | 'viewMinutes'
  | 'viewPhrases'
  | 'translate'
  | 'apply'
  | 'translating'
  | 'original'
  | 'translateError'
  | 'searchPlaceholder'
  | 'noMatches'
  | 'trackAuto'
  | 'trackRu'
  | 'trackEn'
>;

const LABELS: Record<string, Omit<Labels, keyof ExtraLabels>> = {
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

const EXTRA_LABELS: Record<string, ExtraLabels> = {
  ru: {
    viewMinutes: 'По минутам',
    viewPhrases: 'По фразам',
    translate: 'Перевод',
    apply: 'Применить',
    translating: 'Перевожу…',
    original: 'Оригинал',
    translateError: 'Не удалось перевести',
    searchPlaceholder: 'Поиск по тексту…',
    noMatches: 'Ничего не найдено',
    trackAuto: 'Субтитры: авто',
    trackRu: 'Субтитры: RU',
    trackEn: 'Субтитры: EN',
  },
  en: {
    viewMinutes: 'By minutes',
    viewPhrases: 'By phrases',
    translate: 'Translate',
    apply: 'Apply',
    translating: 'Translating…',
    original: 'Original',
    translateError: 'Translation failed',
    searchPlaceholder: 'Search transcript…',
    noMatches: 'No matches',
    trackAuto: 'Track: auto',
    trackRu: 'Track: RU',
    trackEn: 'Track: EN',
  },
};

function pickLabels(): Labels {
  const lang = (document.documentElement.lang || navigator.language || 'ru').slice(0, 2).toLowerCase();
  const base = LABELS[lang] ?? LABELS.en;
  const extra = EXTRA_LABELS[lang] ?? EXTRA_LABELS.en;
  return { ...base, ...extra };
}

const TRANSLATE_LANG_OPTIONS: Array<{ code: string; label: string }> = [
  { code: '', label: '' },
  { code: 'ru', label: 'Русский' },
  { code: 'en', label: 'English' },
  { code: 'uk', label: 'Українська' },
  { code: 'de', label: 'Deutsch' },
  { code: 'fr', label: 'Français' },
  { code: 'es', label: 'Español' },
  { code: 'it', label: 'Italiano' },
  { code: 'pt', label: 'Português' },
  { code: 'pl', label: 'Polski' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'zh-CN', label: '中文' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'ar', label: 'العربية' },
  { code: 'hi', label: 'हिन्दी' },
];

interface InPageUi {
  host: HTMLDivElement;
  button: HTMLButtonElement;
  panel: HTMLDivElement;
  meta: HTMLDivElement;
  status: HTMLDivElement;
  body: HTMLDivElement;
  searchInput: HTMLInputElement;
  toast: HTMLDivElement;
  copyBtn: HTMLButtonElement;
  txtBtn: HTMLButtonElement;
  srtBtn: HTMLButtonElement;
  closeBtn: HTMLButtonElement;
  minutesBtn: HTMLButtonElement;
  phrasesBtn: HTMLButtonElement;
  langSelect: HTMLSelectElement;
  applyBtn: HTMLButtonElement;
  trackSelect: HTMLSelectElement;
}

let ui: InPageUi | null = null;
let currentResult: TranscriptResult | null = null;
let currentVideoKey = '';
let viewMode: 'minutes' | 'phrases' = 'minutes';
let captionLangChoice: 'ru' | 'en' | 'auto' = 'auto';
let searchQuery = '';
let currentTimeHandler: (() => void) | null = null;
let currentTimeVideo: HTMLVideoElement | null = null;
let uiLabels: Labels | null = null;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let translating = false;

type ButtonPosMode = NonNullable<ExtensionOptions['inPageButtonPosition']>;
const BUTTON_POS_KEY = 'inPageButtonPositionSaved';
let buttonPosMode: ButtonPosMode = 'nearPlayer';
let customButtonPos: { left: number; top: number } | null = null;
let draggingButton = false;
let suppressButtonClick = false;
let dragState: {
  pointerId: number;
  startX: number;
  startY: number;
  left: number;
  top: number;
  moved: boolean;
} | null = null;
let progressTimer: ReturnType<typeof setInterval> | null = null;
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
      cursor: grab; box-shadow: 0 4px 16px rgba(0,0,0,.35); backdrop-filter: blur(6px);
      transition: background .15s ease, opacity .15s ease; user-select: none; touch-action: none;
    }
    .fp-btn:active { cursor: grabbing; }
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
    .fp-act.active { background: #2d4a7a; border-color: #4f7cc0; color: #fff; }
    .fp-tr { align-items: center; }
    .fp-lang, .fp-track {
      background: #1b2130; color: #dfe7f5; border: 1px solid rgba(255,255,255,.16);
      border-radius: 7px; font-size: 12px; padding: 5px 6px; max-width: 150px;
    }
    .fp-lang:disabled, .fp-track:disabled { opacity: .45; }
    .fp-status { padding: 8px 12px; font-size: 12px; color: #c9d3e6; }
    .fp-status:empty { display: none; }
    .fp-body {
      margin: 0; padding: 8px 12px 12px; overflow: auto; font-size: 12px; line-height: 1.5;
      color: #e2e8f4; flex: 1 1 auto; min-height: 60px;
    }
    .fp-body:empty { display: none; }
    .fp-line { padding: 2px 0; border-radius: 4px; }
    .fp-line.current { background: rgba(79, 124, 192, .22); }
    .fp-ts {
      border: 0; background: transparent; color: #7fb0ff; font: inherit; font-size: 11px;
      cursor: pointer; padding: 0 4px 0 0; white-space: nowrap;
    }
    .fp-ts:hover { text-decoration: underline; }
    .fp-txt-mark { white-space: pre-wrap; word-break: break-word; }
    .fp-search {
      width: 100%; background: #1b2130; color: #dfe7f5; border: 1px solid rgba(255,255,255,.16);
      border-radius: 7px; font-size: 12px; padding: 6px 8px;
    }
    .fp-search:disabled { opacity: .45; }
    mark { background: #f2c94c; color: #111; border-radius: 2px; padding: 0 1px; }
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
      <input type="search" class="fp-search" />
    </div>
    <div class="fp-bar">
      <button type="button" class="fp-act fp-mode-min"></button>
      <button type="button" class="fp-act fp-mode-phr"></button>
    </div>
    <div class="fp-bar fp-tr">
      <select class="fp-track"></select>
      <select class="fp-lang" aria-label=""></select>
      <button type="button" class="fp-act fp-apply"></button>
    </div>
    <div class="fp-bar">
      <button type="button" class="fp-act fp-copy"></button>
      <button type="button" class="fp-act fp-txt"></button>
      <button type="button" class="fp-act fp-srt"></button>
    </div>
    <div class="fp-status"></div>
    <div class="fp-body"></div>
  `;
  panel.querySelector('.fp-title')!.textContent = labels.title;
  const closeBtn = panel.querySelector('.fp-x') as HTMLButtonElement;
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', labels.close);
  const searchInput = panel.querySelector('.fp-search') as HTMLInputElement;
  searchInput.placeholder = labels.searchPlaceholder;
  searchInput.disabled = true;
  const minutesBtn = panel.querySelector('.fp-mode-min') as HTMLButtonElement;
  minutesBtn.textContent = labels.viewMinutes;
  const phrasesBtn = panel.querySelector('.fp-mode-phr') as HTMLButtonElement;
  phrasesBtn.textContent = labels.viewPhrases;
  const trackSelect = panel.querySelector('.fp-track') as HTMLSelectElement;
  for (const opt of [
    { code: 'auto', label: labels.trackAuto },
    { code: 'ru', label: labels.trackRu },
    { code: 'en', label: labels.trackEn },
  ]) {
    const o = document.createElement('option');
    o.value = opt.code;
    o.textContent = opt.label;
    trackSelect.appendChild(o);
  }
  trackSelect.disabled = true;
  const langSelect = panel.querySelector('.fp-lang') as HTMLSelectElement;
  langSelect.setAttribute('aria-label', labels.translate);
  for (const opt of TRANSLATE_LANG_OPTIONS) {
    const o = document.createElement('option');
    o.value = opt.code;
    o.textContent = opt.code === '' ? labels.original : opt.label;
    langSelect.appendChild(o);
  }
  const applyBtn = panel.querySelector('.fp-apply') as HTMLButtonElement;
  applyBtn.textContent = labels.apply;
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
    body: panel.querySelector('.fp-body') as HTMLDivElement,
    searchInput,
    toast,
    copyBtn,
    txtBtn,
    srtBtn,
    closeBtn,
    minutesBtn,
    phrasesBtn,
    langSelect,
    applyBtn,
    trackSelect,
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
  const controlsEnabled = enabled && !translating;
  ui.copyBtn.disabled = !enabled;
  ui.txtBtn.disabled = !enabled;
  ui.srtBtn.disabled = !enabled;
  ui.minutesBtn.disabled = !controlsEnabled;
  ui.phrasesBtn.disabled = !controlsEnabled;
  ui.langSelect.disabled = !controlsEnabled;
  ui.applyBtn.disabled = !controlsEnabled;
  ui.searchInput.disabled = !controlsEnabled;
  ui.trackSelect.disabled = !controlsEnabled;
}

function updateModeButtons(): void {
  if (!ui) return;
  ui.minutesBtn.classList.toggle('active', viewMode === 'minutes');
  ui.phrasesBtn.classList.toggle('active', viewMode === 'phrases');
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

function clampButtonPos(left: number, top: number, w: number, h: number): { left: number; top: number } {
  return {
    left: Math.min(Math.max(4, left), Math.max(4, window.innerWidth - w - 4)),
    top: Math.min(Math.max(4, top), Math.max(4, window.innerHeight - h - 4)),
  };
}

function applyButtonPos(left: number, top: number, w: number, h: number): void {
  if (!ui) return;
  const pos = clampButtonPos(left, top, w, h);
  ui.button.style.left = `${Math.round(pos.left)}px`;
  ui.button.style.top = `${Math.round(pos.top)}px`;
}

async function loadButtonPrefs(): Promise<void> {
  try {
    const opts = await getOptions();
    buttonPosMode = opts.inPageButtonPosition ?? 'nearPlayer';
  } catch {
    buttonPosMode = 'nearPlayer';
  }
  try {
    const got = await chrome.storage.local.get(BUTTON_POS_KEY);
    const p = got?.[BUTTON_POS_KEY] as { left?: unknown; top?: unknown } | undefined;
    if (p && typeof p.left === 'number' && typeof p.top === 'number') {
      customButtonPos = { left: p.left, top: p.top };
    }
  } catch {
    /* ignore */
  }
  positionButton();
}

function positionButton(): void {
  if (!ui || draggingButton) return;
  const ref = parseVideoRef(location.href);
  if (!ref || document.fullscreenElement) {
    ui.button.hidden = true;
    return;
  }
  const btnW = ui.button.offsetWidth || 128;
  const btnH = ui.button.offsetHeight || 32;

  // Saved drag position has priority over the default mode.
  if (customButtonPos) {
    ui.button.hidden = false;
    applyButtonPos(customButtonPos.left, customButtonPos.top, btnW, btnH);
    return;
  }

  if (buttonPosMode !== 'nearPlayer') {
    ui.button.hidden = false;
    const margin = 12;
    if (buttonPosMode === 'topLeft') applyButtonPos(margin, margin, btnW, btnH);
    else if (buttonPosMode === 'topRight') applyButtonPos(window.innerWidth - btnW - margin, margin, btnW, btnH);
    else if (buttonPosMode === 'bottomLeft') applyButtonPos(margin, window.innerHeight - btnH - margin, btnW, btnH);
    else applyButtonPos(window.innerWidth - btnW - margin, window.innerHeight - btnH - margin, btnW, btnH);
    return;
  }

  const player = getPlayerEl();
  if (!player) {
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
  const left = r.right - btnW - 10;
  const top = visibleTop + 10;
  applyButtonPos(left, top, btnW, btnH);
}

function resetPanelForVideo(key: string): void {
  currentVideoKey = key;
  currentResult = null;
  translating = false;
  searchQuery = '';
  cleanupTimeHighlight();
  if (progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
  if (!ui) return;
  ui.panel.hidden = true;
  ui.meta.textContent = '';
  ui.status.textContent = '';
  ui.body.replaceChildren();
  ui.searchInput.value = '';
  setActionsEnabled(false);
}

async function requestTranscript(
  platform: VideoPlatform,
  videoId: string,
  opts?: { force?: boolean; captionLanguage?: 'ru' | 'en' | 'auto' },
): Promise<{ ok: boolean; result?: TranscriptResult; error?: string }> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        {
          type: 'GET_TRANSCRIPT',
          platform,
          videoId,
          force: opts?.force ?? false,
          mode: 'captions',
          captionLanguage: opts?.captionLanguage,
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

function sendTranslateMessage(
  result: TranscriptResult,
  targetLang: string,
): Promise<{ ok: boolean; result?: TranscriptResult; error?: string }> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        { type: 'TRANSLATE', result, targetLang },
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

async function applyTranslation(labels: Labels): Promise<void> {
  if (!ui || !currentResult || translating) return;
  const targetLang = ui.langSelect.value;
  translating = true;
  setActionsEnabled(true);
  ui.status.textContent = labels.translating;
  if (progressTimer) clearInterval(progressTimer);
  progressTimer = setInterval(() => {
    try {
      chrome.runtime.sendMessage({ type: 'GET_PROGRESS' }, (r: { progress?: { active?: boolean; phase?: string } } | undefined) => {
        if (chrome.runtime.lastError) return;
        if (translating && ui && r?.progress?.active && r.progress.phase) {
          ui.status.textContent = r.progress.phase;
        }
      });
    } catch {
      /* ignore */
    }
  }, 800);
  try {
    const res = await sendTranslateMessage(currentResult, targetLang);
    if (res.ok && res.result) {
      renderResult(res.result, labels);
    } else {
      ui.status.textContent = `${labels.translateError}: ${res.error || ''}`;
    }
  } finally {
    translating = false;
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
    setActionsEnabled(Boolean(currentResult));
  }
}

function getSeekVideo(): HTMLVideoElement | null {
  const videos = Array.from(document.querySelectorAll('video')) as HTMLVideoElement[];
  let best: HTMLVideoElement | null = null;
  let bestArea = 0;
  for (const v of videos) {
    const r = v.getBoundingClientRect();
    const area = r.width * r.height;
    if (r.width >= 100 && r.height >= 60 && area > bestArea) {
      best = v;
      bestArea = area;
    }
  }
  return best;
}

function cleanupTimeHighlight(): void {
  if (currentTimeVideo && currentTimeHandler) {
    currentTimeVideo.removeEventListener('timeupdate', currentTimeHandler);
  }
  currentTimeVideo = null;
  currentTimeHandler = null;
}

function seekTo(seconds: number): void {
  const v = getSeekVideo();
  if (!v) return;
  try {
    v.currentTime = Math.max(0, seconds);
    void v.play().catch(() => {});
  } catch {
    /* ignore */
  }
}

function appendHighlighted(parent: HTMLElement, text: string, q: string): void {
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

function bindTimeHighlight(starts: number[], lineEls: HTMLElement[]): void {
  cleanupTimeHighlight();
  const v = getSeekVideo();
  if (!v || !starts.length) return;
  currentTimeVideo = v;
  currentTimeHandler = () => {
    const t = v.currentTime;
    let idx = 0;
    for (let i = 0; i < starts.length; i++) {
      if (starts[i] <= t) idx = i;
      else break;
    }
    lineEls.forEach((el, i) => el.classList.toggle('current', i === idx));
    const cur = lineEls[idx];
    if (cur && ui && !ui.panel.hidden) {
      const br = ui.body.getBoundingClientRect();
      const cr = cur.getBoundingClientRect();
      if (cr.top < br.top) ui.body.scrollTop += cr.top - br.top - 4;
      else if (cr.bottom > br.bottom) ui.body.scrollTop += cr.bottom - br.bottom + 4;
    }
  };
  v.addEventListener('timeupdate', currentTimeHandler);
  currentTimeHandler();
}

function renderTranscriptBody(): void {
  if (!ui) return;
  cleanupTimeHighlight();
  const body = ui.body;
  body.replaceChildren();
  if (!currentResult) return;
  const q = searchQuery.trim().toLowerCase();
  const items =
    viewMode === 'minutes'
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
  if (q && visible.length === 0) {
    const empty = document.createElement('div');
    empty.textContent = uiLabels?.noMatches ?? 'Ничего не найдено';
    body.appendChild(empty);
    return;
  }
  const lineEls: HTMLElement[] = [];
  const starts: number[] = [];
  const canSeek = getSeekVideo() !== null;
  for (const item of visible) {
    const line = document.createElement('div');
    line.className = 'fp-line';
    const ts = document.createElement('button');
    ts.type = 'button';
    ts.className = 'fp-ts';
    ts.textContent = item.label;
    if (canSeek) {
      ts.addEventListener('click', () => seekTo(item.start));
    } else {
      ts.disabled = true;
    }
    const span = document.createElement('span');
    span.className = 'fp-txt-mark';
    appendHighlighted(span, item.text, q);
    line.append(ts, span);
    body.appendChild(line);
    lineEls.push(line);
    starts.push(item.start);
  }
  if (!q && canSeek) bindTimeHighlight(starts, lineEls);
}

function renderResult(result: TranscriptResult, labels: Labels): void {
  if (!ui) return;
  currentResult = result;
  const mins = Math.max(1, Math.ceil(result.durationSec / 60));
  const title = result.title?.trim() || result.videoId;
  let meta = `${title} · ${result.language || '—'} · ${mins} мин`;
  if (result.translatedTo && result.originalLanguage) {
    meta += ` · ${labels.translate} ${result.originalLanguage} → ${result.translatedTo}`;
  }
  ui.meta.textContent = meta;
  ui.status.textContent = '';
  ui.langSelect.value = result.translatedTo ?? '';
  ui.trackSelect.value = captionLangChoice;
  updateModeButtons();
  renderTranscriptBody();
  setActionsEnabled(ui.body.childElementCount > 0);
  ui.panel.hidden = false;
}

async function handleClick(labels: Labels): Promise<void> {
  const ref = parseVideoRef(location.href);
  if (!ref || !ui) return;
  if (progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
  translating = false;
  currentVideoKey = `${ref.platform}:${ref.videoId}`;
  currentResult = null;
  searchQuery = '';
  cleanupTimeHighlight();
  ui.searchInput.value = '';
  ui.meta.textContent = '';
  ui.body.replaceChildren();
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
  const btn = ui.button;
  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const r = btn.getBoundingClientRect();
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      left: r.left,
      top: r.top,
      moved: false,
    };
    try {
      btn.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  });
  btn.addEventListener('pointermove', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(dx, dy) > 4) {
      dragState.moved = true;
      draggingButton = true;
    }
    if (!dragState.moved) return;
    draggingButton = true;
    const w = btn.offsetWidth || 128;
    const h = btn.offsetHeight || 32;
    applyButtonPos(dragState.left + dx, dragState.top + dy, w, h);
    e.preventDefault();
  });
  const finishDrag = (e: PointerEvent): void => {
    if (!dragState) return;
    const moved = dragState.moved;
    try {
      btn.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    dragState = null;
    draggingButton = false;
    if (moved) {
      suppressButtonClick = true;
      const r = btn.getBoundingClientRect();
      const w = btn.offsetWidth || 128;
      const h = btn.offsetHeight || 32;
      const pos = clampButtonPos(r.left, r.top, w, h);
      customButtonPos = pos;
      try {
        void chrome.storage.local.set({ [BUTTON_POS_KEY]: pos });
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        suppressButtonClick = false;
      }, 80);
    }
  };
  btn.addEventListener('pointerup', finishDrag);
  btn.addEventListener('pointercancel', (e) => {
    if (!dragState) return;
    try {
      btn.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    dragState = null;
    draggingButton = false;
  });
  btn.addEventListener('click', (e) => {
    if (suppressButtonClick) {
      e.preventDefault();
      e.stopPropagation();
      suppressButtonClick = false;
      return;
    }
    void handleClick(labels);
  });
  ui.closeBtn.addEventListener('click', () => {
    if (ui) ui.panel.hidden = true;
  });
  ui.minutesBtn.addEventListener('click', () => {
    if (!ui || viewMode === 'minutes') return;
    viewMode = 'minutes';
    updateModeButtons();
    if (currentResult) {
      renderTranscriptBody();
      setActionsEnabled(ui.body.childElementCount > 0);
    }
  });
  ui.phrasesBtn.addEventListener('click', () => {
    if (!ui || viewMode === 'phrases') return;
    viewMode = 'phrases';
    updateModeButtons();
    if (currentResult) {
      renderTranscriptBody();
      setActionsEnabled(ui.body.childElementCount > 0);
    }
  });
  ui.searchInput.addEventListener('input', () => {
    searchQuery = ui?.searchInput.value ?? '';
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (currentResult) {
        renderTranscriptBody();
        setActionsEnabled(ui ? ui.body.childElementCount > 0 : false);
      }
    }, 180);
  });
  ui.applyBtn.addEventListener('click', () => void applyTranslation(labels));
  ui.trackSelect.addEventListener('change', () => {
    if (!ui) return;
    captionLangChoice = ui.trackSelect.value as 'ru' | 'en' | 'auto';
    if (!currentResult) return;
    const ref = parseVideoRef(location.href);
    const activeLabels = uiLabels;
    if (!ref || !activeLabels) return;
    ui.status.textContent = activeLabels.loading;
    setActionsEnabled(false);
    void requestTranscript(ref.platform, ref.videoId, {
      force: true,
      captionLanguage: captionLangChoice,
    }).then((res) => {
      if (!ui) return;
      if (res.ok && res.result) {
        renderResult(res.result, activeLabels);
      } else {
        ui.status.textContent = `${activeLabels.errorPrefix}: ${res.error || ''}\n${activeLabels.sttHint}`;
        setActionsEnabled(Boolean(currentResult));
      }
    });
  });
  ui.copyBtn.addEventListener('click', async () => {
    if (!ui || !currentResult) return;
    const text = formatTranscriptText(currentResult, viewMode);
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
    downloadFile(`${currentResult.videoId}.txt`, formatTranscriptText(currentResult, viewMode), 'text/plain;charset=utf-8');
  });
  ui.srtBtn.addEventListener('click', () => {
    if (!ui || !currentResult) return;
    downloadFile(`${currentResult.videoId}.srt`, toSrt(currentResult.segments), 'text/plain;charset=utf-8');
  });
}

function init(): void {
  if (document.getElementById(HOST_ID)) return;
  const labels = pickLabels();
  uiLabels = labels;
  ui = createUi(labels);
  bindUi(labels);
  updateModeButtons();
  void loadButtonPrefs();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!changes.options) return;
    const oldPos = (changes.options.oldValue as { inPageButtonPosition?: ButtonPosMode } | undefined)
      ?.inPageButtonPosition;
    const newPos = (changes.options.newValue as { inPageButtonPosition?: ButtonPosMode } | undefined)
      ?.inPageButtonPosition;
    if (newPos && newPos !== oldPos) {
      buttonPosMode = newPos;
      customButtonPos = null;
      try {
        void chrome.storage.local.remove(BUTTON_POS_KEY);
      } catch {
        /* ignore */
      }
      positionButton();
    }
  });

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
