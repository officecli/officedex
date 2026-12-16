import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createObsidianMcp, discoverObsidianVaults } from "../src/mcp-obsidian.mjs";

const parse = (result) => JSON.parse(result.content[0].text);

test("discoverObsidianVaults reads obsidian.json and filters valid directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "officedex-obs-discover-"));
  try {
    const v1 = join(root, "Personal");
    const v2 = join(root, "Work");
    await mkdir(v1);
    await mkdir(v2);
    const config = join(root, "obsidian.json");
    await writeFile(config, JSON.stringify({
      vaults: {
        a: { path: v1, ts: 100, open: false },
        b: { path: v2, ts: 200, open: true },
        missing: { path: join(root, "DoesNotExist"), ts: 300 },
      },
    }));
    const found = discoverObsidianVaults({ env: { OFFICEDEX_OBSIDIAN_CONFIG_PATH: config } });
    assert.deepEqual(found.map((v) => v.name), ["Work", "Personal"]);
    assert.equal(found[0].open, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Obsidian MCP exposes 6 read/write tools with no delete tool and supports frontmatter, wikilinks, backlinks, tags, create, and append", async () => {
  const root = await mkdtemp(join(tmpdir(), "officedex-obs-mcp-"));
  try {
    const vaultA = join(root, "MainVault");
    const vaultB = join(root, "SecondVault");
    await mkdir(join(vaultA, "Projects"), { recursive: true });
    await mkdir(join(vaultA, ".obsidian"), { recursive: true });
    await mkdir(join(vaultA, ".git"), { recursive: true });
    await mkdir(vaultB, { recursive: true });

    await writeFile(join(vaultA, ".obsidian", "secret.md"), "internal obsidian metadata");
    await writeFile(join(vaultA, ".git", "HEAD.md"), "git internal");
    await writeFile(
      join(vaultA, "Projects", "Roadmap.md"),
      "---\ntitle: Q3 Roadmap\ntags:\n  - planning\n  - roadmap\n---\n# Goals\nLaunch [[Obsidian MCP]] and track #release.\n",
    );
    await writeFile(
      join(vaultA, "Obsidian MCP.md"),
      "# Obsidian MCP\nSee [[Projects/Roadmap|Q3 Plan]] for milestones. #mcp\n",
    );
    await writeFile(join(vaultB, "Ideas.md"), "# Ideas\nDrafting #planning notes.\n");

    const client = createObsidianMcp({
      vaults: [
        { name: "MainVault", path: vaultA },
        { name: "SecondVault", path: vaultB },
      ],
    });
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => [t.name, t.annotations.readOnlyHint]),
      [
        ["obsidian_list_notes", true],
        ["obsidian_search_notes", true],
        ["obsidian_read_note", true],
        ["obsidian_list_tags", true],
        ["obsidian_create_note", false],
        ["obsidian_append_note", false],
      ],
    );

    const listed = parse(await client.callTool("obsidian_list_notes", {}));
    assert.equal(listed.total, 3);
    assert.ok(!listed.notes.some((n) => n.path.includes(".obsidian") || n.path.includes(".git")));

    const searched = parse(await client.callTool("obsidian_search_notes", { query: "milestones", tag: "#mcp" }));
    assert.equal(searched.results.length, 1);
    assert.equal(searched.results[0].path, "Obsidian MCP.md");

    const read = parse(await client.callTool("obsidian_read_note", { path: "Obsidian MCP.md", vault: "MainVault" }));
    assert.equal(read.links.length, 1);
    assert.equal(read.links[0].target, "Projects/Roadmap");
    assert.equal(read.links[0].alias, "Q3 Plan");
    assert.equal(read.backlinks.length, 1);
    assert.equal(read.backlinks[0].path, "Projects/Roadmap.md");

    const tags = parse(await client.callTool("obsidian_list_tags", {}));
    assert.equal(tags.tags.find((t) => t.tag === "planning")?.count, 2);

    // Multi-vault write requires explicit vault selection
    await assert.rejects(() => client.callTool("obsidian_create_note", { path: "New.md", content: "hi" }), /Specify the "vault"/);

    const created = parse(await client.callTool("obsidian_create_note", {
      vault: "MainVault",
      path: "Inbox/Summary",
      tags: ["summary"],
      frontmatter: { author: "Dex" },
      content: "# Summary\nInitial draft.\n",
    }));
    assert.equal(created.path, "Inbox/Summary.md");
    assert.equal(created.created, true);

    // Refuses overwrite
    await assert.rejects(() => client.callTool("obsidian_create_note", {
      vault: "MainVault",
      path: "Inbox/Summary.md",
      content: "overwrite",
    }), /already exists/);

    await client.callTool("obsidian_append_note", {
      vault: "MainVault",
      path: "Inbox/Summary.md",
      heading: "Summary",
      content: "- Appended bullet",
    });
    const finalText = await readFile(join(vaultA, "Inbox", "Summary.md"), "utf8");
    assert.match(finalText, /author: "Dex"/);
    assert.match(finalText, /Initial draft\.\n- Appended bullet/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Obsidian MCP strictly blocks path traversal, symlink escape, and .obsidian/.git access", async () => {
  const root = await mkdtemp(join(tmpdir(), "officedex-obs-sec-"));
  try {
    const vault = join(root, "Vault");
    const outside = join(root, "Outside");
    await mkdir(join(vault, ".obsidian"), { recursive: true });
    await mkdir(join(vault, ".git"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.md"), "TOP SECRET");
    await writeFile(join(vault, ".obsidian", "config.md"), "HIDDEN");
    await symlink(join(outside, "secret.md"), join(vault, "escape.md"));
    await symlink(outside, join(vault, "escape-dir"));

    const client = createObsidianMcp({ vaults: [{ name: "Vault", path: vault }] });

    const listed = parse(await client.callTool("obsidian_list_notes", {}));
    assert.equal(listed.total, 0);

    await assert.rejects(() => client.callTool("obsidian_read_note", { path: "../Outside/secret.md" }), /forbidden/);
    await assert.rejects(() => client.callTool("obsidian_read_note", { path: "escape.md" }), /escapes/);
    await assert.rejects(() => client.callTool("obsidian_read_note", { path: ".obsidian/config.md" }), /forbidden/);
    await assert.rejects(() => client.callTool("obsidian_create_note", { path: ".git/hook.md", content: "x" }), /forbidden/);
    await assert.rejects(() => client.callTool("obsidian_create_note", { path: "escape-dir/pwn.md", content: "x" }), /escapes/);
    await assert.rejects(() => client.callTool("obsidian_create_note", { path: "bad.sh", content: "x" }), /Only Markdown/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
