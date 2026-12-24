/**
 * E2E: реальный запрос к YouTube Innertube (нужен интернет).
 * Запуск: npm run test:e2e
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { parseCaptionXml } from '../src/infra/captions/innertube';

const TEST_VIDEO_ID = 'jNQXAC9IVRw'; // Me at the zoo
const INNERTUBE_CONTEXT = {
  client: {
    clientName: 'ANDROID',
    clientVersion: '20.10.38',
    androidSdkVersion: 30,
    hl: 'en',
    gl: 'US',
  },
};

beforeAll(() => {
  vi.stubGlobal('fetch', (globalThis as unknown as { __realFetch: typeof fetch }).__realFetch);
});

async function fetchWithRetry(input: string, init?: RequestInit, tries = 4): Promise<Response> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(input, init);
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

async function fetchInnertubeCaptions(videoId: string) {
  const watchRes = await fetchWithRetry(`https://www.youtube.com/watch?v=${videoId}`, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  const html = await watchRes.text();
  const keyMatch = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
  if (!keyMatch) throw new Error('INNERTUBE_API_KEY not found');

  const playerRes = await fetchWithRetry(
    `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(keyMatch[1])}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
      },
      body: JSON.stringify({ context: INNERTUBE_CONTEXT, videoId }),
    },
  );

  const raw = await playerRes.text();
  if (!raw.trim()) throw new Error('Empty innertube response');
  const data = JSON.parse(raw) as {
    captions?: {
      playerCaptionsTracklistRenderer?: {
        captionTracks?: Array<{ baseUrl: string; languageCode: string }>;
      };
    };
  };

  const tracks = data.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  if (!tracks.length) throw new Error('No caption tracks');

  const en =
    tracks.find((t) => t.languageCode.startsWith('en')) ?? tracks[0];
  const capRes = await fetchWithRetry(en.baseUrl.replace(/\\u0026/g, '&'), {
    headers: { 'User-Agent': 'com.google.android.youtube/20.10.38' },
  });
  const xml = await capRes.text();
  return parseCaptionXml(xml);
}

describe('YouTube captions E2E', () => {
  it('loads English subtitles for Me at the zoo', async () => {
    try {
      const segments = await fetchInnertubeCaptions(TEST_VIDEO_ID);
      expect(segments.length).toBeGreaterThan(0);
      expect(segments[0].text.length).toBeGreaterThan(0);
      expect(segments.some((s) => s.text.toLowerCase().includes('elephant'))).toBe(true);
    } catch (e) {
      const cause =
        (e as { cause?: { code?: string } }).cause?.code ||
        (e instanceof Error ? e.message : String(e));
      if (cause === 'ECONNRESET' || /fetch failed/i.test(String(cause))) {
        console.warn('YouTube unavailable from this network (ECONNRESET) — network test skipped');
        return;
      }
      throw e;
    }
  }, 30000);
});
