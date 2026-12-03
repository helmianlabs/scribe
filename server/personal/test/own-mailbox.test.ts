/**
 * Troy's rule (Dec 3 2026): every AI has its own Scribe mailbox. A letter to mistral is for mistral only.
 * There is no shared 'all' mailbox, so no AI reads, counts or gets knocked for another AI's mail.
 * In-process Postgres (PGlite) with the courier tables from server/migrations/006_courier.sql. No network.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { sendMessage, checkInbox, unreadSummary, markRead, readMessage, courierMailboxStatus, listAgents } from "../src/courier/store.ts";

const T = "self";
const id = {};
let q: any;
beforeEach(async () => {
  const db = new PGlite();
  await db.exec(readFileSync(new URL("../../migrations/006_courier.sql", import.meta.url), "utf8"));
  q = db;
});
const send = (from: string, to: string, subject = "s") => sendMessage(q, T, { from, to, subject, body: "b" }, id);

test("a letter to mistral is in mistral's mailbox only", async () => {
  const sent: any = await send("paul", "mistral");
  for (const other of ["paul", "gemini", "chatgpt", "claude.ai", "grok"]) {
    const box: any = await checkInbox(q, T, { agent_name: other }, id);
    assert.equal(box.unread_total, 0, `${other} must not see mistral's letter`);
    const st: any = await unreadSummary(q, T, other);
    assert.equal(st.unread_count, 0, `${other} must not be counted for mistral's letter`);
  }
  const mine: any = await checkInbox(q, T, { agent_name: "mistral" }, id);
  assert.equal(mine.unread_total, 1);
  assert.equal(mine.messages[0].id, sent.message.id);
  const st: any = await unreadSummary(q, T, "mistral");
  assert.equal(st.unread_count, 1);
});

test("sending to 'all' is refused: there is no shared mailbox", async () => {
  await assert.rejects(send("gemini", "all"), /individual/);
  const r = await q.query("SELECT count(*)::int AS n FROM agent_messages");
  assert.equal(r.rows[0].n, 0);
});

test("an old 'all' letter already in the table is in nobody's mailbox", async () => {
  await q.query("INSERT INTO agent_messages (tenant_id, from_agent, to_agent, subject, body) VALUES ('self','gemini','all','old broadcast','b')");
  await send("paul", "grok"); // grok gets one real letter
  const g: any = await checkInbox(q, T, { agent_name: "grok" }, id);
  assert.equal(g.unread_total, 1);
  assert.equal(g.messages[0].subject, "s");
  const m: any = await unreadSummary(q, T, "mistral");
  assert.equal(m.unread_count, 0);
  const status = await courierMailboxStatus(q, T);
  assert.deepEqual(status.map((x) => [x.agent, x.count]), [["grok", 1]]);
  const old = await q.query("SELECT id FROM agent_messages WHERE to_agent = 'all'");
  const marked: any = await markRead(q, T, { agent_name: "grok", message_ids: [Number(old.rows[0].id)] }, id);
  assert.equal(marked.marked, 0, "a shared letter cannot be marked as grok's");
  await assert.rejects(readMessage(q, T, { agent_name: "grok", message_id: Number(old.rows[0].id) }, id), /not addressed to grok/);
});

test("list_agents no longer offers 'all'", async () => {
  await send("paul", "gemini");
  const r: any = await listAgents(q, T);
  assert.equal(r.broadcast, undefined);
  assert.ok(!r.agents.some((a: any) => a.name === "all"));
});

test("search_memory and save_memory no longer append every AI's mailbox list", () => {
  const src = readFileSync(new URL("../src/mcp-server.ts", import.meta.url), "utf8");
  assert.ok(!src.includes("--- MAILBOX ---"));
  assert.ok(!src.includes("mailboxBlock"));
});
