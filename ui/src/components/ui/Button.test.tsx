import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Button from './Button';

describe('Button', () => {
  it('renders its children and forwards a click', async () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Send</Button>);

    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('is disabled while disabled or loading', async () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button disabled onClick={onClick}>
        Save
      </Button>,
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    rerender(
      <Button loading onClick={onClick}>
        Save
      </Button>,
    );
    const loading = screen.getByRole('button', { name: 'Save' });
    expect(loading).toBeDisabled();

    await userEvent.click(loading);
    expect(onClick).not.toHaveBeenCalled();
  });
});
