import crypto from 'crypto';

export interface RescheduleTokenPayload {
  eventId: string;
  calendarId?: string;
  projectSlug: string;
  bookerName: string;
  bookerEmail: string;
  bookerPhone: string;
  bookerCompany: string;
  customFields: Record<string, string>;
  originalStartISO: string;
  originalEndISO: string;
  expiresAt: number;
}

function secret(): string {
  // Dedicated secret preferred; ADMIN_PASSWORD fallback keeps tokens issued
  // before BOOKING_TOKEN_SECRET existed verifiable. Never a hardcoded default —
  // that would let anyone forge reschedule links.
  const s = process.env.BOOKING_TOKEN_SECRET ?? process.env.ADMIN_PASSWORD;
  if (!s) throw new Error('BOOKING_TOKEN_SECRET (or ADMIN_PASSWORD) must be set');
  return s;
}

export function createRescheduleToken(payload: RescheduleTokenPayload): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyRescheduleToken(token: string): RescheduleTokenPayload | null {
  const dot = token.lastIndexOf('.');
  if (dot === -1) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret()).update(data).digest('base64url');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  const payload: RescheduleTokenPayload = JSON.parse(
    Buffer.from(data, 'base64url').toString(),
  );
  if (Date.now() > payload.expiresAt) return null;
  return payload;
}

/**
 * Length of the session being rescheduled, in minutes. An admin can book a
 * custom length (120 minutes on a 60-minute project); moving the time must not
 * silently change it. Undefined when the token carries nothing usable, so the
 * caller falls back to the project's own length.
 */
export function rescheduleDurationMinutes(payload: RescheduleTokenPayload | null): number | undefined {
  if (!payload) return undefined;
  const ms = new Date(payload.originalEndISO).getTime() - new Date(payload.originalStartISO).getTime();
  const minutes = Math.round(ms / 60000);
  return Number.isFinite(minutes) && minutes >= 5 && minutes <= 24 * 60 ? minutes : undefined;
}
