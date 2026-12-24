# Privacy Policy — youtube-transcript-extension

_Last updated: 2026-12-24._

This document is the formal, publishable privacy policy for the
youtube-transcript-extension browser extension. The extension is open
source; the source of truth for the behaviour described here is the code in
this repository.

## TL;DR

- No developer-owned servers. Ads are optional: a small ExtAds banner in the popup can be turned off in settings.
- No telemetry is collected by official builds.
- All data stays on your device unless you explicitly click an action that
  contacts a third-party site (YouTube, Rutube, VK, Google Translate, or
  your own local Whisper server).
- No personally identifying information is collected.

## What is in the extension for monetization

The extension is free. A small **donation footer** may be shown in the popup
with a link to the author's CloudTips page (RU) or Ko-fi (other locales).

- The footer can be dismissed, and the dismissal is stored locally
  (`chrome.storage.local`, key `donation.dismissed`).
- The extension sends no data to the donation service itself. Clicking the
  link opens the payment page in a new tab; that site follows its own
  privacy policy.
- The Firefox build contains no ad SDK and never loads one. The Chrome build can
  show ad banners from ExtAds (see below); ads are off by default and must be
  enabled in settings.

## Advertising (ExtAds)

The Chrome build may show a labelled banner ("Ads by ExtAds") inside the
popup. It is rendered by a bundled copy of the ExtAds SDK
(`extension/public/extads-sdk.js`).

- Ads are disabled by default and can be enabled or switched off at any time
  in the extension options ("Show ads" / «Показывать рекламу»).
- To load banners and report anonymous statistics, the SDK contacts
  `https://config.ext-ads.com` and `https://events.ext-ads.com` and loads
  banner images from `https://banners.ext-ads.com` and
  `https://img2.ext-ads.com`.
- The SDK sends a random per-install id (kept in the popup's local storage as
  `ext_ads_client_id`), the operating system, the two/three-letter browser
  language, the SDK build, the approximate country resolved from your IP
  address, and banner view/click events. It does not send your name, email,
  browsing history, page URLs or video titles.
- The Firefox build does not include or load the ExtAds SDK.

## Analytics

Official builds collect **nothing**. The source tree contains an optional,
self-hosted Plausible counter (`extension/src/infra/analytics/plausible.ts`)
that only becomes active if the publisher builds the extension with the
`VITE_PLAUSIBLE_HOST` environment variable set. The official Chrome Web Store
and Firefox builds do not set it. When enabled by a self-hosting publisher,
it sends at most three event names (`install`, `activate`, `convert`), the
extension version and the browser UI locale — no URLs, no video IDs, no
personal identifiers — and can be opted out of in the extension settings
(`chrome.storage.sync`, key `analytics.plausible.optOut`).

## Data we store on your device

| Storage area           | Contents                                                  | Retention |
|------------------------|-----------------------------------------------------------|-----------|
| `chrome.storage.local` | Up to 50 recent transcript results, cached by video ID    | 7 days    |
| `chrome.storage.local` | History list (video ID, title, timestamp)                 | until cleared |
| `chrome.storage.local` | `donation.dismissed` flag                                 | until cleared |
| `chrome.storage.sync`  | UI language, transcript display mode, Whisper server URL  | until cleared |

The ExtAds SDK additionally keeps a few ad-related keys in the popup's
`localStorage`: a random install id (`ext_ads_client_id`), the resolved
country code, per-banner view counters and pending repeat counters.

You can clear all of this by removing the extension. There is no remote
account to delete because there is no account.

## Data we send to third parties (only on your action)

### YouTube, Rutube, VK
When you open the popup on a supported video page and click "Get
transcript", the extension reads the caption track URL from the page (or
fetches it directly from the platform's public caption endpoint) and
downloads the captions. No identifying information is added to those
requests beyond what the browser would normally send.

### Google Translate (`translate.googleapis.com`)
If you click the translate action, the segments you have selected are sent
to Google's public translate endpoint. The extension does not add any
identifier. See Google's privacy policy for what Google does with that
traffic.

### Your local Whisper server (`127.0.0.1:8765`)
If you opt into Speech-to-Text by installing and running the included
FastAPI server, the extension uses `chrome.tabCapture` to record the
current tab's audio, then POSTs the audio to `http://127.0.0.1:8765/`.
This stays on your machine — `127.0.0.1` is the loopback address. The
extension never contacts a cloud STT service.

### Donation page (CloudTips / Ko-fi)
Only if you click the donation link, your browser opens the external payment
page. No extension data is attached to that visit.

## Why we ask for `tabCapture`

`tabCapture` is the Chrome API that lets the extension grab the audio of
the active tab. We need it for the **optional** Whisper STT mode: when a
video has no captions and the user has opted into the local Whisper server,
the extension records the tab's audio and sends it to `127.0.0.1:8765` for
transcription on the user's own machine.

`tabCapture` is **never** invoked automatically. It only fires when:

1. The user has installed and started the bundled Whisper server.
2. The user has clicked the "Transcribe via Whisper" action in the popup.
3. The current tab is on one of the supported video platforms.

The recorded audio is never sent off the user's machine — only to
`127.0.0.1` (loopback). Recording stops automatically when the
transcription job completes or the user cancels.

The Firefox build of this extension does not include `tabCapture` at all:
the Vite build strips it out via `scripts/patch-firefox-manifest.mjs`.

## Why we ask for each host permission

| Host pattern                       | Reason                                                |
|------------------------------------|--------------------------------------------------------|
| `https://www.youtube.com/*`        | Fetch caption tracks and Innertube player metadata    |
| `https://youtube.com/*`            | Same, alternate canonical host                         |
| `https://youtu.be/*`               | Short-URL redirects for shared videos                  |
| `https://rutube.ru/*` (+ subs)     | Fetch Rutube `play/options` for caption track URL      |
| `https://vk.com/*` (+ subs)        | Read VK player page for subtitle endpoints             |
| `https://vkvideo.ru/*`             | VK's standalone video host                             |
| `https://*.okcdn.ru/*`             | VK serves subtitle files from this CDN                 |
| `https://*.vkuser.net/*`           | Alternate VK media CDN                                 |
| `https://*.mycdn.me/*`             | Alternate VK media CDN                                 |
| `https://translate.googleapis.com/*` | Translate action (only when the user clicks)        |
| `https://config.ext-ads.com/*`     | ExtAds banner configuration (Chrome build only)        |
| `https://events.ext-ads.com/*`     | ExtAds anonymous view/click counters and country lookup |
| `http://127.0.0.1:8765/*`          | Loopback to the user-run Whisper server                |
| `http://localhost:8765/*`          | Loopback alias for the same server                     |

## Children's privacy

The extension is not directed at children under 13. It does not knowingly
collect data from anyone.

## Changes

If we ever change this policy, the new version will be committed to this
repository with a new "Last updated" date and a CHANGELOG entry.

## Contact

Security: see `SECURITY.md`.
General: open an issue on the project repository.
