/**
 * The Computer Use device editor keeps raw text drafts in the dirty state and
 * only converts them to config shape on save. These tests pin the two things
 * that normalization used to eat mid-keystroke: spaces in text fields and an
 * emptied number field.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18n from '../../../i18n/config';
import { ToastProvider } from '../../ui/Toast';
import ComputerUseSettings from './ComputerUseSettings';
import type { SettingsTabHandle } from '../useConfigDirty';

const { fetchConfigMock, putConfigMock } = vi.hoisted(() => ({
  fetchConfigMock: vi.fn(),
  putConfigMock: vi.fn(),
}));

vi.mock('../../../utils/config-cache', () => ({
  fetchConfig: (...args: unknown[]) => fetchConfigMock(...args),
  putConfig: (...args: unknown[]) => putConfigMock(...args),
}));

const savedConfig = { computerUse: { enabled: true, devices: {} } };

let handle: SettingsTabHandle | null = null;

function renderTab() {
  handle = null;
  render(
    <ToastProvider>
      <ComputerUseSettings
        registerHandle={(_tabId, next) => {
          handle = next;
        }}
      />
    </ToastProvider>,
  );
}

/** Add one device and expand its card. */
async function addDevice() {
  await userEvent.click(await screen.findByRole('button', { name: /Add device/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Expand or collapse device settings' }));
}

function savedDevicesPayload(): Record<string, Record<string, unknown>> {
  const payload = putConfigMock.mock.calls[0]?.[0] as Record<string, unknown>;
  return payload['computerUse.devices'] as Record<string, Record<string, unknown>>;
}

describe('ComputerUseSettings device editor', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    // jsdom has no layout, so the Select's scroll-into-view is a no-op stub.
    Element.prototype.scrollIntoView = vi.fn();
    fetchConfigMock.mockReset().mockResolvedValue(savedConfig);
    putConfigMock.mockReset().mockResolvedValue({ ok: true });
  });

  it('lets spaces be typed in text fields and trims them only on save', async () => {
    renderTab();
    await addDevice();

    const url = screen.getByLabelText(/URL/) as HTMLInputElement;
    await userEvent.type(url, 'local machine');
    expect(url.value).toBe('local machine');

    const label = screen.getByLabelText('Display name') as HTMLInputElement;
    await userEvent.type(label, 'local machine');
    expect(label.value).toBe('local machine');

    const aliases = screen.getByLabelText('Aliases (comma separated)') as HTMLInputElement;
    await userEvent.type(aliases, 'desk, local machine');

    await handle!.save();

    const device = savedDevicesPayload()['device-1'];
    expect(device?.url).toBe('local machine');
    expect(device?.label).toBe('local machine');
    expect(device?.aliases).toEqual(['desk', 'local machine']);
  });

  it('keeps a number field empty while typing and saves the typed value', async () => {
    renderTab();
    await addDevice();

    const maxElements = screen.getByLabelText('Elements per page') as HTMLInputElement;
    await userEvent.clear(maxElements);
    expect(maxElements.value).toBe('');
    await userEvent.type(maxElements, '50');
    expect(maxElements.value).toBe('50');

    // Switch to SSH so the port field appears, then clear and retype it.
    await userEvent.click(screen.getByRole('button', { name: /Protocol/ }));
    await userEvent.click(screen.getByRole('option', { name: 'SSH (Linux / macOS)' }));
    const port = screen.getByLabelText('Port') as HTMLInputElement;
    await userEvent.clear(port);
    expect(port.value).toBe('');
    await userEvent.type(port, '2222');
    expect(port.value).toBe('2222');

    await handle!.save();

    const payload = putConfigMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload['computerUse.defaultMaxElements']).toBe(50);
    expect(savedDevicesPayload()['device-1']?.port).toBe(2222);
  });
});
