import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { ORG_POLICY, canOrg, type OrgPermission } from "@/lib/permissions/policy";
import { verifyPassword } from "@/lib/auth/password";
import { lookupPasswordReset, requestPasswordReset, resetPassword } from "@/features/auth/password-reset";
import { remindUnpaidMembersAction } from "@/features/fees/actions";
import { getEventCertificate } from "@/features/events/certificate";
import { addMembership, db, form, makeUser, signInAs } from "./helpers/db";
import { auth, makeEvent, makeWorld } from "./helpers/world";
import { ForbiddenError } from "@/lib/permissions";

describe("Forgot Password & Reset Password", () => {
  it("creates a hashed reset token, resets the password, clears lockout/sessions, and is single-use", async () => {
    const user = await makeUser({ email: "student.reset@example.test", name: "Reset Student" });
    await db.user.update({ where: { id: user.id }, data: { failedLoginCount: 4, lockedUntil: new Date(Date.now() + 60_000), mustChangePassword: true } });
    await db.session.create({ data: { userId: user.id, tokenHash: createHash("sha256").update("old-session").digest("hex"), expiresAt: new Date(Date.now() + 3600_000) } });

    const reqRes = await requestPasswordReset({ email: user.email, baseUrl: "http://localhost:3000", ip: "127.0.0.1" });
    expect(reqRes.ok).toBe(true);
    const stored = await db.passwordResetToken.findFirstOrThrow({ where: { userId: user.id } });
    expect(stored.usedAt).toBeNull();

    // Unknown emails succeed silently (no enumeration)
    expect(await requestPasswordReset({ email: "nobody@example.test", baseUrl: "http://localhost:3000", ip: "127.0.0.1" })).toEqual({ ok: true, sent: false });

    // Create a known token hash so we can test lookup + reset end-to-end
    const rawToken = "test_reset_token_value_1234567890_abcdef";
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    await db.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 3600_000) } });

    expect(await lookupPasswordReset(rawToken)).toEqual({ firstName: user.firstName });
    expect(await resetPassword(rawToken, "short")).toMatchObject({ ok: false });
    expect(await resetPassword(rawToken, "MyBrandNewStrongPass1!")).toEqual({ ok: true });

    const updated = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await verifyPassword("MyBrandNewStrongPass1!", updated.passwordHash)).toBe(true);
    expect(updated).toMatchObject({ failedLoginCount: 0, lockedUntil: null, mustChangePassword: false });
    expect(await db.session.count({ where: { userId: user.id } })).toBe(0);

    // Single-use: second attempt fails
    expect(await lookupPasswordReset(rawToken)).toBeNull();
    expect(await resetPassword(rawToken, "AnotherStrongPass2!")).toMatchObject({ ok: false });
  });
});

describe("Vice President role & Treasurer fine visibility", () => {
  it("gives Vice President the exact same capabilities as President in their own organization", async () => {
    const w = await makeWorld();
    const vp = await makeUser({ name: "Vice Pres" });
    await addMembership(vp.id, w.orgA.id, "VICE_PRESIDENT");
    const vpAuth = await auth(vp.id);
    const presAuth = await auth(w.a.PRESIDENT.id);

    for (const perm of Object.keys(ORG_POLICY) as OrgPermission[]) {
      expect(canOrg(vpAuth, perm, w.orgA.id), perm).toBe(canOrg(presAuth, perm, w.orgA.id));
      expect(canOrg(vpAuth, perm, w.orgB.id), `${perm} other org`).toBe(false);
    }
  });

  it("lets Treasurer view organization consequences and send unpaid fee reminders", async () => {
    const w = await makeWorld();
    expect(canOrg(await auth(w.a.TREASURER.id), "consequences.view_org", w.orgA.id)).toBe(true);

    // Create a fee for MEMBER (unpaid) and OFFICER (paid)
    const ft = await db.feeType.create({ data: { organizationId: w.orgA.id, name: "Org Shirt", amount: 250 } });
    await db.studentFee.create({ data: { organizationId: w.orgA.id, userId: w.a.MEMBER.id, feeTypeId: ft.id, title: "Org Shirt", amountDue: 250 } });
    const paidFee = await db.studentFee.create({ data: { organizationId: w.orgA.id, userId: w.a.OFFICER.id, feeTypeId: ft.id, title: "Org Shirt", amountDue: 250 } });
    await db.payment.create({ data: { studentFeeId: paidFee.id, amount: 250, method: "CASH", status: "CONFIRMED", receiptCode: "TPK-REM-1" } });

    // Non-finance role cannot send reminders
    await signInAs(w.a.SECRETARY.id);
    await expect(remindUnpaidMembersAction({}, form({ organizationId: w.orgA.id }))).rejects.toBeInstanceOf(ForbiddenError);

    // Treasurer sends reminders: only MEMBER (unpaid) receives a notification
    await signInAs(w.a.TREASURER.id);
    const res = await remindUnpaidMembersAction({}, form({ organizationId: w.orgA.id }));
    expect(res.success).toMatch(/1 member/);
    const notifs = await db.notification.findMany({ where: { kind: "fee_reminder" } });
    expect(notifs).toHaveLength(1);
    expect(notifs[0].userId).toBe(w.a.MEMBER.id);
    expect(notifs[0].body).toContain("250");
  });
});

describe("Event E-Certificates", () => {
  it("unlocks E-Certificate after attendance and enforces required evaluations", async () => {
    const w = await makeWorld();
    await db.studentProfile.create({ data: { userId: w.a.MEMBER.id, studentNumber: "2026-8888" } });
    const ev = await makeEvent(w.orgA.id, { title: "Tech Summit", requireEvaluation: true });
    const evalForm = await db.evaluationForm.create({ data: { organizationId: w.orgA.id, eventId: ev.id, title: "Tech Summit Eval", status: "OPEN" } });

    const memberAuth = await auth(w.a.MEMBER.id);
    // Not attended yet
    expect(await getEventCertificate(memberAuth, ev.id)).toEqual({ eligible: false, reason: "not_attended" });

    // Record attendance -> still blocked by required evaluation
    await db.attendanceRecord.create({ data: { eventId: ev.id, sessionId: ev.session.id, userId: w.a.MEMBER.id, status: "PRESENT", source: "RFID" } });
    expect(await getEventCertificate(memberAuth, ev.id)).toEqual({ eligible: false, reason: "evaluation_required", evaluationId: evalForm.id });

    // Submit evaluation -> E-Certificate unlocked!
    await db.evaluationResponse.create({ data: { formId: evalForm.id, userId: w.a.MEMBER.id } });
    const cert = await getEventCertificate(memberAuth, ev.id);
    expect(cert).toMatchObject({
      eligible: true,
      eventTitle: "Tech Summit",
      studentNumber: "2026-8888",
      certificateCode: expect.stringMatching(/^TPK-CERT-[0-9A-F]{10}$/),
    });

    // Member of another org cannot access it
    expect(await getEventCertificate(await auth(w.memberB.id), ev.id)).toEqual({ eligible: false, reason: "not_found" });
  });
});
