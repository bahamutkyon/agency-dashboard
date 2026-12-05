import { useEffect, useMemo, useRef, useState } from "react";
import { getSocket, onReconnect } from "../lib/socket";
import { api, type SessionRecord } from "../lib/api";
import { modelLabel } from "../lib/modelLabel";
import { getActiveWorkspace } from "../lib/workspace";
import { MarkdownView } from "./MarkdownView";
import { AgentMemoryModal } from "./AgentMemoryModal";
import { ProjectMemoryModal } from "./ProjectMemoryModal";
import { ActionApprovalCard } from "./ActionApprovalCard";
import { AutorunApprovalCard } from "./AutorunApprovalCard";
import { AutonomyPanel } from "./AutonomyPanel";
import { MessageList } from "./MessageList";
import { Composer } from "./Composer";
import { useAutonomy } from "../hooks/useAutonomy";
import { useWorkflowDetection } from "../hooks/useWorkflowDetection";
import { useMemoDetection } from "../hooks/useMemoDetection";
import { useFileUpload } from "../hooks/useFileUpload";
import { useChatSession, type Msg } from "../hooks/useChatSession";
import { useTemplates } from "../hooks/useTemplates";
import { useNotes } from "../hooks/useNotes";
import { useTags } from "../hooks/useTags";
import { useSessionSummary } from "../hooks/useSessionSummary";
import { useProjects } from "../hooks/useProjects";
import { HandoffCard } from "./HandoffCard";
import { HandoffBar } from "./HandoffBar";
import { withGrillRequest } from "../lib/grillOffer";

interface Props {
  sessionId: string;
  agentId: string;
  agentName: string;
  provider?: "claude" | "codex" | "gemini";
  onStatusChange?: (status: string) => void;
  onOpenAgentById?: (agentId: string) => void;
  onHandoff?: (toAgentId: string, message: string, fromAgentName: string) => void;
  knownAgentIds?: Set<string>;
  agents?: { id: string; name: string; category: string }[];
  onboardingTargetWorkspaceId?: string;
  onMemoApplied?: () => void;
  onAcceptFork?: (toAgentId: string, message: string, fromAgentName: string) => void;
  onOpenSession?: (sessionId: string, agentId: string, title: string) => void;
  /** 對話標題（自動取名或自訂）；標頭顯示，點擊可改名 */
  topic?: string;
  onRename?: (title: string) => void | Promise<void>;
}

