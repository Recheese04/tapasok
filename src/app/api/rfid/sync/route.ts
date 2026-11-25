import { NextResponse } from "next/server";
import { z } from "zod";
import { authenticateDevice } from "@/features/attendance/devices";
import { logRejectedTap } from "@/features/attendance/live";
import { MESSAGES, rfidSyncTap, sessionsOpenAt } from "@/features/attendance/service";

// Batch offline sync endpoint for RFID terminals (NodeMCU + RC522).
//   POST /api/rfid/sync   Authorization: Bearer <device key>
//   body: { "taps": [{ "cardUid": "04A1B2C3", "scannedAt": 1764043200, "sessionId": "<optional uuid>" }] }
//
// Each tap is evaluated using its recorded `scannedAt` timestamp (Unix seconds, Unix ms, or ISO-8601 string)
// so PRESENT vs LATE reflects when the student actually tapped at the venue. Taps can be synced after the
// officer deactivates the scanner, as long as the session has not been finalized yet.
// Duplicate taps are safely skipped so retrying a batch never creates duplicate records.

const MIN_VALID_EPOCH_MS = Date.UTC(2024, 0, 1);
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

const tapSchema = z.object({
  cardUid: z.string().trim().regex(/^[0-9A-Fa-f:\- ]{4,30}$/),
  scannedAt: z.union([z.number().int().positive(), z.string().datetime()]),
  sessionId: z.uuid().optional(),
});

const bodySchema = z.object({
  taps: z.array(tapSchema).min(1).max(50),
});

function parseScannedAt(raw: number | string): Date | null {
  let ms: number;
  if (typeof raw === "number") {
    // Accept Unix seconds (10 digits) or Unix milliseconds (13 digits).
    ms = raw > 1_000_000_000_000 ? raw : raw * 1000;
  } else {
    ms = Date.parse(raw);
  }
  if (!Number.isFinite(ms)) return null;
  if (ms < MIN_VALID_EPOCH_MS || ms > Date.now() + MAX_FUTURE_SKEW_MS) return null;
  return new Date(ms);
}

type SyncTapResult =
  | { cardUid: string; ok: true; status: "PRESENT" | "LATE"; name: string }
  | { cardUid: string; ok: false; code: string; message: string };

export async function POST(request: Request) {
  const auth = request.headers.get("authorization");
  const key = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : request.headers.get("x-device-key");
  const device = await authenticateDevice(key);
  if (!device) return NextResponse.json({ ok: false, code: "unauthorized", message: "Unknown or revoked device." }, { status: 401 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, code: "bad_request", message: "Expected { taps: [{ cardUid, scannedAt, sessionId? }] } (1-50 taps)." }, { status: 400 });
  }

  let recorded = 0;
  let duplicates = 0;
  let rejected = 0;
  const results: SyncTapResult[] = [];

  for (const tap of parsed.data.taps) {
    const cardUid = tap.cardUid.replace(/[\s:-]/g, "").toUpperCase();
    const scannedAt = parseScannedAt(tap.scannedAt);
    if (!scannedAt) {
      rejected++;
      results.push({ cardUid, ok: false, code: "invalid_time", message: "Tap timestamp is missing or out of range." });
      continue;
    }

    let sessionId = tap.sessionId;
    if (!sessionId) {
      const open = await sessionsOpenAt(device.organizationId, scannedAt);
      if (open.length === 0) {
        rejected++;
        await logRejectedTap(device, "no_open_session", cardUid, null);
        results.push({ cardUid, ok: false, code: "no_open_session", message: "No published, unfinalized session was open at the tap time." });
        continue;
      }
      if (open.length > 1) {
        rejected++;
        const names = open.map((s) => `${s.event.title} (${s.label})`).join(", ");
        await logRejectedTap(device, "several_open_sessions", cardUid, null);
        results.push({ cardUid, ok: false, code: "several_open_sessions", message: `More than one session was open at that time: ${names}.` });
        continue;
      }
      sessionId = open[0].id;
    }

    const res = await rfidSyncTap(device, sessionId, cardUid, scannedAt);
    if (res.ok) {
      recorded++;
      results.push({ cardUid, ok: true, status: res.status, name: res.firstName });
    } else if (res.reason === "duplicate") {
      duplicates++;
      results.push({ cardUid, ok: false, code: "duplicate", message: MESSAGES.duplicate });
    } else {
      rejected++;
      await logRejectedTap(device, res.reason, cardUid, sessionId);
      results.push({ cardUid, ok: false, code: res.reason, message: MESSAGES[res.reason] });
    }
  }

  return NextResponse.json({ ok: true, recorded, duplicates, rejected, results });
}
