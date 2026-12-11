import { mkdir, mkdtemp, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { falMediaUrl, runFalQueue } from './fal-generation.mjs';
import { runMediaProcess } from './media/index.mjs';

// Official Kokoro endpoint schemas, checked 2026-12-11. Language is an endpoint,
// not an input field. EAC requires an explicit language/voice and non-empty text.
const language = (id, name, endpoint, voices) => Object.freeze({ id, name, model: `fal-ai/kokoro/${endpoint}`, voices: Object.freeze(voices.split(' ')) });
export const kokoroLanguages = Object.freeze([
  language('en-US', '美式英语', 'american-english', 'af_heart af_alloy af_aoede af_bella af_jessica af_kore af_nicole af_nova af_river af_sarah af_sky am_adam am_echo am_eric am_fenrir am_liam am_michael am_onyx am_puck am_santa'),
  language('zh-CN', '普通话', 'mandarin-chinese', 'zf_xiaobei zf_xiaoni zf_xiaoxiao zf_xiaoyi zm_yunjian zm_yunxi zm_yunxia zm_yunyang'),
  language('en-GB', '英式英语', 'british-english', 'bf_alice bf_emma bf_isabella bf_lily bm_daniel bm_fable bm_george bm_lewis'),
  language('ja-JP', '日语', 'japanese', 'jf_alpha jf_gongitsune jf_nezumi jf_tebukuro jm_kumo'),
  language('hi-IN', '印地语', 'hindi', 'hf_alpha hf_beta hm_omega hm_psi'),
  language('es-ES', '西班牙语', 'spanish', 'ef_dora em_alex em_santa'),
  language('fr-FR', '法语', 'french', 'ff_siwis'),
  language('it-IT', '意大利语', 'italian', 'if_sara im_nicola'),
  language('pt-BR', '巴西葡萄牙语', 'brazilian-portuguese', 'pf_dora pm_alex pm_santa'),
]);
// These are local resource limits, not claimed provider limits.
const maximumText = 5000, maximumBytes = 64 * 1024 * 1024, maximumDuration = 600;
const credentialId = key => createHash('sha256').update(key).digest('hex');
export function validateVoiceSettings(settings) {
  const key = settings.ttsApiKey || '';
  if (typeof key !== 'string' || key.length > 4096 || /[\x00-\x1f\x7f]/.test(key)) throw new Error('云端配音 API Key 无效');
  return key.trim();
}
async function requireVoiceMedia(signal) {
  try {
    await Promise.all(['ffmpeg', 'ffprobe'].map(name => runMediaProcess(name, ['-version'], { signal, timeout: 5000, maxBytes: 64 * 1024 })));
  } catch {
    signal?.throwIfAborted();
    throw new Error('云端配音需要本机 FFmpeg 和 FFprobe，请安装后重新提交');
  }
}
export async function cloudVoiceStatus(settings) {
  const configured = Boolean(validateVoiceSettings(settings));
  let detail = configured ? '已配置 fal Kokoro，按服务实际用量计费' : '请在设置中填写云端配音 API Key（fal）', available = configured;
  if (configured) { try { await requireVoiceMedia(); } catch (error) { detail = error.message; available = false; } }
  return { provider: 'fal', available, languages: kokoroLanguages, maximumText, speed: { min: 0.1, max: 5, default: 1 },
    detail };
}
export function prepareCloudVoice(params = {}, settings) {
  const key = validateVoiceSettings(settings);
  if (!key) throw new Error('请在设置中填写云端配音 API Key（fal）');
  const selected = kokoroLanguages.find(item => item.id === params.language);
  if (!selected) throw new Error('请选择支持的 Kokoro 配音语言');
  if (!selected.voices.includes(params.voice)) throw new Error('音色不属于所选 Kokoro 语言');
  if (typeof params.text !== 'string' || !params.text.trim() || params.text.length > maximumText) throw new Error(`配音文本须为 1 至 ${maximumText} 字（EAC 本地限制）`);
  const speed = params.speed ?? 1;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.1 || speed > 5) throw new Error('Kokoro 语速须为 0.1 至 5');
  return { provider: 'fal', language: selected.id, model: selected.model, voice: params.voice, speed, text: params.text.trim(), credentialId: credentialId(key) };
}
async function digest(path, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}
export async function verifyVoiceCandidate(candidate, signal) {
  const info = await stat(candidate.path);
  if (!info.isFile() || info.size !== candidate.bytes || info.size > maximumBytes || await digest(candidate.path, signal) !== candidate.sha256) throw new Error('配音候选已变化，请重新生成');
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export async function discardVoiceCandidate(job) {
  const directory = job.voiceOutputDir;
  if (typeof directory !== 'string' || !uuid.test(job.id) || !uuid.test(job.projectId)
    || basename(directory) !== 'voice-generation' || basename(dirname(directory)) !== job.id
    || basename(dirname(dirname(directory))) !== job.projectId) return;
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const entry of entries) {
    if (entry.name === 'candidate.wav' && !entry.isDirectory()) await rm(join(directory, entry.name), { force: true });
    else if (entry.isDirectory() && /^\.stage-[A-Za-z0-9]{6}$/.test(entry.name)) await rm(join(directory, entry.name), { recursive: true, force: true });
  }
}
export async function generateVoiceCandidate({ params, settings, outputDir, signal, onRemote, falOptions = {} }) {
  const checked = prepareCloudVoice(params, settings);
  if (checked.model !== params.model || checked.credentialId !== params.credentialId) throw new Error('云端配音设置已变化，请重新提交任务');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10 * 60 * 1000)].filter(Boolean));
  deadline.throwIfAborted();
  // Validate local processing before the only potentially chargeable operation.
  await requireVoiceMedia(deadline);
  await mkdir(outputDir, { recursive: true });
  outputDir = await realpath(outputDir);
  const stage = await mkdtemp(join(outputDir, '.stage-'));
  const path = join(outputDir, 'candidate.wav');
  try {
    const { id, result } = await runFalQueue({ ...falOptions, model: checked.model,
      body: { prompt: checked.text, voice: checked.voice, speed: checked.speed, enable_safety_checker: true },
      key: validateVoiceSettings(settings), signal: deadline, onRemote });
    const url = falMediaUrl(result.audio?.url).href;
    // Never attach queue credentials to a CDN URL; redirects are not followed.
    let response;
    try { response = await (falOptions.request || fetch)(url, { signal: deadline, redirect: 'error' }); }
    catch { deadline.throwIfAborted(); throw new Error('fal 配音下载连接失败'); }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`fal 配音下载失败：HTTP ${response.status}`); }
    if (!response.body) throw new Error('fal 未返回配音文件');
    if (Number(response.headers.get('content-length')) > maximumBytes) { await response.body.cancel(); throw new Error('配音候选超过 64 MB'); }
    const staged = join(stage, 'candidate.wav');
    let bytes = 0;
    try {
      await pipeline(response.body, new Transform({ transform(chunk, encoding, done) {
        bytes += chunk.length;
        done(bytes > maximumBytes ? new Error('配音候选超过 64 MB') : null, chunk);
      } }), createWriteStream(staged, { flags: 'wx', mode: 0o600 }), { signal: deadline });
    } catch {
      deadline.throwIfAborted();
      throw new Error(bytes > maximumBytes ? '配音候选超过 64 MB' : '配音文件传输或暂存失败，请检查网络与输出目录');
    }
    let metadata;
    try {
      // Force the demuxer before probing untrusted bytes. A disguised playlist
      // must never ask FFprobe/FFmpeg to open nested URLs or other local files.
      const probed = await runMediaProcess('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'wav', '-f', 'wav',
        '-show_streams', '-show_format', '-of', 'json', staged], { signal: deadline, timeout: 30000, maxBytes: 1024 * 1024 });
      metadata = JSON.parse(probed.stdout.toString('utf8'));
      metadata.duration = Number(metadata.format?.duration);
      metadata.hasVideo = metadata.streams.some(stream => stream.codec_type === 'video');
      const audio = metadata.streams.filter(stream => stream.codec_type === 'audio');
      if (metadata.hasVideo || audio.length !== 1 || metadata.streams.length !== 1 || !metadata.format?.format_name?.split(',').includes('wav')
        || !/^pcm_/.test(audio[0].codec_name) || !Number.isFinite(metadata.duration) || metadata.duration <= 0 || metadata.duration > maximumDuration
        || ![1, 2].includes(audio[0].channels) || !Number.isInteger(Number(audio[0].sample_rate)) || Number(audio[0].sample_rate) < 8000 || Number(audio[0].sample_rate) > 192000) throw new Error('Invalid audio');
      await runMediaProcess('ffmpeg', ['-nostdin', '-xerror', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'wav', '-f', 'wav', '-i', staged,
        '-map', '0:a:0', '-f', 'null', '-'], { signal: deadline, timeout: 60000 });
    } catch { deadline.throwIfAborted(); throw new Error('配音候选须为可解码的 PCM WAV，1–2 声道，时长不超过 10 分钟'); }
    const audio = metadata.streams[0];
    const sha256 = await digest(staged, deadline);
    deadline.throwIfAborted();
    await rename(staged, path);
    deadline.throwIfAborted();
    return { path, bytes, sha256, duration: metadata.duration, sampleRate: Number(audio.sample_rate), channels: audio.channels,
      voice: { id: checked.voice, name: `Kokoro · ${checked.voice}`, provider: 'fal', language: checked.language, model: checked.model, speed: checked.speed }, remoteId: id };
  } catch (error) {
    await rm(path, { force: true });
    deadline.throwIfAborted();
    // An arbitrary download transport/body error must not echo URLs or secrets.
    if (error instanceof TypeError) throw new Error('fal 配音下载连接失败');
    throw error;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
