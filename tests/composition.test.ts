/**
 * The development composition root: selection is explicit, the default cannot
 * reach a model, and nothing is discovered. No test performs a network request.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SERVER_TOOL_BUDGET_BYTES,
  LIMITS_ENV,
  MAX_APPENDIX_BYTES,
  PI_AGENT_DIR_ENV,
  PI_NATIVE_ENV,
  RUNTIME_ENV,
  RUNTIMES,
  VAULT_ENV,
  composeGateway,
  parseRuntimeKind,
  startupMessage,
} from "../src/composition.ts";
import {
  MAX_SYSTEM_PROMPT_BYTES,
  PI_PROVIDER_ENV,
  SYSTEM_PROMPT_FILE_ENV,
  readSystemPromptFile,
} from "../src/runtimes/pi-provider.ts";
import { tempStore } from "./pi-upstream.ts";

const TOKEN = "gateway-token-for-tests";
const UPSTREAM_KEY = "upstream-key-for-tests";

function piEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    [RUNTIME_ENV]: "pi",
    AGENT_GATEWAY_TOKEN: TOKEN,
    [PI_PROVIDER_ENV.modelId]: "test-upstream",
    [PI_PROVIDER_ENV.baseUrl]: "https://upstream.invalid/v1",
    [PI_PROVIDER_ENV.apiKey]: UPSTREAM_KEY,
    [PI_PROVIDER_ENV.storeDir]: tempStore(),
    [PI_PROVIDER_ENV.systemPrompt]: "Answer briefly.",
    ...overrides,
  };
}

test("an unconfigured start composes the fake runtime and needs no provider values", () => {
  const { config, runtime } = composeGateway({ AGENT_GATEWAY_TOKEN: TOKEN });

  assert.equal(runtime, "fake");
  assert.equal(config.version, "0.1.0");
  assert.deepEqual(
    config.models.map((model) => model.id),
    ["assistant"],
  );
  assert.equal(config.principals[0]?.id, "local");
  assert.equal(config.principals[0]?.credential, TOKEN);
  assert.deepEqual(config.principals[0]?.models, ["assistant"]);
});

test("the turn budget is shortened only by an explicit positive integer", () => {
  const shortened = composeGateway({
    AGENT_GATEWAY_TOKEN: TOKEN,
    [LIMITS_ENV.requestTimeoutMs]: "50",
  });
  assert.equal(shortened.config.limits?.requestTimeoutMs, 50);

  const unset = composeGateway({ AGENT_GATEWAY_TOKEN: TOKEN });
  assert.equal(unset.config.limits, undefined, "the default 120 s budget must stay implicit");

  for (const value of ["0", "-1", "1.5", "50ms", "99999999999999999999"]) {
    assert.throws(
      () => composeGateway({ AGENT_GATEWAY_TOKEN: TOKEN, [LIMITS_ENV.requestTimeoutMs]: value }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(LIMITS_ENV.requestTimeoutMs) &&
        !error.message.includes(value),
      `${JSON.stringify(value)} must be rejected without echoing the value`,
    );
  }
});

test("the runtime is selected by name and defaults to fake", () => {
  assert.equal(parseRuntimeKind(undefined), "fake");
  assert.equal(parseRuntimeKind("  "), "fake");
  for (const kind of RUNTIMES) assert.equal(parseRuntimeKind(kind), kind);

  // A larger or different value is a startup error, never a silent downgrade.
  for (const value of ["real", "PI", "pi, fake", "openai"]) {
    assert.throws(
      () => parseRuntimeKind(value),
      (error: unknown) => error instanceof Error && error.message.includes(RUNTIME_ENV),
      `${value} must be rejected`,
    );
  }
});

test("explicit pi composition builds a runtime without contacting the upstream", () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error("composition must not fetch");
  }) as typeof fetch;

  let composed;
  try {
    composed = composeGateway(piEnv({ AGENT_GATEWAY_MODELS: " assistant , reviewer " }));
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(calls, 0);
  assert.equal(composed.runtime, "pi");
  assert.deepEqual(
    composed.config.models.map((model) => model.id),
    ["assistant", "reviewer"],
  );
  assert.equal(typeof composed.config.runtime.startConversation, "function");
  assert.equal(typeof composed.config.runtime.resumeConversation, "function");
});

test("pi without provider environment fails by variable name, never by value", () => {
  for (const key of ["modelId", "baseUrl", "apiKey", "storeDir", "systemPrompt"] as const) {
    const env = piEnv({ [PI_PROVIDER_ENV[key]]: undefined });
    assert.throws(
      () => composeGateway(env),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(PI_PROVIDER_ENV[key]) &&
        !error.message.includes(TOKEN) &&
        !error.message.includes(UPSTREAM_KEY),
      `missing ${PI_PROVIDER_ENV[key]} must be reported`,
    );
  }
});

test("a missing gateway credential fails before any runtime is composed", () => {
  const cases: Record<string, string | undefined>[] = [{}, { ...piEnv() }];
  for (const env of cases) {
    const withoutToken = { ...env };
    delete withoutToken.AGENT_GATEWAY_TOKEN;
    assert.throws(
      () => composeGateway(withoutToken),
      (error: unknown) =>
        error instanceof Error && error.message.includes("AGENT_GATEWAY_TOKEN") && !error.message.includes(UPSTREAM_KEY),
    );
  }
});

test("the upstream credential is refused as a client credential", () => {
  assert.throws(
    () => composeGateway(piEnv({ AGENT_GATEWAY_TOKEN: UPSTREAM_KEY })),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("AGENT_GATEWAY_TOKEN") &&
      error.message.includes("PI_API_KEY") &&
      !error.message.includes(UPSTREAM_KEY),
  );
});

test("a model list with no usable id is rejected", () => {
  assert.throws(
    () => composeGateway({ AGENT_GATEWAY_TOKEN: TOKEN, AGENT_GATEWAY_MODELS: " , , " }),
    (error: unknown) => error instanceof Error && error.message.includes("AGENT_GATEWAY_MODELS"),
  );
});

test("the startup line carries runtime, url and logical models only", () => {
  const line = startupMessage({ url: "http://127.0.0.1:8787", runtime: "pi", models: ["assistant"] });

  assert.match(line, /pi runtime/);
  assert.match(line, /http:\/\/127\.0\.0\.1:8787/);
  for (const secret of [TOKEN, UPSTREAM_KEY, "https://upstream.invalid/v1", "Answer briefly."]) {
    assert.equal(line.includes(secret), false);
  }
});

test("a failed start exits with the variable name only, without a stack", () => {
  const script = fileURLToPath(new URL("../src/main.ts", import.meta.url));

  const unknownRuntime = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    timeout: 20_000,
    env: { AGENT_GATEWAY_RUNTIME: "openai", AGENT_GATEWAY_TOKEN: "token-that-must-not-be-printed" },
  });
  assert.equal(unknownRuntime.status, 1);
  assert.match(unknownRuntime.stderr, /AGENT_GATEWAY_RUNTIME/);
  assert.equal(unknownRuntime.stderr.includes("token-that-must-not-be-printed"), false);
  assert.equal(unknownRuntime.stderr.includes("    at "), false, "no stack trace on a configuration error");

  const incompleteProvider = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    timeout: 20_000,
    env: { AGENT_GATEWAY_RUNTIME: "pi", AGENT_GATEWAY_TOKEN: "token-that-must-not-be-printed" },
  });
  assert.equal(incompleteProvider.status, 1);
  assert.match(incompleteProvider.stderr, /Missing Pi provider configuration/);
  assert.match(incompleteProvider.stderr, /PI_MODEL_ID/);
  assert.equal(incompleteProvider.stderr.includes("token-that-must-not-be-printed"), false);
});

/* ------------------------------------------------------------------------- *
 * Deployment prompt and the read-only vault adapter.
 *
 * Both are deployment configuration: a file path and a directory allowlist the
 * operator owns. Nothing about either is derived, defaults, or printed.
 * ------------------------------------------------------------------------- */

