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
    expect(normalizeHebrewName('אדם סוויסה')).toBe(normalizeHebrewName('אדם סויסה'));
  });

  it('collapses doubled yod', () => {
    expect(normalizeHebrewName('דוד לוי')).toBe(normalizeHebrewName('דוד לויי'));
  });

  it('treats final letters as their base form', () => {
    expect(normalizeHebrewName('אדם')).toBe(normalizeHebrewName('אדמ'));
  });

  it('strips slot numbering, punctuation and extra whitespace', () => {
    expect(normalizeHebrewName('  24. אדם סויסה (כביסה)  ')).toBe('אדמ סויסה כביסה');
  });

  it('keeps genuinely different names apart', () => {
    expect(normalizeHebrewName('אדם סויסה')).not.toBe(normalizeHebrewName('אושר סויסה'));
  });
});

describe('namesMatch', () => {
  // The exact production failure: stored one way, typed the other.
  it('matches the spelling variant that broke remove_player', () => {
    expect(namesMatch('אדם סויסה', 'אדם סוויסה')).toBe(true);
  });

  it('does not match two different players sharing a surname', () => {
    expect(namesMatch('אדם סויסה', 'אושר סויסה')).toBe(false);
  });

  it('is false for missing or empty input', () => {
    expect(namesMatch(undefined, 'אדם סויסה')).toBe(false);
    expect(namesMatch('', 'אדם סויסה')).toBe(false);
  });
});
