import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from './index.mjs';

const spec = plugin({ webProvider: options => options });

const account = { id: 'mock', profileId: 'test' };
const response = (status, text = '') => ({ ok: status === 200, status, text: () => text });
const fetchSequence = (...results) => ({ webFetch: async () => results.shift() });

import { readFileSync } from 'node:fs';
import { planCompute } from './index.mjs';
import { classifyCliFailure } from './runner.mjs';

test('按账号独立判断 CPU、T4 和 A100，清单优先于套餐', async () => {
  for (const [accountInfo, t4, a100] of [
    [{ eligibleGpus: ['T4'] }, true, false], [{ eligibleGpus: ['A100'] }, false, true],
    [{ eligibleGpus: [], tier: 'Colab Pro+' }, false, false], [{ tier: 'Free' }, true, false],
    [{ tier: 'Colab Pro' }, true, true], [{}, false, false],
  ]) {
    const rows = await spec.discoverModels({}, { ...account, accountInfo });
    assert.equal(rows.length, 13);
    for (const row of rows) {
      const allowed = row.computeTier === 'CPU' || (row.computeTier === 'T4' ? t4 : a100);
      assert.equal(!row.offline, allowed);
      if (!allowed) assert.match(row.unavailableReason, new RegExp(row.computeTier));
    }
  }
});

test('MiniMax-H3 保留内置 Notebook、Sonic 备选和已连接的 A100', () => {
  const [guide] = spec.guides();
  assert.ok(JSON.parse(readFileSync(new URL(guide.localFile, import.meta.url))).cells.length);
  const state = { accountId: 'a', cliAccountId: 'a', eligible: false };
  const id = 'talking-minimax-h3';
  assert.equal(planCompute(id, state).alternative, 'talking-sonic');
  state.runtime = { id: 'x', accountId: 'a', connected: true, managed: true, busy: false,
    accelerator: 'A100', readyModels: [id] };
  assert.equal(planCompute(id, state).action, 'reuse');
});

test('权益与 CLI 区分失效、验证、算力与配额异常', async () => {
  for (const [status, failure] of [[401, 'expired'], [403, 'verification']]) {
    await assert.rejects(spec.readAccountInfo(fetchSequence(response(status)), account), { markSessionFailure: failure });
    assert.equal(classifyCliFailure('HTTP ' + status), failure);
  }
  assert.equal(classifyCliFailure('invalid_grant'), 'expired');
  assert.equal(classifyCliFailure('captcha required'), 'verification');
  assert.equal(classifyCliFailure('HTTP 403 quota exhausted'), null);
  assert.equal(classifyCliFailure('HTTP 503 capacity'), null);
  assert.equal(classifyCliFailure('checkpoint not found'), null);
});
