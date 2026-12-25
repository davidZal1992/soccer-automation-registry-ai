import { describe, it, expect, vi } from 'vitest';
import { normalizeHebrewName, namesMatch } from './nameMatch.js';

vi.mock('../config/env.js', () => ({
  config: {
    anthropicApiKey: 'test-key',
    logLevel: 'silent',
    groupJids: { players: 'g1@g.us', registry: 'g2@g.us', test: 'g3@g.us' },
  },
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { create: vi.fn(), parse: vi.fn() };
  },
}));

describe('normalizeHebrewName', () => {
  it('collapses full vs defective vav spelling', () => {
    expect(normalizeHebrewName('אדם שוושן')).toBe(normalizeHebrewName('אדם שושן'));
  });

  it('collapses doubled yod', () => {
    expect(normalizeHebrewName('דוד לוי')).toBe(normalizeHebrewName('דוד לויי'));
  });

  it('treats final letters as their base form', () => {
    expect(normalizeHebrewName('אדם')).toBe(normalizeHebrewName('אדמ'));
  });

  it('strips slot numbering, punctuation and extra whitespace', () => {
    expect(normalizeHebrewName('  24. אדם שושן (כביסה)  ')).toBe('אדמ שושנ כביסה');
  });

  it('keeps genuinely different names apart', () => {
    expect(normalizeHebrewName('אדם שושן')).not.toBe(normalizeHebrewName('אושר שושן'));
  });
});

describe('namesMatch', () => {
  // The exact production failure: stored one way, typed the other.
  it('matches the spelling variant that broke remove_player', () => {
    expect(namesMatch('אדם שושן', 'אדם שוושן')).toBe(true);
  });

  it('does not match two different players sharing a surname', () => {
    expect(namesMatch('אדם שושן', 'אושר שושן')).toBe(false);
  });

  it('is false for missing or empty input', () => {
    expect(namesMatch(undefined, 'אדם שושן')).toBe(false);
    expect(namesMatch('', 'אדם שושן')).toBe(false);
  });
});
