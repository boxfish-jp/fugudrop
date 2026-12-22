import assert from "node:assert/strict";
import { test } from "vitest";
import {
  isPreviewableText,
  isSafeImageMime,
  isTextBytes,
  needsTextInspection,
  resolveMime,
  sanitizeMime,
  servedContent,
  TEXT_SNIFF_BYTES,
} from "../mime.js";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);
const headWithTail = (tail: number[]): Uint8Array => {
  const head = new Uint8Array(TEXT_SNIFF_BYTES).fill(0x61);
  head.set(tail, TEXT_SNIFF_BYTES - tail.length);
  return head;
};
const isActiveContentType = (contentType: string): boolean => {
  const mime = contentType.split(";")[0]?.trim() ?? "";
  return mime === "text/html" || mime === "text/xml" || mime === "application/xml" || mime.endsWith("+xml");
};

test("sanitizeMimeは小文字にしてパラメータを落とす", () => {
  assert.equal(sanitizeMime("text/plain; charset=shift_jis"), "text/plain");
  assert.equal(sanitizeMime("  IMAGE/PNG  "), "image/png");
});

test("sanitizeMimeは空や不正な型をoctet-streamにする", () => {
  assert.equal(sanitizeMime(undefined), "application/octet-stream");
  assert.equal(sanitizeMime(""), "application/octet-stream");
  assert.equal(sanitizeMime("nonsense"), "application/octet-stream");
});

test("isPreviewableTextはテキスト系のMIMEだけtrueを返す", () => {
  assert.equal(isPreviewableText("text/plain"), true);
  assert.equal(isPreviewableText("text/markdown"), true);
  assert.equal(isPreviewableText("application/json"), true);
  assert.equal(isPreviewableText("application/xml"), true);
  assert.equal(isPreviewableText("application/yaml"), true);
  assert.equal(isPreviewableText("application/ld+json"), true);
  assert.equal(isPreviewableText("image/png"), false);
  assert.equal(isPreviewableText("application/octet-stream"), false);
});

test("isSafeImageMimeは安全な画像だけtrueを返す", () => {
  assert.equal(isSafeImageMime("image/png"), true);
  assert.equal(isSafeImageMime("image/svg+xml"), false);
  assert.equal(isSafeImageMime("image/bmp"), false);
});

test("servedContentはテキスト系をinlineで返す", () => {
  assert.deepEqual(servedContent("text/plain"), {
    contentType: "text/plain; charset=utf-8",
    disposition: "inline",
  });
  assert.deepEqual(servedContent("text/markdown"), {
    contentType: "text/markdown; charset=utf-8",
    disposition: "inline",
  });
  assert.deepEqual(servedContent("application/json"), {
    contentType: "application/json; charset=utf-8",
    disposition: "inline",
  });
  assert.deepEqual(servedContent("application/ld+json"), {
    contentType: "application/ld+json; charset=utf-8",
    disposition: "inline",
  });
  assert.deepEqual(servedContent("application/yaml"), {
    contentType: "application/yaml; charset=utf-8",
    disposition: "inline",
  });
});

test("servedContentは安全でないテキストをtext/plainで返す", () => {
  for (const mime of [
    "text/html",
    "text/xsl",
    "text/xml",
    "application/xml",
    "application/xhtml+xml",
    "image/svg+xml",
    "application/atom+xml",
  ]) {
    assert.deepEqual(servedContent(mime), { contentType: "text/plain; charset=utf-8", disposition: "inline" }, mime);
  }
});

test("servedContentはメディアをinlineで返す", () => {
  assert.deepEqual(servedContent("video/quicktime"), { contentType: "video/quicktime", disposition: "inline" });
  assert.deepEqual(servedContent("image/png"), { contentType: "image/png", disposition: "inline" });
  assert.deepEqual(servedContent("application/pdf"), { contentType: "application/pdf", disposition: "inline" });
});

