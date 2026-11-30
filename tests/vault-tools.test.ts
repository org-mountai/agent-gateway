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

/* -------------------------------------------------------------------- deny -- *
 * The deny list is the generic exclusion a deployment needs when its allowlist
 * is the whole root. Nothing here knows what a deployment considers private: the
 * fixture names are arbitrary, the rule is path-based and deny wins over allow.
 * ---------------------------------------------------------------------------- */

function denyFixture(): Fixture {
  const created = fixture();
  created.write("notes/a.md", "alpha public\n");
  created.write("notes/open/b.md", "alpha open\n");
  created.write("notes/internal/ledger.md", "alpha internal\n");
  created.write("notes/internal/deep/more.md", "alpha deep\n");
  created.write("other/c.md", "alpha other\n");
  created.write("restricted/x.md", "alpha restricted\n");
  return created;
}

/** Deny entries used by most tests below; deliberately unremarkable names. */
const DENY = ["notes/internal", "other/c.md", "restricted"] as const;

async function refuse(
  tools: ServerTool[],
  name: string,
  args: Record<string, unknown>,
  label: string,
  root?: string,
): Promise<void> {
  await assert.rejects(
    tool(tools, name).execute(args, { signal: new AbortController().signal, budget: createServerToolBudget() }),
    (error: unknown) => {
      assert.ok(error instanceof Error, label);
      assert.equal(error.message.includes("alpha"), false, `${label}: an error never carries content`);
      if (root !== undefined) {
        assert.equal(error.message.includes(root), false, `${label}: an error never names an absolute path`);
      }
      for (const entry of DENY) {
        assert.equal(error.message.includes(entry), false, `${label}: an error never names a deny entry`);
      }
      return true;
    },
    label,
  );
}

test("a denied file is refused for read even when the allowlist admits it", async () => {
  const created = denyFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY });

  await refuse(tools, "vault_read", { path: "other/c.md" }, "denied single file", created.root);
  await refuse(tools, "vault_read", { path: "restricted/x.md" }, "file below a denied directory", created.root);

  const allowed = await run(tools, "vault_read", { path: "notes/a.md" });
  assert.equal(allowed.payload["content"], "alpha public\n");
});

test("a denied directory is refused for read, itself and every descendant", async () => {
  const created = denyFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY });

  for (const path of ["notes/internal", "notes/internal/ledger.md", "notes/internal/deep/more.md"]) {
    await refuse(tools, "vault_read", { path }, `${path} is denied`, created.root);
  }

  const sibling = await run(tools, "vault_read", { path: "notes/open/b.md" });
  assert.equal(sibling.payload["content"], "alpha open\n", "a sibling of the denied subtree stays readable");
});

test("deny wins over an allow entry that names or contains it", async () => {
  const nestedAllow = createVaultTools({ root: denyFixture().root, allow: ["notes/internal"], deny: ["notes/internal"] });
  await refuse(nestedAllow, "vault_read", { path: "notes/internal/ledger.md" }, "identical entry", undefined);

  const deepAllow = createVaultTools({
    root: denyFixture().root,
    allow: ["notes/internal/deep"],
    deny: ["notes/internal"],
  });
  await refuse(deepAllow, "vault_read", { path: "notes/internal/deep/more.md" }, "allow nested inside deny", undefined);

  const rootDenied = createVaultTools({ root: denyFixture().root, allow: ["."], deny: ["."] });
  await refuse(rootDenied, "vault_read", { path: "notes/a.md" }, "the whole root denied", undefined);
  const empty = await run(rootDenied, "vault_search", { query: "alpha" });
  assert.deepEqual(empty.payload["results"], []);
});

test("a deny entry is matched by path segment, not by string prefix", async () => {
  const created = denyFixture();
  created.write("notes/internals/y.md", "alpha internals\n");
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: ["notes/internal"] });

  const { payload } = await run(tools, "vault_read", { path: "notes/internals/y.md" });
  assert.equal(payload["content"], "alpha internals\n", "`notes/internal` does not deny `notes/internals`");
  await refuse(tools, "vault_read", { path: "notes/internal/ledger.md" }, "the exact segment is denied");
});

