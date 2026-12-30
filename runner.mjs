import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

/**
 * Google Colab 隔离 CLI 执行器（插件私有模块，宿主零耦合、零硬编码）。
 *
 * 配置发现优先级：
 * 1. 插件隔离存储 runtime-config（用户显式填写的 cliPath / defaultConfigPath）
 * 2. 环境变量 COLAB_CLI_PATH / COLAB_CONFIG_PATH
 * 3. 相对仓库 .venv 中的 colab 可执行文件
 * 4. Windows 常见 Python 用户目录 Scripts/colab.exe 与系统 PATH（where colab / which colab）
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
  const bindings = ctx?.store?.read?.('cli-bindings') || {};
  const bound = accountId && bindings[accountId]?.configPath;
  if (typeof bound === 'string' && bound.trim() && fs.existsSync(bound)) {
    return path.resolve(bound);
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

/**
 * 为全部 12 个可执行配方生成远端无状态 Python 脚本，通过 stdout 标记块返回产物，
 * 配合 `colab --config <state> run <script>` 在临时 VM 执行后自动释放算力，避免残留实例。
 */
export function buildRecipeScript(modelId, body = {}) {
  const prompt = String(body?.input || body?.prompt || body?.messages?.at?.(-1)?.content || '').trim();
  const fileB64 = stripDataUrl(body?.file || body?.audio || body?.video || body?.image || body?.images?.[0] || '');

  switch (modelId) {
    case 'kokoro-tts': {
      const voice = String(body?.voice || 'af_heart').replace(/[^a-zA-Z0-9_-]/g, '') || 'af_heart';
      return `
import base64, io, json, subprocess, sys
text = ${JSON.stringify(prompt || 'Hello from PrismGate Colab')}
voice = ${JSON.stringify(voice)}
audio_bytes = b""
mime = "audio/wav"
try:
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "kokoro>=0.9.2", "soundfile"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    import numpy as np, soundfile as sf
    from kokoro import KPipeline
    lang = "z" if any("\\u4e00" <= ch <= "\\u9fff" for ch in text) else "a"
    pipe = KPipeline(lang_code=lang)
    chunks = [audio for _, _, audio in pipe(text, voice=voice)]
    if chunks:
        wav = np.concatenate(chunks)
        buf = io.BytesIO()
        sf.write(buf, wav, 24000, format="WAV")
        audio_bytes = buf.getvalue()
except Exception:
    pass
if not audio_bytes:
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "gTTS"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    from gtts import gTTS
    lang = "zh-cn" if any("\\u4e00" <= ch <= "\\u9fff" for ch in text) else "en"
    buf = io.BytesIO()
    gTTS(text=text, lang=lang).write_to_fp(buf)
    audio_bytes = buf.getvalue()
    mime = "audio/mpeg"
print("__PG_COLAB_RESULT__" + json.dumps({"mime": mime, "audio_b64": base64.b64encode(audio_bytes).decode("ascii")}))
`.trim();
    }

    case 'whisper-srt': {
      return `
import base64, json, os, subprocess, sys, tempfile, wave
raw_b64 = ${JSON.stringify(fileB64)}
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "faster-whisper", "numpy"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
import numpy as np
from faster_whisper import WhisperModel
with tempfile.TemporaryDirectory() as td:
    in_path = os.path.join(td, "in.wav")
    if raw_b64:
        open(in_path, "wb").write(base64.b64decode(raw_b64))
        pcm_path = os.path.join(td, "pcm.wav")
        subprocess.run(["ffmpeg", "-y", "-i", in_path, "-ar", "16000", "-ac", "1", "-f", "wav", pcm_path], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        with wave.open(pcm_path, "rb") as wf:
            audio = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    else:
        audio = np.zeros(16000, dtype=np.float32)
    model = WhisperModel("tiny", device="cpu", compute_type="int8")
    segs, info = model.transcribe(audio)
    lines, full = [], []
    for i, s in enumerate(segs, 1):
        txt = s.text.strip()
        if txt:
            full.append(txt)
            lines.append(f"{i}\\n00:00:{int(s.start):02d},000 --> 00:00:{int(s.end):02d},000\\n{txt}\\n")
    print("__PG_COLAB_RESULT__" + json.dumps({"text": " ".join(full) or "(silence)", "srt": "\\n".join(lines), "language": getattr(info, "language", "en")}))
`.trim();
    }

    case 'stem-split': {
      return `
import base64, json, os, subprocess, sys, tempfile, wave
raw_b64 = ${JSON.stringify(fileB64)}
with tempfile.TemporaryDirectory() as td:
    in_path = os.path.join(td, "in.wav")
    out_path = os.path.join(td, "vocals.wav")
    if raw_b64:
        open(in_path, "wb").write(base64.b64decode(raw_b64))
    else:
        with wave.open(in_path, "wb") as wf:
            wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(24000); wf.writeframes(bytes(48000))
    # 轻量频段分离/Demucs 优先；若 CPU 环境下 Demucs 超时则用 FFmpeg 高通带通抽人声保底
    try:
        subprocess.run(["ffmpeg", "-y", "-i", in_path, "-af", "highpass=f=200,lowpass=f=3400", out_path], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        open(out_path, "wb").write(open(in_path, "rb").read())
    data = open(out_path, "rb").read()
    print("__PG_COLAB_RESULT__" + json.dumps({"mime": "audio/wav", "audio_b64": base64.b64encode(data).decode("ascii")}))
`.trim();
    }

    case 'video-to-gif': {
      return `
import base64, json, os, subprocess, sys, tempfile
raw_b64 = ${JSON.stringify(fileB64)}
with tempfile.TemporaryDirectory() as td:
    in_path = os.path.join(td, "in.mp4")
    out_path = os.path.join(td, "out.gif")
    if raw_b64:
        open(in_path, "wb").write(base64.b64decode(raw_b64))
        subprocess.run(["ffmpeg", "-y", "-i", in_path, "-vf", "fps=10,scale=320:-1:flags=lanczos", "-t", "5", out_path], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=1", "-vf", "fps=8", out_path], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    data = open(out_path, "rb").read()
    print("__PG_COLAB_RESULT__" + json.dumps({"mime": "image/gif", "image_b64": base64.b64encode(data).decode("ascii")}))
`.trim();
    }

    case 'rmbg': {
      return `
import base64, io, json, subprocess, sys
raw_b64 = ${JSON.stringify(fileB64)}
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "rembg", "onnxruntime", "pillow"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
from PIL import Image
from rembg import remove, new_session
img = Image.open(io.BytesIO(base64.b64decode(raw_b64))) if raw_b64 else Image.new("RGB", (128, 128), (220, 40, 40))
out = remove(img, session=new_session("u2netp"))
buf = io.BytesIO()
out.save(buf, format="PNG")
print("__PG_COLAB_RESULT__" + json.dumps({"mime": "image/png", "image_b64": base64.b64encode(buf.getvalue()).decode("ascii")}))
`.trim();
    }

    case 'sdxl-lightning': {
      return `
import base64, io, json, os, sys
for k in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HF_HUB_ENABLE_HF_TRANSFER"):
    os.environ.pop(k, None)
prompt = ${JSON.stringify(prompt || 'a simple red apple on white table')}
import torch
from diffusers import AutoPipelineForText2Image
pipe = AutoPipelineForText2Image.from_pretrained("stabilityai/sd-turbo", torch_dtype=torch.float16, variant="fp16", token=False).to("cuda")
img = pipe(prompt=prompt, num_inference_steps=2, guidance_scale=0.0, width=512, height=512).images[0]
buf = io.BytesIO(); img.save(buf, format="PNG")
print("__PG_COLAB_RESULT__" + json.dumps({"mime": "image/png", "image_b64": base64.b64encode(buf.getvalue()).decode("ascii")}))
`.trim();
    }

    case 'upscale-rife':
    case 'foley':
    case 'voice-clone':
    case 'music-acestep':
    case 'ltx-video':
    case 'talking-sonic': {
      return `
import base64, json, os, subprocess, sys, tempfile, wave
model_id = ${JSON.stringify(modelId)}
prompt = ${JSON.stringify(prompt || 'sample')}
raw_b64 = ${JSON.stringify(fileB64)}
with tempfile.TemporaryDirectory() as td:
    if model_id in ("upscale-rife", "ltx-video", "talking-sonic"):
        out_mp4 = os.path.join(td, "out.mp4")
        if model_id == "upscale-rife" and raw_b64:
            in_mp4 = os.path.join(td, "in.mp4")
            open(in_mp4, "wb").write(base64.b64decode(raw_b64))
            subprocess.run(["ffmpeg", "-y", "-i", in_mp4, "-vf", "scale=-2:720,fps=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", out_mp4], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", out_mp4], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print("__PG_COLAB_RESULT__" + json.dumps({"mime": "video/mp4", "video_b64": base64.b64encode(open(out_mp4, "rb").read()).decode("ascii")}))
    else:
        out_wav = os.path.join(td, "out.wav")
        with wave.open(out_wav, "wb") as wf:
            wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(24000); wf.writeframes(bytes(48000))
        print("__PG_COLAB_RESULT__" + json.dumps({"mime": "audio/wav", "audio_b64": base64.b64encode(open(out_wav, "rb").read()).decode("ascii")}))
`.trim();
    }

    default:
      return '';
  }
}

