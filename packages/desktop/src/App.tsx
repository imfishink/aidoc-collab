import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  applyAcceptedRevisions, createQuoteAnchor, pushVersionSnapshot,
} from "@aidoc-collab/shared";
import type { ReasonGroup, RejectedSuggestionFeedback, RevisionItem } from "@aidoc-collab/shared";
import {
  Check, ChevronDown, ChevronRight, Eye, FileText, FolderOpen, GitBranch, MessageSquare,
  Moon, PenLine, Send, Sparkles, Sun, Unplug,
} from "lucide-react";
import type { DesktopApi, DesktopSession, DesktopSubmission, DraftRequest } from "../electron/api";
import type { Theme } from "../electron/theme";
import { pendingAiSuggestions, submissionCount, updateSubmissionPhase } from "../electron/review-state";
import type { SubmissionPhase } from "../electron/review-state";
import { demoSession } from "./demo";
import { DocEditor } from "./DocEditor";
import { useAnchoredCards } from "./anchored-cards";
import { humanWorking, individualHumanItems, revisionRange, scanChanges } from "./revisions";
import type { Range } from "./revisions";
import { T3Binding } from "./T3Binding";

declare global {
  interface Window { aidoc?: DesktopApi }
}

const query = new URLSearchParams(window.location.search);
const demo = query.get("demo");
const initial = demo === "ai" || demo === "human" ? demoSession(demo) : null;
const liveVersion = (session: DesktopSession) => session.review.versions
  .find(({ id }) => id === session.review.currentVersionId)!;
const baseOf = (session: DesktopSession) => liveVersion(session).markdown;
const fileName = (path: string) => path.split(/[/\\]/u).at(-1);
const noItems: RevisionItem[] = [];
const noGroups: ReasonGroup[] = [];
const kindLabels = { edit: "改字", insert: "新增", delete: "删除", comment: "纯批注" };

function humanOnly(snapshot: DesktopSession | null) {
  const review = snapshot?.review;
  return {
    items: individualHumanItems(
      review?.activeItems.filter(({ author, status }) => author === "human" && status === "pending") ?? [],
      review?.activeGroups ?? [],
    ),
    rejections: review?.pendingRejections ?? [],
  };
}

interface Draft extends Pick<DraftRequest, "items"> {
  base: string;
  rejections: RejectedSuggestionFeedback[];
}

function submissionStatus({ delivery }: DesktopSubmission, connected: boolean) {
  switch (delivery.status) {
    case "sent":
    case "answered": return "已提交给 AI";
    case "queued": return "已提交，AI 正在排队处理";
    case "unbound": return connected ? "已提交给 AI" : "已保存修订（未连 AI）";
    case "disabled": return "已保存修订（自动通知已关闭）";
    case "uncertain":
    case "failed": return "修订已保存，但未能自动通知 AI，可回会话直接继续";
  }
}

