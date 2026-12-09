import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// Without the testing-library globals integration nothing unmounts between
// tests, and a hook test would leak its effects into the next one.
afterEach(() => {
  cleanup();
});