test("a deny entry cannot be bypassed through a symlink alias", async () => {
  const created = denyFixture();
  // Aliases inside an allowed tree, pointing at denied files and directories.
  symlinkSync(join(created.root, "other", "c.md"), join(created.root, "notes", "alias.md"));
  symlinkSync(join(created.root, "notes", "internal"), join(created.root, "notes", "alias-dir"));
  // An allowed alias that points at a tree which is allowed but partly denied.
  symlinkSync(join(created.root, "notes"), join(created.root, "notes-alias"));
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY });

  await refuse(tools, "vault_read", { path: "notes/alias.md" }, "symlink to a denied file", created.root);
  await refuse(
    tools,
    "vault_read",
    { path: "notes/alias-dir/ledger.md" },
    "file below a symlink to a denied directory",
    created.root,
  );
  await refuse(
    tools,
    "vault_read",
    { path: "notes-alias/internal/ledger.md" },
    "an allowed alias does not lift a denial",
    created.root,
  );

  const reached = await run(tools, "vault_read", { path: "notes-alias/open/b.md" });
  assert.equal(reached.payload["content"], "alpha open\n", "a symlinked allow root keeps its allowed part");
});

test("a deny entry that is itself a symlink denies the path it resolves to", async () => {
  const created = denyFixture();
  // The deny list names an alias of an allowed directory; denying it denies the
  // real tree, because the deny list is matched by real path.
  symlinkSync(join(created.root, "notes", "open"), join(created.root, "open-alias"));
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: ["open-alias"] });

  await refuse(tools, "vault_read", { path: "notes/open/b.md" }, "the resolved target is denied", created.root);
  await refuse(tools, "vault_read", { path: "open-alias/b.md" }, "the alias is denied too", created.root);
});

test("a denied subtree is never entered by search, and denied files are skipped", async () => {
  const created = denyFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY, maxSearchFileBytes: 4_096 });

  const { payload } = await run(tools, "vault_search", { query: "alpha" });
  const paths = payload["results"].map((hit: Record<string, unknown>) => hit["path"]);

  assert.deepEqual(paths, ["notes/a.md", "notes/open/b.md"], "only the allowed files are reported");
  assert.equal(payload["truncated"], false);
});

test("search prunes a denied subtree instead of spending its scan budget on it", async () => {
  const created = fixture();
  // Alphabetically first, so an unpruned walk would spend the budget here.
  for (let index = 0; index < 5; index += 1) created.write(`a-denied/file${index}.md`, "alpha denied\n");
  created.write("z-open/found.md", "alpha found\n");
  created.write("z-open/later.md", "alpha later\n");
  const tools = createVaultTools({
    root: created.root,
    allow: ["."],
    deny: ["a-denied"],
    maxSearchFiles: 1,
    maxSearchFileBytes: 4_096,
  });

  const { payload } = await run(tools, "vault_search", { query: "alpha" });
  assert.deepEqual(
    payload["results"].map((hit: Record<string, unknown>) => hit["path"]),
    ["z-open/found.md"],
    "the denied tree costs no scan budget, so the first allowed file is still scanned",
  );
  assert.equal(payload["truncated"], true, "the scan budget still applies to the allowed tree");
});

test("search ignores a denied scope instead of entering it", async () => {
  const created = denyFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY, maxSearchFileBytes: 4_096 });

  for (const path of ["other/c.md", "notes/internal", "notes/internal/ledger.md", "restricted"]) {
    const { payload } = await run(tools, "vault_search", { query: "alpha", path });
    assert.deepEqual(payload["results"], [], `${path} contributes nothing`);
    assert.equal(payload["truncated"], false);
  }

  const parent = await run(tools, "vault_search", { query: "alpha", path: "notes" });
  assert.deepEqual(
    parent.payload["results"].map((hit: Record<string, unknown>) => hit["path"]),
    ["notes/a.md", "notes/open/b.md"],
    "a scope above a denial keeps its allowed part",
  );
});

