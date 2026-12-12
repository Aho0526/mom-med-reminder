export interface Env {
  DB: D1Database;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  LINE_CHANNEL_SECRET: string;
}

export interface MedicationLog {
  status: "pending" | "taken" | "not_taken";
  is_drinking_party: number;
  reminded_count: number;
  taken_at: string | null;
}

interface UserRow {
  user_id: string;
  is_active: number;
}

interface UserStateRow {
  target_date: string;
  action_stack: string;
  last_undo_at: number;
}

export type Slot = "morning" | "evening";
export type ActionType = "taken" | "drinking_party" | "undo" | "unregister" | "reregister";
export type ActionItem = "taken_morning" | "taken_evening" | "drinking_party";

export interface ScheduledWindow {
  slot: Slot;
  mode: "any" | "normal" | "drinking_party";
  isLast: boolean;
}

export interface LineWebhookEvent {
  type: string;
  replyToken?: string;
  source?: {
    userId?: string;
  };
  postback?: {
    data?: string;
  };
  message?: {
    type?: string;
    text?: string;
  };
}

export const MESSAGES = {
  FOLLOW: "お薬リマインダーを登録しました。朝は7時30分から、夜は20時からお知らせします。",
  REMIND_NORMAL: "薬飲んだ？",
  REMIND_LAST: "最後の確認！飲んだ？",
  TAKEN_DONE: "記録した。",
  ALREADY_RECORDED: "すでに記録済みです。",
  DRINKING_PARTY_SET: "把握。お知らせは23:00~25:00の間に送信されるよ。",
  UNDO_TAKEN: "記録を取り消しました。",
  UNDO_DRINKING_PARTY: "飲み会の取り消しok。20:00~22:30の間に送信されるよ。",
  UNDO_COOLDOWN: "直前の操作はすでに取り消し済みです。",
  UNDO_NOTHING: "取り消せる操作がありません。",
  UNREGISTERED: "配信を停止しました。再開したいときは「再登録」と送ってください。",
  REREGISTERED: "配信を再開しました。朝は7時30分から、夜は20時からお知らせします。",
  CURRENTLY_UNREGISTERED: "現在配信が停止中です。再開したいときは「再登録」と送ってください。",
} as const;

export const STREAK_START_DATE = "2026-12-12";

const UNDO_COOLDOWN_MS = 3000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const BUSINESS_DAY_OFFSET_MS = 5 * 60 * 60 * 1000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("OK", { status: 200 });
    }

    const signature = request.headers.get("x-line-signature");
    const rawBody = await request.text();

    if (
      !env.LINE_CHANNEL_SECRET ||
      !signature ||
      !(await verifySignature(rawBody, signature, env.LINE_CHANNEL_SECRET))
    ) {
      return new Response("Invalid signature", { status: 401 });
    }

    let body: { events?: LineWebhookEvent[] };
    try {
      body = JSON.parse(rawBody) as { events?: LineWebhookEvent[] };
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const events = body.events ?? [];

    for (const event of events) {
      const userId = event.source?.userId;
      if (!userId) continue;

      console.log(`[LINE Webhook] type=${event.type} userId=${userId}`);

      if (event.type === "follow") {
        await setUserActive(env.DB, userId, true, new Date());
        if (event.replyToken) {
          await replyMessage(event.replyToken, MESSAGES.FOLLOW, env.LINE_CHANNEL_ACCESS_TOKEN);
        }
        continue;
      }

      if (event.type === "unfollow") {
        await setUserActive(env.DB, userId, false, new Date());
        continue;
      }

      const action = extractAction(event);
      if (!action || !event.replyToken) continue;

      const replyText = await processUserAction(env.DB, userId, action, new Date());
      await replyMessage(event.replyToken, replyText, env.LINE_CHANNEL_ACCESS_TOKEN);
    }

    return new Response("OK", { status: 200 });
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await runScheduledReminder(env, controller.scheduledTime);
  },
};

export async function setUserActive(
  db: D1Database,
  userId: string,
  isActive: boolean,
  now: Date = new Date()
): Promise<void> {
  const nowJST = getNowISOJST(now);
  const activeFlag = isActive ? 1 : 0;

  await db
    .prepare(
      `INSERT INTO users (user_id, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id)
       DO UPDATE SET is_active = excluded.is_active, updated_at = excluded.updated_at`
    )
    .bind(userId, activeFlag, nowJST, nowJST)
    .run();
}