function workspace(): string {
  return tempStore();
}

function promptFile(content: string): string {
  const dir = workspace();
  const file = join(dir, "system-prompt.md");
  writeFileSync(file, content);
  return file;
}

test("a prompt file replaces the inline prompt", () => {
  const file = promptFile("Zeile eins.\n\nZeile zwei.\n");
  const composed = composeGateway(
    piEnv({ [PI_PROVIDER_ENV.systemPrompt]: undefined, [SYSTEM_PROMPT_FILE_ENV]: file }),
  );

  assert.equal(composed.runtime, "pi");
  assert.equal(readSystemPromptFile(file), "Zeile eins.\n\nZeile zwei.\n");
});

test("the two prompt sources are mutually exclusive", () => {
  const file = promptFile("Eine Zeile.\n");

  assert.throws(
    () => composeGateway(piEnv({ [SYSTEM_PROMPT_FILE_ENV]: file })),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(PI_PROVIDER_ENV.systemPrompt) &&
      error.message.includes(SYSTEM_PROMPT_FILE_ENV) &&
      !error.message.includes("Eine Zeile."),
    "both set must be refused by name",
  );

  assert.throws(
    () => composeGateway(piEnv({ [PI_PROVIDER_ENV.systemPrompt]: undefined })),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(PI_PROVIDER_ENV.systemPrompt) &&
      error.message.includes(SYSTEM_PROMPT_FILE_ENV),
    "neither set must be refused by name",
  );
});

