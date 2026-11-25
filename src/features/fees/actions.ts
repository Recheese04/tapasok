"use server";

import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/database/client";
import { requireUser } from "@/lib/auth/dal";
import { finAudit } from "@/features/finance/audit";
import { assertOrgPermission } from "@/lib/permissions";
import { formatPeso } from "@/lib/format";
import { sendEmail, isEmailConfigured } from "@/lib/email";
import { notify } from "@/features/notifications/service";
import { checkUpload, saveBytes } from "@/features/documents/storage";
import { CREATABLE_KINDS } from "./labels";
import { ledger } from "./ledger";
import { assessMember, assignFeeToMembers, createFeeType, adjustLedger, parseAmount, recordPayment, submitDigitalPayment, verifyPayment, voidPayment } from "./service";

export type FeeState = { error?: string; success?: string };
const uuid = z.uuid();
const MAX_PROOF_BYTES = 4 * 1024 * 1024; // the host refuses larger request bodies

// Each action authorizes against the organization that OWNS the record, never one supplied by the client.

export async function createFeeTypeAction(_prev: FeeState, fd: FormData): Promise<FeeState> {
  const orgId = uuid.safeParse(fd.get("organizationId"));
  if (!orgId.success) return { error: "Choose an organization." };
  const actor = await assertOrgPermission("fees.manage", orgId.data);

  const name = z.string().trim().min(2, "Enter a fee name.").max(120).safeParse(fd.get("name"));
  if (!name.success) return { error: name.error.issues[0].message };
  const amount = parseAmount((fd.get("amount") ?? "").toString());
  if (!amount) return { error: "Enter an amount like 150 or 150.50." };
  const kind = z.enum(CREATABLE_KINDS).safeParse(fd.get("kind") || "DUES");
  if (!kind.success) return { error: "Choose the type of fee." };
  const eventId = z.union([uuid, z.literal("")]).safeParse(fd.get("eventId") ?? "");
  if (kind.data === "EVENT_CONTRIBUTION" && !(eventId.success && eventId.data)) return { error: "Choose the event for an event contribution." };
  const due = (fd.get("dueDate") ?? "").toString();
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(due) ? new Date(`${due}T23:59:59+08:00`) : null;

  const res = await createFeeType(actor.id, orgId.data, {
    name: name.data, amount, dueDate, kind: kind.data, eventId: kind.data === "EVENT_CONTRIBUTION" && eventId.success ? eventId.data || null : null,
    description: (fd.get("description") ?? "").toString().trim().slice(0, 300) || null,
  });
  return res.ok ? { success: "Fee created. Assess it to members from the list below." } : { error: res.error };
}

async function feeTypeOrg(feeTypeId: string) {
  return db.feeType.findUnique({ where: { id: feeTypeId }, select: { organizationId: true } });
}

export async function assignFeeAction(fd: FormData) {
  const id = uuid.safeParse(fd.get("feeTypeId"));
  if (!id.success) return;
  const fee = await feeTypeOrg(id.data);
  if (!fee) return;
  const actor = await assertOrgPermission("fees.manage", fee.organizationId);
  await assignFeeToMembers(actor.id, id.data);
}

export type ApplyState = { error?: string; result?: { assigned: number; skipped: number; eligible: number } };

/** "Apply to all members" after the preview was confirmed: returns how many charges were added and how many skipped. */
export async function applyFeeToAllAction(_prev: ApplyState, fd: FormData): Promise<ApplyState> {
  const id = uuid.safeParse(fd.get("feeTypeId"));
  if (!id.success) return { error: "Choose a fee." };
  const fee = await feeTypeOrg(id.data);
  if (!fee) return { error: "Fee not found." };
  const actor = await assertOrgPermission("fees.manage", fee.organizationId);
  const res = await assignFeeToMembers(actor.id, id.data);
  return res.ok ? { result: { assigned: res.assigned, skipped: res.skipped, eligible: res.eligible } } : { error: res.error };
}

export async function assessMemberAction(_prev: FeeState, fd: FormData): Promise<FeeState> {
  const id = uuid.safeParse(fd.get("feeTypeId"));
  if (!id.success) return { error: "Choose a fee." };
  const fee = await feeTypeOrg(id.data);
  if (!fee) return { error: "Fee not found." };
  const actor = await assertOrgPermission("fees.manage", fee.organizationId);
  const number = (fd.get("studentNumber") ?? "").toString().trim();
  if (!number) return { error: "Enter the student number." };
  const res = await assessMember(actor.id, id.data, number);
  return res.ok ? { success: "Fee applied to the member." } : { error: res.error };
}