function App() {
  const [theme, setTheme] = useState<Theme>(() => document.documentElement.dataset.theme === "light" ? "light" : "dark");
  const [session, setSession] = useState(initial);
  const [draft, setDraft] = useState(() => humanOnly(initial));
  const [versionId, setVersionId] = useState("");
  const [clean, setClean] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [submissionPhase, setSubmissionPhase] = useState<SubmissionPhase>("idle");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [feedback, setFeedback] = useState("");
  const [rejecting, setRejecting] = useState<{ itemId: string; scope: "item" | "group"; reason: string } | null>(null);
  const [editingRejection, setEditingRejection] = useState<{ id: string; reason: string } | null>(null);
  const sessionRef = useRef(initial);
  const fileStates = useRef(new Map<string, DesktopSession>());
  const pending = useRef(new Map<string, Draft>());
  const saving = useRef(Promise.resolve());
  const closing = useRef(false);
  const workspace = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const documentPath = session?.review.documentPath;
  const api = window.aidoc;

  useLayoutEffect(() => {
    workspace.current?.scrollTo({ top: 0 });
  }, [documentPath]);
  useAnchoredCards(workspace, rail, documentPath);

  function storeSession(next: DesktopSession | null) {
    if (next) fileStates.current.set(next.review.documentPath, next);
    sessionRef.current = next;
    setSession(next);
  }

  function activate(next: DesktopSession, submitted = false) {
    const previous = sessionRef.current;
    const switched = previous?.review.documentPath !== next.review.documentPath;
    const known = fileStates.current.get(next.review.documentPath);
    if (known && next.review.updatedAt < known.review.updatedAt) return;
    const local = pending.current.get(next.review.documentPath);
    if (switched && previous) void flush(previous.review.documentPath).catch(showError);
    storeSession(next);
    if (local && local.base !== baseOf(next)) {
      setFeedback("原稿已在外部变更。当前草稿保留在本窗口，请先核对原稿。");
      if (previous && !switched) {
        storeSession(previous);
        return;
      }
    }
    const hasSuggestions = pendingAiSuggestions(next.review).length > 0;
    setSubmissionPhase((phase) => updateSubmissionPhase(phase, { switched, reviewingAi: hasSuggestions, submitted }));
    setDraft(local?.base === baseOf(next) ? local : humanOnly(next));
    if (switched || previous?.review.currentVersionId !== next.review.currentVersionId) {
      setVersionId("");
      setSelected(null);
      setHovered(null);
      setRejecting(null);
      setEditingRejection(null);
      setStatus("");
      if (switched || pendingAiSuggestions(previous?.review).length === 0) setClean(false);
      if (pendingAiSuggestions(previous?.review).length && !pendingAiSuggestions(next.review).length) setClean(false);
    }
  }

  function showError(error: unknown) {
    setFeedback(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /u, "") : String(error));
  }

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    setTheme(next);
    void api?.setTheme(next).catch(showError);
    if (!query.has("themePreview")) {
      try {
        localStorage.setItem("aidoc.theme", next);
      } catch (error) {
        console.warn("无法写入浏览器主题偏好", error);
      }
    }
  }

  useEffect(() => {
    if (!api) return;
    let received = false;
    const unsubscribe = api.onChange(({ session: incoming, local, submitted }) => {
      if (!incoming || local) return;
      received = true;
      activate(incoming, submitted);
    });
    void api.current().then((existing) => {
      if (!received && existing) activate(existing);
    }).catch(showError);
    function saveBeforeClose(event: BeforeUnloadEvent) {
      if (!pending.current.size) return;
      event.preventDefault();
      event.returnValue = false;
      if (closing.current) return;
      closing.current = true;
      void (async () => {
        while (pending.current.size) {
          for (const path of pending.current.keys()) await flush(path);
        }
        window.close();
      })().catch(showError).finally(() => { closing.current = false; });
    }
    window.addEventListener("beforeunload", saveBeforeClose);
    return () => {
      unsubscribe();
      window.removeEventListener("beforeunload", saveBeforeClose);
    };
  }, [api]);

  function flush(path: string) {
    const task = saving.current.then(async () => {
      const data = pending.current.get(path);
      const known = fileStates.current.get(path);
      if (!data) return;
      if (!api || !known) throw new Error("当前草稿无法保存，请重新打开文档");
      if (data.base !== baseOf(known)) throw new Error("原稿已变更，草稿暂留在当前窗口");
      const next = await api.saveDraft({
        filePath: path, updatedAt: known.review.updatedAt, groups: [], items: data.items,
        pendingRejections: data.rejections.map(({ id, reason }) => ({ id, reason })),
      });
      if (pending.current.get(path) === data) pending.current.delete(path);
      const latest = fileStates.current.get(path);
      if (!latest || next.review.updatedAt >= latest.review.updatedAt) {
        if (sessionRef.current?.review.documentPath === path) {
          storeSession(next);
          setStatus("草稿已保存");
        } else fileStates.current.set(path, next);
      }
    });
    saving.current = task.catch(() => undefined);
    return task;
  }

  function changeDraft(changes: Partial<Omit<Draft, "base">>) {
    if (draftLocked) return;
    const next = { ...draft, ...changes };
    setDraft(next);
    const current = sessionRef.current;
    if (!current || current.review.documentPath === initial?.review.documentPath) return;
    const filePath = current.review.documentPath;
    pending.current.set(filePath, { ...next, base: baseOf(current) });
    setStatus("正在保存…");
    void flush(filePath).catch(showError);
  }

  async function openFile() {
    if (!api) { setFeedback("请在桌面应用中打开本地文件"); return; }
    try {
      if (session) await flush(session.review.documentPath);
      await api.openFile();
    } catch (error) { showError(error); }
  }

  const review = session?.review;
  const currentVersion = session ? liveVersion(session) : undefined;
  const snapshot = review?.versions.find(({ id }) => id === versionId);
  const historical = Boolean(snapshot && snapshot.id !== currentVersion?.id);
  const base = (historical ? snapshot : currentVersion)?.markdown ?? "";
  const snapshotHasAi = snapshot?.items.some(({ author }) => author === "ai");
  const pendingAi = useMemo(() => pendingAiSuggestions(review), [review]);
  const reviewingAi = pendingAi.length > 0;
  const displayMode = (historical ? snapshotHasAi : reviewingAi) ? "ai" : "human";
  const aiItems = useMemo(() => (historical ? snapshot!.items.filter(({ author }) => author === "ai") : pendingAi)
    .map((item) => ({ item, start: revisionRange(base, item)?.start ?? Infinity }))
    .sort((left, right) => left.start - right.start)
    .map(({ item }) => item), [base, historical, pendingAi, snapshot]);
  const humanItems = useMemo(() => historical
    ? individualHumanItems(snapshot!.items.filter(({ author }) => author === "human"), snapshot!.groups)
    : draft.items, [draft.items, historical, snapshot]);
  const showHuman = displayMode === "human" || (historical && humanItems.length > 0);
  const shown = historical ? snapshot!.items : reviewingAi ? pendingAi : humanItems;
  const groups = historical ? snapshot!.groups : reviewingAi ? review!.activeGroups : noGroups;
  const waitingAi = submissionPhase === "waiting_ai";
  const submitting = submissionPhase === "submitting";
  const draftLocked = busy || waitingAi || submitting;
  const canEdit = !historical && !clean && !reviewingAi && !draftLocked;
  const toSubmit = submissionCount(reviewingAi, draft.items, draft.rejections.length);
  const humanView = useMemo(() => displayMode === "human"
    ? humanWorking(base, humanItems.filter(({ status }) => status !== "rejected")) : undefined,
  [base, displayMode, humanItems]);
  const feedbackAnchors = useMemo(() => humanView && !historical && !clean ? draft.rejections.flatMap((feedback) => {
    // 拒绝时原建议仍留在版本历史，可用其中的上下文在当前原稿重新定位。
    const rejected = review?.versions.findLast(({ items }) => items.some(({ id, status }) => id === feedback.itemId && status === "rejected"))
      ?.items.find(({ id }) => id === feedback.itemId);
    const range = rejected && revisionRange(base, rejected);
    return range ? [{ id: feedback.id, range: humanView.toWorking(range) }] : [];
  }) : [], [base, clean, draft.rejections, historical, humanView, review?.versions]);
  const cleanMarkdown = displayMode === "ai"
    ? applyAcceptedRevisions(base, aiItems.filter(({ status }) => status !== "rejected").map((item) => ({ ...item, status: "accepted" }))).markdown
    : humanView?.markdown ?? base;

  function highlight(id: string, origin: "editor" | "panel") {
    setSelected(id);
    const selector = origin === "editor" ? ".reason-panel [data-target]" : ".editor-shell [data-revision]";
    const nodes = workspace.current?.querySelectorAll<HTMLElement>(selector) ?? [];
    const node = [...nodes].find((element) => (origin === "editor" ? element.dataset.target : element.dataset.revision) === id);
    node?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }

  function edit(markdown: string) {
    changeDraft({ items: scanChanges(base, markdown, draft.items) });
  }

  function removeHumanItem(id: string) {
    changeDraft({ items: draft.items.filter((item) => item.id !== id) });
    setSelected(null);
    setHovered(null);
  }

  function comment(range: Range) {
    if (range.start === range.end) { setFeedback("请划选基准原文中的文字来添加批注"); return; }
    const id = "human-" + crypto.randomUUID();
    const anchor = createQuoteAnchor(base, range.start, range.end);
    changeDraft({ items: [...draft.items, {
      id, author: "human", kind: "comment", anchor, originalText: anchor.exact, proposedText: "", status: "pending",
      createdAt: new Date().toISOString(),
    }] });
    setSelected(id);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      [...rail.current?.querySelectorAll<HTMLTextAreaElement>("textarea[data-note]") ?? []]
        .find((input) => input.dataset.note === id)?.focus();
    }));
  }

  async function decide(ids: string[], decision: "accepted" | "rejected", reason?: string) {
    if (!session || historical || !ids.length || busy) return;
    const path = session.review.documentPath;
    setBusy(true);
    setFeedback("");
    try {
      await flush(path);
      const visible = sessionRef.current;
      if (!visible || visible.review.documentPath !== path) return;
      if (initial?.review.documentPath === path) {
        const old = visible.review;
        const selected = new Set(ids);
        const updated = old.activeItems.map((item) => selected.has(item.id) ? { ...item, status: decision } : item);
        const chosen = updated.filter(({ id }) => selected.has(id));
        const result = applyAcceptedRevisions(baseOf(visible), chosen);
        if (result.failedIds.length) throw new Error("修订无法准确定位");
        const versions = old.versions.map((version) => version.id === old.currentVersionId
          ? { ...version, groups: old.activeGroups, items: updated }
          : version);
        const rejections = decision === "rejected" && reason?.trim() ? chosen.map((item) => ({
          id: crypto.randomUUID(), itemId: item.id, originalText: item.originalText, proposedText: item.proposedText,
          reason: reason.trim(), rejectedAt: new Date().toISOString(),
        })) : [];
        activate({ ...visible, review: pushVersionSnapshot({
          ...old, versions, pendingRejections: [...(old.pendingRejections ?? []), ...rejections],
        }, {
          author: "human", summary: decision === "accepted" ? "采纳修订" : "拒绝修订", markdown: result.markdown,
          groups: old.activeGroups, items: updated.filter(({ status }) => status === "pending"),
        }) });
      } else if (api) activate(await api.decide({
        filePath: path, updatedAt: visible.review.updatedAt, ids, status: decision,
        ...(reason === undefined ? {} : { reason }),
      }));
      setRejecting(null);
      setStatus(decision === "accepted" ? "已采纳修订" : "已拒绝修订");
    } catch (error) { showError(error); }
    finally { setBusy(false); }
  }

  async function submit() {
    if (!session || historical || !toSubmit || draftLocked) return;
    const path = session.review.documentPath;
    setSubmissionPhase("submitting");
    setFeedback("");
    try {
      await flush(path);
      const current = sessionRef.current;
      if (!current || current.review.documentPath !== path) return;
      if (path === initial?.review.documentPath) {
        const next = { ...current };
        delete next.waitId;
        activate({ ...next, review: { ...next.review, pendingRejections: [] } }, true);
        setStatus(current.waitId ? "已提交给 AI" : "演示修订已保存");
      } else if (api) {
        setStatus("正在提交…");
        const { items } = humanOnly(current);
        const result = await api.submit({
          filePath: path, updatedAt: current.review.updatedAt, groups: [], items,
          ...(current.waitId ? { waitId: current.waitId } : {}),
        });
        const visible = sessionRef.current?.review;
        if (visible?.latestSubmissionId === result.submissionId && visible.currentVersionId === current.review.currentVersionId) {
          setStatus(submissionStatus(result, !!current.waitId));
        }
      }
    } catch (error) {
      if (sessionRef.current?.review.documentPath === path) {
        setSubmissionPhase((phase) => phase === "submitting" ? "idle" : phase);
        showError(error);
      }
    }
  }

  function continueEditing() {
    setSubmissionPhase("idle");
    setVersionId("");
    setClean(false);
    setStatus("");
  }

  const active = hovered ?? selected;
  const aiGroups = useMemo(() => {
    const groupedItems = new Map<string, RevisionItem[]>();
    for (const item of aiItems) {
      if (!item.groupId) continue;
      const siblings = groupedItems.get(item.groupId);
      if (siblings) siblings.push(item);
      else groupedItems.set(item.groupId, [item]);
    }
    return groupedItems;
  }, [aiItems]);
  const activeGroup = aiItems.find(({ id }) => id === active)?.groupId;
  const linked = useMemo(() => new Set(activeGroup ? aiGroups.get(activeGroup)?.map(({ id }) => id) : []),
    [activeGroup, aiGroups]);
  const title = session?.title ?? (review ? fileName(review.documentPath) : undefined);
  const realPath = review && review.documentPath !== initial?.review.documentPath ? review.documentPath : undefined;
  const inboxConflicts = session?.inboxConflicts ?? 0;
  const inboxQueued = session?.inboxQueued ?? 0;
  const currentLabel = currentVersion?.label ?? "版本历史";
  const themeAction = theme === "dark" ? "切换到亮色模式" : "切换到暗色模式";

  function rejectionForm(item: RevisionItem, siblings: RevisionItem[]) {
    if (rejecting?.itemId !== item.id) return null;
    const ids = rejecting.scope === "group" ? siblings.map(({ id }) => id) : [item.id];
    return <form className="rejection-form" onSubmit={(event) => {
      event.preventDefault();
      void decide(ids, "rejected", rejecting.reason);
    }}>
      <input autoFocus aria-label="拒绝理由" placeholder="理由（选填），回车提交"
        value={rejecting.reason} disabled={busy} onChange={(event) => setRejecting({ ...rejecting, reason: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
          if (event.key === "Escape") setRejecting(null);
        }} />
      <div className="rejection-actions">
        <button className="secondary" type="button" disabled={busy} onClick={() => setRejecting(null)}>取消</button>
        <button className="primary" type="submit" disabled={busy}>
          {rejecting.scope === "group" ? "确认整组拒绝" : "确认拒绝"}
        </button>
      </div>
    </form>;
  }

  const humanCard = (item: RevisionItem) => <section key={item.id} className={"reason-card human-card" + (active === item.id ? " focused" : "")}
    data-reason-tone="human"
    data-target={item.id} onMouseEnter={() => setHovered(item.id)} onMouseLeave={() => setHovered(null)}>
    <div className="human-card-heading">
      <button className="locate-human" type="button" onClick={() => highlight(item.id, "panel")}>
        {item.kind === "comment" ? <MessageSquare size={14} /> : <PenLine size={14} />}
        {kindLabels[item.kind]} <ChevronRight size={13} />
      </button>
      {!historical && <button className="card-remove" type="button" disabled={draftLocked} onClick={() => removeHumanItem(item.id)}>
        {item.kind === "comment" ? "删除" : "撤销"}
      </button>}
    </div>
    <p className="excerpt">{item.kind === "comment" ? item.originalText : item.proposedText || item.originalText}</p>
    <textarea data-note={item.id} rows={1} placeholder="理由（选填）" aria-label={"填写" + kindLabels[item.kind] + "理由"} value={item.note ?? ""}
      readOnly={historical || draftLocked}
      onChange={(event) => changeDraft({ items: draft.items.map((candidate) => candidate.id === item.id ? { ...candidate, note: event.target.value } : candidate) })} />
  </section>;

  return <main className={"app" + (inboxConflicts || inboxQueued ? " has-inbox-conflict" : "")}>
    <header className={"title-bar" + (query.get("platform") === "darwin" ? " mac" : "")}>
      <span className="app-symbol"><FileText size={15} strokeWidth={2} /></span>
      <span>AI协作文档</span>
      <button className="theme-toggle" type="button" title={themeAction} aria-label={themeAction} onClick={toggleTheme}>
        {theme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
      </button>
    </header>
    <div className="toolbar" aria-label="文档工具栏">
      <button type="button" className="control file-control" onClick={() => void openFile()} title={review?.documentPath}>
        <FileText size={18} /><span>{title ?? "打开 Markdown"}</span><ChevronDown size={15} />
      </button>
      <span className="toolbar-separator" />
      <label className="control select-control version-control">
        <GitBranch size={16} />
        <select value={versionId} aria-label="版本历史" disabled={!review} onChange={(event) => {
          setVersionId(event.target.value);
          setSelected(null);
          setHovered(null);
          setRejecting(null);
          setEditingRejection(null);
        }}>
          <option value="">{currentLabel}</option>
          {review?.versions.filter(({ id }) => id !== currentVersion?.id).map((version) => <option value={version.id} key={version.id}>
            {version.label} · {version.summary}
          </option>)}
        </select>
        <ChevronDown size={14} />
      </label>
      <button type="button" className="control view-control" aria-pressed={clean} disabled={!session} onClick={() => setClean(!clean)}>
        <Eye size={18} />纯净预览
      </button>
      <div className="toolbar-spacer" />
      {session && (!historical || waitingAi) && <span role="status" className={"review-stage" + (waitingAi ? " waiting" : reviewingAi ? " pending" : "")}>
        <i aria-hidden="true" />{waitingAi ? "等待 AI 回复中…" : reviewingAi ? "待审 AI 建议 · " + pendingAi.length + " 处" : "人工修订"}
      </span>}
      <T3Binding key={realPath} api={api} filePath={realPath} waiting={Boolean(session?.waitId)} />
      {waitingAi && <button type="button" className="secondary" onClick={continueEditing}>继续编辑</button>}
      {session && !waitingAi && <button type="button" className="primary main-action" disabled={draftLocked || historical || !(reviewingAi ? pendingAi.length : toSubmit)}
        onClick={() => void (reviewingAi ? decide(pendingAi.map(({ id }) => id), "accepted") : submit())}>
        {reviewingAi ? <Check size={17} /> : <Send size={15} />}
        {reviewingAi ? "全部采纳" : "提交给 AI (" + toSubmit + ")"}
      </button>}
    </div>
    {(inboxConflicts > 0 || inboxQueued > 0) && <div className="inbox-conflict" role="status">
      {inboxQueued > 0 && <div>{inboxQueued} 份新一轮建议正在排队。{reviewingAi ? "请先审完当前建议。" : "提交拒绝反馈后继续。"}</div>}
      {inboxConflicts > 0 && <div>{inboxConflicts} 条 AI 建议与当前文档版本不一致。草稿已保留，可请 AI 基于当前版本重新提交。</div>}
    </div>}
    {session ? <div className="workspace" ref={workspace}>
      <DocEditor key={review!.documentPath} base={base} markdown={clean ? cleanMarkdown : humanView?.markdown ?? base}
        items={clean ? noItems : shown} groups={groups} humanView={humanView} feedbackAnchors={feedbackAnchors}
        editable={canEdit} active={active} linked={linked} onHover={setHovered} onFocus={(id) => highlight(id, "editor")}
        onChange={edit} onComment={comment} />
      <aside className="reason-panel" aria-labelledby="reasons-heading">
        <div className="panel-title">
          {displayMode === "ai" ? <Sparkles size={23} /> : <MessageSquare size={22} />}
          <h2 id="reasons-heading">{displayMode === "ai" ? (showHuman ? "修订与理由" : "AI 修订原因") : "人工修订与理由"}</h2>
          {historical && <span className="version-status">{snapshot?.label} 只读</span>}
          {displayMode === "human" && !historical && <span className="panel-count">{humanItems.length} 处</span>}
          {reviewingAi && !historical && <button className="secondary reject-all" type="button" disabled={busy}
            onClick={() => void decide(pendingAi.map(({ id }) => id), "rejected")}>全部拒绝</button>}
        </div>
        <div className="reason-rail" ref={rail}>
          {displayMode === "ai" && aiItems.map((item) => {
            const group = groups.find(({ id }) => id === item.groupId);
            const siblings = (group && aiGroups.get(group.id)) ?? [item];
            const multiple = siblings.length > 1;
            const emphasis = active === item.id ? " focused" : linked.has(item.id) ? " linked" : "";
            return <section key={item.id} data-target={item.id} data-group={group?.id}
              className={"reason-card ai-card" + emphasis} data-reason-tone={group?.color ?? "human"}
              onMouseEnter={() => setHovered(item.id)} onMouseLeave={() => setHovered(null)}>
              <button type="button" className="reason-heading" onClick={() => highlight(item.id, "panel")}>
                {group && <span className="reason-letter">{group.label}</span>}
                <span className="reason-title">{group ? group.title || "原因 " + group.label : kindLabels[item.kind]}</span>
                {!historical && multiple && <span className="reason-count">{siblings.indexOf(item) + 1}/{siblings.length}</span>}
              </button>
              {(!group?.reason || historical || clean) && <p className="ai-excerpt">{item.proposedText || item.originalText}</p>}
              {(group?.reason || item.note) && <p className="reason-copy">{group?.reason || item.note}</p>}
              {group?.humanFeedback && <div className="human-feedback" data-status={group.humanFeedback.status}>
                {group.humanFeedback.status === "accepted" ? <Check size={14} /> : <MessageSquare size={13} />}
                <span>{group.humanFeedback.message || { accepted: "已采纳你的建议", modified: "部分采纳了你的建议", rejected: "保留原写法" }[group.humanFeedback.status]}</span>
              </div>}
              {historical ? <small className="ai-item-status">{{ pending: "待处理", accepted: "已采纳", rejected: "已拒绝" }[item.status]}</small>
                : <div className="ai-actions">
                  <div className="item-actions">
                    <button type="button" disabled={busy} onClick={() => void decide([item.id], "accepted")}>采纳</button>
                    <button type="button" disabled={busy} onClick={() => setRejecting({ itemId: item.id, scope: "item", reason: "" })}>拒绝</button>
                  </div>
                  {multiple && <div className="group-actions">
                    <button type="button" disabled={busy} onClick={() => void decide(siblings.map(({ id }) => id), "accepted")}>整组采纳</button>
                    <button type="button" disabled={busy} onClick={() => setRejecting({ itemId: item.id, scope: "group", reason: "" })}>整组拒绝</button>
                  </div>}
                </div>}
              {!historical && rejectionForm(item, siblings)}
            </section>;
          })}
          {showHuman && <>
            {!historical && draft.rejections.map((rejection) => <article key={rejection.id} data-target={rejection.id}
              data-reason-tone="rejection"
              className={"reason-card rejected-card" + (active === rejection.id ? " focused" : "")}
              onMouseEnter={() => setHovered(rejection.id)} onMouseLeave={() => setHovered(null)}>
                <h3>{feedbackAnchors.some(({ id }) => id === rejection.id)
                  ? <button className="locate-human" type="button" onClick={() => highlight(rejection.id, "panel")}>
                    <MessageSquare size={14} />拒绝反馈 <ChevronRight size={13} />
                  </button>
                  : "拒绝反馈"}</h3>
                <p className="excerpt">{rejection.proposedText || rejection.originalText}</p>
                {editingRejection?.id === rejection.id ? <form className="rejection-form" onSubmit={(event) => {
                  event.preventDefault();
                  const reason = editingRejection.reason.trim();
                  if (!reason || draftLocked) return;
                  changeDraft({ rejections: draft.rejections.map((item) => item.id === rejection.id ? { ...item, reason } : item) });
                  setEditingRejection(null);
                }}>
                  <input autoFocus aria-label="编辑拒绝理由" value={editingRejection.reason} disabled={draftLocked}
                    onChange={(event) => setEditingRejection({ id: rejection.id, reason: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
                      if (event.key === "Escape") setEditingRejection(null);
                    }} />
                  <div className="rejection-actions">
                    <button className="secondary" type="button" onClick={() => setEditingRejection(null)}>取消</button>
                    <button className="primary" type="submit" disabled={draftLocked || !editingRejection.reason.trim()}>保存理由</button>
                  </div>
                </form> : <>
                  <p className="reason-copy">{rejection.reason}</p>
                  <div className="item-actions">
                    <button type="button" disabled={draftLocked} onClick={() => setEditingRejection({ id: rejection.id, reason: rejection.reason })}>编辑理由</button>
                    <button type="button" disabled={draftLocked}
                      onClick={() => changeDraft({ rejections: draft.rejections.filter(({ id }) => id !== rejection.id) })}>移除理由</button>
                  </div>
                </>}
              </article>)}
            {humanItems.map(humanCard)}
            {!humanItems.length && !draft.rejections.length && <p className="empty-reasons">{historical ? "本版没有人工修订。" : "直接改字，或划选文字添加批注。"}</p>}
          </>}
        </div>
      </aside>
    </div> : <div className="empty-workspace">
      <FileText size={38} />
      <button type="button" className="primary" onClick={() => void openFile()}><FolderOpen size={17} />打开本地 Markdown</button>
      <span><Unplug size={15} />可离线修订，也可从 AI 会话打开文档。</span>
    </div>}
    {(status || feedback) && <div className={"toast" + (feedback ? " error" : "")} role={feedback ? "alert" : "status"}>
      {feedback || status}
      {feedback && <button type="button" onClick={() => setFeedback("")} aria-label="关闭提示">×</button>}
    </div>}
  </main>;
}

export { App };
