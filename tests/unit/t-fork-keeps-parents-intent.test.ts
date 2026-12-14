// covers: hook:aidlc-session-start, function:classifyFirstContact
//
// A chat branched from another one gets a new session id and no binding of its
// own, so SessionStart used to bind it to whatever the shared active-intent
// cursor named, not to the intent its parent chat was on. Claude Code writes the
// parent's session id into the branch's transcript ("forkedFrom"), and the
// branch now inherits the parent's binding. Without that lineage, or with a
// parent that has no binding, the chat follows the cursor as before.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createIntent,
  readActiveIntentCursor,
  readSessionBinding,
  setActiveIntentCursor,
  writeSessionBinding,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { AIDLC_SRC, cleanupTestProject, createTestProject, DEFAULT_SPACE, resetAidlcEnv } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const HOOK = join(AIDLC_SRC, "hooks", "aidlc-session-start.ts");
const PARENT_CHAT = "01995000-7a11-7000-8000-00000000f001";
const BRANCH_CHAT = "01995000-7a11-7000-8000-00000000f002";
const BRANCH_OF_BRANCH_CHAT = "01995000-7a11-7000-8000-00000000f003";

interface ThreeIntents {
  proj: string;
  intentA: string;
  intentB: string;
  intentC: string;
}

const projects: string[] = [];
afterEach(() => {
  while (projects.length > 0) cleanupTestProject(projects.pop());
});

// Three pieces of work open in one repo, one per window, and the shared cursor
// on the last one created.
function threeIntentsWithCursorOnTheLast(): ThreeIntents {
  resetAidlcEnv();
  const proj = createTestProject();
  projects.push(proj);
  const intentA = createIntent(proj, "intent a", DEFAULT_SPACE, "feature").dirName;
  const intentB = createIntent(proj, "intent b", DEFAULT_SPACE, "feature").dirName;
  const intentC = createIntent(proj, "intent c", DEFAULT_SPACE, "feature").dirName;
  setActiveIntentCursor(proj, intentC, DEFAULT_SPACE);
  return { proj, intentA, intentB, intentC };
}

function transcriptWith(proj: string, name: string, messages: object[]): string {
  const transcriptPath = join(proj, `${name}.jsonl`);
  writeFileSync(transcriptPath, `${messages.map((message) => JSON.stringify(message)).join("\n")}\n`);
  return transcriptPath;
}

function copiedFromParent(parentSessionId: string): object {
  return { type: "user", forkedFrom: { sessionId: parentSessionId, messageUuid: "msg-1" }, message: { role: "user", content: "hi" } };
}

function startSession(proj: string, sessionId: string, source: string, transcriptPath: string): void {
  const result = Bun.spawnSync({
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cmd: [BUN, HOOK],
    stdin: new TextEncoder().encode(
      JSON.stringify({ hook_event_name: "SessionStart", source, session_id: sessionId, transcript_path: transcriptPath }),
    ),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
  });
  const output = `${new TextDecoder().decode(result.stdout)}${new TextDecoder().decode(result.stderr)}`;
  expect(result.exitCode, output).toBe(0);
}

describe("a branched chat keeps its parent chat's intent", () => {
  for (const source of ["startup", "resume", "fork"]) {
    test(`a branch started with source ${source} binds to the parent's intent, not the cursor's`, () => {
      const { proj, intentA, intentC } = threeIntentsWithCursorOnTheLast();
      writeSessionBinding(proj, PARENT_CHAT, DEFAULT_SPACE, intentA, "switch");
      startSession(proj, BRANCH_CHAT, source, transcriptWith(proj, "branch", [copiedFromParent(PARENT_CHAT)]));
      expect(readSessionBinding(proj, BRANCH_CHAT)).toMatchObject({ intent: intentA, source: "fork" });
      expect(readActiveIntentCursor(proj, DEFAULT_SPACE), "the shared cursor is left where it was").toBe(intentC);
    });
  }

  test("a branch of a branch follows the chain back to the original intent", () => {
    const { proj, intentA } = threeIntentsWithCursorOnTheLast();
    writeSessionBinding(proj, PARENT_CHAT, DEFAULT_SPACE, intentA, "switch");
    startSession(proj, BRANCH_CHAT, "startup", transcriptWith(proj, "branch", [copiedFromParent(PARENT_CHAT)]));
    startSession(proj, BRANCH_OF_BRANCH_CHAT, "startup", transcriptWith(proj, "branch-of-branch", [copiedFromParent(BRANCH_CHAT)]));
    expect(readSessionBinding(proj, BRANCH_OF_BRANCH_CHAT)).toMatchObject({ intent: intentA, source: "fork" });
  });
});

describe("a chat without usable lineage follows the cursor as before", () => {
  test("a new chat whose transcript names no parent binds to the cursor's intent", () => {
    const { proj, intentA, intentC } = threeIntentsWithCursorOnTheLast();
    writeSessionBinding(proj, PARENT_CHAT, DEFAULT_SPACE, intentA, "switch");
    startSession(proj, BRANCH_CHAT, "startup", transcriptWith(proj, "plain", [{ type: "user", message: { content: "hi" } }]));
    expect(readSessionBinding(proj, BRANCH_CHAT)).toMatchObject({ intent: intentC });
    expect(readSessionBinding(proj, BRANCH_CHAT)?.source).not.toBe("fork");
  });

  test("a branch whose parent chat has no binding binds to the cursor's intent", () => {
    const { proj, intentC } = threeIntentsWithCursorOnTheLast();
    startSession(proj, BRANCH_CHAT, "startup", transcriptWith(proj, "branch", [copiedFromParent(PARENT_CHAT)]));
    expect(readSessionBinding(proj, BRANCH_CHAT)).toMatchObject({ intent: intentC });
    expect(readSessionBinding(proj, BRANCH_CHAT)?.source).not.toBe("fork");
  });

  test("a chat with no transcript file binds to the cursor's intent and starts normally", () => {
    const { proj, intentC } = threeIntentsWithCursorOnTheLast();
    startSession(proj, BRANCH_CHAT, "startup", join(proj, "no-such-transcript.jsonl"));
    expect(readSessionBinding(proj, BRANCH_CHAT)).toMatchObject({ intent: intentC });
  });

  test("a resumed chat that already has its own binding keeps it, whatever its transcript says", () => {
    const { proj, intentA, intentB } = threeIntentsWithCursorOnTheLast();
    writeSessionBinding(proj, PARENT_CHAT, DEFAULT_SPACE, intentA, "switch");
    writeSessionBinding(proj, BRANCH_CHAT, DEFAULT_SPACE, intentB, "switch");
    startSession(proj, BRANCH_CHAT, "resume", transcriptWith(proj, "branch", [copiedFromParent(PARENT_CHAT)]));
    expect(readSessionBinding(proj, BRANCH_CHAT)).toMatchObject({ intent: intentB, source: "switch" });
  });
});
