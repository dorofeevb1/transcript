import { describe, expect, it, vi } from 'vitest';
import { fetchVimeoCaptions } from '../vimeo';

describe('fetchVimeoCaptions', () => {
  it('picks the preferred track and parses VTT', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/config')) {
        return new Response(
          JSON.stringify({
            video: { title: 'Demo video', duration: 12 },
            request: {
              text_tracks: [
                { lang: 'fr', url: 'https://captions.vimeo.com/fr.vtt', label: 'Français' },
                { lang: 'en', url: 'https://captions.vimeo.com/en.vtt', label: 'English' },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('en.vtt')) {
        return new Response(
          'WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nHello world\n\n00:00:02.500 --> 00:00:05.000\nSecond line\n',
          { status: 200 },
        );
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchVimeoCaptions('76979871', 'auto');
    expect(res.language).toBe('en');
    expect(res.title).toBe('Demo video');
    expect(res.durationSec).toBe(12);
    expect(res.segments.length).toBe(2);
    expect(res.segments[0].text).toContain('Hello world');
  });
});
