import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/lib/auth/dal";
import { formatDate } from "@/lib/format";
import { getEventCertificate } from "@/features/events/certificate";
import { PrintButton } from "@/features/fees/print-button";
import { ButtonLink, Card, Page, PageHeader } from "@/components/shared/ui";

export const instant = false;

export default async function EventCertificatePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();

  const cert = await getEventCertificate(user, id);
  if (!cert.eligible) {
    if (cert.reason === "not_found") notFound();
    return (
      <Page>
        <PageHeader
          title="E-Certificate not unlocked yet"
          subtitle={cert.reason === "evaluation_required" ? "Complete the required event evaluation first." : "Attendance is required to earn a certificate."}
          actions={<ButtonLink href={`/events/${id}`} variant="secondary">Back to event</ButtonLink>}
        />
        <Card>
          {cert.reason === "evaluation_required" && cert.evaluationId ? (
            <div className="flex flex-col items-start gap-3 text-sm">
              <p>You attended this event, and this event requires an evaluation before issuing your E-Certificate.</p>
              <ButtonLink href={`/evaluations/${cert.evaluationId}`} variant="primary">Open event evaluation</ButtonLink>
            </div>
          ) : (
            <p className="text-sm text-muted">Only attendees with a recorded Present or Late attendance can download this certificate.</p>
          )}
        </Card>
      </Page>
    );
  }

  return (
    <Page>
      <div className="print:hidden">
        <PageHeader
          title="Event E-Certificate"
          subtitle={`${cert.eventTitle} · ${cert.organizationName}`}
          actions={
            <>
              <PrintButton />
              <ButtonLink href={`/events/${cert.eventId}`} variant="secondary">Back to event</ButtonLink>
            </>
          }
        />
      </div>

      <article className="mx-auto w-full max-w-4xl rounded-3xl border-4 border-double border-primary/50 bg-white p-10 text-center text-gray-900 shadow-card print:max-w-none print:rounded-none print:border-primary print:shadow-none sm:p-14">
        <p className="text-xs font-semibold uppercase tracking-[0.28em] text-primary">
          {cert.organizationName}{cert.organizationAcronym ? ` (${cert.organizationAcronym})` : ""}
        </p>
        <h1 className="mt-4 font-serif text-3xl font-bold tracking-tight text-gray-900 sm:text-5xl">
          Certificate of Participation
        </h1>
        <p className="mt-6 text-sm uppercase tracking-[0.2em] text-gray-500">This certificate is proudly presented to</p>

        <p className="mt-5 border-b-2 border-primary/30 pb-3 text-3xl font-bold text-primary sm:text-4xl">
          {cert.recipientName}
        </p>
        {cert.studentNumber && (
          <p className="mt-2 font-mono text-xs tracking-wider text-gray-500">Student No. {cert.studentNumber}</p>
        )}

        <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-gray-700">
          for actively participating in <strong className="text-gray-900">{cert.eventTitle}</strong>,
          held on <strong className="text-gray-900">{formatDate(cert.startsAt)}</strong> at{" "}
          <strong className="text-gray-900">{cert.venue}</strong>.
        </p>

        <div className="mt-10 flex flex-wrap items-end justify-between gap-6 border-t border-gray-200 pt-6 text-left text-xs text-gray-500">
          <div>
            <p className="font-semibold uppercase tracking-wider text-gray-700">Issued via Tapasok</p>
            <p>Verified attendance on {formatDate(cert.attendedAt)}</p>
          </div>
          <div className="text-right">
            <p className="font-semibold uppercase tracking-wider text-gray-700">Certificate ID</p>
            <p className="font-mono text-gray-800">{cert.certificateCode}</p>
          </div>
        </div>
      </article>

      <p className="text-center text-xs text-muted print:hidden">
        Tip: Click <strong>Print</strong> above and choose <strong>Save as PDF</strong> (Landscape) to download your E-Certificate.{" "}
        <Link href={`/events/${cert.eventId}`} className="text-primary hover:underline">Return to event</Link>
      </p>
    </Page>
  );
}
