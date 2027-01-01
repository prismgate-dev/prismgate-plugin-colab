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

test('按账号独立判断 CPU 和 T4，清单优先于套餐', async () => {
  for (const [accountInfo, t4] of [
    [{ eligibleGpus: ['T4'] }, true], [{ eligibleGpus: ['A100'] }, false],
    [{ eligibleGpus: [], tier: 'Colab Pro+' }, false], [{ tier: 'Free' }, true],
    [{ tier: 'Colab Pro' }, true], [{}, false],
  ]) {
    const rows = await spec.discoverModels({}, { ...account, accountInfo });
    assert.equal(rows.length, 12);
    for (const row of rows) {
      assert.notEqual(row.id, 'talking-minimax-h3');
      assert.ok(['CPU', 'T4'].includes(row.computeTier));
      const allowed = row.computeTier === 'CPU' || t4;
      assert.equal(!row.offline, allowed);
      if (!allowed) assert.match(row.unavailableReason, new RegExp(row.computeTier));
    }
  }
});

test('MiniMax-H3 仅提供网页 Notebook 引导，拒绝网关调用', async () => {
  const [guide] = spec.guides();
  assert.equal(guide.localFile, 'notebooks/MiniMax_H3_A100.ipynb');
  assert.equal(guide.url, 'https://colab.research.google.com/github/prismgate-dev/prismgate-plugin-colab/blob/main/' + guide.localFile);
  assert.ok(JSON.parse(readFileSync(new URL(guide.localFile, import.meta.url))).cells.length);
  const model = 'talking-minimax-h3';
  assert.equal(planCompute(model).action, 'unsupported');
  assert.equal((await spec.execute({}, { model })).status, 400);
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

test('分配失败才返回模型冷却信号，身份验证保持原有处理', async () => {
  const { allocationFailure } = await import('./runner.mjs');
  for (const detail of ['HTTP 503 while allocating T4', 'HTTP 503 capacity limit', 'HTTP 429 while allocating T4']) {
    assert.deepEqual(allocationFailure(detail), { status: 429, retryable: true, cooldownScope: 'model', retryAfterMs: 120000, body: { code: 'RATE_LIMITED', retryable: true, error: 'Colab 当前账号暂无法分配算力（503/限流），将自动切换其他可用账号' } });
  }
  for (const detail of ['HTTP 503 upstream', 'HTTP 429 during execution', 'captcha HTTP 429', 'HTTP 401', 'HTTP 403']) assert.equal(allocationFailure(detail), null);
});
