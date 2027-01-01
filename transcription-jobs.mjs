import { randomUUID } from 'node:crypto';

const key = 'transcription-jobs-v1';
const lifetime = 30 * 60_000;
const missing = () => ({ status: 404, body: { error: '任务不存在或已过期' } });

// 同步读写宿主的插件私有存储。一个插件实例内更新期间不跨越 await。
function readJobs(store) {
  const stored = store.read(key) ?? [];
  if (!Array.isArray(stored)) throw Error('转写任务记录损坏');
  const jobs = stored.filter(job => job.expires > Date.now());
  if (jobs.length !== stored.length) store.save(key, jobs);
  return jobs;
}

function unavailable(remote, code, error) {
  // HTTP 200 代表查询完成，failed 使宿主能保存终态，避免无限轮询。
  return { status: 200, remote, state: 'failed', body: { status: 'failed', code, error } };
}

function snapshot(result) {
  if (result.status !== 200) return { state: 'failed' };
  const { text, language, srt, segments } = result.body;
  // 不写入原始音频、请求参数、CLI 日志或上游错误。
  const cues = segments?.map(({ start, end, text, words }) => ({
    start, end, text, words: words?.map(({ start, end, word }) => ({ start, end, word })),
  }));
  return { state: 'succeeded', body: { text, language, srt, segments: cues } };
}

export function transcriptionJobs() {
  const live = new Map();

  function submit(ctx, req, execute) {
    const store = typeof ctx.store?.save === 'function' ? ctx.store : null;
    const remote = randomUUID();
    const owner = { account: req.accountId ?? null, run: req.runId ?? null };
    const pending = { status: 202, remote, state: 'processing', body: { status: 'processing' }, keepAliveMs: 720_000 };
    if (store) {
      const jobs = readJobs(store);
      if (jobs.length >= 128) return { status: 429, body: { error: '近期转写任务过多，请稍后再试' } };
      // 先登记，再启动一次 CLI。任何存储错误都不得引起二次启动。
      store.save(key, [...jobs, { remote, ...owner, expires: Date.now() + lifetime, state: 'processing' }]);
    }
    live.set(remote, { ...owner, result: pending });
    new Promise(resolve => setImmediate(resolve)).then(execute).catch(error => ({
      status: 502, body: { code: 'COLAB_EXEC_FAILED', error: error?.message || String(error) },
    })).then(result => {
      result ??= { status: 502, body: { error: '缺少转写结果' } };
      const done = { ...result, remote, state: result.status === 200 ? 'succeeded' : 'failed' };
      live.set(remote, { ...owner, result: done });
      if (store) {
        try {
          const jobs = readJobs(store);
          const job = jobs.find(item => item.remote === remote);
          if (job) {
            Object.assign(job, snapshot(result), { expires: Date.now() + lifetime });
            if (Buffer.byteLength(JSON.stringify(jobs)) > 8 * 1024 * 1024) {
              delete job.body;
              job.state = 'uncached';
              done.body = { ...done.body, recoveryUnavailable: true };
            }
            store.save(key, jobs);
          }
        } catch {
          done.body = { ...done.body, recoveryUnavailable: true };
        }
      }
      setTimeout(() => {
        live.delete(remote);
        if (store) {
          try { readJobs(store); } catch { /* 下次读写时清理 */ }
        }
      }, lifetime).unref();
    });
    return pending;
  }

  function poll(ctx, req) {
    const { remote } = req;
    const job = live.get(remote) ?? (ctx.store?.save && readJobs(ctx.store).find(item => item.remote === remote));
    if (!job) return req.runId
      ? unavailable(remote, 'COLAB_RESULT_MISSING', '原转写记录不存在或已过期，请核对上游状态，未自动重跑。')
      : missing();
    if (job.account !== (req.accountId ?? null) || job.run !== (req.runId ?? null)) return missing();
    if (job.result) {
      if (req.runId && job.result.state === 'failed')
        return unavailable(remote, 'COLAB_EXEC_FAILED', '转写执行失败，请检查 Colab 会话。');
      return job.result;
    }
    if (job.state === 'succeeded') return { status: 200, remote, state: job.state, body: job.body };
    if (job.state === 'failed') return unavailable(remote, 'COLAB_EXEC_FAILED', '上一次转写执行失败。');
    if (job.state === 'uncached') return unavailable(remote, 'COLAB_RESULT_UNCACHED', '结果超过缓存容量，无法从本机恢复。');
    return unavailable(remote, 'COLAB_RUN_INTERRUPTED', '转写进程已中断，无法重新连接。请核对 Colab 会话，未自动重跑。');
  }
  return { submit, poll };
}
