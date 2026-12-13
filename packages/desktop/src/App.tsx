import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import {
  applyAcceptedRevisions, createQuoteAnchor, GROUP_COLOR_PALETTE, pushVersionSnapshot,
} from "@aidoc-collab/shared";
import type { GroupColorToken, ReasonGroup, RevisionItem } from "@aidoc-collab/shared";
import {
  Check, ChevronDown, ChevronRight, Eye, FileText, FolderOpen, GitBranch, MessageSquare,
  PenLine, Send, Sparkles, Unplug,
} from "lucide-react";
import type { DesktopApi, DesktopSession, DesktopSubmission, DraftRequest } from "../electron/api";
import { demoSession } from "./demo";
import { DocEditor, itemTarget } from "./DocEditor";
import { humanWorking, scanChanges } from "./revisions";
import type { Range } from "./revisions";
import { T3Binding } from "./T3Binding";

declare global {
  interface Window { aidoc?: DesktopApi }
}

const query = new URLSearchParams(window.location.search);
const demo = query.get("demo");
const initial = demo === "ai" || demo === "human" ? demoSession(demo) : null;
const colors = Object.keys(GROUP_COLOR_PALETTE) as GroupColorToken[];
const liveVersion = (session: DesktopSession) => session.review.versions
  .find(({ id }) => id === session.review.currentVersionId)!;
const baseOf = (session: DesktopSession) => liveVersion(session).markdown;
const fileName = (path: string) => path.split(/[/\\]/u).at(-1);
const kindLabels = { edit: "改字", insert: "新增", delete: "删除", comment: "纯批注" };

function humanOnly(snapshot: DesktopSession | null) {
  return {
    groups: snapshot?.review.activeGroups.filter(({ author }) => author === "human") ?? [],
    items: snapshot?.review.activeItems.filter(({ author, status }) => author === "human" && status === "pending") ?? [],
  };
}

interface Draft extends Pick<DraftRequest, "groups" | "items"> {
  base: string;
}

function tint(color: string): CSSProperties {
  return { "--reason-color": color } as CSSProperties;
}

function submissionStatus({ delivery }: DesktopSubmission, connected: boolean) {
  switch (delivery.status) {
    case "sent": return "已保存至 outbox，并通知 T3 原会话";
    case "answered": return "已保存至 outbox，T3 原会话已答复";
    case "queued": return "已保存至 outbox，T3 通知已进入队列";
    case "unbound": return connected ? "已保存至 outbox，并提交给原 AI 会话" : "已保存至 outbox（未绑定 T3）";
    case "disabled": return "已保存至 outbox（T3 自动通知已关闭）";
    case "uncertain": return `已保存至 outbox。T3 回传待确认（${delivery.reason}），可手动回会话继续。`;
    case "failed": return `已保存至 outbox。T3 回传未送达（${delivery.reason}），可手动回会话继续。`;
  }
}

