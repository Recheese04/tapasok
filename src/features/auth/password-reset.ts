import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { db } from "@/lib/database/client";
import { hashPassword } from "@/lib/auth/password";
import { sendEmail } from "@/lib/email";
import { weakPasswordReason } from "@/lib/security/password-policy";
import { hit } from "@/lib/security/rate-limit";

// Self-service Forgot Password flow. Tokens are 32-byte random strings; only the SHA-256 hash is stored.
// Tokens expire after 1 hour, are single-use, and resetting a password terminates all existing sessions.

const RESET_TTL_MS = 60 * 60_000; // 1 hour
const RATE_WINDOW_MS = 15 * 60_000; // 15 minutes
const MAX_REQUESTS_PER_EMAIL = 5;
const MAX_REQUESTS_PER_IP = 15;

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
export const resetPath = (token: string) => `/reset-password/${token}`;

export async function requestPasswordReset(opts: { email: string; baseUrl: string; ip?: string }): Promise<{ ok: true; sent: boolean } | { ok: false; error: string }> {
  const email = opts.email.trim().toLowerCase();
  const ipKey = `pwreset:ip:${opts.ip ?? "unknown"}`;
  const emailKey = `pwreset:email:${hashToken(email).slice(0, 24)}`;

  const [ipCount, emailCount] = await Promise.all([
    hit(ipKey, RATE_WINDOW_MS),
    hit(emailKey, RATE_WINDOW_MS),
  ]);
  if (ipCount > MAX_REQUESTS_PER_IP || emailCount > MAX_REQUESTS_PER_EMAIL) {
    return { ok: false, error: "Too many reset requests. Wait a few minutes before trying again." };
  }

  const user = await db.user.findUnique({ where: { email }, select: { id: true, firstName: true, email: true, status: true } });
  // Always succeed silently when the account does not exist or is disabled so emails cannot be enumerated.
  if (!user || user.status === "DISABLED") return { ok: true, sent: false };

  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + RESET_TTL_MS);

  await db.$transaction([
    db.passwordResetToken.deleteMany({ where: { userId: user.id, usedAt: null } }),
    db.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt } }),
    db.auditLog.create({ data: { actorUserId: user.id, action: "auth.password_reset_request", targetType: "user", targetId: user.id } }),
  ]);

  const link = `${opts.baseUrl.replace(/\/$/, "")}${resetPath(token)}`;
  const mail = await sendEmail({
    to: user.email,
    subject: "Reset your Tapasok password",
    text: `Hi ${user.firstName},\n\nWe received a request to reset your Tapasok password. Open this link within 1 hour to choose a new password:\n\n${link}\n\nIf you did not request this, you can safely ignore this email.`,
    html: `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#111827;">
        <h2 style="margin:0 0 12px;color:#6a2bd8;">Reset your Tapasok password</h2>
        <p style="margin:0 0 16px;">Hi <strong>${user.firstName}</strong>,</p>
        <p style="margin:0 0 20px;">We received a request to reset your Tapasok password. Click the button below within <strong>1 hour</strong> to choose a new password:</p>
        <p style="margin:0 0 24px;">
          <a href="${link}" style="display:inline-block;background:#6a2bd8;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px;">Reset password</a>
        </p>
        <p style="margin:0 0 12px;font-size:13px;color:#6b7280;">Or paste this link into your browser:<br /><a href="${link}" style="color:#6a2bd8;word-break:break-all;">${link}</a></p>
        <p style="margin:0;font-size:13px;color:#6b7280;">If you did not request a password reset, you can safely ignore this email.</p>
      </div>
    `,
  });

  return { ok: true, sent: mail.sent };
}

export async function lookupPasswordReset(token: string) {
  const row = await db.passwordResetToken.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: { select: { firstName: true, status: true } } },
  });
  if (!row || row.usedAt || row.expiresAt <= new Date() || row.user.status === "DISABLED") return null;
  return { firstName: row.user.firstName };
}

/** Sets a new password using a valid one-time reset token, unlocks the account, and ends all existing sessions. */
export async function resetPassword(token: string, password: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const row = await db.passwordResetToken.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: { select: { id: true, status: true, email: true } } },
  });
  const invalid = { ok: false as const, error: "This reset link is invalid or has expired. Request a new one from the sign-in page." };
  if (!row || row.usedAt || row.expiresAt <= new Date() || row.user.status === "DISABLED") return invalid;

  if (password.length < 10) return { ok: false, error: "Password must be at least 10 characters." };
  const weak = weakPasswordReason(password, null, row.user.email);
  if (weak) return { ok: false, error: weak };

  const passwordHash = await hashPassword(password);
  const claimed = await db.passwordResetToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (claimed.count === 0) return invalid;

  await db.$transaction([
    db.user.update({
      where: { id: row.userId },
      data: { passwordHash, status: "ACTIVE", failedLoginCount: 0, lockedUntil: null, mustChangePassword: false },
    }),
    db.session.deleteMany({ where: { userId: row.userId } }),
    db.auditLog.create({ data: { actorUserId: row.userId, action: "auth.password_reset", targetType: "user", targetId: row.userId } }),
  ]);
  return { ok: true };
}
