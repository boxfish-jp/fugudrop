import assert from "node:assert/strict";
import test from "node:test";
import { decodeTextPrefix, isPreviewableText, pastedFileName, textByteLength } from "../text_transfer.js";

test("textByteLengthはUTF-8のバイト長を返す", () => {
  assert.equal(textByteLength(""), 0);
  assert.equal(textByteLength("abc"), 3);
  assert.equal(textByteLength("あ"), 3);
  assert.equal(textByteLength("あa"), 4);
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
