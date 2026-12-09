import { describe, expect, it } from 'vitest';
import { isChatMediaUrl } from './chatMedia';

describe('isChatMediaUrl', () => {
  it('accepts gateway-served media and inline data', () => {
    for (const url of [
      '/api/files/serve?path=tmp/a.png',
      '/api/files/download?path=tmp/a.mp4',
      '/dl/abc123',
      '/desktop-bridge-download?path=tmp/a.png',
      'data:image/png;base64,AAAA',
    ]) {
      expect(isChatMediaUrl(url), url).toBe(true);
    }
  });

  it('rejects external URLs scraped from tool output', () => {
    // The point of the check: a web_search snippet full of image links must
    // not turn into image bubbles.
    for (const url of [
      'https://example.com/a.png',
      'http://127.0.0.1:9191/api/files/serve?path=x',
      '//evil.example/api/files/serve',
      '/static/logo.svg',
      '',
    ]) {
      expect(isChatMediaUrl(url), url).toBe(false);
    }
  });
});
