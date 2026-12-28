import crypto from "crypto";
import { cookies } from "next/headers";
import { pool, query } from "./supabase";
import { UserRow, toPublicUser } from "./types";

const SESSION_COOKIE = "rc_session";

export function hashPassword(password: string, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { hash, salt };
}

export function verifyPassword(password: string, salt: string, hash: string) {
  const check = crypto.scryptSync(password, salt, 64).toString("hex");
  const a = Buffer.from(check);
  const b = Buffer.from(hash);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function createSession(userId: string) {
  const token = crypto.randomBytes(32).toString("hex");
  try {
    await query("INSERT INTO sessions (token, user_id) VALUES ($1, $2)", [token, userId]);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    throw new Error(`Could not create session: ${message}`);
  }

  const store = await cookies();
  store.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
    secure: process.env.NODE_ENV === "production",
  });
}

export async function getSessionToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(SESSION_COOKIE)?.value ?? null;
}

export async function clearSessionCookie() {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
}

export async function destroySession() {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (token) {
    await query("DELETE FROM sessions WHERE token = $1", [token]);
  }
  store.delete(SESSION_COOKIE);
}

export async function getCurrentUser(): Promise<UserRow | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;

  const rows = await query<UserRow>(
    `SELECT u.*
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = $1
     LIMIT 1`,
    [token]
  );

  const user = rows[0] ?? null;
  if (!user) return null;
  if (user.is_banned) return null;
  return user;
}

export async function getCurrentAdmin(): Promise<UserRow | null> {
  const user = await getCurrentUser();
  return user && user.is_admin ? user : null;
}

export { toPublicUser as publicUser };

export async function awardPoints(
  userId: string,
  amount: number,
  reason: string,
  sourceKey?: string
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (sourceKey) {
      const existing = await client.query(
        "SELECT id FROM points_tx WHERE source_key = $1 LIMIT 1",
        [sourceKey]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        await client.query("COMMIT");
        return;
      }
    }

    await client.query(
      "INSERT INTO points_tx (user_id, amount, reason, source_key) VALUES ($1, $2, $3, $4)",
      [userId, amount, reason, sourceKey ?? null]
    );

    await client.query(
      "UPDATE users SET green_points = GREATEST(0, green_points + $1) WHERE id = $2",
      [amount, userId]
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    const message = err instanceof Error ? err.message : "Unknown error";
    throw new Error(`Could not update Green Points: ${message}`);
  } finally {
    client.release();
  }
}

export async function reverseExchangeReward(
  requestId: string,
  itemType: "food" | "resource",
  ownerId: string,
  itemTitle: string
) {
  const earnedKey = `exchange:${requestId}:earned`;
  const rows = await query<{ amount: number }>(
    "SELECT amount FROM points_tx WHERE source_key = $1 LIMIT 1",
    [earnedKey]
  );

  const earned = rows[0];
  if (!earned || Number(earned.amount) <= 0) return false;

  const amount = Number(earned.amount);
  const label = itemType === "food" ? "Food reward reversed" : "Item reward reversed";
  await awardPoints(
    ownerId,
    -amount,
    `${label}: ${itemTitle}`,
    `exchange:${requestId}:reversal`
  );
  return true;
}
