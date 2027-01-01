import { randomUUID } from 'node:crypto';

const key = 'transcription-jobs-v1';
const claimedLifetime = 30 * 60_000;
const unclaimedLifetime = 72 * 60 * 60_000;
const maxJobs = 128;
const maxBytes = 8 * 1024 * 1024;
const missing = () => ({ status: 404, body: { error: '任务不存在或已过期' } });

function storeError(runId, error) {
  const message = error?.message === '转写任务记录损坏'
    ? '转写任务记录损坏，无法读取本机结果。'
    : '本机转写记录读写失败，未自动重跑。';
  return runId
    ? { status: 200, state: 'failed', body: { status: 'failed', code: 'COLAB_STORE_FAILED', error: message } }
    : { status: 503, body: { code: 'COLAB_STORE_FAILED', error: message } };
}

function evictClaimed(jobs) {
  return jobs.filter(job => !job.claimed);
}

// 同步读写宿主的插件私有存储。一个插件实例内更新期间不跨越 await。
function readJobs(store) {
  const stored = store.read(key) ?? [];
  if (!Array.isArray(stored)) throw Error('转写任务记录损坏');
  const jobs = stored.filter(job => job.expires > Date.now());
  if (jobs.length !== stored.length) store.save(key, jobs);
  return jobs;
}

function prepareCapacity(store) {
  const jobs = readJobs(store);
  if (jobs.length < maxJobs) return jobs;
  const kept = evictClaimed(jobs);
  if (kept.length !== jobs.length) store.save(key, kept);
  return kept;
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

function expired(job) {
  return !job || !(job.expires > Date.now());
}

export function transcriptionJobs() {
  const live = new Map();

  function dropLive(remote) {
    live.delete(remote);
  }

  function persist(store, jobs) {
    store.save(key, jobs);
  }

  function claim(ctx, job, remote) {
    if (job.claimed) return;
    const claimedAt = Date.now();
    const expires = claimedAt + claimedLifetime;
    job.claimed = true;
    job.claimedAt = claimedAt;
    job.expires = expires;
    const current = live.get(remote);
    if (current) Object.assign(current, { claimed: true, claimedAt, expires });
    const store = typeof ctx.store?.save === 'function' ? ctx.store : null;
    if (!store) return;
    try {
      const jobs = readJobs(store);
      const stored = jobs.find(item => item.remote === remote);
      if (stored) {
        Object.assign(stored, { claimed: true, claimedAt, expires });
        persist(store, jobs);
      }
    } catch { /* 领取写回失败时仍返回本次结果，未领取窗口继续有效 */ }
  }

  function submit(ctx, req, execute) {
    const store = typeof ctx.store?.save === 'function' ? ctx.store : null;
    const remote = randomUUID();
    const owner = { account: req.accountId ?? null, run: req.runId ?? null };
    const pending = { status: 202, remote, state: 'processing', body: { status: 'processing' }, keepAliveMs: 720_000 };
    const expires = Date.now() + unclaimedLifetime;
    if (store) {
      let jobs;
      try {
        jobs = prepareCapacity(store);
      } catch (error) {
        throw Error(error?.message === '转写任务记录损坏' ? error.message : '转写任务登记失败：本机存储异常');
      }
      if (jobs.length >= maxJobs) {
        return { status: 429, body: { error: '未领取的转写结果仍在保留期内且已达 128 项上限，请先取回或等待过期后再试' } };
      }
      // 先登记，再启动一次 CLI。任何存储错误都不得引起二次启动。
      store.save(key, [...jobs, { remote, ...owner, expires, claimed: false, state: 'processing' }]);
    }
    live.set(remote, { ...owner, result: pending, claimed: false, expires });
    new Promise(resolve => setImmediate(resolve)).then(execute).catch(error => ({
      status: 502, body: { code: 'COLAB_EXEC_FAILED', error: error?.message || String(error) },
    })).then(result => {
      result ??= { status: 502, body: { error: '缺少转写结果' } };
      const done = { ...result, remote, state: result.status === 200 ? 'succeeded' : 'failed' };
      const doneExpires = Date.now() + unclaimedLifetime;
      live.set(remote, { ...owner, result: done, claimed: false, expires: doneExpires });
      if (store) {
        try {
          const jobs = readJobs(store);
          const job = jobs.find(item => item.remote === remote);
          if (job) {
            Object.assign(job, snapshot(result), { expires: doneExpires, claimed: false });
            if (Buffer.byteLength(JSON.stringify(jobs)) > maxBytes) {
              const reduced = jobs.filter(item => item.remote === remote || !item.claimed);
              if (reduced.length !== jobs.length) {
                jobs.length = 0;
                jobs.push(...reduced);
              }
            }
            const current = jobs.find(item => item.remote === remote) || job;
            if (Buffer.byteLength(JSON.stringify(jobs)) > maxBytes) {
              delete current.body;
              current.state = 'uncached';
              done.body = { ...done.body, recoveryUnavailable: true, recoveryReason: 'cache_limit' };
            }
            persist(store, jobs);
          }
        } catch {
          done.body = { ...done.body, recoveryUnavailable: true, recoveryReason: 'store_failed' };
        }
      }
      setTimeout(() => {
        const current = live.get(remote);
        if (expired(current)) dropLive(remote);
        if (store) {
          try { readJobs(store); } catch { /* 下次读写时清理 */ }
        }
      }, unclaimedLifetime).unref();
    });
    return pending;
  }

  function poll(ctx, req) {
    const { remote } = req;
    let job = live.get(remote);
    if (expired(job)) {
      dropLive(remote);
      job = null;
    }
    if (!job && ctx.store?.save) {
      try {
        job = readJobs(ctx.store).find(item => item.remote === remote);
      } catch (error) {
        return storeError(req.runId, error);
      }
    }
    if (!job) return req.runId
      ? unavailable(remote, 'COLAB_RESULT_MISSING', '原转写记录不存在或已过期，请核对上游状态，未自动重跑。')
      : missing();
    if (job.account !== (req.accountId ?? null) || job.run !== (req.runId ?? null)) return missing();
    const finish = (result) => {
      claim(ctx, job, remote);
      return result;
    };
    if (job.result) {
      if (job.result.state === 'processing') return job.result;
      if (req.runId && job.result.state === 'failed')
        return finish(unavailable(remote, 'COLAB_EXEC_FAILED', '转写执行失败，请检查 Colab 会话。'));
      return finish(job.result);
    }
    if (job.state === 'succeeded') return finish({ status: 200, remote, state: job.state, body: job.body });
    if (job.state === 'failed') return finish(unavailable(remote, 'COLAB_EXEC_FAILED', '上一次转写执行失败。'));
    if (job.state === 'uncached') return finish(unavailable(remote, 'COLAB_RESULT_UNCACHED', '结果超过缓存容量，无法从本机恢复。'));
    return finish(unavailable(remote, 'COLAB_RUN_INTERRUPTED', '转写进程已中断，无法重新连接。请核对 Colab 会话，未自动重跑。'));
  }
  return { submit, poll };
}
