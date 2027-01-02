import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { spawn, execFileSync } from 'node:child_process';

/**
 * Google Colab 隔离 CLI 执行器（插件私有模块，宿主零耦合、零硬编码）。
 *
 * 配置发现优先级：
 * 1. 插件隔离存储 runtime-config（用户显式填写的 cliPath / defaultConfigPath）
 * 2. 环境变量 COLAB_CLI_PATH / COLAB_CONFIG_PATH
 * 3. 相对仓库 .venv 中的 colab 可执行文件
 * 4. Windows 常见 Python 用户目录 Scripts/colab.exe 与系统 PATH（where colab / which colab）
 *
 * CLI 配置文件：有 accountId 时只使用该账号 cli-bindings 中仍存在的路径；
 * 未绑定不得回落到默认配置或其他账号。无 accountId 的 standalone 才使用默认配置。
 */
function findWindowsPythonColabCandidates() {
  if (process.platform !== 'win32') return [];
  const home = os.homedir();
  const roots = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python') : '',
    path.join(home, 'AppData', 'Local', 'Programs', 'Python'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'Python') : '',
    path.join(home, 'AppData', 'Roaming', 'Python'),
  ].filter(Boolean);

  const seenRoots = new Set();
  const found = [];
  for (const root of roots) {
    const normRoot = path.resolve(root).toLowerCase();
    if (seenRoots.has(normRoot)) continue;
    seenRoots.add(normRoot);
    try {
      if (!fs.existsSync(root)) continue;
      const entries = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^Python/i.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const name of entries) {
        found.push(path.join(root, name, 'Scripts', 'colab.exe'));
      }
    } catch {}
  }
  return found;
}

function findColabOnPath() {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['colab'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function resolveColabCli(ctx) {
  const cfg = ctx?.store?.read?.('runtime-config') || {};
  const pluginDir = ctx?.pluginDir || '';
  const candidates = [
    cfg.cliPath,
    process.env.COLAB_CLI_PATH,
    pluginDir ? path.resolve(pluginDir, '../../.venv/Scripts/colab.exe') : '',
    pluginDir ? path.resolve(pluginDir, '../../.venv/bin/colab') : '',
    ...findWindowsPythonColabCandidates(),
    ...findColabOnPath(),
  ].filter((v) => typeof v === 'string' && v.trim());

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return path.resolve(c);
    } catch {}
  }
  return '';
}

export function resolveAccountConfigPath(ctx, accountId) {
  if (accountId) {
    const bindings = ctx?.store?.read?.('cli-bindings') || {};
    const bound = bindings[accountId]?.configPath;
    if (typeof bound === 'string' && bound.trim() && fs.existsSync(bound)) {
      return path.resolve(bound);
    }
    return '';
  }
  const cfg = ctx?.store?.read?.('runtime-config') || {};
  const envCfg = process.env.COLAB_CONFIG_PATH || cfg.defaultConfigPath || '';
  if (typeof envCfg === 'string' && envCfg.trim() && fs.existsSync(envCfg)) {
    return path.resolve(envCfg);
  }
  return '';
}

