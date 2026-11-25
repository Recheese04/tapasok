"use client";

import { useActionState } from "react";
import Link from "next/link";
import { Field, inputClass, Notice, primaryButton } from "@/components/shared/ui";
import { requestPasswordResetAction, type ForgotPasswordState } from "./password-reset-actions";

export function ForgotPasswordForm() {
  const [state, action, pending] = useActionState<ForgotPasswordState, FormData>(requestPasswordResetAction, {});

  return (
    <form action={action} noValidate className="flex w-full flex-col gap-5">
      {state.error && <Notice kind="error">{state.error}</Notice>}
      {state.success && <Notice kind="success">{state.success}</Notice>}

      <Field id="email" label="Email address" error={state.fieldErrors?.email} hint="Enter the email registered to your Tapasok account.">
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          placeholder="you@gmail.com"
          className={`${inputClass} min-h-12 rounded-xl`}
        />
      </Field>

      <button type="submit" disabled={pending} className={`${primaryButton} min-h-12 w-full rounded-xl text-[15px]`}>
        {pending ? "Sending reset link…" : "Send reset link"}
      </button>

      <p className="text-center text-sm text-muted">
        Remembered your password?{" "}
        <Link href="/login" className="font-semibold text-primary hover:underline">Back to sign in</Link>
      </p>
    </form>
  );
}
