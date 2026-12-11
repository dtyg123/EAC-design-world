import React, { useEffect, useRef, useState } from 'react';
import { api, downloadUrl, fileUrl, statusNames } from './api';

export default function VideoGeneration({ project, busy, dirty, onImport, notify }) {
  const [data, setData] = useState(null), [error, setError] = useState('');
  const [prompt, setPrompt] = useState(''), [seconds, setSeconds] = useState(4), [size, setSize] = useState('1280x720');
  const [request, setRequest] = useState(0), [submitting, setSubmitting] = useState(false);
  const mounted = useRef(true), operation = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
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
  const generate = async event => {
    event.preventDefault();
    if (operation.current || !data?.provider.available || !prompt.trim()) return;
    operation.current = true; setSubmitting(true); setError('');
    try {
      await api('/jobs', { method: 'POST', body: { projectId: project.id, type: 'video-generate', params: { prompt, seconds: chosenSeconds, size: chosenSize } } });
      if (mounted.current) { refresh(); notify('已提交视频生成，完成后预览并选择是否导入'); }
    } catch (failure) { if (mounted.current) setError(failure.message); }
    finally { operation.current = false; if (mounted.current) setSubmitting(false); }
  };
  const cancel = async job => {
    try { await api(`/jobs/${job.id}/cancel`, { method: 'POST' }); if (mounted.current) refresh(); }
    catch (failure) { if (mounted.current) setError(failure.message); }
  };
  return <section className="video-generation" aria-label="视频生成候选">
    <form onSubmit={generate}>
      <h3>生成视频候选</h3>
      <label>镜头描述<textarea aria-label="视频生成描述" rows={3} required maxLength={data?.provider.provider === 'fal' ? 1500 : 4000} value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="描述主体、动作、镜头运动、光线和风格" /></label>
      <div className="form-row"><label>时长<select aria-label="视频生成时长" value={chosenSeconds} onChange={event => setSeconds(Number(event.target.value))}>{secondsOptions.map(n => <option key={n} value={n}>{n} 秒</option>)}</select></label>
        <label>生成尺寸<select aria-label="视频生成尺寸" value={chosenSize} onChange={event => setSize(event.target.value)}>{sizeOptions.map(value => <option key={value} value={value}>{value.startsWith('720p-') ? value.replace('-', ' · ') : value.replace('x', ' × ')}</option>)}</select></label></div>
      <button className="button primary" disabled={submitting || !data?.provider.available || !prompt.trim()}>生成视频候选</button>
      <p className="muted">{data?.provider.available ? `模型：${data.provider.model}。请求发送到已配置服务，费用由该服务计收。` : data?.provider.detail || '正在读取视频服务配置…'}</p>
      {!data?.provider.available && <a href="/?view=settings" target="_blank" rel="noreferrer">打开视频服务设置</a>}
      <p className="muted">生成不会修改素材或时间线。先观看候选，导入后再通过「添加项目素材」编排。取消仅停止本地等待与下载，提供方任务可能继续运行并计费。</p>
      <button type="button" className="button secondary" onClick={refresh}>刷新视频候选</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {data && !data.jobs.length && <p className="muted">还没有生成候选。</p>}
    {data?.jobs.map(job => <article data-video-generation={job.id} key={job.id}>
      <strong>{job.params.prompt}</strong><p role="status">{statusNames[job.status]} · {Math.round((job.progress || 0) * 100)}%{job.remote ? ` · 提供方任务 ${job.remote.id}` : ''}</p>
      {['queued', 'running'].includes(job.status) && <button type="button" className="button secondary" onClick={() => cancel(job)}>取消视频生成</button>}
      {job.error && <p role="alert">{job.error}</p>}
      {job.status === 'completed' && job.result?.path && <><video aria-label="生成视频预览" controls playsInline preload="metadata" src={fileUrl(job.result.path)} />
        <p>{job.result.width} × {job.result.height} · {job.result.duration.toFixed(2)} 秒</p>
        <div className="button-row"><button type="button" className="button primary" disabled={Boolean(busy) || dirty || project.assets.some(asset => asset.path === job.result.path)} onClick={() => onImport(job)}>{project.assets.some(asset => asset.path === job.result.path) ? '已导入项目' : '采纳为项目素材'}</button><a className="button secondary" href={downloadUrl(job.result.path)} download>下载生成视频</a></div>
        {dirty && <p role="status">请先保存编排，再采纳视频；当前草稿已保留。</p>}</>}
    </article>)}
  </section>;
}