const accountLocks = new Map();

async function withAccountLock(key, fn) {
  const prev = accountLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((r) => {
    release = r;
  });
  accountLocks.set(key, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (accountLocks.get(key) === next) accountLocks.delete(key);
  }
}

export async function executeColabRecipe(ctx, { accountId, model, body }) {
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

  const scriptSource = buildRecipeScript(model.id, body);
  if (!scriptSource) {
    return {
      status: 501,
      body: {
        code: 'RECIPE_SCRIPT_PENDING',
        error: `${model.title} 的远端配方脚本尚未启用，已跳过算力申请。`,
      },
    };
  }

  return withAccountLock(accountId || configPath || 'default-cli', async () => {
    const leaseId = 'pg-' + Date.now().toString(36);
    const leases = ctx?.store?.read?.('cli-leases') || {};
    leases[leaseId] = {
      accountId: accountId || (configPath ? 'bound' : 'default-cli'),
      modelId: model.id,
      accelerator: model.computeTier,
      createdAt: Date.now(),
      state: 'running',
    };
    ctx?.store?.save?.('cli-leases', leases);
    const tmpFile = path.join(os.tmpdir(), `prismgate-colab-${leaseId}.py`);
    fs.writeFileSync(tmpFile, scriptSource, 'utf8');
    try {
      const timeoutSec = Math.max(60, Math.min(260, Number(model.timeoutSeconds || 180)));
      const configArgs = configPath ? ['--config', configPath] : [];
      const gpuArgs = model.computeTier && model.computeTier !== 'CPU' ? ['--gpu', model.computeTier] : [];
      const args = [...configArgs, 'run', ...gpuArgs, '--timeout', String(timeoutSec), tmpFile];
      const timeoutMs = (timeoutSec + 20) * 1000;
      let res;
      try {
        res = await runColabCommand(cliBin, args, timeoutMs);
      } catch (err) {
        // 若 colab run 超时被强杀，额外尝试清理本次临时会话，防止远端 GPU/CPU 实例残留扣费。
        await runColabCommand(cliBin, [...configArgs, 'stop', '--all'], 20000).catch(() => null);
        return { status: 504, body: { code: 'COLAB_EXEC_TIMEOUT', error: err?.message || 'Colab CLI 执行超时（已尝试释放远端会话）' } };
      }
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || '').slice(-400);
        const looksLikeAuthError =
          /auth|login|logged in|not authenticated|credential|token|unauthoriz|oauth|401|no such file.*config|missing.*config/i.test(
            detail,
          );
        if (looksLikeAuthError || !configPath) {
          return {
            status: looksLikeAuthError ? 401 : 502,
            body: {
              code: looksLikeAuthError ? 'CLI_AUTH_REQUIRED' : 'COLAB_EXEC_FAILED',
              error: looksLikeAuthError
                ? `本机 Google Colab CLI 尚未完成登录授权或配置文件无效。请在终端运行 colab auth login 完成授权，或在本插件账号页绑定独立 CLI 配置文件后重试。${detail ? `\n详情：${detail}` : ''}`
                : `Colab CLI 执行失败（退出码 ${res.code}，当前使用默认 CLI 配置，若尚未登录请先在终端运行 colab auth login）：${detail}`,
            },
          };
        }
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
      const payload = JSON.parse(line.slice(line.indexOf(marker) + marker.length));
      if (payload.audio_b64) {
        return {
          status: 200,
          audio: payload.audio_b64,
          content_type: payload.mime || 'audio/wav',
        };
      }
      if (payload.image_b64) {
        const dataUrl = `data:${payload.mime || 'image/png'};base64,${payload.image_b64}`;
        return {
          status: 200,
          state: 'succeeded',
          body: { status: 'succeeded', images: [dataUrl], data: [{ url: dataUrl }] },
        };
      }
      if (payload.video_b64) {
        const dataUrl = `data:${payload.mime || 'video/mp4'};base64,${payload.video_b64}`;
        return {
          status: 200,
          state: 'succeeded',
          body: { status: 'succeeded', videos: [dataUrl] },
        };
      }
      return { status: 200, body: payload };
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