function exportMarkdown(agentName: string, sessionId: string, messages: Msg[]) {
  const fmt = (ts: number) => new Date(ts).toLocaleString("zh-TW", { hour12: false });
  const lines = [
    `# ${agentName} 對話紀錄`,
    ``,
    `- Session: \`${sessionId}\``,
    `- 匯出時間: ${fmt(Date.now())}`,
    `- 訊息數: ${messages.length}`,
    ``,
    `---`,
    ``,
  ];
  for (const m of messages) {
    if (m.tool) continue; // 工具 chip 為暫態，不寫入匯出
    const who = m.role === "user" ? "🧑 我" : m.role === "assistant" ? `🤖 ${agentName}` : "⚙️ 系統";
    lines.push(`## ${who} · ${fmt(m.ts)}`);
    lines.push("");
    lines.push(m.content);
    lines.push("");
  }
  const md = lines.join("\n");
  const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  a.href = url;
  a.download = `${agentName}-${stamp}.md`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function ChatWindow({
  sessionId, agentId, agentName, provider, onStatusChange, onOpenAgentById, onHandoff,
  knownAgentIds, agents, onboardingTargetWorkspaceId, onMemoApplied, onAcceptFork, onOpenSession, topic, onRename,
}: Props) {
  const [editingTitle, setEditingTitle] = useState<string | null>(null);
  const commitTitle = async () => {
    const t = (editingTitle ?? "").trim();
    setEditingTitle(null);
    if (t && t !== topic) { try { await onRename?.(t); } catch { alert("改名失敗，請稍後再試"); } }
  };
  const [input, setInput] = useState("");
  const [showMemory, setShowMemory] = useState(false);
  const [showProjectMemory, setShowProjectMemory] = useState(false);
  const [showProjectDropdown, setShowProjectDropdown] = useState(false);
  const [sessionProjectId, setSessionProjectId] = useState<string | null | undefined>(undefined);
  const [dismissedForks, setDismissedForks] = useState<Set<number>>(new Set());
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const projectDropdownRef = useRef<HTMLDivElement>(null);

  // 專案清單
  const workspaceId = getActiveWorkspace();
  const { projects, create: createProject, refresh: refreshProjects } = useProjects(workspaceId);

  // 對話核心狀態與 socket 串流抽到 useChatSession。
  const { messages, setMessages, status, setStatus, autoInjectedNotes, scrollerRef, model, setModel } =
    useChatSession(sessionId, agentName, onStatusChange);
  // 本 session 帶的 --effort（null＝模型預設），從 session 紀錄 hydrate。
  const [effort, setEffort] = useState<string | null>(null);
  // 範本 / 筆記 / 標籤 / 摘要 各自的 hook。
  const { showPicker, setShowPicker, pickerFilter, setPickerFilter, visibleTemplates, insertTemplate } =
    useTemplates(agentId, setInput, inputRef);
  const { notes, showNotePicker, setShowNotePicker, attachNote } = useNotes(setInput, inputRef);
  const { tags, setTags, tagInput, setTagInput, addTag, removeTag } = useTags(sessionId);
  const { summary, summarizing, summarize, clearSummary } = useSessionSummary(sessionId);

  // 載入歷史：一次 hydrate 訊息、標籤、狀態（橫跨 useChatSession + useTags）。
  useEffect(() => {
    let cancelled = false;
    api.session(sessionId).then((rec: SessionRecord) => {
      if (cancelled) return;
      setMessages(rec.messages || []);
      setTags(rec.tags || []);
      if (rec.status) setStatus(rec.status);
      setSessionProjectId(rec.projectId ?? null);
      setModel(rec.liveModel ?? null);
      setEffort(rec.effort ?? null);
    }).catch(() => {});
    // 斷線重連：斷線期間的回覆不會重播，重抓訊息與狀態（不然要手動刷新才看得到）
    const offReconnect = onReconnect(() => {
      api.session(sessionId).then((rec: SessionRecord) => {
        if (cancelled) return;
        setMessages(rec.messages || []);
        if (rec.status) setStatus(rec.status);
      }).catch(() => {});
    });
    return () => { cancelled = true; offReconnect(); };
  }, [sessionId]);

  // 點擊下拉外部時關閉
  useEffect(() => {
    if (!showProjectDropdown) return;
    const handler = (e: MouseEvent) => {
      if (projectDropdownRef.current && !projectDropdownRef.current.contains(e.target as Node)) {
        setShowProjectDropdown(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showProjectDropdown]);

  // 指派 session 到專案（或取消）
  const assignProject = async (projectId: string | null) => {
    setShowProjectDropdown(false);
    await api.setSessionProject(sessionId, projectId);
    setSessionProjectId(projectId);
  };

  // 新建專案並立即指派
  const createAndAssign = async () => {
    setShowProjectDropdown(false);
    const name = window.prompt("新專案名稱：");
    if (!name?.trim()) return;
    const project = await createProject(name.trim());
    await api.setSessionProject(sessionId, project.id);
    setSessionProjectId(project.id);
    await refreshProjects();
  };

  // detect agent IDs the orchestrator (or anyone) recommends — anything in
  // backticks that matches a known agent id. Only shown for orchestrator chats
  // because that's the only place this UX makes sense.
  const recommendedAgents = useMemo(() => {
    if (agentId !== "agents-orchestrator" || !knownAgentIds) return [];
    const seen = new Set<string>();
    const re = /`([a-z0-9][a-z0-9-_]+)`/gi;
    for (const m of messages) {
      if (m.role !== "assistant") continue;
      let match;
      while ((match = re.exec(m.content)) !== null) {
        const id = match[1];
        if (knownAgentIds.has(id)) seen.add(id);
      }
    }
    return Array.from(seen);
  }, [messages, agentId, knownAgentIds]);

  const openAll = () => {
    if (!onOpenAgentById) return;
    recommendedAgents.forEach((id) => onOpenAgentById(id));
  };

  // detect MEMO block in latest assistant message — works in any session
  // (originally tied to onboarding mode, but we also want to recover memos
  // when user reopens an old session from history).
  // 偵測類功能抽成 custom hooks（各自包偵測邏輯 + 動作狀態 + handler）。
  const { detectedMemo, applying, applied, applyMemo } =
    useMemoDetection(messages, sessionId, onboardingTargetWorkspaceId, onMemoApplied);
  const { detectedWorkflow, applyingWf, appliedWf, applyWorkflow } =
    useWorkflowDetection(messages, sessionId);
  const { run: autonomyRun, pending: autonomyPending, busy: autonomyBusy, start: autonomyStart, approvePlan: autonomyApprovePlan, stop: autonomyStop, resume: autonomyResume, sendInput: autonomySendInput, inject: autonomyInject, approveAction, rejectAction, autorunPending, confirmAutorun, dismissAutorun } =
    useAutonomy(sessionId);

  // 送出一句話（樂觀顯示＋emit；busy 時由伺服器佇列）。輸入框送出與「🔁 交接」鈕共用這條路徑。
  // handoff=true（交接鈕）：伺服器強制交接——PM 沒照格式寫交接單也會拿它的回覆開新對話。
  const sendText = (text: string, opts: { handoff?: boolean } = {}) => {
    setMessages((prev) => [...prev, { role: "user", content: text, ts: Date.now() }]);
    getSocket().emit("session:send", opts.handoff ? { sessionId, text, handoff: true } : { sessionId, text });
  };

  // 🔥 先拷問：只對下一則訊息生效（送出後自動關閉）
  const [grillNext, setGrillNext] = useState(false);
  const send = () => {
    const text = input.trim();
    if (!text) return;
    sendText(grillNext ? withGrillRequest(text) : text);
    setInput("");
    setGrillNext(false);
  };

  // 專案經理一句話交接：本場是否已交接（來源場次）、收到交接事件後重抓交接卡、伺服器回報的交接失敗。
  const [handedOff, setHandedOff] = useState(false);
  const [handoffReload, setHandoffReload] = useState(0);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  useEffect(() => {
    setHandedOff(false);
    setHandoffError(null);
    if (agentId !== "agents-orchestrator") return;
    let alive = true;
    api.sessionHandoff(sessionId).then((r) => { if (alive) setHandedOff(!!r.handedOffTo); }).catch(() => {});
    const sock = getSocket();
    const onDone = (e: { fromId: string }) => {
      if (e.fromId !== sessionId) return;
      setHandedOff(true);
      setHandoffError(null);
      setHandoffReload((k) => k + 1);
    };
    const onFailed = (e: { fromId: string; error?: string }) => {
      if (e.fromId === sessionId) setHandoffError(e.error || "開新對話失敗");
    };
    sock.on("session:handoff", onDone);
    sock.on("session:handoff_failed", onFailed);
    return () => {
      alive = false;
      sock.off("session:handoff", onDone);
      sock.off("session:handoff_failed", onFailed);
    };
  }, [sessionId, agentId]);

  // Edit & resend: trim everything from the chosen user message onwards,
  // load it back into the input, ready to edit + send.
  const editAndResend = (idx: number) => {
    const m = messages[idx];
    if (m.role !== "user") return;
    setMessages((prev) => prev.slice(0, idx));
    setInput(m.content);
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  // Regenerate: drop the assistant message at idx, find the preceding user
  // message, and resend it.
  const regenerate = (idx: number) => {
    const m = messages[idx];
    if (m.role !== "assistant" || m.partial) return;
    // find previous user message
    let userIdx = idx - 1;
    while (userIdx >= 0 && messages[userIdx].role !== "user") userIdx--;
    if (userIdx < 0) return;
    const userText = messages[userIdx].content;
    setMessages((prev) => prev.slice(0, idx));
    getSocket().emit("session:send", { sessionId, text: userText });
  };

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); } catch {}
  };

  const { dragActive, setDragActive, uploading, handleFiles, handlePaste } = useFileUpload(setInput, inputRef);

  // 目前 session 歸屬的專案物件
  const currentProject = sessionProjectId
    ? projects.find((p) => p.id === sessionProjectId) ?? null
    : null;

  return (
    <>
      {showMemory && (
        <AgentMemoryModal
          sessionId={sessionId}
          agentId={agentId}
          agentName={agentName}
          onClose={() => setShowMemory(false)}
        />
      )}
      {showProjectMemory && currentProject && (
        <ProjectMemoryModal
          project={currentProject}
          onClose={() => setShowProjectMemory(false)}
          onSaved={(updated) => {
            // 更新本地 projects 快取中的記憶
            void refreshProjects();
          }}
        />
      )}
    <div
      className="flex flex-col h-full relative"
      onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
      onDragLeave={(e) => {
        // only reset when leaving the container, not bubbling from children
        if (e.currentTarget === e.target) setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        if (e.dataTransfer.files.length > 0) handleFiles(e.dataTransfer.files);
      }}
      onPaste={handlePaste}
    >
      {dragActive && (
        <div className="absolute inset-0 z-40 bg-accent/20 border-4 border-dashed border-accent flex items-center justify-center pointer-events-none">
          <div className="text-center">
            <div className="text-5xl mb-2">📎</div>
            <div className="text-lg font-medium text-white">放開上傳檔案</div>
            <div className="text-xs text-zinc-300 mt-1">圖片 / 文件 / 程式碼 都可以(上限 10MB)</div>
          </div>
        </div>
      )}
      {uploading && (
        <div className="absolute top-2 right-2 z-30 bg-zinc-900 border border-zinc-700 rounded px-3 py-1 text-xs text-zinc-300">
          上傳中…
        </div>
      )}
      <div className="px-4 py-2 border-b border-zinc-800 flex items-center justify-between bg-panel">
        <div>
          <div className="text-sm font-medium flex items-center gap-2">
            {agentName}
            {provider && (
              <span className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${
                provider === "codex" ? "bg-emerald-900/60 text-emerald-300" :
                provider === "gemini" ? "bg-sky-900/60 text-sky-300" :
                "bg-violet-900/60 text-violet-300"
              }`}>
                {provider === "codex" ? "🤖 Codex" : provider === "gemini" ? "✨ Gemini" : "🧠 Claude"}
              </span>
            )}
          </div>
          {editingTitle !== null ? (
            <input
              autoFocus
              value={editingTitle}
              onChange={(e) => setEditingTitle(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => { if (e.key === "Enter") commitTitle(); if (e.key === "Escape") setEditingTitle(null); }}
              className="text-xs bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-zinc-200 w-64"
              maxLength={60}
              aria-label="對話標題"
            />
          ) : (
            <button
              type="button"
              onClick={() => onRename && setEditingTitle(topic || "")}
              className="text-xs text-zinc-400 hover:text-zinc-200 text-left"
              title={onRename ? "點一下改名" : `session: ${sessionId}`}
            >
              {topic || "（未命名對話，回覆一輪後會自動取名）"}{onRename && <span className="ml-1 text-zinc-600">✎</span>}
            </button>
          )}
        </div>
        <div className="flex items-center gap-3">
          {/* === 專案選擇器 === */}
          <div className="relative" ref={projectDropdownRef}>
            <button
              onClick={() => setShowProjectDropdown((v) => !v)}
              className="text-xs px-2 py-1 bg-zinc-800 hover:bg-zinc-700 rounded text-zinc-300 flex items-center gap-1"
              title="指派此對話到專案"
            >
              📁 {currentProject ? currentProject.name : "未分類"} ▾
            </button>
            {showProjectDropdown && (
              <div className="absolute right-0 top-full mt-1 z-30 bg-zinc-900 border border-zinc-700 rounded shadow-xl min-w-[180px] py-1">
                {projects.map((p) => (
                  <button
                    key={p.id}
                    onClick={() => assignProject(p.id)}
                    className={`w-full text-left text-xs px-3 py-1.5 hover:bg-zinc-800 flex items-center gap-1.5 ${
                      sessionProjectId === p.id ? "text-accent font-medium" : "text-zinc-300"
                    }`}
                  >
                    📁 {p.name}
                    {sessionProjectId === p.id && <span className="ml-auto text-accent">✓</span>}
                  </button>
                ))}
                {projects.length > 0 && <div className="my-1 border-t border-zinc-800" />}
                <button
                  onClick={() => void createAndAssign()}
                  className="w-full text-left text-xs px-3 py-1.5 hover:bg-zinc-800 text-emerald-400"
                >
                  ＋ 新專案
                </button>
                {sessionProjectId && (
                  <button
                    onClick={() => void assignProject(null)}
                    className="w-full text-left text-xs px-3 py-1.5 hover:bg-zinc-800 text-zinc-500"
                  >
                    ✕ 取消歸屬（未分類）
                  </button>
                )}
              </div>
            )}
          </div>
          {/* 專案記憶入口（僅當已歸屬時顯示） */}
          {currentProject && (
            <button
              onClick={() => setShowProjectMemory(true)}
              className="text-xs px-2 py-1 bg-zinc-800 hover:bg-zinc-700 rounded text-zinc-300"
              title={`看/編輯「${currentProject.name}」的專案記憶`}
            >
              📁 專案記憶
            </button>
          )}
          <button
            onClick={() => setShowMemory(true)}
            className="text-xs px-2 py-1 bg-zinc-800 hover:bg-zinc-700 rounded text-zinc-300"
            title={`看/編輯 ${agentName} 對你的記憶(跨對話注入給 TA)`}
          >
            📝 記憶
          </button>
          <button
            onClick={summarize}
            disabled={summarizing || messages.length < 2}
            className="text-xs px-2 py-1 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 rounded text-zinc-300"
            title="產生對話摘要"
          >
            {summarizing ? "✨ 摘要中…" : "✨ 摘要"}
          </button>
          <button
            onClick={() => exportMarkdown(agentName, sessionId, messages)}
            className="text-xs px-2 py-1 bg-zinc-800 hover:bg-zinc-700 rounded text-zinc-300"
            title="下載對話為 Markdown 檔"
          >
            匯出 .md
          </button>
          <div className="flex items-center gap-2 text-xs">
            <span
              className={`inline-block w-2 h-2 rounded-full ${
                status === "busy" ? "bg-amber-400 animate-pulse" :
                status === "starting" ? "bg-sky-400 animate-pulse" :
                status === "error" ? "bg-rose-500" :
                status === "closed" ? "bg-zinc-600" :
                "bg-emerald-400"
              }`}
            />
            <span className="text-zinc-400">{status}</span>
            {model && (
              <span
                className="ml-1 px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 font-mono"
                title={`實際模型：${model}${effort ? `（effort ${effort}）` : "（effort：模型預設）"}`}
              >
                {modelLabel(model)}{effort ? ` · ${effort}` : ""}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="px-4 py-1.5 border-b border-zinc-800 bg-panel/50 flex items-center gap-2 flex-wrap">
        <span className="text-[11px] text-zinc-500">標籤:</span>
        {tags.map((t) => (
          <span key={t} className="text-[11px] bg-zinc-800 text-zinc-300 rounded-full pl-2 pr-1 py-0.5 flex items-center gap-1">
            #{t}
            <button onClick={() => removeTag(t)} className="text-zinc-500 hover:text-rose-400 px-1">×</button>
          </span>
        ))}
        <input
          className="text-[11px] bg-zinc-900 px-2 py-0.5 rounded w-32 focus:outline-none focus:ring-1 focus:ring-accent"
          placeholder="+ 新增標籤"
          value={tagInput}
          onChange={(e) => setTagInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); addTag(); }
            if (e.key === "Escape") setTagInput("");
          }}
          onBlur={addTag}
        />
      </div>
      {recommendedAgents.length > 0 && onOpenAgentById && !detectedWorkflow && (
        <div className="px-4 py-2 bg-gradient-to-r from-accent/20 to-violet-500/20 border-b border-accent/30 flex items-center justify-between gap-3">
          <div className="text-xs">
            <span className="text-zinc-300">專案經理推薦團隊({recommendedAgents.length} 位):</span>
            <span className="ml-2 text-zinc-400 text-[11px] font-mono">
              {recommendedAgents.slice(0, 4).join(", ")}{recommendedAgents.length > 4 ? "…" : ""}
            </span>
          </div>
          <button
            onClick={openAll}
            className="text-xs px-3 py-1 rounded bg-accent hover:bg-violet-500 text-white whitespace-nowrap"
          >
            一鍵全部開啟
          </button>
        </div>
      )}
      {detectedWorkflow && (
        <div className="px-4 py-3 bg-gradient-to-r from-amber-500/20 to-orange-500/20 border-b border-amber-500/30 flex items-center justify-between gap-3">
          <div className="text-xs">
            <span className="text-zinc-200 font-medium">🔗 偵測到 Workflow 草稿</span>
            <span className="ml-2 text-zinc-400">
              「{detectedWorkflow.name}」· {detectedWorkflow.steps.length} 個步驟
            </span>
          </div>
          <button
            onClick={applyWorkflow}
            disabled={applyingWf || appliedWf}
            className="text-xs px-3 py-1 rounded bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white whitespace-nowrap"
          >
            {appliedWf ? "✓ 已套用 — 去 🔗 自動接力 看" : applyingWf ? "套用中…" : "套用為 Workflow"}
          </button>
        </div>
      )}
      {detectedMemo && (
        <div className="px-4 py-3 bg-gradient-to-r from-emerald-500/20 to-teal-500/20 border-b border-emerald-500/30 flex items-center justify-between gap-3">
          <div className="text-xs">
            <span className="text-zinc-200 font-medium">✨ 偵測到備忘錄草稿</span>
            <span className="ml-2 text-zinc-400">
              ({detectedMemo.length} 字 · 預覽:{detectedMemo.slice(0, 60).replace(/\n/g, " ")}…)
            </span>
          </div>
          <button
            onClick={applyMemo}
            disabled={applying || applied}
            className="text-xs px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white whitespace-nowrap"
          >
            {applied ? "✓ 已套用" : applying ? "套用中…" : "套用到工作區"}
          </button>
        </div>
      )}
      <div className="px-4 py-2 border-b border-zinc-800">
        <AutonomyPanel
          run={autonomyRun}
          busy={autonomyBusy}
          onStart={(goal) => autonomyStart(goal, { policy: "balanced", maxSteps: 12, maxWallMs: 60 * 60 * 1000 })}
          onApprovePlan={autonomyApprovePlan}
          onStop={autonomyStop}
          onResume={autonomyResume}
          onInput={autonomySendInput}
          onInject={autonomyInject}
        />
      </div>
      {autorunPending && (
        <div className="px-4 py-2 border-b border-sky-700/30">
          <AutorunApprovalCard
            goal={autorunPending}
            busy={autonomyBusy}
            onConfirm={confirmAutorun}
            onDismiss={dismissAutorun}
          />
        </div>
      )}
      {autonomyPending.length > 0 && (
        <div className="px-4 py-2 border-b border-zinc-700/30">
          {autonomyPending.map((p) => (
            <ActionApprovalCard
              key={p.id}
              action={p}
              busy={autonomyBusy}
              onApprove={(items) => approveAction(p.id, items)}
              onReject={() => rejectAction(p.id)}
            />
          ))}
        </div>
      )}
      {autoInjectedNotes.length > 0 && (
        <div className="px-4 py-2 bg-emerald-950/30 border-b border-emerald-700/30 text-xs text-emerald-300">
          📚 已自動參考筆記:{autoInjectedNotes.map((n) => n.title).join(" · ")}
        </div>
      )}
      {summary && (
        <div className="px-4 py-3 bg-amber-950/30 border-b border-amber-800/30 relative">
          <button
            onClick={clearSummary}
            className="absolute top-2 right-2 text-zinc-500 hover:text-zinc-200 text-sm"
            title="關閉"
          >×</button>
          <div className="text-xs text-amber-300 mb-1">✨ 對話摘要</div>
          <MarkdownView className="text-zinc-200">{summary}</MarkdownView>
        </div>
      )}
      {agentId === "agents-orchestrator" && (
        <>
          <HandoffCard sessionId={sessionId} onOpenSession={onOpenSession} reloadKey={handoffReload}
            canEdit={!messages.some((m) => m.role === "user")} />
          <HandoffBar sessionId={sessionId} messages={messages} status={status} handedOff={handedOff}
            failError={handoffError}
            onSend={(text) => { setHandoffError(null); sendText(text, { handoff: true }); }} />
        </>
      )}
      <MessageList
        scrollerRef={scrollerRef}
        messages={messages}
        agentName={agentName}
        agents={agents}
        status={status}
        dismissedForks={dismissedForks}
        onDismissFork={(i) => setDismissedForks((prev) => new Set([...prev, i]))}
        onAcceptFork={onAcceptFork}
        onHandoff={onHandoff}
        onCopy={copy}
        onEditResend={editAndResend}
        onRegenerate={regenerate}
        onQuickReply={agentId === "agents-orchestrator" ? (t) => sendText(t) : undefined}
      />

      {autonomyRun && !["done", "stopped", "budget_exhausted", "error"].includes(autonomyRun.status) && (
        <div className="px-4 py-2 border-t border-emerald-700/30 bg-emerald-950/20 text-xs text-emerald-300">
          🎯 自走中…請用上方插話框跟它說話，或按「喊停」
        </div>
      )}
      <Composer
        input={input}
        setInput={setInput}
        inputRef={inputRef}
        status={status}
        onSend={send}
        showPicker={showPicker}
        setShowPicker={setShowPicker}
        setPickerFilter={setPickerFilter}
        visibleTemplates={visibleTemplates}
        insertTemplate={insertTemplate}
        notes={notes}
        showNotePicker={showNotePicker}
        setShowNotePicker={setShowNotePicker}
        attachNote={attachNote}
        grillNext={grillNext}
        onToggleGrill={agentId === "agents-orchestrator" ? () => setGrillNext((v) => !v) : undefined}
      />
    </div>
    </>
  );
}
