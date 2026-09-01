import { describe, it, expect } from 'vitest';
import { generateConversationId } from '../src/conversation-id.js';

describe('generateConversationId', () => {
  it('黄金值：跨语言与 Python conversation.py 一致', () => {
    expect(generateConversationId('proj-1', 'dev', 'goal-x')).toBe(
      'bdd34f99-617b-5486-af41-4dcc742345ae',
    );
  });
  it('goalRef 缺省与空串等价', () => {
    expect(generateConversationId('p', 's')).toBe(generateConversationId('p', 's', ''));
  });
});
