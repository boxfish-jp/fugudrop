import { MAX_TEXT_CHARS, MAX_TEXT_PREVIEW_BYTES } from "./limits.js";
import { splitLinks } from "./linkify.js";
import { isPreviewableText, isSafeImageMime } from "./mime.js";
import { type FileMeta, type Message, parseMessage, parseMessageJson } from "./protocol.js";
import { decodeTextPrefix, exceedsTextChars, foldTextLines, pastedFileName, readTextPrefix } from "./text_transfer.js";

const COLLAPSED_LINES = 30;

const byId = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element: ${id}`);
  return element as T;
};

const messagesElement = byId<HTMLDivElement>("messages");
const composer = byId<HTMLFormElement>("composer");
const textInput = byId<HTMLTextAreaElement>("text");
const sendButton = byId<HTMLButtonElement>("send");
const attachButton = byId<HTMLButtonElement>("attach");
const fileInput = byId<HTMLInputElement>("file");
const statusDot = byId<HTMLSpanElement>("status");
const progress = byId<HTMLDivElement>("progress");
const progressBar = byId<HTMLDivElement>("progress-bar");
const olderButton = byId<HTMLButtonElement>("load-older");
const errorElement = byId<HTMLDivElement>("error");

let lastId = 0;
let hasMore = false;
let loading = false;
let reloading = false;
let refreshPending = false;
let autoScroll = true;
let source: EventSource | null = null;
let errorTimer: number | null = null;
const pending: Message[] = [];
const rendered = new Set<number>(); // 重複排除を O(1) にするため、描画済み id を DOM とは別に持つ。

const showError = (message: string): void => {
  errorElement.textContent = message;
  errorElement.hidden = false;
  if (errorTimer !== null) window.clearTimeout(errorTimer);
  errorTimer = window.setTimeout(() => {
    errorElement.hidden = true;
    errorTimer = null;
  }, 6000);
};

const formatTime = (ts: number): string =>
  new Date(ts).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
};

const isNearBottom = (): boolean =>
  messagesElement.scrollHeight - messagesElement.scrollTop - messagesElement.clientHeight < 80;

const scrollToBottom = (): void => {
  messagesElement.scrollTop = messagesElement.scrollHeight;
};

const setStatus = (connected: boolean): void => {
  statusDot.classList.toggle("connected", connected);
  statusDot.title = connected ? "接続中" : "切断";
};

const setProgress = (value: number | null): void => {
  if (value === null) {
    progress.hidden = true;
    progressBar.style.width = "0%";
    return;
  }
  progress.hidden = false;
  progressBar.style.width = `${Math.round(value * 100)}%`;
};

const updateOlderButton = (): void => {
  olderButton.hidden = !hasMore;
};

const fileUrl = (file: FileMeta): string => `/files/${encodeURIComponent(file.stored)}`;

const renderMedia = (file: FileMeta): HTMLElement | null => {
  const url = fileUrl(file);
  if (isSafeImageMime(file.mime)) {
    const image = document.createElement("img");
    image.src = url;
    image.alt = file.name;
    image.loading = "lazy";
    image.decoding = "async";
    return image;
  }
  if (file.mime.startsWith("video/")) {
    const video = document.createElement("video");
    if (video.canPlayType(file.mime) === "") return null;
    video.src = url;
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    return video;
  }
  if (file.mime.startsWith("audio/")) {
    const audio = document.createElement("audio");
    if (audio.canPlayType(file.mime) === "") return null;
    audio.src = url;
    audio.controls = true;
    audio.preload = "metadata";
    return audio;
  }
  return null;
};

const copyWithSelection = (text: string): boolean => {
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.opacity = "0";
  document.body.append(area);
  area.focus();
  area.select();
  area.setSelectionRange(0, text.length);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
};

const copyText = async (text: string): Promise<boolean> => {
  if (!window.isSecureContext || !navigator.clipboard) return copyWithSelection(text);
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return copyWithSelection(text);
  }
};

const renderTextPreview = (file: FileMeta): HTMLElement => {
  const details = document.createElement("details");
  details.className = "preview";
  const summary = document.createElement("summary");
  summary.textContent = "プレビュー";

  const panel = document.createElement("div");
  panel.className = "preview-panel";

  const header = document.createElement("div");
  header.className = "preview-header";

  const name = document.createElement("span");
  name.className = "preview-name";
  name.textContent = file.name;

  const size = document.createElement("span");
  size.className = "preview-meta";
  size.textContent = formatSize(file.size);

  const download = document.createElement("a");
  download.className = "preview-download";
  download.href = fileUrl(file);
  download.download = file.name;
  download.textContent = "ダウンロード";

  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.className = "preview-copy";
  copyButton.textContent = "コピー";
  copyButton.disabled = true;

  const pre = document.createElement("pre");
  pre.className = "preview-text";

  let copyTimer: number | null = null;
  const showCopyResult = (label: string): void => {
    copyButton.textContent = label;
    if (copyTimer !== null) window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      copyButton.textContent = "コピー";
      copyTimer = null;
    }, 1500);
  };
  copyButton.addEventListener("click", () => {
    void copyText(pre.textContent ?? "").then((copied) => {
      showCopyResult(copied ? "コピーしました" : "コピー失敗");
    });
  });

  header.append(name, size, download, copyButton);
  panel.append(header, pre);
  details.append(summary, panel);

  let requested = false;
  details.addEventListener("toggle", () => {
    if (!details.open || requested) return;
    requested = true;
    pre.textContent = "読み込み中…";
    void (async () => {
      try {
        const bytes = file.size === 0 ? new Uint8Array() : await readTextPrefix(fileUrl(file), MAX_TEXT_PREVIEW_BYTES);
        pre.textContent = decodeTextPrefix(bytes, MAX_TEXT_PREVIEW_BYTES);
        if (file.size > MAX_TEXT_PREVIEW_BYTES) {
          const note = document.createElement("p");
          note.className = "preview-note";
          note.textContent = "先頭 100 KiB を表示。全文はダウンロード";
          panel.append(note);
        }
        copyButton.disabled = false;
      } catch {
        pre.textContent = "プレビューを取得できませんでした";
        details.open = false;
        requested = false;
      }
    })();
  });
  return details;
};

const renderFile = (file: FileMeta): HTMLElement => {
  const wrapper = document.createElement("div");
  wrapper.className = "file";
  const media = renderMedia(file);
  if (media) wrapper.append(media);
  const card = document.createElement("a");
  card.className = "file-card";
  card.href = fileUrl(file);
  card.download = file.name;
  card.textContent = `${file.name} · ${formatSize(file.size)}`;
  wrapper.append(card);
  if (isPreviewableText(file.mime)) wrapper.append(renderTextPreview(file));
  return wrapper;
};

const setLinkedText = (element: HTMLElement, value: string): void => {
  const fragment = document.createDocumentFragment();
  for (const segment of splitLinks(value)) {
    if (segment.kind === "text") {
      fragment.append(document.createTextNode(segment.text));
      continue;
    }
    const link = document.createElement("a");
    link.href = segment.href;
    link.textContent = segment.label;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    fragment.append(link);
  }
  element.replaceChildren(fragment);
};

const renderMessage = (message: Message): HTMLElement => {
  const row = document.createElement("article");
  row.className = "message";
  const content = document.createElement("div");
  content.className = "content";
  if (message.kind === "text") {
    const folded = foldTextLines(message.text, COLLAPSED_LINES);
    const text = document.createElement("div");
    text.className = "text";
    setLinkedText(text, folded?.head ?? message.text);
    content.append(text);
    if (folded) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "text-toggle";
      toggle.setAttribute("aria-expanded", "false");
      toggle.textContent = `もっと見る（残り ${folded.hiddenLines} 行）`;
      toggle.addEventListener("click", () => {
        const expanded = toggle.getAttribute("aria-expanded") === "true";
        setLinkedText(text, expanded ? folded.head : message.text);
        toggle.setAttribute("aria-expanded", String(!expanded));
        toggle.textContent = expanded ? `もっと見る（残り ${folded.hiddenLines} 行）` : "折りたたむ";
      });
      content.append(toggle);
    }
  } else {
    content.append(renderFile(message.file));
  }
  const time = document.createElement("time");
  time.className = "time";
  time.dateTime = new Date(message.ts).toISOString();
  time.textContent = formatTime(message.ts);
  row.append(content, time);
  return row;
};

const insertMessage = (message: Message, scroll = true): void => {
  if (rendered.has(message.id)) return;
  rendered.add(message.id);
  const shouldScroll = scroll && autoScroll && message.id >= lastId;
  lastId = Math.max(lastId, message.id);
  const element = renderMessage(message);
  element.dataset.id = String(message.id);
  const next = Array.from(messagesElement.children).find(
    (child) => Number((child as HTMLElement).dataset.id) > message.id,
  );
  messagesElement.insertBefore(element, next ?? null);
  if (shouldScroll) scrollToBottom();
};

const oldestRenderedId = (): number | null => {
  const first = messagesElement.firstElementChild;
  if (!(first instanceof HTMLElement) || first.dataset.id === undefined) return null;
  const id = Number(first.dataset.id);
  return Number.isSafeInteger(id) ? id : null;
};

const mergeMessages = (messages: Message[], scroll: boolean): void => {
  const merged = [...messages, ...pending].sort((left, right) => left.id - right.id);
  pending.length = 0;
  for (const message of merged) insertMessage(message, scroll);
};

const receiveMessage = (message: Message): void => {
  if (loading) {
    pending.push(message);
    return;
  }
  insertMessage(message);
};

const loadMessages = async (after?: number): Promise<boolean> => {
  if (loading) return false;
  loading = true;
  try {
    const response = await fetch(after === undefined ? "/api/messages" : `/api/messages?after=${after}`);
    if (!response.ok) {
      showError(`履歴を読み込めませんでした (${response.status})`);
      return false;
    }
    const data = (await response.json()) as { messages?: unknown; lastId?: unknown; hasMore?: unknown };
    const messages = Array.isArray(data.messages)
      ? data.messages.map(parseMessage).filter((message): message is Message => message !== null)
      : [];
    mergeMessages(messages, true);
    if (typeof data.lastId === "number" && Number.isSafeInteger(data.lastId)) {
      lastId = Math.max(lastId, data.lastId);
    }
    if (after === undefined && typeof data.hasMore === "boolean") {
      hasMore = data.hasMore;
      updateOlderButton();
    }
    return true;
  } catch {
    setStatus(false);
    showError("サーバーに接続できません");
    return false;
  } finally {
    loading = false;
    if (pending.length > 0) mergeMessages([], true);
    if (refreshPending && !reloading) {
      refreshPending = false;
      void reloadMessages();
    }
  }
};

const reloadMessages = async (): Promise<void> => {
  if (loading || reloading) {
    refreshPending = true;
    return;
  }
  reloading = true;
  try {
    do {
      refreshPending = false;
      const stickToBottom = autoScroll;
      const previousTop = messagesElement.scrollTop;
      messagesElement.replaceChildren();
      rendered.clear();
      pending.length = 0;
      lastId = 0;
      hasMore = false;
      updateOlderButton();
      await loadMessages();
      if (stickToBottom) scrollToBottom();
      else messagesElement.scrollTop = previousTop;
    } while (refreshPending);
  } finally {
    reloading = false;
  }
};

const startSync = async (): Promise<void> => {
  const loaded = await loadMessages();
  if (!loaded) return;
  source?.close();
  source = new EventSource("/api/events");
  source.onopen = () => {
    setStatus(true);
    void loadMessages(lastId);
  };
  source.onerror = () => setStatus(false);
  source.onmessage = (event) => {
    const message = parseMessageJson(event.data);
    if (message) receiveMessage(message);
  };
  source.addEventListener("refresh", () => {
    void reloadMessages();
  });
};

const loadOlder = async (): Promise<void> => {
  const oldest = oldestRenderedId();
  if (!hasMore || oldest === null || loading) return;
  loading = true;
  olderButton.disabled = true;
  try {
    const response = await fetch(`/api/messages?before=${oldest}`);
    if (!response.ok) {
      showError(`履歴を読み込めませんでした (${response.status})`);
      return;
    }
    const data = (await response.json()) as { messages?: unknown; hasMore?: unknown };
    const messages = Array.isArray(data.messages)
      ? data.messages.map(parseMessage).filter((message): message is Message => message !== null)
      : [];
    const previousHeight = messagesElement.scrollHeight;
    mergeMessages(messages, false);
    messagesElement.scrollTop += messagesElement.scrollHeight - previousHeight;
    hasMore = data.hasMore === true;
    updateOlderButton();
  } catch {
    showError("履歴を読み込めませんでした");
  } finally {
    loading = false;
    olderButton.disabled = false;
    if (pending.length > 0) mergeMessages([], true);
    if (refreshPending && !reloading) {
      refreshPending = false;
      void reloadMessages();
    }
  }
};

const setSending = (value: boolean): void => {
  sendButton.disabled = value;
};

const sendText = async (): Promise<void> => {
  if (sendButton.disabled) return;
  const text = textInput.value;
  if (text.trim().length === 0) return;
  if (exceedsTextChars(text, MAX_TEXT_CHARS)) {
    await uploadPastedText(text);
    return;
  }
  setSending(true);
  try {
    const response = await fetch("/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (response.status === 413) {
      showError("送信できませんでした（413）。ファイルとして添付してください");
      return;
    }
    if (!response.ok) {
      showError(`送信に失敗しました (${response.status})`);
      return;
    }
    const message = parseMessage(await response.json());
    if (message) receiveMessage(message);
    if (textInput.value === text) {
      textInput.value = "";
      textInput.style.height = "auto";
    }
  } catch {
    setStatus(false);
    showError("送信に失敗しました");
  } finally {
    setSending(false);
  }
};

const uploadFile = (file: File): Promise<boolean> =>
  new Promise((resolveUpload) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/api/files?name=${encodeURIComponent(file.name)}`);
    xhr.timeout = 30 * 60 * 1000;
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) setProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const message = parseMessageJson(xhr.responseText);
        if (message) receiveMessage(message);
        else showError("アップロードの応答を読み取れませんでした");
        resolveUpload(true);
      } else {
        showError(`アップロードに失敗しました (${xhr.status})`);
        resolveUpload(false);
      }
    };
    xhr.onerror = () => {
      showError("アップロードに失敗しました");
      resolveUpload(false);
    };
    xhr.onabort = () => {
      showError("アップロードを中止しました");
      resolveUpload(false);
    };
    xhr.ontimeout = () => {
      showError("アップロードがタイムアウトしました");
      resolveUpload(false);
    };
    xhr.send(file);
  });

