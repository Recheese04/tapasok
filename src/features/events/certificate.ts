import "server-only";
import { db } from "@/lib/database/client";
import type { AuthUser } from "@/lib/auth/dal";
import { canOrg } from "@/lib/permissions";

export type CertificateResult =
  | {
      eligible: true;
      recipientName: string;
      studentNumber: string | null;
      eventId: string;
      eventTitle: string;
      organizationName: string;
      organizationAcronym: string | null;
      venue: string;
      startsAt: Date;
      endsAt: Date;
      attendedAt: Date;
      certificateCode: string;
    }
  | { eligible: false; reason: "not_found" | "not_attended" | "evaluation_required"; evaluationId?: string };

/**
 * Checks whether the signed-in user has earned an E-Certificate for an event:
 *   1. Must have at least one PRESENT or LATE attendance record for this event.
 *   2. If the event requires an evaluation and has an evaluation form, must have submitted a response.
 */
export async function getEventCertificate(user: AuthUser, eventId: string): Promise<CertificateResult> {
  const event = await db.event.findFirst({
    where: { id: eventId, deletedAt: null, status: "PUBLISHED" },
    select: {
      id: true,
      title: true,
      venue: true,
      startsAt: true,
      endsAt: true,
      organizationId: true,
      requireEvaluation: true,
      organization: { select: { name: true, acronym: true } },
      evaluation: { select: { id: true } },
    },
  });
  if (!event || !canOrg(user, "events.view", event.organizationId)) {
    return { eligible: false, reason: "not_found" };
  }

  const attendance = await db.attendanceRecord.findFirst({
    where: { eventId: event.id, userId: user.id, status: { in: ["PRESENT", "LATE"] } },
    orderBy: { scannedAt: "asc" },
    select: { id: true, scannedAt: true },
  });
  if (!attendance) return { eligible: false, reason: "not_attended" };

  if (event.requireEvaluation && event.evaluation) {
    const response = await db.evaluationResponse.findUnique({
      where: { formId_userId: { formId: event.evaluation.id, userId: user.id } },
      select: { id: true },
    });
    if (!response) return { eligible: false, reason: "evaluation_required", evaluationId: event.evaluation.id };
  }

  const profile = await db.studentProfile.findUnique({ where: { userId: user.id }, select: { studentNumber: true } });
  const certificateCode = `TPK-CERT-${attendance.id.replace(/-/g, "").slice(0, 10).toUpperCase()}`;

  return {
    eligible: true,
    recipientName: `${user.firstName} ${user.lastName}`,
    studentNumber: profile?.studentNumber ?? null,
    eventId: event.id,
    eventTitle: event.title,
    organizationName: event.organization.name,
    organizationAcronym: event.organization.acronym,
    venue: event.venue,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    attendedAt: attendance.scannedAt,
    certificateCode,
  };
}