export function runColabCommand(bin, args, timeoutMs = 150000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(Error('Colab CLI 执行超时'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function stripDataUrl(raw) {
  const s = String(raw || '').trim();
  const m = /^data:[^;]+;base64,(.+)$/i.exec(s);
  return m ? m[1] : s;
}

function hasText(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function extractPromptText(body = {}) {
  if (hasText(body.prompt)) return body.prompt.trim();
  if (hasText(body.input)) return body.input.trim();
  const lastContent = body?.messages?.at?.(-1)?.content;
  if (hasText(lastContent)) return lastContent.trim();
  return '';
}

const inference = String.raw`import base64
import importlib.util
import io
import json
import subprocess
import sys


def install(*packages):
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", *packages], check=True)


def stamp(t):
    seconds, ms = divmod(round(t * 1000), 1000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours:02}:{minutes:02}:{seconds:02},{ms:03}"


def transcribe(media, beam_size=1, vad_filter=True):
    import numpy as np
    pcm = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "pipe",
         "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"],
        input=media, stdout=subprocess.PIPE, check=True).stdout
    audio = np.frombuffer(pcm, dtype="<f4").copy()
    if not audio.size or not np.isfinite(audio).all():
        raise ValueError("无效音频")
    if importlib.util.find_spec("faster_whisper") is None:
        install("faster-whisper>=1.1.0,<2")
    from faster_whisper import WhisperModel
    model = WhisperModel("large-v3-turbo", device="cpu", compute_type="int8")
    # NumPy input skips faster-whisper's incompatible av.open(metadata_errors=...) call.
    stream, info = model.transcribe(audio, word_timestamps=True, beam_size=beam_size,
                                    vad_filter=vad_filter, condition_on_previous_text=False)
    segments, cues = [], []
    for seg in stream:
        if not seg.text.strip():
            continue
        words = [{"word": w.word, "start": w.start, "end": w.end} for w in seg.words or []]
        segments.append(dict(start=seg.start, end=seg.end, text=seg.text, words=words))
        cues.append(f"{len(segments)}\n{stamp(seg.start)} --> {stamp(seg.end)}\n{seg.text.strip()}\n")
    if not segments:
        raise ValueError("未识别到语音")
    return dict(text="".join(s["text"] for s in segments).strip(), language=info.language,
                segments=segments, srt="\n".join(cues))


def synthesize(media, text, transcript):
    if importlib.util.find_spec("qwen_tts") is None:
        install("qwen-tts", "soundfile")
    import numpy as np
    import soundfile as sf
    import torch
    from qwen_tts import Qwen3TTSModel
    if media:
        ref, rate = sf.read(io.BytesIO(media), dtype="float32", always_2d=True)
        ref = ref.mean(axis=1)
        if not ref.size or not np.isfinite(ref).all() or np.max(np.abs(ref)) < 1e-4:
            raise ValueError("参考音频为空、静音或损坏")
    model = Qwen3TTSModel.from_pretrained(
        ("Qwen/Qwen3-TTS-12Hz-0.6B-Base" if media else "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice"),
        device_map="cuda:0",
        dtype=torch.float32, attn_implementation="sdpa")
    with torch.inference_mode():
        if media:
            wavs, sr = model.generate_voice_clone(
                text=text, language="Auto", ref_audio=(ref, rate),
                ref_text=transcript or None, x_vector_only_mode=not transcript)
        else:
            wavs, sr = model.generate_custom_voice(text=text, language="Auto", speaker="Vivian")
    wav = np.asarray(wavs[0]).reshape(-1)
    if not wav.size or not np.isfinite(wav).all() or np.max(np.abs(wav)) < 1e-4:
        raise RuntimeError("Qwen3-TTS 未生成有效语音")
    if media and sr == rate and np.array_equal(wav, ref):
        raise RuntimeError("输出与参考音频相同")
    buf = io.BytesIO()
    sf.write(buf, wav, sr, format="WAV", subtype="PCM_16")
    return dict(audio_b64=base64.b64encode(buf.getvalue()).decode("ascii"), mime="audio/wav")


def upscale(media):
    if importlib.util.find_spec("spandrel") is None:
        install("spandrel>=0.4,<1")
    import hashlib
    import pathlib
    import urllib.request
    import numpy as np
    import torch
    from PIL import Image
    from spandrel import ModelLoader
    image = Image.open(io.BytesIO(media)).convert("RGB")
    weights = pathlib.Path("/content/RealESRGAN_x2plus.pth")
    digest = "49fafd45f8fd7aa8d31ab2a22d14d91b536c34494a5cfe31eb5d89c2fa266abb"
    if not weights.exists() or hashlib.sha256(weights.read_bytes()).hexdigest() != digest:
        urllib.request.urlretrieve(
            "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.1/RealESRGAN_x2plus.pth", weights)
    if hashlib.sha256(weights.read_bytes()).hexdigest() != digest:
        raise RuntimeError("RealESRGAN 权重校验失败")
    model = ModelLoader().load_from_file(str(weights)).eval().cuda().half()
    x = torch.from_numpy(np.array(image)).permute(2, 0, 1).unsqueeze(0).cuda().half() / 255
    with torch.inference_mode():
        y = model(x)
        if tuple(y.shape) != (1, 3, image.height * 2, image.width * 2) or not torch.isfinite(y).all():
            raise RuntimeError("RealESRGAN 超分结果异常")
        pixels = y[0].permute(1, 2, 0).clamp(0, 1).mul(255).round().byte().cpu().numpy()
    buf = io.BytesIO()
    Image.fromarray(pixels).save(buf, format="PNG")
    return dict(image_b64=base64.b64encode(buf.getvalue()).decode("ascii"), mime="image/png")


def main(request):
    media = base64.b64decode(request["media"], validate=True)
    if request["id"] == "whisper-large-v3-turbo":
        result = transcribe(media, **request["options"])
    elif request["id"] == "qwen3-tts":
        result = synthesize(media, request["text"], request["transcript"])
    elif request["id"] == "realesrgan-x2plus":
        result = upscale(media)
    else:
        raise ValueError("未知配方")
    print("__PG_COLAB_RESULT__" + json.dumps(result, allow_nan=False))
`;

export function asyncTranscription(id, body = {}) {
  if (id !== 'whisper-large-v3-turbo') return false;
  const audio = body.ref_audio ?? body.reference_audio ?? body.audio ?? body.file;
  return body.async === true || Buffer.byteLength(stripDataUrl(audio)) > 1_500_000;
}

export function buildRecipeScript(id, body = {}) {
  if (!['whisper-large-v3-turbo', 'qwen3-tts', 'realesrgan-x2plus'].includes(id)) throw Error('未知配方');
  const image = id === 'realesrgan-x2plus';
  const raw = image ? body.image || body.images?.[0] : body.ref_audio ?? body.reference_audio ?? body.audio;
  const media = stripDataUrl(raw ?? body.file);
  if ((!media && (id !== 'qwen3-tts' || raw != null || body.file != null)) ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(media) || media.length % 4 !== 0) {
    throw Error(image ? '请提供 Base64 图片' : '请提供 Base64 音频');
  }
  const text = extractPromptText(body);
  if (id === 'qwen3-tts' && !text) throw Error('请提供朗读文本');
  if (!media && hasText(body.ref_text)) throw Error('参考原文需要对应的参考音频');
  const transcript = hasText(body.ref_text) ? body.ref_text.trim() : '';
  const options = {};
  if (id === 'whisper-large-v3-turbo') {
    if (body.beam_size !== undefined) {
      if (!Number.isSafeInteger(body.beam_size) || body.beam_size < 1) throw Error('beam_size 必须为正整数');
      options.beam_size = body.beam_size;
    }
    if (body.vad_filter !== undefined) {
      if (typeof body.vad_filter !== 'boolean') throw Error('vad_filter 必须为布尔值');
      options.vad_filter = body.vad_filter;
    }
  }
  const request = JSON.stringify({ id, media, text, transcript, options });
  // 在独立进程加载依赖，复用会话时不保留模型或占用显存。
  return `import subprocess, sys
print("__PG_COLAB_STARTED__", flush=True)
job = subprocess.run([sys.executable, "-c", ${JSON.stringify(inference + '\nmain(json.load(sys.stdin))')}],
               input=${JSON.stringify(request)}.encode("utf-8"), stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
output = job.stdout.decode("utf-8", errors="replace")
if job.returncode:
    raise RuntimeError(output[-1500:] or f"推理进程退出 {job.returncode}")
lines = [line for line in output.splitlines() if line.startswith("__PG_COLAB_RESULT__")]
if len(lines) != 1:
    raise RuntimeError("推理进程缺少唯一结果")
print(lines[0])
`;
}

// CLI 0.8.1 的 status 只列出具备本地名称和可检查空闲状态的会话。
function idleSessionNames(output, accelerator) {
  return output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).flatMap(line => {
    const row = /^\s*\[([\w.-]+)\]\s+\S+\s*\|\s*Hardware:\s*(CPU|T4)\s*\|.*\|\s*Status:\s*IDLE\s*$/i.exec(line);
    return row && row[2].toUpperCase() === accelerator ? [row[1]] : [];
  });
}

const managedSessionName = /^pg-[a-f0-9-]{36}$/;
const idleTicketName = /^idle-[a-f0-9-]{36}$/;

function claimIdleSession(directory, name) {
  try {
    const sessionDir = path.join(directory, name);
    const ticket = fs.readdirSync(sessionDir).find(file => idleTicketName.test(file));
    if (!ticket) return false;
    fs.unlinkSync(path.join(sessionDir, ticket));
    return true;
  } catch {
    return false;
  }
}

// 宿主会在空闲时回收插件进程，独立的限时清理进程只持有会话名和一次性的票据。
const cleanupScript = `
import os, subprocess, sys, time
ticket, seconds, *command = sys.argv[1:]
deadline = time.monotonic() + float(seconds)
while (remaining := deadline - time.monotonic()) > 0:
    if not os.path.isfile(ticket):
        sys.exit(0)
    time.sleep(min(remaining, 3))
try:
    os.unlink(ticket)
except FileNotFoundError:
    sys.exit(0)
for attempt in range(3):
    try:
        if subprocess.run(command, timeout=20).returncode == 0:
            break
    except subprocess.TimeoutExpired:
        pass
    time.sleep(5)
try:
    os.rmdir(os.path.dirname(ticket))
except OSError:
    pass
`;

async function scheduleSessionCleanup(cliBin, args, directory, name, seconds) {
  const sessionDir = path.join(directory, name);
  fs.mkdirSync(sessionDir, { recursive: true });
  const ticket = path.join(sessionDir, 'idle-' + randomUUID());
  fs.writeFileSync(ticket, '', { flag: 'wx' });
  try {
    await new Promise((resolve, reject) => {
      const watcher = spawn(cliPython(cliBin), ['-c', cleanupScript, ticket, String(seconds), cliBin, ...args],
        { detached: true, windowsHide: true, stdio: 'ignore' });
      watcher.once('error', reject);
      watcher.once('spawn', () => {
        watcher.unref();
        resolve();
      });
    });
  } catch (error) {
    fs.unlinkSync(ticket);
    throw error;
  }
}

function cliPython(cliBin) {
  const dir = path.dirname(fs.realpathSync(cliBin));
  const candidates = process.platform === 'win32'
    ? [path.join(dir, 'python.exe'), path.resolve(dir, '../python.exe')]
    : [path.join(dir, 'python3'), path.join(dir, 'python')];
  return candidates.find((file) => fs.existsSync(file)) || (process.platform === 'win32' ? 'python' : 'python3');
}

export function classifyCliFailure(detail) {
  if (/captcha|auth(?:entication)? challenge|security challenge|security checkpoint|verification required|verify (?:your|it)|risk[_ -]?control|身份验证|风控/i.test(detail)) {
    return 'verification';
  }
  if (/\b401\b|unauthenticated|unauthorized|not (?:logged in|authenticated)|invalid_grant|(?:expired|invalid|revoked) (?:credentials?|token)|(?:token|credentials?).*(?:expired|revoked)|colab auth login|login required/i.test(detail)) {
    return 'expired';
  }
  if (/\b403\b/.test(detail) && !/quota|capacity|resource_exhausted|配额/i.test(detail)) return 'verification';
  return null;
}

export function allocationFailure(detail) {
  if (classifyCliFailure(detail)) return null;
  if (!/(?:\b(?:429|503)\b[^\n]*(?:allocat|capacity|limit|gpu|t4)|(?:allocat|capacity|limit|gpu|t4)[^\n]*\b(?:429|503)\b)/i.test(detail)) return null;
  return { status: 429, retryable: true, cooldownScope: 'account', retryAfterMs: 120000,
    body: { code: 'RATE_LIMITED', retryable: true, error: 'Colab 当前账号暂无法分配算力（503/限流），将自动切换其他可用账号' } };
}

const accountLocks = new Map();

async function withAccountLock(key, fn) {
  const prev = accountLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((r) => {
    release = r;
  });
  const queued = prev.then(() => next);
  accountLocks.set(key, queued);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (accountLocks.get(key) === queued) accountLocks.delete(key);
  }
}

export async function executeColabRecipe(ctx, { accountId, model, body }, {
  run = runColabCommand, scheduleCleanup = scheduleSessionCleanup,
} = {}) {
  let scriptSource;
  try {
    scriptSource = buildRecipeScript(model?.id, body || {});
  } catch (err) {
    return { status: 400, body: { code: 'INVALID_INPUT', error: err.message } };
  }
  const asConfig = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
  const cfg = asConfig(ctx.config?.get?.())
    || asConfig(ctx.store?.read?.('plugin-config/colab'))
    || asConfig(ctx.store?.read?.('ext-config/colab'))
    || {};
  const reuseSession = cfg.reuseSession ?? true;
  const idleTimeoutSec = cfg.idleTimeoutSec ?? 300;
  const idleDirectory = path.join(ctx.dataDir || path.join(os.tmpdir(), 'prismgate-colab'), 'idle-sessions');
  const cliBin = resolveColabCli(ctx);
  if (!cliBin) {
    return {
      status: 501,
      body: {
        code: 'CLI_NOT_FOUND',
        error:
          '未检测到本机 Google Colab CLI（colab）。请先在插件详情页一键安装，或在终端运行 pip install google-colab-cli 后重试。',
      },
    };
  }
  const configPath = resolveAccountConfigPath(ctx, accountId);
  if (accountId && !configPath) {
    return {
      status: 403,
      body: {
        code: 'CLI_ACCOUNT_UNBOUND',
        error: '该账号尚未绑定有效的 Google Colab CLI 配置，未执行。请先为该账号绑定 CLI，不会改用其他账号或默认配置。',
      },
    };
  }

  const accelerator = model.requiredTier === 'T4' ? 'T4' : 'CPU';
  return withAccountLock(`${accountId || configPath || 'default-cli'}:${accelerator}`, async () => {
    const leaseId = 'pg-' + randomUUID();
    const leases = ctx?.store?.read?.('cli-leases') || {};
    leases[leaseId] = {
      accountId: accountId || (configPath ? 'bound' : 'default-cli'),
      modelId: model.id,
      accelerator,
      createdAt: Date.now(),
      state: 'running',
    };
    ctx?.store?.save?.('cli-leases', leases);
    const tmpFile = path.join(os.tmpdir(), `prismgate-colab-${leaseId}.py`);
    try {
      fs.writeFileSync(tmpFile, scriptSource, 'utf8');
      const background = asyncTranscription(model.id, body);
      const timeoutSec = background ? 600 : Math.max(60, Math.min(1200, Number(model.timeoutSeconds || 180)));
      const configArgs = configPath ? ['--config', configPath] : [];
      const gpuArgs = accelerator !== 'CPU' ? ['--gpu', accelerator] : [];
      const timeoutArgs = ['--timeout', String(timeoutSec)];
      const timeoutMs = background ? 600_000 : (timeoutSec + 20) * 1000;
      const stopArgs = name => [...configArgs, 'stop', '-s', name];
      let res;
      let allocated = false;
      let managedName;
      try {
        if (reuseSession) {
          const status = await run(cliBin, [...configArgs, 'status'], 20000).catch(() => null);
          const names = status?.code === 0 ? idleSessionNames(status.stdout, accelerator) : [];
          const name = names.find(name => managedSessionName.test(name)
            ? claimIdleSession(idleDirectory, name)
            : false) || names.find(name => !managedSessionName.test(name));
          if (name) {
            if (managedSessionName.test(name)) managedName = name;
            res = await run(cliBin, [...configArgs, 'exec', '-s', name, '-f', tmpFile, ...timeoutArgs], timeoutMs);
          }
        }
        if (!res) {
          allocated = true;
          if (reuseSession) managedName = leaseId;
          const args = [...configArgs, 'run', ...gpuArgs, '--session', leaseId, ...timeoutArgs,
            ...(managedName ? ['--keep'] : []), tmpFile];
          res = await run(cliBin, args, timeoutMs);
        }
      } catch (err) {
        if (managedName || allocated) await run(cliBin, stopArgs(managedName || leaseId), 20000).catch(() => null);
        return { status: 504, body: { code: 'COLAB_EXEC_TIMEOUT', error: err.message } };
      }
      if (managedName) {
        if (res.code === 0) {
          try {
            await scheduleCleanup(cliBin, stopArgs(managedName), idleDirectory, managedName, idleTimeoutSec);
          } catch {
            await run(cliBin, stopArgs(managedName), 20000).catch(() => null);
          }
        } else {
          await run(cliBin, stopArgs(managedName), 20000).catch(() => null);
        }
      }
      if (res.code !== 0) {
        const detail = [res.stderr, res.stdout].filter(Boolean).map(s => s.slice(-600)).join('\n');
        const started = res.stdout?.includes('__PG_COLAB_STARTED__');
        const failure = !started && classifyCliFailure(detail);
        if (failure) {
          const expired = failure === 'expired';
          return {
            status: expired ? 401 : 403,
            markSessionFailure: failure,
            body: {
              code: expired ? 'CLI_AUTH_REQUIRED' : 'CLI_VERIFICATION_REQUIRED',
              error: expired ? '请运行 colab auth login 重新授权或绑定有效的 CLI 配置。' : '请打开 Colab 网页完成账号验证。',
            },
          };
        }
        const limited = allocated && !started && allocationFailure(detail);
        if (limited) return limited;
        return {
          status: 502,
          body: {
            code: 'COLAB_EXEC_FAILED',
            error: `Colab CLI 执行失败（退出码 ${res.code}）：${detail}`,
          },
        };
      }
      const marker = '__PG_COLAB_RESULT__';
      const line = res.stdout
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.includes(marker));
      if (!line) {
        return { status: 502, body: { error: 'Colab 远端任务未返回可解析产物' } };
      }
      const invalid = { status: 502, body: { error: 'Colab 返回的推理结果不完整或格式错误' } };
      let payload;
      try {
        payload = JSON.parse(line.slice(line.indexOf(marker) + marker.length));
      } catch {
        return invalid;
      }
      if (!payload) return invalid;
      if (model.id === 'qwen3-tts' && hasText(payload.audio_b64) && payload.audio_b64.startsWith('UklGR')) {
        return {
          status: 200,
          audio: payload.audio_b64,
          content_type: payload.mime || 'audio/wav',
        };
      }
      if (model.id === 'realesrgan-x2plus' && hasText(payload.image_b64) && payload.image_b64.startsWith('iVBORw0KGgo')) {
        const dataUrl = `data:${payload.mime || 'image/png'};base64,${payload.image_b64}`;
        return {
          status: 200,
          state: 'succeeded',
          body: { status: 'succeeded', images: [dataUrl], data: [{ url: dataUrl }] },
        };
      }
      if (model.id === 'whisper-large-v3-turbo' && hasText(payload.text) && hasText(payload.srt) &&
          Array.isArray(payload.segments) && payload.segments.length) {
        return { status: 200, body: payload };
      }
      return invalid;
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {}
      const cur = ctx?.store?.read?.('cli-leases') || {};
      delete cur[leaseId];
      ctx?.store?.save?.('cli-leases', cur);
    }
  });
}
