import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseRange } from "../http/range.js";

describe("parseRange", () => {
  test("ヘッダーがなければnullを返す", () => {
    assert.equal(parseRange(undefined, 10), null);
  });

  test("開始と終了が同じ範囲を返す", () => {
    assert.deepEqual(parseRange("bytes=0-0", 10), { start: 0, end: 0 });
  });

  test("終了を省略すると末尾までを返す", () => {
    assert.deepEqual(parseRange("bytes=2-", 10), { start: 2, end: 9 });
  });

  test("suffix指定は末尾からの範囲を返す", () => {
    assert.deepEqual(parseRange("bytes=-4", 10), { start: 6, end: 9 });
  });

  test("開始がサイズ以上ならinvalidを返す", () => {
    assert.equal(parseRange("bytes=10-", 10), "invalid");
  });

  test("終了がサイズを超えたら末尾に丸める", () => {
    assert.deepEqual(parseRange("bytes=0-99", 10), { start: 0, end: 9 });
  });

  test("suffixがサイズを超えたら全体を返す", () => {
    assert.deepEqual(parseRange("bytes=-99", 10), { start: 0, end: 9 });
  });

  test("複数Rangeは無視してnullを返す", () => {
    assert.equal(parseRange("bytes=0-1,3-4", 10), null);
  });

  test("空ファイルへのRangeはinvalidを返す", () => {
    assert.equal(parseRange("bytes=0-", 0), "invalid");
    assert.equal(parseRange("bytes=-1", 0), "invalid");
  });

  test("開始が終了より大きいとinvalidを返す", () => {
    assert.equal(parseRange("bytes=5-2", 10), "invalid");
  });
});
