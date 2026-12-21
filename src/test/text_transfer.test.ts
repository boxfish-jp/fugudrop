import assert from "node:assert/strict";
import test from "node:test";
import { pastedFileName, textByteLength } from "../text_transfer.js";

test("textByteLengthはUTF-8のバイト長を返す", () => {
  assert.equal(textByteLength(""), 0);
  assert.equal(textByteLength("abc"), 3);
  assert.equal(textByteLength("あ"), 3);
  assert.equal(textByteLength("あa"), 4);
});

test("pastedFileNameはローカル時刻からtxt名を作る", () => {
  assert.equal(pastedFileName(new Date(2026, 11, 21, 13, 5, 9)), "pasted-20261221-130509.txt");
  assert.equal(pastedFileName(new Date(2026, 0, 2, 3, 4, 5)), "pasted-20260102-030405.txt");
});