const paymentSchema = z.object({
  studentFeeId: uuid,
  method: z.enum(["CASH", "GCASH", "BANK_TRANSFER", "OTHER"]),
  reference: z.string().trim().max(100),
});

async function orgOfAssessment(studentFeeId: string) {
  return db.studentFee.findUnique({ where: { id: studentFeeId }, select: { organizationId: true } });
}

export async function recordPaymentAction(_prev: FeeState, fd: FormData): Promise<FeeState> {
  const parsed = paymentSchema.safeParse({ studentFeeId: fd.get("studentFeeId"), method: fd.get("method"), reference: (fd.get("reference") ?? "").toString() });
  if (!parsed.success) return { error: "Check the payment details." };
  const amount = parseAmount((fd.get("amount") ?? "").toString());
  if (!amount) return { error: "Enter an amount like 150 or 150.50." };

  const sf = await orgOfAssessment(parsed.data.studentFeeId);
  if (!sf) return { error: "Assessment not found." };
  const actor = await assertOrgPermission("fees.manage", sf.organizationId);

  const res = await recordPayment(actor.id, parsed.data.studentFeeId, { amount, method: parsed.data.method, reference: parsed.data.reference || null });
  return res.ok ? { success: `Payment recorded. Receipt ${res.receiptCode}` } : { error: res.error };
}

/** A student pays digitally and uploads proof. Nothing is marked paid until an officer verifies it. */
export async function submitDigitalPaymentAction(_prev: FeeState, fd: FormData): Promise<FeeState> {
  const user = await requireUser();
  const parsed = z.object({ studentFeeId: uuid, method: z.enum(["CASH", "GCASH", "BANK_TRANSFER", "OTHER"]), reference: z.string().trim().max(100) })
    .safeParse({ studentFeeId: fd.get("studentFeeId"), method: fd.get("method"), reference: (fd.get("reference") ?? "").toString() });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the payment details." };
  const amount = parseAmount((fd.get("amount") ?? "").toString());
  if (!amount) return { error: "Enter an amount like 150 or 150.50." };

  // Cash is handed to the treasurer in person: no reference or proof file is needed, and it still counts only once the treasurer confirms it.
  if (parsed.data.method === "CASH") {
    const own = await db.studentFee.findUnique({ where: { id: parsed.data.studentFeeId }, select: { userId: true } });
    if (!own || own.userId !== user.id) return { error: "Assessment not found." };
    const res = await submitDigitalPayment(user.id, parsed.data.studentFeeId, { amount, method: "CASH", reference: parsed.data.reference || "Cash payment", proofKey: null, proofMime: null });
    return res.ok ? { success: `Recorded as pending. Hand the cash to the treasurer; it counts once they confirm it. Reference ${res.receiptCode}` } : { error: res.error };
  }
  if (parsed.data.reference.length < 3) return { error: "Enter the payment reference number." };

  const proof = fd.get("proof");
  if (!(proof instanceof File) || proof.size === 0) return { error: "Attach a screenshot or receipt as proof of payment." };
  if (proof.size > MAX_PROOF_BYTES) return { error: "The proof file is larger than 4 MB." };
  const bytes = Buffer.from(await proof.arrayBuffer());
  const check = checkUpload(proof.name, bytes);
  if (!check.ok || !["application/pdf", "image/png", "image/jpeg"].includes(check.mime)) return { error: "Proof must be a PDF, PNG or JPG file." };

  // Ownership is verified in the service (the assessment must belong to this student).
  const own = await db.studentFee.findUnique({ where: { id: parsed.data.studentFeeId }, select: { userId: true } });
  if (!own || own.userId !== user.id) return { error: "Assessment not found." };
  const proofKey = await saveBytes(bytes, check.mime);
  const res = await submitDigitalPayment(user.id, parsed.data.studentFeeId, { amount, method: parsed.data.method, reference: parsed.data.reference, proofKey, proofMime: check.mime });
  return res.ok ? { success: `Submitted for verification. Reference ${res.receiptCode}` } : { error: res.error };
}

export async function verifyPaymentAction(fd: FormData) {
  const id = uuid.safeParse(fd.get("paymentId"));
  if (!id.success) return;
  const p = await db.payment.findUnique({ where: { id: id.data }, select: { studentFee: { select: { organizationId: true } } } });
  if (!p) return;
  const actor = await assertOrgPermission("fees.manage", p.studentFee.organizationId);
  await verifyPayment(actor.id, id.data, fd.get("decision") === "approve", (fd.get("reason") ?? "").toString() || null);
}

