import React, { useEffect, useRef, useState } from 'react';
import { api, fileUrl, statusNames } from './api';

export default function MotionImages({ projectId, selected, editable, onUse, notify }) {
  const [data, setData] = useState(null), [error, setError] = useState('');
  const [prompt, setPrompt] = useState(''), [count, setCount] = useState(2), [size, setSize] = useState('1024x1024');
  const [mode, setMode] = useState('generate');
  const [request, setRequest] = useState(0), [busy, setBusy] = useState(false), [preview, setPreview] = useState(null);
  const [broken, setBroken] = useState(() => new Set());
  const mounted = useRef(true), operation = useRef(false);
  const currentUse = useRef(onUse);
  currentUse.current = onUse;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const refresh = () => setRequest(value => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    api(`/design/projects/${projectId}/images`, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setData(result); setError('');
      if (result.jobs.some(job => ['queued', 'running'].includes(job.status))) timer = setTimeout(refresh, 1000);
    }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [projectId, request]);
  const generate = async event => {
    event.preventDefault();
    if (operation.current || !data?.provider.available || !prompt.trim() || (mode === 'edit' && (!editable || selected?.type !== 'image' || data?.provider.edits === false))) return;
    operation.current = true; setBusy(true); setError('');
    try {
      await api('/jobs', { method: 'POST', body: { projectId, type: 'image-generate', params: { prompt, count, size,
        ...(mode === 'edit' ? { referenceImage: selected.src } : {}) } } });
      if (mounted.current) refresh();
    } catch (failure) { if (mounted.current) setError(failure.message); }
    finally { operation.current = false; if (mounted.current) setBusy(false); }
  };
  const useCandidate = async (candidate, mode) => {
    if (operation.current || !editable) return;
    const layerId = mode === 'replace' ? selected?.id : null;
    operation.current = true; setBusy(true); setError('');
    try {
      const result = await api(`/design/projects/${projectId}/images/${encodeURIComponent(candidate.id)}`);
      if (mounted.current && currentUse.current(result, layerId)) notify(layerId ? '图片已替换为草稿，时间和动画已保留，可撤销' : '候选已加入图层，保存动效后生成新版本');
    } catch (failure) { if (mounted.current) setError(failure.message); }
    finally { operation.current = false; if (mounted.current) setBusy(false); }
  };
  const cancel = async job => {
    try { await api(`/jobs/${job.id}/cancel`, { method: 'POST' }); if (mounted.current) refresh(); }
    catch (failure) { if (mounted.current) setError(failure.message); }
  };
  const unavailable = candidate => broken.has(candidate.id);
  const imageFailed = candidate => setBroken(previous => new Set(previous).add(candidate.id));
  return <section className="me-images" aria-label="图像候选">
    <form onSubmit={generate}>
      <h3>生成候选图片</h3>
      <label>生成方式<select aria-label="图像生成方式" value={mode} onChange={event => setMode(event.target.value)}><option value="generate">文字生成</option><option value="edit" disabled={data?.provider.edits === false}>参考所选图片编辑</option></select></label>
      {mode === 'edit' && (selected?.type === 'image' ? <figure className="me-image-reference" aria-label="参考图"><img src={selected.src} alt={`参考图：${selected.name}`} /><figcaption>{selected.name}</figcaption></figure> : <p role="status">请选择一个图片图层作为参考图</p>)}
      <label>{mode === 'edit' ? '编辑要求' : '画面描述'}<textarea aria-label="图像生成描述" rows={3} maxLength={4000} required value={prompt} onChange={event => setPrompt(event.target.value)} placeholder={mode === 'edit' ? '描述要保留的内容，以及要修改的部分' : '描述主体、构图、色彩和风格'} /></label>
      <div className="me-field-grid"><label>候选数量<select aria-label="图像候选数量" value={count} onChange={event => setCount(Number(event.target.value))}>{[1, 2, 3, 4].map(n => <option key={n} value={n}>{n} 张</option>)}</select></label>
        <label>生成尺寸<select aria-label="图像生成尺寸" value={size} onChange={event => setSize(event.target.value)}><option value="1024x1024">方形 1024 × 1024</option><option value="1536x1024">横向 1536 × 1024</option><option value="1024x1536">竖向 1024 × 1536</option></select></label></div>
      <button className="button primary" type="submit" disabled={busy || !data?.provider.available || !prompt.trim() || (mode === 'edit' && (!editable || selected?.type !== 'image' || data?.provider.edits === false))}>{mode === 'edit' ? '生成编辑候选' : '生成图像候选'}</button>
      <p className="muted me-hint">{data?.provider.available ? `模型：${data.provider.model}。请求发送到已配置服务，费用由该服务计收。` : data?.provider.detail || '正在读取图像服务配置…'}</p>
      {!data?.provider.available && <a href="/?view=settings" target="_blank" rel="noreferrer">打开图像服务设置</a>}
      {data?.provider.edits === false && <p role="status">当前 fal 模型仅支持文字生成，不支持参考图编辑。</p>}
      {mode === 'edit' && <p className="muted me-hint">提交时的原图会发送到已配置服务，模型须支持参考图编辑。生成不会修改原图；选择候选后再采纳。</p>}
      <p className="muted me-hint">候选仅供预览，采纳后进入草稿。替换保留所选图片的时间、大小、位置和关键帧；保存后创建新版本。</p>
      {selected?.type === 'image' && <p className="me-hint">替换目标：{selected.name}{selected.locked ? '（已锁定）' : ''}</p>}
      <button type="button" className="button secondary" onClick={refresh}>刷新候选</button>
    </form>
    <div className="me-image-results">
      {error && <p role="alert">{error}</p>}
      {data && !data.jobs.length && <p className="muted">还没有候选。填写画面描述并生成，完成后在这里预览和选择。</p>}
      {data?.jobs.map(job => <article className="me-image-batch" key={job.id} data-image-job={job.id}>
        <div className="me-image-status"><strong>{job.params.prompt}</strong><span>{job.params.reference ? '参考图编辑' : '文字生成'}</span><span role="status">{statusNames[job.status]}</span>{['queued', 'running'].includes(job.status) && <button type="button" className="button secondary" onClick={() => cancel(job)}>取消生成</button>}</div>
        {job.error && <p role="alert">{job.error}</p>}
        <div className="me-image-grid">{job.result?.candidates.map((candidate, index) => <figure key={candidate.id} data-image-candidate={candidate.id}>
          <button type="button" className="me-image-preview" aria-label={`预览候选 ${index + 1}`} onClick={() => setPreview(candidate)} disabled={unavailable(candidate)}><img src={fileUrl(candidate.path)} alt={`候选 ${index + 1}`} onError={() => imageFailed(candidate)} /></button>
          <figcaption>{candidate.width} × {candidate.height}{unavailable(candidate) && <span role="alert"> · 图片不可读，请重新生成</span>}</figcaption>
          <div className="me-image-actions"><button type="button" className="button secondary" disabled={!editable || busy || unavailable(candidate)} onClick={() => useCandidate(candidate, 'add')}>加入图层</button>
            <button type="button" className="button secondary" disabled={!editable || busy || unavailable(candidate) || selected?.type !== 'image' || selected.locked} onClick={() => useCandidate(candidate, 'replace')}>替换所选图片</button></div>
        </figure>)}</div>
      </article>)}
    </div>
    {preview && <figure className="me-image-large" aria-label="候选预览"><img src={fileUrl(preview.path)} alt="候选大图" /><figcaption>{preview.width} × {preview.height}<button type="button" className="button secondary" onClick={() => setPreview(null)}>关闭候选预览</button></figcaption></figure>}
  </section>;
}
