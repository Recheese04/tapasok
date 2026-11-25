"use client";

import { useActionState } from "react";
import { useConfirmSubmit } from "@/components/shared/modal";
import { Notice, secondaryButton } from "@/components/shared/ui";
import { remindUnpaidMembersAction, type FeeState } from "./actions";

export function RemindUnpaidButton({ organizationId, unpaidCount }: { organizationId: string; unpaidCount: number }) {
  const [state, action, pending] = useActionState<FeeState, FormData>(remindUnpaidMembersAction, {});
  const confirmSubmit = useConfirmSubmit();

  return (
    <div className="flex flex-col items-end gap-2">
      <form
        action={action}
        onSubmit={confirmSubmit({
          title: "Remind unpaid members?",
          message: `Send an in-app notification (and email, if configured) to all members with an outstanding balance?`,
          confirmLabel: "Send reminders",
        })}
      >
        <input type="hidden" name="organizationId" value={organizationId} />
        <button type="submit" disabled={pending || unpaidCount === 0} className={secondaryButton}>
          {pending ? "Sending…" : `Remind unpaid (${unpaidCount})`}
        </button>
      </form>
      {state.success && <Notice kind="success">{state.success}</Notice>}
      {state.error && <Notice kind="error">{state.error}</Notice>}
    </div>
  );
}
