import { describe, expect, it } from "vitest";
import { GET as rfidGet } from "@/app/api/rfid/scan/route";
import { POST as rfidSync } from "@/app/api/rfid/sync/route";
import { registerDevice, revokeDevice, authenticateDevice } from "@/features/attendance/devices";
import { finalizeSession } from "@/features/attendance/service";
import { db } from "./helpers/db";
import { auth, makeEvent, makeWorld } from "./helpers/world";

const getSession = (key: string | null) =>
  rfidGet(new Request("http://x/api/rfid/scan", { method: "GET", headers: key ? { authorization: `Bearer ${key}` } : {} }));

const postSync = (key: string | null, body: unknown) =>
  rfidSync(new Request("http://x/api/rfid/sync", {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
  }));

async function setup() {
  const w = await makeWorld();
  await db.studentProfile.create({ data: { userId: w.a.MEMBER.id, studentNumber: "2026-1001", rfidUid: "04A1B2C3" } });
  await db.studentProfile.create({ data: { userId: w.a.OFFICER.id, studentNumber: "2026-1002", rfidUid: "0B0B0B0B" } });
  await db.studentProfile.create({ data: { userId: w.a.ADVISER.id, studentNumber: "FAC-100", rfidUid: "AAAA1111" } });
  const reg = await registerDevice(w.a.PRESIDENT.id, w.orgA.id, "Venue Terminal");
  if (!reg.ok) throw new Error(reg.error);
  return { w, key: reg.key };
}