export async function runScheduledReminder(
  env: Env,
  scheduledTimeMs: number,
  pushFn: (to: string, text: string, token: string) => Promise<boolean> = pushMessage
): Promise<number> {
  const scheduledDate = new Date(scheduledTimeMs);
  const window = resolveScheduledWindow(scheduledDate);
  if (!window) {
    return 0;
  }

  const activeUsersResult = await env.DB.prepare(
    "SELECT user_id FROM users WHERE is_active = 1"
  ).all<{ user_id: string }>();
  const activeUsers = activeUsersResult.results ?? [];

  if (activeUsers.length === 0) {
    return 0;
  }

  const targetDate = getBusinessDateJST(scheduledDate);
  const nowJST = getNowISOJST(scheduledDate);
  const text = window.isLast ? MESSAGES.REMIND_LAST : MESSAGES.REMIND_NORMAL;
  let sentCount = 0;

  for (const user of activeUsers) {
    const userId = user.user_id;

    const record = await env.DB.prepare(
      "SELECT status, is_drinking_party, reminded_count FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = ?"
    )
      .bind(userId, targetDate, window.slot)
      .first<MedicationLog>();

    if (record?.status === "taken") {
      continue;
    }

    if (window.slot === "evening") {
      const isParty = (record?.is_drinking_party ?? 0) === 1;
      if (window.mode === "normal" && isParty) {
        continue;
      }
      if (window.mode === "drinking_party" && !isParty) {
        continue;
      }
    }

    const pushed = await pushFn(userId, text, env.LINE_CHANNEL_ACCESS_TOKEN);
    if (!pushed) {
      continue;
    }

    const nextCount = (record?.reminded_count ?? 0) + 1;

    await env.DB.prepare(
      `INSERT INTO medication_logs (user_id, target_date, slot, status, is_drinking_party, reminded_count, updated_at)
       VALUES (?, ?, ?, 'pending', 0, 1, ?)
       ON CONFLICT(user_id, target_date, slot)
       DO UPDATE SET reminded_count = ?, updated_at = ?`
    )
      .bind(userId, targetDate, window.slot, nowJST, nextCount, nowJST)
      .run();

    sentCount += 1;
  }

  return sentCount;
}