test("a prompt file is validated without echoing its path or content", () => {
  const missing = join(workspace(), "no-such-prompt.md");
  assert.throws(
    () => composeGateway(piEnv({ [PI_PROVIDER_ENV.systemPrompt]: undefined, [SYSTEM_PROMPT_FILE_ENV]: missing })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp(SYSTEM_PROMPT_FILE_ENV));
      assert.equal(error.message.includes(missing), false, "no absolute path in a startup error");
      return true;
    },
  );

  const empty = promptFile("   \n\n");
  assert.throws(
    () => composeGateway(piEnv({ [PI_PROVIDER_ENV.systemPrompt]: undefined, [SYSTEM_PROMPT_FILE_ENV]: empty })),
    /prompt/i,
  );

  const oversized = promptFile("p".repeat(MAX_SYSTEM_PROMPT_BYTES + 1));
  assert.throws(
    () => composeGateway(piEnv({ [PI_PROVIDER_ENV.systemPrompt]: undefined, [SYSTEM_PROMPT_FILE_ENV]: oversized })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes("pppp"), false, "never the content");
      assert.equal(error.message.includes(oversized), false, "never the path");
      return true;
    },
  );
});

function vaultEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const dir = workspace();
  mkdirSync(join(dir, "notes"), { recursive: true });
  writeFileSync(join(dir, "notes", "a.md"), "Eine Notiz.\n");
  writeFileSync(join(dir, "notes", "b.md"), "Noch eine Notiz.\n");
  return piEnv({ [VAULT_ENV.root]: dir, [VAULT_ENV.allow]: "notes", ...overrides });
}

test("vault tools are composed only with their allowlist and reserve their names", () => {
  const composed = composeGateway(vaultEnv());

  assert.equal(composed.runtime, "pi");
  assert.deepEqual(composed.config.serverToolNames, ["vault_read", "vault_search"]);

  const withoutVault = composeGateway(piEnv());
  assert.equal(withoutVault.config.serverToolNames, undefined, "no deployment-wide default");
  assert.deepEqual(withoutVault.config.serverToolNames ?? [], []);
});

