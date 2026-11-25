"use server";

import { z } from "zod";
import { db } from "@/lib/database/client";
import { requireUser } from "@/lib/auth/dal";
import { canOrg, ForbiddenError, isSystemAdmin, orgIdsWith } from "@/lib/permissions";
import {
  cancelEnrollment, confirmEnrollment, enrollmentState, normalizeUid, removeCard, setCardManually, startEnrollment,
  type CardResult, type EnrollmentState,
} from "@/features/attendance/rfid-enrollment";

// Card registration is allowed for System Admins (any student, any terminal) AND for organization Presidents,
// Vice Presidents, and Secretaries (`devices.manage`) for active student members of their own organization
// using their own organization's terminals. Device keys are never read or returned here.

const uuid = z.uuid();

async function assertCanManageStudentRfid(studentUserId: string, deviceId?: string) {
  const user = await requireUser();
  if (isSystemAdmin(user)) return user;

  const managedOrgIds = orgIdsWith(user, "devices.manage");
  if (managedOrgIds.length === 0) throw new ForbiddenError("You do not have permission to register RFID cards.");

  const membership = await db.organizationMember.findFirst({
    where: { userId: studentUserId, organizationId: { in: managedOrgIds }, endedAt: null },
    select: { organizationId: true },
  });
  if (!membership) throw new ForbiddenError("You can only register RFID cards for active members of your organization.");

  if (deviceId) {
    const dev = await db.scannerDevice.findUnique({ where: { id: deviceId }, select: { organizationId: true } });
    if (!dev || !canOrg(user, "devices.manage", dev.organizationId)) {
      throw new ForbiddenError("You can only use your own organization's RFID terminals.");
    }
  }
  return user;
}

async function assertCanManageEnrollment(enrollmentId: string) {
  const user = await requireUser();
  if (isSystemAdmin(user)) return user;

  const managedOrgIds = orgIdsWith(user, "devices.manage");
  if (managedOrgIds.length === 0) throw new ForbiddenError("You do not have permission to register RFID cards.");

  const enrollment = await db.rfidEnrollment.findUnique({
    where: { id: enrollmentId },
    select: { userId: true, device: { select: { organizationId: true } } },
  });
  if (!enrollment || !canOrg(user, "devices.manage", enrollment.device.organizationId)) {
    throw new ForbiddenError("You do not have permission to manage this RFID registration.");
  }
  const member = await db.organizationMember.findFirst({
    where: { userId: enrollment.userId, organizationId: { in: managedOrgIds }, endedAt: null },
    select: { id: true },
  });
  if (!member) throw new ForbiddenError("You can only register RFID cards for active members of your organization.");
  return user;
}

/** Scan to register: opens a 60-second window on the chosen terminal for this student. */
export async function startRfidEnrollmentAction(userId: string, deviceId: string): Promise<{ id: string; expiresAt: string } | { error: string }> {
  const actor = await requireUser();
  if (!isSystemAdmin(actor) && orgIdsWith(actor, "devices.manage").length === 0) {
    throw new ForbiddenError("You do not have permission to register RFID cards.");
  }
  if (!uuid.safeParse(userId).success || !uuid.safeParse(deviceId).success) return { error: "Choose a terminal." };
  await assertCanManageStudentRfid(userId, deviceId);
  const res = await startEnrollment(actor.id, userId, deviceId);
  return res.ok ? { id: res.id, expiresAt: res.expiresAt.toISOString() } : { error: res.error };
}

/** Polled by the scan dialog while it waits for the tap. */
export async function rfidEnrollmentStatusAction(id: string): Promise<EnrollmentState | null> {
  const actor = await requireUser();
  if (!isSystemAdmin(actor) && orgIdsWith(actor, "devices.manage").length === 0) {
    throw new ForbiddenError("You do not have permission to register RFID cards.");
  }
  if (!uuid.safeParse(id).success) return null;
  await assertCanManageEnrollment(id);
  return enrollmentState(id);
}

export async function cancelRfidEnrollmentAction(id: string) {
  const actor = await requireUser();
  if (!isSystemAdmin(actor) && orgIdsWith(actor, "devices.manage").length === 0) {
    throw new ForbiddenError("You do not have permission to register RFID cards.");
  }
  if (!uuid.safeParse(id).success) return;
  await assertCanManageEnrollment(id);
  await cancelEnrollment(actor.id, id);
}

/** Saves the scanned card after the operator has seen the detected UID. `replace` / `reassign` are explicit confirmations. */
export async function confirmRfidEnrollmentAction(id: string, confirmed: { replace?: boolean; reassign?: boolean }): Promise<CardResult> {
  const actor = await requireUser();
  if (!isSystemAdmin(actor) && orgIdsWith(actor, "devices.manage").length === 0) {
    throw new ForbiddenError("You do not have permission to register RFID cards.");
  }
  if (!uuid.safeParse(id).success) return { ok: false, error: "Start the scan again." };
  await assertCanManageEnrollment(id);
  return confirmEnrollment(actor.id, id, { replace: confirmed?.replace === true, reassign: confirmed?.reassign === true });
}

export type RfidManualState = {
  error?: string; success?: string;
  needs?: "replace" | "reassign"; // the server is asking for confirmation before going further
  uid?: string;
};

/** Manual entry: typed, or typed by a USB reader that acts as a keyboard. */
export async function saveRfidManualAction(_prev: RfidManualState, fd: FormData): Promise<RfidManualState> {
  const actor = await requireUser();
  if (!isSystemAdmin(actor) && orgIdsWith(actor, "devices.manage").length === 0) {
    throw new ForbiddenError("You do not have permission to register RFID cards.");
  }
  const userId = uuid.safeParse(fd.get("userId"));
  if (!userId.success) return { error: "Invalid account." };
  await assertCanManageStudentRfid(userId.data);
  const uid = normalizeUid((fd.get("rfidUid") ?? "").toString());
  if (!uid) return { error: "Enter the card number." };
  const confirmed = { replace: fd.get("confirmReplace") === "on", reassign: fd.get("confirmReassign") === "on" };
  const res = await setCardManually(actor.id, userId.data, uid, confirmed);
  if (res.ok) return { success: `Card ${uid} registered.` };
  return { error: res.error, needs: res.needs, uid };
}

export type RfidRemoveState = { error?: string; success?: string };

export async function removeRfidAction(fd: FormData): Promise<RfidRemoveState> {
  const actor = await requireUser();
  if (!isSystemAdmin(actor) && orgIdsWith(actor, "devices.manage").length === 0) {
    throw new ForbiddenError("You do not have permission to register RFID cards.");
  }
  const userId = uuid.safeParse(fd.get("userId"));
  if (!userId.success) return { error: "Invalid account." };
  await assertCanManageStudentRfid(userId.data);
  const res = await removeCard(actor.id, userId.data);
  return res.ok ? { success: "Card removed." } : { error: res.error };
}
