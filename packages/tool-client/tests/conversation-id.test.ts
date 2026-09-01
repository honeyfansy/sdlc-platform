import { describe, it, expect } from 'vitest';
import { generateConversationId } from '../src/conversation-id.js';

describe('generateConversationId', () => {
  it('黄金值：跨语言与 Python conversation.py 一致', () => {
    expect(generateConversationId('proj-1', 'develop', 'goal-x')).toBe(
      'cb4a5035-e507-5960-8654-560a5ba39b21',
    );
  });
  it('goalRef 缺省与空串等价', () => {
    expect(generateConversationId('p', 's')).toBe(generateConversationId('p', 's', ''));
  });
});
