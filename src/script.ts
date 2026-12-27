/** What both clients send to the page to run a script once, and what it answers. */
import { Script } from "node:vm";

/** Outcomes the page keeps after it gave them. */
const KEPT_RUNS = 200;

/** What the page says of a script. `lost`: it knows nothing of it. */
export type Outcome = { json: string } | { failed: string } | { pending: true } | { lost: true };

const openOf = (script: string) => (/\bawait\b/.test(script) ? "async () => {" : "() => {");
const asExpression = (script: string) => `${openOf(script)} return (${script}\n); }`;
const asStatements = (script: string) => `${openOf(script)} ${script}\n}`;

interface Problem {
  readonly line: number;
  readonly message: string;
}

/** `text` has the script in it from its first line on, so the lines are the same. */
function problemOf(text: string): Problem | undefined {
  try {
    new Script(`(${text})`, { filename: "script" });
    return undefined;
  } catch (err) {
    const { message, stack } = err as Error;
    return { line: Number(/^script:(\d+)/.exec(stack ?? "")?.[1] ?? 1), message };
  }
}

function describe({ line, message }: Problem, script: string): string {
  const lines = script.trimEnd().split(/\r\n|[\n\r\u2028\u2029]/);
  // What is missing at the end is noticed after it, in what the client adds.
  const at = Math.min(line, lines.length);
  return `syntax error in line ${at} of the script: ${message}\n  ${lines[at - 1]!.trim().slice(0, 200)}`;
}

const withoutEnd = (script: string) => script.trimEnd().replace(/;+$/, "");

// Each comment can be read in one way only, or a line of slashes would take seconds.
const ONLY_COMMENTS = /^(?:[\s;]|\/\/.*(?:[\n\r\u2028\u2029]|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*$/;

/**
 * The script as an expression, or `undefined` when it is not one. In
 * `it; // a comment`, the expression ends at the `;`. One can also be in a text
 * or in the comment, so each is tried.
 */
function expressionOf(script: string): string | undefined {
  const whole = asExpression(withoutEnd(script));
  if (!problemOf(whole)) return whole;
  for (let at = script.indexOf(";"); at >= 0; at = script.indexOf(";", at + 1)) {
    if (!ONLY_COMMENTS.test(script.slice(at + 1))) continue;
    const start = script.slice(0, at);
    // What the engine adds is on the same line, so a `;` in a line comment hides it.
    if (!problemOf(`${openOf(start)} return (${start}); }`)) return asExpression(start);
    // This one ends a statement, so no expression ends at a later one.
    if (!problemOf(`${openOf(start)} ${start} }`)) return undefined;
  }
  return undefined;
}

/**
 * The script as a function: an expression gives its value, and statements what
 * they `return`. Only one that waits is `async`: the others give their value at
 * once.
 */
export function scriptFunction(script: string): string {
  return expressionOf(script) ?? asStatements(script);
}

/** Why the script cannot run, or `undefined`. */
export function syntaxError(script: string): string | undefined {
  const statements = problemOf(asStatements(script));
  if (!statements || expressionOf(script)) return undefined;
  const expression = problemOf(asExpression(withoutEnd(script)));
  if (!expression) return undefined;
  // The wrong one of the two stops early, as at the `:` of an object.
  return describe(expression.line > statements.line ? expression : statements, script);
}

/** The same, for one that can only be an expression. */
export function expressionError(script: string): string | undefined {
  const problem = problemOf(asExpression(script));
  return problem && describe(problem, script);
}

const PAGE_SOURCE = `
  const runs = window.__e2eTauriRuns || (window.__e2eTauriRuns = { byId: Object.create(null), given: [] });
  const give = (id, outcome) => {
    runs.given.push(id);
    if (runs.given.length > ${KEPT_RUNS}) delete runs.byId[runs.given.shift()];
    return outcome;
  };`;

/**
 * An expression that runs a script and gives its outcome or, for one that
 * waits, that it has started. It never gives a promise: the answer has to leave
 * before the page can go. On macOS the WebDriver plugin sends a script again
 * when WebKit loses the answer, also to the next page. So one that comes again
 * did not run, unless this page knows it.
 *
 * On macOS the bridge takes the value straight from WebKit, unless the text has
 * `await `, `async `, `(async`, `.then(`, `Promise.` or `new Promise(`. Then the
 * page sends it by a command of Tauri, which is refused to a page of another
 * site. So nothing here is written in one of these ways, which leaves it to the
 * script: that is why the names of the promise are in brackets.
 *
 * `plain` writes what `JSON.stringify` would lose as the commands of Tauri do.
 * What cannot be read, as bytes given to a worker, is left to `JSON.stringify`.
 */
export function startScript(script: string, id: string): string {
  return `((script, id) => {${PAGE_SOURCE}
  const plain = (key, value) => {
    try {
      if (value instanceof Map) return Object.fromEntries(value);
      if (value instanceof Uint8Array) return Array.from(value);
      if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
    } catch (e) {}
    return value;
  };
  const valueOf = (value) => ({ json: JSON.stringify(value, plain) || "null" });
  const errorOf = (error) => {
    try {
      const text = (error && error.message) || (typeof error === "object" && JSON.stringify(error)) || error;
      return { failed: String(text) };
    } catch (e) {
      return { failed: "an error that has no text" };
    }
  };
  let run = runs.byId[id];
  if (!run) {
    run = {};
    runs.byId[id] = run;
    try {
      const value = script();
      if (value && typeof value.then === "function") {
        run.waiting = Promise["resolve"](value)["then"](valueOf)["catch"](errorOf);
      } else {
        run.outcome = valueOf(value);
      }
    } catch (error) {
      run.outcome = errorOf(error);
    }
  }
  return run.outcome ? give(id, run.outcome) : { pending: true };
})(${scriptFunction(script)}, ${JSON.stringify(id)})`;
}

/**
 * An expression that gives the outcome of a script that has started, or
 * `pending` after `waitMs`. It can be asked again, also for a script that gave
 * its outcome at once, when that answer was lost.
 */
export function outcomeScript(id: string, waitMs: number): string {
  return `((id) => {${PAGE_SOURCE}
  const run = runs.byId[id];
  if (!run) return { lost: true };
  const later = new Promise((done) => setTimeout(done, ${waitMs}, { pending: true }));
  return Promise.race([run.outcome || run.waiting, later]).then((outcome) => (outcome.pending ? outcome : give(id, outcome)));
})(${JSON.stringify(id)})`;
}
