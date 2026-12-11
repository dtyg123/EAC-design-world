import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT } from './paths.mjs';

export class Store {
  constructor(root = process.env.EAC_DATA_DIR || join(ROOT, '.eac')) {
    this.root = resolve(root);
    this.file = join(this.root, 'state.json');
    this.tail = Promise.resolve();
  }
  async init() {
    await mkdir(this.root, { recursive: true });
    try {
      this.state = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`State file cannot be read: ${error.message}`);
      this.state = { version: 1, projects: [], jobs: [], settings: {
        outputRoot: join(this.root, 'outputs'), ttsVoice: '', quality: 'production',
        pexelsApiKey: '', pixabayApiKey: '', jamendoClientId: '', jianyingDraftRoot: '', imageApiBase: '', imageModel: '', imageApiKey: '', videoApiBase: '', videoModel: '', videoApiKey: '', ttsApiKey: ''
      }};
    }
    this.state.settings = Object.fromEntries(['outputRoot', 'ttsVoice', 'quality',
      'pexelsApiKey', 'pixabayApiKey', 'jamendoClientId', 'jianyingDraftRoot', 'imageApiBase', 'imageModel', 'imageApiKey', 'videoApiBase', 'videoModel', 'videoApiKey', 'ttsApiKey']
      .filter((key) => Object.hasOwn(this.state.settings, key)).map((key) => [key, this.state.settings[key]]));
    this.state.jobs = this.state.jobs.filter((job) => job.type !== 'concat-export');
    for (const project of this.state.projects) {
      delete project.concat;
      delete project.concatHandoff;
    }
    for (const job of this.state.jobs) {
      if (['running', 'queued'].includes(job.status)) {
        job.status = 'failed';
        job.error = '制作进程已中断。项目与已有素材已保留，请重新提交任务。';
      }
    }
    await this.save();
    return this;
  }
  snapshot() { return structuredClone(this.state); }
  enqueue(work) {
    this.tail = this.tail.catch(() => {}).then(work);
    return this.tail;
  }
  save() {
    // Capture only when this write runs: queued saves must include a project
    // committed by an earlier operation, never overwrite it with stale bytes.
    return this.enqueue(() => this.writeState(this.state));
  }
  async writeState(state) {
    const content = JSON.stringify(state, null, 2);
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, content, 'utf8');
      // Windows Defender / search indexers can hold a freshly written file briefly;
      // retry the atomic rename a few times before surfacing EPERM.
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rename(temporary, this.file);
          return;
        } catch (error) {
          if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
          if (attempt >= 4) throw error;
          await new Promise((done) => setTimeout(done, 120 * (attempt + 1)));
        }
      }
    } finally { await rm(temporary, { force: true }); }
  }
  commitProject({ sourceId, expectedRevision, project, insert = false, check = () => {} }) {
    const next = structuredClone(project);
    return this.enqueue(async () => {
      check();
      const source = this.project(sourceId);
      if (source.revision !== expectedRevision) throw new Error('项目已被其他操作修改，请刷新后重试');
      if (insert ? this.state.projects.some(item => item.id === next.id) || next.id === sourceId || next.revision !== 1
        : next.id !== sourceId || next.revision !== expectedRevision + 1) throw new Error('项目提交的 ID 或修订无效');
      const projects = insert ? [next, ...this.state.projects] : this.state.projects.map(item => item.id === sourceId ? next : item);
      // A guide/copy candidate stays private until the atomic file replacement
      // succeeds. Other saves and project edits use this same queue.
      await this.writeState({ ...this.state, projects });
      // Jobs/settings and ordinary project creation can change while writing.
      // Publish this one record by ID, preserving their live objects and order.
      if (insert) this.state.projects.unshift(next);
      else this.state.projects[this.state.projects.findIndex(item => item.id === sourceId)] = next;
      return structuredClone(next);
    });
  }
  project(id) {
    const project = this.state.projects.find((p) => p.id === id);
    if (!project) throw new Error('项目不存在');
    return project;
  }
  review(id) {
    this.project(id);
    return structuredClone(this.state.timelineReviews?.[id] || { revision: 0, threads: [] });
  }
  prepareReview(id, commit) {
    const next = this.review(id);
    if (!Number.isInteger(commit.revision) || next.revision !== commit.revision) throw new Error('批注已被其他操作修改，请刷新后重试');
    commit.mutate(next);
    next.revision++;
    return next;
  }
  updateReview(id, mutate, revision, projectRevision) {
    return this.enqueue(async () => {
      if (projectRevision !== undefined && this.project(id).revision !== projectRevision) throw new Error('时间线修订已变化，请刷新后重新审阅');
      const next = this.prepareReview(id, { mutate, revision });
      this.state.timelineReviews ??= {};
      this.state.timelineReviews[id] = next;
      await this.writeState(this.state);
      return structuredClone(next);
    });
  }
  updateProject(id, fn, expectedRevision, reviewCommit) {
    return this.enqueue(async () => {
      const project = this.project(id);
      if (expectedRevision !== undefined && project.revision !== expectedRevision) {
        throw new Error('项目已被其他操作修改，请刷新后重试');
      }
      const review = reviewCommit ? this.prepareReview(id, reviewCommit) : null;
      const next = structuredClone(project);
      fn(next);
      next.revision++;
      next.updatedAt = new Date().toISOString();
      this.state.projects[this.state.projects.indexOf(project)] = next;
      if (review) { this.state.timelineReviews ??= {}; this.state.timelineReviews[id] = review; }
      await this.writeState(this.state);
      return structuredClone(next);
    });
  }
}
