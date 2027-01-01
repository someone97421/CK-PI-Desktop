import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, ArrowUp, ChevronLeft, ChevronRight, Copy, Download, Ellipsis, File, Folder,
  FolderPlus, FolderUp, Maximize, Minimize, RefreshCw, Upload, X } from "lucide-react";
import { Button, Input } from "../../components/ui";
import { useBlockingOverlay } from "../blocking-overlay";
import type { CloudFileOptions } from "./index";
import { mountPreview, previewKind, previewLimit } from "@ck/document-preview";
import { change, downloadUrl, list, previewUrl, readRange, upload, type Listing } from "./transport";

const shortcuts = [
  ["workspace", "工作区", "Workspace"], ["projects", "我的项目", "Projects"], ["uploads", "上传", "Uploads"],
  ["downloads", "下载", "Downloads"], ["outputs", "输出", "Outputs"], ["home", "主目录", "Home"],
];
const join = (dir: string, name: string) => `${dir.replace(/\/$/, "")}/${name}`;
const validName = (name: string) => !!name.trim() && !name.includes("/") && name !== "." && name !== "..";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function bytes(n: number) {
  const scale = n < 1024 ? 0 : Math.min(4, Math.floor(Math.log2(n) / 10));
  return `${+(n / 1024 ** scale).toFixed(1)} ${["B", "KB", "MB", "GB", "TB"][scale]}`;
}

type Entry = Listing["entries"][number];
const previewable = (entry: Entry) => !entry.directory && !!previewKind(entry.name);

function QuickPreview({ path, entries, index, zh, select }: {
  path: string; entries: Entry[]; index: number; zh: boolean; select: (name?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const { name, size, version } = entries[index];
  const value = join(path, name);
  const limit = previewLimit(name);
  const previous = zh ? "上一个" : "Previous";
  const next = zh ? "下一个" : "Next";
  const download = zh ? "下载" : "Download";
  const [full, setFull] = useState(false);
  const fullLabel = full ? (zh ? "退出全屏" : "Exit full screen") : (zh ? "全屏" : "Full screen");
  const dismiss = () => full ? setFull(false) : select();

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    modal.focus();
    return () => modal.close();
  }, []);

  useLayoutEffect(() => {
    if (size > limit) return;
    dialog.current!.focus();
    const endpoint = previewUrl(value, version);
    return mountPreview(container.current!, {
      name, size, key: `cloud:${value}`, zh,
      url: previewKind(name) === "media" ? endpoint : undefined,
      read: (start, end, signal) => readRange(endpoint, size, start, end, signal),
    });
  }, [name, size, version, value, limit, zh]);

  return <dialog className={`cloud-files cf-preview${full ? ' cf-expanded' : ''}`} ref={dialog} aria-label={name} tabIndex={-1}
    onCancel={(event) => { event.preventDefault(); dismiss(); }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.defaultPrevented) return;
      // 连按 Esc 时浏览器可能发送无法取消的 cancel，连同底层文件管理器一起关闭。
      if (event.key === "Escape" && !document.fullscreenElement) {
        event.preventDefault();
        if (!event.repeat) dismiss();
        return;
      }
      if (event.target !== dialog.current) return;
      if (event.key === " ") { event.preventDefault(); select(); }
      if (event.key === "ArrowLeft" && index > 0) select(entries[index - 1].name);
      if (event.key === "ArrowRight" && index + 1 < entries.length) select(entries[index + 1].name);
    }}>
    <header className="cf-bar">
      <button title={previous} aria-label={previous} disabled={!index} onClick={() => select(entries[index - 1].name)}><ChevronLeft /></button>
      <button title={next} aria-label={next} disabled={index + 1 === entries.length} onClick={() => select(entries[index + 1].name)}><ChevronRight /></button>
      <h2 title={value}>{name}</h2>
      <a href={downloadUrl(value)} download title={download} aria-label={download}><Download /></a>
      <button title={fullLabel} aria-label={fullLabel} aria-pressed={full} onClick={() => setFull(!full)}>{full ? <Minimize /> : <Maximize />}</button>
      <button aria-label={zh ? "关闭" : "Close"} onClick={() => select()}><X /></button>
    </header>
    {size > limit ? <p>{zh ? "超出预览大小上限" : "Preview limit exceeded"} · {bytes(limit)}</p>
      : <div className="cf-preview-body" ref={container} />}
  </dialog>;
}

