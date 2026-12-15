import { NextRequest, NextResponse } from 'next/server';
import { resolveProjectForSlug, rescheduleTokenMatchesProject } from '@/lib/db';
import { createBookingEvent, getAvailableSlots, cancelBookingEvent } from '@/lib/google-calendar';
import {
  sendBookingConfirmationToBooker,
  sendBookingNotificationToAdmin,
  sendPendingBookingToBooker,
  sendApprovalFallbackToAdmin,
} from '@/lib/email';
import { createPendingToken } from '@/lib/pending-token';
import { verifyRescheduleToken, rescheduleDurationMinutes } from '@/lib/reschedule-token';
import { sendApprovalRequest, hasTelegram } from '@/lib/telegram';
import {
  ADMIN_LOCATION_KEY,
  BOOKER_LOCATION_KEY,
  LOCATION_CHOICES,
  isLocationChoice,
} from '@/lib/location';
import { prettifyFieldKey } from '@/lib/utils';
import { format, addDays, isBefore } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';

const TIMEZONE = process.env.NEXT_PUBLIC_TIMEZONE ?? 'Asia/Manila';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      slug,
      startISO,
      endISO,
      name,
      email,
      phone,
      company,
      customFields = {},
      rescheduleToken,
    } = body;

    // Validate reschedule token if provided
    let reschedulePayload = null;
    if (rescheduleToken) {
      reschedulePayload = verifyRescheduleToken(rescheduleToken);
      if (!reschedulePayload) {
        return NextResponse.json({ error: 'Invalid or expired reschedule link.' }, { status: 400 });
      }
      // The token must name the project being booked. Otherwise a token for one
      // project would authorise a booking on any other — including a paused one
      // via the branch below — and, worse, cancel the unrelated event this
      // token does point at once the new booking is confirmed.
      if (!rescheduleTokenMatchesProject(reschedulePayload, slug)) {
        return NextResponse.json(
          { error: 'That reschedule link is for a different session.' },
          { status: 400 },
        );
      }
      // Enforce 1-week-before rule
      if (!isBefore(addDays(new Date(), 7), new Date(reschedulePayload.originalStartISO))) {
        return NextResponse.json(
          { error: 'Reschedule window has closed. Bookings can only be rescheduled more than 7 days before the session.' },
          { status: 400 },
        );
      }
    }

    if (!slug || !startISO || !endISO || !name || !email) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    // A valid reschedule token for THIS project is proof the person was already
    // booked on it, so a pause must not strand them mid-reschedule.
    const project = await resolveProjectForSlug(slug, reschedulePayload);
    if (!project) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }

    // BookingFlow requires this choice, but client-side validation is not a
    // guarantee — and the admin route already enforces it, so accepting it here
    // would let the same input land as "format to be confirmed" via one path
    // and be rejected by the other.
    const projectFieldIds = project.customFields.map((f) => f.id);
    const locationIsReserved = !projectFieldIds.includes(BOOKER_LOCATION_KEY);

    if (locationIsReserved && customFields.location_choice && !isLocationChoice(customFields.location_choice)) {
      return NextResponse.json(
        { error: `Location must be one of: ${LOCATION_CHOICES.join(', ')}.` },
        { status: 400 },
      );
    }

    if (locationIsReserved && project.locationType === 'either' && !customFields.location_choice) {
      return NextResponse.json(
        { error: 'Please choose whether you would like to meet online or face to face.' },
        { status: 400 },
      );
    }

    /**
     * The location decides client-facing copy ("we'll send the joining link"
     * vs "we'll confirm the venue"), so provenance matters: a value is only
     * trustworthy when WE recorded it, and what it means depends on who did.
     *
     * The admin's override is never client input. Drop whatever was posted
     * under that key and restore it from the reschedule token, which is
     * HMAC-signed by us — so an admin's deliberate override (an online client
     * on a face-to-face project) survives the client rescheduling.
     *
     * The booker's own answer is accepted only on an 'either' project, where
     * the form actually asked. Elsewhere the picker never rendered, so a value
     * under that key is spoofed or a stale prefill. It is deliberately NOT
     * carried over from the token: an answer given while the project offered
     * both modes is stale once it is fixed to one, and reviving it would
     * promise a face-to-face session on an online-only project.
     */
    // Unconditionally ours: only the admin panel writes this key, so a project
    // field sharing the id is a naming collision, not a booker answer. Guarding
    // on projectFieldIds here would leave the override stored but unreadable —
    // never restored, and dropped from the prefill — so the rebooked session
    // reverted to the project default.
    const adminOverride = reschedulePayload?.customFields?.[ADMIN_LOCATION_KEY];
    delete customFields[ADMIN_LOCATION_KEY];
    // Also admin-only, and never booker input: the admin panel and Telegram
    // label it as the admin's own note, so a posted value would read as one.
    delete customFields.admin_note;
    // Restored only where the booker was NOT asked. Where they were, the form
    // just required them to choose, and an override carried forward would
    // overrule the answer they gave seconds ago — and since each new token
    // re-carries it, no later reschedule could escape either, leaving the
    // picker permanently cosmetic for that booking.
    //
    // 'either' alone is not the test. The picker only renders when the key is
    // ALSO ours: an 'either' project that defines its own `location_choice`
    // field never shows it, and describeLocation ignores that field as a
    // location — so dropping the override there would leave nothing at all
    // deciding the format, and a settled in-person arrangement would silently
    // become "format to be confirmed" on the client's rebooked invite.
    const bookerWasAsked = locationIsReserved && project.locationType === 'either';
    if (!bookerWasAsked && isLocationChoice(adminOverride)) {
      customFields[ADMIN_LOCATION_KEY] = adminOverride;
    }
    if (locationIsReserved && project.locationType !== 'either') {
      delete customFields[BOOKER_LOCATION_KEY];
    }

    // Verify slot exists and isn't blocked by an existing Google Calendar event
    const dateStr = startISO.slice(0, 10);
    // A rescheduled session keeps the length it was booked with.
    const slots = await getAvailableSlots(project, dateStr, rescheduleDurationMinutes(reschedulePayload));
    const slot = slots.find((s) => s.startISO === startISO);

    if (!slot) {
      return NextResponse.json({ error: 'Slot not found' }, { status: 400 });
    }

    if (!slot.available) {
      return NextResponse.json(
        { error: 'This slot is no longer available. Please choose another time.' },
        { status: 409 },
      );
    }

    // The end time comes from the slot we just verified, never from the client:
    // a posted endISO could stretch or shrink the session past what was offered.
    const finalEndISO = slot.endISO;

    const booking = {
      projectName: project.name,
      projectSlug: project.slug,
      company: project.company,
      bookerName: name,
      bookerEmail: email,
      bookerPhone: phone ?? '',
      bookerCompany: company ?? '',
      startISO,
      endISO: finalEndISO,
      customFields,
      calendarEventTitleTemplate: project.calendarEventTitleTemplate,
      projectDescription: project.description,
      locationType: project.locationType,
      projectFieldIds,
    };

    // ── Pending approval via Telegram ─────────────────────────────────────────
    // When Telegram is configured, ALL bookings need Chii's approval before
    // the Google Calendar event is created. The slot stays open while pending.
    if (hasTelegram()) {
      const token = createPendingToken({
        projectSlug: slug,
        name,
        email,
        phone: phone ?? '',
        bookerCompany: company ?? '',
        startISO,
        endISO: finalEndISO,
        customFields,
        expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        rescheduleToken: rescheduleToken ?? undefined,
      });

      const zonedStart = toZonedTime(new Date(startISO), TIMEZONE);
      const zonedEnd = toZonedTime(new Date(finalEndISO), TIMEZONE);
      const baseUrl = process.env.NEXT_PUBLIC_BASE_URL ?? '';

      const originalDateLabel = reschedulePayload
        ? format(toZonedTime(new Date(reschedulePayload.originalStartISO), TIMEZONE), 'EEE, MMM d, yyyy h:mm a')
        : undefined;

      // Show field labels, not internal ids (ids like field_123 break Markdown).
      // Ids with no project label (our reserved keys, e.g. booker_timezone) are
      // prettified instead, so they read cleanly in Telegram and the fallback email.
      const labeledFields = Object.fromEntries(
        Object.entries(customFields as Record<string, string>).map(([id, v]) => [
          project.customFields.find((f) => f.id === id)?.label.trim() ?? prettifyFieldKey(id),
          v,
        ]),
      );
      const dateLabel = format(zonedStart, 'EEE, MMM d, yyyy');
      const timeLabel = format(zonedStart, 'h:mm a');

      const delivered = await sendApprovalRequest({
        bookingToken: token,
        bookerName: name,
        bookerEmail: email,
        bookerPhone: phone,
        bookerCompany: company,
        projectName: project.name,
        dateLabel,
        timeLabel,
        endLabel: format(zonedEnd, 'h:mm a'),
        customFields: labeledFields,
        baseUrl,
        isReschedule: !!reschedulePayload,
        originalDateLabel,
      });

      if (!delivered) {
        await sendApprovalFallbackToAdmin({
          bookerName: name,
          bookerEmail: email,
          projectName: project.name,
          dateLabel,
          timeLabel,
          customFields: labeledFields,
          baseUrl,
          bookingToken: token,
        }).catch((e) => console.error('Approval fallback email failed:', e));
      }

      await sendPendingBookingToBooker(booking, project).catch(() => {});

      return NextResponse.json({
        success: true,
        pendingApproval: true,
        message: "Your booking request has been received. We'll confirm by email within 24 hours.",
      });
    }
    // ── End pending approval ──────────────────────────────────────────────────

    // Fallback: auto-confirm if Telegram is not configured
    const { eventId, eventLink } = await createBookingEvent(booking, project.calendarId);

    // If rescheduling, cancel the old event
    if (reschedulePayload) {
      await cancelBookingEvent(reschedulePayload.eventId, reschedulePayload.calendarId).catch(
        (e) => console.error('Failed to cancel old event during reschedule:', e),
      );
    }

    await Promise.allSettled([
      sendBookingConfirmationToBooker(booking, project, eventId, project.calendarId),
      sendBookingNotificationToAdmin(booking, project, eventLink),
    ]);

    return NextResponse.json({
      success: true,
      eventLink,
      booking: {
        projectName: project.name,
        company: project.company,
        name,
        email,
        startISO,
        endISO: finalEndISO,
      },
    });
  } catch (err) {
    console.error('Booking error:', err);
    return NextResponse.json({ error: 'Booking failed. Please try again.' }, { status: 500 });
  }
}
