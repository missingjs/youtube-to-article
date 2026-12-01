import type { Summary } from './types';

export const summaryKeys = ['Who', 'What', 'When', 'Where', 'Why', 'How'] as const;

export function parseSummary(value: unknown): Summary {
  const invalid = () => new Error('总结格式不完整，请重试。');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const data = value as Record<string, unknown>;
  if (!summaryKeys.every(key => typeof data[key] === 'string' && data[key].trim())) throw invalid();
  const summary = Object.fromEntries(summaryKeys.map(key => [key, (data[key] as string).trim()])) as Summary;
  if (new TextEncoder().encode(JSON.stringify(summary)).byteLength > 128 * 1024) {
    throw new Error('总结内容过长，请重试。');
  }
  return summary;
}
