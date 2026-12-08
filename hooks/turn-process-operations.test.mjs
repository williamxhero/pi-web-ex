import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, refusal, renderSession } from './__fixtures__/agent-session-harness.mjs';

test('manual compaction follows the SDK lifecycle while commands can be queued and recalled', async (t) => {
  const compactReply = deferred();
  const drafts = [];
  const { commands, emit, hook, step } = await renderSession(t, {
    props: { chatInputRef: { current: { prependText: (text) => drafts.push(text) } } },
    server: { commands: {
      compact: () => compactReply.promise,
      clear_queue: () => ({ steering: ['Steering while compacting'], followUp: ['Follow up while compacting'] }),
    } },
  });
  const compact = hook.result.handleCompact();
  await step();
  assert.equal(hook.result.isCompacting, false, 'a pending POST alone is not compaction');
  await emit({ type: 'compaction_start', reason: 'manual' });
  assert.equal(hook.result.isCompacting, true);
  await hook.result.handleSteer('Steering while compacting');
  await hook.result.handleFollowUp('Follow up while compacting');
  assert.deepEqual(commands().filter(({ type }) => type === 'prompt').map(({ streamingBehavior }) => streamingBehavior), ['steer', 'followUp']);
  await emit({ type: 'queue_update', steering: ['Steering while compacting'], followUp: ['Follow up while compacting'] });
  assert.deepEqual(hook.result.queuedMessages, { steering: ['Steering while compacting'], followUp: ['Follow up while compacting'] });
  await hook.result.handleRecallQueue();
  await step();
  assert.deepEqual(hook.result.queuedMessages, { steering: [], followUp: [] });
  assert.match(drafts.join('\n'), /Steering while compacting[\s\S]+Follow up while compacting/);
  await hook.result.handleAbortCompaction();
  assert.ok(commands().some(({ type }) => type === 'abort_compaction'));
  assert.equal(hook.result.isCompacting, true, 'the interrupt command does not settle the compaction');
  await emit({ type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false });
  assert.equal(hook.result.isCompacting, false);
  assert.equal(hook.result.compactCancelled, true);
  assert.equal(hook.result.compactError, null);
  await emit({ type: 'compaction_start', reason: 'overflow' });
  compactReply.resolve(refusal('Compaction cancelled'));
  assert.equal(await compact, false);
  await step();
  assert.equal(hook.result.isCompacting, true, 'a prior manual response cannot settle the current compaction');
  assert.equal(hook.result.compactCancelled, false);
  assert.equal(hook.result.compactError, null);
});

test('a completed manual command clears a compaction whose final stream event was missed', async (t) => {
  const reply = deferred();
  const { emit, hook, step } = await renderSession(t, { server: { commands: { compact: () => reply.promise } } });
  const compact = hook.result.handleCompact();
  await step();
  await emit({ type: 'compaction_start', reason: 'manual' });
  assert.equal(hook.result.isCompacting, true);
  reply.resolve({ tokensBefore: 1000, estimatedTokensAfter: 300 });
  assert.equal(await compact, true);
  await step();
  assert.equal(hook.result.isCompacting, false);
  assert.deepEqual(hook.result.compactResult, { reason: 'manual', tokensBefore: 1000, estimatedTokensAfter: 300 });
});

test('recalling parked prompts keeps a new queue update that arrives before the command returns', async (t) => {
  const reply = deferred();
  const { emit, hook, step } = await renderSession(t, {
    server: { commands: { clear_queue: () => reply.promise } },
  });
  await emit({ type: 'compaction_start', reason: 'manual' });
  await emit({ type: 'queue_update', steering: ['Old prompt'], followUp: [] });
  const recall = hook.result.handleRecallQueue();
  await step();
  await emit({ type: 'queue_update', steering: [], followUp: [] });
  await emit({ type: 'queue_update', steering: [], followUp: ['New prompt'] });
  reply.resolve({ steering: ['Old prompt'], followUp: [] });
  await recall;
  await step();
  assert.deepEqual(hook.result.queuedMessages, { steering: [], followUp: ['New prompt'] });
});