export async function voidPaymentAction(fd: FormData) {
  const id = uuid.safeParse(fd.get("paymentId"));
  const reason = z.string().trim().min(3).max(300).safeParse(fd.get("reason"));
  if (!id.success || !reason.success) return;
  const p = await db.payment.findUnique({ where: { id: id.data }, select: { studentFee: { select: { organizationId: true } } } });
  if (!p) return;
  const actor = await assertOrgPermission("fees.manage", p.studentFee.organizationId);
  await voidPayment(actor.id, id.data, reason.data);
}

export async function adjustLedgerAction(_prev: FeeState, fd: FormData): Promise<FeeState> {
  const parsed = z.object({ studentFeeId: uuid, type: z.enum(["WAIVER", "DISCOUNT", "CORRECTION", "CHARGE", "REFUND"]), reason: z.string().trim().min(3, "Enter the reason.").max(300) })
    .safeParse({ studentFeeId: fd.get("studentFeeId"), type: fd.get("type"), reason: (fd.get("reason") ?? "").toString() });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the form." };
  const amount = parseAmount((fd.get("amount") ?? "").toString());
  if (!amount) return { error: "Enter an amount like 150 or 150.50." };
  const sf = await orgOfAssessment(parsed.data.studentFeeId);
  if (!sf) return { error: "Assessment not found." };
  const actor = await assertOrgPermission("fees.manage", sf.organizationId);
  const res = await adjustLedger(actor.id, parsed.data.studentFeeId, parsed.data.type, amount, parsed.data.reason);
  return res.ok ? { success: "Ledger adjusted." } : { error: res.error };
}

/**
 * Edits a fee's details. Members who were already assessed keep the amount they were assessed (their ledger is history);
 * the new amount applies to people assessed from now on.
 */
