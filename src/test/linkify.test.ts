import assert from "node:assert/strict";
import { test } from "vitest";
import { splitLinks, type TextSegment } from "../linkify.js";

type LinkSegment = Extract<TextSegment, { kind: "link" }>;

const link = (label: string): LinkSegment => ({ kind: "link", label, href: new URL(label).href });

test("splitLinksはURLをリンクとして分割する", () => {
  assert.deepEqual(splitLinks("see https://example.com now"), [
    { kind: "text", text: "see " },
    link("https://example.com"),
    { kind: "text", text: " now" },
  ]);
});

test("splitLinksはhttpとhttpsだけをリンクにする", () => {
  assert.deepEqual(splitLinks("javascript:alert(1)"), [{ kind: "text", text: "javascript:alert(1)" }]);
  assert.deepEqual(splitLinks("javascript://alert(1)"), [{ kind: "text", text: "javascript://alert(1)" }]);
  assert.deepEqual(splitLinks("ftp://example.com"), [{ kind: "text", text: "ftp://example.com" }]);
  assert.deepEqual(splitLinks("mailto:user@example.com"), [{ kind: "text", text: "mailto:user@example.com" }]);
});

test("splitLinksは日本語に囲まれたURLをリンクにする", () => {
  assert.deepEqual(splitLinks("詳細は https://example.com を見てください"), [
    { kind: "text", text: "詳細は " },
    link("https://example.com"),
    { kind: "text", text: " を見てください" },
  ]);
});

test("splitLinksはURLに隣接する日本語をリンクに含めない", () => {
  assert.deepEqual(splitLinks("https://example.comを見て"), [
    link("https://example.com"),
    { kind: "text", text: "を見て" },
  ]);
});

test("splitLinksはパスやクエリの続きの日本語をリンクに含める", () => {
  assert.deepEqual(splitLinks("https://ja.wikipedia.org/wiki/日本"), [link("https://ja.wikipedia.org/wiki/日本")]);
  assert.deepEqual(splitLinks("https://example.com/?q=検索"), [link("https://example.com/?q=検索")]);
  assert.deepEqual(splitLinks("https://例え.jp/path"), [link("https://例え.jp/path")]);
});

test("splitLinksは複数のURLをそれぞれリンクにする", () => {
  assert.deepEqual(splitLinks("https://a.example and http://b.example"), [
    link("https://a.example"),
    { kind: "text", text: " and " },
    link("http://b.example"),
  ]);
});

test("splitLinksはカンマ区切りのURLを分ける", () => {
  assert.deepEqual(splitLinks("https://a.example,https://b.example"), [
    link("https://a.example"),
    { kind: "text", text: "," },
    link("https://b.example"),
  ]);
  assert.deepEqual(splitLinks("https://a.example,ftp://b.example"), [
    link("https://a.example"),
    { kind: "text", text: ",ftp://b.example" },
  ]);
});

test("splitLinksはURLの末尾の句読点を含めない", () => {
  for (const punctuation of [".", ",", ";", ":", "!", "?", "'"]) {
    assert.deepEqual(
      splitLinks(`https://example.com/path${punctuation}`),
      [link("https://example.com/path"), { kind: "text", text: punctuation }],
      punctuation,
    );
  }
});

test("splitLinksはURLを装飾する記号を含めない", () => {
  for (const decoration of ["*", "**", "~", "~~", "_"]) {
    assert.deepEqual(
      splitLinks(`${decoration}https://example.com${decoration}`),
      [{ kind: "text", text: decoration }, link("https://example.com"), { kind: "text", text: decoration }],
      decoration,
    );
  }
});

test("splitLinksは日本語の句読点をURLに含めない", () => {
  assert.deepEqual(splitLinks("https://example.com。次の文"), [
    link("https://example.com"),
    { kind: "text", text: "。次の文" },
  ]);
  assert.deepEqual(splitLinks("（https://example.com）"), [
    { kind: "text", text: "（" },
    link("https://example.com"),
    { kind: "text", text: "）" },
  ]);
});

test("splitLinksは対応する開き括弧が無い閉じ括弧をURLから除く", () => {
  assert.deepEqual(splitLinks("(https://example.com/a)"), [
    { kind: "text", text: "(" },
    link("https://example.com/a"),
    { kind: "text", text: ")" },
  ]);
  assert.deepEqual(splitLinks("https://example.com/a_(b)"), [link("https://example.com/a_(b)")]);
  assert.deepEqual(splitLinks("https://example.com/a]"), [link("https://example.com/a"), { kind: "text", text: "]" }]);
  assert.deepEqual(splitLinks("[https://example.com/a]"), [
    { kind: "text", text: "[" },
    link("https://example.com/a"),
    { kind: "text", text: "]" },
  ]);
});

test("splitLinksは直前がASCII英数字のURLをリンクにしない", () => {
  assert.deepEqual(splitLinks("xhttps://example.com"), [{ kind: "text", text: "xhttps://example.com" }]);
});

test("splitLinksはURLとして解釈できない文字列をリンクにしない", () => {
  assert.deepEqual(splitLinks("https://"), [{ kind: "text", text: "https://" }]);
  assert.deepEqual(splitLinks("https://."), [{ kind: "text", text: "https://." }]);
  assert.deepEqual(splitLinks("http://javascript:alert(1)"), [{ kind: "text", text: "http://javascript:alert(1)" }]);
});

test("splitLinksはURLを含まない文字列をそのまま返す", () => {
  assert.deepEqual(splitLinks(""), []);
  assert.deepEqual(splitLinks("ただの文章です"), [{ kind: "text", text: "ただの文章です" }]);
});
