import { describe, expect, it } from 'vitest';
import { parseVideoRef } from '../url-parser';
import { createZip } from '../zip';

describe('parseVideoRef: Vimeo', () => {
  it('parses vimeo.com/<id>', () => {
    expect(parseVideoRef('https://vimeo.com/76979871')).toEqual({
      platform: 'vimeo',
      videoId: '76979871',
    });
  });

  it('parses player.vimeo.com/video/<id>', () => {
    expect(parseVideoRef('https://player.vimeo.com/video/76979871')).toEqual({
      platform: 'vimeo',
      videoId: '76979871',
    });
  });

  it('parses channel URLs with trailing numeric id', () => {
    expect(parseVideoRef('https://vimeo.com/channels/staffpicks/123456')).toEqual({
      platform: 'vimeo',
      videoId: '123456',
    });
  });

  it('returns null for non-video Vimeo pages', () => {
    expect(parseVideoRef('https://vimeo.com/channels/staffpicks')).toBeNull();
  });
});

describe('createZip', () => {
  it('creates a valid stored ZIP with UTF-8 filenames', async () => {
    const blob = createZip([
      { name: 'one.srt', data: '1\n00:00:00,000 --> 00:00:01,000\nПривет\n' },
      { name: 'two.srt', data: '1\n00:00:00,000 --> 00:00:01,000\nHello\n' },
    ]);
    expect(blob.type).toBe('application/zip');
    const buf = new Uint8Array(await blob.arrayBuffer());
    // Local file header signature PK\x03\x04
    expect(Array.from(buf.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const text = new TextDecoder().decode(buf);
    expect(text).toContain('one.srt');
    expect(text).toContain('two.srt');
    expect(text).toContain('Привет');
    expect(text).toContain('Hello');
    // EOCD signature near the end
    expect(text).toContain('PK\u0005\u0006');
  });
});