export async function updateFeeTypeAction(_prev: FeeState, fd: FormData): Promise<FeeState> {
  const id = uuid.safeParse(fd.get("feeTypeId"));
  if (!id.success) return { error: "Fee not found." };
  const fee = await feeTypeOrg(id.data);
  if (!fee) return { error: "Fee not found." };
  const actor = await assertOrgPermission("fees.manage", fee.organizationId);

  const name = z.string().trim().min(2, "Enter a fee name.").max(120).safeParse(fd.get("name"));
  if (!name.success) return { error: name.error.issues[0].message };
  const amount = parseAmount((fd.get("amount") ?? "").toString());
  if (!amount || amount.lte(0)) return { error: "Enter an amount like 150 or 150.50." };
  const due = (fd.get("dueDate") ?? "").toString();
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(due) ? new Date(`${due}T23:59:59+08:00`) : null;
  const description = (fd.get("description") ?? "").toString().trim().slice(0, 300) || null;
  const old = await db.feeType.findUniqueOrThrow({ where: { id: id.data }, select: { name: true, amount: true, dueDate: true, description: true } });
  try {
    await db.$transaction(async (tx) => {
      await tx.feeType.update({ where: { id: id.data }, data: { name: name.data, amount, dueDate, description } });
      await tx.auditLog.create({ data: { actorUserId: actor.id, action: "fee_type.update", targetType: "fee_type", targetId: id.data } });
      await finAudit(tx, {
        organizationId: fee.organizationId, action: "fee_type.update", entityType: "fee_type", entityId: id.data, amount, actorId: actor.id,
        before: { name: old.name, amount: old.amount.toFixed(2), dueDate: old.dueDate?.toISOString() ?? null, description: old.description },
        after: { name: name.data, amount: amount.toFixed(2), dueDate: dueDate?.toISOString() ?? null, description },
      });
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { error: "A fee with this name already exists." };
    throw e;
  }
  return { success: "Fee saved." };
}

/** Deactivating stops new assessments; existing assessments, payments and history are untouched. */
export async function setFeeTypeActiveAction(fd: FormData) {
  const id = uuid.safeParse(fd.get("feeTypeId"));
  if (!id.success) return;
  const fee = await db.feeType.findUnique({ where: { id: id.data }, select: { organizationId: true } });
  if (!fee) return;
  const actor = await assertOrgPermission("fees.manage", fee.organizationId);
  const active = fd.get("active") === "true";
  await db.$transaction(async (tx) => {
    await tx.feeType.update({ where: { id: id.data }, data: { active } });
    await tx.auditLog.create({ data: { actorUserId: actor.id, action: active ? "fee_type.activate" : "fee_type.deactivate", targetType: "fee_type", targetId: id.data } });
    await finAudit(tx, { organizationId: fee.organizationId, action: active ? "fee_type.activate" : "fee_type.deactivate", entityType: "fee_type", entityId: id.data, actorId: actor.id, before: { active: !active }, after: { active } });
  });
}

/** A fee that was never assessed to anyone can be deleted outright; otherwise it is deactivated to keep the ledger. */
export async function deleteFeeTypeAction(fd: FormData) {
  const id = uuid.safeParse(fd.get("feeTypeId"));
  if (!id.success) return;
  const fee = await db.feeType.findUnique({ where: { id: id.data }, select: { organizationId: true, _count: { select: { assignments: true } } } });
  if (!fee) return;
  const actor = await assertOrgPermission("fees.manage", fee.organizationId);
  if (fee._count.assignments > 0) return;
  await db.$transaction(async (tx) => {
    const gone = await tx.feeType.delete({ where: { id: id.data } });
    await tx.auditLog.create({ data: { actorUserId: actor.id, action: "fee_type.delete", targetType: "fee_type", targetId: id.data } });
    await finAudit(tx, { organizationId: fee.organizationId, action: "fee_type.delete", entityType: "fee_type", entityId: id.data, amount: gone.amount, actorId: actor.id, before: { name: gone.name, amount: gone.amount.toFixed(2) }, reason: "Never assessed to anyone" });
  });
}

/** Sends an in-app notification (and email when SMTP is configured) to every active member with an unpaid balance. */
export async function remindUnpaidMembersAction(_prev: FeeState, fd: FormData): Promise<FeeState> {
  const orgId = uuid.safeParse(fd.get("organizationId"));
  if (!orgId.success) return { error: "Choose an organization." };
  const actor = await assertOrgPermission("fees.manage", orgId.data);

  const org = await db.organization.findUnique({ where: { id: orgId.data }, select: { name: true } });
  if (!org) return { error: "Organization not found." };

  const fees = await db.studentFee.findMany({
    where: { organizationId: orgId.data, user: { status: { not: "DISABLED" } } },
    include: {
      user: { select: { id: true, firstName: true, email: true } },
      adjustments: { select: { amount: true } },
      payments: { select: { amount: true, status: true, voidedAt: true } },
    },
  });

  const owedByUser = new Map<string, { firstName: string; email: string; total: Prisma.Decimal; count: number }>();
  for (const f of fees) {
    const { balance } = ledger(f);
    if (balance.lte(0)) continue;
    const prev = owedByUser.get(f.userId);
    if (prev) {
      prev.total = prev.total.add(balance);
      prev.count += 1;
    } else {
      owedByUser.set(f.userId, { firstName: f.user.firstName, email: f.user.email, total: balance, count: 1 });
    }
  }

  if (owedByUser.size === 0) return { error: "All members are already settled — no unpaid balances to remind." };

  const emailReady = isEmailConfigured();
  let emailed = 0;
  for (const [userId, info] of owedByUser) {
    const amountStr = formatPeso(info.total.toString());
    const itemLabel = `${info.count} unpaid item${info.count === 1 ? "" : "s"}`;
    await notify([userId], {
      kind: "fee_reminder",
      title: `Payment reminder from ${org.name}`,
      body: `You have an outstanding balance of ${amountStr} (${itemLabel}). Open My Fees & Payments to settle or submit proof.`,
      href: "/fees",
    });
    if (emailReady) {
      const mail = await sendEmail({
        to: info.email,
        subject: `Payment reminder — ${org.name} (${amountStr})`,
        text: `Hi ${info.firstName},\n\nThis is a friendly reminder from ${org.name} that you currently have an outstanding balance of ${amountStr} (${itemLabel}) on Tapasok.\n\nSign in to Tapasok and open My Fees & Payments to settle your balance or submit proof of payment.`,
      });
      if (mail.sent) emailed++;
    }
  }

  await db.auditLog.create({
    data: { actorUserId: actor.id, action: "fee.remind_unpaid", targetType: "organization", targetId: orgId.data, metadata: { count: owedByUser.size, emailed } },
  });

  const n = owedByUser.size;
  return {
    success: `Sent payment reminder${n === 1 ? "" : "s"} to ${n} member${n === 1 ? "" : "s"}${emailed > 0 ? ` (${emailed} emailed)` : ""}.`,
  };
}