test("vault configuration is fail-closed and names variables, never paths", () => {
  const root = vaultEnv()[VAULT_ENV.root]!;

  const cases: [string, Record<string, string | undefined>][] = [
    ["allow without root", piEnv({ [VAULT_ENV.allow]: "notes" })],
    ["root without allow", vaultEnv({ [VAULT_ENV.allow]: undefined })],
    ["empty allowlist", vaultEnv({ [VAULT_ENV.allow]: " , , " })],
    ["allow outside the root", vaultEnv({ [VAULT_ENV.allow]: "../etc" })],
    ["allow that does not exist", vaultEnv({ [VAULT_ENV.allow]: "missing" })],
    ["absolute allow entry", vaultEnv({ [VAULT_ENV.allow]: "/etc" })],
  ];

  for (const [label, env] of cases) {
    assert.throws(
      () => composeGateway(env),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(root), false, `no path in the error for ${label}`);
        return true;
      },
      label,
    );
  }
});

test("vault tools need a runtime that can execute server tools", () => {
  assert.throws(
    () => composeGateway({ ...vaultEnv(), [RUNTIME_ENV]: "fake" }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(RUNTIME_ENV) &&
      error.message.includes(VAULT_ENV.root),
    "a fake deployment cannot host vault tools",
  );
});

test("the default server tool budget is 64 KiB and can only be lowered explicitly", () => {
  assert.equal(DEFAULT_SERVER_TOOL_BUDGET_BYTES, 64 * 1024);

  assert.throws(
    () => composeGateway(vaultEnv({ [VAULT_ENV.serverToolBudgetBytes]: "0" })),
    (error: unknown) => error instanceof Error && error.message.includes(VAULT_ENV.serverToolBudgetBytes),
  );
  assert.doesNotThrow(() => composeGateway(vaultEnv({ [VAULT_ENV.serverToolBudgetBytes]: "4096" })));
});

test("the deny list is optional and validated by variable name, never by path", () => {
  const root = vaultEnv()[VAULT_ENV.root]!;
  // Absent changes nothing: the previous composition is byte for byte the same.
  assert.equal(VAULT_ENV.deny, "AGENT_GATEWAY_VAULT_DENY");
  assert.doesNotThrow(() => composeGateway(vaultEnv()));
  assert.doesNotThrow(() => composeGateway(vaultEnv({ [VAULT_ENV.deny]: "notes/b.md" })));
  assert.doesNotThrow(() => composeGateway(vaultEnv({ [VAULT_ENV.deny]: " , notes/b.md , " })));
  assert.deepEqual(
    composeGateway(vaultEnv({ [VAULT_ENV.deny]: "notes/b.md" })).config.serverToolNames,
    ["vault_read", "vault_search"],
    "a deny list does not add or remove a tool",
  );

  // Composition-level mistakes are named as such.
  for (const [label, env] of [
    ["deny without root", piEnv({ [VAULT_ENV.deny]: "notes" })],
    ["empty deny list", vaultEnv({ [VAULT_ENV.deny]: " , , " })],
  ] as [string, Record<string, string | undefined>][]) {
    assert.throws(
      () => composeGateway(env),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(VAULT_ENV.deny), `${label} names the variable`);
        assert.equal(error.message.includes(root), false, `no path in the error for ${label}`);
        return true;
      },
      label,
    );
  }

  // Path-level mistakes are refused by the adapter, generically: the entry is not
  // echoed, so a startup error cannot leak what the deny list protects.
  for (const [label, entry] of [
    ["deny outside the root", "../etc"],
    ["deny that does not exist", "missing"],
    ["absolute deny entry", "/etc"],
  ] as [string, string][]) {
    assert.throws(
      () => composeGateway(vaultEnv({ [VAULT_ENV.deny]: entry })),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /deny entry/i, `${label} is reported as a deny entry`);
        assert.equal(error.message.includes(root), false, `no path in the error for ${label}`);
        assert.equal(error.message.includes(entry), false, `${label} does not echo the entry`);
        return true;
      },
      label,
    );
  }
});

