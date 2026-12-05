// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Words for a receiver following a sender who is still uploading: how much is up, how fast it
// is coming, when the next piece lands, and what to do when it stops. Shared by the web and
// desktop receive screens, which feed it what their own transfer engines report.
import { humanSize } from './size';
import { formatMbps } from './netSim';

/** Where the sender stands, as the receiving engine last heard. */
export interface LiveSender {
  /** Bytes of the file the sender has uploaded, counting the pieces in progress. */
  uploaded: number;
  /** Bytes in finished pieces: what a receiver can have by now. */
  ready: number;
  total: number;
  /** Bytes of the next piece this receiver needs that are not up yet; undefined once all are. */
  nextLeft?: number;
  /** Sender's reported upload speed in bytes a second, or 0 when not yet measured. */
  bytesPerSec?: number;
  /** The sender's upload is paused: no sign of them for a while. */
  stalled: boolean;
}

/** "a few seconds", "about 20 s", "about 3 min", for estimates that should not look exact. */
export function roughly(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 6) return 'a few seconds';
  if (seconds < 57.5) return `about ${Math.round(seconds / 5) * 5} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `about ${hours} h ${minutes % 60} min` : `about ${hours} h`;
}

export interface FollowingWords {
  title: string;
  /** Shown below the meter's byte line, so the received bytes stay visible. */
  note?: string;
  /** Replaces the meter's speed line. */
  aside?: string;
}

/**
 * What the receive meter says. `received` is what this receiver has saved, `activity` the
 * engine's own state ("Downloading", "Reconnecting", ...). With no sender status, or once every
 * piece is up, the meter's usual bytes and speed apply.
 */
export function followingWords({
  received,
  activity,
  sender,
}: {
  received: number;
  activity: string;
  sender?: LiveSender | null;
}): FollowingWords {
  if (activity === 'Reconnecting') {
    return {
      title: 'Reconnecting',
      note: 'Your connection dropped. Everything saved so far is kept, and saving carries on when you are back online.',
    };
  }
  if (!sender || sender.total <= 0 || sender.nextLeft === undefined || sender.uploaded >= sender.total) {
    return { title: activity };
  }
  const rate = sender.bytesPerSec && sender.bytesPerSec > 0 ? sender.bytesPerSec : undefined;
  const up = humanSize(sender.uploaded);
  const toGo = rate ? roughly((sender.total - sender.uploaded) / rate) : '';
  const aside = rate ? [`Sender at ${formatMbps(rate)}`, toGo && `${toGo} to go`].filter(Boolean).join(' · ') : undefined;
  if (sender.stalled) {
    return {
      title: 'Waiting for your sender',
      note: `Their upload has paused, maybe a dropped connection. ${up} is up so far. Keep this open: saving picks up by itself when they are back.`,
    };
  }
  // Caught up: within one frame of every finished piece.
  if (received + 1024 * 1024 >= sender.ready) {
    const next = rate && sender.nextLeft > 0 ? roughly(sender.nextLeft / rate) : '';
    if (sender.ready === 0) {
      return {
        title: 'Waiting for the first piece',
        note: next ? `The first piece is due in ${next}.` : 'The first piece comes as soon as your sender uploads it.',
        aside,
      };
    }
    return {
      title: 'Waiting for the next piece',
      note: `You have every finished piece. ${
        next ? `The next piece is due in ${next}.` : 'The next piece comes as soon as your sender uploads it.'
      }`,
      aside,
    };
  }
  return {
    title: activity === 'Resuming' ? 'Resuming' : 'Downloading',
    note: `Your sender is still uploading: ${up} is up. You get each piece as soon as it lands.`,
    aside,
  };
}
