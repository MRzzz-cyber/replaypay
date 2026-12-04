import { normalize } from 'viem/ens';
import { recordFromTexts } from './records.js';

export const DEFAULT_BACKEND = 'https://replaypay.zqsanjingshou.workers.dev';
export interface PublicationRecords { name: string; texts: Record<string, string> }

/** Publishing must use a public HTTPS backend, not an old local/tunnel configuration. */
export function publicationBackend(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid publication backend URL'); }
  const host = url.hostname.toLowerCase();
  const privateHost = host === 'localhost' || /\.(localhost|local|invalid|test|example)$/.test(host) || /^\[(::|::1|::ffff:.*|f[cd].*|fe[89ab].*)\]$/.test(host) || /^(127\.|10\.|0\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  if (url.protocol !== 'https:' || privateHost || url.username || url.password || url.search || url.hash) throw new Error('Publication backend must be a public HTTPS URL without credentials, query or fragment');
  return url.href.replace(/\/$/, '');
}

/** Reads only the live public health and catalog endpoints; no private key or transaction is used. */
export async function loadPublicationRecords(backend = DEFAULT_BACKEND, parent?: string, request: typeof fetch = fetch): Promise<{ backend: string; records: PublicationRecords[] }> {
  backend = publicationBackend(backend);
  const normalizedParent = parent ? normalize(parent.trim()) : undefined;
  const get = async (path: string) => {
    const response = await request(backend + path, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
    if (!response.ok) throw new Error(`Publication preflight ${path} failed (HTTP ${response.status})`);
    return response.json();
  };
  const health = await get('/health') as { ok?: boolean; app?: string; payments?: string; network?: string; payTo?: string };
  if (!health.ok || health.app !== 'replaypay' || health.payments !== 'on' || health.network !== 'hedera:testnet') throw new Error('Backend must be a healthy ReplayPay service with Hedera testnet payments enabled');
  const catalog: unknown = await get('/skills');
  if (!Array.isArray(catalog) || !catalog.length) throw new Error('Live skill catalog is empty or invalid');
  const seen = new Set<string>();
  const records = catalog.map((raw: unknown): PublicationRecords => {
    const skill = raw as { id?: string; ens?: string; endpoint?: string; version?: string; description?: string; price?: { amount?: string; asset?: string }; x402?: { network?: string; payTo?: string } };
    if (!skill || typeof skill.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(skill.id) || typeof skill.version !== 'string' || !skill.version) throw new Error('Live skill catalog contains an invalid id or version');
    const name = normalizedParent ? normalize(`${skill.id}.${normalizedParent}`) : skill.ens ? normalize(skill.ens) : null;
    if (!name) throw new Error(`Skill ${skill.id} has no ENS name; provide --parent`);
    if (seen.has(name)) throw new Error(`Duplicate normalized ENS name: ${name}`);
    seen.add(name);
    const endpoint = `${backend}/skills/${skill.id}/run`;
    if (skill.endpoint !== endpoint) throw new Error(`Skill ${skill.id} endpoint does not match the selected live backend`);
    if (skill.x402?.payTo !== health.payTo) throw new Error(`Skill ${skill.id} payTo does not match backend health`);
    const texts: Record<string, string> = {
      url: endpoint,
      'x402.network': skill.x402?.network ?? '',
      'x402.payTo': skill.x402?.payTo ?? '',
      'x402.asset': skill.price?.asset ?? '',
      'x402.price': skill.price?.amount ?? '',
      'skill.version': skill.version,
      'skill.schema': `${backend}/skills/${skill.id}`,
      ...(typeof skill.description === 'string' ? { description: skill.description } : {}),
    };
    recordFromTexts(name, texts);
    return { name, texts };
  });
  return { backend, records };
}