test("the deny list reaches the adapter, not only the configuration parser", () => {
  // Structural, not behavioural: composeGateway builds its runtime internally, so
  // the wiring is not reachable through the public API. The one failure mode a
  // parser bug must not have is validating a deny list and then dropping it.
  const source = readFileSync(new URL("../src/composition.ts", import.meta.url), "utf8");
  const call = /createVaultTools\(\{([^}]*)\}\)/.exec(source);
  assert.ok(call, "the adapter is created in exactly one place");
  const options = call[1]!;
  assert.match(options, /root:\s*vault\.root/);
  assert.match(options, /allow:\s*vault\.allow/);
  assert.match(options, /deny:\s*vault\.deny/);
});

/* ------------------------------------------------------------------------- *
 * Embedding-supplied server tools.
 *
 * A deployment that adds its own server tools must be able to compose them with
 * the adapter's tools, and a duplicated name is a startup error: two owners for
 * one tool name is exactly the ambiguity the request path refuses.
 * ------------------------------------------------------------------------- */

function embeddingTool(name: string) {
  return {
    name,
    description: "Deployment-owned tool.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => "{}",
  };
}

test("an embedding tool colliding with a vault tool is refused at startup", () => {
  for (const name of ["vault_read", "vault_search"]) {
    assert.throws(
      () => composeGateway(vaultEnv(), { serverTools: [embeddingTool(name)] }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(name) &&
        /twice|duplicate|unique/i.test(error.message) &&
        !error.message.includes(join("vault", "notes")),
      `${name} must be refused before the runtime is built`,
    );
  }

  assert.throws(
    () => composeGateway(vaultEnv(), { serverTools: [embeddingTool("task_read"), embeddingTool("task_read")] }),
    (error: unknown) => error instanceof Error && error.message.includes("task_read"),
    "a duplicate inside the embedding list is refused too",
  );
});

test("embedding tools are composed, reserved and named on the config", () => {
  const composed = composeGateway(vaultEnv(), { serverTools: [embeddingTool("task_read")] });

  assert.equal(composed.runtime, "pi");
  assert.deepEqual(composed.config.serverToolNames, ["task_read", "vault_read", "vault_search"]);

  const withoutVault = composeGateway(piEnv(), { serverTools: [embeddingTool("task_read")] });
  assert.deepEqual(withoutVault.config.serverToolNames, ["task_read"]);
});

test("embedding tools need a runtime that can execute them", () => {
  assert.throws(
    () => composeGateway({ AGENT_GATEWAY_TOKEN: TOKEN }, { serverTools: [embeddingTool("task_read")] }),
    (error: unknown) =>
      error instanceof Error && error.message.includes(RUNTIME_ENV) && error.message.includes("server tool"),
  );
});

function nativeEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const root = tempStore();
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  return {
    [RUNTIME_ENV]: "pi-native",
    AGENT_GATEWAY_TOKEN: TOKEN,
    [PI_NATIVE_ENV.cwd]: cwd,
    [PI_NATIVE_ENV.agentDir]: agentDir,
    [PI_NATIVE_ENV.storeDir]: join(root, "store"),
    ...overrides,
  };
}

test("native mode is explicit and names only the three paths it needs", () => {
  const env = nativeEnv();
  const composed = composeGateway(env);

  assert.equal(composed.runtime, "pi-native");
  assert.ok(composed.config.runtime.reservedToolNames !== undefined, "the runtime contributes its own tool names");
  // Nothing static can be known before the session is probed.
  assert.equal(composed.config.serverToolNames, undefined);

  for (const name of [PI_NATIVE_ENV.cwd, PI_NATIVE_ENV.agentDir, PI_NATIVE_ENV.storeDir]) {
    const missing = nativeEnv();
    delete missing[name];
    assert.throws(
      () => composeGateway(missing),
      (error: unknown) => error instanceof Error && error.message.includes(name),
      `${name} must be required`,
    );
  }
});

