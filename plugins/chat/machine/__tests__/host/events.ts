import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';

export const text = (s: string) => [{ type: 'text', text: s }];
export const agentChunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

export const user = (seq: number, message: string): chat.Event => ({ seq, t: chat.EventType.User, content: text(message) });
export const reply = (seq: number, item: string, message: string): chat.Event => ({
  seq,
  t: chat.EventType.Update,
  item,
  update: agentChunk(message),
});
export const turnEnd = (seq: number): chat.Event => ({ seq, t: chat.EventType.Turn, state: chat.TurnState.End, stopReason: 'end_turn' });
