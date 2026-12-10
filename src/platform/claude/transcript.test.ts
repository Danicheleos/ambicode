import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { finalReportOf, readPathsOf } from './transcript.ts';

const line = (type: string, content: unknown): string => JSON.stringify({ type, message: { role: type, content } });

describe('transcript readers', () => {
  const raw = [
    line('user', [{ type: 'tool_result', tool_use_id: 't0', content: 'x' }]),
    line('assistant', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/src/a.ts' } }, { type: 'tool_use', id: 't2', name: 'Grep', input: { pattern: 'x', path: '/repo/src/b.ts' } }]),
    'not json',
    line('assistant', [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: 'src/c.ts', offset: 3 } }, { type: 'text', text: 'Answer written.' }]),
  ].join('\n');

  it('readPathsOf lists the file_path of each Read call, in order, and nothing a Grep or a result names', () => {
    assert.deepEqual(readPathsOf(raw), ['/repo/src/a.ts', 'src/c.ts']);
  });

  it('finalReportOf still reads the last assistant text', () => {
    assert.equal(finalReportOf(raw), 'Answer written.');
  });
});