function App() {
  const [session, setSession] = useState(initial);
  const [draft, setDraft] = useState(() => humanOnly(initial));
  const [versionId, setVersionId] = useState("");
  const [historyMode, setHistoryMode] = useState<"ai" | "human" | null>(null);
  const [clean, setClean] = useState(false);
  const [mode, setMode] = useState<"ai" | "human">(demo === "ai" ? "ai" : "human");
  const [selected, setSelected] = useState<string | null>(demo === "ai" ? "A" : null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [feedback, setFeedback] = useState("");
  const [boundPath, setBoundPath] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const sessionRef = useRef(initial);
  const fileStates = useRef(new Map<string, DesktopSession>());
  const pending = useRef(new Map<string, Draft>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saving = useRef(Promise.resolve());
  const api = window.aidoc;

  function storeSession(next: DesktopSession | null) {
    if (next) fileStates.current.set(next.review.documentPath, next);
    sessionRef.current = next;
    setSession(next);
  }

  function activate(next: DesktopSession) {
    const previous = sessionRef.current;
    const switched = previous?.review.documentPath !== next.review.documentPath;
    const hasAi = next.review.activeItems.some(({ author, status }) => author === "ai" && status === "pending");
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
    setDraft(local?.base === baseOf(next) ? local : humanOnly(next));
    if (switched || previous?.review.currentVersionId !== next.review.currentVersionId) {
      setVersionId("");
      setHistoryMode(null);
      setSelected(null);
      setHovered(null);
      setExpanded(null);
      setChecked([]);
      setMode(hasAi ? "ai" : "human");
      setStatus("");
    } else if (!hasAi) setMode("human");
  }

  function showError(error: unknown) {
    setFeedback(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /u, "") : String(error));
  }

  useEffect(() => {
    if (!api) return;
    let received = false;
    const unsubscribe = api.onChange(({ session: incoming, local }) => {
      if (!incoming || local) return;
      received = true;
      activate(incoming);
    });
    void api.current().then((existing) => {
      if (!received && existing) activate(existing);
    }).catch(showError);
    return unsubscribe;
  }, [api]);

  function flush(path: string) {
    clearTimeout(timer.current);
    const task = saving.current.then(async () => {
      const data = pending.current.get(path);
      const known = fileStates.current.get(path);
      if (!api || !data || !known) return;
      if (data.base !== baseOf(known)) throw new Error("原稿已变更，草稿暂留在当前窗口");
      const next = await api.saveDraft({ filePath: path, updatedAt: known.review.updatedAt, groups: data.groups, items: data.items });
      if (pending.current.get(path) === data) pending.current.delete(path);
      if (sessionRef.current?.review.documentPath === path) storeSession(next);
      else fileStates.current.set(path, next);
      setStatus("草稿已保存");
    });
    saving.current = task.catch(() => undefined);
    return task;
  }

  function changeDraft(next: Pick<Draft, "groups" | "items">) {
    setDraft(next);
    const current = sessionRef.current;
    if (!current || current.review.documentPath === initial?.review.documentPath) return;
    const filePath = current.review.documentPath;
    pending.current.set(filePath, { ...next, base: baseOf(current) });
    setStatus("正在保存…");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flush(filePath).catch(showError); }, 150);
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
  const snapshotHasHuman = snapshot?.items.some(({ author }) => author === "human");
  const snapshotMode = snapshotHasAi && !snapshotHasHuman ? "ai" : snapshotHasHuman && !snapshotHasAi ? "human" : snapshot?.author;
  const displayMode = historical ? historyMode ?? snapshotMode : mode;
  const aiItems = (historical ? snapshot!.items : review?.activeItems ?? [])
    .filter(({ author, status }) => author === "ai" && (historical || status === "pending"));
  const humanItems = historical ? snapshot!.items.filter(({ author }) => author === "human") : draft.items;
  const shown = displayMode === "ai" ? aiItems : humanItems;
  const groups = (historical ? snapshot!.groups : displayMode === "ai" ? review?.activeGroups ?? [] : draft.groups)
    .filter(({ author }) => author === displayMode);
  const canEdit = !historical && !clean && displayMode === "human";
  const humanView = displayMode === "human" ? humanWorking(base, humanItems.filter(({ status }) => status !== "rejected")) : undefined;
  const cleanMarkdown = displayMode === "ai"
    ? applyAcceptedRevisions(base, aiItems.filter(({ status }) => status !== "rejected").map((item) => ({ ...item, status: "accepted" }))).markdown
    : humanView?.markdown ?? base;

  function reveal(target: string, origin: "editor" | "panel", itemId?: string) {
    const area = origin === "editor" ? ".reason-panel" : ".editor-shell";
    const key = itemId ? "revision" : "target";
    const node = [...document.querySelectorAll<HTMLElement>(area + " [data-" + key + "]")]
      .find((element) => element.dataset[key] === (itemId ?? target));
    node?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }

  function highlight(target: string, origin: "editor" | "panel", itemId?: string) {
    setSelected(target);
    reveal(target, origin, itemId);
  }

  function hover(target: string | null, origin: "editor" | "panel") {
    setHovered(target);
    if (target) reveal(target, origin);
  }

  function edit(markdown: string) {
    const items = scanChanges(base, markdown, draft.items);
    const used = new Set(items.map(({ groupId }) => groupId));
    changeDraft({ groups: draft.groups.filter(({ id }) => used.has(id)), items });
  }

  function comment(range: Range) {
    if (range.start === range.end) { setFeedback("请划选基准原文中的文字来添加批注"); return; }
    const id = "human-" + crypto.randomUUID();
    const anchor = createQuoteAnchor(base, range.start, range.end);
    changeDraft({ ...draft, items: [...draft.items, {
      id, author: "human", kind: "comment", anchor, originalText: anchor.exact, proposedText: "", status: "pending",
      createdAt: new Date().toISOString(),
    }] });
    setSelected(id);
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLTextAreaElement>("textarea[data-note]")]
      .find((input) => input.dataset.note === id)?.focus());
  }

  function merge() {
    const chosen = new Set(checked);
    if (chosen.size < 2) return;
    const matching = draft.items.filter(({ id }) => chosen.has(id));
    if (matching.length < 2) return;
    const oldIds = new Set(matching.map(({ groupId }) => groupId));
    const relatedGroups = draft.groups.filter(({ id }) => oldIds.has(id));
    const reasons = [...new Set([...relatedGroups.map(({ reason }) => reason), ...matching.map(({ note }) => note)].filter(Boolean))];
    const sequence = Array.from({ length: draft.groups.length + 1 }, (_, index) => index);
    const slot = sequence.find((index) => !draft.groups.some(({ label }) => label === String.fromCharCode(65 + index % 26) + (index < 26 ? "" : String(Math.floor(index / 26) + 1)))) ?? 0;
    const group: ReasonGroup = {
      id: "human-group-" + crypto.randomUUID(),
      label: String.fromCharCode(65 + slot % 26) + (slot < 26 ? "" : String(Math.floor(slot / 26) + 1)),
      color: colors[slot % colors.length]!,
      title: "合并理由", reason: reasons.join("\n"), createdAt: new Date().toISOString(), author: "human",
    };
    const items = draft.items.map((item) => {
      if (!chosen.has(item.id)) return item;
      const updated = { ...item, groupId: group.id };
      delete updated.note;
      return updated;
    });
    const used = new Set(items.map(({ groupId }) => groupId));
    changeDraft({ items, groups: [...draft.groups.filter(({ id }) => used.has(id)), group] });
    setChecked([]);
    setSelected(group.id);
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLTextAreaElement>("textarea[data-reason]")]
      .find((input) => input.dataset.reason === group.id)?.focus());
  }

  async function decide(ids: string[], decision: "accepted" | "rejected") {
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
        activate({ ...visible, review: pushVersionSnapshot({ ...old, versions }, {
          author: "human", summary: decision === "accepted" ? "采纳修订" : "拒绝修订", markdown: result.markdown,
          groups: old.activeGroups, items: updated.filter(({ status }) => status === "pending"),
        }) });
      } else if (api) activate(await api.decide({ filePath: path, updatedAt: visible.review.updatedAt, ids, status: decision }));
      setStatus(decision === "accepted" ? "已采纳修订" : "已拒绝修订");
    } catch (error) { showError(error); }
    finally { setBusy(false); }
  }

  async function submit() {
    if (!session || historical || !draft.items.length || busy) return;
    const path = session.review.documentPath;
    setBusy(true);
    setFeedback("");
    const note = notes[path]?.trim();
    try {
      await flush(path);
      const current = sessionRef.current;
      if (!current || current.review.documentPath !== path) return;
      if (path === initial?.review.documentPath) {
        const next = { ...current };
        delete next.waitId;
        storeSession(next);
        setStatus(current.waitId ? "已提交给原 AI 会话" : "演示修订已保存");
      } else if (api) {
        setStatus("正在提交…");
        const result = await api.submit({
          filePath: path, updatedAt: current.review.updatedAt, ...humanOnly(current),
          ...(current.waitId ? { waitId: current.waitId } : {}),
          ...(note ? { note } : {}),
        });
        setNotes((notes) => ({ ...notes, [path]: "" }));
        if (sessionRef.current?.review.documentPath === path) setStatus(submissionStatus(result, !!current.waitId));
      }
    } catch (error) { showError(error); }
    finally { setBusy(false); }
  }

  const active = hovered ?? selected;
  const availableAi = review?.activeItems.some(({ author, status }) => author === "ai" && status === "pending");
  const canSwitchMode = historical ? snapshotHasAi && snapshotHasHuman : availableAi;
  const title = session?.title ?? (review ? fileName(review.documentPath) : undefined);
  const realPath = review && review.documentPath !== initial?.review.documentPath ? review.documentPath : undefined;
  const bound = realPath !== undefined && realPath === boundPath;
  const inboxConflicts = session?.inboxConflicts ?? 0;
  const connectionLabel = session?.waitId ? "AI 会话已连接" : "离线模式";
  const currentLabel = currentVersion?.author === "ai" && review
    ? (review.versions.at(-2)?.label ?? "v1") + " → " + currentVersion.label + "（AI 建议）"
    : currentVersion?.label ?? "版本历史";

  const humanRow = (item: RevisionItem) => <div key={item.id} className={"human-row" + (active === itemTarget(item) ? " focused" : "")}
    data-target={itemTarget(item)} onMouseEnter={() => hover(itemTarget(item), "panel")} onMouseLeave={() => setHovered(null)}>
    <div className="human-row-heading">
      {!historical && <input type="checkbox" aria-label={"勾选" + kindLabels[item.kind]} checked={checked.includes(item.id)}
        onChange={(event) => setChecked((list) => event.target.checked ? [...list, item.id] : list.filter((id) => id !== item.id))} />}
      <button className="locate-human" type="button" onClick={() => highlight(itemTarget(item), "panel", item.id)}>
        {item.kind === "comment" ? <MessageSquare size={14} /> : <PenLine size={14} />}
        {kindLabels[item.kind]} <ChevronRight size={13} />
      </button>
    </div>
    <p className="excerpt">{item.kind === "comment" ? item.originalText : item.proposedText || item.originalText}</p>
    {!item.groupId && <textarea data-note={item.id} rows={2} placeholder="填写理由" aria-label={"填写" + kindLabels[item.kind] + "理由"} value={item.note ?? ""} readOnly={historical}
      onChange={(event) => changeDraft({ ...draft, items: draft.items.map((candidate) => candidate.id === item.id ? { ...candidate, note: event.target.value } : candidate) })} />}
  </div>;

  return <main className={"app" + (inboxConflicts ? " has-inbox-conflict" : "")}>
    <header className={"title-bar" + (query.get("platform") === "darwin" ? " mac" : "")}>
      <span className="app-symbol"><FileText size={15} strokeWidth={2} /></span>
      <span>AI协作文档</span>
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
          setHistoryMode(null);
          setSelected(null);
          setExpanded(null);
        }}>
          <option value="">{currentLabel}</option>
          {review?.versions.filter(({ id }) => id !== currentVersion?.id).map((version) => <option value={version.id} key={version.id}>
            {version.label} · {version.summary}
          </option>)}
        </select>
        <ChevronDown size={14} />
      </label>
      <label className="control select-control view-control">
        <Eye size={18} />
        <select aria-label="正文视图" value={clean ? "clean" : "review"} disabled={!session} onChange={(event) => setClean(event.target.value === "clean")}>
          <option value="review">完整原文修订视图</option>
          <option value="clean">纯净成稿视图</option>
        </select>
        <ChevronDown size={14} />
      </label>
      <button type="button" className="icon-button" title="打开本地文件" aria-label="打开本地文件" onClick={() => void openFile()}>
        <FolderOpen size={19} />
      </button>
      <div className="toolbar-spacer" />
      <span className={"connection" + (session?.waitId ? " connected" : "")}><i />{connectionLabel}</span>
      {api && realPath && <T3Binding key={realPath} api={api} filePath={realPath}
        onBindingChange={(enabled) => setBoundPath((old) => enabled ? realPath : old === realPath ? "" : old)} />}
      {canSwitchMode && <button className="control switch-mode" type="button" onClick={() => {
        const next = displayMode === "ai" ? "human" : "ai";
        if (historical) setHistoryMode(next);
        else setMode(next);
        setSelected(null);
        setHovered(null);
        setExpanded(null);
      }}>
        {displayMode === "ai" ? <PenLine size={15} /> : <Sparkles size={15} />}{displayMode === "ai" ? "人工修订" : "AI 建议"}
      </button>}
      {session && <button type="button" className="primary main-action" disabled={busy || historical || !shown.length}
        onClick={() => void (displayMode === "ai" ? decide(aiItems.map(({ id }) => id), "accepted") : submit())}>
        {displayMode === "ai" ? <Check size={17} /> : <Send size={15} />}
        {displayMode === "ai" ? "全部采纳" : "提交给 AI (" + humanItems.length + ")"}
      </button>}
    </div>
    {inboxConflicts > 0 && <div className="inbox-conflict" role="status">
      {inboxConflicts} 条 AI 建议与当前文档版本不一致。草稿已保留，可请 AI 基于当前版本重新提交。
    </div>}
    {session ? <div className="workspace">
      <DocEditor key={review!.documentPath} base={base} markdown={clean ? cleanMarkdown : humanView?.markdown ?? base}
        items={clean ? [] : shown} groups={groups} humanRanges={humanView?.ranges}
        editable={canEdit} active={active} onHover={(target) => hover(target, "editor")} onFocusGroup={(target) => highlight(target, "editor")}
        onChange={edit} onComment={comment} />
      <aside className="reason-panel" aria-label={displayMode === "ai" ? "AI 修订原因" : "人工修订与理由"}>
        <div className="panel-title">
          {displayMode === "ai" ? <Sparkles size={23} /> : <MessageSquare size={22} />}
          <h2>{displayMode === "ai" ? "AI 修订原因" : "人工修订与理由"}</h2>
          {historical && <span className="version-status">{snapshot?.label} 只读</span>}
          {displayMode === "human" && !historical && <span className="panel-count">{humanItems.length} 处</span>}
        </div>
        <div className="reason-scroll">
          {displayMode === "ai" && groups.map((group) => {
            const items = aiItems.filter(({ groupId }) => groupId === group.id);
            if (!items.length) return null;
            return <section key={group.id} data-target={group.id}
              className={"reason-card" + (active === group.id ? " focused" : "")}
              style={tint(GROUP_COLOR_PALETTE[group.color])}
              onMouseEnter={() => hover(group.id, "panel")} onMouseLeave={() => setHovered(null)}>
              <button type="button" className="reason-heading" aria-expanded={expanded === group.id}
                onClick={() => { highlight(group.id, "panel"); setExpanded(expanded === group.id ? null : group.id); }}>
                <span className="reason-letter">{group.label}</span>
                <span>{group.title || "原因 " + group.label}</span>
                <span className="reason-count">{items.length} 处</span>
                {expanded === group.id ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </button>
              {group.humanFeedback && <div className="human-feedback" data-status={group.humanFeedback.status}>
                {group.humanFeedback.status === "accepted" ? <Check size={16} /> : <MessageSquare size={15} />}
                <span>{group.humanFeedback.message || { accepted: "已采纳你的建议", modified: "部分采纳了你的建议", rejected: "保留原写法" }[group.humanFeedback.status]}</span>
              </div>}
              {group.reason && <p className="reason-copy">{group.reason}</p>}
              {!historical && <div className="group-actions">
                <button className={active === group.id ? "primary" : "secondary"} type="button" disabled={busy}
                  onClick={() => void decide(items.map(({ id }) => id), "accepted")}>{items.length > 1 ? "整组采纳" : "采纳"}</button>
                <button className="secondary" type="button" disabled={busy}
                  onClick={() => void decide(items.map(({ id }) => id), "rejected")}>{items.length > 1 ? "整组拒绝" : "拒绝"}</button>
              </div>}
              {expanded === group.id && <div className="reason-details">{items.map((item) => <div className="ai-row" key={item.id}>
                <button type="button" className="ai-excerpt" onClick={() => highlight(group.id, "panel", item.id)}>{item.proposedText || item.originalText}</button>
                {historical ? <small>{{ pending: "待处理", accepted: "已采纳", rejected: "已拒绝" }[item.status]}</small>
                  : <div className="item-actions">
                    <button type="button" disabled={busy} onClick={() => void decide([item.id], "accepted")}>采纳</button>
                    <button type="button" disabled={busy} onClick={() => void decide([item.id], "rejected")}>拒绝</button>
                  </div>}
              </div>)}</div>}
            </section>;
          })}
          {displayMode === "ai" && aiItems.filter(({ groupId }) => !groupId).map((item) => <section className="reason-card" key={item.id} data-target={item.id} style={tint("#9AA0AC")}>
            <button className="ai-excerpt" type="button" onClick={() => highlight(item.id, "panel", item.id)}>{item.proposedText || item.originalText}</button>
            {item.note && <p className="reason-copy">{item.note}</p>}
            {!historical && <div className="group-actions">
              <button className="secondary" type="button" disabled={busy} onClick={() => void decide([item.id], "accepted")}>采纳</button>
              <button className="secondary" type="button" disabled={busy} onClick={() => void decide([item.id], "rejected")}>拒绝</button>
            </div>}
          </section>)}
          {displayMode === "human" && <>
            {groups.map((group) => {
              const items = humanItems.filter(({ groupId }) => groupId === group.id);
              if (!items.length) return null;
              return <section key={group.id} className={"reason-card human-card" + (active === group.id ? " focused" : "")}
                data-target={group.id} style={tint(GROUP_COLOR_PALETTE[group.color])}
                onMouseEnter={() => hover(group.id, "panel")} onMouseLeave={() => setHovered(null)}>
                <button className="reason-heading" type="button" onClick={() => highlight(group.id, "panel")}>
                  <span className="reason-letter">{group.label}</span><span>{group.title}</span><span className="reason-count">{items.length} 处</span>
                </button>
                {items.map(humanRow)}
                <textarea data-reason={group.id} rows={3} placeholder="填写共用理由" aria-label="共用理由" value={group.reason} readOnly={historical}
                  onChange={(event) => changeDraft({ ...draft, groups: draft.groups.map((other) => other.id === group.id ? { ...other, reason: event.target.value } : other) })} />
              </section>;
            })}
            {humanItems.filter(({ groupId }) => !groupId).map((item) => <section key={item.id} className="reason-card human-card" style={tint("#9AA0AC")}>{humanRow(item)}</section>)}
            {!humanItems.length && <p className="empty-reasons">{historical ? "本版没有人工修订。" : "直接改字，或划选文字添加批注。"}</p>}
          </>}
        </div>
        {displayMode === "human" && !historical && realPath && humanItems.length > 0 &&
          <input className="submission-note" aria-label="给 AI 留言" placeholder="给 AI 留言（选填）" value={notes[realPath] ?? ""}
            disabled={busy} onChange={(event) => setNotes({ ...notes, [realPath]: event.target.value })} />}
        {displayMode === "human" && !historical && <div className="panel-footer">
          <button type="button" className="secondary" disabled={checked.length < 2 || busy} onClick={merge}>合并为同一理由{checked.length ? " (" + checked.length + ")" : ""}</button>
          <button type="button" className="secondary submit-panel" disabled={!humanItems.length || busy} onClick={() => void submit()}>
            <Send size={15} />{session.waitId || bound ? "提交给原会话" : "提交到 outbox"}
          </button>
        </div>}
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
