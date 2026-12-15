import { NextRequest, NextResponse } from 'next/server';
import { verifyPendingToken } from '@/lib/pending-token';
import { verifyRescheduleToken } from '@/lib/reschedule-token';
import { getProjectBySlugIncludingPaused } from '@/lib/db';
import { createBookingEvent, cancelBookingEvent } from '@/lib/google-calendar';
import {
  sendApprovalConfirmation,
  sendRejectionEmail,
  sendBookingNotificationToAdmin,
} from '@/lib/email';
import { sendSimpleMessage, hasTelegram, escapeMarkdown } from '@/lib/telegram';
import { esc } from '@/lib/escape.mjs';

function page(icon: string, heading: string, body: string) {
  return new NextResponse(
    `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${heading} — Chiibitsu Labs</title>
</head>
<body style="font-family:system-ui,sans-serif;background:#f9fafb;margin:0;padding:32px 16px;display:flex;align-items:center;justify-content:center;min-height:100vh;">
  <div style="max-width:480px;background:#fff;border-radius:16px;padding:40px 32px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
    <div style="font-size:52px;margin-bottom:16px;">${icon}</div>
    <h1 style="margin:0 0 12px;font-size:22px;font-weight:700;color:#111827;">${heading}</h1>
    <p style="margin:0;font-size:15px;color:#6b7280;line-height:1.6;">${body}</p>
    <p style="margin:28px 0 0;font-size:12px;color:#d1d5db;">Chiibitsu Labs · Booking System</p>
  </div>
</body>
</html>`,
    { status: 200, headers: { 'Content-Type': 'text/html' } },
  );
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const token = searchParams.get('token');
  const action = searchParams.get('action');

  if (!token || (action !== 'approve' && action !== 'reject')) {
    return page('⚠️', 'Invalid link', 'This link is missing required parameters.');
  }

  const payload = verifyPendingToken(token);
  if (!payload) {
    return page(
      '⏱️',
      'Link expired',
      'This approval link has expired (links are valid for 7 days) or is invalid. Check if the booking was already handled.',
    );
  }

  // Paused-inclusive, and no slug match to check: the slug comes from the
  // signed pending token itself. This is the step that actually creates the
  // event when Telegram is configured, so an active-only lookup here undid the
  // paused tolerance the page, availability and /api/book grant — Chii would
  // tap Approve and get "Project not found", leaving a paying client with a
  // request that is never answered and an old event never cancelled. For a seed
  // slug it was worse: it fell back to SEED_PROJECTS and would have created the
  // invite on the default calendar with seed copy instead of the real settings.
  const project = await getProjectBySlugIncludingPaused(payload.projectSlug);
  if (!project) {
    return page('❓', 'Project not found', 'Could not find the project for this booking.');
  }

  const booking = {
    projectName: project.name,
    projectSlug: project.slug,
    company: project.company,
    bookerName: payload.name,
    bookerEmail: payload.email,
    bookerPhone: payload.phone,
    bookerCompany: payload.bookerCompany,
    startISO: payload.startISO,
    endISO: payload.endISO,
    customFields: payload.customFields,
    calendarEventTitleTemplate: project.calendarEventTitleTemplate,
    projectDescription: project.description,
    locationType: project.locationType,
    projectFieldIds: project.customFields.map((f) => f.id),
  };

  if (action === 'reject') {
    await sendRejectionEmail(booking, project).catch(() => {});
    if (hasTelegram()) {
      await sendSimpleMessage(
        `❌ *Rejected* · ${escapeMarkdown(project.name)} · ${escapeMarkdown(payload.name)}\nRejection email sent to ${escapeMarkdown(payload.email)}`,
      ).catch(() => {});
    }
    return page(
      '❌',
      'Booking rejected',
      `You've declined the booking for <strong>${esc(payload.name)}</strong>. A rejection email has been sent to ${esc(payload.email)}.`,
    );
  }

  // Approve: create the Google Calendar event
  try {
    const { eventId, eventLink } = await createBookingEvent(booking, project.calendarId);

    // If this was a reschedule request, cancel the original event
    if (payload.rescheduleToken) {
      const reschedulePayload = verifyRescheduleToken(payload.rescheduleToken);
      if (reschedulePayload) {
        await cancelBookingEvent(reschedulePayload.eventId, reschedulePayload.calendarId).catch(
          (e) => console.error('Failed to cancel old event on approval:', e),
        );
      }
    }

    await Promise.allSettled([
      sendApprovalConfirmation(booking, project, eventId, project.calendarId),
      sendBookingNotificationToAdmin(booking, project, eventLink),
    ]);

    if (hasTelegram()) {
      const dateInfo = booking.startISO
        ? ` · ${new Date(booking.startISO).toLocaleDateString('en-PH', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })}`
        : '';
      await sendSimpleMessage(
        `✅ *Approved* · ${escapeMarkdown(project.name)} · ${escapeMarkdown(payload.name)}${dateInfo}\nConfirmation email sent to ${escapeMarkdown(payload.email)}`,
      ).catch(() => {});
    }

    return page(
      '✅',
      'Booking approved!',
      `The slot for <strong>${esc(payload.name)}</strong> is confirmed. A confirmation email has been sent to ${esc(payload.email)}.`,
    );
  } catch (err) {
    console.error('Approval booking error:', err);
    return page(
      '⚠️',
      'Something went wrong',
      'The booking could not be created. The slot may have already been taken. Please check your Google Calendar.',
    );
  }
}
