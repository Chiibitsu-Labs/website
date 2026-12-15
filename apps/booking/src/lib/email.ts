import { Resend } from 'resend';
import { format } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';
import { describeLocation, hiddenFieldsFor, stripAdminOnlyFields, type BookingDetails } from './google-calendar';
import type { Project } from '@/config/projects';
import { prettifyFieldKey } from './utils';
import { createRescheduleToken } from './reschedule-token';
import {
  formatLongDateInZone,
  formatTimeInZone,
  friendlyZoneName,
  zoneDescription,
  zonesDiffer,
} from './timezone';
import { esc, safeSubject, safeHref } from './escape.mjs';

const TIMEZONE = process.env.NEXT_PUBLIC_TIMEZONE ?? 'Asia/Manila';

function getResend() {
  return new Resend(process.env.RESEND_API_KEY);
}

// The email address alone makes inboxes show the local part ("booking") as the
// sender name. Give it a proper display name. If EMAIL_FROM already includes a
// "Name <email>" form, respect it; otherwise prepend EMAIL_FROM_NAME.
function fromField(): string {
  const email = process.env.EMAIL_FROM ?? 'booking@chiibitsu.com';
  if (email.includes('<')) return email;
  const name = process.env.EMAIL_FROM_NAME ?? 'Chiibitsu Labs';
  return `${name} <${email}>`;
}

function buildAddToCalendarUrl(booking: BookingDetails, projectName: string): string {
  const fmt = (iso: string) =>
    iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '').replace('Z', 'Z');
  const company = booking.customFields.company_name || booking.bookerCompany || booking.bookerName;
  const department = booking.customFields.department;
  const title = department
    ? `[${projectName}] ${company} - ${department}`
    : `[${projectName}] ${company}`;
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${fmt(booking.startISO)}/${fmt(booking.endISO)}`;
}

function formatDateTime(isoString: string) {
  const zoned = toZonedTime(new Date(isoString), TIMEZONE);
  return {
    date: format(zoned, 'EEEE, MMMM d, yyyy'),
    time: format(zoned, 'h:mm a'),
    full: format(zoned, 'EEEE, MMMM d, yyyy \'at\' h:mm a'),
  };
}

/**
 * Bookers abroad think in their own clock. We capture their timezone at booking
 * time, so echo the session back in it — otherwise a Manila-only time is a
 * twelve-hour trap for someone in Canada.
 */
function bookerLocalTimeBlock(booking: BookingDetails): string {
  const zone = booking.customFields?.booker_timezone;
  if (!zone) return '';
  try {
    const at = new Date(booking.startISO);
    if (!zonesDiffer(zone, TIMEZONE, at)) return '';
    const date = formatLongDateInZone(booking.startISO, zone);
    const start = formatTimeInZone(booking.startISO, zone);
    const end = formatTimeInZone(booking.endISO, zone);
    return `<p style="margin:12px 0 0;font-size:14px;color:#374151;"><strong>🌍 Your local time</strong><br>${esc(date)}<br>${esc(start)} – ${esc(end)} <span style="color:#6b7280;">${esc(zoneDescription(zone, at))}</span></p>`;
  } catch {
    return '';
  }
}

function buildRescheduleUrl(booking: BookingDetails, eventId: string, calendarId?: string): string {
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL ?? '';
  const token = createRescheduleToken({
    eventId,
    calendarId,
    projectSlug: booking.projectSlug,
    bookerName: booking.bookerName,
    bookerEmail: booking.bookerEmail,
    bookerPhone: booking.bookerPhone ?? '',
    bookerCompany: booking.bookerCompany ?? '',
    // The booker can decode this token from their own reschedule link.
    customFields: stripAdminOnlyFields(booking.customFields),
    originalStartISO: booking.startISO,
    originalEndISO: booking.endISO,
    // A flat 90 days assumed bookings are always near-term. The admin can now
    // book any future date by hand, so a session eight months out would have
    // handed the client a link that died months before their own reschedule
    // deadline. Never expire before the session itself.
    expiresAt: Math.max(
      Date.now() + 90 * 24 * 60 * 60 * 1000,
      new Date(booking.startISO).getTime() + 24 * 60 * 60 * 1000,
    ),
  });
  return `${baseUrl}/${encodeURIComponent(booking.projectSlug)}?reschedule=${encodeURIComponent(token)}`;
}

export async function sendBookingConfirmationToBooker(
  booking: BookingDetails,
  project: Project,
  eventId: string,
  calendarId?: string,
) {
  const resend = getResend();
  const addToCalUrl = buildAddToCalendarUrl(booking, project.name);
  const rescheduleUrl = buildRescheduleUrl(booking, eventId, calendarId);
  const from = formatDateTime(booking.startISO);
  const to = formatDateTime(booking.endISO);

  const customFieldsHtml = Object.entries(booking.customFields)
    // booker_timezone is surfaced as the "Your local time" block; admin_note
    // is internal. Neither belongs in the client's copy.
    .filter(([k, v]) => v && !hiddenFieldsFor(booking.projectFieldIds).has(k))
    .map(([k, v]) => `<tr><td style="padding:4px 8px;color:#6b7280;font-size:14px;">${esc(prettifyFieldKey(k))}</td><td style="padding:4px 8px;font-size:14px;">${esc(v)}</td></tr>`)
    .join('');

  await resend.emails.send({
    from: fromField(),
    to: booking.bookerEmail,
    subject: safeSubject(`Booking confirmed: ${project.name}`),
    html: `
