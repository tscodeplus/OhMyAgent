import { describe, it, expect } from 'vitest';
import { asText, fieldText } from '../../src/shared/coerce.js';
import { errorCode, errorMessage } from '../../src/shared/errors.js';

describe('asText', () => {
  it('passes strings through and stringifies primitives', () => {
    expect(asText('ok')).toBe('ok');
    expect(asText(0)).toBe('0');
    expect(asText(42)).toBe('42');
    expect(asText(false)).toBe('false');
  });

  it('falls back instead of printing an object', () => {
    // The point of the helper: `String({})` is '[object Object]', which in an
    // audit row or a config read is a value nobody can act on.
    expect(asText({ a: 1 })).toBe('');
    expect(asText([1, 2])).toBe('');
    expect(asText(null)).toBe('');
    expect(asText(undefined)).toBe('');
    expect(asText({ a: 1 }, 'fallback')).toBe('fallback');
  });
});

describe('fieldText', () => {
  it('reads a string property of an unknown record', () => {
    expect(fieldText({ name: 'web_search' }, 'name')).toBe('web_search');
  });

  it('returns the fallback for a missing, non-text or non-object value', () => {
    // A number is readable as text ("7"), an object or array is not.
    expect(fieldText({ name: 7 }, 'name')).toBe('7');
    expect(fieldText({ name: { nested: true } }, 'name')).toBe('');
    expect(fieldText({}, 'name', '?')).toBe('?');
    expect(fieldText(null, 'name')).toBe('');
    expect(fieldText('a string', 'name')).toBe('');
  });
});

describe('errorMessage', () => {
  it('reads an Error, a string and a Node-style object', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain string')).toBe('plain string');
    expect(errorMessage({ message: 'from a rejected non-Error' })).toBe(
      'from a rejected non-Error',
    );
    expect(errorMessage(404)).toBe('404');
  });

  it('never returns an uninspectable string for an opaque object', () => {
    expect(errorMessage({})).toBe('Unknown error');
    expect(errorMessage(undefined)).toBe('Unknown error');
  });
});

describe('errorCode', () => {
  it('reads a string code and ignores anything else', () => {
    expect(errorCode(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(errorCode({ code: 12 })).toBeUndefined();
    expect(errorCode(new Error('no code'))).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
  });
});
