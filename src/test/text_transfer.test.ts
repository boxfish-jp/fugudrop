import assert from "node:assert/strict";
import { test } from "vitest";
import {
  decodeTextPrefix,
  exceedsTextChars,
  foldTextLines,
  isPreviewableText,
  pastedFileName,
  textByteLength,
} from "../text_transfer.js";

const numberedLines = (count: number): string =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

test("textByteLengthはUTF-8のバイト長を返す", () => {
  assert.equal(textByteLength(""), 0);
  assert.equal(textByteLength("abc"), 3);
  assert.equal(textByteLength("あ"), 3);
  assert.equal(textByteLength("あa"), 4);
});

test("exceedsTextCharsは上限以下ならfalseを返す", () => {
  assert.equal(exceedsTextChars("", 400), false);
  assert.equal(exceedsTextChars("a".repeat(400), 400), false);
  assert.equal(exceedsTextChars("あ".repeat(400), 400), false);
  assert.equal(exceedsTextChars("😀".repeat(400), 400), false);
});

test("exceedsTextCharsはコードポイント数が上限を超えるとtrueを返す", () => {
  assert.equal(exceedsTextChars("a".repeat(401), 400), true);
  assert.equal(exceedsTextChars("あ".repeat(401), 400), true);
  assert.equal(exceedsTextChars("😀".repeat(401), 400), true);
});

test("pastedFileNameはローカル時刻からミリ秒付きのtxt名を作る", () => {
  assert.equal(pastedFileName(new Date(2026, 11, 21, 13, 5, 9, 123)), "pasted-20261221-130509-123.txt");
  assert.equal(pastedFileName(new Date(2026, 0, 2, 3, 4, 5, 7)), "pasted-20260102-030405-007.txt");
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

test("decodeTextPrefixは指定バイト数で切り詰め不完全な文字を捨てる", () => {
  const encoder = new TextEncoder();
  assert.equal(decodeTextPrefix(encoder.encode("abc"), 2), "ab");
  assert.equal(decodeTextPrefix(encoder.encode("あい"), 4), "あ");
  assert.equal(decodeTextPrefix(encoder.encode("あい"), 6), "あい");
  assert.equal(decodeTextPrefix(new Uint8Array(), 10), "");
});

test("foldTextLinesは行数が上限以下ならnullを返す", () => {
  assert.equal(foldTextLines("", 30), null);
  assert.equal(foldTextLines("one line", 30), null);
  assert.equal(foldTextLines(numberedLines(30), 30), null);
  assert.equal(foldTextLines("a\nb", 0), null);
});

test("foldTextLinesは上限を超えると先頭の行と隠れる行数を返す", () => {
  assert.deepEqual(foldTextLines(numberedLines(31), 3), {
    head: "line 1\nline 2\nline 3",
    hiddenLines: 28,
  });
  assert.equal(foldTextLines(numberedLines(100), 30)?.hiddenLines, 70);
});

test("foldTextLinesは末尾の改行を余分な行として数えない", () => {
  assert.equal(foldTextLines(`${numberedLines(30)}\n`, 30), null);
  assert.equal(foldTextLines(`${numberedLines(31)}\n`, 30)?.hiddenLines, 1);
});

test("foldTextLinesは空行も行として数える", () => {
  assert.deepEqual(foldTextLines("a\n\nb", 2), { head: "a\n", hiddenLines: 1 });
});

test("foldTextLinesはCRLFの最終行に改行を残さない", () => {
  assert.deepEqual(foldTextLines("a\r\nb\r\nc", 2), { head: "a\r\nb", hiddenLines: 1 });
});
