import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from './index.mjs';
import { currentGoogleIdentity } from './google-web.mjs';

const spec = plugin({ webProvider: options => options });

function gpuInfo(list, extra = {}) {
  return { ...extra, metrics: [{ key: 'eligibleGpus', label: '可用算力', value: list.join(' / ') }] };
}

const account = { id: 'mock', profileId: 'test' };
const response = (status, text = '') => ({ ok: status === 200, status, text: () => text });
const fetchSequence = (...results) => ({ webFetch: async () => results.shift() });

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planCompute } from './index.mjs';
import { allocationFailure, classifyCliFailure, executeColabRecipe, resolveAccountConfigPath } from './runner.mjs';

function memoryStore(rows = new Map()) {
  return {
    rows,
    read: key => structuredClone(rows.get(key)),
    save: (key, value) => rows.set(key, structuredClone(value)),
  };
}

function writeConfig(dir, name) {
  const file = join(dir, name);
  writeFileSync(file, '{}');
  return file;
}

test('网页身份由插件自包含 pageIdentity 提供', () => {
  assert.equal(spec.googleIdentity, undefined);
  assert.equal(spec.pageIdentity, currentGoogleIdentity);
});

test('按账号独立判断 CPU 和 T4，清单优先于套餐', async () => {
  for (const [accountInfo, t4] of [
    [gpuInfo(['T4']), true], [gpuInfo(['A100']), false],
    [gpuInfo([], { tier: 'Colab Pro+' }), false], [{ tier: 'Free' }, true],
    [{ tier: 'Colab Pro' }, true], [{}, false],
  ]) {
    const rows = await spec.discoverModels({}, { ...account, accountInfo });
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.notEqual(row.id, 'talking-minimax-h3');
      assert.equal(row.computeTier, undefined);
      assert.ok(['CPU', 'T4'].includes(row.requiredTier));
      const allowed = row.requiredTier === 'CPU' || t4;
      assert.equal(!row.offline, allowed);
      if (!allowed) assert.match(row.unavailableReason, new RegExp(row.requiredTier));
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

test('分配失败才返回账号冷却信号，身份验证保持原有处理', async () => {
  for (const detail of ['HTTP 503 while allocating T4', 'HTTP 503 capacity limit', 'HTTP 429 while allocating T4']) {
    assert.deepEqual(allocationFailure(detail), { status: 429, retryable: true, cooldownScope: 'account', retryAfterMs: 120000, body: { code: 'RATE_LIMITED', retryable: true, error: 'Colab 当前账号暂无法分配算力（503/限流），将自动切换其他可用账号' } });
  }
  for (const detail of ['HTTP 503 upstream', 'HTTP 429 during execution', 'captcha HTTP 429', 'HTTP 401', 'HTTP 403']) assert.equal(allocationFailure(detail), null);
});

test('清单声明的默认配置与执行行为一致', () => {
  const manifest = JSON.parse(readFileSync(new URL('./prism-plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.fromEntries(manifest.configSchema.map(field => [field.key, field.default])), { reuseSession: true, idleTimeoutSec: 300 });
});

test('默认复用同账号空闲会话并按配置回收插件创建的会话', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pg-colab-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const model = { id: 'whisper-large-v3-turbo', requiredTier: 'CPU' };
  const req = { model, body: { audio: 'YQ==' } };
  const commands = [];
  const cleanups = [];
  let settings;
  let status = '';
  const ctx = { dataDir, store: { read: key => {
    if (key === 'plugin-config/colab') return settings;
    if (key === 'runtime-config') return { cliPath: process.execPath };
  } } };
  const io = {
    run: async (_bin, args) => {
      commands.push(args);
      return { code: 0, stdout: args[0] === 'status' ? status : '__PG_COLAB_RESULT__{"text":"hi","srt":"hi","segments":[{"start":0,"end":1}]}' };
    },
    scheduleCleanup: async (_bin, args, directory, name, seconds) => {
      const sessionDir = join(directory, name);
      mkdirSync(sessionDir, { recursive: true });
      const ticket = join(sessionDir, 'idle-00000000-0000-0000-0000-00000000000' + cleanups.length);
      writeFileSync(ticket, '');
      cleanups.push({ args, name, seconds, ticket });
    },
  };
  const execute = () => executeColabRecipe(ctx, req, io);
  assert.equal((await execute()).status, 200);
  assert.deepEqual(commands.map(args => args[0]), ['status', 'run']);
  assert.ok(commands[1].includes('--keep'));
  assert.deepEqual(cleanups[0].args, ['stop', '-s', cleanups[0].name]);
  assert.equal(cleanups[0].seconds, 300);

  settings = { reuseSession: true, idleTimeoutSec: 60 };
  status = `[${cleanups[0].name}] endpoint | Hardware: CPU | Shape: Standard | Variant: DEFAULT | Status: IDLE`;
  commands.length = 0;
  await execute();
  assert.deepEqual(commands.map(args => args[0]), ['status', 'exec']);
  assert.equal(cleanups[1].name, cleanups[0].name);
  assert.equal(cleanups[1].seconds, 60);
  assert.ok(!existsSync(cleanups[0].ticket));
  assert.ok(existsSync(cleanups[1].ticket));

  status = '[busy] busy-endpoint | Hardware: CPU | Shape: Standard | Variant: DEFAULT | Status: BUSY (shell)\n' +
    '[gpu] gpu-endpoint | Hardware: T4 | Shape: Standard | Variant: GPU | Status: IDLE\n' +
    '[my-session] endpoint | Hardware: CPU | Shape: Standard | Variant: DEFAULT | Status: IDLE';
  commands.length = 0;
  await execute();
  assert.deepEqual(commands.map(args => args[0]), ['status', 'exec']);
  assert.deepEqual(commands[1].slice(1, 3), ['-s', 'my-session']);
  assert.equal(cleanups.length, 2);

  settings = { reuseSession: false };
  commands.length = 0;
  await execute();
  assert.deepEqual(commands.map(args => args[0]), ['run']);
  assert.ok(!commands[0].includes('--keep'));
  assert.equal(cleanups.length, 2);
});

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildRecipeScript } from './runner.mjs';

const source = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const recipes = JSON.parse(source('./recipes.json'));

test('发布目录、硬件和许可证精确匹配，A100 仅保留原引导和原文件', async () => {
  assert.deepEqual(recipes.map(r => [r.id, r.category, r.requiredTier, r.minVramGb, r.license]), [
    ['whisper-large-v3-turbo', 'transcribe', 'CPU', 0, 'MIT'],
    ['qwen3-tts', 'speech', 'T4', 8, 'Apache-2.0'],
    ['realesrgan-x2plus', 'image', 'T4', 4, 'BSD-3-Clause'],
  ]);
  assert.equal(recipes.find(r => r.id === 'whisper-large-v3-turbo').category, 'transcribe');
  const manifest = JSON.parse(source('./prism-plugin.json'));
  assert.deepEqual(manifest.capabilities, ['image', 'speech', 'audio', 'transcribe']);
  assert.equal(manifest.version, '1.3.5');
  assert.equal(JSON.parse(source('./package.json')).version, manifest.version);
  assert.equal(spec.guides().length, 1);
  const [guide] = spec.guides();
  assert.equal(guide.title, 'MiniMax-H3 A100 量化版 Notebook');
  assert.equal(createHash('sha256').update(source(guide.localFile).replaceAll('\r\n', '\n')).digest('hex'),
    '6f29495e570fee2f8e6b886dee565fc58007b66c0989733502de7894ba3a9cca');
  assert.equal((await spec.execute({}, { model: 'minimax-h3' })).status, 400);
});

test('只调用指定推理引擎，测试模式缺素材或缺文案也必须失败', async () => {
  const runner = source('./runner.mjs');
  assert.equal(runner.match(/ffmpeg/gi)?.length, 1);
  assert.match(runner, /"ffmpeg".*"-protocol_whitelist", "pipe",\s*"-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"/);
  assert.doesNotMatch(runner, /anullsrc|color=c?=?blue|sd-turbo|syntheticVideo|createTest|talking-sonic|ltx-video|music-acestep|upscale-rife|foley|basicsr/i);
  assert.match(runner, /WhisperModel\("large-v3-turbo", device="cpu", compute_type="int8"\)/);
  assert.match(runner, /word_timestamps=True/);
  assert.match(runner, /Qwen\/Qwen3-TTS-12Hz-0\.6B-Base/);
  assert.match(runner, /model\.generate_custom_voice/);
  assert.match(runner, /Qwen3-TTS-12Hz-0.6B-CustomVoice/);
  assert.doesNotThrow(() => buildRecipeScript('qwen3-tts', { input: '你好' }));
  assert.match(buildRecipeScript('qwen3-tts', { input: '你好', ref_audio: 'YQ==' }), /YQ==/);
  assert.throws(() => buildRecipeScript('qwen3-tts', { input: '你好', ref_audio: '!!!' }), /音频/);
  assert.match(runner, /model\.generate_voice_clone\(/);
  assert.match(runner, /ModelLoader\(\).load_from_file/);
  assert.match(runner, /y = model\(x\)/);
  for (const model of recipes) {
    assert.equal((await executeColabRecipe({}, { model, body: { testMode: true } })).status, 400);
  }
  assert.throws(() => buildRecipeScript('qwen3-tts', { audio: 'YQ==' }), /朗读文本/);
});

test('Python 内外层脚本均可编译，跨分钟和小时的 SRT 时间正确', () => {
  for (const { id } of recipes) {
    const script = buildRecipeScript(id, { file: 'YQ==', input: '你好"\n世界' });
    const check = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-X', 'utf8', '-c', `
import ast, sys
tree = ast.parse(sys.stdin.read())
compile(tree, "outer", "exec")
inner = next(n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str) and n.value.startswith("import base64"))
compile(inner, "inner", "exec")
exec(inner.split("main(json.load")[0])
assert 'model.transcribe(audio, word_timestamps=True,' in inner
assert transcribe.__defaults__ == (1, True)
assert 'condition_on_previous_text=False' in inner
for module in ('faster_whisper', 'qwen_tts', 'spandrel'):
    assert f'if importlib.util.find_spec("{module}") is None:' in inner
assert 'np.frombuffer(pcm' in inner and '"-ar", "16000"' in inner
assert stamp(61.125) == "00:01:01,125"
assert stamp(3600.5) == "01:00:00,500"
`], { input: script, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  }
});

test('仅分配阶段触发账号冷却，远端错误和残缺产物不会成功', async () => {
  const ctx = { store: { read: key => key === 'runtime-config' ? { cliPath: process.execPath } : { reuseSession: false } } };
  const execute = (code, stdout, stderr = '') => executeColabRecipe(ctx,
    { model: recipes[0], body: { audio: 'YQ==' } }, { run: async () => ({ code, stdout, stderr }) });
  for (const status of [429, 503]) {
    const detail = 'HTTP ' + status + ' while allocating T4';
    const result = await execute(1, '', detail);
    assert.equal(result.cooldownScope, 'account');
    assert.equal(result.retryable, true);
    assert.equal(result.retryAfterMs, 120000);
    assert.equal((await execute(1, '__PG_COLAB_STARTED__', detail)).status, 502);
  }
  for (const data of ['', '{}', '{', '{"audio_b64":"UklGR"}']) {
    assert.equal((await execute(0, '__PG_COLAB_RESULT__' + data)).status, 502);
  }
});

test('Whisper 接受显式解码选项', () => {
  const script = buildRecipeScript(recipes[0].id, { audio: 'YQ==', beam_size: 4, vad_filter: false });
  assert.ok(script.replaceAll(String.fromCharCode(92), '').includes('"options":{"beam_size":4,"vad_filter":false}'));
});

test('同账号 CPU 与 T4 并行，同类串行，后台 CLI 使用十分钟超时', async () => {
  const ctx = { store: { read: key => key === 'runtime-config' ? { cliPath: process.execPath } : { reuseSession: false } } };
  const gate = Promise.withResolvers();
  const starts = [];
  const run = async (_, args, timeout) => {
    starts.push([args.includes('--gpu'), args[args.indexOf('--timeout') + 1], timeout]);
    await gate.promise;
    return { code: 0, stdout: '' };
  };
  const start = model => executeColabRecipe(ctx, {
    model, body: { audio: 'YQ==', input: '你好', async: true },
  }, { run });
  const jobs = [start(recipes[0]), start(recipes[0]), start(recipes[1])];
  await new Promise(resolve => setImmediate(resolve));
  const concurrent = starts.slice();
  gate.resolve();
  await Promise.all(jobs);
  assert.deepEqual(concurrent.map(row => row[0]), [false, true]);
  assert.deepEqual(concurrent[0], [false, '600', 600000]);
  assert.equal(starts.length, 3);
});

test('Whisper 同步边界、异步轮询、重复取回、冷却和执行失败', async () => {
  const model = recipes[0].id;
  const gate = Promise.withResolvers();
  const success = { status: 200, body: { text: '你好', srt: '字幕' } };
  let run = () => success;
  const api = plugin({ webProvider: () => ({ accounts: () => [account], execute: () => run() }) });
  api.models = () => [{ id: model, accountId: account.id }];
  const submit = body => api.execute({}, { model, body });
  const poll = remote => api.execute({}, { task: true, remote });
  assert.equal((await poll('unknown')).status, 404);
  assert.deepEqual(await submit({ audio: 'A'.repeat(1500000) }), success);
  run = () => gate.promise;
  const pending = await submit({ file: 'data:audio/wav;base64,' + 'A'.repeat(1500004) });
  assert.ok(pending.remote);
  assert.deepEqual(pending, { status: 202, remote: pending.remote, keepAliveMs: 720_000, state: 'processing', body: { status: 'processing' } });
  assert.deepEqual(await poll(pending.remote), pending);
  gate.resolve(success);
  await new Promise(resolve => setImmediate(resolve));
  const done = { ...success, remote: pending.remote, state: 'succeeded' };
  assert.deepEqual(await poll(pending.remote), done);
  assert.deepEqual(await poll(pending.remote), done);
  for (const failure of [allocationFailure('503 GPU capacity'), { status: 502, body: { error: '推理失败' } }]) {
    run = () => failure;
    const { status, remote } = await submit({ async: true, audio: 'YQ==' });
    assert.equal(status, 202);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await poll(remote), { ...failure, remote, state: 'failed' });
  }
  run = () => { throw Error('CLI unavailable'); };
  const { remote } = await submit({ async: true, audio: 'YQ==' });
  await new Promise(resolve => setImmediate(resolve));
  const failed = await poll(remote);
  assert.equal(failed.status, 502);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.body.error, 'CLI unavailable');
});

test('原子模型声明 badge、offlineGuide 与 canTestWhenOffline', async () => {
  const rows = await spec.discoverModels({}, { ...account, accountInfo: gpuInfo(['T4']) });
  assert.deepEqual(rows.map(row => [row.id, row.badge, row.canTestWhenOffline]), [
    ['whisper-large-v3-turbo', 'CPU', true],
    ['qwen3-tts', 'T4', true],
    ['realesrgan-x2plus', 'T4', true],
  ]);
  const api = plugin({ webProvider: () => ({
    accounts: async () => [],
    models: async () => [],
  }) });
  const listed = await api.models({ store: { read: () => undefined } });
  assert.equal(listed.length, 3);
  for (const row of listed) {
    assert.equal(row.canTestWhenOffline, true);
    assert.ok(['CPU', 'T4'].includes(row.badge));
    assert.equal(row.computeTier, undefined);
    assert.equal(row.offline, true);
    assert.equal(row.offlineGuide.action, 'open_notebook');
    assert.ok(row.offlineGuide.label && row.offlineGuide.detail && row.offlineGuide.actionLabel);
  }
});

test('账号权益只返回通用 metrics 与 note', async () => {
  const info = await spec.readAccountInfo({
    webEval: async () => 'Colab Pro',
    webFetch: async () => ({
      ok: true, status: 200,
      text: () => JSON.stringify({ currentBalance: 12.5, consumptionRateHourly: 1.5, assignmentsCount: 1, eligibleGpus: ['T4'] }),
    }),
  }, account);
  assert.equal(info.computeUnits, undefined);
  assert.equal(info.unitsPerHour, undefined);
  assert.equal(info.runtimeCount, undefined);
  assert.equal(info.eligibleGpus, undefined);
  assert.deepEqual(info.metrics, [
    { key: 'computeUnits', label: '计算单元', value: 12.5, unit: 'CU' },
    { key: 'unitsPerHour', label: '消耗速率', value: 1.5, unit: 'CU/h' },
    { key: 'runtimeCount', label: '在线实例', value: 1, unit: '台' },
    { key: 'eligibleGpus', label: '可用算力', value: 'T4' },
  ]);
  assert.match(info.note, /计算单元 12\.5 CU/);
});

test('配置读取优先 ctx.config.get，并兼容旧 store', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pg-colab-cfg-'));
  const commands = [];
  const ctx = {
    dataDir,
    config: { get: () => ({ reuseSession: false, idleTimeoutSec: 60 }) },
    store: { read: key => {
      if (key === 'plugin-config/colab') return { reuseSession: true, idleTimeoutSec: 300 };
      if (key === 'runtime-config') return { cliPath: process.execPath };
    } },
  };
  await executeColabRecipe(ctx, { model: { id: 'whisper-large-v3-turbo', requiredTier: 'CPU' }, body: { audio: 'YQ==' } }, {
    run: async (_bin, args) => {
      commands.push(args);
      return { code: 0, stdout: '__PG_COLAB_RESULT__{"text":"hi","srt":"hi","segments":[{"start":0,"end":1}]}' };
    },
    scheduleCleanup: async () => {},
  });
  assert.deepEqual(commands.map(args => args[0]), ['run']);
  rmSync(dataDir, { recursive: true, force: true });
});

test('后台任务完成后未领取保留 72 小时，领取后回到半小时', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const api = plugin({ webProvider: () => ({ accounts: () => [] }) });
  const ctx = { store: { read: () => undefined } };
  const { remote } = await api.execute(ctx, { model: recipes[0].id, body: { async: true } });
  const poll = () => api.execute(ctx, { task: true, remote });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30 * 60_000);
  assert.equal((await poll()).status, 400);
  t.mock.timers.tick(30 * 60_000);
  assert.equal((await poll()).status, 404);
});

test('Whisper 完成后重建插件可凭原账号和任务读回，不保存输入、凭据或 CLI 日志', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-colab-bind-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = memoryStore();
  store.save('cli-bindings', { alice: { configPath: writeConfig(dir, 'alice.json') } });
  const ctx = { store };
  const req = { accountId: 'alice', runId: 'one', model: recipes[0].id, body: { async: true, audio: 'private-sample' } };
  let calls = 0;
  const create = () => {
    const api = plugin({ webProvider: () => ({
      accounts: () => [account],
      execute: () => {
        calls++;
        return { status: 200, body: { text: '你好', language: 'zh', segments: [], srt: '字幕', logs: 'private-log' } };
      },
    }) });
    api.models = () => [{ id: req.model, accountId: req.accountId }];
    return api;
  };
  const first = create();
  const { remote, keepAliveMs } = await first.execute(ctx, req);
  assert.ok(keepAliveMs > 600_000 && keepAliveMs <= 900_000);
  await new Promise(resolve => setImmediate(resolve));
  const restored = create();
  const poll = { task: 'one', runId: req.runId, accountId: req.accountId, remote };
  for (const override of [{ accountId: 'bob' }, { runId: 'other' }, { accountId: undefined }])
    assert.equal((await restored.execute(ctx, { ...poll, ...override })).status, 404);
  const result = await restored.execute(ctx, poll);
  assert.equal(result.state, 'succeeded');
  assert.equal(result.body.text, '你好');
  assert.equal(result.body.srt, '字幕');
  assert.deepEqual(await restored.execute(ctx, poll), result);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify([...store.rows]), /private-sample|private-log/);
});

test('Whisper 进程中断、执行失败和到期后均不重跑，不跨任务取回', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const { transcriptionJobs } = await import('./transcription-jobs.mjs');
  const rows = new Map();
  const ctx = { store: { read: k => structuredClone(rows.get(k)), save: (k,v) => rows.set(k, structuredClone(v)) } };
  const jobs = transcriptionJobs();
  const req = { accountId: 'account', runId: 'job' };
  let calls = 0;
  const pending = jobs.submit(ctx, req, () => { calls++; return new Promise(() => {}); });
  const failed = jobs.submit(ctx, { ...req, runId: 'job2' }, () => { calls++; throw Error('private-trace'); });
  await new Promise(resolve => setImmediate(resolve));
  const other = transcriptionJobs();
  const poll = () => other.poll(ctx, { ...req, remote: pending.remote });
  assert.equal(poll().body.code, 'COLAB_RUN_INTERRUPTED');
  assert.equal(poll().state, 'failed');
  assert.equal(other.poll(ctx, { ...req, runId: 'job2', remote: failed.remote }).body.code, 'COLAB_EXEC_FAILED');
  assert.doesNotMatch(JSON.stringify([...rows]), /private-trace/);
  t.mock.timers.tick(30 * 60_000 + 1);
  assert.equal(poll().body.code, 'COLAB_RESULT_MISSING');
  assert.equal(calls, 2);
});

test('转写登记失败时不得启动 CLI，完成存储失败时仍可从原进程取回', async () => {
  const { transcriptionJobs } = await import('./transcription-jobs.mjs');
  let blocked = true;
  let data;
  const ctx = { store: {
    read: () => structuredClone(data),
    save: (_key, value) => { if (blocked) throw Error('storage'); data = structuredClone(value); },
  } };
  const jobs = transcriptionJobs();
  let calls = 0;
  const run = () => { calls++; return { status: 200, body: { text: 'test' } }; };
  assert.throws(() => jobs.submit(ctx, {}, run), /storage/);
  blocked = false;
  const { remote } = jobs.submit(ctx, {}, run);
  blocked = true;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(jobs.poll(ctx, { remote }).body.recoveryUnavailable, true);
  assert.equal(jobs.poll(ctx, { remote }).body.text, 'test');
});

test('明确账号只使用该账号已绑定 CLI，未绑定不回落默认配置', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-colab-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.COLAB_CONFIG_PATH;
  delete process.env.COLAB_CONFIG_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.COLAB_CONFIG_PATH;
    else process.env.COLAB_CONFIG_PATH = previous;
  });
  const alice = writeConfig(dir, 'alice.json');
  const fallback = writeConfig(dir, 'default.json');
  const store = memoryStore();
  store.save('cli-bindings', { alice: { configPath: alice } });
  store.save('runtime-config', { cliPath: process.execPath, defaultConfigPath: fallback });
  const ctx = { store };
  assert.equal(resolveAccountConfigPath(ctx, 'alice'), alice);
  assert.equal(resolveAccountConfigPath(ctx, 'bob'), '');
  assert.equal(resolveAccountConfigPath(ctx), fallback);

  let ran = 0;
  const unbound = await executeColabRecipe(ctx, {
    accountId: 'bob', model: recipes[0], body: { audio: 'YQ==' },
  }, { run: async () => { ran++; return { code: 0, stdout: '' }; } });
  assert.equal(unbound.status, 403);
  assert.equal(unbound.body.code, 'CLI_ACCOUNT_UNBOUND');
  assert.match(unbound.body.error, /未执行/);
  assert.equal(ran, 0);

  const commands = [];
  const bound = await executeColabRecipe(ctx, {
    accountId: 'alice', model: recipes[0], body: { audio: 'YQ==' },
  }, {
    run: async (_bin, args) => {
      commands.push(args);
      return { code: 0, stdout: '__PG_COLAB_RESULT__{"text":"hi","srt":"hi","segments":[{"start":0,"end":1}]}' };
    },
    scheduleCleanup: async () => {},
  });
  assert.equal(bound.status, 200);
  assert.ok(commands.every(args => args[0] === '--config' && args[1] === alice));
});

test('清单只把已绑定且具备资格的账号列为执行账号，指定未绑定账号不改选', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-colab-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.COLAB_CONFIG_PATH;
  delete process.env.COLAB_CONFIG_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.COLAB_CONFIG_PATH;
    else process.env.COLAB_CONFIG_PATH = previous;
  });
  const store = memoryStore();
  store.save('runtime-config', { cliPath: process.execPath, defaultConfigPath: writeConfig(dir, 'default.json') });
  store.save('cli-bindings', { bob: { configPath: writeConfig(dir, 'bob.json') } });
  const accounts = [
    { id: 'alice', accountInfo: gpuInfo(['T4']) },
    { id: 'bob', accountInfo: gpuInfo(['T4']) },
    { id: 'cara', accountInfo: gpuInfo([]) },
  ];
  const api = plugin({ webProvider: () => ({
    accounts: async () => accounts,
    models: async (_ctx, args = {}) => recipes.map(model => {
      const ids = accounts
        .filter(acc => !args.accountId || acc.id === args.accountId)
        .filter(acc => model.requiredTier === 'CPU' || acc.accountInfo.metrics.some(item => item.key === 'eligibleGpus' && String(item.value).split(/\s*\/\s*/).includes('T4')))
        .map(acc => acc.id);
      return { ...model, accountId: ids[0], accountIds: ids, unavailableMessage: ids.length ? undefined : '当前账号无权运行该配方' };
    }),
    execute: async (_ctx, req) => ({ status: 200, body: { accountId: req.accountId } }),
  }) });
  const ctx = { store };
  const listed = await api.models(ctx);
  for (const row of listed) {
    assert.equal(row.accountId, 'bob');
    assert.deepEqual(row.accountIds, ['bob']);
    assert.equal(row.offline, false);
  }
  const unbound = await api.models(ctx, { accountId: 'alice' });
  assert.equal(unbound[0].accountId, undefined);
  assert.equal(unbound[0].offline, true);
  assert.equal(unbound[0].computePlan.action, 'bind_cli');
  assert.match(unbound[0].unavailableMessage, /尚未绑定/);
  const denied = await api.execute(ctx, { accountId: 'alice', model: recipes[0].id, body: { audio: 'YQ==' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'CLI_ACCOUNT_UNBOUND');
  const unqualified = await api.models(ctx, { accountId: 'cara' });
  assert.equal(unqualified.find(row => row.id === 'qwen3-tts').accountId, undefined);
  const ran = await api.execute(ctx, { model: recipes[1].id, body: { input: '你好', ref_audio: 'YQ==' } });
  assert.equal(ran.body.accountId, 'bob');
});

test('无账号 standalone 仍可使用默认 CLI 配置', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-colab-standalone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.COLAB_CONFIG_PATH;
  delete process.env.COLAB_CONFIG_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.COLAB_CONFIG_PATH;
    else process.env.COLAB_CONFIG_PATH = previous;
  });
  const fallback = writeConfig(dir, 'default.json');
  const store = memoryStore();
  store.save('runtime-config', { cliPath: process.execPath, defaultConfigPath: fallback });
  const api = plugin({ webProvider: () => ({ accounts: async () => [], models: async () => [] }) });
  const listed = await api.models({ store });
  assert.equal(listed[0].offline, false);
  const commands = [];
  const result = await executeColabRecipe({ store }, {
    model: recipes[0], body: { audio: 'YQ==' },
  }, {
    run: async (_bin, args) => {
      commands.push(args);
      return { code: 0, stdout: '__PG_COLAB_RESULT__{"text":"hi","srt":"hi","segments":[{"start":0,"end":1}]}' };
    },
    scheduleCleanup: async () => {},
  });
  assert.equal(result.status, 200);
  assert.ok(commands.every(args => args[0] === '--config' && args[1] === fallback));
});

test('未领取结果 72 小时内可取回，领取后半小时到期，查询不延期', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 5_000 });
  const { transcriptionJobs } = await import('./transcription-jobs.mjs');
  const store = memoryStore();
  const ctx = { store };
  const jobs = transcriptionJobs();
  const req = { accountId: 'alice', runId: 'keep' };
  const pending = jobs.submit(ctx, req, () => ({ status: 200, body: { text: '字幕', srt: '1', segments: [{ start: 0, end: 1, text: '字幕' }] } }));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(71 * 60 * 60_000);
  const restored = transcriptionJobs();
  const first = restored.poll(ctx, { ...req, remote: pending.remote });
  assert.equal(first.state, 'succeeded');
  t.mock.timers.tick(20 * 60_000);
  assert.equal(restored.poll(ctx, { ...req, remote: pending.remote }).state, 'succeeded');
  t.mock.timers.tick(10 * 60_000 + 1);
  assert.equal(restored.poll(ctx, { ...req, remote: pending.remote }).body.code, 'COLAB_RESULT_MISSING');

  const late = jobs.submit(ctx, { ...req, runId: 'late' }, () => ({ status: 200, body: { text: '晚', srt: '1', segments: [{ start: 0, end: 1, text: '晚' }] } }));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(72 * 60 * 60_000 + 1);
  assert.equal(transcriptionJobs().poll(ctx, { accountId: 'alice', runId: 'late', remote: late.remote }).body.code, 'COLAB_RESULT_MISSING');
});

test('达到上限时先清理已领取结果，未领取超限与存储损坏都明确失败', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 9_000 });
  const { transcriptionJobs } = await import('./transcription-jobs.mjs');
  const store = memoryStore();
  const ctx = { store };
  const jobs = transcriptionJobs();
  const remotes = [];
  for (let i = 0; i < 128; i++) {
    remotes.push(jobs.submit(ctx, { accountId: 'alice', runId: 'r' + i }, () => ({ status: 200, body: { text: 't', srt: 's', segments: [] } })).remote);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.read('transcription-jobs-v1').filter(job => job.state === 'succeeded').length, 128);
  jobs.poll(ctx, { accountId: 'alice', runId: 'r0', remote: remotes[0] });
  const extra = jobs.submit(ctx, { accountId: 'alice', runId: 'extra' }, () => ({ status: 200, body: { text: 'n', srt: 's', segments: [] } }));
  assert.equal(extra.status, 202);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transcriptionJobs().poll(ctx, { accountId: 'alice', runId: 'r0', remote: remotes[0] }).body.code, 'COLAB_RESULT_MISSING');
  const blocked = jobs.submit(ctx, { accountId: 'alice', runId: 'full' }, () => ({ status: 200, body: { text: 'x' } }));
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /128/);

  store.save('transcription-jobs-v1', { broken: true });
  const corrupt = transcriptionJobs().poll(ctx, { accountId: 'alice', runId: 'full', remote: extra.remote });
  assert.equal(corrupt.body.code, 'COLAB_STORE_FAILED');
});