test("overlapping allow roots and deny entries report no file twice", async () => {
  const created = denyFixture();
  const tools = createVaultTools({
    root: created.root,
    allow: [".", "notes", "notes/open", "notes/open/b.md", "notes/internal"],
    deny: DENY,
    maxSearchFileBytes: 4_096,
  });

  const { payload } = await run(tools, "vault_search", { query: "alpha" });
  const paths = payload["results"].map((hit: Record<string, unknown>) => hit["path"]);
  assert.deepEqual(paths, ["notes/a.md", "notes/open/b.md"]);
  assert.equal(new Set(paths).size, paths.length, "no duplicate hit");
});

test("an allow symlink whose real root is denied contributes no search result", async () => {
  const created = denyFixture();
  symlinkSync(join(created.root, "restricted"), join(created.root, "restricted-alias"));
  const tools = createVaultTools({ root: created.root, allow: ["restricted-alias"], deny: ["restricted"] });

  const { payload } = await run(tools, "vault_search", { query: "alpha" });
  assert.deepEqual(payload["results"], [], "an allow entry does not outrank a denial");
});

const EXCLUDED = "The requested path is excluded from the vault.";

/**
 * Deny is decided on the configured names, before anything is resolved or
 * touched.
 *
 * A deployment export may leave a denied path empty or remove it after startup.
 * The answer must not change because of that: "excluded" is a statement about the
 * configuration, "does not exist" is a statement about the tree — and the second
 * one, applied to a denied path, tells the caller what the deny list is hiding.
 */
test("a denied path is excluded before its existence is checked", async () => {
  const created = denyFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY });

  /** Asserts the exact neutral message, so the two deny paths cannot drift apart. */
  const excluded = async (path: string, label: string): Promise<void> => {
    await assert.rejects(
      tool(tools, "vault_read").execute({ path }, {
        signal: new AbortController().signal,
        budget: createServerToolBudget(),
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error, label);
        assert.equal(error.message, EXCLUDED, `${label}: the neutral, existence-free answer`);
        assert.equal(error.message.includes(created.root), false, `${label}: no absolute path`);
        assert.equal(error.message.includes("alpha"), false, `${label}: no content`);
        for (const entry of DENY) {
          assert.equal(error.message.includes(entry), false, `${label}: no deny entry`);
        }
        return true;
      },
      label,
    );
  };

  // The real deployment case: the directory is excluded and empty, or a file
  // inside it is gone. Both used to answer "does not exist" and so disclosed that
  // the excluded path had no content at that moment.
  await excluded("notes/internal/gone.md", "missing file in an excluded directory");
  await excluded("notes/internal", "the excluded directory itself");

  // A denied single file that existed at startup and was removed afterwards.
  unlinkSync(join(created.root, "other", "c.md"));
  await excluded("other/c.md", "denied file removed after startup");

  // Still excluded when it exists, and still excluded below it.
  await excluded("notes/internal/ledger.md", "existing denied file");
  await excluded("restricted/x.md", "existing denied file in a denied tree");
});

test("only a denied path skips the existence check", async () => {
  const created = denyFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY });

  // Everything that is not denied keeps the phase-4 answer: the path is checked,
  // then refused as absent. Nothing about that becomes "excluded".
  for (const path of ["notes/missing.md", "notes/open/missing.md", "nowhere/at/all.md", "notes/missing/deep.md"]) {
    await assert.rejects(
      tool(tools, "vault_read").execute(
        { path },
        { signal: new AbortController().signal, budget: createServerToolBudget() },
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.notEqual(error.message, EXCLUDED, `${path} is not excluded, it is absent`);
        assert.match(error.message, /does not exist/i, `${path} keeps the not-found answer`);
        return true;
      },
      path,
    );
  }
});

test("an alias to a denied path is excluded whether or not its target exists", async () => {
  const created = denyFixture();
  symlinkSync(join(created.root, "other", "c.md"), join(created.root, "notes", "alias.md"));
  symlinkSync(join(created.root, "notes", "internal"), join(created.root, "notes", "alias-dir"));
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY });

  // The request string is not denied, the resolved path is: the real-path check
  // stays in force after the name check.
  for (const path of ["notes/alias.md", "notes/alias-dir/ledger.md", "notes/alias-dir/gone.md"]) {
    await assert.rejects(
      tool(tools, "vault_read").execute(
        { path },
        { signal: new AbortController().signal, budget: createServerToolBudget() },
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, EXCLUDED, `${path} resolves to an excluded path`);
        return true;
      },
      path,
    );
  }
});