<!DOCTYPE html>
<html>
<body style="font-family:system-ui,sans-serif;background:#f9fafb;margin:0;padding:32px 16px;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
    <div style="background:linear-gradient(135deg,#4f46e5,#7c3aed);padding:32px;text-align:center;">
      <p style="margin:0;color:rgba(255,255,255,0.8);font-size:13px;letter-spacing:0.05em;text-transform:uppercase;">Chiibitsu Labs</p>
      <h1 style="margin:8px 0 0;color:#fff;font-size:24px;font-weight:700;">You're booked! ✓</h1>
    </div>
    <div style="padding:32px;">
      <h2 style="margin:0 0 4px;font-size:18px;font-weight:600;color:#111827;">${esc(project.name)}</h2>
      <p style="margin:0 0 24px;color:#6b7280;font-size:14px;">${esc(project.company)}</p>

      <div style="background:#f3f4f6;border-radius:12px;padding:20px;margin-bottom:24px;">
        <p style="margin:0 0 8px;font-size:14px;color:#374151;"><strong>📅 Date</strong><br>${from.date}</p>
        <p style="margin:0;font-size:14px;color:#374151;"><strong>🕐 Time</strong><br>${from.time} – ${to.time} <span style="color:#6b7280;">(${friendlyZoneName(TIMEZONE)} time)</span></p>
        ${bookerLocalTimeBlock(booking)}
        <p style="margin:12px 0 0;font-size:14px;color:#374151;">${describeLocation(booking)}</p>
      </div>

      <p style="margin:0 0 8px;font-size:14px;font-weight:600;color:#111827;">Your details</p>
      <table style="width:100%;border-collapse:collapse;margin-bottom:24px;">
        <tr><td style="padding:4px 8px;color:#6b7280;font-size:14px;">Name</td><td style="padding:4px 8px;font-size:14px;">${esc(booking.bookerName)}</td></tr>
        <tr><td style="padding:4px 8px;color:#6b7280;font-size:14px;">Email</td><td style="padding:4px 8px;font-size:14px;">${esc(booking.bookerEmail)}</td></tr>
        ${booking.bookerPhone ? `<tr><td style="padding:4px 8px;color:#6b7280;font-size:14px;">Phone</td><td style="padding:4px 8px;font-size:14px;">${esc(booking.bookerPhone)}</td></tr>` : ''}
        ${booking.bookerCompany ? `<tr><td style="padding:4px 8px;color:#6b7280;font-size:14px;">Company</td><td style="padding:4px 8px;font-size:14px;">${esc(booking.bookerCompany)}</td></tr>` : ''}
        ${customFieldsHtml}
      </table>

      <a href="${esc(addToCalUrl)}" style="display:inline-block;padding:12px 24px;background:#4f46e5;color:#fff;border-radius:8px;text-decoration:none;font-size:14px;font-weight:600;">Add to Google Calendar</a>

      <p style="margin:20px 0 4px;font-size:13px;color:#6b7280;">Need to change your time? <a href="${esc(rescheduleUrl)}" style="color:#4f46e5;font-weight:600;">Reschedule →</a></p>
      <p style="margin:0;font-size:13px;color:#9ca3af;">To cancel, just reply to this email.</p>
    </div>
  </div>