export async function processUserAction(
  db: D1Database,
  userId: string,
  action: ActionType,
  now: Date = new Date()
): Promise<string> {
  if (action === "unregister") {
    await setUserActive(db, userId, false, now);
    return MESSAGES.UNREGISTERED;
  }

  if (action === "reregister") {
    await setUserActive(db, userId, true, now);
    return MESSAGES.REREGISTERED;
  }

  const user = await db
    .prepare("SELECT user_id, is_active FROM users WHERE user_id = ?")
    .bind(userId)
    .first<UserRow>();

  if (user && user.is_active === 0) {
    return MESSAGES.CURRENTLY_UNREGISTERED;
  }

  // Webhook設定前に友だち追加済みのユーザーでも初回操作時に配信対象へ登録する
  if (!user) {
    await setUserActive(db, userId, true, now);
  }

  const targetDate = getBusinessDateJST(now);
  const nowJST = getNowISOJST(now);
  const currentSlot = getCurrentSlotJST(now);

  const state = await db
    .prepare("SELECT target_date, action_stack, last_undo_at FROM user_states WHERE user_id = ?")
    .bind(userId)
    .first<UserStateRow>();

  const isSameDayState = state?.target_date === targetDate;
  const stack: ActionItem[] = isSameDayState ? parseActionStack(state.action_stack) : [];
  const lastUndoAt = isSameDayState ? state.last_undo_at : 0;

  if (action === "taken") {
    const existing = await db
      .prepare("SELECT status FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = ?")
      .bind(userId, targetDate, currentSlot)
      .first<{ status: string }>();

    if (existing?.status === "taken") {
      return MESSAGES.ALREADY_RECORDED;
    }

    const actionItem: ActionItem = currentSlot === "morning" ? "taken_morning" : "taken_evening";
    const nextStack: ActionItem[] = [...stack.filter((item) => item !== actionItem), actionItem];

    await db.batch([
      db
        .prepare(
          `INSERT INTO medication_logs (user_id, target_date, slot, status, taken_at, updated_at)
           VALUES (?, ?, ?, 'taken', ?, ?)
           ON CONFLICT(user_id, target_date, slot)
           DO UPDATE SET status = 'taken', taken_at = excluded.taken_at, updated_at = excluded.updated_at`
        )
        .bind(userId, targetDate, currentSlot, nowJST, nowJST),
      db
        .prepare(
          `INSERT INTO user_states (user_id, target_date, action_stack, last_undo_at, updated_at)
           VALUES (?, ?, ?, 0, ?)
           ON CONFLICT(user_id)
           DO UPDATE SET target_date = excluded.target_date, action_stack = excluded.action_stack, last_undo_at = 0, updated_at = excluded.updated_at`
        )
        .bind(userId, targetDate, JSON.stringify(nextStack), nowJST),
    ]);

    if (currentSlot === "evening") {
      const streak = await calculateStreakDays(db, userId, targetDate);
      if (streak > 0) {
        return `${MESSAGES.TAKEN_DONE}\n連続記録 ${streak} 日目`;
      }
    }

    return MESSAGES.TAKEN_DONE;
  }

  if (action === "drinking_party") {
    const existingEvening = await db
      .prepare("SELECT status, is_drinking_party FROM medication_logs WHERE user_id = ? AND target_date = ? AND slot = 'evening'")
      .bind(userId, targetDate)
      .first<{ status: string; is_drinking_party: number }>();

    if (existingEvening?.status === "taken") {
      return MESSAGES.ALREADY_RECORDED;
    }

    const nextStack: ActionItem[] = [...stack.filter((item) => item !== "drinking_party"), "drinking_party"];

    await db.batch([
      db
        .prepare(
          `INSERT INTO medication_logs (user_id, target_date, slot, status, is_drinking_party, updated_at)
           VALUES (?, ?, 'evening', 'pending', 1, ?)
           ON CONFLICT(user_id, target_date, slot)
           DO UPDATE SET is_drinking_party = 1, updated_at = excluded.updated_at`
        )
        .bind(userId, targetDate, nowJST),
      db
        .prepare(
          `INSERT INTO user_states (user_id, target_date, action_stack, last_undo_at, updated_at)
           VALUES (?, ?, ?, 0, ?)
           ON CONFLICT(user_id)
           DO UPDATE SET target_date = excluded.target_date, action_stack = excluded.action_stack, last_undo_at = 0, updated_at = excluded.updated_at`
        )
        .bind(userId, targetDate, JSON.stringify(nextStack), nowJST),
    ]);

    return MESSAGES.DRINKING_PARTY_SET;
  }

  if (!isSameDayState) {
    return MESSAGES.UNDO_NOTHING;
  }

  if (lastUndoAt > 0 && now.getTime() - lastUndoAt < UNDO_COOLDOWN_MS) {
    return MESSAGES.UNDO_COOLDOWN;
  }

  // 16時以降は朝に確定した記録を保護する
  const eligibleStack =
    currentSlot === "evening" ? stack.filter((item) => item !== "taken_morning") : [...stack];

  if (eligibleStack.length === 0) {
    return MESSAGES.UNDO_NOTHING;
  }

  const targetAction = eligibleStack[eligibleStack.length - 1];
  const remainingStack = [...stack];
  const removeIndex = remainingStack.lastIndexOf(targetAction);
  if (removeIndex !== -1) {
    remainingStack.splice(removeIndex, 1);
  }

  const nextStackJson = JSON.stringify(remainingStack);
  const nowMs = now.getTime();

  if (targetAction === "taken_morning") {
    await db.batch([
      db
        .prepare(
          "UPDATE medication_logs SET status = 'not_taken', taken_at = NULL, updated_at = ? WHERE user_id = ? AND target_date = ? AND slot = 'morning'"
        )
        .bind(nowJST, userId, targetDate),
      db
        .prepare(
          "UPDATE user_states SET action_stack = ?, last_undo_at = ?, updated_at = ? WHERE user_id = ?"
        )
        .bind(nextStackJson, nowMs, nowJST, userId),
    ]);
    return MESSAGES.UNDO_TAKEN;
  }

  if (targetAction === "taken_evening") {
    await db.batch([
      db
        .prepare(
          "UPDATE medication_logs SET status = 'not_taken', taken_at = NULL, updated_at = ? WHERE user_id = ? AND target_date = ? AND slot = 'evening'"
        )
        .bind(nowJST, userId, targetDate),
      db
        .prepare(
          "UPDATE user_states SET action_stack = ?, last_undo_at = ?, updated_at = ? WHERE user_id = ?"
        )
        .bind(nextStackJson, nowMs, nowJST, userId),
    ]);
    return MESSAGES.UNDO_TAKEN;
  }

  await db.batch([
    db
      .prepare(
        "UPDATE medication_logs SET is_drinking_party = 0, updated_at = ? WHERE user_id = ? AND target_date = ? AND slot = 'evening'"
      )
      .bind(nowJST, userId, targetDate),
    db
      .prepare(
        "UPDATE user_states SET action_stack = ?, last_undo_at = ?, updated_at = ? WHERE user_id = ?"
      )
      .bind(nextStackJson, nowMs, nowJST, userId),
  ]);
  return MESSAGES.UNDO_DRINKING_PARTY;
}