test("an excluded search scope contributes nothing before it is resolved", async () => {
  const created = denyFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], deny: DENY, maxSearchFileBytes: 4_096 });

  // Excluded and absent, excluded and present: both answer with no hits, neither
  // with "does not exist".
  for (const path of ["notes/internal/gone", "notes/internal", "other/c.md", "restricted/x.md"]) {
    const { payload } = await run(tools, "vault_search", { query: "alpha", path });
    assert.deepEqual(payload["results"], [], `${path} contributes nothing`);
    assert.equal(payload["truncated"], false);
  }

  // A scope that is not excluded still reports its absence.
  await assert.rejects(
    tool(tools, "vault_search").execute(
      { query: "alpha", path: "notes/missing" },
      { signal: new AbortController().signal, budget: createServerToolBudget() },
    ),
    /does not exist/i,
    "an absent scope that is not excluded is still an error",
  );
});

test("a deny entry is normalized like an allow entry", async () => {
  const created = denyFixture();
  // Operators write these forms; all four name the same path.
  for (const entry of ["notes/internal", "notes/internal/", "./notes/internal", "notes//internal"]) {
    const tools = createVaultTools({ root: created.root, allow: ["."], deny: [entry] });
    await refuse(tools, "vault_read", { path: "notes/internal/ledger.md" }, `${entry} is the same deny entry`);
    const open = await run(tools, "vault_read", { path: "notes/open/b.md" });
    assert.equal(open.payload["content"], "alpha open\n");
  }
});

test("the deny list is fail-closed on invalid configuration", () => {
  const created = denyFixture();
  writeFileSync(join(created.outside, "secret.md"), "outside\n");
  symlinkSync(created.outside, join(created.root, "linked-outside"));

  const invalid: { root: string; allow: string[]; deny: string[] }[] = [
    { root: created.root, allow: ["."], deny: ["missing"] },
    { root: created.root, allow: ["."], deny: ["../outside"] },
    { root: created.root, allow: ["."], deny: ["notes/../../outside"] },
    { root: created.root, allow: ["."], deny: ["/etc"] },
    { root: created.root, allow: ["."], deny: ["linked-outside"] },
    { root: created.root, allow: ["."], deny: ["notes/a.md/missing"] },
    { root: created.root, allow: ["."], deny: [""] },
    { root: join(created.root, "missing"), allow: ["."], deny: ["notes"] },
  ];

  for (const options of invalid) {
    assert.throws(
      () => createVaultTools(options),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(created.root), false, `no path for ${JSON.stringify(options.deny)}`);
        assert.equal(error.message.includes("secret.md"), false, "no content in a startup error");
        return true;
      },
      `${JSON.stringify(options.deny)} must be refused`,
    );
  }
});

test("no deny list keeps the previous behaviour exactly", async () => {
  const created = denyFixture();
  const tools = createVaultTools({ root: created.root, allow: ["."], maxSearchFileBytes: 4_096 });

  const read = await run(tools, "vault_read", { path: "notes/internal/ledger.md" });
  assert.equal(read.payload["content"], "alpha internal\n");

  const { payload } = await run(tools, "vault_search", { query: "alpha" });
  assert.deepEqual(
    payload["results"].map((hit: Record<string, unknown>) => hit["path"]),
    ["notes/a.md", "notes/internal/deep/more.md", "notes/internal/ledger.md", "notes/open/b.md", "other/c.md", "restricted/x.md"],
  );

  const empty = createVaultTools({ root: created.root, allow: ["."], deny: [], maxSearchFileBytes: 4_096 });
  const emptyRun = await run(empty, "vault_search", { query: "alpha" });
  assert.deepEqual(emptyRun.payload["results"], payload["results"], "an empty deny list changes nothing");
});
