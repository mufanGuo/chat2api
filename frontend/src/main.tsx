import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AudioLines, Clock3, FileText, FolderClosed, Home, Image as ImageIcon,
  LoaderCircle, Menu, Mic, MoreHorizontal, Paperclip, Plus, Search, Send,
  Sparkles, SquarePen, X,
} from 'lucide-react';
import './style.css';

type View = 'home' | 'images' | 'space' | 'scheduled' | 'plugins';
type ChatMessage = { id: string; role: 'user' | 'assistant'; text: string; images?: string[]; files?: string[] };
type Conversation = { id: string; title: string; update_time?: string; gizmo_id?: string };
type Project = { id: string; title: string; instructions?: string; files?: Array<{ id: string; name: string }> };
type Attachment = { file: File; data_url: string };
type LibraryFile = { id: string; name: string; mime: string; size: number; created_at: number };
type Plugin = { id: string; name: string; description: string };
type ScheduledTask = { id: string; title: string; prompt: string; interval_minutes: number; next_run: number; enabled: number; last_run?: number; last_status?: string; last_result?: string };
type ImageRecord = { conversation_id: string; title: string; file_id: string };

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const viewPaths: Record<View, string> = {
  home: '/preview/', images: '/preview/images', space: '/preview/space',
  scheduled: '/preview/scheduled', plugins: '/preview/plugins',
};

function viewFromPath(path: string): View {
  if (path.startsWith('/preview/images')) return 'images';
  if (path.startsWith('/preview/space')) return 'space';
  if (path.startsWith('/preview/scheduled')) return 'scheduled';
  if (path.startsWith('/preview/plugins')) return 'plugins';
  return 'home';
}

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', ...options });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.detail || `请求失败 (${response.status})`);
  }
  return response.json() as Promise<T>;
}

function normalizeConversations(data: any): Conversation[] {
  const items = Array.isArray(data?.items) ? data.items : Array.isArray(data?.conversations) ? data.conversations : [];
  return items.filter((item: any) => item && typeof item.id === 'string').map((item: any) => ({
    id: item.id, title: item.title || '未命名聊天', update_time: item.update_time, gizmo_id: item.gizmo_id,
  }));
}

function normalizeProjects(data: any): Project[] {
  const items = Array.isArray(data?.items) ? data.items : Array.isArray(data?.gizmos) ? data.gizmos : [];
  return items.map((item: any) => ({
    id: item?.gizmo?.id || item?.id || '',
    title: item?.gizmo?.display?.name || item?.gizmo?.name || item?.title || item?.name || '未命名项目',
    instructions: item?.gizmo?.instructions || '',
    files: Array.isArray(item?.files) ? item.files.map((file: any) => ({ id: file.id || '', name: file.name || file.file_name || '文件' })) : [],
  })).filter((item: Project) => item.id);
}

function cleanAssistantText(value: string): string {
  const hasWidgets = /<\/?(?:box|row|text|AsyncImage|Cite|divider)\b/.test(value);
  const clean = value
    .replace(/<AsyncImage\b[^>]*\/>/g, '')
    .replace(/<Cite\b[^>]*\/>/g, '')
    .replace(/<divider\b[^>]*\/>/g, '\n---\n')
    .replace(/<\/?(?:box|row|text)\b[^>]*>/g, '');
  return (hasWidgets ? clean.replace(/^[ \t]+/gm, '') : clean)
    .replace(/\n{3,}/g, '\n\n').trim();
}

function extractParts(message: any, conversationId: string): { text: string; images: string[]; files: string[] } {
  const parts = message?.content?.parts || [];
  const text: string[] = [];
  const images: string[] = [];
  const files: string[] = [];
  for (const part of parts) {
    if (typeof part === 'string') text.push(part);
    else if (part?.content_type === 'text' && typeof part.text === 'string') text.push(part.text);
    else if (part?.content_type?.includes('image') && typeof part?.image_url === 'string') images.push(part.image_url);
    else if (part?.content_type === 'image_asset_pointer' && typeof part?.asset_pointer === 'string') {
      const fileId = /^sediment:\/\/(file_[A-Za-z0-9_-]+)$/.exec(part.asset_pointer)?.[1];
      if (fileId) images.push(`/ui-api/media/conversations/${conversationId}/attachments/${fileId}`);
    }
  }
  for (const attachment of message?.metadata?.attachments || []) {
    if (attachment?.name && !String(attachment?.mime_type || '').startsWith('image/')) files.push(String(attachment.name));
  }
  const cleanText = message?.author?.role === 'assistant' ? cleanAssistantText(text.join('\n')) : text.join('\n');
  return { text: cleanText, images, files };
}

