import React, { useEffect, useRef, useState } from 'react';
import { api, downloadUrl, fileUrl, statusNames } from './api';

const referenceLimit = 3 * 1024 * 1024;

export default function VideoGeneration({ project, busy, dirty, onImport, notify }) {
  const [data, setData] = useState(null), [error, setError] = useState('');
  const [prompt, setPrompt] = useState(''), [seconds, setSeconds] = useState(4), [size, setSize] = useState('1280x720');
  const [request, setRequest] = useState(0), [submitting, setSubmitting] = useState(false);
  const [reference, setReference] = useState(null), [referenceError, setReferenceError] = useState('');
  const [fileLoading, setFileLoading] = useState(false), [resolution, setResolution] = useState('1080p');
  const mounted = useRef(true), operation = useRef(false);
  const reading = useRef(0), reader = useRef(null), loadingFile = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; ++reading.current; reader.current?.abort(); };
  }, []);
  const refresh = () => setRequest(value => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    api(`/projects/${project.id}/generations`, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setData(result); setError('');
      if (result.jobs.some(job => ['queued', 'running'].includes(job.status))) timer = setTimeout(refresh, 1000);
    }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [project.id, request]);
  const secondsOptions = data?.provider.seconds || [4, 8, 12], sizeOptions = data?.provider.sizes || ['1280x720', '720x1280', '1792x1024', '1024x1792'];
  const chosenSeconds = secondsOptions.includes(seconds) ? seconds : secondsOptions[0];
  const chosenSize = sizeOptions.includes(size) ? size : sizeOptions[0];
  const requiresReference = data?.provider.requiresReference === true;
  const resolutionOptions = data?.provider.resolutions || [];
  const chosenResolution = resolutionOptions.includes(resolution) ? resolution : resolutionOptions.includes('1080p') ? '1080p' : resolutionOptions[0];
  const locked = Boolean(busy) || submitting || fileLoading;
  const canGenerate = data?.provider.available && prompt.trim() && secondsOptions.includes(chosenSeconds)
    && (requiresReference ? reference && !referenceError && resolutionOptions.includes(chosenResolution) : sizeOptions.includes(chosenSize));
  useEffect(() => {
    ++reading.current; reader.current?.abort(); loadingFile.current = false; setFileLoading(false);
  }, [project.id, data?.provider.model, requiresReference]);
  const chooseReference = async event => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length || operation.current || loadingFile.current || busy || !requiresReference) return;
    setError(''); setReferenceError('');
    const file = files[0];
    if (files.length !== 1) { setReferenceError('请选择一张图片作为视频首帧。'); return; }
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) { setReferenceError('首帧仅支持本地 PNG、JPEG、WebP 图片。'); return; }
    if (!file.size || file.size > referenceLimit) { setReferenceError('首帧图片不能超过 3 MiB。'); return; }
    const version = ++reading.current;
    loadingFile.current = true; setFileLoading(true);
    try {
      const src = await new Promise((resolve, reject) => {
        const next = new FileReader(); reader.current = next;
        next.onload = () => resolve(next.result);
        next.onerror = () => reject(new Error(`无法读取「${file.name}」，请重新选择图片。`));
        next.onabort = () => reject(new Error('图片读取已取消。'));
        next.readAsDataURL(file);
      });
      if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(src)) throw new Error('首帧图片读取失败，请重新选择。');
      if (mounted.current && version === reading.current) setReference({ src, name: file.name });
    } catch (failure) { if (mounted.current && version === reading.current) setReferenceError(failure.message); }
    finally { if (mounted.current && version === reading.current) { reader.current = null; loadingFile.current = false; setFileLoading(false); } }
  };
  const generate = async event => {
    event.preventDefault();
    if (operation.current || loadingFile.current || busy || !canGenerate) return;
    operation.current = true; setSubmitting(true); setError('');
    try {
      await api('/jobs', { method: 'POST', body: { projectId: project.id, type: 'video-generate', params: { prompt, seconds: chosenSeconds,
        ...(requiresReference ? { resolution: chosenResolution, referenceImage: reference.src } : { size: chosenSize }) } } });
      if (mounted.current) { refresh(); notify('已提交视频生成，完成后预览并选择是否导入'); }
    } catch (failure) { if (mounted.current) setError(failure.message); }
    finally { operation.current = false; if (mounted.current) setSubmitting(false); }
  };
  const cancel = async job => {
    try { await api(`/jobs/${job.id}/cancel`, { method: 'POST' }); if (mounted.current) refresh(); }
    catch (failure) { if (mounted.current) setError(failure.message); }
  };
  return <section className="video-generation" aria-label="视频生成候选" aria-busy={locked}>
    <form onSubmit={generate}>
      <h3>生成视频候选</h3>
      {requiresReference && <div className="video-generation-reference" aria-label="视频首帧">
        <label>首帧图片<input type="file" aria-label="选择视频首帧文件" accept="image/png,image/jpeg,image/webp" disabled={locked} onChange={chooseReference} /></label>
        <p className="muted">必须提供 1 张首帧图片，PNG、JPEG、WebP，不超过 3 MiB；宽高均须为 360–2000 像素，PNG 不可含透明通道或透明色；请自行准备符合要求的原图。</p>
        {reference && <figure><img src={reference.src} alt={`视频首帧：${reference.name}`} /><figcaption>{reference.name}</figcaption>
          <button type="button" className="button secondary" disabled={locked} onClick={() => { setReference(null); setReferenceError(''); setError(''); }}>移除首帧图片</button></figure>}
        {fileLoading && <p role="status">正在读取首帧图片…</p>}
        {referenceError && <p role="alert">{referenceError}</p>}
      </div>}
      <label>镜头描述<textarea aria-label="视频生成描述" rows={3} required disabled={locked} maxLength={data?.provider.provider === 'fal' ? 1500 : 4000} value={prompt} onChange={event => { setPrompt(event.target.value); setError(''); }} placeholder="描述主体、动作、镜头运动、光线和风格" /></label>
      <div className="form-row"><label>时长<select aria-label="视频生成时长" value={chosenSeconds ?? ''} disabled={locked} onChange={event => { setSeconds(Number(event.target.value)); setError(''); }}>{secondsOptions.map(n => <option key={n} value={n}>{n} 秒</option>)}</select></label>
        {requiresReference ? <label>生成分辨率<select aria-label="视频生成分辨率" value={chosenResolution ?? ''} disabled={locked} onChange={event => { setResolution(event.target.value); setError(''); }}>{resolutionOptions.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
          : <label>生成尺寸<select aria-label="视频生成尺寸" value={chosenSize ?? ''} disabled={locked} onChange={event => { setSize(event.target.value); setError(''); }}>{sizeOptions.map(value => <option key={value} value={value}>{value.startsWith('720p-') ? value.replace('-', ' · ') : value.replace('x', ' × ')}</option>)}</select></label>}</div>
      <button type="submit" className="button primary" disabled={locked || !canGenerate}>生成视频候选</button>
      <p className="muted">{data?.provider.available ? `模型：${data.provider.model}。请求发送到已配置服务，费用由该服务计收。` : data?.provider.detail || '正在读取视频服务配置…'}</p>
      {!data?.provider.available && <a href="/?view=settings" target="_blank" rel="noreferrer">打开视频服务设置</a>}
      <p className="muted">生成不会修改素材或时间线。先观看候选，导入后再通过「添加项目素材」编排。取消仅停止本地等待与下载，提供方任务可能继续运行并计费。</p>
      <button type="button" className="button secondary" disabled={locked} onClick={refresh}>刷新视频候选</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {data && !data.jobs.length && <p className="muted">还没有生成候选。</p>}
    {data?.jobs.map(job => <article data-video-generation={job.id} key={job.id}>
      <strong>{job.params.prompt}</strong><p role="status">{statusNames[job.status]} · {Math.round((job.progress || 0) * 100)}%{job.remote ? ` · 提供方任务 ${job.remote.id}` : ''}</p>
      {['queued', 'running'].includes(job.status) && <button type="button" className="button secondary" onClick={() => cancel(job)}>取消视频生成</button>}
      {job.error && <p role="alert">{job.error}</p>}
      {job.status === 'completed' && job.result?.path && <><video aria-label="生成视频预览" controls playsInline preload="metadata" src={fileUrl(job.result.path)} />
        <p>{job.result.width} × {job.result.height} · {job.result.duration.toFixed(2)} 秒</p>
        <div className="button-row"><button type="button" className="button primary" disabled={locked || dirty || project.assets.some(asset => asset.path === job.result.path)} onClick={() => onImport(job)}>{project.assets.some(asset => asset.path === job.result.path) ? '已导入项目' : '采纳为项目素材'}</button><a className="button secondary" href={downloadUrl(job.result.path)} download>下载生成视频</a></div>
        {dirty && <p role="status">请先保存编排，再采纳视频；当前草稿已保留。</p>}</>}
    </article>)}
  </section>;
}