</body>
</html>
    `,
  });
}

export async function sendPendingBookingToBooker(
  booking: BookingDetails,
  project: Project,
) {
  const resend = getResend();
  const from = formatDateTime(booking.startISO);
  const to = formatDateTime(booking.endISO);

  await resend.emails.send({
    from: fromField(),
    to: booking.bookerEmail,
    subject: safeSubject(`Booking request received: ${project.name}`),
    html: `
<!DOCTYPE html>
<html>
<body style="font-family:system-ui,sans-serif;background:#f9fafb;margin:0;padding:32px 16px;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
    <div style="background:linear-gradient(135deg,#4f46e5,#7c3aed);padding:32px;text-align:center;">
      <p style="margin:0;color:rgba(255,255,255,0.8);font-size:13px;letter-spacing:0.05em;text-transform:uppercase;">Chiibitsu Labs</p>
      <h1 style="margin:8px 0 0;color:#fff;font-size:24px;font-weight:700;">Request received ⏳</h1>
    </div>
    <div style="padding:32px;">
      <h2 style="margin:0 0 4px;font-size:18px;font-weight:600;color:#111827;">${esc(project.name)}</h2>
      <p style="margin:0 0 24px;color:#6b7280;font-size:14px;">${esc(project.company)}</p>
      <div style="background:#f3f4f6;border-radius:12px;padding:20px;margin-bottom:24px;">
        <p style="margin:0 0 8px;font-size:14px;color:#374151;"><strong>📅 Date</strong><br>${from.date}</p>
        <p style="margin:0;font-size:14px;color:#374151;"><strong>🕐 Time</strong><br>${from.time} – ${to.time} <span style="color:#6b7280;">(${friendlyZoneName(TIMEZONE)} time)</span></p>
        ${bookerLocalTimeBlock(booking)}
        <p style="margin:12px 0 0;font-size:14px;color:#374151;">${describeLocation(booking)}</p>
      </div>
      <p style="font-size:14px;color:#374151;">Hi <strong>${esc(booking.bookerName)}</strong>,</p>
      <p style="font-size:14px;color:#374151;">Your booking request has been received and is being reviewed by Chiibitsu Labs.</p>
      <p style="font-size:14px;color:#374151;">You'll hear back within <strong>24 hours</strong>. If confirmed, you'll get a full confirmation email with a calendar invite.</p>
      <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;">Questions? Reply to this email.</p>
    </div>
  </div>
</body>
</html>`,
  });
}

export async function sendApprovalConfirmation(
  booking: BookingDetails,
  project: Project,
  eventId: string,
  calendarId?: string,
) {
  const resend = getResend();
  const addToCalUrl = buildAddToCalendarUrl(booking, project.name);
  const rescheduleUrl = buildRescheduleUrl(booking, eventId, calendarId);
  const from = formatDateTime(booking.startISO);
  const to = formatDateTime(booking.endISO);

  await resend.emails.send({
    from: fromField(),
    to: booking.bookerEmail,
    subject: safeSubject(`Booking confirmed: ${project.name}`),
    html: `
