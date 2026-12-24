import { parseVttOrSrt } from './captions';
import type { ExtensionOptions, Segment } from '../../domain/types';

interface VimeoTextTrack {
  url?: string;
  lang?: string;
  label?: string;
  kind?: string;
  default?: boolean;
}

interface VimeoConfig {
  request?: { text_tracks?: VimeoTextTrack[] };
  text_tracks?: VimeoTextTrack[];
  video?: { title?: string; duration?: number };
}

function pickVimeoTrack(
  tracks: VimeoTextTrack[],
  prefer: ExtensionOptions['captionLanguage'],
): VimeoTextTrack | null {
  const valid = tracks.filter((t) => typeof t.url === 'string' && t.url.length > 0);
  if (!valid.length) return null;
  const code = (t: VimeoTextTrack) => (t.lang ?? '').toLowerCase().split(/[-_]/)[0];
  const by = (l: string) => valid.find((t) => code(t) === l);
  if (prefer === 'ru') return by('ru') ?? by('en') ?? valid.find((t) => t.default) ?? valid[0];
  if (prefer === 'en') return by('en') ?? by('ru') ?? valid.find((t) => t.default) ?? valid[0];
  return by('ru') ?? by('en') ?? valid.find((t) => t.default) ?? valid[0];
}

export async function fetchVimeoCaptions(
  videoId: string,
  prefer: ExtensionOptions['captionLanguage'],
): Promise<{ segments: Segment[]; language: string; title?: string; durationSec: number }> {
  const res = await fetch(
    `https://player.vimeo.com/video/${encodeURIComponent(videoId)}/config`,
    {
      headers: {
        Origin: 'https://vimeo.com',
        Referer: 'https://vimeo.com/',
      },
    },
  );
  if (!res.ok) {
    throw new Error(`Vimeo: не удалось получить конфиг (${res.status})`);
  }
  const config = (await res.json()) as VimeoConfig;
  const tracks = config.request?.text_tracks ?? config.text_tracks ?? [];
  const track = pickVimeoTrack(tracks, prefer);
  if (!track?.url) {
    throw new Error('Vimeo: у этого видео нет субтитров');
  }

  const textRes = await fetch(track.url, { headers: { Referer: 'https://vimeo.com/' } });
  if (!textRes.ok) {
    throw new Error(`Vimeo: субтитры недоступны (${textRes.status})`);
  }
  const raw = await textRes.text();
  const segments = parseVttOrSrt(raw);
  if (!segments.length) {
    throw new Error('Vimeo: файл субтитров пустой');
  }

  const language = (track.lang ?? 'en').split(/[-_]/)[0];
  return {
    segments,
    language,
    title: config.video?.title,
    durationSec: config.video?.duration ?? segments[segments.length - 1]?.end ?? 0,
  };
}
