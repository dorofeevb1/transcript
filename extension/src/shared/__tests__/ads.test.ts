import { describe, expect, it } from 'vitest';

import { EXTADS_SDK_FILE, EXTADS_SLOT_SELECTOR, shouldLoadAds } from '../ads';

describe('shouldLoadAds', () => {
  it('does not load ads by default (option not set)', () => {
    expect(shouldLoadAds(undefined, false)).toBe(false);
    expect(shouldLoadAds({}, false)).toBe(false);
  });

  it('loads ads when the option is explicitly enabled', () => {
    expect(shouldLoadAds({ showAds: true }, false)).toBe(true);
  });

  it('respects the user opt-out', () => {
    expect(shouldLoadAds({ showAds: false }, false)).toBe(false);
  });

  it('never loads ads in the Firefox build', () => {
    expect(shouldLoadAds({ showAds: true }, true)).toBe(false);
    expect(shouldLoadAds(undefined, true)).toBe(false);
  });
});

describe('ExtAds constants', () => {
  it('points at the bundled SDK and the popup slot', () => {
    expect(EXTADS_SDK_FILE).toBe('extads-sdk.js');
    expect(EXTADS_SLOT_SELECTOR).toBe('#extension-ads-slot');
  });
});