<!DOCTYPE html>
<html>
<body style="font-family:system-ui,sans-serif;background:#f9fafb;margin:0;padding:32px 16px;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
    <div style="background:linear-gradient(135deg,#16a34a,#15803d);padding:32px;text-align:center;">
      <p style="margin:0;color:rgba(255,255,255,0.8);font-size:13px;letter-spacing:0.05em;text-transform:uppercase;">Chiibitsu Labs</p>
      <h1 style="margin:8px 0 0;color:#fff;font-size:24px;font-weight:700;">You're confirmed! ✓</h1>
    </div>
    <div style="padding:32px;">
      <h2 style="margin:0 0 4px;font-size:18px;font-weight:600;color:#111827;">${esc(project.name)}</h2>
      <p style="margin:0 0 24px;color:#6b7280;font-size:14px;">${esc(project.company)}</p>
      <div style="background:#f3f4f6;border-radius:12px;padding:20px;margin-bottom:24px;">
        <p style="margin:0 0 8px;font-size:14px;color:#374151;"><strong>📅 Date</strong><br>${from.date}</p>
        <p style="margin:0;font-size:14px;color:#374151;"><strong>🕐 Time</strong><br>${from.time} – ${to.time} <span style="color:#6b7280;">(${friendlyZoneName(TIMEZONE)} time)</span></p>
        ${bookerLocalTimeBlock(booking)}
        <p style="margin:12px 0 0;font-size:14px;color:#374151;">${describeLocation(booking)}</p>
      </div>
      <p style="font-size:14px;color:#374151;">Great news, <strong>${esc(booking.bookerName)}</strong>! Your booking has been confirmed by Chiibitsu Labs.</p>
      <a href="${esc(addToCalUrl)}" style="display:inline-block;margin-top:8px;padding:12px 24px;background:#16a34a;color:#fff;border-radius:8px;text-decoration:none;font-size:14px;font-weight:600;">Add to Google Calendar</a>
      <p style="margin:20px 0 4px;font-size:13px;color:#6b7280;">Need to change your time? <a href="${esc(rescheduleUrl)}" style="color:#16a34a;font-weight:600;">Reschedule →</a></p>
      <p style="margin:0;font-size:13px;color:#9ca3af;">To cancel, just reply to this email.</p>
    </div>
  </div>
</body>
</html>`,
  });
}

// Deliberately omits describeLocation(): this mail declines the booking, and a
// "we'll send the joining link" line would read as a confirmation.
export async function sendRejectionEmail(
  booking: BookingDetails,
  project: Project,
) {
  const resend = getResend();
  const from = formatDateTime(booking.startISO);
  const to = formatDateTime(booking.endISO);

  await resend.emails.send({
    from: fromField(),
    to: booking.bookerEmail,
    subject: safeSubject(`Re: Your booking request — ${project.name}`),
    html: `
<!DOCTYPE html>
<html>
<body style="font-family:system-ui,sans-serif;background:#f9fafb;margin:0;padding:32px 16px;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
    <div style="background:#6b7280;padding:32px;text-align:center;">
      <p style="margin:0;color:rgba(255,255,255,0.8);font-size:13px;letter-spacing:0.05em;text-transform:uppercase;">Chiibitsu Labs</p>
      <h1 style="margin:8px 0 0;color:#fff;font-size:24px;font-weight:700;">Booking not confirmed</h1>
    </div>
    <div style="padding:32px;">
      <h2 style="margin:0 0 4px;font-size:18px;font-weight:600;color:#111827;">${esc(project.name)}</h2>
      <p style="margin:0 0 24px;color:#6b7280;font-size:14px;">${esc(project.company)}</p>
      <div style="background:#f3f4f6;border-radius:12px;padding:20px;margin-bottom:24px;">
        <p style="margin:0 0 8px;font-size:14px;color:#374151;"><strong>📅 Date requested</strong><br>${from.date}</p>
        <p style="margin:0;font-size:14px;color:#374151;"><strong>🕐 Time</strong><br>${from.time} – ${to.time} <span style="color:#6b7280;">(${friendlyZoneName(TIMEZONE)} time)</span></p>
        ${bookerLocalTimeBlock(booking)}
      </div>
      <p style="font-size:14px;color:#374151;">Hi <strong>${esc(booking.bookerName)}</strong>,</p>
      <p style="font-size:14px;color:#374151;">Unfortunately we're unable to confirm this booking. You're welcome to pick a different date — we'd love to find a time that works!</p>
      <p style="font-size:14px;"><a href="${esc(process.env.NEXT_PUBLIC_BASE_URL ?? '')}/${encodeURIComponent(project.slug)}" style="color:#4f46e5;">Book another date →</a></p>
      <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;">Questions? Just reply to this email.</p>
    </div>
  </div>
</body>
</html>`,
  });
}

export async function sendBookingNotificationToAdmin(
  booking: BookingDetails,
  project: Project,
  eventLink: string,
) {
  const resend = getResend();
  const adminEmail = process.env.ADMIN_EMAIL ?? 'chii@chiibitsu.com';
  const from = formatDateTime(booking.startISO);
  const to = formatDateTime(booking.endISO);

  const customFieldsText = Object.entries(booking.customFields)
    .filter(([, v]) => v)
    .map(([k, v]) => `• ${esc(prettifyFieldKey(k))}: ${esc(v)}`)
    .join('\n');

  await resend.emails.send({
    from: fromField(),
    to: adminEmail,
    subject: safeSubject(`New booking: ${project.name} — ${booking.bookerName}`),
    html: `
