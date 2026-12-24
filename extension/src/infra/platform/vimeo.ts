import { parseVideoRef } from '../../shared/url-parser';
import { fetchVimeoCaptions } from '../captions/vimeo';
import type { Platform, PlatformCaptionsResult, PlatformPageCtx } from '../../domain/platform';

export const vimeoPlatform: Platform = {
  id: 'vimeo',
  matches(url) {
    const host = url.hostname.replace(/^www\./, '');
    return host === 'vimeo.com' || host.endsWith('.vimeo.com');
  },
  getVideoId(url) {
    const ref = parseVideoRef(url.toString());
    return ref?.platform === 'vimeo' ? ref.videoId : null;
  },
  async fetchCaptions(ctx: PlatformPageCtx, signal: AbortSignal): Promise<PlatformCaptionsResult> {
    if (signal.aborted) throw new Error('CANCELLED');
    const vimeo = await fetchVimeoCaptions(ctx.videoId, ctx.options.captionLanguage);
    return {
      segments: vimeo.segments,
      language: vimeo.language,
      title: vimeo.title ?? ctx.pageInfo?.title,
      durationSec: vimeo.durationSec || ctx.pageInfo?.durationSec || 0,
    };
  },
};
