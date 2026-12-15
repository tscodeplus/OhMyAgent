import { describe, it, expect } from 'vitest';
import {
  applyWitnessToResult,
  captureWitness,
  diffWitness,
  verifyActionWitness,
} from '../../src/computer-use/witness';
import type { AppState, UIElement } from '../../src/computer-use/types';

function state(overrides?: Partial<AppState>): AppState {
  return {
    mode: 'vision-native',
    display: { width: 800, height: 600 },
    elements: [],
    ...overrides,
  };
}

function element(overrides?: Partial<UIElement>): UIElement {
  return {
    elementId: 'e1',
    role: 'textbox',
    label: 'Name',
    value: '',
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    enabled: true,
    ...overrides,
  };
}

describe('witness', () => {
  it('captures only the observable witness fields', () => {
    const witness = captureWitness(
      state({ focusedElementId: 'e1', windowTitle: 'Notes' }),
      element({ value: 'hello', checked: true }),
    );
    expect(witness).toEqual({
      focusedElementId: 'e1',
      windowTitle: 'Notes',
      elementCount: 0,
      value: 'hello',
      toggle: 'on',
    });
  });

  it('diffs changed fields only', () => {
    const before = captureWitness(state({ windowTitle: 'A' }), element({ value: 'x' }));
    const after = captureWitness(state({ windowTitle: 'B' }), element({ value: 'x' }));
    expect(diffWitness(before, after)).toEqual({ windowTitle: 'B' });
  });

  it('verifies text input when the value changed', () => {
    const action = { type: 'type_text' as const, text: 'hi' };
    const before = captureWitness(state(), element({ value: '' }));
    const after = captureWitness(state(), element({ value: 'hi' }));
    expect(verifyActionWitness(action, before, after)).toEqual({
      verified: true,
      observedChanges: { value: 'hi' },
    });
  });

  it('does not verify when the target disappeared (no value recorded)', () => {
    const action = { type: 'type_text' as const, text: 'hi' };
    const before = captureWitness(state(), element({ value: 'x' }));
    const after = captureWitness(state(), undefined);
    const verification = verifyActionWitness(action, before, after);
    expect(verification.verified).toBe(false);
    expect(verification.observedChanges).toBeUndefined();
  });

  it('never records a sensitive value as a witness', () => {
    const before = captureWitness(state(), element({ value: 'secret', sensitive: true }));
    expect(before.value).toBeUndefined();
    const after = captureWitness(
      state({ windowTitle: 'changed' }),
      element({ value: 'secret2', sensitive: true }),
    );
    const changes = diffWitness(before, after);
    expect(changes).toEqual({ windowTitle: 'changed' });
    expect(JSON.stringify(changes)).not.toContain('secret');
  });

  it('does not mark an element click verified just because the window title changed', () => {
    const action = { type: 'click_element' as const, elementId: 'e1' };
    const before = captureWitness(state({ windowTitle: 'A' }), element());
    const after = captureWitness(state({ windowTitle: 'B' }), element());
    const verification = verifyActionWitness(action, before, after);
    expect(verification.verified).toBe(false);
    expect(verification.reason).toMatch(/do not prove click_element/);
  });

  it('does not verify when no witness field changed', () => {
    const action = { type: 'type_text' as const, text: 'hi' };
    const before = captureWitness(state(), element({ value: '' }));
    const result = verifyActionWitness(action, before, before);
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/no witness field changed/);
  });

  it('does not verify a change that does not prove the action', () => {
    const action = { type: 'type_text' as const, text: 'hi' };
    const before = captureWitness(state({ windowTitle: 'A' }), element({ value: '' }));
    const after = captureWitness(state({ windowTitle: 'B' }), element({ value: '' }));
    const result = verifyActionWitness(action, before, after);
    expect(result.verified).toBe(false);
    expect(result.observedChanges).toEqual({ windowTitle: 'B' });
    expect(result.reason).toMatch(/do not prove type_text/);
  });

  it('never overrides provider-reported verification', () => {
    const action = { type: 'click_element' as const, elementId: 'e1' };
    const before = captureWitness(state(), element());
    const after = captureWitness(state({ windowTitle: 'B' }), element());
    const providerResult = {
      ok: true,
      action: 'click_element' as const,
      verified: true,
      observedChanges: { fromProvider: true },
    };
    expect(applyWitnessToResult(providerResult, action, before, after)).toEqual(providerResult);
  });

  it('fills witness fields when the provider reported none', () => {
    const action = { type: 'click_element' as const, elementId: 'e1' };
    const before = captureWitness(state(), element({ expanded: false }));
    const after = captureWitness(state(), element({ expanded: true }));
    const result = applyWitnessToResult(
      { ok: true, action: 'click_element' },
      action,
      before,
      after,
    );
    expect(result.verified).toBe(true);
    expect(result.observedChanges).toEqual({ expanded: true });
  });
});