<!DOCTYPE html>
<html>
<body style="font-family:system-ui,sans-serif;background:#f9fafb;margin:0;padding:32px 16px;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
    <div style="background:#111827;padding:24px 32px;">
      <p style="margin:0;color:#9ca3af;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;">New Booking Alert</p>
      <h1 style="margin:4px 0 0;color:#fff;font-size:20px;font-weight:700;">${esc(booking.bookerName)}</h1>
      <p style="margin:2px 0 0;color:#6b7280;font-size:14px;">${esc(booking.bookerEmail)}</p>
    </div>
    <div style="padding:32px;">
      <p style="margin:0 0 4px;font-size:15px;font-weight:600;color:#111827;">${esc(project.name)}</p>
      <p style="margin:0 0 20px;color:#6b7280;font-size:13px;">${esc(project.company)}</p>

      <div style="background:#f3f4f6;border-radius:10px;padding:16px;margin-bottom:20px;">
        <p style="margin:0;font-size:14px;color:#374151;">${from.date}<br><strong>${from.time} – ${to.time}</strong></p>
      </div>

      ${booking.bookerPhone ? `<p style="margin:0 0 4px;font-size:14px;color:#374151;">📱 ${esc(booking.bookerPhone)}</p>` : ''}
      ${booking.bookerCompany ? `<p style="margin:0 0 4px;font-size:14px;color:#374151;">🏢 ${esc(booking.bookerCompany)}</p>` : ''}
      ${customFieldsText ? `<pre style="margin:16px 0 0;font-size:13px;color:#374151;background:#f9fafb;padding:12px;border-radius:8px;white-space:pre-wrap;">${customFieldsText}</pre>` : ''}

      ${safeHref(eventLink) ? `<a href="${esc(safeHref(eventLink))}" style="display:inline-block;margin-top:20px;padding:10px 20px;background:#111827;color:#fff;border-radius:8px;text-decoration:none;font-size:13px;font-weight:600;">View in Google Calendar →</a>` : ''}
    </div>
  </div>
</body>
</html>
    `,
  });
}

// Fallback when Telegram could not deliver an approval request: the approval
// links exist only in the message, so without this the booking is lost.
export async function sendApprovalFallbackToAdmin({
  bookerName,
  bookerEmail,
  projectName,
  dateLabel,
  timeLabel,
  customFields,
  baseUrl,
  bookingToken,
}: {
  bookerName: string;
  bookerEmail: string;
  projectName: string;
  dateLabel: string;
  timeLabel: string;
  customFields: Record<string, string>;
  baseUrl: string;
  bookingToken: string;
}) {
  const resend = getResend();
  const adminEmail = process.env.ADMIN_EMAIL ?? 'chii@chiibitsu.com';
  const link = (action: 'approve' | 'reject') =>
    `${baseUrl}/api/booking-approval?token=${encodeURIComponent(bookingToken)}&action=${action}`;
  const fields = Object.entries(customFields)
    .filter(([, v]) => v)
    .map(([k, v]) => `• ${esc(k)}: ${esc(v)}`)
    .join('\n');

  await resend.emails.send({
    from: fromField(),
    to: adminEmail,
    subject: safeSubject(`Approval needed (Telegram failed): ${projectName} — ${bookerName}`),
    html: `
<div style="font-family:system-ui,sans-serif;max-width:520px;">
  <p>Telegram could not deliver this approval request.</p>
  <p><strong>${esc(projectName)}</strong><br>${esc(dateLabel)}, ${esc(timeLabel)}<br>${esc(bookerName)} · ${esc(bookerEmail)}</p>
  ${fields ? `<pre style="white-space:pre-wrap;">${fields}</pre>` : ''}
  <p><a href="${esc(link('approve'))}">✅ Approve</a> &nbsp; <a href="${esc(link('reject'))}">❌ Reject</a></p>
</div>`,
  });
}
