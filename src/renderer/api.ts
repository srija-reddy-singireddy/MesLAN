import type { Api } from '../core/api';

declare global {
  interface Window {
    meslan: Api;
  }
}

export const api = window.meslan;

/** Errors from the main process arrive wrapped in technical text. */
export const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '');
