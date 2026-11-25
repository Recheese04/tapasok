import { Suspense } from "react";
import Link from "next/link";
import { lookupPasswordReset } from "@/features/auth/password-reset";
import { ResetPasswordForm } from "@/features/auth/reset-password-form";
import { AuthShell } from "@/features/landing/auth-shell";

export default function ResetPasswordPage({ params }: { params: Promise<{ token: string }> }) {
  return (
    <AuthShell title="Reset your password" subtitle="Choose a strong new password.">
      <Suspense fallback={<p className="text-sm text-muted">Checking your reset link…</p>}>
        <Body params={params} />
      </Suspense>
    </AuthShell>
  );
}

async function Body({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const info = token.length >= 20 && token.length <= 200 ? await lookupPasswordReset(token) : null;

  if (!info) {
    return (
      <div className="flex flex-col gap-4 rounded-2xl border border-danger/25 bg-danger/5 p-5">
        <h2 className="text-lg font-semibold">This reset link can&apos;t be used</h2>
        <p className="text-sm text-muted">It is invalid, already used, or expired. Request a new password reset link.</p>
        <Link href="/forgot-password" className="inline-flex min-h-11 items-center justify-center rounded-xl bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-hover">Request a new link</Link>
      </div>
    );
  }
  return <ResetPasswordForm token={token} firstName={info.firstName} />;
}
