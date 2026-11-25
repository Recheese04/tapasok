import { AuthShell } from "@/features/landing/auth-shell";
import { ForgotPasswordForm } from "@/features/auth/forgot-password-form";

export default function ForgotPasswordPage() {
  return (
    <AuthShell title="Forgot password" subtitle="We'll email you a one-time link to reset your password.">
      <ForgotPasswordForm />
    </AuthShell>
  );
}
