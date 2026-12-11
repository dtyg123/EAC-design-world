import React, { useEffect, useRef, useState } from 'react';
import { api, downloadUrl, fileUrl, statusNames } from './api';

export default function VoiceGeneration({ project, busy, dirty, onAdopt, notify }) {
  const [data, setData] = useState(null), [readError, setReadError] = useState(''), [error, setError] = useState('');
  const [text, setText] = useState(''), [language, setLanguage] = useState('en-US'), [voice, setVoice] = useState('af_heart'), [speed, setSpeed] = useState(1);
  const [version, setVersion] = useState(0), [submitting, setSubmitting] = useState(false), [mediaErrors, setMediaErrors] = useState({});
  const mounted = useRef(true), operation = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const refresh = () => setVersion(value => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    api(`/projects/${project.id}/voices`, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setData(result); setReadError('');
      if (result.jobs.some(job => ['queued', 'running'].includes(job.status))) timer = setTimeout(refresh, 1000);
    }).catch(failure => { if (!controller.signal.aborted) setReadError(failure.message); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [project.id, version]);
  const selected = data?.provider.languages.find(item => item.id === language);
  const generate = async event => {
    event.preventDefault();
    if (operation.current || !data?.provider.available || !selected || !text.trim() || readError) return;
    operation.current = true; setSubmitting(true); setError('');
    try {
      await api('/jobs', { method: 'POST', body: { projectId: project.id, type: 'voice', params: { provider: 'fal', text, language, voice, speed } } });
      if (mounted.current) { refresh(); notify('已提交 Kokoro 配音，完成后试听并选择是否采纳'); }
    } catch (failure) { if (mounted.current) setError(failure.message); }
    finally { operation.current = false; if (mounted.current) setSubmitting(false); }
  };
  const cancel = async job => {
    try { await api(`/jobs/${job.id}/cancel`, { method: 'POST' }); if (mounted.current) refresh(); }
    catch (failure) { if (mounted.current) setError(failure.message); }
  };
  return <section className="video-generation voice-generation" aria-label="云端配音候选">
    <form onSubmit={generate}>
      <h3>Kokoro 云端配音</h3>
      <label>配音文本<textarea aria-label="云端配音文本" rows={4} required maxLength={data?.provider.maximumText || 5000} value={text} onChange={event => setText(event.target.value)} placeholder="输入与所选语言对应的旁白" /></label>
      <div className="form-row">
        <label>配音语言<select aria-label="云端配音语言" value={language} disabled={!data || submitting} onChange={event => {
          const next = data.provider.languages.find(item => item.id === event.target.value);
          setLanguage(next.id); setVoice(next.voices[0]);
        }}>{data?.provider.languages.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>音色<select aria-label="云端配音音色" value={voice} disabled={!selected || submitting} onChange={event => setVoice(event.target.value)}>{selected?.voices.map(id => <option key={id} value={id}>{id}</option>)}</select></label>
        <label>语速<input aria-label="云端配音语速" type="number" min="0.1" max="5" step="0.1" required value={speed} onChange={event => setSpeed(Number(event.target.value))} /></label>
      </div>
      <button className="button primary" disabled={submitting || !data?.provider.available || Boolean(readError) || !text.trim() || !selected}>生成配音候选</button>
      <p className="muted">{data?.provider.detail || '正在读取云端配音服务…'}</p>
      {!data?.provider.available && <a href="/?view=settings" target="_blank" rel="noreferrer">打开云端配音设置</a>}
      <p className="muted">文本将发送至 fal.ai 并按用量计费。生成后先试听，采纳才会替换项目旁白；原旁白素材仍保留。取消仅停止本地等待与下载，远端任务可能继续运行和计费。</p>
      <button type="button" className="button secondary" onClick={refresh}>刷新配音候选</button>
    </form>
    {(readError || error) && <p role="alert">{readError || error}</p>}
    {data && !data.jobs.length && <p className="muted">还没有云端配音候选。</p>}
    {data?.jobs.map(job => <article data-voice-generation={job.id} key={job.id}>
      <strong>{job.params.text}</strong><p>{job.params.language} · {job.params.voice} · {job.params.speed} 倍速</p>
      <p role="status">{statusNames[job.status]} · {Math.round((job.progress || 0) * 100)}%{job.remote ? ` · 提供方任务 ${job.remote.id}` : ''}</p>
      {['queued', 'running'].includes(job.status) && <button type="button" className="button secondary" onClick={() => cancel(job)}>取消云端配音</button>}
      {job.error && <p role="alert">{job.error}</p>}
      {job.status === 'completed' && job.result?.path && <>
        <audio aria-label="云端配音试听" controls preload="metadata" src={fileUrl(job.result.path)} onError={() => setMediaErrors(previous => ({ ...previous, [job.id]: true }))} />
        {mediaErrors[job.id] && <p role="alert">候选音频无法播放，请检查文件或重新生成。</p>}
        <p>{job.result.duration.toFixed(2)} 秒 · {job.result.sampleRate} Hz · {job.result.channels} 声道</p>
        <div className="button-row"><button type="button" className="button primary" disabled={Boolean(busy) || dirty || Boolean(mediaErrors[job.id]) || project.voicePath === job.result.path} onClick={() => onAdopt(job)}>{project.voicePath === job.result.path ? '已设为项目旁白' : '设为项目旁白'}</button>
          <a className="button secondary" href={downloadUrl(job.result.path)} download>下载配音</a></div>
        {dirty && <p role="status">请先保存编排，再采纳配音；当前草稿已保留。</p>}
      </>}
    </article>)}
    {project.voicePath && <div><strong>当前项目旁白 · {project.voiceInfo?.name || '已有旁白'}</strong><audio key={project.voicePath} aria-label="当前项目旁白试听" controls preload="metadata" src={fileUrl(project.voicePath)} /></div>}
  </section>;
}