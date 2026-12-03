/**
 * What each check-in flag means, in words anyone at the school understands
 * (owner request 2026-12-03: "Location precision looks made up" was not
 * understandable). One place for the office pages: the short title, what it
 * means, when it is usually harmless, what to do, and whether someone should
 * have a look (`look`) or it is only for information.
 */
export interface FlagInfo {
  title: string;
  means: string;
  harmless: string | null;
  todo: string;
  look: boolean;
}

export const FLAG_INFO: Record<string, FlagInfo> = {
  suspicious_accuracy: {
    title: 'The location looked unusual',
    means: 'The phone gave the same precision every time (or 0 m). Real GPS changes a little each time, so this can be a sign of a fake-location app.',
    harmless: 'Phones indoors often find themselves by Wi-Fi instead of GPS, and some of them repeat the same number.',
    todo: 'Were they at school? A first time is usually harmless. If it keeps happening, ask them to turn on Precise Location for the browser.',
    look: true,
  },
  no_jitter: {
    title: 'The location did not move at all',
    means: 'The readings landed on exactly the same spot. A real phone moves by a metre or two even in a hand.',
    harmless: 'A phone lying still on a desk can do this now and then.',
    todo: 'Together with "the location looked unusual" it points more strongly to a fake-location app: ask them.',
    look: true,
  },
  stale_fix: {
    title: 'The location was a few minutes old',
    means: 'The phone reused a location from earlier instead of measuring a fresh one, so it may not show where they were at that moment.',
    harmless: 'A slow phone or weak signal can do this.',
    todo: 'Ask them to check in with location turned on, outdoors or near a window.',
    look: true,
  },
  impossible_travel: {
    title: 'Too far, too fast',
    means: 'This check-in is far from their last one, too far to travel in that time.',
    harmless: null,
    todo: 'Ask them. Someone else may have used their phone or account.',
    look: true,
  },
  twin_punch: {
    title: 'Same place and time as a colleague',
    means: 'Two people checked in from exactly the same spot within seconds. One phone may have checked in for two people.',
    harmless: 'Two colleagues arriving together and checking in side by side.',
    todo: 'Ask both people. Each person should check in on their own phone.',
    look: true,
  },
  weak_location: {
    title: 'Rough location, on school Wi-Fi',
    means: 'The phone only knew its place roughly (several hundred metres), but it was on the school Wi-Fi, so it was accepted.',
    harmless: 'Common indoors with mobile data off.',
    todo: 'Confirm they were at school if you are not sure.',
    look: true,
  },
  clock_skew: {
    title: "The phone's clock is wrong",
    means: "The phone's time is more than 5 minutes off. The school clock was used, so the time saved is right.",
    harmless: 'Always harmless for attendance.',
    todo: 'Nothing to decide. Ask them to set the phone to automatic time.',
    look: false,
  },
  non_school_day: {
    title: 'Came on a day off',
    means: 'They checked in on a day that is not in their working hours.',
    harmless: null,
    todo: 'Nothing wrong. Just so you know.',
    look: false,
  },
  on_school_network: {
    title: 'On the school Wi-Fi',
    means: 'The check-in came from the school network.',
    harmless: null,
    todo: 'Nothing to do. This makes the check-in more trustworthy.',
    look: false,
  },
  phone_location: {
    title: 'Checked in from a computer with a phone',
    means: 'They used the QR code on a computer, and their phone gave the location.',
    harmless: null,
    todo: 'Nothing to do. This is the normal way to check in from a computer.',
    look: false,
  },
  manual: {
    title: 'Check-out time added by the office',
    means: 'They forgot to check out, and the office entered the time.',
    harmless: null,
    todo: 'Nothing to do.',
    look: false,
  },
};

/** The short, plain title of a flag ("out:" check-out flags read the same). */
export function flagTitle(flag: string): string | null {
  return FLAG_INFO[flag.replace(/^out:/, '')]?.title ?? null;
}

/** Everything about the flags of one check-in, for the "Look closer" sheet. */
export function flagDetails(flags: string[]): Array<FlagInfo & { key: string }> {
  return flags.flatMap((f) => {
    const key = f.replace(/^out:/, '');
    const info = FLAG_INFO[key];
    return info ? [{ key, ...info }] : [];
  });
}