test("native composition makes no network request and never echoes a value", () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error("composition must not fetch");
  }) as typeof fetch;

  try {
    assert.doesNotThrow(() => composeGateway(nativeEnv()));
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0);

  const env = nativeEnv({ [PI_NATIVE_ENV.cwd]: "secret-looking-cwd-value" });
  const composed = composeGateway(env);
  // The value reaches no startup line or error text.
  const line = startupMessage({ url: "http://127.0.0.1:1", runtime: composed.runtime, models: ["assistant"] });
  assert.equal(line.includes("secret-looking-cwd-value"), false);
  assert.equal(line.includes(TOKEN), false);
});

test("the optional node appendix is read once, bounded and named by its variable", () => {
  const missing = nativeEnv({ [PI_NATIVE_ENV.appendixFile]: join(tempStore(), "absent.md") });
  assert.throws(
    () => composeGateway(missing),
    (error: unknown) => error instanceof Error && error.message.includes(PI_NATIVE_ENV.appendixFile),
  );

  const emptyDir = tempStore();
  const emptyFile = join(emptyDir, "empty.md");
  writeFileSync(emptyFile, "   \n");
  assert.throws(
    () => composeGateway(nativeEnv({ [PI_NATIVE_ENV.appendixFile]: emptyFile })),
    (error: unknown) => error instanceof Error && error.message.includes(PI_NATIVE_ENV.appendixFile),
  );

  const oversized = join(tempStore(), "big.md");
  writeFileSync(oversized, "x".repeat(MAX_APPENDIX_BYTES + 1));
  assert.throws(
    () => composeGateway(nativeEnv({ [PI_NATIVE_ENV.appendixFile]: oversized })),
    (error: unknown) => error instanceof Error && error.message.includes(PI_NATIVE_ENV.appendixFile),
  );

  const valid = join(tempStore(), "node.md");
  writeFileSync(valid, "This client extends the same agent.\n");
  assert.doesNotThrow(() => composeGateway(nativeEnv({ [PI_NATIVE_ENV.appendixFile]: valid })));
});

test("vault tools and embedding server tools stay in the explicit pi mode", () => {
  const withVault = nativeEnv({ [VAULT_ENV.root]: tempStore(), [VAULT_ENV.allow]: "notes" });
  assert.throws(
    () => composeGateway(withVault),
    (error: unknown) => error instanceof Error && error.message.includes(VAULT_ENV.root),
  );

  assert.throws(
    () =>
      composeGateway(nativeEnv(), {
        serverTools: [{ name: "clock", description: "time", parameters: {}, execute: async () => "12:00" }],
      }),
    (error: unknown) => error instanceof Error && error.message.includes(RUNTIME_ENV),
  );
});

test("native composition points Pi's agent directory at PI_NATIVE_AGENT_DIR", () => {
  const previous = process.env[PI_AGENT_DIR_ENV];
  const env = nativeEnv();
  delete process.env[PI_AGENT_DIR_ENV];
  try {
    assert.doesNotThrow(() => composeGateway(env));
    assert.equal(resolve(process.env[PI_AGENT_DIR_ENV] ?? ""), resolve(env[PI_NATIVE_ENV.agentDir]!));
  } finally {
    if (previous === undefined) delete process.env[PI_AGENT_DIR_ENV];
    else process.env[PI_AGENT_DIR_ENV] = previous;
  }
});

test("a conflicting Pi agent directory is refused instead of splitting the configuration", () => {
  const previous = process.env[PI_AGENT_DIR_ENV];
  const other = join(tempStore(), "elsewhere");
  mkdirSync(other, { recursive: true });
  try {
    // The operator names a different directory than the native session uses.
    assert.throws(
      () => composeGateway(nativeEnv({ [PI_AGENT_DIR_ENV]: other })),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(PI_AGENT_DIR_ENV) &&
        error.message.includes(PI_NATIVE_ENV.agentDir) &&
        !error.message.includes(other),
      "the error names both variables and no path",
    );
  } finally {
    if (previous === undefined) delete process.env[PI_AGENT_DIR_ENV];
    else process.env[PI_AGENT_DIR_ENV] = previous;
  }
});
