import { describe, expect, it } from 'vitest';
import { setNestedValue } from './nested-value';

describe('setNestedValue', () => {
  it('sets a nested key and keeps the siblings', () => {
    const before = { a: { b: 1, keep: 'x' }, top: true };
    const after = setNestedValue(before, 'a.b', 2);

    expect(after).toEqual({ a: { b: 2, keep: 'x' }, top: true });
    // Immutability: the input is not touched, and untouched branches are shared.
    expect(before.a.b).toBe(1);
    expect(after.a.keep).toBe('x');
    expect(after.top).toBe(before.top);
  });

  it('creates missing intermediate objects', () => {
    expect(setNestedValue({} as Record<string, unknown>, 'x.y.z', 1)).toEqual({
      x: { y: { z: 1 } },
    });
  });

  it('replaces a non-object intermediate with an object instead of spreading it', () => {
    expect(setNestedValue({ x: 'scalar' } as Record<string, unknown>, 'x.y', 1)).toEqual({
      x: { y: 1 },
    });
    expect(setNestedValue({ x: [1, 2] } as Record<string, unknown>, 'x.y', 1)).toEqual({
      x: { y: 1 },
    });
  });

  it('returns a null/undefined object unchanged', () => {
    expect(setNestedValue(null, 'a.b', 1)).toBeNull();
    expect(setNestedValue(undefined as unknown as Record<string, unknown>, 'a', 1)).toBeUndefined();
  });
});