describe("RFID offline pre-flight & batch sync", () => {
  it("GET /api/rfid/scan returns the single open session and serverTime, or refuses unauthorized/ambiguous states", async () => {
    const { w, key } = await setup();
    expect((await getSession(null)).status).toBe(401);
    expect((await getSession("tpd_invalid")).status).toBe(401);

    const none = await (await getSession(key)).json();
    expect(none).toMatchObject({ ok: false, code: "no_open_session", serverTime: expect.any(Number) });

    const ev1 = await makeEvent(w.orgA.id, { title: "General Assembly" });
    const one = await (await getSession(key)).json();
    expect(one).toMatchObject({ ok: true, sessionId: ev1.session.id, session: expect.stringContaining("General Assembly"), serverTime: expect.any(Number) });

    await makeEvent(w.orgA.id, { title: "Second Event" });
    const many = await (await getSession(key)).json();
    expect(many).toMatchObject({ ok: false, code: "several_open_sessions", serverTime: expect.any(Number) });
  });

  it("syncs offline taps after the session closed & deactivated, grading PRESENT vs LATE by original scannedAt", async () => {
    const { w, key } = await setup();
    const now = Date.now();
    // Session was 3 hours ago to 1 hour ago, and officer already deactivated the scanner (not yet finalized).
    const opens = new Date(now - 3 * 3600_000);
    const startsAt = new Date(now - 2.5 * 3600_000);
    const closes = new Date(now - 1 * 3600_000);
    const ev = await makeEvent(w.orgA.id, { opens, startsAt, closes, endsAt: closes, grace: 15, active: false });

    const onTimeSec = Math.floor((startsAt.getTime() + 5 * 60_000) / 1000);
    const lateSec = Math.floor((startsAt.getTime() + 30 * 60_000) / 1000);

    const res = await postSync(key, {
      taps: [
        { cardUid: "04a1b2c3", scannedAt: onTimeSec, sessionId: ev.session.id },
        { cardUid: "0B0B0B0B", scannedAt: lateSec, sessionId: ev.session.id },
        { cardUid: "04A1B2C3", scannedAt: onTimeSec + 10, sessionId: ev.session.id }, // duplicate in batch
      ],
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ ok: true, recorded: 2, duplicates: 1, rejected: 0 });
    expect(json.results[0]).toMatchObject({ cardUid: "04A1B2C3", ok: true, status: "PRESENT" });
    expect(json.results[1]).toMatchObject({ cardUid: "0B0B0B0B", ok: true, status: "LATE" });
    expect(json.results[2]).toMatchObject({ cardUid: "04A1B2C3", ok: false, code: "duplicate" });

    // Verify original scannedAt timestamps were persisted accurately
    const recs = await db.attendanceRecord.findMany({ where: { sessionId: ev.session.id }, orderBy: { scannedAt: "asc" } });
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({ userId: w.a.MEMBER.id, status: "PRESENT", source: "RFID" });
    expect(recs[0].scannedAt.getTime()).toBe(onTimeSec * 1000);
    expect(recs[1]).toMatchObject({ userId: w.a.OFFICER.id, status: "LATE", source: "RFID" });
    expect(recs[1].scannedAt.getTime()).toBe(lateSec * 1000);

    // Audit log tags offlineSync: true
    const logs = await db.auditLog.findMany({ where: { action: "attendance.record" } });
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => (l.metadata as Record<string, unknown>)?.offlineSync === true)).toBe(true);

    // Retrying the exact same batch is idempotent
    const retry = await (await postSync(key, {
      taps: [{ cardUid: "04A1B2C3", scannedAt: onTimeSec, sessionId: ev.session.id }],
    })).json();
    expect(retry).toMatchObject({ ok: true, recorded: 0, duplicates: 1, rejected: 0 });
    expect(await db.attendanceRecord.count()).toBe(2);
  });

  it("matches session automatically from scannedAt when sessionId is omitted, and refuses ambiguous windows", async () => {
    const { w, key } = await setup();
    const now = Date.now();
    const opens = new Date(now - 2 * 3600_000);
    const startsAt = new Date(now - 90 * 60_000);
    const closes = new Date(now - 30 * 60_000);
    const ev = await makeEvent(w.orgA.id, { opens, startsAt, closes, endsAt: closes, active: false });

    const tapSec = Math.floor((startsAt.getTime() + 5 * 60_000) / 1000);
    const res = await (await postSync(key, { taps: [{ cardUid: "04A1B2C3", scannedAt: tapSec }] })).json();
    expect(res).toMatchObject({ ok: true, recorded: 1, duplicates: 0, rejected: 0 });
    expect((await db.attendanceRecord.findFirstOrThrow()).sessionId).toBe(ev.session.id);

    // Overlapping second session -> refuses without guessing
    await makeEvent(w.orgA.id, { title: "Overlap", opens, startsAt, closes, endsAt: closes, active: false });
    const amb = await (await postSync(key, { taps: [{ cardUid: "0B0B0B0B", scannedAt: tapSec }] })).json();
    expect(amb).toMatchObject({ ok: true, recorded: 0, rejected: 1 });
    expect(amb.results[0]).toMatchObject({ ok: false, code: "several_open_sessions" });
  });

  it("enforces finalized sessions, org isolation, eligibility, unknown cards, bad timestamps and revoked devices", async () => {
    const { w, key } = await setup();
    const now = Date.now();
    const evA = await makeEvent(w.orgA.id);
    const evB = await makeEvent(w.orgB.id, { title: "Org B" });
    const validSec = Math.floor(now / 1000);

    // Reject unknown card, ineligible adviser, cross-org session, and future timestamp in one batch
    const batch = await (await postSync(key, {
      taps: [
        { cardUid: "DEADBEEF", scannedAt: validSec, sessionId: evA.session.id },
        { cardUid: "AAAA1111", scannedAt: validSec, sessionId: evA.session.id },
        { cardUid: "04A1B2C3", scannedAt: validSec, sessionId: evB.session.id },
        { cardUid: "04A1B2C3", scannedAt: validSec + 3600, sessionId: evA.session.id }, // 1 hour in the future
      ],
    })).json();
    expect(batch).toMatchObject({ ok: true, recorded: 0, duplicates: 0, rejected: 4 });
    expect(batch.results.map((r: { code: string }) => r.code)).toEqual(["unknown_card", "not_eligible", "not_found", "invalid_time"]);
    expect(await db.attendanceRecord.count()).toBe(0);

    // Finalized session refuses offline sync
    await finalizeSession(await auth(w.a.PRESIDENT.id), evA.session.id);
    const fin = await (await postSync(key, {
      taps: [{ cardUid: "04A1B2C3", scannedAt: validSec, sessionId: evA.session.id }],
    })).json();
    expect(fin.results[0]).toMatchObject({ ok: false, code: "finalized" });

    // Bad payload & revoked device
    expect((await postSync(key, { taps: [] })).status).toBe(400);
    const device = await authenticateDevice(key);
    await revokeDevice(w.a.PRESIDENT.id, device!.id);
    expect((await postSync(key, { taps: [{ cardUid: "04A1B2C3", scannedAt: validSec }] })).status).toBe(401);
  });
});
