import { describe, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import {
  parsePressKey,
  throwIfActionError,
} from "../src/perform.ts";

describe("parsePressKey", () => {
  test("parses named keys, characters and modifiers via the shared grammar", () => {
    expect(parsePressKey("Enter")).toEqual({
      modifiers: [],
      key: { kind: "named", name: "Enter" },
    });
    expect(parsePressKey("Control+a")).toEqual({
      modifiers: ["Control"],
      key: { kind: "char", char: "a" },
    });
    expect(parsePressKey("$")).toEqual({
      modifiers: [],
      key: { kind: "char", char: "$" },
    });
  });

  test("refuses keys outside the grammar as UNSUPPORTED_CAPABILITY", () => {
    try {
      parsePressKey("Ctrl+a");
      throw new Error("unreachable");
    } catch (err) {
      expect(err).toBeInstanceOf(EngineError);
      expect((err as EngineError).code).toBe("UNSUPPORTED_CAPABILITY");
    }
  });
});

describe("throwIfActionError", () => {
  test("maps NODE_STALE sentinels to a retryable EngineError", () => {
    try {
      throwIfActionError(
        { __e2eError: "NODE_STALE", message: "node n9 is gone" },
        { id: "n9", revision: "1" },
      );
      throw new Error("unreachable");
    } catch (err) {
      expect(err).toBeInstanceOf(EngineError);
      const e = err as EngineError;
      expect(e.code).toBe("NODE_STALE");
      expect(e.retryable).toBe(true);
    }
  });

  test("a null or non-object perform result throws ENGINE_FAILURE", () => {
    for (const bad of [null, undefined, "ok", 42, true]) {
      try {
        throwIfActionError(bad, { id: "n1", revision: "" });
        throw new Error("unreachable");
      } catch (err) {
        expect(err).toBeInstanceOf(EngineError);
        expect((err as EngineError).code).toBe("ENGINE_FAILURE");
      }
    }
  });

  test("maps NOT_ACTIONABLE without retry, and passes ok results", () => {
    expect(() =>
      throwIfActionError({ ok: true }, { id: "n1", revision: "" }),
    ).not.toThrow();
    try {
      throwIfActionError(
        { __e2eError: "NOT_ACTIONABLE", message: "not editable" },
        { id: "n1", revision: "" },
      );
      throw new Error("unreachable");
    } catch (err) {
      const e = err as EngineError;
      expect(e.code).toBe("NOT_ACTIONABLE");
      expect(e.retryable).toBe(false);
    }
  });
});
