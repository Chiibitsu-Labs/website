import { NextRequest, NextResponse } from 'next/server';
import { resolveProjectForSlug } from '@/lib/db';
import { getAvailableSlots, getFullyBookedDates } from '@/lib/google-calendar';
import { verifyRescheduleToken, rescheduleDurationMinutes } from '@/lib/reschedule-token';
import { parseISO, isValid, isBefore, startOfDay, addWeeks } from 'date-fns';

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const slug = searchParams.get('slug');
  const date = searchParams.get('date');
  const rescheduleToken = searchParams.get('reschedule');
  const month = searchParams.get('month');

  if (!slug || (!date && !month)) {
    return NextResponse.json({ error: 'Missing slug or date' }, { status: 400 });
  }

  // The page and /api/book already let a valid token holder through to a paused
  // project; this endpoint feeds the picker between them, so leaving it
  // active-only made the reschedule page load and then show "No slots
  // available" on every date — visibly working, actually a dead end.
  const payload = rescheduleToken ? verifyRescheduleToken(rescheduleToken) : null;
  const project = await resolveProjectForSlug(slug, payload);
  // A rescheduled session keeps the length it was booked with.
  const durationMinutes = rescheduleDurationMinutes(payload);
  if (!project) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }

  // Month mode: which days have no open slot left (for greying out the calendar)
  if (month) {
    if (!/^\d{4}-\d{2}$/.test(month) || !isValid(parseISO(`${month}-01`))) {
      return NextResponse.json({ error: 'Invalid month' }, { status: 400 });
    }
    try {
      const unavailableDates = await getFullyBookedDates(project, month, durationMinutes);
      return NextResponse.json({ unavailableDates });
    } catch (err) {
      console.error('Month availability error:', err);
      return NextResponse.json({ unavailableDates: [] });
    }
  }

  if (!date) {
    return NextResponse.json({ error: 'Missing slug or date' }, { status: 400 });
  }

  const parsedDate = parseISO(date);
  if (!isValid(parsedDate)) {
    return NextResponse.json({ error: 'Invalid date' }, { status: 400 });
  }

  const today = startOfDay(new Date());
  const maxDate = addWeeks(today, project.bookingWindowWeeks);

  if (isBefore(parsedDate, today)) {
    return NextResponse.json({ slots: [] });
  }

  if (isBefore(maxDate, parsedDate)) {
    return NextResponse.json({ slots: [] });
  }

  try {
    const slots = await getAvailableSlots(project, date, durationMinutes);
    return NextResponse.json({ slots });
  } catch (err) {
    console.error('Availability error:', err);
    return NextResponse.json({ error: 'Failed to fetch availability' }, { status: 500 });
  }
}