interface Props {
  options: CloudFileOptions;
  dialog: HTMLDialogElement;
  manage: boolean;
  finish: (paths: string[]) => void;
}

export function CloudPanel({ options, dialog, manage, finish }: Props) {
  useBlockingOverlay();
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const t = (zh: string, en: string) => language.startsWith("zh") ? zh : en;
  const date = useMemo(() => new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "short" }), [language]);
  const { save, directory, multiple } = options;
  const title = options.title || (manage ? t("我的文件", "My files") : save ? t("保存文件", "Save file")
    : directory ? t("选择文件夹", "Choose folder") : t("选择文件", "Choose files"));
  const close = t("关闭", "Close");
  const cancel = t("取消", "Cancel");
  const copyLabel = t("复制路径", "Copy path");
  const download = t("下载", "Download");
  const mkdir = t("新建文件夹", "New folder");
  const pick = t("选择", "Select");
  const states = { progressing: t("下载中", "Downloading"), completed: t("已完成", "Completed"),
    interrupted: t("已中断", "Interrupted"), cancelled: t("已取消", "Cancelled") };
  const [location, setLocation] = useState({ path: options.path || "/data/workspace" });
  const [address, setAddress] = useState(location.path);
  const [listing, setListing] = useState<Listing>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number>();
  const [folder, setFolder] = useState<string>();
  const [name, setName] = useState(options.name ?? "");
  const [selected, setSelected] = useState<string[]>([]);
  const [expanded, setExpanded] = useState("");
  const [preview, setPreview] = useState<string>();
  const watching = preview !== undefined;
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const transfer = useRef<AbortController | null>(null);
  const path = listing?.path ?? location.path;
  const ready = !!listing && !busy && !loading && path === address;

  useLayoutEffect(() => {
    dialog.setAttribute("aria-label", title);
    dialog.showModal();
    return () => transfer.current?.abort();
  }, [dialog]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh(initial: boolean) {
      try {
        const data = await list(location.path, controller.signal);
        if (controller.signal.aborted) return;
        setListing(data);
        setSelected((current) => current.filter((value) => data.entries.some((entry) =>
          entry.directory === !!directory && join(data.path, entry.name) === value)));
        if (initial) setAddress(data.path);
        if (watching) setPreview(current => data.entries.some(entry => !entry.directory && entry.name === current) ? current : undefined);
        if (watching || data.downloads.some((d) => d.state === "progressing")) {
          timer = window.setTimeout(() => void refresh(false), 1500);
        }
      } catch (err) {
        if (!controller.signal.aborted) { setError(message(err)); setPreview(undefined); }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void refresh(true);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [location, watching]);

  function browse(next: string) {
    setAddress(next);
    setLocation({ path: next });
    setLoading(true);
    setListing(undefined);
    setError(""); setNotice(""); setExpanded(""); setFolder(undefined); setSelected([]);
  }

  async function copy(value: string) {
    setError(""); setNotice("");
    try {
      await navigator.clipboard.writeText(value);
      setNotice(t("路径已复制", "Path copied"));
    } catch {
      window.prompt(t("请手动复制路径", "Copy the path manually"), value);
    }
  }

  async function run(task: () => Promise<string>) {
    setBusy(true); setError(""); setNotice("");
    try {
      setNotice(await task());
      setFolder(undefined); setExpanded("");
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false); setProgress(undefined);
      // 批量上传中断也可能已有部分成功，重新读取实际目录。
      if (dialog.open) { setLoading(true); setLocation({ path }); }
    }
  }

  function mutate(action: "mkdir" | "extract" | "zip", source: string) {
    void run(async () => {
      const created = await change(action, source);
      if (directory && action === "mkdir") {
        setSelected(current => multiple ? [...current, created.path] : [created.path]);
      }
      return `${t("已创建", "Created")}: ${created.path}`;
    });
  }

  function send(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (!files.length) return;
    const controller = new AbortController();
    transfer.current = controller;
    void run(async () => {
      const total = files.reduce((sum, file) => sum + file.size, 0);
      let sent = 0;
      let target = "";
      for (const [index, file] of files.entries()) {
        const relative = file.webkitRelativePath || file.name;
        setNotice(`${index + 1}/${files.length} · ${relative}`);
        setProgress(total ? sent / total : index / files.length);
        try {
          const result = await upload(join(path, relative), file, controller.signal,
            (loaded) => setProgress((sent + loaded) / (total || 1)));
          target = result.path;
          sent += file.size;
        } catch (err) {
          setNotice("");
          throw new Error(`${index}/${files.length} · ${relative}: ${message(err)}`);
        }
      }
      return `${t("已上传", "Uploaded")}: ${files.length === 1 ? target : files.length}`;
    });
  }

  const extensions = (options.extensions ?? []).map((ext) => ext.replace(/^\*?\./, "").toLowerCase());
  const restricted = extensions.length > 0 && !extensions.includes("*");
  const allowed = (file: string) => !restricted || extensions.some((ext) => file.toLowerCase().endsWith(`.${ext}`));
  const entries = useMemo(() => {
    const collator = new Intl.Collator(language, { numeric: true });
    return [...(listing?.entries ?? [])].sort((a, b) =>
      Number(b.directory) - Number(a.directory) || collator.compare(a.name, b.name));
  }, [listing, language]);
  const previews = useMemo(() => watching ? entries.filter(previewable) : [], [entries, watching]);
  const previewIndex = previews.findIndex(entry => entry.name === preview);
  function toggle(value: string) {
    setSelected(selected.includes(value) ? selected.filter((item) => item !== value) : multiple ? [...selected, value] : [value]);
  }
  const output = restricted && !name.includes(".") && name ? `${name}.${extensions[0]}` : name;
  const existing = entries.find((entry) => entry.name === output);
  const paths = save ? validName(name) && allowed(output) && !existing?.directory ? [join(path, output)] : []
    : directory && !selected.length ? [path] : selected;
  function confirm() {
    if (!ready || !paths.length) return;
    if (save && existing && !window.confirm(t(`覆盖 ${output}？`, `Replace ${output}?`))) return;
    finish(paths);
  }

  return <><section className="cf-panel" onKeyDown={(event) => event.stopPropagation()}>
    <header className="cf-bar"><h2>{title}</h2>
      <button aria-label={close} title={close} onClick={() => finish([])}><X /></button>
    </header>
    <nav className="cf-bar" aria-label={t("快捷目录", "Places")}>
      {shortcuts.map(([dir, zh, en]) => {
        const target = `/data/${dir}`;
        return <button key={dir} disabled={busy} title={target} aria-current={path === target ? "page" : undefined}
          onClick={() => browse(target)}>{t(zh, en)}</button>;
      })}
    </nav>
    <form className="cf-bar" onSubmit={(e) => { e.preventDefault(); if (!busy && address.startsWith("/")) browse(address); }}>
      <button type="button" disabled={busy || path === "/"} title={t("上级目录", "Parent folder")} aria-label={t("上级目录", "Parent folder")}
        onClick={() => browse(path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/")}><ArrowUp /></button>
      <Input aria-label={t("目录路径", "Folder path")} value={address} autoComplete="off" disabled={busy || loading}
        placeholder="/data/workspace" onChange={(e) => setAddress(e.target.value)} />
      <button disabled={busy || !address.startsWith("/")} title={t("前往或刷新", "Go or refresh")} aria-label={t("前往或刷新", "Go or refresh")}>
        {path === address ? <RefreshCw /> : <ArrowRight />}</button>
      <button type="button" disabled={!ready} title={copyLabel} aria-label={copyLabel} onClick={() => void copy(path)}><Copy /></button>
    </form>
    <div className="cf-bar cf-tools">
      <button disabled={!ready} aria-expanded={folder !== undefined} onClick={() => setFolder(folder === undefined ? "" : undefined)}><FolderPlus />{mkdir}</button>
      <button disabled={!ready} onClick={() => fileInput.current?.click()}><Upload />{t("上传文件", "Upload files")}</button>
      <button disabled={!ready} onClick={() => folderInput.current?.click()}><FolderUp />{t("上传文件夹", "Upload folder")}</button>
      <input ref={fileInput} type="file" hidden multiple onChange={(e) => send(e.currentTarget)} />
      <input ref={folderInput} type="file" hidden multiple {...{ webkitdirectory: "" }} onChange={(e) => send(e.currentTarget)} />
    </div>
    {folder !== undefined && <form className="cf-bar" onSubmit={(e) => {
      e.preventDefault(); if (ready && validName(folder)) mutate("mkdir", join(path, folder));
    }}>
      <Input autoFocus aria-label={mkdir} placeholder={t("文件夹名称", "Folder name")} disabled={busy} value={folder} onChange={(e) => setFolder(e.target.value)} />
      <Button disabled={!ready || !validName(folder)}>{t("创建", "Create")}</Button>
      <button type="button" disabled={busy} onClick={() => setFolder(undefined)}>{cancel}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {(busy || notice) && <p role="status">{notice || t("处理中…", "Working…")}
      {busy && <progress max={1} value={progress} />}</p>}
    {!!listing?.downloads.length && <details className="cf-transfers" open={listing.downloads.some((d) => d.state === "progressing")}>
      <summary>{t("浏览器下载", "Browser downloads")} · {listing.downloads.length}</summary>
      {listing.downloads.map((item, i) => <div key={i}>
        {item.state === "completed" ? <a href={downloadUrl(item.path)} download>{item.path}</a> : item.path}
        {` · ${states[item.state]} · ${bytes(item.received)}${item.total > 0 ? ` / ${bytes(item.total)}` : ""}`}
      </div>)}
    </details>}
    <ul key={path} className="cf-list" aria-busy={loading}>
      {loading ? <li role="status">{t("加载中…", "Loading…")}</li> : listing && !entries.length && <li>{t("空文件夹", "Empty folder")}</li>}
      {entries.map((entry) => {
        const value = join(path, entry.name);
        const active = save ? name === entry.name : selected.includes(value);
        const selectable = !manage && !save && entry.directory === !!directory && (entry.directory || allowed(entry.name));
        const more = `${t("更多操作", "More actions")} · ${entry.name}`;
        const label = <>{entry.directory ? <Folder /> : <File />}<span>{entry.name}
          <small>{!entry.directory && `${bytes(entry.size)} · `}{date.format(entry.mtime)}</small></span>{entry.directory && <ChevronRight />}</>;
        return <li key={value} data-selected={active}>
          <div className="cf-bar">
            {selectable && <label><input type="checkbox" aria-label={`${pick} ${entry.name}`} disabled={!ready}
              checked={active} onChange={() => toggle(value)} /></label>}
            {manage && previewable(entry) ? <button className="cf-entry" title={t("预览（空格）", "Preview (Space)")}
              onClick={() => setPreview(entry.name)}>{label}</button>
              : manage && !entry.directory ? <a className="cf-entry" href={downloadUrl(value)} download title={download}>{label}</a>
              : <button className="cf-entry" disabled={!ready || (!entry.directory && !selectable && !(save && allowed(entry.name)))}
                onClick={() => entry.directory ? browse(value) : save ? setName(entry.name) : toggle(value)}>{label}</button>}
            <a href={downloadUrl(value)} download title={download} aria-label={`${download} ${entry.name}`}><Download /></a>
            <button disabled={!ready} title={more} aria-label={more} aria-expanded={expanded === value}
              onClick={() => setExpanded(expanded === value ? "" : value)}><Ellipsis /></button>
          </div>
          {expanded === value && <div className="cf-bar cf-actions">
            <button disabled={!ready} onClick={() => void copy(value)}>{copyLabel}</button>
            <button disabled={!ready} onClick={() => mutate("zip", value)}>{t("压缩", "Zip")}</button>
            {!entry.directory && /\.zip$/i.test(entry.name) && <button disabled={!ready} onClick={() => mutate("extract", value)}>{t("解压", "Extract")}</button>}
          </div>}
        </li>;
      })}
    </ul>
    {!manage && <form className="cf-footer" onSubmit={(e) => { e.preventDefault(); confirm(); }}>
      {save && <Input aria-label={t("文件名", "File name")} placeholder={t("文件名", "File name")} value={name} onChange={(e) => setName(e.target.value)} />}
      <div className="cf-bar">
        <span>{directory && !selected.length ? t("当前目录", "Current folder") : save ? (output !== name ? output : "") : `${t("已选", "Selected")} ${selected.length}`}
          {!directory && restricted && ` (${extensions.join(", ")})`}</span>
        <Button type="button" variant="ghost" onClick={() => finish([])}>{cancel}</Button>
        <Button variant="primary" disabled={!ready || !paths.length}>{save ? t("保存", "Save") : pick}</Button>
      </div>
    </form>}
  </section>
  {previewIndex >= 0 && <QuickPreview path={path} entries={previews} index={previewIndex}
    zh={language.startsWith("zh")} select={setPreview} />}
  </>;
}