test('compaction reports a failed summarizer and can subsequently restore a saved summary', async (t) => {
  const summary = { role: 'compactionSummary', summary: 'Saved fixture summary', tokensBefore: 1000 };
  const { emit, hook, server, step } = await renderSession(t);
  await emit({ type: 'compaction_start', reason: 'overflow' });
  await emit({ type: 'summarization_retry_scheduled', delayMs: 2000, attempt: 2, maxAttempts: 2, errorMessage: 'provider busy' });
  assert.equal(hook.result.retryInfo.errorMessage, 'provider busy');
  await emit({ type: 'summarization_retry_attempt_start', reason: 'overflow', source: 'compaction' });
  assert.equal(hook.result.retryInfo, null);
  await emit({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, errorMessage: 'Compaction failed: provider unavailable' });
  assert.equal(hook.result.compactError, 'Compaction failed: provider unavailable');
  assert.equal(hook.result.isCompacting, false);
  assert.equal(hook.result.compactResult, null);

  const read = server.read;
  server.read = (sid) => {
    const data = read(sid);
    return { ...data, context: { ...data.context, messages: [summary], entryIds: ['compact-entry'] } };
  };
  await emit({ type: 'compaction_start', reason: 'threshold' });
  assert.equal(hook.result.compactError, null);
  await emit({ type: 'compaction_end', reason: 'threshold', aborted: false, result: { summary: summary.summary, tokensBefore: 1000, estimatedTokensAfter: 300 } });
  await step();
  assert.deepEqual(hook.result.compactResult, { reason: 'threshold', tokensBefore: 1000, estimatedTokensAfter: 300 });
  assert.ok(hook.result.messages.some((message) => message.summary === summary.summary));
  assert.equal(hook.result.isCompacting, false);
});

test('parallel extension requests resolve by ID while tool activity and a panel remain', async (t) => {
  const { emit, hook } = await renderSession(t);
  const request = (id, fields) => ({ type: 'extension_ui_request', id, ...fields });
  await emit({ type: 'agent_start' }, { type: 'tool_execution_start', toolCallId: 'running', toolName: 'read', args: {} },
    request('select', { method: 'select', title: 'Pick', options: ['One'] }),
    request('confirm', { method: 'confirm', title: 'Confirm', message: '' }),
    request('input', { method: 'input', title: 'Input' }),
    request('card-a', { method: 'custom', lines: [], webCard: { toolCallId: 'a' } }),
    request('card-b', { method: 'custom', lines: [], webCard: { toolCallId: 'b' } }),
    request('card-a-next', { method: 'custom', lines: [], webCard: { toolCallId: 'a' } }),
    request('panel', { method: 'custom', lines: [], webCard: { placement: 'panel' } }));
  assert.equal(hook.result.agentPhase.kind, 'running_tools');
  assert.equal(hook.result.extensionDialog.id, 'select');
  assert.equal(hook.result.waitingExtensionDialogCount, 2);
  assert.equal(hook.result.webCardWaits.get('a'), 'card-a');
  await emit({ type: 'extension_ui_closed', id: 'confirm' }, request('card-a', { method: 'custom', closed: true }));
  assert.equal(hook.result.extensionDialog.id, 'select');
  assert.equal(hook.result.webCardWaits.get('a'), 'card-a-next');
  assert.equal(hook.result.webCardWaits.get('b'), 'card-b');
  assert.deepEqual(hook.result.longLivedCustomUis.map(({ id }) => id), ['panel']);
  assert.equal(hook.result.waitingExtensionDialogCount, 1);
  await emit({ type: 'extension_ui_closed', id: 'select' });
  assert.equal(hook.result.extensionDialog.id, 'input');
  assert.equal(hook.result.agentPhase.kind, 'running_tools');
  assert.equal(hook.result.extensionUiWaiting, true);
  await emit({ type: 'extension_ui_closed', id: 'input' }, request('card-a-next', { method: 'custom', closed: true }));
  assert.equal(hook.result.extensionUiWaiting, true, 'the other blocking tool card still awaits a response');
  await emit(request('card-b', { method: 'custom', closed: true }));
  assert.equal(hook.result.extensionUiWaiting, false, 'the long-lived panel leaves the running tool state alone');
  assert.equal(hook.result.agentPhase.kind, 'running_tools');
});
