import { ApiError, NetworkError } from '@/api/http';
import { isApiConfigured } from '@/config';

/** Collect field messages from a DRF/envelope `details` object. */
export function detailMessages(details: unknown): string[] {
  if (!details || typeof details !== 'object') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(details as Record<string, unknown>)) {
    const list = Array.isArray(v) ? v : [v];
    for (const m of list)
      if (typeof m === 'string') out.push(k === 'non_field_errors' ? m : `${k}: ${m}`);
  }
  return out;
}

/** User-facing message for any error; never includes tokens or reminder content. */
export function friendlyError(e: unknown): string {
  if (!isApiConfigured())
    return 'The server address is not configured. Set EXPO_PUBLIC_API_URL and rebuild (see README).';
  if (e instanceof NetworkError)
    return `${e.message} Check your connection and the server address.`;
  if (e instanceof ApiError) {
    if (e.code === 'throttled') return 'Too many attempts. Please wait a moment and try again.';
    const extra = detailMessages(e.details);
    if (e.status === 400 && extra.length) return extra.join('\n');
    if (e.status >= 500) return 'The server had a problem. Try again shortly.';
    return e.message;
  }
  return e instanceof Error ? e.message : 'Something went wrong.';
}
