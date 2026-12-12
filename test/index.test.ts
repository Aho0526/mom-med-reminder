import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  MESSAGES,
  calculateStreakDays,
  extractAction,
  getBusinessDateJST,
  getCurrentSlotJST,
  processUserAction,
  resolveScheduledWindow,
  runScheduledReminder,
  setUserActive,
  verifySignature,
  type Env,
} from "../src/index.ts";

function createTestD1(): { db: D1Database; raw: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf-8");
  sqlite.exec(schema);

  const createStatement = (query: string, params: unknown[] = []) => {
    const stmt = {
      bind(...args: unknown[]) {
        return createStatement(query, args);
      },
      async first<T = Record<string, unknown>>() {
        const prepared = sqlite.prepare(query);
        const row = prepared.get(...(params as never[])) as T | undefined;
        return row ?? null;
      },
      async all<T = Record<string, unknown>>() {
        const prepared = sqlite.prepare(query);
        const rows = prepared.all(...(params as never[])) as T[];
        return { results: rows, success: true };
      },
      async run() {
        const prepared = sqlite.prepare(query);
        const info = prepared.run(...(params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      _executeSync() {
        const prepared = sqlite.prepare(query);
        const info = prepared.run(...(params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
    };
    return stmt;
  };

  const db = {
    prepare(query: string) {
      return createStatement(query);
    },
    async batch(statements: Array<{ _executeSync: () => unknown }>) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((s) => s._executeSync());
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };

  return { db: db as unknown as D1Database, raw: sqlite };
}

function jst(isoWithoutTz: string): Date {
  return new Date(`${isoWithoutTz}+09:00`);
}

async function signBody(body: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

describe("mom-med-reminder 業務ロジック検証", () => {
  it("04:00の業務日付境界と16:00の朝夜スロット境界が正しく判定される", () => {
    assert.equal(getBusinessDateJST(jst("2026-12-11T03:59:00")), "2026-12-10");
    assert.equal(getBusinessDateJST(jst("2026-12-11T04:00:00")), "2026-12-11");

    assert.equal(getCurrentSlotJST(jst("2026-12-11T04:00:00")), "morning");
    assert.equal(getCurrentSlotJST(jst("2026-12-11T15:59:59")), "morning");
    assert.equal(getCurrentSlotJST(jst("2026-12-11T16:00:00")), "evening");
    assert.equal(getCurrentSlotJST(jst("2026-12-12T03:59:59")), "evening");
  });

  it("友だち追加したユーザーへ配信され、「登録解除」で停止し、「再登録」で再開する", async () => {
    const { db } = createTestD1();
    const sent: Array<{ to: string; text: string }> = [];
    const env: Env = {
      DB: db,
      LINE_CHANNEL_ACCESS_TOKEN: "token",
      LINE_CHANNEL_SECRET: "secret",
    };
    const push = async (to: string, text: string) => {
      sent.push({ to, text });
      return true;
    };

    // 登録前は送信されない
    assert.equal(await runScheduledReminder(env, jst("2026-12-11T07:30:00").getTime(), push), 0);

    // 友だち追加で自動登録
    await setUserActive(db, "U_MOM", true, jst("2026-12-11T07:00:00"));
    assert.equal(await runScheduledReminder(env, jst("2026-12-11T07:30:00").getTime(), push), 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "U_MOM");

    // 登録解除で配信停止
    assert.equal(
      await processUserAction(db, "U_MOM", "unregister", jst("2026-12-11T07:40:00")),
      MESSAGES.UNREGISTERED
    );
    assert.equal(await runScheduledReminder(env, jst("2026-12-11T08:00:00").getTime(), push), 0);
    assert.equal(
      await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T08:05:00")),
      MESSAGES.CURRENTLY_UNREGISTERED
    );

    // 再登録で配信再開
    assert.equal(
      await processUserAction(db, "U_MOM", "reregister", jst("2026-12-11T08:10:00")),
      MESSAGES.REREGISTERED
    );
    assert.equal(await runScheduledReminder(env, jst("2026-12-11T08:30:00").getTime(), push), 1);
    assert.equal(sent.length, 2);
  });

  it("朝スケジュール07:30-09:00の通知、最終枠メッセージ、服薬後の停止が動作する", async () => {
    const { db } = createTestD1();
    await setUserActive(db, "U_MOM", true, jst("2026-12-11T07:00:00"));
    const sent: string[] = [];
    const env: Env = {
      DB: db,
      LINE_CHANNEL_ACCESS_TOKEN: "token",
      LINE_CHANNEL_SECRET: "secret",
    };
    const push = async (_to: string, text: string) => {
      sent.push(text);
      return true;
    };

    assert.equal(await runScheduledReminder(env, jst("2026-12-11T07:30:00").getTime(), push), 1);
    assert.equal(await runScheduledReminder(env, jst("2026-12-11T08:00:00").getTime(), push), 1);
    assert.equal(await runScheduledReminder(env, jst("2026-12-11T08:30:00").getTime(), push), 1);
    assert.equal(await runScheduledReminder(env, jst("2026-12-11T09:00:00").getTime(), push), 1);
    assert.deepEqual(sent, [
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_LAST,
    ]);

    const reply = await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T09:05:00"));
    assert.equal(reply, MESSAGES.TAKEN_DONE);

    const { db: db2 } = createTestD1();
    await setUserActive(db2, "U_MOM", true, jst("2026-12-11T07:00:00"));
    const sent2: string[] = [];
    const env2: Env = { ...env, DB: db2 };
    await processUserAction(db2, "U_MOM", "taken", jst("2026-12-11T07:45:00"));
    assert.equal(
      await runScheduledReminder(env2, jst("2026-12-11T08:00:00").getTime(), async (_to, text) => {
        sent2.push(text);
        return true;
      }),
      0
    );
    assert.equal(sent2.length, 0);
  });

  it("通常夜は20:00-22:30で発火し、23:00-01:00は発火しない", async () => {
    const { db } = createTestD1();
    await setUserActive(db, "U_MOM", true, jst("2026-12-11T07:00:00"));
    const sent: string[] = [];
    const env: Env = {
      DB: db,
      LINE_CHANNEL_ACCESS_TOKEN: "token",
      LINE_CHANNEL_SECRET: "secret",
    };
    const push = async (_to: string, text: string) => {
      sent.push(text);
      return true;
    };

    const times = [
      "2026-12-11T20:00:00",
      "2026-12-11T20:30:00",
      "2026-12-11T21:00:00",
      "2026-12-11T21:30:00",
      "2026-12-11T22:00:00",
      "2026-12-11T22:30:00",
      "2026-12-11T23:00:00",
      "2026-12-12T01:00:00",
    ];

    for (const t of times) {
      await runScheduledReminder(env, jst(t).getTime(), push);
    }

    assert.deepEqual(sent, [
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_LAST,
    ]);
  });

  it("飲み会設定時は20:00-22:30がスキップされ、23:00-01:00で通知される", async () => {
    const { db } = createTestD1();
    await setUserActive(db, "U_MOM", true, jst("2026-12-11T07:00:00"));
    const sent: string[] = [];
    const env: Env = {
      DB: db,
      LINE_CHANNEL_ACCESS_TOKEN: "token",
      LINE_CHANNEL_SECRET: "secret",
    };
    const push = async (_to: string, text: string) => {
      sent.push(text);
      return true;
    };

    await runScheduledReminder(env, jst("2026-12-11T20:00:00").getTime(), push);
    const reply = await processUserAction(db, "U_MOM", "drinking_party", jst("2026-12-11T20:15:00"));
    assert.equal(reply, MESSAGES.DRINKING_PARTY_SET);

    const laterTimes = [
      "2026-12-11T20:30:00",
      "2026-12-11T22:30:00",
      "2026-12-11T23:00:00",
      "2026-12-11T23:30:00",
      "2026-12-12T00:00:00",
      "2026-12-12T00:30:00",
      "2026-12-12T01:00:00",
    ];
    for (const t of laterTimes) {
      await runScheduledReminder(env, jst(t).getTime(), push);
    }

    assert.deepEqual(sent, [
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_NORMAL,
      MESSAGES.REMIND_LAST,
    ]);
  });

  it("朝「飲んだ」後に昼「今日は飲み会」を押し「取り消し」すると飲み会のみ消えて朝記録は残る", async () => {
    const { db, raw } = createTestD1();
    await setUserActive(db, "U_MOM", true, jst("2026-12-11T07:00:00"));

    assert.equal(await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T08:10:00")), MESSAGES.TAKEN_DONE);
    assert.equal(
      await processUserAction(db, "U_MOM", "drinking_party", jst("2026-12-11T13:00:00")),
      MESSAGES.DRINKING_PARTY_SET
    );
    assert.equal(
      await processUserAction(db, "U_MOM", "undo", jst("2026-12-11T13:01:00")),
      MESSAGES.UNDO_DRINKING_PARTY
    );

    const morning = raw
      .prepare("SELECT status FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = 'morning'")
      .get("U_MOM", "2026-12-11") as { status: string };
    const evening = raw
      .prepare("SELECT is_drinking_party FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = 'evening'")
      .get("U_MOM", "2026-12-11") as { is_drinking_party: number };

    assert.equal(morning.status, "taken");
    assert.equal(evening.is_drinking_party, 0);
  });

  it("飲み会から夜「飲んだ」と「取り消し」を行うと夜記録のみ消え、3秒後にもう一度押すと飲み会も解除される", async () => {
    const { db, raw } = createTestD1();
    await setUserActive(db, "U_MOM", true, jst("2026-12-11T07:00:00"));

    await processUserAction(db, "U_MOM", "drinking_party", jst("2026-12-11T18:00:00"));
    await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T23:10:00"));

    assert.equal(await processUserAction(db, "U_MOM", "undo", jst("2026-12-11T23:10:01")), MESSAGES.UNDO_TAKEN);
    let evening = raw
      .prepare("SELECT status, is_drinking_party, taken_at FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = 'evening'")
      .get("U_MOM", "2026-12-11") as { status: string; is_drinking_party: number; taken_at: string | null };
    assert.equal(evening.status, "not_taken");
    assert.equal(evening.taken_at, null);
    assert.equal(evening.is_drinking_party, 1);

    assert.equal(await processUserAction(db, "U_MOM", "undo", jst("2026-12-11T23:10:02")), MESSAGES.UNDO_COOLDOWN);
    evening = raw
      .prepare("SELECT is_drinking_party FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = 'evening'")
      .get("U_MOM", "2026-12-11") as { is_drinking_party: number };
    assert.equal(evening.is_drinking_party, 1);

    assert.equal(
      await processUserAction(db, "U_MOM", "undo", jst("2026-12-11T23:10:05")),
      MESSAGES.UNDO_DRINKING_PARTY
    );
    evening = raw
      .prepare("SELECT is_drinking_party FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = 'evening'")
      .get("U_MOM", "2026-12-11") as { is_drinking_party: number };
    assert.equal(evening.is_drinking_party, 0);
  });

  it("16:00以降に取り消しを押しても朝の服薬記録は消えず、連打重複登録も防がれる", async () => {
    const { db, raw } = createTestD1();
    await setUserActive(db, "U_MOM", true, jst("2026-12-11T07:00:00"));

    assert.equal(await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T08:00:00")), MESSAGES.TAKEN_DONE);
    assert.equal(
      await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T08:00:01")),
      MESSAGES.ALREADY_RECORDED
    );

    assert.equal(await processUserAction(db, "U_MOM", "undo", jst("2026-12-11T16:05:00")), MESSAGES.UNDO_NOTHING);
    const morning = raw
      .prepare("SELECT status FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = 'morning'")
      .get("U_MOM", "2026-12-11") as { status: string };
    assert.equal(morning.status, "taken");

    assert.equal(await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T19:00:00")), MESSAGES.TAKEN_DONE);
    assert.equal(
      await processUserAction(db, "U_MOM", "drinking_party", jst("2026-12-11T19:05:00")),
      MESSAGES.ALREADY_RECORDED
    );
  });

  it("2026-12-12以降の朝夜両方を服薬した連続日数が夜の返信に改行付きで表示される", async () => {
    const { db } = createTestD1();
    await setUserActive(db, "U_MOM", true, jst("2026-12-11T07:00:00"));

    // 開始日より前 2026-12-11 の記録はカウントに含めない
    await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T08:00:00"));
    assert.equal(await processUserAction(db, "U_MOM", "taken", jst("2026-12-11T20:00:00")), "記録した。");

    // 1日目 2026-12-12
    assert.equal(await processUserAction(db, "U_MOM", "taken", jst("2026-12-12T08:00:00")), "記録した。");
    assert.equal(
      await processUserAction(db, "U_MOM", "taken", jst("2026-12-12T20:00:00")),
      "記録した。\n連続記録 1 日目"
    );

    // 2日目 2026-12-13
    assert.equal(await processUserAction(db, "U_MOM", "taken", jst("2026-12-13T08:00:00")), "記録した。");
    assert.equal(
      await processUserAction(db, "U_MOM", "taken", jst("2026-12-13T20:30:00")),
      "記録した。\n連続記録 2 日目"
    );

    // 取り消し後に再度夜「飲んだ」を押しても正確に2日目のまま維持される
    assert.equal(await processUserAction(db, "U_MOM", "undo", jst("2026-12-13T20:31:00")), MESSAGES.UNDO_TAKEN);
    assert.equal(await calculateStreakDays(db, "U_MOM", "2026-12-13"), 0);
    assert.equal(
      await processUserAction(db, "U_MOM", "taken", jst("2026-12-13T20:35:00")),
      "記録した。\n連続記録 2 日目"
    );

    // 3日目 2026-12-14 は朝を飲み忘れて夜のみ服薬 -> 連続記録は表示されず「記録した。」のみ
    assert.equal(await processUserAction(db, "U_MOM", "taken", jst("2026-12-14T20:00:00")), "記録した。");

    // 4日目 2026-12-15 に朝夜両方飲むと1日目から再スタート
    await processUserAction(db, "U_MOM", "taken", jst("2026-12-15T08:00:00"));
    assert.equal(
      await processUserAction(db, "U_MOM", "taken", jst("2026-12-15T20:00:00")),
      "記録した。\n連続記録 1 日目"
    );
  });

  it("extractAction、resolveScheduledWindow、verifySignatureが正しく動作する", async () => {
    assert.equal(extractAction({ type: "message", message: { type: "text", text: "飲んだ" } }), "taken");
    assert.equal(extractAction({ type: "message", message: { type: "text", text: "今日は飲み会" } }), "drinking_party");
    assert.equal(extractAction({ type: "message", message: { type: "text", text: "取り消し" } }), "undo");
    assert.equal(extractAction({ type: "message", message: { type: "text", text: "登録解除" } }), "unregister");
    assert.equal(extractAction({ type: "message", message: { type: "text", text: "再登録" } }), "reregister");

    assert.deepEqual(resolveScheduledWindow(jst("2026-12-11T07:30:00")), {
      slot: "morning",
      mode: "any",
      isLast: false,
    });
    assert.equal(resolveScheduledWindow(jst("2026-12-11T12:00:00")), null);

    const payload = JSON.stringify({ events: [] });
    const sig = await signBody(payload, "my-secret");
    assert.equal(await verifySignature(payload, sig, "my-secret"), true);
    assert.equal(await verifySignature(payload, sig, "wrong-secret"), false);
  });
});
