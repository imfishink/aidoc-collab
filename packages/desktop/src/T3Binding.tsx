import { useEffect, useId, useRef, useState } from "react";
import type { TrustedThreadBinding } from "@aidoc-collab/shared";
import type { DesktopApi } from "../electron/api";

interface Props {
  api: DesktopApi | undefined;
  filePath: string | undefined;
  waiting: boolean;
}

export function T3Binding({ api, filePath, waiting }: Props) {
  const id = useId();
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const threadField = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [binding, setBinding] = useState<TrustedThreadBinding | null>(null);
  const [available, setAvailable] = useState<boolean>();
  const [threadId, setThreadId] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);

  function update(saved: TrustedThreadBinding | null) {
    setBinding(saved);
    setThreadId(saved?.threadId ?? "");
    setEnabled(saved?.enabled ?? true);
  }

  function showError(error: unknown) {
    setError(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /u, "") : String(error));
  }

  useEffect(() => {
    if (!api || !filePath) return;
    let active = true;
    let received = false;
    const unsubscribe = api.onBindingChange(({ filePath: changedPath, binding }) => {
      if (changedPath !== filePath) return;
      received = true;
      update(binding);
      setError("");
      setReady(true);
    });
    void api.getBinding(filePath).then(({ binding, cliAvailable }) => {
      if (!active) return;
      if (!received) update(binding);
      setAvailable(cliAvailable);
      setReady(true);
    }).catch((error: unknown) => { if (active && !received) showError(error); });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api, filePath]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  useEffect(() => {
    if (!open) return;
    threadField.current?.focus();
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  async function save(remove = false) {
    if (!api || !filePath) return;
    setBusy(true);
    setError("");
    try {
      await api.saveBinding(filePath, remove ? null : { threadId, enabled });
      close();
    } catch (error) { showError(error); }
    finally { setBusy(false); }
  }

  const connected = waiting || binding?.enabled === true;
  return <div className="t3-binding" ref={wrapper}>
    <button type="button" className={"control t3-trigger" + (connected ? " connected" : "")}
      ref={trigger} disabled={!api || !filePath} aria-haspopup="dialog"
      aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
      <i aria-hidden="true" />{connected ? "已连 AI" : "离线"}
    </button>
    {open && <section className="t3-popover" role="dialog" aria-labelledby={id + "-title"} id={id}>
      <strong className="t3-popover-heading" id={id + "-title"}>绑定 T3 会话</strong>
      <form onSubmit={(event) => { event.preventDefault(); if (ready && !busy && threadId.trim()) void save(); }}>
        <label className="t3-field">
          T3 threadId
          <input ref={threadField} value={threadId} onChange={(event) => setThreadId(event.target.value)}
            spellCheck={false} autoComplete="off" disabled={!ready || busy} required />
        </label>
        <label className="t3-enable">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} disabled={!ready || busy} />
          提交时自动通知该 T3 会话
        </label>
        <p className="t3-cli-status" role="status">
          {available === undefined ? (error ? "t3 CLI 状态暂不可用" : "正在检测 t3 CLI…")
            : available ? "已检测到 t3 CLI" : "未检测到可用的 t3 CLI"}
        </p>
        {error && <p className="t3-error" role="alert">{error}</p>}
        <div className="t3-actions">
          {binding && <button className="secondary" type="button" disabled={busy} onClick={() => void save(true)}>解除绑定</button>}
          <button className="primary" type="submit" disabled={!ready || busy || !threadId.trim()}>保存</button>
        </div>
      </form>
    </section>}
  </div>;
}