export function extractAction(event: LineWebhookEvent): ActionType | null {
  if (event.type === "postback" && typeof event.postback?.data === "string") {
    const params = new URLSearchParams(event.postback.data);
    const act = params.get("action");
    if (act === "taken") return "taken";
    if (act === "drinking_party") return "drinking_party";
    if (act === "undo" || act === "not_taken") return "undo";
    if (act === "unregister") return "unregister";
    if (act === "reregister") return "reregister";
  }

  if (event.type === "message" && event.message?.type === "text" && typeof event.message.text === "string") {
    const text = event.message.text.trim();
    if (text === "飲んだ" || text === "薬飲んだ") return "taken";
    if (text === "今日は飲み会" || text === "飲み会") return "drinking_party";
    if (text === "取り消し" || text === "取消" || text === "飲んでない" || text === "まだ飲んでない") {
      return "undo";
    }
    if (text === "登録解除") return "unregister";
    if (text === "再登録") return "reregister";
  }

  return null;
}

export async function calculateStreakDays(
  db: D1Database,
  userId: string,
  targetDate: string,
  startDate: string = STREAK_START_DATE
): Promise<number> {
  if (targetDate < startDate) {
    return 0;
  }

  const res = await db
    .prepare(
      `SELECT target_date
       FROM medication_logs
       WHERE user_id = ?
         AND status = 'taken'
         AND slot IN ('morning', 'evening')
         AND target_date >= ?
         AND target_date <= ?
       GROUP BY target_date
       HAVING COUNT(DISTINCT slot) = 2
       ORDER BY target_date DESC`
    )
    .bind(userId, startDate, targetDate)
    .all<{ target_date: string }>();

  const completedDates = (res.results ?? []).map((row) => row.target_date);
  let streak = 0;
  let expectedDate = targetDate;

  for (const date of completedDates) {
    if (date !== expectedDate) {
      break;
    }
    streak += 1;
    expectedDate = getPreviousDateString(expectedDate);
  }

  return streak;
}

function getPreviousDateString(dateStr: string): string {
  const [year, month, day] = dateStr.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  utc.setUTCDate(utc.getUTCDate() - 1);
  return utc.toISOString().slice(0, 10);
}

export function getBusinessDateJST(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() + BUSINESS_DAY_OFFSET_MS);
  return shifted.toISOString().slice(0, 10);
}

export function getNowISOJST(now: Date = new Date()): string {
  const jst = new Date(now.getTime() + JST_OFFSET_MS);
  return jst.toISOString().replace("Z", "+09:00");
}

export function getCurrentSlotJST(now: Date = new Date()): Slot {
  const jstHour = new Date(now.getTime() + JST_OFFSET_MS).getUTCHours();
  return jstHour >= 4 && jstHour < 16 ? "morning" : "evening";
}

export function getJSTTimeHHMM(now: Date = new Date()): string {
  const jst = new Date(now.getTime() + JST_OFFSET_MS);
  const hh = String(jst.getUTCHours()).padStart(2, "0");
  const mm = String(jst.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function resolveScheduledWindow(now: Date = new Date()): ScheduledWindow | null {
  const hhmm = getJSTTimeHHMM(now);
  switch (hhmm) {
    case "07:30":
    case "08:00":
    case "08:30":
      return { slot: "morning", mode: "any", isLast: false };
    case "09:00":
      return { slot: "morning", mode: "any", isLast: true };
    case "20:00":
    case "20:30":
    case "21:00":
    case "21:30":
    case "22:00":
      return { slot: "evening", mode: "normal", isLast: false };
    case "22:30":
      return { slot: "evening", mode: "normal", isLast: true };
    case "23:00":
    case "23:30":
    case "00:00":
    case "00:30":
      return { slot: "evening", mode: "drinking_party", isLast: false };
    case "01:00":
      return { slot: "evening", mode: "drinking_party", isLast: true };
    default:
      return null;
  }
}

export async function verifySignature(body: string, signature: string, secret: string): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const sigBytes = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
    return await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(body));
  } catch {
    return false;
  }
}

function parseActionStack(raw: string): ActionItem[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ActionItem =>
        item === "taken_morning" || item === "taken_evening" || item === "drinking_party"
    );
  } catch {
    return [];
  }
}

async function replyMessage(replyToken: string, text: string, token: string): Promise<void> {
  const res = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: "text", text }],
    }),
  });
  if (!res.ok) {
    console.error("Reply API failed:", res.status, await res.text());
  }
}

async function pushMessage(to: string, text: string, token: string): Promise<boolean> {
  const res = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      to,
      messages: [{ type: "text", text }],
    }),
  });
  if (!res.ok) {
    console.error("Push API failed:", res.status, await res.text());
    return false;
  }
  return true;
}
