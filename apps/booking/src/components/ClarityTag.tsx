'use client';

import { useEffect, useState } from 'react';
import Script from 'next/script';
import { usePathname } from 'next/navigation';

// Microsoft Clarity project for book.chiibitsu.com (session recordings and
// heatmaps). Loaded after the page is interactive so it never delays the
// calendar or the booking form.
const CLARITY_PROJECT_ID = 'z0kcrqus8a';

/**
 * Clarity on the front page only (the list of sessions), so we still see how
 * people arrive and which session they pick. It is deliberately NOT loaded
 * anywhere else:
 *
 * - /[slug] booking pages show the booking form and confirmation, and a page
 *   opened from a reschedule link carries its token in the URL
 *   (`?reschedule=…`). The token is signed, not encrypted, so it holds the
 *   client's name, email and phone in readable form, and it is also what lets
 *   them change the booking. Clarity records page URLs.
 * - /admin shows every client's name, email, phone and the admin's private
 *   notes.
 *
 * Clarity can't be switched off once it has started in a tab, so the rule is
 * that it never shares a page load with those pages: the links that leave the
 * front page (ProjectCard, and "All sessions" on the booking page) are plain
 * links, i.e. full page loads. Keep them that way; turning them into client-side
 * <Link>s would let Clarity follow the visitor into a booking page, or back to
 * a reschedule URL with the Back button.
 *
 * Leaving a booking page must also not leak its URL as the referrer: those
 * links carry referrerPolicy="no-referrer", and ClarityTag checks the referrer
 * too.
 *
 * The check runs after mount, not during render, so the server and the first
 * client render agree and the page needs no Suspense boundary.
 */
export function ClarityTag() {
  const pathname = usePathname();
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    // Also refuse if we were reached FROM a reschedule URL: a same-origin
    // navigation sends the full previous URL as document.referrer, and Clarity
    // collects it. The links out of booking pages send no referrer, so this is
    // the backstop if one is ever added without it.
    const cameFromReschedule = document.referrer.includes('reschedule=');
    setAllowed(pathname === '/' && !params.has('reschedule') && !cameFromReschedule);
  }, [pathname]);

  if (!allowed) return null;

  return (
    <Script id="microsoft-clarity" strategy="afterInteractive">
      {`(function(c,l,a,r,i,t,y){
        c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};
        t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;
        y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);
      })(window, document, "clarity", "script", "${CLARITY_PROJECT_ID}");`}
    </Script>
  );
}
