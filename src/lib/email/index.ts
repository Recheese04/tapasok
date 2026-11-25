import "server-only";
import nodemailer from "nodemailer";

// Outgoing email helper (designed for Gmail SMTP with an App Password, or any standard SMTP provider).
// Env vars:
//   SMTP_HOST (default: smtp.gmail.com)
//   SMTP_PORT (default: 465)
//   SMTP_USER (your Gmail address)
//   SMTP_PASS (16-character Gmail App Password)
//   SMTP_FROM (optional, defaults to "Tapasok <SMTP_USER>")

export function isEmailConfigured(): boolean {
  return Boolean(process.env.SMTP_USER?.trim() && process.env.SMTP_PASS?.trim());
}

export type EmailResult = { sent: true } | { sent: false; reason: "not_configured" | "failed" };

export async function sendEmail(opts: { to: string; subject: string; text: string; html?: string }): Promise<EmailResult> {
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.trim();
  if (!user || !pass) return { sent: false, reason: "not_configured" };

  const host = process.env.SMTP_HOST?.trim() || "smtp.gmail.com";
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = port === 465;
  const from = process.env.SMTP_FROM?.trim() || `Tapasok <${user}>`;

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
  });

  try {
    await transporter.sendMail({
      from,
      to: opts.to,
      subject: opts.subject,
      text: opts.text,
      ...(opts.html ? { html: opts.html } : {}),
    });
    return { sent: true };
  } catch (err) {
    console.error("[email] Failed to send email:", err instanceof Error ? err.message : err);
    return { sent: false, reason: "failed" };
  }
}