const uploadPastedText = async (text: string): Promise<void> => {
  setSending(true);
  try {
    const uploaded = await uploadFile(new File([text], pastedFileName(new Date()), { type: "text/plain" }));
    if (uploaded && textInput.value === text) {
      textInput.value = "";
      textInput.style.height = "auto";
    }
  } finally {
    setSending(false);
    setProgress(null);
  }
};

const uploadFiles = async (files: FileList | File[]): Promise<void> => {
  if (attachButton.disabled) return;
  attachButton.disabled = true;
  try {
    for (const file of Array.from(files)) await uploadFile(file);
  } finally {
    attachButton.disabled = false;
    setProgress(null);
  }
};

composer.addEventListener("submit", (event) => {
  event.preventDefault();
  void sendText();
});

textInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void sendText();
  }
});

textInput.addEventListener("input", () => {
  textInput.style.height = "auto";
  textInput.style.height = `${Math.min(textInput.scrollHeight, 160)}px`;
});

attachButton.addEventListener("click", () => fileInput.click());

fileInput.addEventListener("change", () => {
  if (fileInput.files && fileInput.files.length > 0) void uploadFiles(fileInput.files);
  fileInput.value = "";
});

olderButton.addEventListener("click", () => {
  void loadOlder();
});

document.addEventListener("dragover", (event) => {
  event.preventDefault();
});

document.addEventListener("drop", (event) => {
  event.preventDefault();
  if (event.dataTransfer && event.dataTransfer.files.length > 0) void uploadFiles(event.dataTransfer.files);
});

document.addEventListener("paste", (event) => {
  const files = event.clipboardData?.files;
  if (files && files.length > 0) {
    event.preventDefault();
    void uploadFiles(files);
  }
});

messagesElement.addEventListener("scroll", () => {
  autoScroll = isNearBottom();
});

scrollToBottom();
void startSync();
