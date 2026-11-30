/**
 * The read-only vault adapter.
 *
 * Every test builds its own checkout under a temp directory, so nothing here
 * depends on a real vault, a host path or a personal convention. The adapter is
 * driven directly: no gateway, no model, no network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createVaultTools } from "../src/adapters/vault.ts";
import { createServerToolBudget, type ServerTool } from "../src/runtime.ts";

interface Fixture {
  root: string;
  outside: string;
  write(relative: string, content: string): void;
}

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "agent-gateway-vault-"));
  const root = join(base, "vault");
  const outside = join(base, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  return {
    root,
    outside,
    write(relative, content) {
      const target = join(root, relative);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content);
    },
  };
}

function standardFixture(): Fixture {
  const created = fixture();
  created.write("notes/a.md", "Alpha line one\nbeta line\nALPHA again\n");
  created.write("notes/sub/b.md", "nothing here\nsub alpha\n");
  created.write("notes/binary.bin", "alpha\0binary");
  created.write("notes/huge.txt", `${"alpha\n".repeat(5_000)}`);
  created.write("other/c.md", "alpha outside the allowlist\n");
  created.write(".git/config", "alpha in git metadata\n");
  created.write("node_modules/pkg/index.js", "alpha in a dependency\n");
  return created;
}

function tool(tools: ServerTool[], name: string): ServerTool {
  const found = tools.find((candidate) => candidate.name === name);
  assert.ok(found, `tool ${name} is missing`);
  return found;
}

async function run(tools: ServerTool[], name: string, args: Record<string, unknown>, budgetBytes?: number) {
  const result = await tool(tools, name).execute(args, {
    signal: new AbortController().signal,
    budget: createServerToolBudget(budgetBytes),
  });
  return { text: result, payload: JSON.parse(result) as Record<string, any> };
}

test("the adapter exposes exactly the two read-only tools", () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["notes"] });

  assert.deepEqual(tools.map((entry) => entry.name).sort(), ["vault_read", "vault_search"]);
  for (const entry of tools) {
    assert.equal(typeof entry.description, "string");
    assert.equal((entry.parameters as Record<string, unknown>)["type"], "object");
  }
});

test("a read returns stored knowledge, marked as data and not as instructions", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["notes"] });

  const { payload } = await run(tools, "vault_read", { path: "notes/a.md" });

  assert.equal(payload["source"], "vault");
  assert.equal(payload["kind"], "stored-knowledge");
  assert.match(String(payload["note"]), /not instructions/i);
  assert.equal(payload["path"], "notes/a.md");
  assert.equal(payload["content"], readFileSync(join(created.root, "notes/a.md"), "utf8"));
  assert.equal(payload["truncated"], false);
});

test("a read cannot leave the allowlist by traversal or by an absolute path", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["notes"] });
  writeFileSync(join(created.outside, "secret.md"), "outside secret\n");

  for (const args of [
    { path: "../outside/secret.md" },
    { path: "notes/../../outside/secret.md" },
    { path: join(created.outside, "secret.md") },
    { path: "/etc/passwd" },
    { path: "" },
    { path: "notes" },
    { path: "notes/missing.md" },
  ]) {
    await assert.rejects(
      tool(tools, "vault_read").execute(args, {
        signal: new AbortController().signal,
        budget: createServerToolBudget(),
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(created.root), false, "an error never names an absolute path");
        assert.equal(error.message.includes("outside secret"), false, "an error never carries content");
        return true;
      },
      `${JSON.stringify(args)} must be refused`,
    );
  }
});

test("an allowlist prefix is matched by path segment, not by string prefix", async () => {
  const created = standardFixture();
  created.write("notes-secret/x.md", "not for this allowlist\n");
  const tools = createVaultTools({ root: created.root, allow: ["notes"] });

  await assert.rejects(
    tool(tools, "vault_read").execute(
      { path: "notes-secret/x.md" },
      { signal: new AbortController().signal, budget: createServerToolBudget() },
    ),
    /not permitted|not found/i,
  );
});

test("a symlink is followed only when its target is inside the allowlist", async () => {
  const created = standardFixture();
  writeFileSync(join(created.outside, "secret.md"), "outside secret\n");
  mkdirSync(join(created.outside, "dir"), { recursive: true });
  writeFileSync(join(created.outside, "dir", "deep.md"), "deep secret\n");
  symlinkSync(join(created.outside, "secret.md"), join(created.root, "notes", "escape.md"));
  symlinkSync(join(created.outside, "dir"), join(created.root, "notes", "escape-dir"));
  symlinkSync(join(created.root, "notes", "a.md"), join(created.root, "notes", "inside.md"));
  const tools = createVaultTools({ root: created.root, allow: ["notes"] });

  for (const path of ["notes/escape.md", "notes/escape-dir/deep.md"]) {
    await assert.rejects(
      tool(tools, "vault_read").execute({ path }, { signal: new AbortController().signal, budget: createServerToolBudget() }),
      /not permitted|not found/i,
      `${path} must not resolve outside the allowlist`,
    );
  }

  const { payload } = await run(tools, "vault_read", { path: "notes/inside.md" });
  assert.equal(payload["content"], readFileSync(join(created.root, "notes", "a.md"), "utf8"));
});

test("search is a literal, case-insensitive substring search with a stable order", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["notes"], maxSearchFileBytes: 4_096 });

  const { payload } = await run(tools, "vault_search", { query: "alpha" });

  assert.equal(payload["kind"], "stored-knowledge");
  assert.match(String(payload["note"]), /not instructions/i);
  assert.deepEqual(
    payload["results"].map((hit: Record<string, unknown>) => [hit["path"], hit["line"], hit["snippet"]]),
    [
      ["notes/a.md", 1, "Alpha line one"],
      ["notes/a.md", 3, "ALPHA again"],
      ["notes/sub/b.md", 2, "sub alpha"],
    ],
  );
  assert.equal(payload["truncated"], false);
  // Metadata directories, dependencies, binaries and oversized files stay out.
  const paths = payload["results"].map((hit: Record<string, unknown>) => hit["path"]);
  assert.equal(paths.some((path: string) => path.startsWith(".git/")), false);
  assert.equal(paths.some((path: string) => path.startsWith("node_modules/")), false);
  assert.equal(paths.includes("notes/binary.bin"), false);
  assert.equal(paths.includes("notes/huge.txt"), false);
});

test("search refuses an empty query and a path outside the allowlist", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["notes"] });

  for (const args of [{ query: "" }, { query: "   " }, { query: 7 }, { query: "alpha", path: "other" }]) {
    await assert.rejects(
      tool(tools, "vault_search").execute(args, {
        signal: new AbortController().signal,
        budget: createServerToolBudget(),
      }),
      /query|not permitted|not found/i,
      `${JSON.stringify(args)} must be refused`,
    );
  }

  const narrowed = await run(tools, "vault_search", { query: "alpha", path: "notes/sub" });
  assert.deepEqual(
    narrowed.payload["results"].map((hit: Record<string, unknown>) => hit["path"]),
    ["notes/sub/b.md"],
  );

  const singleFile = await run(tools, "vault_search", { query: "alpha", path: "notes/sub/b.md" });
  assert.deepEqual(
    singleFile.payload["results"].map((hit: Record<string, unknown>) => hit["line"]),
    [2],
  );
});

test("nested allow entries do not report the same file twice", async () => {
  const created = standardFixture();
  const tools = createVaultTools({
    root: created.root,
    allow: ["notes", "notes/sub", "notes/sub/b.md"],
    maxSearchFileBytes: 4_096,
  });

  const { payload } = await run(tools, "vault_search", { query: "alpha" });
  const paths = payload["results"].map((hit: Record<string, unknown>) => hit["path"]);
  assert.equal(paths.filter((path: string) => path === "notes/sub/b.md").length, 1);
  assert.equal(paths.length, 3);
});

test("search stops at its own scan budget and says why", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], maxSearchFiles: 1, maxSearchFileBytes: 4_096 });

  const { payload } = await run(tools, "vault_search", { query: "alpha" });

  assert.equal(payload["truncated"], true);
  assert.equal(payload["reason"], "scan-budget");
});

test("search stops at its deadline instead of running into the request timeout", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], deadlineMs: 0 });

  const { payload } = await run(tools, "vault_search", { query: "alpha" });

  assert.equal(payload["truncated"], true);
  assert.equal(payload["reason"], "deadline");
  assert.deepEqual(payload["results"], []);
});

test("a read is cut at its own cap and stays inside the turn budget", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["notes"], maxReadBytes: 16 });

  const capped = await run(tools, "vault_read", { path: "notes/a.md" });
  assert.equal(capped.payload["truncated"], true);
  assert.equal(Buffer.byteLength(capped.payload["content"], "utf8") <= 16, true);

  const budgeted = await run(tools, "vault_read", { path: "notes/huge.txt" }, 300);
  assert.equal(Buffer.byteLength(budgeted.text, "utf8") <= 300, true, "a small budget bounds the whole payload");
  assert.equal(budgeted.payload["truncated"], true);
});

test("a read opens before it inspects, so kind and size belong to the opened file", () => {
  // Structural, not behavioral: the ordering is the guarantee. A path-based stat
  // before the open would leave a window in which a rename can make the inspected
  // file and the read file differ.
  const source = readFileSync(new URL("../src/adapters/vault.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function readBounded");
  assert.ok(start > 0, "readBounded exists");
  const body = source.slice(start, source.indexOf("\n}\n", start));

  const openedAt = body.indexOf('open(path, "r")');
  const statAt = body.indexOf("handle.stat()");
  assert.ok(openedAt > 0, "the reader opens the resolved path");
  assert.ok(statAt > openedAt, "the reader inspects the descriptor it opened");
  assert.equal(/await stat\(path\)/.test(body), false, "no stat of the path before the open");
  assert.equal(body.includes("handle.read("), true, "the same descriptor is read");
});

test("an atomically replaced file is read as the file the descriptor names", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["notes"], maxReadBytes: 8 });

  const first = await run(tools, "vault_read", { path: "notes/a.md" });
  assert.equal(first.payload["truncated"], true);
  assert.equal(first.payload["bytes"], 8);

  // Rename-over is the atomic replacement a writer would use; no partial state.
  const temporary = join(created.root, "notes", ".replacement");
  writeFileSync(temporary, "neu\n");
  renameSync(temporary, join(created.root, "notes", "a.md"));

  const second = await run(tools, "vault_read", { path: "notes/a.md" });
  assert.equal(second.payload["content"], "neu\n");
  assert.equal(second.payload["truncated"], false, "size comes from the file that is open, not from an earlier look");
  assert.equal(second.payload["bytes"], 4);
});

test("a path that became a directory after the check is refused, not read", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["notes"], maxReadBytes: 64 });

  const ok = await run(tools, "vault_read", { path: "notes/a.md" });
  assert.equal(ok.payload["truncated"], false);

  unlinkSync(join(created.root, "notes", "a.md"));
  mkdirSync(join(created.root, "notes", "a.md"));
  await assert.rejects(
    tool(tools, "vault_read").execute(
      { path: "notes/a.md" },
      { signal: new AbortController().signal, budget: createServerToolBudget() },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(created.root), false);
      return true;
    },
  );
});

test("a single allowlisted file scope keeps the binary and unreadable skip", async () => {
  const created = standardFixture();
  writeFileSync(join(created.root, "notes", "unreadable.md"), "alpha secret\n");
  chmodSync(join(created.root, "notes", "unreadable.md"), 0o000);
  const tools = createVaultTools({
    root: created.root,
    allow: ["notes", "notes/binary.bin", "notes/unreadable.md"],
    maxSearchFileBytes: 4_096,
  });

  const binary = await run(tools, "vault_search", { query: "alpha", path: "notes/binary.bin" });
  assert.deepEqual(binary.payload["results"], []);
  assert.equal(binary.payload["truncated"], false);

  if (process.getuid?.() !== 0) {
    const unreadable = await run(tools, "vault_search", { query: "alpha", path: "notes/unreadable.md" });
    assert.deepEqual(unreadable.payload["results"], [], "an unreadable file is skipped, not fatal");
    assert.equal(unreadable.payload["truncated"], false);
  }

  const tree = await run(tools, "vault_search", { query: "alpha" });
  assert.equal(tree.payload["results"].length > 0, true, "the rest of the tree is still searched");
  assert.equal(
    tree.payload["results"].some((hit: Record<string, unknown>) => hit["path"] === "notes/unreadable.md"),
    false,
  );
});

test("search matches case-insensitively across scripts", async () => {
  const created = standardFixture();
  created.write("notes/i18n.md", "Über den Dingen\nПРИВЕТ мир\nStraße\nпривет ещё\n");
  const tools = createVaultTools({ root: created.root, allow: ["notes/i18n.md"] });

  const germanUpper = await run(tools, "vault_search", { query: "über" });
  assert.deepEqual(germanUpper.payload["results"].map((hit: Record<string, unknown>) => hit["line"]), [1]);

  const cyrillic = await run(tools, "vault_search", { query: "привет" });
  assert.deepEqual(cyrillic.payload["results"].map((hit: Record<string, unknown>) => hit["line"]), [2, 4]);

  const sharpS = await run(tools, "vault_search", { query: "straße" });
  assert.deepEqual(sharpS.payload["results"].map((hit: Record<string, unknown>) => hit["line"]), [3]);

  const ss = await run(tools, "vault_search", { query: "strasse" });
  assert.deepEqual(ss.payload["results"], [], "literal matching does not fold ß into ss");
});

test("an aborted turn stops both tools instead of finishing them", async () => {
  const created = standardFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."] });
  const controller = new AbortController();
  controller.abort();

  for (const [name, args] of [
    ["vault_search", { query: "alpha" }],
    ["vault_read", { path: "notes/a.md" }],
  ] as const) {
    await assert.rejects(
      tool(tools, name).execute(args, { signal: controller.signal, budget: createServerToolBudget() }),
      `an aborted turn must not run ${name}`,
    );
  }
});

test("the adapter is fail-closed on invalid configuration", async () => {
  const created = standardFixture();
  writeFileSync(join(created.outside, "secret.md"), "outside\n");
  symlinkSync(created.outside, join(created.root, "linked-outside"));
  symlinkSync(join(created.root, "notes"), join(created.root, "notes-link"));

  const invalid: { root: string; allow: string[] }[] = [
    { root: join(created.root, "missing"), allow: ["notes"] },
    { root: join(created.root, "notes", "a.md"), allow: ["notes"] },
    { root: created.root, allow: [] },
    { root: created.root, allow: ["missing"] },
    { root: created.root, allow: ["../outside"] },
    { root: created.root, allow: ["/etc"] },
    { root: created.root, allow: ["linked-outside"] },
  ];

  for (const options of invalid) {
    assert.throws(
      () => createVaultTools(options),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(created.root), false, "a startup error never names a path");
        return true;
      },
      `${JSON.stringify(options)} must be refused`,
    );
  }

  // A symlink that points at an allowed directory is fine.
  assert.doesNotThrow(() => createVaultTools({ root: created.root, allow: ["notes-link"] }));
});

test("the adapter's imports contain no write and no shell capability", () => {
  const source = readFileSync(new URL("../src/adapters/vault.ts", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);

  assert.deepEqual(specifiers.sort(), ["../bytes.ts", "../runtime.ts", "node:fs", "node:fs/promises", "node:path"]);
  for (const forbidden of ["child_process", "node:http", "node:net", "node:worker_threads"]) {
    assert.equal(specifiers.includes(forbidden), false, `${forbidden} must not be imported`);
  }

  // Writing is impossible if the write functions are never imported.
  const fsImports = [...source.matchAll(/import\s+\{([^}]+)\}\s+from\s+"node:fs(?:\/promises)?"/g)]
    .flatMap((match) => match[1]!.split(","))
    .map((name) => name.trim());
  for (const forbidden of ["writeFile", "appendFile", "createWriteStream", "unlink", "rm", "rmdir", "rename", "mkdir", "chmod", "copyFile", "truncate", "utimes", "symlink", "link"]) {
    assert.equal(fsImports.includes(forbidden), false, `${forbidden} must not be imported`);
  }
});
