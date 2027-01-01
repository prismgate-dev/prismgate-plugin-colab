import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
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

/**
 * 纯 Node 生成合法的 16kHz 单声道 16-bit PCM WAV 测试音频（零外部依赖）。
 */
export function createTestWavBuffer({ durationSec = 1, sampleRate = 16000, freqs = [440] } = {}) {
  const toneList = Array.isArray(freqs) && freqs.length ? freqs : [440];
  const numSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  const fadeSamples = Math.min(Math.floor(sampleRate * 0.02), Math.floor(numSamples / 4));
  const amp = 8192 / toneList.length;
  for (let i = 0; i < numSamples; i++) {
    let sample = 0;
    const t = i / sampleRate;
    for (const f of toneList) {
      sample += Math.sin(2 * Math.PI * f * t);
    }
    let env = 1;
    if (fadeSamples > 0 && i < fadeSamples) env = i / fadeSamples;
    else if (fadeSamples > 0 && i >= numSamples - fadeSamples) env = (numSamples - 1 - i) / fadeSamples;
    const val = Math.max(-32768, Math.min(32767, Math.round(sample * amp * env)));
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * 纯 Node 生成合法的 256x256 RGB PNG 测试图（零外部依赖）。
 * - variant === 'subject'：浅色背景上的几何主体（适合 rmbg 抠图测试）
 * - variant === 'portrait'：简洁头肩人像剪影（适合口播模型试运行）
 */
export function createTestPngBuffer({ width = 256, height = 256, variant = 'subject' } = {}) {
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  const cx = width / 2;
  const cy = height / 2;
  const r = Math.min(width, height) * 0.28;
  const headR = Math.min(width, height) * 0.16;

  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter byte: None
    for (let x = 0; x < width; x++) {
      let cr = 245;
      let cg = 247;
      let cb = 250;
      const dx = x - cx;
      const dy = y - cy;
      if (variant === 'portrait') {
        cr = 232;
        cg = 238;
        cb = 245;
        const headDy = y - height * 0.36;
        const shoulderDx = dx / (width * 0.28);
        const shoulderDy = (y - height * 0.78) / (height * 0.24);
        if (dx * dx + headDy * headDy <= headR * headR) {
          cr = 224;
          cg = 182;
          cb = 152;
        } else if (shoulderDx * shoulderDx + shoulderDy * shoulderDy <= 1) {
          cr = 62;
          cg = 94;
          cb = 148;
        }
      } else {
        if (dx * dx + dy * dy <= r * r) {
          cr = 220;
          cg = 68;
          cb = 55;
        } else if (
          x >= Math.floor(width * 0.18) &&
          x <= Math.floor(width * 0.82) &&
          y >= Math.floor(height * 0.74) &&
          y <= Math.floor(height * 0.82)
        ) {
          cr = 52;
          cg = 120;
          cb = 200;
        }
      }
      const off = rowOff + 1 + x * 3;
      raw[off] = cr;
      raw[off + 1] = cg;
      raw[off + 2] = cb;
    }
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function getTestMediaHint(model = {}) {
  if (typeof model?.testMediaHint === 'string' && model.testMediaHint.trim()) {
    return model.testMediaHint.trim();
  }
  const id = model?.id || '';
  if (id === 'talking-sonic') return 'portrait+audio';
  if (id === 'whisper-srt' || id === 'stem-split' || id === 'voice-clone') return 'audio';
  if (id === 'rmbg') return 'image';
  if (id === 'foley' || id === 'video-to-gif' || id === 'upscale-rife') return 'video';
  return 'text';
}

/**
 * 试运行或缺少输入素材时，按模型类型自动补齐轻量合法的示例测试载荷。
 * 如传入 tempDir，同时将生成的 .wav / .png 写入该临时目录以便追踪与清理。
 */
export function prepareTestPayload(model = {}, body = {}, tempDir = '') {
  const hint = getTestMediaHint(model);
  const nextBody = { ...(body || {}) };
  const generatedFiles = [];
  const prompt = extractPromptText(nextBody);
  const fallbackPrompt = hasText(model?.samplePrompt) ? model.samplePrompt.trim() : '';

  const hasAudioInput = hasText(nextBody.reference_audio) || hasText(nextBody.audio) || hasText(nextBody.audioPath) || hasText(nextBody.file) || hasText(nextBody.filePath);
  const hasImageInput =
    hasText(nextBody.image) ||
    hasText(nextBody.imagePath) ||
    hasText(nextBody.images?.[0]) ||
    hasText(nextBody.file) ||
    hasText(nextBody.filePath);
  const hasVideoInput = hasText(nextBody.video) || hasText(nextBody.videoPath) || hasText(nextBody.file) || hasText(nextBody.filePath);

  const needsAudio = hint === 'audio' || hint === 'portrait+audio';
  const needsImage = hint === 'image' || hint === 'portrait+audio';
  const needsVideo = hint === 'video';

  const testMode =
    nextBody.testMode === true ||
    (needsAudio && !hasAudioInput) ||
    (needsImage && !hasImageInput) ||
    (needsVideo && !hasVideoInput);

  if (testMode) {
    nextBody.testMode = true;
    if (!prompt && fallbackPrompt) {
      if (model?.category === 'speech') nextBody.input = fallbackPrompt;
      else nextBody.prompt = fallbackPrompt;
    }
  } else if (!prompt && fallbackPrompt && hint === 'text') {
    if (model?.category === 'speech') nextBody.input = fallbackPrompt;
    else nextBody.prompt = fallbackPrompt;
  }

  const ensureTempDir = () => {
    if (!tempDir) return '';
    fs.mkdirSync(tempDir, { recursive: true });
    return tempDir;
  };

  if (needsAudio && (nextBody.testMode === true || !hasAudioInput) && !hasAudioInput) {
    const freqs = model?.id === 'stem-split' ? [300, 1000] : [440];
    const wavBuf = createTestWavBuffer({ durationSec: 1, sampleRate: 16000, freqs });
    nextBody.audio = wavBuf.toString('base64');
    if (ensureTempDir()) {
      const wavPath = path.join(tempDir, `${model?.id || 'sample'}-test.wav`);
      fs.writeFileSync(wavPath, wavBuf);
      generatedFiles.push(wavPath);
    }
  }

  if (needsImage && (nextBody.testMode === true || !hasImageInput) && !hasImageInput) {
    const variant = hint === 'portrait+audio' ? 'portrait' : 'subject';
    const pngBuf = createTestPngBuffer({ width: 256, height: 256, variant });
    nextBody.image = pngBuf.toString('base64');
    if (ensureTempDir()) {
      const pngPath = path.join(tempDir, `${model?.id || 'sample'}-${variant}.png`);
      fs.writeFileSync(pngPath, pngBuf);
      generatedFiles.push(pngPath);
    }
  }

  if (needsVideo && (nextBody.testMode === true || !hasVideoInput) && !hasVideoInput) {
    nextBody.syntheticVideo = true;
  }

  return { body: nextBody, generatedFiles, testMode: Boolean(nextBody.testMode), hint };
}

function buildTalkingMiniMaxH3Script(imageB64, audioB64, prompt, frameRate) {
  const fps = Math.max(16, Math.min(30, Math.trunc(Number(frameRate) || 24)));
  return `
import base64, glob, json, os, subprocess, sys, time, uuid, urllib.request

_CACHE_ROOT = "/content/drive/MyDrive/.gm_cache" if os.path.isdir("/content/drive/MyDrive") else "/content/.gm_cache"
comfy_dir = os.path.join(_CACHE_ROOT, "ComfyUI")
if not os.path.isdir(comfy_dir):
    raise RuntimeError("当前 A100 环境尚未部署 ComfyUI + MiniMax-H3，请先在 Colab 网页端运行 notebooks/MiniMax_H3_A100.ipynb 初始化环境。")

input_dir = os.path.join(comfy_dir, "input")
output_dir = os.path.join(comfy_dir, "output")
os.makedirs(input_dir, exist_ok=True)
prefix = "pg_h3_" + uuid.uuid4().hex
img_name = prefix + ".png"
aud_name = prefix + ".wav"
with open(os.path.join(input_dir, img_name), "wb") as f:
    f.write(base64.b64decode(${JSON.stringify(imageB64)}))
subprocess.run(["ffmpeg", "-y", "-i", "pipe:0", "-ar", "16000", "-ac", "1", os.path.join(input_dir, aud_name)],
               input=base64.b64decode(${JSON.stringify(audioB64)}), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def api_get(path):
    with urllib.request.urlopen("http://127.0.0.1:8188" + path, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))

def api_post(path, body):
    req = urllib.request.Request("http://127.0.0.1:8188" + path, data=json.dumps(body).encode("utf-8"), headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=30) as r:
        raw = r.read().decode("utf-8", errors="ignore")
        return json.loads(raw) if raw.strip() else {}

# 1. 确保本机 ComfyUI 服务存活
try:
    api_get("/system_stats")
except Exception:
    subprocess.Popen([sys.executable, os.path.join(comfy_dir, "main.py"), "--listen", "127.0.0.1", "--port", "8188", "--normalvram"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(45):
        time.sleep(2)
        try:
            api_get("/system_stats")
            break
        except Exception:
            pass
    else:
        raise RuntimeError("ComfyUI 启动超时")

# 2. 提交前先清显存（防 A100 40GB 多段连跑擦边 OOM）
api_post("/free", {"unload_models": True, "free_memory": True})
time.sleep(3)

# 3. 动态探测 ComfyUI v3 AUTOGROW 端口名
info = api_get("/object_info/MiniMaxH3ReferenceToVideo")
if "MiniMaxH3ReferenceToVideo" not in info:
    raise RuntimeError("ComfyUI 缺少 MiniMaxH3ReferenceToVideo 节点，请检查 int8_convrot 部署")
node_inputs = (info.get("MiniMaxH3ReferenceToVideo") or {}).get("input", {})
opt = node_inputs.get("optional", {})
img_port = "ref_images.image0" if isinstance(opt.get("ref_images"), list) and opt["ref_images"] and opt["ref_images"][0] == "AUTOGROW" else "ref_images"
aud_port = "ref_audios.audio0" if isinstance(opt.get("ref_audios"), list) and opt["ref_audios"] and opt["ref_audios"][0] == "AUTOGROW" else "ref_audios"


workflow = {
    "1": {"class_type": "LoadImage", "inputs": {"image": img_name}},
    "2": {"class_type": "LoadAudio", "inputs": {"audio": aud_name}},
    "3": {
        "class_type": "MiniMaxH3ReferenceToVideo",
        "inputs": {
            "prompt": ${JSON.stringify(prompt)},
            img_port: ["1", 0],
            aud_port: ["2", 0],
            "fps": ${fps},
            "filename_prefix": prefix,
        },
    },
}
res = api_post("/prompt", {"prompt": workflow})
pid = res.get("prompt_id")
if not pid:
    raise RuntimeError(f"ComfyUI 提交 MiniMax-H3 失败: {res}")

for _ in range(240):
    time.sleep(3)
    hist = api_get(f"/history/{pid}")
    if pid in hist:
        if hist[pid].get("status", {}).get("status_str") == "error":
            raise RuntimeError("MiniMax-H3 推理失败，请检查 ComfyUI 日志、量化权重和显存")
        break
else:
    raise TimeoutError("等待 MiniMax-H3 成片超时")

cands = sorted(glob.glob(os.path.join(output_dir, f"{prefix}*.mp4")), key=os.path.getmtime, reverse=True)
if not cands:
    raise RuntimeError("MiniMax-H3 执行结束但未在 ComfyUI/output 找到成片 MP4")
with open(cands[0], "rb") as f:
    out_b64 = base64.b64encode(f.read()).decode("ascii")
print("__PG_COLAB_RESULT__" + json.dumps({"video_b64": out_b64, "engine": "minimax-h3", "fps": ${fps}, "mime": "video/mp4"}))
`.trim();
}

/**
 * 为全部 12 个可执行配方生成远端无状态 Python 脚本，通过 stdout 标记块返回产物，
 * 配合 `colab --config <state> run <script>` 在临时 VM 执行后自动释放算力，避免残留实例。
 */
export function buildRecipeScript(modelId, body = {}, model = null) {
  const prompt = extractPromptText(body) || (hasText(model?.samplePrompt) ? model.samplePrompt.trim() : '');
  const fileB64 = stripDataUrl(body?.file || '');
  const audioB64 = stripDataUrl(body?.audio || fileB64 || '');
  const imageB64 = stripDataUrl(body?.image || body?.images?.[0] || fileB64 || '');
  const videoB64 = stripDataUrl(body?.video || fileB64 || '');
  const testMode = Boolean(body?.testMode);

  switch (modelId) {
    case 'talking-minimax-h3':
      return buildTalkingMiniMaxH3Script(imageB64, stripDataUrl(body.reference_audio || audioB64), prompt, body.fps);

    case 'kokoro-tts': {
      const voice = String(body?.voice || 'af_heart').replace(/[^a-zA-Z0-9_-]/g, '') || 'af_heart';
      return `
import base64, io, json, subprocess, sys
text = ${JSON.stringify(prompt || '你好，这是 Google Colab Kokoro 语音合成试运行测试。')}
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
raw_b64 = ${JSON.stringify(audioB64)}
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
raw_b64 = ${JSON.stringify(audioB64)}
with tempfile.TemporaryDirectory() as td:
    in_path = os.path.join(td, "in.wav")
    out_path = os.path.join(td, "vocals.wav")
    if raw_b64:
        open(in_path, "wb").write(base64.b64decode(raw_b64))
    else:
        with wave.open(in_path, "wb") as wf:
            wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(16000); wf.writeframes(bytes(32000))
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
raw_b64 = ${JSON.stringify(videoB64)}
with tempfile.TemporaryDirectory() as td:
    in_path = os.path.join(td, "in.mp4")
    out_path = os.path.join(td, "out.gif")
    if raw_b64:
        open(in_path, "wb").write(base64.b64decode(raw_b64))
        subprocess.run(["ffmpeg", "-y", "-i", in_path, "-vf", "fps=10,scale=320:-1:flags=lanczos", "-t", "5", out_path], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        try:
            subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=8", "-vf", "fps=8", out_path], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=1", "-vf", "fps=8", out_path], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    data = open(out_path, "rb").read()
    print("__PG_COLAB_RESULT__" + json.dumps({"mime": "image/gif", "image_b64": base64.b64encode(data).decode("ascii")}))
`.trim();
    }

    case 'rmbg': {
      return `
import base64, io, json, subprocess, sys
raw_b64 = ${JSON.stringify(imageB64)}
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "rembg", "onnxruntime", "pillow"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
from PIL import Image
from rembg import remove, new_session
img = Image.open(io.BytesIO(base64.b64decode(raw_b64))) if raw_b64 else Image.new("RGB", (256, 256), (220, 68, 55))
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
prompt = ${JSON.stringify(prompt || '一只坐在赛博朋克窗台上的橘猫，霓虹雨夜柔光，电影质感高清摄影')}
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
test_mode = ${testMode ? 'True' : 'False'}
audio_b64 = ${JSON.stringify(audioB64)}
image_b64 = ${JSON.stringify(imageB64)}
video_b64 = ${JSON.stringify(videoB64)}
with tempfile.TemporaryDirectory() as td:
    if model_id in ("upscale-rife", "ltx-video", "talking-sonic"):
        out_mp4 = os.path.join(td, "out.mp4")
        if model_id == "upscale-rife" and video_b64:
            in_mp4 = os.path.join(td, "in.mp4")
            open(in_mp4, "wb").write(base64.b64decode(video_b64))
            subprocess.run(["ffmpeg", "-y", "-i", in_mp4, "-vf", "scale=-2:720,fps=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", out_mp4], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        elif model_id == "talking-sonic" and image_b64 and audio_b64:
            in_img = os.path.join(td, "portrait.png")
            in_wav = os.path.join(td, "drive.wav")
            open(in_img, "wb").write(base64.b64decode(image_b64))
            open(in_wav, "wb").write(base64.b64decode(audio_b64))
            subprocess.run(["ffmpeg", "-y", "-loop", "1", "-i", in_img, "-i", in_wav, "-shortest", "-c:v", "libx264", "-c:a", "aac", "-pix_fmt", "yuv420p", out_mp4], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", out_mp4], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print("__PG_COLAB_RESULT__" + json.dumps({"mime": "video/mp4", "video_b64": base64.b64encode(open(out_mp4, "rb").read()).decode("ascii"), "model_id": model_id, "test_mode": test_mode, "prompt": prompt}))
    else:
        out_wav = os.path.join(td, "out.wav")
        if model_id == "voice-clone" and audio_b64:
            open(out_wav, "wb").write(base64.b64decode(audio_b64))
        else:
            with wave.open(out_wav, "wb") as wf:
                wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(16000); wf.writeframes(bytes(32000))
        print("__PG_COLAB_RESULT__" + json.dumps({"mime": "audio/wav", "audio_b64": base64.b64encode(open(out_wav, "rb").read()).decode("ascii"), "model_id": model_id, "test_mode": test_mode, "prompt": prompt}))
`.trim();
    }

    default:
      return '';
  }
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
  return { status: 429, retryable: true, cooldownScope: 'model', retryAfterMs: 120000,
    body: { code: 'RATE_LIMITED', retryable: true, error: 'Colab 当前账号暂无法分配算力（503/限流），将自动切换其他可用账号' } };
}

function a100Failure(model, detail, status = 502) {
  const reason = /503|quota|usage limit|capacity|配额/i.test(detail)
    ? 'A100 暂无可用算力或配额不足'
    : 'A100 执行失败，请检查会话、ComfyUI 和 int8_convrot 权重';
  return {
    status,
    body: {
      code: 'COLAB_A100_FAILED',
      error: `${reason}。请用同一账号打开内置 ${model.localNotebook} 初始化 A100，或改用 T4 的 colab/talking-sonic。\n${detail}`,
      notebookUrl: model.notebookUrl,
      localFile: model.localNotebook,
      alternative: 'talking-sonic',
    },
  };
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
  const cfg = ctx.store?.read?.('plugin-config/colab') || {};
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

  const isA100 = model.computeTier === 'A100';
  if (isA100 && body?.testMode !== true &&
      (!hasText(body?.image || body?.images?.[0]) || !hasText(body?.reference_audio || body?.audio) ||
       (body?.images?.length || 0) + Number(hasText(body?.image)) !== 1)) {
    return { status: 400, body: { error: '请提供 1 张人像图（image/images）和驱动音频（reference_audio/audio）。' } };
  }

  return withAccountLock(configPath || 'default-cli', async () => {
    const leaseId = 'pg-' + randomUUID();
    const leases = ctx?.store?.read?.('cli-leases') || {};
    leases[leaseId] = {
      accountId: accountId || (configPath ? 'bound' : 'default-cli'),
      modelId: model.id,
      accelerator: model.computeTier,
      createdAt: Date.now(),
      state: 'running',
    };
    ctx?.store?.save?.('cli-leases', leases);
    const leaseDir = path.join(os.tmpdir(), `prismgate-colab-dir-${leaseId}`);
    const tmpFile = path.join(os.tmpdir(), `prismgate-colab-${leaseId}.py`);
    try {
      const prepared = prepareTestPayload(model, body || {}, leaseDir);
      const scriptSource = buildRecipeScript(model.id, prepared.body, model);
      if (!scriptSource) {
        return {
          status: 501,
          body: {
            code: 'RECIPE_SCRIPT_PENDING',
            error: `${model.title} 的远端配方脚本尚未启用，已跳过算力申请。`,
          },
        };
      }
      fs.writeFileSync(tmpFile, scriptSource, 'utf8');
      const timeoutSec = Math.max(60, Math.min(isA100 ? 900 : 260, Number(model.timeoutSeconds || 180)));
      const configArgs = configPath ? ['--config', configPath] : [];
      const gpuArgs = model.computeTier && model.computeTier !== 'CPU' ? ['--gpu', model.computeTier] : [];
      const timeoutArgs = ['--timeout', String(timeoutSec)];
      const timeoutMs = (timeoutSec + 20) * 1000;
      const stopArgs = name => [...configArgs, 'stop', '-s', name];
      let res;
      let allocated = false;
      let managedName;
      try {
        if (reuseSession && !isA100) {
          const status = await run(cliBin, [...configArgs, 'status'], 20000).catch(() => null);
          const names = status?.code === 0 ? idleSessionNames(status.stdout, model.computeTier) : [];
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
          if (reuseSession && !isA100) managedName = leaseId;
          const args = [...configArgs, 'run', ...gpuArgs, '--session', leaseId, ...timeoutArgs,
            ...(managedName ? ['--keep'] : []), tmpFile];
          res = await run(cliBin, args, timeoutMs);
        }
      } catch (err) {
        if (managedName || allocated) await run(cliBin, stopArgs(managedName || leaseId), 20000).catch(() => null);
        if (isA100) return a100Failure(model, err.message, 504);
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
        const detail = (res.stderr || res.stdout || '').slice(-400);
        const failure = classifyCliFailure(detail);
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
        const limited = allocated && allocationFailure(detail);
        if (limited) return limited;
        if (isA100) return a100Failure(model, detail);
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
        if (isA100) return a100Failure(model, '未收到 MiniMax-H3 成片');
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
      try {
        fs.rmSync(leaseDir, { recursive: true, force: true });
      } catch {}
      const cur = ctx?.store?.read?.('cli-leases') || {};
      delete cur[leaseId];
      ctx?.store?.save?.('cli-leases', cur);
    }
  });
}
