"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { clientIp } from "@/lib/security/rate-limit";
import { requestPasswordReset, resetPassword } from "./password-reset";

export type ForgotPasswordState = { error?: string; success?: string; fieldErrors?: { email?: string } };
export type ResetPasswordState = { error?: string; fieldErrors?: { password?: string; confirm?: string } };

const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email("Enter a valid email address."));

async function resolveBaseUrl(): Promise<string> {
  if (process.env.APP_URL?.trim()) return process.env.APP_URL.trim();
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const proto = h.get("x-forwarded-proto") ?? "https";
  return host ? `${proto}://${host}` : "http://localhost:3000";
}

export async function requestPasswordResetAction(_prev: ForgotPasswordState, fd: FormData): Promise<ForgotPasswordState> {
  const parsed = emailSchema.safeParse((fd.get("email") ?? "").toString());
  if (!parsed.success) return { fieldErrors: { email: parsed.error.issues[0]?.message ?? "Enter a valid email address." } };

  const h = await headers();
  const baseUrl = await resolveBaseUrl();
  const res = await requestPasswordReset({ email: parsed.data, baseUrl, ip: clientIp(h) });
  if (!res.ok) return { error: res.error };

  return {
    success: "If an account with that email exists, a password reset link has been sent to your email. Check your inbox (and spam folder) within 1 hour.",
  };
}

export async function resetPasswordAction(_prev: ResetPasswordState, fd: FormData): Promise<ResetPasswordState> {
  const token = (fd.get("token") ?? "").toString().trim();
  const password = (fd.get("password") ?? "").toString();
  const confirm = (fd.get("confirm") ?? "").toString();

  if (password.length < 10) return { fieldErrors: { password: "Password must be at least 10 characters." } };
  if (password !== confirm) return { fieldErrors: { confirm: "Passwords do not match." } };
  if (token.length < 20 || token.length > 200) return { error: "Invalid reset link." };

  const res = await resetPassword(token, password);
  if (!res.ok) return { error: res.error };
  redirect("/login?reset=1");
}