function visibleMessages(items: any[], conversationId: string): ChatMessage[] {
  const result: ChatMessage[] = [];
  for (const message of items) {
    const role = message?.author?.role || message?.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
    if (role === 'assistant' && message?.recipient && message.recipient !== 'all') continue;
    const content = extractParts(message, conversationId);
    if (role === 'tool' && !content.images.length) continue;
    if (role === 'assistant' && !content.text && !content.images.length && !content.files.length) continue;
    if (role === 'assistant' && content.text && !content.images.length) {
      for (let index = result.length - 1; index >= 0 && result[index].role !== 'user'; index--) {
        if (result[index].role === 'assistant' && result[index].text && !result[index].images?.length) result.splice(index, 1);
      }
    }
    result.push({ id: message.id || newId(), role: role === 'tool' ? 'assistant' : role, ...content });
  }
  return result;
}

function normalizeMessages(data: any, conversationId: string): { messages: ChatMessage[]; parentId: string | null } {
  const mapping = data?.mapping;
  if (mapping && typeof mapping === 'object') {
    const chain: any[] = [];
    let node = data.current_node;
    const seen = new Set<string>();
    while (node && mapping[node] && !seen.has(node)) {
      seen.add(node);
      chain.push(mapping[node]);
      node = mapping[node].parent;
    }
    chain.reverse();
    const messages = visibleMessages(chain.map((entry) => entry?.message).filter(Boolean), conversationId);
    return { messages, parentId: data.current_node || null };
  }
  const items = Array.isArray(data?.messages) ? data.messages : [];
  return {
    messages: visibleMessages(items, conversationId),
    parentId: items.at(-1)?.id || null,
  };
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`无法读取 ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function App() {
  const [path, setPath] = useState(window.location.pathname);
  const view = viewFromPath(path);
  const activeConversation = /^\/preview\/c\/([0-9a-fA-F-]{36})$/.exec(path)?.[1] || null;
  const activeProject = /^\/preview\/project\/(g-p-[A-Za-z0-9_-]+)$/.exec(path)?.[1] || null;
  const activePlugin = /^\/preview\/gpt\/(g-[A-Za-z0-9_-]+)$/.exec(path)?.[1] || null;
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [libraryFiles, setLibraryFiles] = useState<LibraryFile[]>([]);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [pluginQuery, setPluginQuery] = useState('');
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [imageItems, setImageItems] = useState<ImageRecord[]>([]);
  const [imagesLoading, setImagesLoading] = useState(false);
  const [taskEditor, setTaskEditor] = useState<string | null>(null);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskPrompt, setTaskPrompt] = useState('');
  const [taskInterval, setTaskInterval] = useState(60);
  const [libraryQuery, setLibraryQuery] = useState('');
  const [libraryBusy, setLibraryBusy] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [parentId, setParentId] = useState<string | null>(null);
  const [name, setName] = useState('用户');
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 570);
  const [addOpen, setAddOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [thinking, setThinking] = useState(false);
  const [imageMode, setImageMode] = useState(false);
  const [webSearch, setWebSearch] = useState(false);
  const [recording, setRecording] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const spaceInput = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const recognition = useRef<any>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const navigate = useCallback((next: string) => {
    window.history.pushState(null, '', next);
    setPath(next);
    setError('');
    setAddOpen(false);
    if (window.innerWidth <= 570) setSidebarOpen(false);
  }, []);

  useEffect(() => {
    const listener = () => setPath(window.location.pathname);
    window.addEventListener('popstate', listener);
    return () => window.removeEventListener('popstate', listener);
  }, []);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('voice') === 'ready') {
      setError('已切换到本机安全入口，请再次点击麦克风开始语音输入。');
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  const refreshConversations = useCallback(async () => {
    const data = await api<any>('/ui-api/conversations?offset=0&limit=100');
    setConversations(normalizeConversations(data));
  }, []);

  useEffect(() => {
    Promise.allSettled([
      api<any>('/ui-api/me').then((data) => setName(data?.name || data?.email || '用户')),
      refreshConversations(),
      api<any>('/ui-api/projects').then((data) => setProjects(normalizeProjects(data))),
    ]).then((results) => {
      if (results.every((result) => result.status === 'rejected')) setError('无法读取账号数据，请检查代理连接或重新登录。');
    });
  }, [refreshConversations]);

  const refreshLibrary = useCallback(async () => {
    const data = await api<{ items: LibraryFile[] }>('/ui-api/library');
    setLibraryFiles(data.items || []);
  }, []);

  useEffect(() => {
    if (view === 'space') void refreshLibrary().catch((cause) => setError(cause.message));
  }, [view, refreshLibrary]);

  useEffect(() => {
    if (view === 'plugins' || activePlugin) void api<{ items: Plugin[] }>('/ui-api/plugins').then((data) => setPlugins(data.items || [])).catch((cause) => setError(cause.message));
  }, [view, activePlugin]);

  useEffect(() => {
    if (view !== 'images') return;
    setImagesLoading(true);
    void api<{ items: ImageRecord[]; partial?: boolean }>('/ui-api/images')
      .then((data) => {
        setImageItems(data.items || []);
        if (data.partial) setError('部分图像暂时无法读取，稍后重新进入图像页可重试。');
      })
      .catch((cause) => setError(cause.message))
      .finally(() => setImagesLoading(false));
  }, [view]);

  const refreshTasks = useCallback(async () => {
    const data = await api<{ items: ScheduledTask[] }>('/ui-api/tasks');
    setTasks(data.items || []);
  }, []);

  useEffect(() => {
    if (view !== 'scheduled') return;
    void refreshTasks().catch((cause) => setError(cause.message));
    const timer = window.setInterval(() => void refreshTasks().catch(() => undefined), 10000);
    return () => window.clearInterval(timer);
  }, [view, refreshTasks]);

  useEffect(() => {
    if (!activeConversation) {
      setMessages([]);
      setParentId(null);
      return;
    }
    let live = true;
    api<any>(`/ui-api/conversations/${activeConversation}`)
      .then((data) => {
        if (!live) return;
        const parsed = normalizeMessages(data, activeConversation);
        setMessages(parsed.messages);
        setParentId(parsed.parentId);
      })
      .catch((cause) => { if (live) setError(cause.message); });
    return () => { live = false; };
  }, [activeConversation]);

  useEffect(() => { bottom.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  async function attachFiles(files: FileList | File[] | null) {
    if (!files?.length) return;
    const next: Attachment[] = [];
    for (const file of Array.from(files).slice(0, 5 - attachments.length)) {
      if (file.size > 8 * 1024 * 1024) { setError(`${file.name} 超过 8 MB`); continue; }
      next.push({ file, data_url: await readFile(file) });
    }
    setAttachments((current) => [...current, ...next]);
    setAddOpen(false);
  }

  async function uploadLibraryFiles(files: FileList | null) {
    if (!files?.length) return;
    setLibraryBusy(true); setError('');
    try {
      for (const file of Array.from(files)) {
        if (file.size > 8 * 1024 * 1024) throw new Error(`${file.name} 超过 8 MB`);
        await api('/ui-api/library', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-request': '1' },
          body: JSON.stringify({ name: file.name, data_url: await readFile(file) }),
        });
      }
      await refreshLibrary();
    } catch (cause) { setError(cause instanceof Error ? cause.message : '上传失败'); }
    finally { setLibraryBusy(false); }
  }

  async function attachLibraryFile(item: LibraryFile) {
    setLibraryBusy(true); setError('');
    try {
      const response = await fetch(`/ui-api/library/${item.id}`, { credentials: 'same-origin' });
      if (!response.ok) throw new Error('无法读取此文件');
      const blob = await response.blob();
      await attachFiles([new File([blob], item.name, { type: item.mime })]);
      navigate('/preview/');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法添加文件'); }
    finally { setLibraryBusy(false); }
  }

  function editTask(item?: ScheduledTask) {
    setTaskEditor(item?.id || 'new');
    setTaskTitle(item?.title || '');
    setTaskPrompt(item?.prompt || '');
    setTaskInterval(item?.interval_minutes || 60);
  }

  async function saveTask() {
    try {
      await api(taskEditor === 'new' ? '/ui-api/tasks' : `/ui-api/tasks/${taskEditor}`, {
        method: taskEditor === 'new' ? 'POST' : 'PATCH',
        headers: { 'content-type': 'application/json', 'x-ui-request': '1' },
        body: JSON.stringify({ title: taskTitle, prompt: taskPrompt, interval_minutes: taskInterval }),
      });
      setTaskEditor(null); setError(''); await refreshTasks();
    } catch (cause) { setError(cause instanceof Error ? cause.message : '保存任务失败'); }
  }

  async function taskAction(item: ScheduledTask, action: 'toggle' | 'run' | 'delete') {
    if (action === 'delete' && !window.confirm(`删除任务“${item.title}”？此操作无法撤销。`)) return;
    try {
      const path = `/ui-api/tasks/${item.id}`;
      await api(action === 'run' ? `${path}/run` : path, {
        method: action === 'run' ? 'POST' : action === 'delete' ? 'DELETE' : 'PATCH',
        headers: { 'content-type': 'application/json', 'x-ui-request': '1' },
        ...(action === 'toggle' ? { body: JSON.stringify({ enabled: !item.enabled }) } : {}),
      });
      await refreshTasks();
    } catch (cause) { setError(cause instanceof Error ? cause.message : '任务操作失败'); }
  }

  async function toggleVoiceInput() {
    if (recording) { recognition.current?.stop(); return; }
    if (!window.isSecureContext) {
      try {
        const result = await api<{ code: string }>('/ui-api/localhost-handoff', {
          method: 'POST', headers: { 'x-ui-request': '1' },
        });
        const returnTo = `${window.location.pathname}?voice=ready`;
        window.location.assign(`http://localhost:5005/preview/claim/${encodeURIComponent(result.code)}?return_to=${encodeURIComponent(returnTo)}`);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '无法打开本机语音入口');
      }
      return;
    }
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setError('当前浏览器不支持语音识别，请使用支持 Web Speech 的浏览器。');
      return;
    }
    const speech = new SpeechRecognition();
    const prefix = draft.trim();
    speech.lang = 'zh-CN';
    speech.interimResults = true;
    speech.continuous = false;
    speech.onresult = (event: any) => {
      const spoken = Array.from(event.results as ArrayLike<any>).map((result: any) => result[0]?.transcript || '').join('');
      setDraft(`${prefix}${prefix && spoken ? ' ' : ''}${spoken}`);
    };
    speech.onerror = (event: any) => {
      setError(event.error === 'not-allowed' ? '请允许浏览器使用麦克风' : `语音识别失败：${event.error || '未知错误'}`);
    };
    speech.onend = () => { setRecording(false); recognition.current = null; };
    try { speech.start(); recognition.current = speech; setRecording(true); setError(''); }
    catch { setError('无法启动语音识别，请检查麦克风'); }
  }

  function speak(text: string) {
    if (!('speechSynthesis' in window)) { setError('当前浏览器不支持朗读'); return; }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'zh-CN';
    window.speechSynthesis.speak(utterance);
  }

  async function submit(override?: string) {
    const text = (override ?? draft).trim();
    if ((!text && !attachments.length) || pending) return;
    setPending(true);
    setError('');
    setDraft('');
    const submitted = attachments;
    setAttachments([]);
    const userMessage: ChatMessage = { id: newId(), role: 'user', text,
      images: submitted.filter((a) => a.file.type.startsWith('image/')).map((a) => a.data_url),
      files: submitted.filter((a) => !a.file.type.startsWith('image/')).map((a) => a.file.name) };
    const assistantId = newId();
    setMessages((current) => [...current, userMessage, { id: assistantId, role: 'assistant', text: '' }]);
    const controller = new AbortController();
    abort.current = controller;
    let newConversation = activeConversation;
    let received = false;
    try {
      const response = await fetch('/ui-api/chat', {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-ui-request': '1' },
        body: JSON.stringify({ message: text, conversation_id: activeConversation,
          parent_message_id: parentId, thinking, image_mode: imageMode, web_search: webSearch,
          project_id: activeProject || conversations.find((item) => item.id === activeConversation)?.gizmo_id || null,
          plugin_id: activePlugin || null,
          attachments: submitted.map((a) => ({ data_url: a.data_url, name: a.file.name })) }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.detail || `发送失败 (${response.status})`);
      }
      if (!response.body) throw new Error('服务没有返回聊天内容');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let answer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';
        for (const event of events) {
          for (const line of event.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const raw = line.slice(6);
            if (raw === '[DONE]') continue;
            let chunk: any;
            try { chunk = JSON.parse(raw); } catch { continue; }
            if (chunk.conversation_id) newConversation = chunk.conversation_id;
            if (chunk.message_id) setParentId(chunk.message_id);
            const delta = chunk.choices?.[0]?.delta?.content;
            if (typeof delta === 'string') {
              received = true;
              answer += delta;
              setMessages((current) => current.map((message) => message.id === assistantId ? { ...message, text: cleanAssistantText(answer) } : message));
            }
          }
        }
      }
      if (!answer) throw new Error('未收到回答，请稍后重试');
      if (newConversation && !activeConversation) navigate(`/preview/c/${newConversation}`);
      await refreshConversations().catch(() => undefined);
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) {
        setError(cause instanceof Error ? cause.message : '发送失败');
        if (!received) {
          setDraft(text);
          setAttachments(submitted);
          setMessages((current) => current.filter((message) => message.id !== userMessage.id && message.id !== assistantId));
        }
      }
    } finally {
      setPending(false);
      abort.current = null;
    }
  }

  const rail: Array<{ view: View; label: string; icon: React.ReactNode }> = [
    { view: 'home', label: '首页', icon: <Home size={20} /> },
    { view: 'images', label: '图像', icon: <ImageIcon size={20} /> },
    { view: 'space', label: '资料空间', icon: <FileText size={20} /> },
    { view: 'scheduled', label: '定时任务', icon: <Clock3 size={20} /> },
    { view: 'plugins', label: '插件', icon: <MoreHorizontal size={20} /> },
  ];
  const title = { home: 'ChatGPT', images: '图像', space: '资料空间', scheduled: '定时任务', plugins: '自定义' }[view];
  const filtered = conversations.filter((item) => item.title.toLowerCase().includes(searchTerm.toLowerCase()));
  const selectedProject = projects.find((item) => item.id === activeProject);
  const selectedPlugin = plugins.find((item) => item.id === activePlugin);
  const projectConversations = conversations.filter((item) => item.gizmo_id === activeProject);

  return <div className="app-shell">
    <nav className="rail" aria-label="应用导航">
      <div className="rail-top">{rail.map((item) => <button key={item.view} type="button" title={item.label}
        aria-label={item.label} className={`rail-button ${view === item.view ? 'active' : ''}`}
        onClick={() => navigate(viewPaths[item.view])}>{item.icon}</button>)}</div>
      <button className="avatar" title={name}>{name.trim().slice(0, 1).toUpperCase()}</button>
    </nav>

    <aside className={`sidebar ${sidebarOpen ? '' : 'collapsed'}`}>
      <div className="sidebar-heading"><strong>{title}</strong><div className="sidebar-tools">
        <button title="搜索" onClick={() => setSearchOpen((value) => !value)}><Search size={18} /></button>
        <button title="显示/隐藏侧边栏" onClick={() => setSidebarOpen(false)}><Menu size={18} /></button>
      </div></div>
      {searchOpen && <input className="sidebar-search" value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="搜索聊天" autoFocus />}
      {view === 'home' ? <>
        <button className="new-chat" onClick={() => navigate('/preview/')}><SquarePen size={18} /> 新聊天</button>
        <div className="sidebar-section"><div className="section-label">项目</div>
          {projects.length ? projects.map((project) => <button key={project.id} className={`side-item ${activeProject === project.id ? 'selected' : ''}`} onClick={() => navigate(`/preview/project/${project.id}`)}><FolderClosed size={16} />{project.title}</button>) : <span className="empty-side">没有项目</span>}</div>
        <div className="sidebar-section grow"><div className="section-label">最近</div>
          {filtered.length ? filtered.map((conversation) => <button key={conversation.id} className={`side-item ${activeConversation === conversation.id ? 'selected' : ''}`} onClick={() => navigate(`/preview/c/${conversation.id}`)}>{conversation.title}</button>) : <span className="empty-side">无聊天</span>}</div>
      </> : <div className="sidebar-section grow"><div className="section-label">{title}</div>
        {view === 'images' && (imageItems.length ? imageItems.slice(0, 20).map((item) => <button key={`${item.conversation_id}-${item.file_id}`} className="side-item" onClick={() => navigate(`/preview/c/${item.conversation_id}`)}><ImageIcon size={16} />{item.title}</button>) : <span className="empty-side">暂无图像</span>)}
        {view === 'space' && (libraryFiles.length ? libraryFiles.map((item) => <button key={item.id} className="side-item" onClick={() => void attachLibraryFile(item)}><FileText size={16} />{item.name}</button>) : <span className="empty-side">暂无文件</span>)}
        {view === 'scheduled' && (tasks.length ? tasks.map((item) => <button key={item.id} className="side-item" onClick={() => document.getElementById(`task-${item.id}`)?.scrollIntoView({ behavior: 'smooth' })}><Clock3 size={16} />{item.title}</button>) : <span className="empty-side">暂无任务</span>)}
        {view === 'plugins' && (plugins.length ? plugins.map((item) => <button key={item.id} className="side-item" onClick={() => navigate(`/preview/gpt/${item.id}`)}><Sparkles size={16} />{item.name}</button>) : <span className="empty-side">暂无账号 GPT</span>)}
      </div>}
      <div className="sidebar-bottom"><Sparkles size={17} /> 使用当前账号</div>
    </aside>

    <main className="main-panel">
      {!sidebarOpen && <button className="restore-sidebar" title="展开侧栏" onClick={() => setSidebarOpen(true)}><Menu size={19} /></button>}
      {view === 'home' ? <>
        <div className="top-actions"><span className="account-name">{name}</span><button title="新聊天" onClick={() => navigate('/preview/')}><SquarePen size={18} /></button></div>
        <div className={`chat-area ${messages.length ? 'has-messages' : ''}`}>
          {(selectedProject || selectedPlugin) && !messages.length && <div className="project-overview">{selectedProject ? <FolderClosed size={28} /> : <Sparkles size={28} />}
            {selectedPlugin && <><h1>{selectedPlugin.name}</h1><p>{selectedPlugin.description || '当前账号可用的 GPT'}</p><p className="muted">在下方输入问题开始使用</p></>}
            {selectedProject && <><h1>{selectedProject.title}</h1>
            {selectedProject.instructions && <p>{selectedProject.instructions}</p>}
            {selectedProject.files?.length ? <div className="project-files">{selectedProject.files.map((file) => <span key={file.id}><FileText size={16} />{file.name}</span>)}</div> : <p className="muted">这个项目尚无文件</p>}
            <h2>项目聊天</h2>{projectConversations.length ? projectConversations.map((item) => <button key={item.id} className="project-chat" onClick={() => navigate(`/preview/c/${item.id}`)}>{item.title}</button>) : <p className="muted">尚无聊天，可在下方开始</p>}
            </>}
          </div>}
          {messages.length ? <div className="message-list">
            {messages.map((message) => <div className={`message ${message.role}`} key={message.id}>
              {message.role === 'assistant' && <div className="message-avatar"><Sparkles size={17} /></div>}
              <div className="message-content">{message.role === 'assistant' && message.text ?
                <div className="markdown-body"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{
                  a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
                }}>{message.text}</ReactMarkdown></div> :
                message.text || (pending && message.role === 'assistant' ? <LoaderCircle className="spin" size={18} /> : '')}{message.images?.map((url) => <img key={url} src={url} alt="聊天图片" />)}
                {message.files?.map((name, index) => <span className="message-file" key={`${name}-${index}`}><FileText size={15} />{name}</span>)}
                {message.role === 'assistant' && message.text && <button className="read-aloud" title="朗读回答" onClick={() => speak(message.text)}><AudioLines size={16} /> 朗读</button>}
              </div>
            </div>)}<div ref={bottom} />
          </div> : !selectedProject && !selectedPlugin && <div className="welcome">我们从哪里开始？</div>}
        </div>
        <div className={`composer-wrap ${messages.length ? 'bottom' : ''}`}>
          {error && <div className="error-banner">{error}<button onClick={() => setError('')}><X size={15} /></button></div>}
          <div className="composer">
            {attachments.length > 0 && <div className="attachment-list">{attachments.map((attachment) => <span key={attachment.file.name}><Paperclip size={14} />{attachment.file.name}<button onClick={() => setAttachments((items) => items.filter((item) => item !== attachment))}><X size={13} /></button></span>)}</div>}
            <textarea value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="询问 ChatGPT" rows={1}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void submit(); } }} />
            <div className="composer-actions"><div className="composer-left">
              <div className="add-anchor"><button title="添加文件等内容" className="round" onClick={() => setAddOpen((value) => !value)}><Plus size={20} /></button>
                {addOpen && <div className="add-menu">
                  <button onClick={() => fileInput.current?.click()}><Paperclip size={16} /> 添加照片和文件</button>
                  <button onClick={() => navigate('/preview/space')}><FileText size={16} /> 从资料空间添加</button>
                  <button onClick={() => { setImageMode(true); setWebSearch(false); setAddOpen(false); }}><ImageIcon size={16} /> 创建图像</button>
                  <button onClick={() => { setWebSearch(true); setImageMode(false); setAddOpen(false); }}><Search size={16} /> 网页搜索</button>
                  <button onClick={() => { setThinking(true); setAddOpen(false); }}><Sparkles size={16} /> 思考一下</button>
                </div>}
              </div>
              <input ref={fileInput} type="file" multiple hidden onChange={(event) => { void attachFiles(event.target.files); event.target.value = ''; }} />
            </div><div className="composer-right">
              <button className={`mode-button ${thinking ? 'on' : ''}`} onClick={() => setThinking((value) => !value)}><Sparkles size={16} /> 思考</button>
              <button title={recording ? '停止语音输入' : '语音输入'} aria-pressed={recording} onClick={() => void toggleVoiceInput()}><Mic size={19} /></button>
              {pending ? <button className="send-button" title="停止生成" onClick={() => abort.current?.abort()}><X size={18} /></button> :
                <button className="send-button" title="发送" onClick={() => void submit()}><Send size={18} /></button>}
            </div></div>
          </div>
          {imageMode && <div className="mode-hint">图像创作模式 <button onClick={() => setImageMode(false)}><X size={14} /></button></div>}
          {webSearch && <div className="mode-hint">网页搜索模式 · 由当前账号执行 <button onClick={() => setWebSearch(false)}><X size={14} /></button></div>}
        </div>
      </> : <section className="feature-page">
        {view === 'images' && <><h1>图像</h1><div className="pill-row"><span className="pill active">热门</span><span className="pill">模板</span></div>
          <div className="image-grid">{['贴纸', '重返 80 年代', '夸张漫画', '动漫', '水下', '室内设计', '应用设计', '3D 头像'].map((prompt, index) => <button key={prompt} className={`image-tile tile-${index}`} onClick={() => { setImageMode(true); setWebSearch(false); navigate('/preview/'); setDraft(`请生成一张${prompt}风格的图像：`); }}>{prompt}</button>)}</div>
          <h2>我的图像</h2>{imagesLoading ? <p className="muted">正在读取账号图像…</p> : imageItems.length ?
            <div className="my-images">{imageItems.map((item) => <button key={`${item.conversation_id}-${item.file_id}`} onClick={() => navigate(`/preview/c/${item.conversation_id}`)}>
              <img src={`/ui-api/media/conversations/${item.conversation_id}/attachments/${item.file_id}`} alt={item.title} loading="lazy" /><span>{item.title}</span>
            </button>)}</div> : <p className="muted">当前账号的近期聊天中没有可显示的生成图像。</p>}</>}
        {view === 'space' && <><h1>资料空间</h1><p className="muted">本机资料空间：文件按当前账号保存，可预览并加入聊天。</p>
          <div className="library-toolbar"><button className="primary-action" disabled={libraryBusy} onClick={() => spaceInput.current?.click()}><Plus size={18} /> {libraryBusy ? '处理中…' : '添加文件'}</button>
            <div className="search-box"><Search size={18} /><input value={libraryQuery} onChange={(event) => setLibraryQuery(event.target.value)} placeholder="搜索文件" /></div></div>
          <input ref={spaceInput} type="file" multiple hidden onChange={(event) => { void uploadLibraryFiles(event.target.files); event.target.value = ''; }} />
          <div className="library-list">{libraryFiles.filter((item) => item.name.toLowerCase().includes(libraryQuery.toLowerCase())).map((item) => <div className="library-row" key={item.id}>
            <FileText size={20} /><div><strong>{item.name}</strong><small>{Math.ceil(item.size / 1024)} KB · {new Date(item.created_at * 1000).toLocaleDateString()}</small></div>
            <a href={`/ui-api/library/${item.id}?inline=1`} target="_blank" rel="noreferrer">预览/下载</a>
            <button disabled={libraryBusy} onClick={() => void attachLibraryFile(item)}>加入聊天</button>
          </div>)}{!libraryFiles.length && <p className="muted">暂无文件，点击“添加文件”上传。</p>}</div></>}
        {view === 'scheduled' && <><h1>定时任务</h1><p className="muted">本机任务：按计划使用当前账号执行提示词，结果保存在此设备。服务重启后请先登录，任务才会继续执行。</p>
          <button className="primary-action" onClick={() => editTask()}><Plus size={18} /> 新建任务</button>
          {taskEditor && <div className="task-editor"><h2>{taskEditor === 'new' ? '新建任务' : '编辑任务'}</h2>
            <label>名称<input value={taskTitle} maxLength={100} onChange={(event) => setTaskTitle(event.target.value)} placeholder="例如：每日摘要" /></label>
            <label>提示词<textarea value={taskPrompt} maxLength={5000} onChange={(event) => setTaskPrompt(event.target.value)} placeholder="任务执行时发送给 ChatGPT 的内容" /></label>
            <label>执行间隔<select value={taskInterval} onChange={(event) => setTaskInterval(Number(event.target.value))}>{[1, 5, 15, 60, 360, 1440].map((minutes) => <option key={minutes} value={minutes}>{minutes < 60 ? `${minutes} 分钟` : `${minutes / 60} 小时`}</option>)}</select></label>
            <div><button className="primary-action" onClick={() => void saveTask()}>保存任务</button><button className="quiet-action" onClick={() => setTaskEditor(null)}>取消</button></div>
          </div>}
          <div className="task-list">{tasks.map((item) => <article className="task-card" id={`task-${item.id}`} key={item.id}><div><h2>{item.title}</h2><p>{item.prompt}</p>
            <small>{item.enabled ? `下次执行：${new Date(item.next_run * 1000).toLocaleString()}` : '已暂停'} · 每 {item.interval_minutes} 分钟</small>
            {item.last_status && <p className="task-result"><strong>上次：{item.last_status}</strong>{item.last_result && <span>{item.last_result}</span>}</p>}</div>
            <div className="task-actions"><button onClick={() => void taskAction(item, 'run')}>立即运行</button><button onClick={() => void taskAction(item, 'toggle')}>{item.enabled ? '暂停' : '继续'}</button><button onClick={() => editTask(item)}>编辑</button><button onClick={() => void taskAction(item, 'delete')}>删除</button></div>
          </article>)}{!tasks.length && !taskEditor && <p className="muted">暂无任务。新建后可在此查看运行结果。</p>}</div></>}
        {view === 'plugins' && <><h1>插件与 GPT</h1><p className="muted">当前账号可使用的 GPT 与本地工具。</p>
          <div className="search-box"><Search size={18} /><input value={pluginQuery} onChange={(event) => setPluginQuery(event.target.value)} placeholder="搜索插件或 GPT" /></div>
          <div className="plugin-grid">{plugins.filter((item) => item.name.toLowerCase().includes(pluginQuery.toLowerCase())).map((item) => <button key={item.id} onClick={() => navigate(`/preview/gpt/${item.id}`)}><Sparkles size={21} /><strong>{item.name}</strong><span>{item.description || '打开并开始聊天'}</span></button>)}
            {['文件分析', '图像生成'].filter((name) => name.includes(pluginQuery)).map((name) => <button key={name} onClick={() => navigate(name === '文件分析' ? '/preview/space' : '/preview/images')}><FileText size={21} /><strong>{name}</strong><span>本地工具</span></button>)}</div>
          {!plugins.length && <p className="muted">当前账号没有固定或最近使用的 GPT。可使用上方本地工具。</p>}</>}
        {error && <div className="feature-error">{error}</div>}
      </section>}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
