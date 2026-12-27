/**
 * Development-only Worker entrypoint.
 *
 * tsx runs the gateway from src/ where there is no compiled worker.js. Loading
 * the TypeScript worker through tsx keeps server VAD on its own thread instead
 * of falling back to an in-process engine on the gateway event loop. Compiled
 * builds ship worker.js and never use this file.
 */
import { tsImport } from 'tsx/esm/api';

await tsImport('./worker.ts', import.meta.url);