test("servedContentは未知のバイナリをattachmentで返す", () => {
  assert.deepEqual(servedContent("application/octet-stream"), {
    contentType: "application/octet-stream",
    disposition: "attachment",
  });
  assert.deepEqual(servedContent("application/zip"), { contentType: "application/zip", disposition: "attachment" });
  assert.deepEqual(servedContent("image/bmp"), { contentType: "image/bmp", disposition: "attachment" });
});

test("servedContentがinlineを返すContent-Typeはアクティブコンテンツにならない", () => {
  const mimes = [
    "text/html",
    "text/xsl",
    "text/xml",
    "application/xml",
    "application/xhtml+xml",
    "image/svg+xml",
    "application/atom+xml",
    "text/plain",
    "text/markdown",
    "application/json",
    "application/pdf",
    "image/png",
    "video/quicktime",
  ];
  for (const mime of mimes) {
    const served = servedContent(mime);
    if (served.disposition === "inline") assert.equal(isActiveContentType(served.contentType), false, mime);
  }
});

test("needsTextInspectionはsniffが必要なMIMEだけtrueを返す", () => {
  assert.equal(needsTextInspection(undefined), true);
  assert.equal(needsTextInspection("application/octet-stream"), true);
  assert.equal(needsTextInspection("text/plain"), true);
  assert.equal(needsTextInspection("text/html"), true);
  assert.equal(needsTextInspection("image/svg+xml"), true);
  assert.equal(needsTextInspection("image/png"), false);
  assert.equal(needsTextInspection("video/mp4"), false);
  assert.equal(needsTextInspection("application/pdf"), false);
});

test("isTextBytesはNULを含まないUTF-8をテキストと判定する", () => {
  assert.equal(isTextBytes(utf8("hello\n")), true);
  assert.equal(isTextBytes(utf8("こんにちは")), true);
  assert.equal(isTextBytes(bytes()), true);
});

test("isTextBytesはNULを含むとfalseを返す", () => {
  assert.equal(isTextBytes(bytes(0x61, 0x00, 0x62)), false);
});

test("isTextBytesは不正なUTF-8にfalseを返す", () => {
  assert.equal(isTextBytes(bytes(0x61, 0xff, 0x62)), false);
  assert.equal(isTextBytes(bytes(0x80)), false);
  assert.equal(isTextBytes(bytes(0x83, 0x65, 0x83, 0x58, 0x83, 0x67)), false);
});

test("isTextBytesはEOFで切れたUTF-8にfalseを返す", () => {
  assert.equal(isTextBytes(bytes(0xe3)), false);
  assert.equal(isTextBytes(utf8("あ").subarray(0, 2)), false);
});

test("isTextBytesは4KiBちょうどの切り詰めでは末尾の不完全なUTF-8を許容する", () => {
  assert.equal(isTextBytes(headWithTail([0xe3, 0x81])), true);
});

test("resolveMimeは宣言MIMEが無いとき内容からtext/plainを補う", () => {
  assert.equal(resolveMime(undefined, utf8("# title")), "text/plain");
  assert.equal(resolveMime("", utf8("こんにちは")), "text/plain");
});

test("resolveMimeはoctet-streamの宣言だけ内容から補う", () => {
  assert.equal(resolveMime("application/octet-stream", utf8("plain text")), "text/plain");
  assert.equal(resolveMime("application/octet-stream", bytes(0x00, 0x01)), "application/octet-stream");
});

test("resolveMimeはUTF-8でないテキスト宣言をoctet-streamに落とす", () => {
  assert.equal(resolveMime("text/plain", bytes(0x83, 0x65, 0x83, 0x58, 0x83, 0x67)), "application/octet-stream");
  assert.equal(resolveMime("text/markdown", bytes(0x00, 0xff)), "application/octet-stream");
});

test("resolveMimeは空ファイルをテキストのままにする", () => {
  assert.equal(resolveMime("text/plain", bytes()), "text/plain");
});

test("resolveMimeはメディアの明示MIMEを上書きしない", () => {
  assert.equal(resolveMime("image/png", utf8("not an image")), "image/png");
  assert.equal(resolveMime("video/quicktime", bytes(0x00, 0xff)), "video/quicktime");
});
